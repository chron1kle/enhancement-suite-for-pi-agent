import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { JsonAgentSessionEvent, RpcSessionState } from "@earendil-works/pi-coding-agent";
import {
  correlateToolResults,
  filterHistoryEntries,
  forEachJsonlLine,
  historyEntryFromMessage,
  parseSinceCursor,
  toTimestamp,
  type RpcSessionEntryLike,
  type RuntimeCapabilities,
  type UiResponsePayload,
  type WorkerRuntimeAdapter,
} from "./runtime-adapter.ts";
import { asHostEventLike } from "./host-compat.ts";
import type {
  WorkerBackend,
  WorkerContextUsage,
  WorkerHistoryEntry,
  WorkerHistoryQuery,
  WorkerThinkingLevel,
} from "./types.ts";

/** Safe UTF-8 byte ceiling below Windows CreateProcessW 32KB command-line limit. */
export const AGY_PROMPT_OVERFLOW_BYTES = 24 * 1024;
export const DEFAULT_AGY_TIMEOUT = "24h";
export const DEFAULT_AGY_MAX_RETRIES = 3;
export const DEFAULT_AGY_RETRY_DELAYS_MS = [3_000, 6_000, 12_000] as const;
export const DEFAULT_AGY_PROBE_INTERVAL_MS = 180_000;
export const DEFAULT_AGY_MAX_ZERO_ACTIVITY_MS = 720_000;
export const AGY_READ_ONLY_FIRST_TURN_CONSTRAINT =
  "[READ-ONLY SESSION CONSTRAINT] This is a strictly read-only inspection/review session. Do NOT modify, create, or delete any repository files.";
export const AGY_READ_ONLY_RESUME_REMINDER =
  "[READ-ONLY REMINDER] Keep this session strictly read-only; do not modify, create, or delete any files.";

import {
  defaultAgyProcessTreeProber,
  isPidAlive,
  type AgyProcessTreeProber,
  type AgyProcessTreeSample,
  parsePsCpuTimeMs,
  sampleProcessTree,
} from "./process-probe.ts";

export {
  type AgyProcessTreeProber,
  type AgyProcessTreeSample,
  defaultAgyProcessTreeProber,
  isPidAlive,
  parsePsCpuTimeMs,
  sampleProcessTree,
};

export interface AgyProbeDiagnostic {
  rootPid?: number;
  silentMs: number;
  zeroActivityMs: number;
  childPids: number[];
  childCount: number;
  cpuTimeMs: number;
  ioBytes: number;
  lastStreamEvent?: string;
  reason: "stalled_zero_activity" | "process_dead";
  detail?: string;
}

export interface AgyModelCatalogItem {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

const AGY_THINKING_LEVELS: WorkerThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface AgyProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStdoutChunk?: (chunk: string) => void;
  onStderrLine?: (line: string) => void;
  onStderrChunk?: (chunk: string) => void;
  onSpawnPid?: (pid: number) => void;
  onProbeActivity?: (info: { sample: AgyProcessTreeSample; silentMs: number }) => void;
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
  probeProcessTree?: AgyProcessTreeProber;
  probeManagedByCaller?: boolean;
}

export interface AgyProcessResult {
  exitCode: number | null;
  signal?: NodeJS.Signals | string | null;
  stdout: string;
  stderr: string;
  aborted?: boolean;
  timedOut?: boolean;
  stalled?: boolean;
  probeDiagnostic?: AgyProbeDiagnostic;
}

export type AgyProcessRunner = (req: AgyProcessRequest) => Promise<AgyProcessResult>;

export interface AgyCliAdapterOptions {
  workerName?: string;
  cwd: string;
  agyBin?: string;
  model?: string;
  defaultModel?: string;
  defaultProvider?: string;
  thinkingLevel?: WorkerThinkingLevel;
  defaultThinkingLevel?: WorkerThinkingLevel;
  tools?: string[];
  profile?: string;
  readOnly?: boolean;
  profileDir?: string;
  firstTurnPromptFile?: string;
  /** In-memory first-turn prompt content supplied by a policy SPI resolution. */
  firstTurnPromptContent?: string;
  builtinModels?: ReadonlyArray<AgyModelCatalogItem>;
  normalizeModel?: (rawModel?: string, thinkingLevel?: WorkerThinkingLevel) => string | undefined;
  timeout?: string;
  sandbox?: boolean;
  addDirs?: string[];
  spillDir?: string;
  sessionFile?: string;
  remoteSessionId?: string;
  initialLastTimestamp?: number;
  env?: Record<string, string>;
  runner?: AgyProcessRunner;
  onRemoteSessionId?: (conversationId: string) => void | Promise<void>;
  maxRetries?: number;
  retryDelaysMs?: readonly number[];
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
  probeProcessTree?: AgyProcessTreeProber;
}

export interface BuildAgyArgsInput {
  mode: "auto" | "accept-edits";
  model?: string;
  defaultModel?: string;
  normalizeModel?: (rawModel?: string, thinkingLevel?: WorkerThinkingLevel) => string | undefined;
  timeout?: string;
  effort?: string;
  skipPermissions: boolean;
  sandbox?: boolean;
  addDirs?: string[];
  resumeId?: string;
  promptArg: string;
}

export interface AgyNormalizedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  thinkingTokens?: number;
}

export interface AgyErrorRetryability {
  retryable: boolean;
  fatalReason?: "quota_exhausted" | "account_or_auth";
}

const AGY_QUOTA_EXHAUSTION_PATTERNS: readonly RegExp[] = [
  /\bresource[\s_-]?exhausted\b/i,
  /\brate[\s_-]?limit[\s_-]?exceeded\b/i,
  /\binsufficient[\s_-]?quota\b/i,
  /\bquota[\s_-]*(?:exceeded|exhausted|limit\s*(?:exceeded|reached))\b/i,
  /\bquota\s+(?:has\s+been\s+)?(?:exceeded|exhausted)\b/i,
  /\b(?:exceeded|exhausted)\b.{0,30}\bquota\b/i,
  /\bdaily[\s_-]*(?:usage[\s_-]*)?(?:quota|limit)\b/i,
];

const AGY_ACCOUNT_OR_AUTH_FATAL_PATTERNS: readonly RegExp[] = [
  /\baccount[\s_-]*(?:is\s+|has\s+been\s+)?(?:suspended|disabled|banned|terminated|deactivated)\b/i,
  /\b(?:user|workspace|key|org|organization)\s+(?:is\s+|has\s+been\s+)?(?:suspended|banned)\b/i,
  /\bbanned\b/i,
  /\bunauthenticated\b/i,
  /\binvalid[\s_-]?api[\s_-]?key\b/i,
  /\bapi[\s_-]?key[\s_-]*(?:is\s+)?(?:not[\s_-]?valid|invalid|expired|revoked|disabled)\b/i,
  /\bauthentication\s+token\s+expired\b/i,
  /\btoken\s+expired\b/i,
  /\bnot\s+logged\s+in\b/i,
  /\binvalid\s+credentials?\b/i,
];

/**
 * Classify whether an `agy` error is retryable.
 * Only upstream explicit quota exhaustion and account suspension/ban/permanent credential failures
 * are fatal; all transient network, gRPC stream, timeout, 5xx, exit-code, and geo-proxy errors retry.
 */
export function classifyAgyErrorRetryability(errorText: string): AgyErrorRetryability {
  const text = errorText.trim();
  if (!text) return { retryable: true };
  if (AGY_QUOTA_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(text))) {
    return { retryable: false, fatalReason: "quota_exhausted" };
  }
  if (AGY_ACCOUNT_OR_AUTH_FATAL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { retryable: false, fatalReason: "account_or_auth" };
  }
  return { retryable: true };
}

/** Return true only for non-retryable fatal `agy` errors (quota exhaustion or account/auth failure). */
export function isFatalAgyError(errorText: string): boolean {
  return !classifyAgyErrorRetryability(errorText).retryable;
}

import {
  awaitActivePauseRelease,
  getGlobalPausedOffsetMs,
  isGloballyPaused,
  pauseAwareSleep,
  PauseAwareTimer,
  STW_POLL_INTERVAL_MS,
} from "./stw-pause.ts";

function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  return pauseAwareSleep(delayMs, signal);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeBackendName(raw?: string): WorkerBackend {
  const trimmed = raw?.trim();
  if (!trimmed) return "pi-rpc";
  const lower = trimmed.toLowerCase();
  if (lower === "agy" || lower === "agy-cli") return "agy-cli";
  if (lower === "pi-rpc") return "pi-rpc";
  return trimmed;
}

export function stripAgyProviderPrefix(
  rawModel?: string,
  thinkingLevel?: WorkerThinkingLevel,
  options?: {
    defaultModel?: string;
    normalizeModel?: (rawModel?: string, thinkingLevel?: WorkerThinkingLevel) => string | undefined;
  },
): string | undefined {
  const trimmed = rawModel?.trim();
  const fallback =
    options?.defaultModel?.trim() || process.env.PI_DELEGATION_AGY_DEFAULT_MODEL?.trim();
  const source = trimmed || fallback;
  if (!source) return undefined;
  const stripped = source.replace(/^agy\//i, "").trim();
  if (!stripped) return undefined;
  if (options?.normalizeModel) {
    const normalized = options.normalizeModel(stripped, thinkingLevel)?.trim();
    return normalized ? normalized.replace(/^agy\//i, "").trim() || undefined : undefined;
  }
  return stripped;
}

export function mapThinkingToAgyEffort(level?: WorkerThinkingLevel): string | undefined {
  if (!level) return undefined;
  if (level === "off" || level === "minimal") return "none";
  return level;
}

export function resolveAgyMode(
  tools: readonly string[] = [],
  options?: { readOnly?: boolean },
): { mode: "auto" | "accept-edits"; skipPermissions: boolean; sandbox: boolean } {
  if (options?.readOnly === true) {
    return { mode: "auto", skipPermissions: false, sandbox: true };
  }
  const hasMutatingTool = tools.some((tool) => {
    const t = tool.trim().toLowerCase();
    return (
      t === "bash" ||
      t === "powershell" ||
      t === "edit" ||
      t === "write" ||
      t === "run_command" ||
      t === "execute_command" ||
      t === "write_file" ||
      t === "write_to_file" ||
      t === "edit_file" ||
      t === "replace_file_content" ||
      t === "multi_replace_file_content"
    );
  });
  if (hasMutatingTool) {
    return { mode: "accept-edits", skipPermissions: true, sandbox: false };
  }
  if (options?.readOnly === false && tools.length === 0) {
    return { mode: "accept-edits", skipPermissions: true, sandbox: false };
  }
  return { mode: "auto", skipPermissions: false, sandbox: true };
}

/** Parse Go-style duration string (e.g. 30s, 5m, 1h30m, 500ms) into milliseconds. */
export function parseDurationMs(duration?: string): number | undefined {
  if (!duration) return undefined;
  const text = duration.trim().toLowerCase();
  if (!text || text === "0" || text === "0s" || text === "0m" || text === "0h") {
    return undefined;
  }
  if (/^\d+$/.test(text)) {
    const sec = Number(text);
    return Number.isFinite(sec) && sec > 0 ? sec * 1_000 : undefined;
  }

  const pattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let pos = 0;
  let totalMs = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index !== pos) return undefined;
    const amount = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(amount)) return undefined;
    if (unit === "ms") totalMs += amount;
    else if (unit === "s") totalMs += amount * 1_000;
    else if (unit === "m") totalMs += amount * 60_000;
    else if (unit === "h") totalMs += amount * 3_600_000;
    pos = match.index + match[0].length;
  }
  if (pos !== text.length || totalMs <= 0) return undefined;
  return Math.round(totalMs);
}

