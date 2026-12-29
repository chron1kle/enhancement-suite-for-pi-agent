/**
 * Frontstage `-web` / `-studio` anti-degeneration guard.
 * On HTTP-200 implicit degeneration, switches to the paired `-studio` with a
 * progressive (300 -> 600 -> 900s) STW-aware hold; on hold expiry at a safe
 * boundary, returns to the preferred `-web` model.
 */
import { isStwPaused, logicalNow } from "./pause-clock.ts";
import {
  DEFAULT_PROGRESSIVE_HOLD_SEC,
  DEFAULT_STUDIO_HOLD_SEC,
  DEFAULT_WEB_TO_STUDIO_PAIRS,
  isImplicitDegeneration,
  resolveWebStudioPair,
  type ErrorHandlingConfig,
} from "./error-rules.ts";

export interface ProxyWebStudioGuardHost {
  on?: (event: string, handler: (...args: any[]) => any) => unknown;
  setModel?: (model: unknown) => unknown;
}

export interface ProxyWebStudioGuardOptions {
  pi: ProxyWebStudioGuardHost;
  getConfig?: () => ErrorHandlingConfig;
  getPreferredWebModel?: () => string | undefined;
  now?: () => number;
  notify?: (message: string, type?: "info" | "warning") => void;
}

interface ModelRef {
  provider: string;
  id: string;
}

function parseModelRef(model: string | undefined): ModelRef | undefined {
  if (!model) return undefined;
  const idx = model.indexOf("/");
  if (idx <= 0) return undefined;
  return { provider: model.slice(0, idx), id: model.slice(idx + 1) };
}

function readModelId(model: unknown): string | undefined {
  if (typeof model === "string") {
    const trimmed = model.trim();
    return trimmed || undefined;
  }
  const rec = asRecord(model);
  if (!rec) return undefined;
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (provider && id) return `${provider}/${id}`;
  return id || undefined;
}

