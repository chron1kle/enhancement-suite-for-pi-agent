/**
 * M10.3.1 Stage-2 stateless semantic degeneration judge.
 *
 * Pure mechanism: zero hardcoded provider/model names, zero child processes,
 * zero session JSONL writes, zero tool mounts, and never calls `worker_bind`
 * or `WorkerManager` settlement hooks. When unconfigured, unavailable, timed
 * out, errored, or returning malformed JSON, degrades immediately to the static
 * greeting signature check (fail-open for non-greeting text).
 */
import {
  DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS,
  isDegenerationSignature,
} from "./error-rules.ts";

export const DEGENERATION_JUDGE_MAX_TRIGGER_CHARS = 1_500;
export const DEGENERATION_JUDGE_MAX_TOKENS = 64;
export const DEGENERATION_JUDGE_DEFAULT_TIMEOUT_MS = DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS;

export const DEGENERATION_JUDGE_SYSTEM_PROMPT = [
  "You are a stateless output validity classifier for an agent runtime.",
  "Decide whether the assistant reply is a valid continuation of the trigger input or an implicit context-reset/amnesia degeneration.",
  'Output ONLY strict JSON: {"valid": boolean, "reason": string}. No markdown, no extra text.',
  'Mark valid=true for concise legitimate replies such as "OK", "869874d", "VERDICT: GO", commit hashes, short confirmations, numbers, paths, or direct answers to the input.',
  'Mark valid=false for amnesia greetings, context resets, generic assistant offers ("what can I help you with", "how may I assist", in any language or phrasing), empty replies, or answers completely unrelated to the trigger input.',
].join(" ");