function isSubpath(childPath: string, parentPath: string): boolean {
  const rel = relative(resolve(parentPath), resolve(childPath));
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Spill prompts larger than 24KB UTF-8 into os.tmpdir() (or caller-supplied spillDir)
 * and return a compact pointer prompt plus the --add-dir directory when needed.
 */
export async function maybeSpillAgyPrompt(
  prompt: string,
  cwd: string,
  spillDir?: string,
): Promise<{ promptArg: string; spilledFile?: string; extraAddDir?: string }> {
  if (Buffer.byteLength(prompt, "utf8") <= AGY_PROMPT_OVERFLOW_BYTES) {
    return { promptArg: prompt };
  }

  const targetDir = resolve(spillDir ?? join(tmpdir(), "pi-delegation-agy-prompts"));
  await mkdir(targetDir, { recursive: true });
  const fileName = `agy-prompt-${Date.now()}-${randomUUID().slice(0, 8)}.md`;
  const spilledFile = resolve(join(targetDir, fileName));
  await writeFile(spilledFile, prompt, "utf8");

  const pointerPrompt =
    `Read and follow the complete instructions in "${spilledFile}". ` +
    "Execute all requirements stated in that file.";
  const extraAddDir = isSubpath(targetDir, cwd) ? undefined : targetDir;
  return {
    promptArg: pointerPrompt,
    spilledFile,
    ...(extraAddDir ? { extraAddDir } : {}),
  };
}

/**
 * Build CLI arguments for Antigravity CLI (`agy`):
 * - Uses `--output-format stream-json` for incremental NDJSON event relay.
 * - Uses `--mode auto` (paired with `--sandbox`) for read-only nodes, or
 *   `--mode accept-edits --dangerously-skip-permissions` (never `--sandbox`) for writable nodes.
 * - NEVER passes `--disable-slash-commands`.
 * - ALWAYS places `["-p", promptArg]` at the very end of the argument list.
 */
export function buildAgyArgs(input: BuildAgyArgsInput): string[] {
  const model = stripAgyProviderPrefix(input.model, undefined, {
    defaultModel: input.defaultModel,
    normalizeModel: input.normalizeModel,
  });
  const timeout = input.timeout?.trim() || process.env.PI_DELEGATION_AGY_TIMEOUT?.trim() || DEFAULT_AGY_TIMEOUT;
  const isReadOnly = input.mode === "auto";
  const args: string[] = ["--mode", input.mode];
  if (model) {
    args.push("--model", model);
  }
  args.push("--output-format", "stream-json", "--print-timeout", timeout);

  if (input.effort) {
    args.push("--effort", input.effort);
  }
  if (input.skipPermissions && !isReadOnly) {
    args.push("--dangerously-skip-permissions");
  }
  if (input.sandbox && isReadOnly) {
    args.push("--sandbox");
  }

  const seenDirs = new Set<string>();
  for (const rawDir of input.addDirs ?? []) {
    if (!rawDir?.trim()) continue;
    const resolvedDir = resolve(rawDir);
    const dedupeKey = process.platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
    if (!seenDirs.has(dedupeKey)) {
      seenDirs.add(dedupeKey);
      args.push("--add-dir", resolvedDir);
    }
  }

  if (input.resumeId?.trim()) {
    args.push("-r", input.resumeId.trim());
  }

  args.push("-p", input.promptArg);
  return args;
}

function extractBalancedJsonObject(text: string, startIdx: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return undefined;
}

function unwrapAgyResultRecord(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof parsed.event === "string") {
    if (parsed.event === "result") {
      return isRecord(parsed.result) ? parsed.result : parsed;
    }
    return undefined;
  }
  return parsed;
}

/**
 * Extract the final result JSON object from `agy` stdout, supporting both
 * `--output-format stream-json` NDJSON (`event: "result"`) and legacy
 * `--output-format json` payloads while tolerating leading/trailing warning lines.
 */
export function extractAgyJsonPayload(stdoutText: string): Record<string, unknown> | undefined {
  const stripped = stdoutText.trim();
  if (!stripped) return undefined;

  try {
    const direct = JSON.parse(stripped) as unknown;
    if (isRecord(direct)) {
      const unwrapped = unwrapAgyResultRecord(direct);
      if (unwrapped) return unwrapped;
    }
  } catch {
    // Fall through to line/brace extraction.
  }

  const lines = stripped.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!.trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) {
      try {
        const parsed = JSON.parse(candidate) as unknown;
        if (isRecord(parsed)) {
          const unwrapped = unwrapAgyResultRecord(parsed);
          if (unwrapped) return unwrapped;
        }
      } catch {
        // Continue scanning.
      }
    }
  }

  let cursor = 0;
  let lastValidTopLevel: Record<string, unknown> | undefined;
  while (cursor < stripped.length) {
    const openIdx = stripped.indexOf("{", cursor);
    if (openIdx < 0) break;
    const balanced = extractBalancedJsonObject(stripped, openIdx);
    if (!balanced) {
      cursor = openIdx + 1;
      continue;
    }
    try {
      const parsed = JSON.parse(balanced) as unknown;
      if (isRecord(parsed)) {
        const unwrapped = unwrapAgyResultRecord(parsed);
        if (unwrapped) lastValidTopLevel = unwrapped;
        // Skip the entire balanced top-level JSON object so nested sub-objects
        // inside NDJSON `init`/`step_update` lines are never matched independently.
        cursor = openIdx + balanced.length;
        continue;
      }
    } catch {
      // Not valid JSON; advance one character to probe inner '{' positions.
    }
    cursor = openIdx + 1;
  }

  return lastValidTopLevel;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function summarizeToolArgs(rawParams: unknown): Record<string, unknown> {
  if (!isRecord(rawParams)) {
    if (typeof rawParams === "string" && rawParams.trim()) {
      return { value: truncateText(rawParams.trim(), 512) };
    }
    return {};
  }
  const summary: Record<string, unknown> = {};
  const entries = Object.entries(rawParams).slice(0, 16);
  for (const [key, val] of entries) {
    if (typeof val === "string") {
      summary[key] = truncateText(val, 512);
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      summary[key] = val;
    } else if (val !== undefined) {
      try {
        const serialized = JSON.stringify(val);
        summary[key] = serialized.length > 512 ? truncateText(serialized, 512) : val;
      } catch {
        summary[key] = String(val);
      }
    }
  }
  return summary;
}

function extractErrorText(rawError: unknown): string {
  if (rawError === undefined || rawError === null) return "";
  if (typeof rawError === "string") return rawError.trim();
  if (isRecord(rawError)) {
    const direct = firstNonEmptyString(
      rawError.message,
      rawError.error,
      rawError.detail,
      rawError.details,
      rawError.reason,
    );
    if (direct) return direct;
    try {
      const serialized = JSON.stringify(rawError);
      return serialized === "{}" ? "" : serialized;
    } catch {
      return String(rawError);
    }
  }
  return String(rawError).trim();
}

function extractOutputText(rawOutput: unknown): { text: string; exitCode?: number } {
  if (rawOutput === undefined || rawOutput === null) return { text: "" };
  if (typeof rawOutput === "string") return { text: rawOutput };
  if (Array.isArray(rawOutput)) {
    const parts = rawOutput
      .map((item) => {
        if (typeof item === "string") return item;
        if (isRecord(item) && typeof item.text === "string") return item.text;
        return "";
      })
      .filter(Boolean);
    if (parts.length > 0) return { text: parts.join("\n") };
    try {
      return { text: JSON.stringify(rawOutput) };
    } catch {
      return { text: String(rawOutput) };
    }
  }
  if (isRecord(rawOutput)) {
    const rawExit = rawOutput.exit_code ?? rawOutput.exitCode ?? rawOutput.code;
    const exitCode =
      typeof rawExit === "number" && Number.isFinite(rawExit) ? rawExit : undefined;
    const textCandidate = firstNonEmptyString(
      rawOutput.output,
      rawOutput.stdout,
      rawOutput.text,
      rawOutput.message,
      rawOutput.stderr,
    );
    if (textCandidate) return { text: textCandidate, exitCode };
    if (Array.isArray(rawOutput.content)) {
      const parts = rawOutput.content
        .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
        .filter(Boolean);
      if (parts.length > 0) return { text: parts.join("\n"), exitCode };
    }
    try {
      const serialized = JSON.stringify(rawOutput);
      return { text: serialized === "{}" ? "" : serialized, exitCode };
    } catch {
      return { text: String(rawOutput), exitCode };
    }
  }
  return { text: String(rawOutput) };
}