function hasNonEmptyThinkingBlock(content: unknown[]): boolean {
  return content.some((b) => {
    const block = asRecord(b);
    return block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0;
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One-way `-web -> -studio` mapping check (configuration key or `-web` suffix). */
function isWebToStudioMapping(
  web: string,
  studio: string,
  pairs: Record<string, string>,
): boolean {
  if (pairs[web] === studio) return studio.endsWith("-studio");
  return web.endsWith("-web") && studio === `${web.slice(0, -4)}-studio`;
}

function isWebModel(model: string, pairs: Record<string, string>): boolean {
  return model.endsWith("-web") || Object.prototype.hasOwnProperty.call(pairs, model);
}

function assistantTextFromMessage(message: unknown): string {
  const rec = asRecord(message);
  if (!rec) return "";
  if (typeof rec.content === "string") return rec.content;
  if (!Array.isArray(rec.content)) return "";
  return rec.content
    .map((block) => {
      const b = asRecord(block);
      return b?.type === "text" && typeof b.text === "string" ? b.text : "";
    })
    .join("\n");
}

export class ProxyWebStudioGuard {
  private readonly pi: ProxyWebStudioGuardHost;
  private readonly getConfig: () => ErrorHandlingConfig;
  private readonly getPreferredWebModel: () => string | undefined;
  private readonly now: () => number;
  private readonly notify: (message: string, type?: "info" | "warning") => void;
  private holdUntil = 0;
  private holdStudioModel: string | undefined;
  private preferredWebDuringHold: string | undefined;
  private recurrence = 0;
  private lastSwitchAt = 0;
  private enabled = true;
  private inFlight = false;
  private disposed = false;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: ProxyWebStudioGuardOptions) {
    this.pi = options.pi;
    this.getConfig = options.getConfig ?? (() => ({}));
    this.getPreferredWebModel = options.getPreferredWebModel ?? (() => undefined);
    this.now = options.now ?? (() => logicalNow());
    this.notify = options.notify ?? (() => {});
  }

  get isHolding(): boolean {
    return this.holdUntil > this.now();
  }

  get holdRemainingMs(): number {
    return Math.max(0, this.holdUntil - this.now());
  }

  get recurrenceCount(): number {
    return this.recurrence;
  }

  /** Read-only snapshot of any active frontstage `-web -> -studio` hold. */
  getHoldStatus(): {
    active: boolean;
    remainingMs: number;
    studioModel?: string;
    preferredWebModel?: string;
  } {
    const remainingMs = this.holdRemainingMs;
    const active = remainingMs > 0;
    return {
      active,
      remainingMs,
      ...(active && this.holdStudioModel ? { studioModel: this.holdStudioModel } : {}),
      ...(active && this.preferredWebDuringHold
        ? { preferredWebModel: this.preferredWebDuringHold }
        : {}),
    };
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
  }

  /** Attach to frontstage `pi` lifecycle events. Safe when `pi.on` is absent. */
  register(): void {
    if (this.disposed || typeof this.pi.on !== "function") return;
    const attach = (event: string, handler: (...args: any[]) => unknown): void => {
      const maybeUnsub = this.pi.on?.(event, handler);
      if (typeof maybeUnsub === "function") {
        this.unsubscribers.push(maybeUnsub as () => void);
      }
    };
    attach("agent_end", async (event: unknown, ctx: unknown) => {
      try {
        await this.onTurnComplete(event, ctx);
      } catch {
        // Guard errors must never disrupt host turn lifecycle.
      }
    });
    attach("turn_end", async (event: unknown, ctx: unknown) => {
      try {
        await this.onTurnComplete(event, ctx);
      } catch {
        // Guard errors must never disrupt host turn lifecycle.
      }
    });
    attach("before_agent_start", async (event: unknown, ctx: unknown) => {
      try {
        await this.onBeforeAgentStart(event, ctx);
      } catch {
        // Guard errors must never disrupt host turn lifecycle.
      }
    });
  }

  /** Tear down subscriptions, timers, and transient hold state (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.inFlight = false;
    this.holdUntil = 0;
    this.holdStudioModel = undefined;
    this.preferredWebDuringHold = undefined;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Best-effort listener teardown.
      }
    }
  }

  private resolveModelObject(model: string, ctx: unknown): ModelRef | undefined {
    const ref = parseModelRef(model);
    if (!ref) return undefined;
    const registry = asRecord(asRecord(ctx)?.modelRegistry);
    const find = registry?.find;
    if (typeof find === "function") {
      try {
        const found = asRecord(find.call(registry, ref.provider, ref.id));
        if (typeof found?.provider === "string" && typeof found?.id === "string") {
          return { provider: found.provider, id: found.id };
        }
      } catch {
        // Fall through to the plain provider/id reference.
      }
    }
    return ref;
  }

  private async setModel(model: string, ctx: unknown): Promise<boolean> {
    if (typeof this.pi.setModel !== "function") return false;
    const resolved = this.resolveModelObject(model, ctx) ?? parseModelRef(model);
    if (!resolved) return false;
    await this.pi.setModel(resolved);
    return true;
  }

  /** Detect implicit degeneration on final assistant output and switch to paired `-studio`. */
  async onTurnComplete(event: unknown, ctx: unknown): Promise<boolean> {
    if (!this.enabled || isStwPaused()) return false;
    // `agent_end` and `turn_end` both fire for one turn: serialize async setModel calls and
    // suppress re-entrancy while a hold is already active (prevents a single-turn double jump).
    if (this.inFlight || this.isHolding) return false;
    this.inFlight = true;
    try {
      return await this.switchToStudioOnDegeneration(event, ctx);
    } finally {
      this.inFlight = false;
    }
  }

  private async switchToStudioOnDegeneration(event: unknown, ctx: unknown): Promise<boolean> {
    const ev = asRecord(event) ?? {};
    const messages = Array.isArray(ev.messages)
      ? ev.messages
      : ev.message
        ? [ev.message]
        : [];
    const lastAssistant = [...messages].reverse().find((m) => asRecord(m)?.role === "assistant");
    if (!lastAssistant) return false;
    const assistant = asRecord(lastAssistant)!;
    const text = assistantTextFromMessage(lastAssistant);
    const content = Array.isArray(assistant.content) ? assistant.content : [];
    const toolCallCount = content.filter((b) => asRecord(b)?.type === "toolCall").length;
    const hasThinking = hasNonEmptyThinkingBlock(content);
    const ctxRec = asRecord(ctx) ?? {};
    const promptText = typeof ev.prompt === "string"
      ? ev.prompt
      : typeof ctxRec.getSystemPrompt === "function"
        ? String(ctxRec.getSystemPrompt() ?? "")
        : "";
    const config = this.getConfig();
    const contextChars = typeof ev.contextChars === "number" ? ev.contextChars : text.length + promptText.length;
    const messageCount = typeof ev.messageCount === "number" ? ev.messageCount : messages.length;
    const currentModel =
      readModelId(ctxRec.model) ??
      readModelId(ev.model) ??
      this.getPreferredWebModel();

    if (
      !isImplicitDegeneration(
        {
          text,
          hasThinking,
          stopReason: typeof assistant.stopReason === "string" ? assistant.stopReason : "stop",
          toolCallCount,
          contextChars,
          messageCount,
          promptText,
        },
        config,
      )
    ) {
      return false;
    }

    const pairs = config.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS;
    const studio = resolveWebStudioPair(currentModel, pairs);
    // One-way only: resolveWebStudioPair is bidirectional, so never switch a `-studio` model
    // (or an unmapped config key) back to `-web`. Return-to-web happens solely in
    // onBeforeAgentStart once the hold expires.
    if (
      !currentModel ||
      !isWebModel(currentModel, pairs) ||
      !studio ||
      !isWebToStudioMapping(currentModel, studio, pairs)
    ) {
      return false;
    }
    const schedule = config.progressiveHoldSec ?? DEFAULT_PROGRESSIVE_HOLD_SEC;
    const holdSec = schedule[Math.min(this.recurrence, schedule.length - 1)] ?? DEFAULT_STUDIO_HOLD_SEC;
    const switched = await this.setModel(studio, ctx);
    if (!switched) return false;

    // Commit the hold before returning so any concurrent event sees isHolding === true.
    this.holdUntil = this.now() + holdSec * 1_000;
    this.holdStudioModel = studio;
    this.preferredWebDuringHold = resolveWebStudioPair(
      studio,
      pairs,
    ) ?? currentModel;
    this.recurrence = Math.min(this.recurrence + 1, schedule.length - 1);
    this.lastSwitchAt = this.now();
    this.notify(
      `[ui_notice] Detected implicit degeneration on ${currentModel ?? "current model"}; switched to paired ${studio} for ${holdSec}s self-healing hold (progressive ${schedule.join("/")}s on recurrence). If this turn produced an empty greeting, gently retry the request—user history was not duplicated.`,
      "warning",
    );
    return true;
  }

  /** Return to preferred `-web` once the studio hold expires at a safe boundary. */
  async onBeforeAgentStart(_event: unknown, ctx: unknown): Promise<boolean> {
    if (this.disposed || !this.enabled || isStwPaused() || this.inFlight) return false;
    if (this.holdUntil === 0 || this.now() < this.holdUntil) return false;
    const preferred = this.preferredWebDuringHold ?? this.getPreferredWebModel();
    if (!preferred) return false;
    this.inFlight = true;
    try {
      const switched = await this.setModel(preferred, ctx);
      if (!switched) return false;
      // Clear hold state ONLY after returning to preferred `-web` actually succeeded.
      this.holdUntil = 0;
      this.holdStudioModel = undefined;
      this.preferredWebDuringHold = undefined;
      this.notify(`[ui_notice] Studio hold expired; returned to preferred ${preferred}.`, "info");
      return true;
    } finally {
      this.inFlight = false;
    }
  }

  /** Session-start/idle alignment: keep preferred `-web` unless a hold or lock is active. */
  async alignPreferredWebOnSessionStart(ctx: unknown): Promise<boolean> {
    if (!this.enabled || isStwPaused() || this.isHolding) return false;
    const ctxRec = asRecord(ctx);
    if (!ctxRec) return false;
    if (typeof ctxRec.isIdle === "function" && ctxRec.isIdle() !== true) return false;
    const preferred = this.getPreferredWebModel();
    if (!preferred) return false;
    const current = readModelId(ctxRec.model);
    if (!current || current === preferred) return false;
    const config = this.getConfig();
    const pairedStudio = resolveWebStudioPair(
      preferred,
      config.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS,
    );
    const shouldAlign =
      current === pairedStudio;
    if (!shouldAlign) return false;
    const switched = await this.setModel(preferred, ctx);
    if (switched) {
      this.notify(`[ui_notice] Aligned active model to preferred ${preferred}.`, "info");
    }
    return switched;
  }
}