export interface DegenerationJudgeRequest {
  triggerInput?: string;
  assistantText: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DegenerationJudgeVerdict {
  valid: boolean;
  reason: string;
  degraded?: boolean;
  source: "judge" | "static_fallback" | "fail_open";
}

export type DegenerationJudgeFn = ((
  request: DegenerationJudgeRequest,
) => Promise<DegenerationJudgeVerdict>) & {
  /** Optional idempotent teardown releasing any lazily created ModelRuntime handle (Pi 1.11+). */
  dispose?: () => Promise<void> | void;
};

export interface DegenerationModelRef {
  provider: string;
  modelId: string;
}

export interface DegenerationModelRegistryLike {
  find?: (provider: string, modelId: string) => unknown;
  streamSimple?: (
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ) => { result(): Promise<unknown> };
  complete?: (
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
}

export interface DegenerationModelRuntimeLike {
  getModel?: (provider: string, modelId: string) => unknown;
  completeSimple?: (
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  streamSimple?: (
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ) => { result(): Promise<unknown> };
  /** Pi 1.11.0+ optional runtime cleanup hook (absent on Pi 1.10.0). */
  dispose?: () => Promise<void> | void;
}

export interface StatelessDegenerationJudgeOptions {
  getModelRegistry?: () => DegenerationModelRegistryLike | undefined;
  createRuntime?: () => Promise<DegenerationModelRuntimeLike>;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveFiniteMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/** Split `provider/modelId` on the first `/` only. */
export function parseProviderModelRef(modelSpec?: string): DegenerationModelRef | undefined {
  if (typeof modelSpec !== "string") return undefined;
  const trimmed = modelSpec.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slashIdx).trim();
  const modelId = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !modelId) return undefined;
  return { provider, modelId };
}

/** Trim and cap the trigger snapshot supplied to the judge at `<= maxChars`. */
export function truncateTriggerInput(
  text: string | undefined,
  maxChars = DEGENERATION_JUDGE_MAX_TRIGGER_CHARS,
): string {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 3) return trimmed.slice(0, Math.max(0, maxChars));
  return trimmed.slice(0, maxChars);
}

/**
 * Conservative mixed CJK/Latin token estimator for last-hop output gating.
 * Counts each CJK/fullwidth ideograph conservatively as 1 token and other
 * characters as ceil(len / 4).
 */
export function estimateConservativeTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

/** Extract concatenated text blocks from an assistant message response. */
export function extractJudgeResponseText(response: unknown): string {
  if (typeof response === "string") return response;
  if (!isRecord(response)) return "";
  if (typeof response.content === "string") return response.content;
  if (!Array.isArray(response.content)) return "";
  return response.content
    .map((block) => {
      if (!isRecord(block)) return "";
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Strictly parse `{"valid": boolean, "reason": string}` from judge output.
 * Rejects non-JSON text, arrays, non-object JSON, and non-boolean `valid`.
 */
export function parseJudgeVerdictJson(
  rawText: string,
): { valid: boolean; reason: string } | undefined {
  let candidate = rawText.trim();
  if (!candidate) return undefined;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(candidate);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.valid !== "boolean") return undefined;
  if (parsed.reason !== undefined && typeof parsed.reason !== "string") return undefined;
  return {
    valid: parsed.valid,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : "",
  };
}

/** Fallback decision when the semantic judge is absent, errored, timed out, or malformed. */
export function staticFallbackVerdict(
  assistantText: string,
  reason: string,
): DegenerationJudgeVerdict {
  if (isDegenerationSignature(assistantText)) {
    return {
      valid: false,
      reason: `static_fallback:${reason}`,
      degraded: true,
      source: "static_fallback",
    };
  }
  return {
    valid: true,
    reason: `fail_open:${reason}`,
    degraded: true,
    source: "fail_open",
  };
}

function buildCompleteApiOptions(
  model: unknown,
  base: {
    maxTokens: number;
    signal: AbortSignal;
    timeoutMs: number;
    maxRetries: number;
    disableContinuation: boolean;
  },
): Record<string, unknown> {
  const api = isRecord(model) && typeof model.api === "string" ? model.api : "";
  if (api === "google-generative-ai" || api === "google-vertex") {
    return { ...base, thinking: { enabled: false } };
  }
  return { ...base };
}

function isErrorAssistantMessage(response: unknown): string | undefined {
  if (!isRecord(response)) return undefined;
  const stopReason = typeof response.stopReason === "string" ? response.stopReason : undefined;
  if (stopReason === "error" || stopReason === "aborted") {
    return typeof response.errorMessage === "string" && response.errorMessage.trim()
      ? response.errorMessage.trim()
      : `judge_${stopReason}`;
  }
  if (typeof response.errorMessage === "string" && response.errorMessage.trim()) {
    return response.errorMessage.trim();
  }
  return undefined;
}

async function defaultCreateRuntime(): Promise<DegenerationModelRuntimeLike> {
  const mod = (await import("@earendil-works/pi-coding-agent")) as {
    ModelRuntime?: {
      create?: (options?: {
        refreshOnCreate?: boolean;
        allowModelNetwork?: boolean;
      }) => Promise<DegenerationModelRuntimeLike>;
    };
  };
  if (typeof mod.ModelRuntime?.create !== "function") {
    throw new Error("ModelRuntime.create unavailable");
  }
  return mod.ModelRuntime.create({
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
}

function buildJudgeContext(triggerInput: string, assistantText: string, timestamp: number) {
  const userText = [
    "Trigger input (truncated):",
    triggerInput || "(empty)",
    "",
    "Assistant reply to evaluate:",
    assistantText || "(empty)",
  ].join("\n");
  return {
    systemPrompt: DEGENERATION_JUDGE_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: userText }],
        timestamp,
      },
    ],
  };
}

/**
 * Create a pure stateless single-shot judge backed by the host `ModelRegistry`
 * when available, falling back lazily to `ModelRuntime.create({ refreshOnCreate: false })`.
 */
export function createStatelessDegenerationJudge(
  options: StatelessDegenerationJudgeOptions = {},
): DegenerationJudgeFn {
  const now = options.now ?? (() => Date.now());
  const createRuntime = options.createRuntime ?? defaultCreateRuntime;
  let cachedRuntimePromise: Promise<DegenerationModelRuntimeLike> | undefined;
  let cachedDisposePromise: Promise<void> | undefined;
  let disposed = false;
  const disposedRuntimes = new WeakSet<object>();

  const disposeRuntimeSafely = async (runtime: DegenerationModelRuntimeLike): Promise<void> => {
    if (!runtime || typeof runtime.dispose !== "function") return;
    if (disposedRuntimes.has(runtime)) return;
    disposedRuntimes.add(runtime);
    try {
      await runtime.dispose();
    } catch {
      // Isolate Pi 1.11+ ModelRuntime.dispose() errors so teardown never breaks callers.
    }
  };

  const getRuntime = async (): Promise<DegenerationModelRuntimeLike> => {
    if (disposed) throw new Error("Degeneration judge disposed");
    if (!cachedRuntimePromise) {
      cachedRuntimePromise = createRuntime().catch((error) => {
        cachedRuntimePromise = undefined;
        throw error;
      });
    }
    return cachedRuntimePromise;
  };

  const judgeFn: DegenerationJudgeFn = async (
    request: DegenerationJudgeRequest,
  ): Promise<DegenerationJudgeVerdict> => {
    const assistantText = request.assistantText ?? "";
    const ref = parseProviderModelRef(request.model);
    if (!ref) {
      return staticFallbackVerdict(assistantText, "judge_model_unconfigured");
    }
    if (request.signal?.aborted) {
      return staticFallbackVerdict(assistantText, "judge_aborted");
    }

    const timeoutMs =
      positiveFiniteMs(request.timeoutMs) ?? DEGENERATION_JUDGE_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      onExternalAbort = (): void => {
        const reason = request.signal?.reason;
        const err = reason instanceof Error ? reason : new Error(reason ? String(reason) : "judge_aborted");
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
        controller.abort(err);
        reject(err);
      };
      if (request.signal) {
        request.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      timeoutHandle = setTimeout(() => {
        timeoutHandle = undefined;
        const err = new Error(`judge_timeout_${timeoutMs}ms`);
        controller.abort(err);
        reject(err);
      }, timeoutMs);
      if (typeof timeoutHandle === "object" && timeoutHandle && "unref" in timeoutHandle) {
        (timeoutHandle as { unref?: () => void }).unref?.();
      }
    });

    try {
      const triggerInput = truncateTriggerInput(
        request.triggerInput,
        DEGENERATION_JUDGE_MAX_TRIGGER_CHARS,
      );
      const context = buildJudgeContext(triggerInput, assistantText, now());
      const baseOptions = {
        maxTokens: DEGENERATION_JUDGE_MAX_TOKENS,
        signal: controller.signal,
        timeoutMs,
        maxRetries: 0,
        disableContinuation: true,
      };
      const simpleOptions: Record<string, unknown> = {
        ...baseOptions,
        reasoning: "off",
      };

      const callModel = async (): Promise<unknown> => {
        const registry = options.getModelRegistry?.();
        if (registry && typeof registry.find === "function") {
          const found = registry.find(ref.provider, ref.modelId);
          if (found) {
            if (typeof registry.streamSimple === "function") {
              return registry.streamSimple(found, context, simpleOptions).result();
            }
            if (typeof registry.complete === "function") {
              return registry.complete(
                found,
                context,
                buildCompleteApiOptions(found, baseOptions),
              );
            }
          }
        }
        const runtime = await getRuntime();
        if (typeof runtime.getModel !== "function") {
          throw new Error("judge_model_lookup_unavailable");
        }
        const found = runtime.getModel(ref.provider, ref.modelId);
        if (!found) {
          throw new Error(`judge_model_not_found:${ref.provider}/${ref.modelId}`);
        }
        if (typeof runtime.completeSimple === "function") {
          return runtime.completeSimple(found, context, simpleOptions);
        }
        if (typeof runtime.streamSimple === "function") {
          return runtime.streamSimple(found, context, simpleOptions).result();
        }
        throw new Error("judge_completion_unavailable");
      };

      const response = await Promise.race([callModel(), timeoutPromise]);
      const errorMessage = isErrorAssistantMessage(response);
      if (errorMessage) {
        return staticFallbackVerdict(assistantText, errorMessage);
      }
      const rawText = extractJudgeResponseText(response);
      const parsed = parseJudgeVerdictJson(rawText);
      if (!parsed) {
        return staticFallbackVerdict(assistantText, "invalid_judge_json");
      }
      return {
        valid: parsed.valid,
        reason: parsed.reason || (parsed.valid ? "judge_valid" : "judge_degeneration"),
        source: "judge",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return staticFallbackVerdict(assistantText, message || "judge_error");
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (request.signal && onExternalAbort) {
        request.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  };

  judgeFn.dispose = (): Promise<void> => {
    if (disposed && cachedDisposePromise) return cachedDisposePromise;
    disposed = true;
    const pending = cachedRuntimePromise;
    cachedRuntimePromise = undefined;
    cachedDisposePromise = pending
      ? pending.then(
          (runtime) => disposeRuntimeSafely(runtime),
          () => {
            // Ignore rejected createRuntime() during teardown.
          },
        )
      : Promise.resolve();
    return cachedDisposePromise;
  };

  return judgeFn;
}