function buildAgyToolResultPayload(
  rawOutput: unknown,
  rawError: unknown,
  durationSeconds?: number,
  isError = false,
): Record<string, unknown> {
  const { text: outputText, exitCode } = extractOutputText(rawOutput);
  const errText = extractErrorText(rawError);
  let summary = isError ? errText || outputText || "Tool execution failed" : outputText;
  if (summary.length > 1_500) {
    summary = isError
      ? truncateText(summary, 1_500)
      : `${summary.slice(0, 650)}\n...\n${summary.slice(-750)}`;
  }
  const durationMs =
    durationSeconds !== undefined && Number.isFinite(durationSeconds)
      ? Math.round(durationSeconds * 1_000)
      : undefined;
  return {
    content: summary ? [{ type: "text", text: summary }] : [],
    details: {
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(isError && errText ? { error: truncateText(errText, 512) } : {}),
    },
    ...(exitCode !== undefined
      ? { structuredContent: { exit_code: exitCode, output: summary } }
      : {}),
  };
}

export function normalizeAgyUsage(raw: unknown): AgyNormalizedUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const hasAny = [
    "input",
    "input_tokens",
    "output",
    "output_tokens",
    "cacheRead",
    "cache_read_tokens",
    "cacheWrite",
    "cache_write_tokens",
    "totalTokens",
    "total_tokens",
    "thinkingTokens",
    "thinking_tokens",
  ].some((k) => typeof raw[k] === "number" && Number.isFinite(raw[k] as number));
  if (!hasAny) return undefined;

  const nonNeg = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

  const input = nonNeg(raw.input ?? raw.input_tokens);
  const output = nonNeg(raw.output ?? raw.output_tokens);
  const cacheRead = nonNeg(raw.cacheRead ?? raw.cache_read_tokens);
  const cacheWrite = nonNeg(raw.cacheWrite ?? raw.cache_write_tokens);
  const thinkingTokens = nonNeg(raw.thinkingTokens ?? raw.thinking_tokens);
  const explicitTotal = nonNeg(raw.totalTokens ?? raw.total_tokens);
  const sum = input + output + cacheRead + cacheWrite;
  const totalTokens = explicitTotal > 0 ? explicitTotal : sum;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
  };
}

function inferProfileDirFromSessionFile(sessionFile?: string): string | undefined {
  const trimmed = sessionFile?.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = resolve(trimmed);
    const parentSessionDir = dirname(resolved);
    const sessionsDir = dirname(parentSessionDir);
    if (basename(sessionsDir).toLowerCase() === "sessions") {
      const candidate = dirname(sessionsDir);
      if (candidate && candidate !== sessionsDir) return candidate;
    }
    if (basename(parentSessionDir).toLowerCase() === "sessions") {
      const candidate = dirname(parentSessionDir);
      if (candidate && candidate !== parentSessionDir) return candidate;
    }
  } catch {
    // Ignore malformed paths.
  }
  return undefined;
}

function formatAgyProbeDiagnostic(diag: AgyProbeDiagnostic): string {
  const reasonText =
    diag.reason === "process_dead"
      ? "agy root process died/disconnected"
      : "agy process stalled (remote connection half-open / zero activity)";
  const parts = [
    `silentMs=${Math.round(diag.silentMs)}`,
    `zeroActivityMs=${Math.round(diag.zeroActivityMs)}`,
    `pid=${diag.rootPid ?? "unknown"}`,
    `children=${diag.childCount}`,
    `cpuTimeMs=${diag.cpuTimeMs}`,
    `ioBytes=${diag.ioBytes}`,
    `lastEvent=${diag.lastStreamEvent ?? "none"}`,
    ...(diag.detail ? [`detail=${truncateText(diag.detail, 160)}`] : []),
  ];
  return `${reasonText} [${parts.join(", ")}]`;
}

interface AgyActivityProbeController {
  attachPid(pid: number): void;
  notifyStreamActivity(summaryText?: string): void;
  recordStreamEventSummary(summary: string): void;
  dispose(): void;
}

export function createAgyActivityProbeController(options: {
  probeIntervalMs: number;
  maxZeroActivityMs: number;
  prober: AgyProcessTreeProber;
  onActivitySample?: (info: { sample: AgyProcessTreeSample; silentMs: number }) => void;
  onStalled: (diagnostic: AgyProbeDiagnostic) => void;
}): AgyActivityProbeController {
  const enabled =
    Number.isFinite(options.probeIntervalMs) &&
    options.probeIntervalMs > 0 &&
    Number.isFinite(options.maxZeroActivityMs) &&
    options.maxZeroActivityMs > 0;
  const intervalMs = enabled ? Math.max(1, Math.floor(options.probeIntervalMs)) : 0;
  const maxZeroMs = enabled ? Math.max(1, Math.floor(options.maxZeroActivityMs)) : 0;

  let attachedPid: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let probeInFlight = false;
  let streamActivityDuringProbe = false;
  let lastStreamActivityAt = Date.now();
  let lastTickAt = Date.now();
  let zeroActivityAccumulatedMs = 0;
  let baseline: { cpuTimeMs: number; ioBytes: number } | undefined;
  let lastStreamEvent: string | undefined;

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = (): void => {
    clearTimer();
    if (!enabled || disposed || attachedPid === undefined) return;
    timer = setTimeout(() => {
      void runProbeTick();
    }, intervalMs);
    timer.unref?.();
  };

  const runProbeTick = async (): Promise<void> => {
    timer = undefined;
    if (!enabled || disposed || attachedPid === undefined) return;
    // A11: freeze 3m/12m zero-activity accumulation while the soft pause gate is closed.
    if (isGloballyPaused()) {
      lastTickAt = Date.now();
      armTimer();
      return;
    }
    const pid = attachedPid;
    const now = Date.now();
    // Avoid an unnecessary probe tick when stream activity arrived within this interval.
    if (now - lastStreamActivityAt < intervalMs) {
      lastTickAt = now;
      armTimer();
      return;
    }
    const elapsedSinceTick = Math.max(intervalMs, now - lastTickAt);
    lastTickAt = now;
    probeInFlight = true;
    streamActivityDuringProbe = false;

    let sample: AgyProcessTreeSample;
    try {
      sample = await Promise.resolve(options.prober(pid));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      sample = {
        alive: isPidAlive(pid),
        childPids: [],
        cpuTimeMs: baseline?.cpuTimeMs ?? 0,
        ioBytes: baseline?.ioBytes ?? 0,
        detail: `probe error: ${msg}`,
      };
    }

    probeInFlight = false;
    if (disposed) return;
    // P1-9: re-check pause after the prober resolves; a freeze during the probe
    // must not accumulate zero-activity or trigger a stall diagnostic.
    if (isGloballyPaused()) {
      lastTickAt = Date.now();
      armTimer();
      return;
    }

    if (streamActivityDuringProbe) {
      lastTickAt = Date.now();
      armTimer();
      return;
    }

    if (!sample.alive) {
      disposed = true;
      clearTimer();
      options.onStalled({
        rootPid: pid,
        silentMs: Math.max(zeroActivityAccumulatedMs, Date.now() - lastStreamActivityAt),
        zeroActivityMs: zeroActivityAccumulatedMs,
        childPids: [],
        childCount: 0,
        cpuTimeMs: sample.cpuTimeMs,
        ioBytes: sample.ioBytes,
        ...(lastStreamEvent ? { lastStreamEvent } : {}),
        reason: "process_dead",
        ...(sample.detail ? { detail: sample.detail } : {}),
      });
      return;
    }

    const hasChildren = sample.childPids.length > 0;
    const hasPositiveDelta =
      baseline !== undefined &&
      (sample.cpuTimeMs > baseline.cpuTimeMs || sample.ioBytes > baseline.ioBytes);

    if (hasChildren || hasPositiveDelta) {
      baseline = { cpuTimeMs: sample.cpuTimeMs, ioBytes: sample.ioBytes };
      zeroActivityAccumulatedMs = 0;
      const silentMs = Math.max(0, Date.now() - lastStreamActivityAt);
      options.onActivitySample?.({ sample, silentMs });
      lastTickAt = Date.now();
      armTimer();
      return;
    }

    baseline = { cpuTimeMs: sample.cpuTimeMs, ioBytes: sample.ioBytes };
    zeroActivityAccumulatedMs += elapsedSinceTick;

    if (zeroActivityAccumulatedMs >= maxZeroMs) {
      disposed = true;
      clearTimer();
      options.onStalled({
        rootPid: pid,
        silentMs: Math.max(zeroActivityAccumulatedMs, Date.now() - lastStreamActivityAt),
        zeroActivityMs: zeroActivityAccumulatedMs,
        childPids: [...sample.childPids],
        childCount: sample.childPids.length,
        cpuTimeMs: sample.cpuTimeMs,
        ioBytes: sample.ioBytes,
        ...(lastStreamEvent ? { lastStreamEvent } : {}),
        reason: "stalled_zero_activity",
        ...(sample.detail ? { detail: sample.detail } : {}),
      });
      return;
    }

    lastTickAt = Date.now();
    armTimer();
  };

  return {
    attachPid(pid: number): void {
      if (!enabled || disposed || !Number.isInteger(pid) || pid <= 0) return;
      attachedPid = pid;
      const now = Date.now();
      lastStreamActivityAt = now;
      lastTickAt = now;
      zeroActivityAccumulatedMs = 0;
      baseline = undefined;
      armTimer();
    },
    notifyStreamActivity(summaryText?: string): void {
      if (disposed) return;
      const now = Date.now();
      lastStreamActivityAt = now;
      lastTickAt = now;
      zeroActivityAccumulatedMs = 0;
      baseline = undefined;
      if (summaryText?.trim()) {
        lastStreamEvent = truncateText(summaryText.trim(), 200);
      }
      if (probeInFlight) {
        streamActivityDuringProbe = true;
      } else if (enabled && attachedPid !== undefined) {
        armTimer();
      }
    },
    recordStreamEventSummary(summary: string): void {
      if (summary.trim()) {
        lastStreamEvent = truncateText(summary.trim(), 200);
      }
    },
    dispose(): void {
      disposed = true;
      clearTimer();
    },
  };
}

function terminateChild(child: ChildProcess): () => void {
  let killerTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelKiller = (): void => {
    if (killerTimer) {
      clearTimeout(killerTimer);
      killerTimer = undefined;
    }
  };

  if (child.exitCode !== null) {
    return cancelKiller;
  }

  if (!child.pid) {
    try {
      child.kill();
    } catch {
      // Ignore already-exited child.
    }
    return cancelKiller;
  }

  if (process.platform === "win32") {
    const fallbackKill = (): void => {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // Ignore already-exited child.
      }
    };
    try {
      const killer = execFile(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        (error) => {
          if (error) fallbackKill();
        },
      );
      killer.unref?.();
    } catch {
      fallbackKill();
    }
    return cancelKiller;
  }

  const pid = child.pid;
  try {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    killerTimer = setTimeout(() => {
      killerTimer = undefined;
      try {
        if (child.exitCode === null) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      } catch {
        // Ignore.
      }
    }, 1_000);
    killerTimer.unref?.();
  } catch {
    // Ignore.
  }
  return cancelKiller;
}

