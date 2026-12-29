import { asRecord, extractMessageRecord } from "./record-guards.ts";
import { getMessages } from "./i18n/index.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isExternalUserMessage } from "./tool-retention.ts";
import { estimateWorkingMemory, isSlotProtected, toSingleLineSnippet } from "./tree-analysis.ts";
import type {
  ArmedState,
  BranchAnalysis,
  ContextSlot,
  ResolvedFoldRange,
  ToolRetentionOptions,
  WorkingMemoryOptions,
  WorkingMemorySnapshot,
} from "./types.ts";

export const DEFAULT_WORKING_MEMORY_OPTIONS: Required<WorkingMemoryOptions> = {
  enabled: true,
  overflowWarningPercent: 65,
  overflowWarningTokens: 500_000,
  archivableTaskCountThreshold: 3,
  archivableSubwaveCountThreshold: 2,
  archivableContextTokensThreshold: 180_000,
};

/** High-water context threshold (tokens) for the medium-history accumulation HUD note. */
export const WORKING_MEMORY_HIGH_WATER_TOKENS = 180_000;

/** Synthetic user-message prefix that marks a t1 settlement housekeeping turn. */
export const HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX = "[Housekeeping Context Guidance";

function extractUserTextFromSlot(slot: ContextSlot): string | undefined {
  const msg = slot.entry.type === "message" && slot.entry.message.role === "user"
    ? slot.entry.message
    : slot.visibleMessages.find((m) => m.role === "user");
  if (!msg) return undefined;
  const content = extractMessageRecord(msg).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = asRecord(block);
      if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Lightweight predicate for a t1 quiet settlement-housekeeping turn:
 * the branch's latest `user` message starts with `[Housekeeping Context Guidance`,
 * or the active induction / currentGoal explicitly carries housekeeping semantics.
 */
export function isT1HousekeepingPreparation(
  analysis: Pick<BranchAnalysis, "slots">,
  armed?: Pick<ArmedState, "induction" | "currentGoal"> | null,
): boolean {
  for (let i = analysis.slots.length - 1; i >= 0; i--) {
    const slot = analysis.slots[i]!;
    const text = extractUserTextFromSlot(slot);
    if (text === undefined) continue;
    const normalized = text.trim().replace(/^[↳>]\s*/, "");
    if (normalized.startsWith(HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX)) {
      return true;
    }
    const userMsg =
      slot.entry.type === "message" && slot.entry.message.role === "user"
        ? slot.entry.message
        : slot.visibleMessages.find((m) => m.role === "user");
    if (userMsg && !isExternalUserMessage(userMsg)) {
      // Skip other synthetic user messages (e.g. [Advisory Context Guidance ...])
      // so they cannot shadow an earlier [Housekeeping Context Guidance ...] prompt.
      continue;
    }
    break;
  }

  // Bilingual union (additive only): keep Chinese keywords and expand English phrases.
  // Generic standalone "housekeeping" intentionally stays excluded (t1 semantics only).
  const semantics = /\bt1\b.*housekeeping|settlement\s+housekeeping|silent\s+housekeeping|内务整备|静默内务/i;
  if (armed?.induction && semantics.test(armed.induction)) return true;
  if (armed?.currentGoal && semantics.test(armed.currentGoal)) return true;
  return false;
}

/** Error / size / recency / anchor utility flags for a single outline row. */
function slotUtilityFlags(slot: ContextSlot): string[] {
  const flags: string[] = [];
  if (slot.anchorKind) {
    flags.push("[ANCHOR]");
    if (slot.anchorKind === "task-prompt") flags.push("[TASK-PROMPT]");
  }
  if (slot.supersededBy) flags.push(`[SUPERSEDED by ${slot.supersededBy}]`);
  for (const msg of slot.visibleMessages) {
    const m = extractMessageRecord(msg);
    if (m.role === "toolResult" && m.isError === true) {
      flags.push("[ERROR]");
      break;
    }
    if (m.role === "assistant" && m.stopReason === "error") {
      flags.push("[ERROR]");
      break;
    }
  }
  if (slot.estimatedTokens >= 1_500) flags.push("[LARGE-OUTPUT]");
  return flags;
}

/**
 * Build the temporary `[Session Tree Outline]` text that is mounted at the tail
 * of the next LLM request via `pi.on("context")` (never persisted to disk).
 */
export function buildSessionTreeOutlineText(
  analysis: BranchAnalysis,
  armed: ArmedState,
): string {
  const foldByStart = new Map<number, ResolvedFoldRange>();
  for (const range of analysis.effectiveRanges) {
    foldByStart.set(range.startIndex, range);
  }

  const lines: string[] = [];
  let totalEstimatedTokens = 0;
  let compressibleStartId: string | undefined;
  let compressibleEndId: string | undefined;
  let compressibleCount = 0;

  let seq = 1;
  for (let i = 0; i < analysis.slots.length; i++) {
    const activeFold = foldByStart.get(i);
    if (activeFold) {
      totalEstimatedTokens += activeFold.summaryTokens;
      const isProtected =
        isSlotProtected(analysis, activeFold.startIndex) ||
        isSlotProtected(analysis, activeFold.endIndex);
      if (!isProtected) {
        if (!compressibleStartId) compressibleStartId = activeFold.startId;
        compressibleEndId = activeFold.endId;
        compressibleCount++;
      }

      const labelPart = activeFold.label ? ` label="${activeFold.label}"` : "";
      const protPart = isProtected ? " [PROTECTED - DO NOT SELECT]" : "";
      const preview = toSingleLineSnippet(activeFold.summary, 190);
      lines.push(
        `${String(seq).padStart(3, " ")}. [FOLDED ${activeFold.startId}..${activeFold.endId}] (${activeFold.originalEntryCount} entries, ~${activeFold.summaryTokens} tok)${labelPart}${protPart} | ${preview}`,
      );
      seq++;
      i = activeFold.endIndex;
      continue;
    }

    const slot = analysis.slots[i];
    const isProtected = isSlotProtected(analysis, i);
    totalEstimatedTokens += slot.estimatedTokens;

    if (!isProtected) {
      if (!compressibleStartId) compressibleStartId = slot.entry.id;
      compressibleEndId = slot.entry.id;
      compressibleCount++;
    }

    const flags: string[] = [];
    if (isProtected) {
      flags.push("[PROTECTED - DO NOT SELECT]");
    }
    if (slot.atomicSpan) {
      if (slot.index === slot.atomicSpan.startIndex) {
        flags.push(
          `[atomicSpan: ${slot.atomicSpan.assistantEntryId}..${slot.atomicSpan.lastEntryId}]`,
        );
      } else {
        flags.push(
          `[in atomicSpan: ${slot.atomicSpan.assistantEntryId}..${slot.atomicSpan.lastEntryId}]`,
        );
      }
    }
    flags.push(...slotUtilityFlags(slot));

    const flagStr = flags.length > 0 ? ` ${flags.join(" ")}` : "";
    lines.push(
      `${String(seq).padStart(3, " ")}. id=${slot.entry.id} | ${slot.roleLabel} | ~${slot.estimatedTokens} tok${flagStr} | ${slot.snippet}`,
    );
    seq++;
  }

  const msg = getMessages();
  const headerLines: string[] = [
    "[Session Tree Outline]",
    msg.outlineMountNotice,
    msg.outlineActiveBranch(lines.length, totalEstimatedTokens),
    compressibleStartId && compressibleEndId
      ? msg.outlineCompressibleWindow(compressibleStartId, compressibleEndId, compressibleCount)
      : msg.outlineCompressibleWindowNone,
    msg.outlineProtectedActiveTurn(armed.protectedFromEntryId),
    msg.outlineRemainingAttempts(armed.remainingAttempts),
    "",
    msg.outlineStage1Induction,
    armed.induction,
  ];

  if (armed.currentGoal) {
    headerLines.push("", msg.outlineCurrentGoal, armed.currentGoal);
  }

  headerLines.push(
    "",
    msg.outlineEntriesHeader,
    ...lines,
    "",
    msg.outlineActionRequired,
    ...msg.outlineActionItems,
    ...(isT1HousekeepingPreparation(analysis, armed)
      ? [msg.outlineHousekeepingItem]
      : [msg.outlineRegularItem]),
  );

  return headerLines.join("\n");
}

/** Wrap the temporary outline text as a provider-safe UserMessage for `pi.on("context")`. */
export function buildTemporaryOutlineMessage(
  analysis: BranchAnalysis,
  armed: ArmedState,
): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text: buildSessionTreeOutlineText(analysis, armed) }],
    timestamp: Date.now(),
  };
}

