import { asRecord, extractMessageRecord } from "./record-guards.ts";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { HOLD_PREPEND_QUEUE_CUSTOM_TYPE } from "./types.ts";
import { isSyntheticUserMessage } from "./tool-retention.ts";

/** Collapse whitespace runs so content fingerprints are stable across trivial formatting. */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Ordered toolCall IDs emitted by an assistant message (empty for other roles). */
export function extractAssistantToolCallIds(msg: AgentMessage): string[] {
  const m = extractMessageRecord(msg);
  if (m.role !== "assistant" || !Array.isArray(m.content)) return [];
  const ids: string[] = [];
  for (const block of m.content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "toolCall" && typeof b.id === "string") ids.push(b.id);
  }
  return ids;
}

/** Build a full-content deterministic fingerprint (normalized length + sha256 prefix) for non-toolResult messages. */
function contentFingerprint(m: Record<string, unknown>, ignoreThinking = false): string {
  const parts: string[] = [];
  if (typeof m.summary === "string") parts.push(m.summary);
  if (typeof m.command === "string") parts.push(m.command);
  if (typeof m.output === "string") parts.push(m.output);
  const content = m.content;
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (!ignoreThinking && b.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
      else if (b.type === "image") parts.push("[image]");
      else if (b.type === "toolCall") parts.push(`[toolCall:${typeof b.id === "string" ? b.id : ""}]`);
    }
  }
  const normalized = normalizeText(parts.join(" "));
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `${normalized.length}:${hash}`;
}

/**
 * True when a projected `custom_message` / `role === "custom"` message carries the
 * M10.5b hold-and-prepend queue customType. Such messages are bookkeeping-only and
 * must never participate in identity alignment, folding, or Layer 1 task boundaries.
 */
export function isIgnoredHoldQueueMessage(msg: AgentMessage | undefined): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = extractMessageRecord(msg);
  return m.role === "custom" && m.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
}

/**
 * Strong identity signature used to align canonical branch messages against `event.messages`.
 *
 * - `toolResult`: role + toolCallId + timestamp ONLY. `applyToolRetention` and
 *   `applyStubToolResults` replace toolResult payloads in place before alignment, so content
 *   must never participate in toolResult identity.
 * - every other role: role + timestamp + customType + assistantToolCallIds + normalized
 *   content fingerprint (length + full-content sha256 prefix, no prefix truncation collision).
 *
 * Returns `undefined` for runtime-injected synthetic user messages and hold-prepend-queue
 * custom messages, which must never be matched by a canonical slot (and therefore can
 * never be swallowed by a fold range).
 */
export function messageIdentitySignature(
  msg: AgentMessage,
  options?: { ignoreThinking?: boolean },
): string | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const m = extractMessageRecord(msg);
  const role = typeof m.role === "string" ? m.role : "";
  if (!role) return undefined;

  // M10.5b P2-1: ignore hold-prepend-queue custom_message shape consistently
  // with analyzeBranch() so directAligned fast path stays immune.
  if (isIgnoredHoldQueueMessage(msg)) return undefined;

  // M10.7: [Phase Status] tail HUD is ephemeral and must never be aligned as a slot.
  if (role === "user") {
    const content = m.content;
    const firstText =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((b) => (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" ? String((b as Record<string, unknown>).text ?? "") : ""))
              .join(" ")
          : "";
    if (firstText.trim().startsWith("[Phase Status")) return undefined;
  }

  const ts =
    typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? String(m.timestamp) : "";

  if (role === "toolResult") {
    const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
    return `toolResult|${toolCallId}|${ts}`;
  }

  if (isSyntheticUserMessage(msg)) return undefined;

  const customType = typeof m.customType === "string" ? m.customType : "";
  const toolCallIds = role === "assistant" ? extractAssistantToolCallIds(msg) : [];
  return `${role}|${ts}|${customType}|${toolCallIds.join(",")}|${contentFingerprint(m, options?.ignoreThinking === true)}`;
}