export const defaultAgyProcessRunner: AgyProcessRunner = (req: AgyProcessRequest) =>
  new Promise<AgyProcessResult>((resolvePromise) => {
    if (req.signal.aborted) {
      resolvePromise({
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        aborted: true,
      });
      return;
    }

    let stdout = "";
    let stdoutLineBuffer = "";
    let stderr = "";
    let stderrLineBuffer = "";
    let aborted = false;
    let timedOut = false;
    let stalled = false;
    let probeDiagnostic: AgyProbeDiagnostic | undefined;
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: PauseAwareTimer | undefined;
    let cancelKillTimer: (() => void) | undefined;

    const internalProbe =
      !req.probeManagedByCaller &&
      typeof req.probeIntervalMs === "number" &&
      req.probeIntervalMs > 0 &&
      typeof req.maxZeroActivityMs === "number" &&
      req.maxZeroActivityMs > 0
        ? createAgyActivityProbeController({
            probeIntervalMs: req.probeIntervalMs,
            maxZeroActivityMs: req.maxZeroActivityMs,
            prober: req.probeProcessTree ?? defaultAgyProcessTreeProber,
            onActivitySample: req.onProbeActivity,
            onStalled: (diag) => {
              if (settled) return;
              stalled = true;
              probeDiagnostic = diag;
              if (child) {
                cancelKillTimer = terminateChild(child);
              }
            },
          })
        : undefined;

    const emitStdoutLine = (rawLine: string): void => {
      if (!req.onStdoutLine) return;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      try {
        req.onStdoutLine(line);
      } catch {
        // Keep child process stream reader resilient against listener exceptions.
      }
    };

    const flushRemainingStdoutLine = (): void => {
      if (!req.onStdoutLine || stdoutLineBuffer.length === 0) return;
      const trailing = stdoutLineBuffer;
      stdoutLineBuffer = "";
      emitStdoutLine(trailing);
    };

    const emitStderrLine = (rawLine: string): void => {
      if (!req.onStderrLine) return;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      try {
        req.onStderrLine(line);
      } catch {
        // Keep child process stream reader resilient against listener exceptions.
      }
    };

    const flushRemainingStderrLine = (): void => {
      if (!req.onStderrLine || stderrLineBuffer.length === 0) return;
      const trailing = stderrLineBuffer;
      stderrLineBuffer = "";
      emitStderrLine(trailing);
    };

    const finish = (result: AgyProcessResult): void => {
      if (settled) return;
      settled = true;
      internalProbe?.dispose();
      cancelKillTimer?.();
      flushRemainingStdoutLine();
      flushRemainingStderrLine();
      if (timer) timer.cancel();
      req.signal.removeEventListener("abort", onAbort);
      resolvePromise({
        ...result,
        ...(stalled ? { stalled: true } : {}),
        ...(probeDiagnostic ? { probeDiagnostic } : {}),
      });
    };

    const onAbort = (): void => {
      aborted = true;
      internalProbe?.dispose();
      if (child) cancelKillTimer = terminateChild(child);
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn(req.command, req.args, {
        cwd: req.cwd,
        env: req.env ? { ...process.env, ...req.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      finish({ exitCode: -1, stdout: "", stderr: msg, aborted });
      return;
    }

    if (typeof child.pid === "number" && child.pid > 0) {
      try {
        req.onSpawnPid?.(child.pid);
      } catch {
        // Ignore listener error.
      }
      internalProbe?.attachPid(child.pid);
    }

    if (req.timeoutMs && req.timeoutMs > 0) {
      timer = new PauseAwareTimer(() => {
        timedOut = true;
        internalProbe?.dispose();
        if (child) cancelKillTimer = terminateChild(child);
      }, req.timeoutMs);
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      internalProbe?.notifyStreamActivity(chunk);
      try {
        req.onStdoutChunk?.(chunk);
      } catch {
        // Ignore stream chunk listener error.
      }
      if (req.onStdoutLine) {
        stdoutLineBuffer += chunk;
        let newlineIdx = stdoutLineBuffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = stdoutLineBuffer.slice(0, newlineIdx);
          stdoutLineBuffer = stdoutLineBuffer.slice(newlineIdx + 1);
          emitStdoutLine(line);
          newlineIdx = stdoutLineBuffer.indexOf("\n");
        }
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      internalProbe?.notifyStreamActivity(chunk);
      try {
        req.onStderrChunk?.(chunk);
      } catch {
        // Ignore stream chunk listener error.
      }
      if (req.onStderrLine) {
        stderrLineBuffer += chunk;
        let newlineIdx = stderrLineBuffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = stderrLineBuffer.slice(0, newlineIdx);
          stderrLineBuffer = stderrLineBuffer.slice(newlineIdx + 1);
          emitStderrLine(line);
          newlineIdx = stderrLineBuffer.indexOf("\n");
        }
      }
    });

    child.once("error", (error) => {
      const combinedStderr = [stderr.trim(), error.message].filter(Boolean).join("\n");
      finish({
        exitCode: -1,
        stdout,
        stderr: combinedStderr,
        aborted,
        timedOut,
      });
    });

    child.once("close", (code, sig) => {
      finish({
        exitCode: code,
        signal: sig,
        stdout,
        stderr,
        aborted,
        timedOut,
      });
    });
  });

export function createAgyCliAdapter(options: AgyCliAdapterOptions): AgyCliAdapter {
  return new AgyCliAdapter(options);
}

/**
 * Runtime adapter bridging Google Antigravity CLI (`agy`) `stream-json` NDJSON invocations
 * into Delegation Mode's event-driven single-pathway settlement architecture.
 */
export class AgyCliAdapter implements WorkerRuntimeAdapter {
  readonly backend = "agy-cli" as const;
  readonly capabilities: RuntimeCapabilities = {
    persistentProcess: false,
    liveSteer: false,
    hotModelSwitch: false,
    nativeToolTelemetry: false,
    interactiveAsk: false,
  };

  private readonly listeners = new Set<(event: JsonAgentSessionEvent) => void>();
  private readonly runner: AgyProcessRunner;
  private readonly agyBin: string;
  private readonly cwd: string;
  private readonly tools: string[];
  private readonly readOnly?: boolean;
  private readonly explicitProfileDir?: string;
  private readonly firstTurnPromptFile?: string;
  private readonly firstTurnPromptContent?: string;
  private readonly defaultProvider: string;
  private readonly defaultModel?: string;
  private readonly builtinModels: ReadonlyArray<AgyModelCatalogItem>;
  private readonly normalizeModelFn?: (
    rawModel?: string,
    thinkingLevel?: WorkerThinkingLevel,
  ) => string | undefined;
  private readonly timeout: string;
  private readonly addDirs: string[];
  private readonly spillDir?: string;
  private readonly env?: Record<string, string>;
  private readonly onRemoteSessionId?: (conversationId: string) => void | Promise<void>;
  private readonly maxRetries: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly probeIntervalMs: number;
  private readonly maxZeroActivityMs: number;
  private readonly probeProcessTree: AgyProcessTreeProber;
  private readonly localSessionId: string;

  private activePid?: number;
  private activeProbe?: AgyActivityProbeController;
  private sessionFile?: string;
  private remoteSessionId?: string;
  private modelId?: string;
  private thinkingLevel?: WorkerThinkingLevel;
  private contextUsage?: WorkerContextUsage;
  private started = false;
  private streaming = false;
  private lastStderr = "";
  private lastAssistant: string | null = null;
  private lastTimestamp = 0;
  private entrySeq = 0;
  private turnSeq = 0;

  private readonly messages: Record<string, unknown>[] = [];
  private readonly entries: RpcSessionEntryLike[] = [];
  private readonly followUpQueue: string[] = [];
  private activeAbort?: AbortController;
  private activeRunPromise?: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: AgyCliAdapterOptions) {
    this.cwd = options.cwd;
    this.agyBin = options.agyBin?.trim() || process.env.PI_DELEGATION_AGY_BIN?.trim() || "agy";
    this.defaultProvider = options.defaultProvider?.trim() || "agy";
    this.defaultModel = options.defaultModel?.trim() || undefined;
    this.builtinModels = options.builtinModels
      ? options.builtinModels.map((m) => ({ ...m }))
      : [];
    this.normalizeModelFn = options.normalizeModel;
    this.thinkingLevel = options.thinkingLevel ?? options.defaultThinkingLevel;
    this.modelId = stripAgyProviderPrefix(options.model, this.thinkingLevel, {
      defaultModel: this.defaultModel,
      normalizeModel: this.normalizeModelFn,
    });
    this.tools = [...(options.tools ?? [])];
    this.readOnly = options.readOnly;
    this.explicitProfileDir = options.profileDir?.trim() ? resolve(options.profileDir.trim()) : undefined;
    this.firstTurnPromptFile = options.firstTurnPromptFile?.trim() || undefined;
    this.firstTurnPromptContent = options.firstTurnPromptContent?.trim() || undefined;
    this.timeout =
      options.timeout?.trim() ||
      process.env.PI_DELEGATION_AGY_TIMEOUT?.trim() ||
      DEFAULT_AGY_TIMEOUT;
    this.addDirs = [...(options.addDirs ?? [])];
    this.spillDir = options.spillDir;
    this.sessionFile = options.sessionFile;
    this.remoteSessionId = options.remoteSessionId?.trim() || undefined;
    this.lastTimestamp = options.initialLastTimestamp ?? 0;
    this.env = options.env;
    this.runner = options.runner ?? defaultAgyProcessRunner;
    this.onRemoteSessionId = options.onRemoteSessionId;
    this.maxRetries =
      typeof options.maxRetries === "number" && Number.isFinite(options.maxRetries)
        ? Math.max(0, Math.floor(options.maxRetries))
        : DEFAULT_AGY_MAX_RETRIES;
    const sanitizedDelays = options.retryDelaysMs
      ? options.retryDelaysMs
          .filter((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)
          .map((d) => Math.round(d))
      : [];
    this.retryDelaysMs =
      options.retryDelaysMs !== undefined && sanitizedDelays.length > 0
        ? sanitizedDelays
        : [...DEFAULT_AGY_RETRY_DELAYS_MS];
    this.probeIntervalMs =
      typeof options.probeIntervalMs === "number" && Number.isFinite(options.probeIntervalMs)
        ? Math.max(0, Math.floor(options.probeIntervalMs))
        : DEFAULT_AGY_PROBE_INTERVAL_MS;
    this.maxZeroActivityMs =
      typeof options.maxZeroActivityMs === "number" && Number.isFinite(options.maxZeroActivityMs)
        ? Math.max(0, Math.floor(options.maxZeroActivityMs))
        : DEFAULT_AGY_MAX_ZERO_ACTIVITY_MS;
    this.probeProcessTree = options.probeProcessTree ?? defaultAgyProcessTreeProber;
    this.localSessionId = `agy-${randomUUID()}`;
  }

  private resolveRetryDelayMs(attempt: number): number {
    const idx = Math.max(0, attempt - 1);
    if (idx < this.retryDelaysMs.length) {
      return this.retryDelaysMs[idx]!;
    }
    const last = this.retryDelaysMs[this.retryDelaysMs.length - 1] ?? 0;
    const overflowSteps = idx - (this.retryDelaysMs.length - 1);
    const scaled = last * Math.pow(2, overflowSteps);
    return Math.min(Math.max(0, Math.round(scaled)), 3_600_000);
  }

  getRemoteSessionId(): string | undefined {
    return this.remoteSessionId;
  }

  getContextUsage(): WorkerContextUsage | undefined {
    return this.contextUsage ? { ...this.contextUsage } : undefined;
  }

  getPid(): number | undefined {
    return this.activePid;
  }

  private resolveModelContextWindow(): number {
    const modelId = this.modelId;
    if (!modelId || this.builtinModels.length === 0) return 1_000_000;
    const lower = modelId.toLowerCase();
    const matchedModel = this.builtinModels.find(
      (m) => m.id.toLowerCase() === lower || `${m.provider}/${m.id}`.toLowerCase() === lower,
    );
    return matchedModel?.contextWindow ?? 1_000_000;
  }

  private updateContextUsage(usage: AgyNormalizedUsage): WorkerContextUsage {
    const sum = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
    const usedTokens = Math.max(0, Math.round(sum > 0 ? sum : usage.totalTokens));
    const contextWindow = this.resolveModelContextWindow();
    const rawPct = (usedTokens / contextWindow) * 100;
    const percent =
      usedTokens <= 0 ? 0 : rawPct > 0 && rawPct < 1 ? Math.round(rawPct * 10) / 10 : Math.round(rawPct);
    const updatedAt = this.nextTimestamp();
    this.contextUsage = {
      usedTokens,
      contextWindow,
      percent,
      updatedAt,
    };
    return this.contextUsage;
  }

  private resolveProfileDir(): string | undefined {
    if (this.explicitProfileDir) return this.explicitProfileDir;
    const inferred = inferProfileDirFromSessionFile(this.sessionFile);
    const envRaw =
      this.env?.PI_DELEGATION_PROFILE_DIR?.trim() ||
      process.env.PI_DELEGATION_PROFILE_DIR?.trim();
    const envDir = envRaw ? resolve(envRaw) : undefined;
    if (inferred && existsSync(join(inferred, "worker.md"))) return inferred;
    if (envDir && existsSync(join(envDir, "worker.md"))) return envDir;
    return inferred ?? envDir;
  }

  private async buildOutboundPrompt(
    cleanMessage: string,
    isReadOnly: boolean,
    isResume: boolean,
  ): Promise<string> {
    if (isResume) {
      return isReadOnly
        ? `${AGY_READ_ONLY_RESUME_REMINDER}\n\n${cleanMessage}`
        : cleanMessage;
    }

    let workerInstructions = "";
    if (this.firstTurnPromptContent) {
      workerInstructions = this.firstTurnPromptContent.replace(/^\uFEFF/, "").trim();
    } else {
      const profileDir = this.resolveProfileDir();
      let promptPath: string | undefined;
      if (this.firstTurnPromptFile) {
        promptPath = isAbsolute(this.firstTurnPromptFile)
          ? this.firstTurnPromptFile
          : profileDir
            ? join(profileDir, this.firstTurnPromptFile)
            : resolve(this.firstTurnPromptFile);
      } else if (profileDir) {
        promptPath = join(profileDir, "worker.md");
      }
      if (promptPath && existsSync(promptPath)) {
        try {
          workerInstructions = (await readFile(promptPath, "utf8"))
            .replace(/^\uFEFF/, "")
            .trim();
        } catch {
          // Best-effort read of first-turn instructions; proceed without crashing.
        }
      }
    }

    const parts: string[] = [];
    if (workerInstructions) parts.push(workerInstructions);
    if (isReadOnly) parts.push(AGY_READ_ONLY_FIRST_TURN_CONSTRAINT);
    parts.push(cleanMessage);
    return parts.join("\n\n");
  }

  private persistRemoteSessionMarker(convId: string): Promise<void> {
    if (!this.sessionFile) return Promise.resolve();
    const targetPath = this.sessionFile;
    const line = `${JSON.stringify({
      type: "remote_session",
      remoteSessionId: convId,
      timestamp: new Date().toISOString(),
    })}\n`;
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(targetPath), { recursive: true });
        await appendFile(targetPath, line, "utf8");
      });
    return this.writeQueue;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.hydrateFromSessionFile();
    this.started = true;
  }

  async stop(): Promise<void> {
    this.followUpQueue.length = 0;
    if (this.streaming || this.activeRunPromise) {
      await this.abort();
    }
    await this.writeQueue.catch(() => {});
    this.started = false;
  }

  onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: Record<string, unknown>): void {
    const typed = event as unknown as JsonAgentSessionEvent;
    for (const listener of [...this.listeners]) {
      listener(typed);
    }
  }

  /**
   * Emit a lightweight per-step LLM-reply-end anchor. agy-cli does not emit a native
   * assistant `message_end` between the tool-call steps of one agent run, so the bridge
   * needs this signal to reset its "since last LLM reply" (Δ) timer accurately.
   */
  private emitLlmReplyEnd(): void {
    this.emit({ type: "llm_reply_end", timestamp: Date.now() });
  }

  private nextTimestamp(): number {
    const now = Date.now();
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1;
    return this.lastTimestamp;
  }

  private async hydrateFromSessionFile(): Promise<void> {
    if (!this.sessionFile) return;
    if (!existsSync(this.sessionFile)) {
      await mkdir(dirname(this.sessionFile), { recursive: true });
      const header = {
        type: "header",
        id: this.localSessionId,
        backend: "agy-cli",
        timestamp: new Date().toISOString(),
      };
      await writeFile(this.sessionFile, `${JSON.stringify(header)}\n`, "utf8");
      return;
    }

    try {
      const info = await stat(this.sessionFile);
      if (info.size === 0) {
        const header = {
          type: "header",
          id: this.localSessionId,
          backend: "agy-cli",
          timestamp: new Date().toISOString(),
        };
        await writeFile(this.sessionFile, `${JSON.stringify(header)}\n`, "utf8");
        return;
      }

      this.entries.length = 0;
      this.messages.length = 0;
      await forEachJsonlLine(this.sessionFile, (trimmed) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        if (
          typeof parsed.remoteSessionId === "string" &&
          parsed.remoteSessionId.trim() &&
          !this.remoteSessionId
        ) {
          this.remoteSessionId = parsed.remoteSessionId.trim();
        }
        const msg = isRecord(parsed.message) ? parsed.message : parsed.role ? parsed : undefined;
        if (!msg || typeof msg.role !== "string") return;

        const ts = toTimestamp(parsed.timestamp ?? msg.timestamp);
        if (ts !== undefined && ts > this.lastTimestamp) {
          this.lastTimestamp = ts;
        }
        this.entrySeq += 1;
        const id = typeof parsed.id === "string" ? parsed.id : `agy-e${this.entrySeq}`;
        this.messages.push(msg);
        const entryTimestamp =
          typeof parsed.timestamp === "string" || typeof parsed.timestamp === "number"
            ? parsed.timestamp
            : ts;
        this.entries.push({
          id,
          type: "message",
          ...(entryTimestamp !== undefined ? { timestamp: entryTimestamp } : {}),
          message: msg,
        });
        if (msg.role === "assistant") {
          const hydratedUsage = normalizeAgyUsage(msg.usage);
          if (hydratedUsage) {
            this.updateContextUsage(hydratedUsage);
          }
          if (Array.isArray(msg.content)) {
            const textParts = msg.content
              .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
              .filter(Boolean)
              .join("\n");
            if (textParts) this.lastAssistant = textParts;
          }
        }
      });
    } catch {
      // Best-effort hydration; new entries will still be appended cleanly.
    }
  }

  private enqueueSessionEntry(entry: RpcSessionEntryLike): Promise<void> {
    if (!this.sessionFile) return Promise.resolve();
    const targetPath = this.sessionFile;
    const payload = {
      type: "message",
      id: entry.id,
      timestamp:
        typeof entry.timestamp === "number"
          ? new Date(entry.timestamp).toISOString()
          : entry.timestamp,
      ...(this.remoteSessionId ? { remoteSessionId: this.remoteSessionId } : {}),
      message: entry.message,
    };
    const line = `${JSON.stringify(payload)}\n`;
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(targetPath), { recursive: true });
        await appendFile(targetPath, line, "utf8");
      });
    return this.writeQueue;
  }

  async prompt(
    message: string,
    _images?: unknown[],
    streamingBehavior?: "steer" | "followUp",
  ): Promise<string> {
    if (!this.started) {
      throw new Error("AgyCliAdapter is not started");
    }
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Prompt message cannot be empty");
    }

    if (this.streaming) {
      if (streamingBehavior === "followUp") {
        this.followUpQueue.push(message);
        return "queued";
      }
      throw new Error(
        "agy-cli worker is currently running a turn and does not support live streaming steer/prompt. Wait for the turn to settle or call task_abort first.",
      );
    }

    this.streaming = true;
    const controller = new AbortController();
    this.activeAbort = controller;
    let runPromise!: Promise<void>;
    runPromise = this.runLoop(message, controller, () => this.activeRunPromise === runPromise);
    this.activeRunPromise = runPromise;
    return "started";
  }

  async steer(_message: string, _images?: unknown[]): Promise<string> {
    throw new Error(
      "agy-cli backend does not support live steering while a turn is running. Wait for the current turn to settle, or call task_abort first.",
    );
  }

  async followUp(message: string, _images?: unknown[]): Promise<string> {
    if (this.streaming) {
      this.followUpQueue.push(message);
      return "queued";
    }
    return this.prompt(message);
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    const followUp = this.followUpQueue.splice(0, this.followUpQueue.length);
    return { steering: [], followUp };
  }

  async abort(): Promise<void> {
    this.followUpQueue.length = 0;
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort();
    }
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
  }

  private async runLoop(
    initialMessage: string,
    initialController: AbortController,
    isCurrentRun: () => boolean,
  ): Promise<void> {
    try {
      await this.runSingleTurn(initialMessage, initialController);
      while (this.started && !initialController.signal.aborted && this.followUpQueue.length > 0) {
        // P1-9: pass through the cross-process stagger gate, not a local sleep loop.
        await awaitActivePauseRelease(initialController.signal);
        if (!this.started || initialController.signal.aborted) break;
        const nextMessage = this.followUpQueue.shift()!;
        const nextController = new AbortController();
        this.activeAbort = nextController;
        await this.runSingleTurn(nextMessage, nextController);
        if (nextController.signal.aborted) break;
      }
    } finally {
      if (isCurrentRun()) {
        this.streaming = false;
        this.activeAbort = undefined;
        this.activeRunPromise = undefined;
      }
    }
  }

  private emitAgentSettled(controller: AbortController, aborted: boolean): void {
    if (aborted || this.followUpQueue.length === 0 || !this.started) {
      this.streaming = false;
      if (this.activeAbort === controller) {
        this.activeAbort = undefined;
      }
    }
    this.emit({ type: "agent_settled", aborted });
  }

  private async commitTerminalAssistantMessage(params: {
    controller: AbortController;
    content: Array<{ type: "text"; text: string }>;
    stopReason: "stop" | "error";
    errorMessage?: string;
    usage?: AgyNormalizedUsage;
    model?: string;
  }): Promise<void> {
    const assistantTs = this.nextTimestamp();
    this.entrySeq += 1;
    const message: Record<string, unknown> = {
      role: "assistant",
      content: params.content,
      stopReason: params.stopReason,
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
      ...(params.usage ? { usage: params.usage } : {}),
      timestamp: assistantTs,
      ...(params.model ? { model: `${this.defaultProvider}/${params.model}` } : {}),
    };
    const entry: RpcSessionEntryLike = {
      id: `agy-e${this.entrySeq}`,
      type: "message",
      timestamp: assistantTs,
      message,
    };
    this.messages.push(message);
    this.entries.push(entry);
    await this.enqueueSessionEntry(entry);

    this.emit({ type: "message_end", message, timestamp: assistantTs });
    // Terminal fallback: a successful (non-error/abort) commit is always a valid reply end,
    // even if no per-step anchor fired (e.g. single-step responses without stream events).
    if (params.stopReason !== "error") this.emitLlmReplyEnd();
    this.emit({
      type: "agent_end",
      messages: [message],
      willRetry: false,
      timestamp: this.nextTimestamp(),
    });
    this.emitAgentSettled(params.controller, false);
  }

  private async runSingleTurn(message: string, controller: AbortController): Promise<void> {
    // Yield one microtask so WorkerManager.dispatch()/steer() marks the task RUNNING
    // before lifecycle events are delivered.
    await Promise.resolve();

    const userTs = this.nextTimestamp();
    this.entrySeq += 1;
    const userMessage: Record<string, unknown> = {
      role: "user",
      content: [{ type: "text", text: message }],
      timestamp: userTs,
    };
    const userEntry: RpcSessionEntryLike = {
      id: `agy-e${this.entrySeq}`,
      type: "message",
      timestamp: userTs,
      message: userMessage,
    };
    this.messages.push(userMessage);
    this.entries.push(userEntry);
    await this.enqueueSessionEntry(userEntry);

    if (controller.signal.aborted) {
      this.emitAgentSettled(controller, true);
      return;
    }

    this.emit({ type: "agent_start" });
    this.emit({ type: "turn_start" });

    const model = this.modelId;
    const effort = mapThinkingToAgyEffort(this.thinkingLevel);
    const { mode, skipPermissions, sandbox } = resolveAgyMode(this.tools, {
      readOnly: this.readOnly,
    });
    const isReadOnly = mode === "auto";
    const parsedTimeoutMs = parseDurationMs(this.timeout);
    const runnerTimeoutMs = parsedTimeoutMs !== undefined ? parsedTimeoutMs + 30_000 : undefined;

    this.turnSeq += 1;
    const turnId = this.turnSeq;
    const pendingRemoteSyncs: Promise<void>[] = [];

    const recordRemoteSessionId = (rawId: unknown): void => {
      const convId = typeof rawId === "string" ? rawId.trim() : "";
      if (!convId || convId === this.remoteSessionId) return;
      this.remoteSessionId = convId;
      void this.persistRemoteSessionMarker(convId);
      if (this.onRemoteSessionId) {
        try {
          const maybePromise = this.onRemoteSessionId(convId);
          if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === "function") {
            pendingRemoteSyncs.push(Promise.resolve(maybePromise).catch(() => {}));
          }
        } catch {
          // Non-fatal persistence callback error.
        }
      }
    };

    const settleAborted = async (): Promise<void> => {
      await Promise.allSettled(pendingRemoteSyncs.splice(0));
      await this.writeQueue.catch(() => {});
      this.emitAgentSettled(controller, true);
    };

    let lastProbeDiagnosticAcrossRetries: AgyProbeDiagnostic | undefined;

    for (let retryAttempt = 0; ; retryAttempt += 1) {
      const resumeId = this.remoteSessionId;
      const stepToolCallIds = new Map<number, string>();
      const startedTools = new Map<string, { toolName: string }>();
      const endedToolIds = new Set<string>();
      const toolIdPrefix =
        retryAttempt === 0 ? `agy-t${turnId}` : `agy-t${turnId}-r${retryAttempt}`;
      let toolSeq = 0;
      let emittedMessageStart = false;
      /** True while an agent_response / thinking step is streaming (LLM reply in progress). */
      let llmReplyStepActive = false;
      let streamedAssistantText = "";
      let lastStepUsage: AgyNormalizedUsage | undefined;
      let resultUsage: AgyNormalizedUsage | undefined;
      let streamResultPayload: Record<string, unknown> | undefined;
      let streamErrorText = "";
      let sawStreamEvents = false;
      const streamedLines: string[] = [];
      let stalledDiagnostic: AgyProbeDiagnostic | undefined;

      const attemptController = new AbortController();
      const onOuterAbort = (): void => {
        if (!attemptController.signal.aborted) {
          attemptController.abort();
        }
      };
      if (controller.signal.aborted) {
        attemptController.abort();
      } else {
        controller.signal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const probe = createAgyActivityProbeController({
        probeIntervalMs: this.probeIntervalMs,
        maxZeroActivityMs: this.maxZeroActivityMs,
        prober: this.probeProcessTree,
        onActivitySample: ({ sample, silentMs }) => {
          this.emit({
            type: "probe_activity",
            childPids: sample.childPids,
            cpuTimeMs: sample.cpuTimeMs,
            ioBytes: sample.ioBytes,
            silentMs,
          });
        },
        onStalled: (diag) => {
          if (stalledDiagnostic || controller.signal.aborted) return;
          stalledDiagnostic = diag;
          if (!attemptController.signal.aborted) {
            attemptController.abort();
          }
        },
      });

      this.activeProbe = probe;
      const handleNdjsonLine = (trimmedLine: string, abortedOnly: boolean): void => {
        if (!trimmedLine.startsWith("{")) {
          probe.recordStreamEventSummary(trimmedLine);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmedLine);
        } catch {
          probe.recordStreamEventSummary(trimmedLine);
          return;
        }
        if (!isRecord(parsed) || typeof parsed.event !== "string") return;
        const eventName = parsed.event.trim().toLowerCase();
        sawStreamEvents = true;

        if (eventName === "init") {
          const initObj = isRecord(parsed.init) ? parsed.init : undefined;
          const convId = firstNonEmptyString(parsed.conversation_id, initObj?.conversation_id);
          probe.recordStreamEventSummary(`init(${convId ?? "ok"})`);
          recordRemoteSessionId(parsed.conversation_id ?? initObj?.conversation_id);
          return;
        }

        if (eventName === "error") {
          recordRemoteSessionId(parsed.conversation_id);
          const errDetail = extractErrorText(parsed.error ?? parsed.message ?? parsed);
          probe.recordStreamEventSummary(`error(${errDetail || "unknown"})`);
          if (errDetail) streamErrorText = errDetail;
          return;
        }

        if (eventName === "step_update") {
          const step = isRecord(parsed.step_update) ? parsed.step_update : parsed;
          recordRemoteSessionId(step.conversation_id ?? parsed.conversation_id);
          const stepType =
            typeof step.step_type === "string" ? step.step_type.trim().toLowerCase() : "";
          const state = typeof step.state === "string" ? step.state.trim().toUpperCase() : "";
          if (stepType === "tool") {
            const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
            const toolName =
              firstNonEmptyString(step.tool_name, toolInfo?.name, "tool") ?? "tool";
            probe.recordStreamEventSummary(`step_update(tool:${toolName}:${state || "ACTIVE"})`);
          } else if (stepType) {
            probe.recordStreamEventSummary(`step_update(${stepType}${state ? `:${state}` : ""})`);
          }
          if (abortedOnly) return;

          if (stepType === "tool") {
            // Switching from an LLM step to a tool call closes that reply.
            if (llmReplyStepActive) {
              this.emitLlmReplyEnd();
              llmReplyStepActive = false;
            }
            const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
            const toolName =
              firstNonEmptyString(step.tool_name, toolInfo?.name, "tool") ?? "tool";
            const stepIndex =
              typeof step.step_index === "number" && Number.isFinite(step.step_index)
                ? step.step_index
                : undefined;
            const explicitCallId = firstNonEmptyString(
              step.tool_call_id,
              step.call_id,
              toolInfo?.call_id,
              toolInfo?.id,
            );
            let toolCallId =
              explicitCallId ??
              (stepIndex !== undefined ? stepToolCallIds.get(stepIndex) : undefined);
            if (!toolCallId) {
              toolSeq += 1;
              toolCallId =
                stepIndex !== undefined
                  ? `${toolIdPrefix}-step-${stepIndex}`
                  : `${toolIdPrefix}-tool-${toolSeq}`;
              if (stepIndex !== undefined) {
                stepToolCallIds.set(stepIndex, toolCallId);
              }
            }
            const rawParams = toolInfo?.parameters ?? toolInfo?.args ?? step.parameters ?? step.args;
            const argsSummary = summarizeToolArgs(rawParams);

            if (state === "ACTIVE") {
              if (!startedTools.has(toolCallId)) {
                startedTools.set(toolCallId, { toolName });
                this.emit({
                  type: "tool_execution_start",
                  toolCallId,
                  toolName,
                  args: argsSummary,
                });
              } else if (toolInfo?.output !== undefined) {
                this.emit({
                  type: "tool_execution_update",
                  toolCallId,
                  toolName,
                  args: argsSummary,
                  partialResult: buildAgyToolResultPayload(toolInfo.output, undefined, undefined, false),
                });
              }
            } else if (state === "DONE" || state === "ERROR") {
              if (!startedTools.has(toolCallId)) {
                startedTools.set(toolCallId, { toolName });
                this.emit({
                  type: "tool_execution_start",
                  toolCallId,
                  toolName,
                  args: argsSummary,
                });
              }
              if (!endedToolIds.has(toolCallId)) {
                endedToolIds.add(toolCallId);
                const rawError = toolInfo?.error ?? step.error;
                const isError = state === "ERROR" || Boolean(extractErrorText(rawError));
                const durationSeconds =
                  typeof step.duration_seconds === "number" && Number.isFinite(step.duration_seconds)
                    ? step.duration_seconds
                    : undefined;
                const durationMs =
                  durationSeconds !== undefined ? Math.round(durationSeconds * 1_000) : undefined;
                const toolResult = buildAgyToolResultPayload(
                  toolInfo?.output,
                  rawError,
                  durationSeconds,
                  isError,
                );
                this.emit({
                  type: "tool_execution_end",
                  toolCallId,
                  toolName,
                  isError,
                  result: toolResult,
                  ...(durationMs !== undefined ? { durationMs } : {}),
                });
              }
            }
            return;
          }

          if (stepType === "agent_response") {
            const usageObj = normalizeAgyUsage(step.usage ?? parsed.usage);
            if (usageObj) {
              lastStepUsage = usageObj;
              this.updateContextUsage(usageObj);
            }

            const textDelta =
              typeof step.text_delta === "string"
                ? step.text_delta
                : typeof step.delta === "string"
                  ? step.delta
                  : undefined;

            // Track the in-progress LLM reply so a subsequent tool/result switch can
            // anchor the Δ timer even when this backend never emits a `message_end`.
            if ((textDelta && textDelta.length > 0) || state === "ACTIVE") {
              llmReplyStepActive = true;
            }
            if (state === "DONE" || (usageObj && !textDelta)) {
              if (llmReplyStepActive) {
                this.emitLlmReplyEnd();
                llmReplyStepActive = false;
              }
            }

            if (
              !emittedMessageStart &&
              ((textDelta && textDelta.length > 0) || state === "ACTIVE" || state === "DONE")
            ) {
              emittedMessageStart = true;
              this.emit({
                type: "message_start",
                message: {
                  role: "assistant",
                  content: [],
                  ...(model ? { model: `${this.defaultProvider}/${model}` } : {}),
                },
              });
            }

            if (textDelta !== undefined && textDelta.length > 0) {
              streamedAssistantText += textDelta;
              this.emit({
                type: "message_update",
                usage: usageObj ?? {},
                ...(usageObj ? { message: { role: "assistant", usage: usageObj } } : {}),
                assistantMessageEvent: {
                  type: "text_delta",
                  contentIndex: 0,
                  delta: textDelta,
                },
              });
            } else if (usageObj) {
              this.emit({
                type: "message_update",
                usage: usageObj,
                message: { role: "assistant", usage: usageObj },
                assistantMessageEvent: {
                  type: "text_end",
                  contentIndex: 0,
                  content: streamedAssistantText,
                },
              });
            }
            return;
          }

          if (stepType === "thinking") {
            const thinkingDelta =
              typeof step.thinking_delta === "string"
                ? step.thinking_delta
                : typeof step.text_delta === "string"
                  ? step.text_delta
                  : undefined;
            if (thinkingDelta && thinkingDelta.length > 0) {
              this.emit({
                type: "message_update",
                usage: {},
                assistantMessageEvent: {
                  type: "thinking_delta",
                  contentIndex: 0,
                  delta: thinkingDelta,
                },
              });
            }
          }
          return;
        }

        if (eventName === "result") {
          // A result event closes any in-flight LLM reply step.
          if (llmReplyStepActive) {
            this.emitLlmReplyEnd();
            llmReplyStepActive = false;
          }
          const resObj = isRecord(parsed.result) ? parsed.result : parsed;
          probe.recordStreamEventSummary(
            `result(${typeof resObj.status === "string" ? resObj.status : "done"})`,
          );
          recordRemoteSessionId(resObj.conversation_id ?? parsed.conversation_id);
          const usageObj = normalizeAgyUsage(resObj.usage ?? parsed.usage);
          if (usageObj) {
            resultUsage = usageObj;
            if (!lastStepUsage) {
              this.updateContextUsage(usageObj);
            }
          }
          streamResultPayload = resObj;
        }
      };

      let result: AgyProcessResult;
      let spilledFileForCleanup: string | undefined;
      try {
        const outboundPrompt = await this.buildOutboundPrompt(
          message,
          isReadOnly,
          Boolean(resumeId),
        );
        if (controller.signal.aborted) {
          await settleAborted();
          return;
        }
        const spilled = await maybeSpillAgyPrompt(outboundPrompt, this.cwd, this.spillDir);
        spilledFileForCleanup = spilled.spilledFile;
        if (controller.signal.aborted) {
          await settleAborted();
          return;
        }
        const addDirs = [
          ...this.addDirs,
          ...(spilled.extraAddDir ? [spilled.extraAddDir] : []),
        ];
        const args = buildAgyArgs({
          mode,
          model,
          timeout: this.timeout,
          effort,
          skipPermissions,
          sandbox,
          addDirs,
          resumeId,
          promptArg: spilled.promptArg,
        });

        result = await this.runner({
          command: this.agyBin,
          args,
          cwd: this.cwd,
          env: this.env,
          timeoutMs: runnerTimeoutMs,
          signal: attemptController.signal,
          probeIntervalMs: this.probeIntervalMs,
          maxZeroActivityMs: this.maxZeroActivityMs,
          probeProcessTree: this.probeProcessTree,
          probeManagedByCaller: true,
          onSpawnPid: (pid) => {
            this.activePid = pid;
            probe.attachPid(pid);
          },
          onStdoutChunk: () => {
            probe.notifyStreamActivity();
          },
          onStderrChunk: (chunk) => {
            const trimmed = chunk.trim();
            probe.notifyStreamActivity(trimmed ? `stderr: ${trimmed}` : undefined);
          },
          onStderrLine: (line) => {
            this.emit({ type: "stderr_line", line, timestamp: Date.now() });
          },
          onStdoutLine: (rawLine) => {
            probe.notifyStreamActivity();
            const trimmed = rawLine.trim();
            if (!trimmed) return;
            streamedLines.push(trimmed);
            handleNdjsonLine(trimmed, controller.signal.aborted);
          },
        });
      } catch (error) {
        const errText = error instanceof Error ? error.message : String(error);
        result = {
          exitCode: -1,
          stdout: "",
          stderr: errText,
          aborted: controller.signal.aborted,
        };
      } finally {
        probe.dispose();
        this.activeProbe = undefined;
        this.activePid = undefined;
        controller.signal.removeEventListener("abort", onOuterAbort);
        // Cleanup hook #1: unlink the spilled prompt file on every terminal path
        // (success, error, timeout, or task_abort) as soon as the runner settles.
        if (spilledFileForCleanup) {
          try {
            await unlink(spilledFileForCleanup);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
              // Best-effort cleanup; a locked/late file must not fail the turn.
            }
          }
        }
      }

      this.lastStderr = result.stderr ?? "";

      const effectiveProbeDiagnostic = stalledDiagnostic ?? result.probeDiagnostic;
      if (effectiveProbeDiagnostic) {
        lastProbeDiagnosticAcrossRetries = effectiveProbeDiagnostic;
      }
      const isStalledRun =
        !controller.signal.aborted &&
        (Boolean(stalledDiagnostic) || result.stalled === true);
      const isAbortedRun =
        controller.signal.aborted || (!isStalledRun && result.aborted === true);
      const allNonEmptyLines = (result.stdout ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const hasStreamedPrefix =
        streamedLines.length > 0 &&
        allNonEmptyLines.length >= streamedLines.length &&
        streamedLines.every((line, idx) => allNonEmptyLines[idx] === line);
      const linesToReplay = hasStreamedPrefix
        ? allNonEmptyLines.slice(streamedLines.length)
        : streamedLines.length === 0
          ? allNonEmptyLines
          : allNonEmptyLines.filter(
              (line, idx) => !(idx < streamedLines.length && streamedLines[idx] === line),
            );
      for (const line of linesToReplay) {
        handleNdjsonLine(line, isAbortedRun);
      }

      const closeDanglingTools = (isError: boolean): void => {
        for (const [toolCallId, meta] of startedTools) {
          if (!endedToolIds.has(toolCallId)) {
            endedToolIds.add(toolCallId);
            this.emit({
              type: "tool_execution_end",
              toolCallId,
              toolName: meta.toolName,
              isError,
              result: { content: [] },
            });
          }
        }
      };

      if (isAbortedRun) {
        if (!this.remoteSessionId && result.stdout) {
          const legacyAborted = extractAgyJsonPayload(result.stdout);
          if (legacyAborted && typeof legacyAborted.conversation_id === "string") {
            recordRemoteSessionId(legacyAborted.conversation_id);
          }
        }
        closeDanglingTools(true);
        await settleAborted();
        return;
      }

      const payload = streamResultPayload ?? extractAgyJsonPayload(result.stdout ?? "");
      if (payload && typeof payload.conversation_id === "string") {
        recordRemoteSessionId(payload.conversation_id);
      }
      await Promise.allSettled(pendingRemoteSyncs.splice(0));

      const payloadResultUsage = normalizeAgyUsage(payload?.usage) ?? resultUsage;
      // Latest step_update usage wins (matches the streaming ctx update above); the payload
      // result usage is only a fallback when no step usage was reported, otherwise multi-step
      // runs would inflate ctx by the accumulated result totals.
      const effectiveUsage = lastStepUsage ?? payloadResultUsage;
      if (effectiveUsage) {
        this.updateContextUsage(effectiveUsage);
      }

      const rawStatus = payload && typeof payload.status === "string" ? payload.status.trim() : "";
      const payloadError = extractErrorText(payload?.error);
      const isSuccess =
        !isStalledRun &&
        result.exitCode === 0 &&
        rawStatus.toUpperCase() === "SUCCESS" &&
        !payloadError &&
        !result.timedOut;

      closeDanglingTools(!isSuccess);

      if (isSuccess) {
        if (retryAttempt > 0) {
          this.emit({
            type: "auto_retry_end",
            attempt: retryAttempt,
            success: true,
          });
        }
        const payloadResponse = typeof payload?.response === "string" ? payload.response : "";
        const responseText = payloadResponse || streamedAssistantText;
        this.lastAssistant = responseText;
        await this.commitTerminalAssistantMessage({
          controller,
          content: [{ type: "text", text: responseText }],
          stopReason: "stop",
          usage: effectiveUsage,
          model,
        });
        return;
      }

      let errorMessage: string;
      if (isStalledRun && effectiveProbeDiagnostic) {
        errorMessage = formatAgyProbeDiagnostic(effectiveProbeDiagnostic);
      } else if (isStalledRun) {
        errorMessage = "agy process stalled (remote connection half-open / zero activity)";
      } else if (result.timedOut) {
        errorMessage = `agy timed out (timeout=${this.timeout})`;
      } else if (payloadError) {
        errorMessage = payloadError;
      } else if (streamErrorText) {
        errorMessage = streamErrorText;
      } else if (!payload) {
        errorMessage =
          result.exitCode !== 0
            ? `agy exited with code ${result.exitCode ?? "null"}`
            : sawStreamEvents
              ? "agy stream-json ended without a result event"
              : "Failed to parse JSON output from agy stdout";
      } else {
        errorMessage = `agy failed (status=${rawStatus || "UNKNOWN"}, exitCode=${result.exitCode ?? "null"})`;
      }

      const stderrTail = (result.stderr ?? "")
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-3)
        .join(" | ")
        .slice(0, 320);
      if (stderrTail && !errorMessage.includes(stderrTail)) {
        errorMessage = `${errorMessage} [stderr: ${stderrTail}]`;
      }

      const combinedErrorText = [errorMessage, result.stderr ?? "", payloadError, streamErrorText]
        .filter(Boolean)
        .join("\n");
      const canRetry = !isFatalAgyError(combinedErrorText) && retryAttempt < this.maxRetries;

      if (canRetry) {
        const nextAttempt = retryAttempt + 1;
        const delayMs = this.resolveRetryDelayMs(nextAttempt);
        this.emit({
          type: "auto_retry_start",
          attempt: nextAttempt,
          maxAttempts: this.maxRetries,
          delayMs,
          errorMessage,
        });
        const wokeCleanly = await sleepWithAbort(delayMs, controller.signal);
        if (!wokeCleanly || controller.signal.aborted) {
          await settleAborted();
          return;
        }
        continue;
      }

      if (retryAttempt > 0) {
        if (!effectiveProbeDiagnostic && lastProbeDiagnosticAcrossRetries) {
          errorMessage = `${errorMessage} | priorProbe: ${formatAgyProbeDiagnostic(lastProbeDiagnosticAcrossRetries)}`;
        }
        errorMessage = `${errorMessage} [retries=${retryAttempt}/${this.maxRetries}]`;
        this.emit({
          type: "auto_retry_end",
          attempt: retryAttempt,
          success: false,
          finalError: errorMessage,
        });
      }

      const payloadPartial = typeof payload?.response === "string" ? payload.response : "";
      const partialText = payloadPartial || streamedAssistantText;
      if (partialText) this.lastAssistant = partialText;
      await this.commitTerminalAssistantMessage({
        controller,
        content: partialText ? [{ type: "text", text: partialText }] : [],
        stopReason: "error",
        errorMessage,
        usage: effectiveUsage,
        model,
      });
      return;
    }
  }

  async getState(): Promise<RpcSessionState> {
    const contextWindow = this.resolveModelContextWindow();
    return {
      model: (this.modelId
        ? { provider: this.defaultProvider, id: this.modelId, contextWindow }
        : undefined) as unknown as RpcSessionState["model"],
      thinkingLevel: this.thinkingLevel as unknown as RpcSessionState["thinkingLevel"],
      isStreaming: this.streaming,
      isCompacting: false,
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      sessionFile: this.sessionFile,
      sessionId: this.remoteSessionId ?? this.localSessionId,
      autoCompactionEnabled: false,
      messageCount: this.messages.length,
      pendingMessageCount: this.followUpQueue.length,
    };
  }

  async getLastAssistantText(): Promise<string | null> {
    return this.lastAssistant;
  }

  async getMessages(): Promise<unknown[]> {
    return [...this.messages];
  }

  async getEntries(): Promise<{ entries: RpcSessionEntryLike[]; leafId: string | null }> {
    const last = this.entries[this.entries.length - 1];
    return {
      entries: [...this.entries],
      leafId: last?.id ?? null,
    };
  }

  getStderr(): string {
    return this.lastStderr;
  }

  async respondToUi(_requestId: string, _payload: UiResponsePayload): Promise<void> {
    throw new Error("agy-cli backend does not support interactive UI responses");
  }

  async setModel(_provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    this.modelId = stripAgyProviderPrefix(modelId, this.thinkingLevel, {
      defaultModel: this.defaultModel,
      normalizeModel: this.normalizeModelFn,
    });
    return { provider: this.defaultProvider, id: this.modelId ?? "" };
  }

  async getAvailableModels(): Promise<
    Array<{
      provider: string;
      id: string;
      name?: string;
      contextWindow?: number;
      reasoning?: boolean;
    }>
  > {
    const catalog: Array<{
      provider: string;
      id: string;
      name?: string;
      contextWindow?: number;
      reasoning?: boolean;
    }> = this.builtinModels.map((m) => ({ ...m }));
    if (
      this.modelId &&
      !catalog.some((m) => m.id.toLowerCase() === this.modelId!.toLowerCase())
    ) {
      catalog.unshift({
        provider: this.defaultProvider,
        id: this.modelId,
        name: this.modelId,
        contextWindow: 1_000_000,
        reasoning: true,
      });
    }
    return catalog;
  }

  async setThinkingLevel(level: WorkerThinkingLevel): Promise<void> {
    this.thinkingLevel = level;
  }

  async getAvailableThinkingLevels(): Promise<WorkerThinkingLevel[]> {
    return [...AGY_THINKING_LEVELS];
  }

  /** P1-9: reset zero-activity probe baselines after a soft-pause freeze. */
  resetProbeBaseline(): void {
    if (!this.activeProbe) return;
    if (this.activePid && this.activePid > 0) {
      this.activeProbe.attachPid(this.activePid);
    } else {
      this.activeProbe.notifyStreamActivity();
    }
  }

  async promptAndWait(
    message: string,
    images?: unknown[],
    timeout = 60_000,
  ): Promise<JsonAgentSessionEvent[]> {
    const collected: JsonAgentSessionEvent[] = [];
    // A11: timeout excludes frozen intervals so a pause cannot trigger a false timeout.
    const startedAt = Date.now();
    const startedOffset = getGlobalPausedOffsetMs(startedAt);
    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let settled = false;
    const cleanup = (): void => {
      if (timer) clearInterval(timer);
      unsub?.();
    };
    const done = new Promise<JsonAgentSessionEvent[]>((resolvePromise, rejectPromise) => {
      timer = setInterval(() => {
        const elapsedActive =
          Date.now() - startedAt - (getGlobalPausedOffsetMs() - startedOffset);
        if (elapsedActive < timeout) return;
        cleanup();
        rejectPromise(new Error(`AgyCliAdapter promptAndWait timed out (${timeout}ms)`));
      }, STW_POLL_INTERVAL_MS);
      timer.unref?.();
      unsub = this.onEvent((event) => {
        collected.push(event);
        if (asHostEventLike(event)?.type === "agent_settled") {
          cleanup();
          resolvePromise(collected);
        }
      });
    });
    void done.catch(() => {});
    try {
      await this.prompt(message, images);
    } catch (error) {
      cleanup();
      throw error;
    }
    return done;
  }

  async getHistory(query: WorkerHistoryQuery = {}): Promise<WorkerHistoryEntry[]> {
    if (query.entryId) {
      const mapped = this.entries
        .map((entry, index) =>
          historyEntryFromMessage(entry.message, index, {
            id: entry.id,
            timestamp: entry.timestamp,
            source: "online",
          }),
        )
        .filter((entry): entry is WorkerHistoryEntry => Boolean(entry));
      return filterHistoryEntries(correlateToolResults(mapped), query);
    }
    const cursor = parseSinceCursor(query.since);
    if (cursor.entryId || cursor.timestamp !== undefined) {
      const mapped = this.entries
        .map((entry, index) =>
          historyEntryFromMessage(entry.message, index, {
            id: entry.id,
            timestamp: entry.timestamp,
            source: "online",
          }),
        )
        .filter((entry): entry is WorkerHistoryEntry => Boolean(entry));
      return filterHistoryEntries(correlateToolResults(mapped), query);
    }

    const mapped = this.messages
      .map((msg, index) => historyEntryFromMessage(msg, index, { source: "online" }))
      .filter((entry): entry is WorkerHistoryEntry => Boolean(entry));
    return filterHistoryEntries(correlateToolResults(mapped), query);
  }
}
