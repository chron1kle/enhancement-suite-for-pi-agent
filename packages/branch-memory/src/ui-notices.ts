import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/**
 * Custom message types that render purely visual TUI cards. They are never part
 * of branch memory, interaction settlement, or summary extraction.
 */
export const IGNORED_UI_NOTICE_CUSTOM_TYPES = new Set(["delegation-ui-notice"]);

/**
 * M10.5b: main-session hold-and-prepend queue persistence custom entries.
 * These are transport/queue bookkeeping only and never belong to branch memory.
 */
export const HOLD_PREPEND_QUEUE_CUSTOM_TYPE = "hold-prepend-queue";

function isIgnoredUiNoticeCustomType(customType: unknown): boolean {
  return typeof customType === "string" && IGNORED_UI_NOTICE_CUSTOM_TYPES.has(customType);
}

/** True for a persisted branch entry that only renders a UI notice. */
export function isIgnoredUiNoticeEntry(entry: SessionEntry | undefined): boolean {
  if (!entry) return false;
  return entry.type === "custom_message" && isIgnoredUiNoticeCustomType(entry.customType);
}

/**
 * True for a persisted hold-and-prepend queue entry (custom or custom_message form).
 * Such entries are ignored by branch-memory settlement, indexing and summary gating.
 */
export function isIgnoredHoldQueueEntry(entry: SessionEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.type === "custom") return entry.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
  if (entry.type === "custom_message") {
    return entry.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
  }
  return false;
}

/** True when the entry is any non-memory bookkeeping entry (UI notice or hold queue). */
export function isIgnoredMemoryEntry(entry: SessionEntry | undefined): boolean {
  return isIgnoredUiNoticeEntry(entry) || isIgnoredHoldQueueEntry(entry);
}

/** True for a live agent message that only renders a UI notice. */
export function isIgnoredUiNoticeMessage(message: AgentMessage | undefined): boolean {
  if (!message) return false;
  const rec = message as { role?: unknown; customType?: unknown };
  return rec.role === "custom" && isIgnoredUiNoticeCustomType(rec.customType);
}

/** True for a live agent message that only carries hold-queue bookkeeping. */
export function isIgnoredHoldQueueMessage(message: AgentMessage | undefined): boolean {
  if (!message) return false;
  const rec = message as { role?: unknown; customType?: unknown };
  return rec.role === "custom" && rec.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
}

/** True for any live agent message ignored by branch memory (UI notice or hold queue). */
export function isIgnoredMemoryMessage(message: AgentMessage | undefined): boolean {
  return isIgnoredUiNoticeMessage(message) || isIgnoredHoldQueueMessage(message);
}