function formatCompactTokens(tokens: number): string {
  const clamped = Math.max(0, Math.round(tokens));
  if (clamped < 1_000) return `${clamped}`;
  if (clamped < 10_000) {
    const k = Math.round(clamped / 100) / 10;
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${Math.round(clamped / 1_000)}k`;
}

function formatKTokenAmount(tokens: number): string {
  const k = Math.max(0, tokens) / 1000;
  if (k >= 10) return `${Math.round(k)}`;
  const rounded = Math.round(k * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}`;
}

/**
 * M9.7: format the objective single-line `[Working Memory]` situational HUD.
 * Zero subjective bias, zero imperative compact nudges. Only a neutral headroom note
 * is appended when the context window reaches the overflow-watch threshold (or when
 * no window is known and estimated tokens exceed the fallback threshold).
 */
export function formatWorkingMemoryLine(
  snapshot: WorkingMemorySnapshot,
  options: WorkingMemoryOptions = {},
): string | undefined {
  const cfg = { ...DEFAULT_WORKING_MEMORY_OPTIONS, ...options };
  if (!cfg.enabled) return undefined;

  const usedStr = formatCompactTokens(snapshot.estimatedTokens);
  const ctxPart =
    snapshot.contextWindow && snapshot.percent !== undefined
      ? `ctx=~${usedStr}/${formatCompactTokens(snapshot.contextWindow)} (${snapshot.percent.toFixed(1)}%)`
      : `ctx=~${usedStr}`;

  const base =
    `[Working Memory] ${ctxPart}` +
    ` | unfolded=${snapshot.unfoldedCount} (tasks=${snapshot.taskTurns})` +
    ` | heavy_outputs=${snapshot.heavyOutputCount} (~${formatKTokenAmount(snapshot.heavyOutputTokens)}k tok)` +
    ` | folds=${snapshot.activeFoldCount}`;

  const archivable = snapshot.archivableTasks ?? [];
  const subwaves = snapshot.archivableSubwaves ?? [];
  const unfoldedClosedTasks = snapshot.unfoldedClosedTasks ?? archivable.length;
  const subwaveCount = snapshot.archivableSubwaveCount ?? subwaves.length;
  const showArchivable =
    archivable.length > 0 &&
    (unfoldedClosedTasks >= cfg.archivableTaskCountThreshold ||
      snapshot.estimatedTokens >= cfg.archivableContextTokensThreshold);
  const showSubwaves =
    subwaves.length > 0 &&
    (subwaveCount >= cfg.archivableSubwaveCountThreshold ||
      snapshot.estimatedTokens >= cfg.archivableContextTokensThreshold);
  const archivableIds: string[] = [];
  const seenTaskIds = new Set<string>();
  if (showArchivable) {
    for (const task of archivable) {
      const lower = task.taskId.toLowerCase();
      if (!seenTaskIds.has(lower)) {
        seenTaskIds.add(lower);
        archivableIds.push(`#${task.taskId}(~${formatCompactTokens(task.estimatedTokens)})`);
      }
    }
  }
  if (showSubwaves) {
    for (const task of subwaves) {
      const lower = task.taskId.toLowerCase();
      if (!seenTaskIds.has(lower)) {
        seenTaskIds.add(lower);
        archivableIds.push(`#${task.taskId}(~${formatCompactTokens(task.estimatedTokens)})`);
      }
    }
  }
  const archivablePart = archivableIds.length > 0 ? ` | archivable=[${archivableIds.join(", ")}]` : "";

  const nearLimit =
    (snapshot.percent !== undefined && snapshot.percent >= cfg.overflowWarningPercent) ||
    (snapshot.contextWindow === undefined && snapshot.estimatedTokens >= cfg.overflowWarningTokens);

  const line = `${base}${archivablePart}`;
  const notes: string[] = [];
  if (nearLimit) notes.push(getMessages().workingMemoryWarning);
  if (
    snapshot.estimatedTokens >= WORKING_MEMORY_HIGH_WATER_TOKENS &&
    snapshot.heavyOutputCount === 0
  ) {
    notes.push(getMessages().workingMemoryHighWaterZeroHeavy);
  }
  return notes.length > 0 ? `${line} | ${notes.join(" | ")}` : line;
}

/** Build a temporary provider-safe UserMessage for `[Working Memory]` (never persisted to disk). */
export function buildTemporaryWorkingMemoryMessage(
  sessionManager: ExtensionContext["sessionManager"],
  analysis: BranchAnalysis,
  contextWindow: number | undefined,
  options: WorkingMemoryOptions = {},
  toolRetention?: ToolRetentionOptions,
  retainedEventMessages?: AgentMessage[],
  thinkingEvaporation?: {
    evaporatedTokens: number;
    evaporatedTokensBySignature: Map<string, number>;
  },
): UserMessage | undefined {
  const snapshot = estimateWorkingMemory(
    sessionManager,
    analysis,
    contextWindow,
    toolRetention,
    retainedEventMessages,
    thinkingEvaporation,
  );
  const text = formatWorkingMemoryLine(snapshot, options);
  if (!text) return undefined;
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}
