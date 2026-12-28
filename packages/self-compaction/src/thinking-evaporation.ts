import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { messageIdentitySignature, isIgnoredHoldQueueMessage } from "./message-identity.ts";
import { asRecord, extractMessageRecord } from "./record-guards.ts";
import { isExternalUserMessage } from "./tool-retention.ts";
import { estimateTextTokens, extractMessageText, findActiveTaskStartSlotIndex, isSubwaveSettlementText } from "./tree-analysis.ts";
import type {
  BranchAnalysis,
  PersistedThinkingEvaporationAnchor,
  ThinkingEvaporationOptions,
  ToolRetentionOptions,
} from "./types.ts";

export const DEFAULT_KEEP_RECENT_ASSISTANT_TURNS = 6;

/**
 * Pure mechanism switch: when `PI_THINKING_EVAPORATION_DISABLED` is `1` or `true`
 * (ignoring surrounding whitespace and case), thinking evaporation is skipped.
 */
export function isThinkingEvaporationDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.PI_THINKING_EVAPORATION_DISABLED;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isThinkingEvaporationEnabled(
  options?: ThinkingEvaporationOptions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options?.enabled === false) return false;
  return !isThinkingEvaporationDisabledByEnv(env);
}

export function resolveKeepRecentAssistantTurns(
  options?: ThinkingEvaporationOptions,
): number {
  const raw = options?.keepRecentAssistantTurns;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return DEFAULT_KEEP_RECENT_ASSISTANT_TURNS;
}

function isThinkingBlock(block: unknown): boolean {
  return Boolean(block && typeof block === "object" && (block as Record<string, unknown>).type === "thinking");
}

function isFoldedSlot(analysis: BranchAnalysis, slotIndex: number): boolean {
  return analysis.effectiveRanges.some(
    (range) => slotIndex >= range.startIndex && slotIndex <= range.endIndex,
  );
}

/**
 * Locate the latest real active task boundary in a projected message sequence:
 * the newest external `user` message (including `[TASK-PROMPT]` / `[Task #<id>]`,
 * excluding synthetic host notices) or an explicitly turn-triggering `custom`
 * message (`details.triggerTurn === true`). Passive injections (`display === false`
 * without `triggerTurn === true`, or mid-turn advisories) are ignored.
 */
export function findActiveTaskStartMessageIndex(
  messages: readonly AgentMessage[],
  options?: ToolRetentionOptions,
): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;

    if (msg.role === "user" && isExternalUserMessage(msg, options)) {
      return i;
    }

    if (msg.role === "custom") {
      // M10.5b P2-1: hold-prepend-queue custom_message is bookkeeping-only and
      // must never act as a Layer 1 task boundary.
      if (isIgnoredHoldQueueMessage(msg)) continue;
      const m = extractMessageRecord(msg);
      const details = asRecord(m.details);
      if (details?.triggerTurn !== true) continue;

      for (let j = i - 1; j >= 0; j--) {
        const prev = messages[j];
        if (!prev) continue;
        if (prev.role === "user" && isExternalUserMessage(prev, options)) {
          return j;
        }
        if (prev.role === "custom") continue;
        break;
      }
      return i;
    }
  }

  return -1;
}

/**
 * M10.8: wave boundaries in a projected message sequence.
 * `activeTaskStartIndex` preserves the original external-task boundary semantics;
 * `latestSubwaveSettlementIndex` locates the newest synthetic subwave settlement wake-up,
 * which starts a new wave inside an in-flight macro task.
 */
export interface WaveBoundaryMessageIndexes {
  activeTaskStartIndex: number;
  latestSubwaveSettlementIndex: number;
  waveBoundaryIndex: number;
}

function isSubwaveSettlementMessage(msg: AgentMessage): boolean {
  if (msg.role !== "user" && msg.role !== "custom") return false;
  if (isIgnoredHoldQueueMessage(msg)) return false;
  return isSubwaveSettlementText(extractMessageText(msg, false));
}

export function findWaveBoundaryMessageIndexes(
  messages: readonly AgentMessage[],
  options?: ToolRetentionOptions,
): WaveBoundaryMessageIndexes {
  const activeTaskStartIndex = findActiveTaskStartMessageIndex(messages, options);
  let latestSubwaveSettlementIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && isSubwaveSettlementMessage(msg)) {
      latestSubwaveSettlementIndex = i;
      break;
    }
  }
  return {
    activeTaskStartIndex,
    latestSubwaveSettlementIndex,
    waveBoundaryIndex: Math.max(activeTaskStartIndex, latestSubwaveSettlementIndex),
  };
}

/**
 * Return a shallow-cloned assistant message with `{ type: "thinking" }` blocks removed,
 * preserving `{ type: "text" }`, `{ type: "toolCall" }`, and all other blocks verbatim.
 * If stripping leaves `content` empty, inserts `[{ type: "text", text: "" }]` so role
 * alternation stays valid. Returns the exact original reference when no thinking block exists.
 */
export function stripThinkingBlocksFromAssistantMessage(
  msg: AgentMessage,
): { message: AgentMessage; stripped: boolean; evaporatedTokens: number } {
  if (!msg || msg.role !== "assistant") {
    return { message: msg, stripped: false, evaporatedTokens: 0 };
  }
  const m = extractMessageRecord(msg);
  const content = m.content;
  if (!Array.isArray(content)) {
    return { message: msg, stripped: false, evaporatedTokens: 0 };
  }

  let hasThinking = false;
  let evaporatedTokens = 0;
  for (const block of content) {
    if (isThinkingBlock(block)) {
      hasThinking = true;
      const thinkingText = (block as Record<string, unknown>).thinking;
      if (typeof thinkingText === "string" && thinkingText.length > 0) {
        evaporatedTokens += estimateTextTokens(thinkingText);
      }
    }
  }
  if (!hasThinking) {
    return { message: msg, stripped: false, evaporatedTokens: 0 };
  }

  const nextContent = content.filter((block) => !isThinkingBlock(block));
  const safeContent = nextContent.length > 0 ? nextContent : [{ type: "text" as const, text: "" }];
  return {
    message: { ...m, content: safeContent } as AgentMessage,
    stripped: true,
    evaporatedTokens,
  };
}

/**
 * Compute the persistent Layer 2 thinking-evaporation anchor to record on `compact_commit`.
 * Preserves the trailing `K` (default 6) unfolded assistant turns inside the active task
 * and marks strictly earlier assistant entries as eligible for thinking eviction.
 */
export function computeCommitThinkingEvaporationAnchor(
  analysis: BranchAnalysis,
  options?: {
    keepRecentAssistantTurns?: number;
    toolRetention?: ToolRetentionOptions;
  },
): PersistedThinkingEvaporationAnchor | undefined {
  const keepK = resolveKeepRecentAssistantTurns({
    keepRecentAssistantTurns: options?.keepRecentAssistantTurns,
  });
  const taskStartSlotIdx = findActiveTaskStartSlotIndex(analysis.slots, options?.toolRetention);
  const startIdx = taskStartSlotIdx >= 0 ? taskStartSlotIdx : 0;

  const assistantSlots = analysis.slots.filter((slot) => {
    if (slot.index < startIdx || slot.isSystemEntry || isFoldedSlot(analysis, slot.index)) {
      return false;
    }
    return slot.entry.type === "message" && slot.entry.message.role === "assistant";
  });

  if (assistantSlots.length <= keepK) {
    return undefined;
  }

  const keepFromSlot = assistantSlots[assistantSlots.length - keepK]!;
  const cutoffSlot = assistantSlots[assistantSlots.length - keepK - 1]!;
  return {
    keepRecentAssistantTurns: keepK,
    keepFromEntryId: keepFromSlot.entry.id,
    cutoffEntryId: cutoffSlot.entry.id,
    ...(taskStartSlotIdx >= 0 ? { taskStartEntryId: analysis.slots[taskStartSlotIdx]!.entry.id } : {}),
  };
}

function findSlotMessageIndexInEvents(
  analysis: BranchAnalysis,
  messages: readonly AgentMessage[],
  slotIdx: number,
): number {
  const slot = analysis.slots[slotIdx];
  if (!slot || slot.visibleMessages.length === 0) return -1;
  const targetMsg = slot.visibleMessages[0]!;
  const targetSig = messageIdentitySignature(targetMsg);
  if (targetSig === undefined) return -1;

  // Resolve duplicates deterministically using ordinal among canonical unfolded messages.
  let targetOrdinal = 0;
  for (let i = 0; i < slotIdx; i++) {
    const candidate = analysis.slots[i]!;
    if (candidate.isSystemEntry || isFoldedSlot(analysis, i)) continue;
    for (const msg of candidate.visibleMessages) {
      if (messageIdentitySignature(msg) === targetSig) {
        targetOrdinal++;
      }
    }
  }

  let seen = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messageIdentitySignature(messages[i]!) === targetSig) {
      if (seen === targetOrdinal) return i;
      seen++;
    }
  }
  return -1;
}

function resolveAnchorExclusiveEndIndex(
  analysis: BranchAnalysis,
  messages: readonly AgentMessage[],
  anchor: PersistedThinkingEvaporationAnchor,
): number {
  const keepFromSlotIdx = analysis.indexById.get(anchor.keepFromEntryId);
  if (keepFromSlotIdx !== undefined) {
    for (let s = keepFromSlotIdx; s < analysis.slots.length; s++) {
      if (isFoldedSlot(analysis, s)) continue;
      const eventIdx = findSlotMessageIndexInEvents(analysis, messages, s);
      if (eventIdx >= 0) return eventIdx;
    }
  }

  const cutoffSlotIdx = analysis.indexById.get(anchor.cutoffEntryId);
  if (cutoffSlotIdx !== undefined) {
    for (let s = cutoffSlotIdx; s >= 0; s--) {
      if (isFoldedSlot(analysis, s)) continue;
      const eventIdx = findSlotMessageIndexInEvents(analysis, messages, s);
      if (eventIdx >= 0) return eventIdx + 1;
    }
  }

  return 0;
}

export interface ThinkingEvaporationResult {
  messages: AgentMessage[];
  appliedCount: number;
  evaporatedTokens: number;
  evaporatedTokensBySignature: Map<string, number>;
  activeTaskStartIndex: number;
  commitCutoffExclusiveIndex: number;
}

/**
 * Apply cache-preserving two-layer thinking evaporation onto a projected message list
 * (never mutating source session entries or messages in place):
 * - Layer 1: strip `{ type: "thinking" }` from all assistant messages strictly before the
 *   latest active task start boundary; keep everything from that boundary onward untouched.
 * - Layer 2: for active persisted `compact_commit` anchors on the branch, strip
 *   `{ type: "thinking" }` strictly before the anchored trailing `K`-assistant window.
 */
export function applyThinkingEvaporation(
  messages: AgentMessage[],
  analysis: BranchAnalysis,
  options?: {
    thinkingEvaporation?: ThinkingEvaporationOptions;
    toolRetention?: ToolRetentionOptions;
  },
): ThinkingEvaporationResult {
  if (!isThinkingEvaporationEnabled(options?.thinkingEvaporation) || messages.length === 0) {
    return {
      messages,
      appliedCount: 0,
      evaporatedTokens: 0,
      evaporatedTokensBySignature: new Map(),
      activeTaskStartIndex: -1,
      commitCutoffExclusiveIndex: 0,
    };
  }

  const { activeTaskStartIndex, latestSubwaveSettlementIndex } = findWaveBoundaryMessageIndexes(
    messages,
    options?.toolRetention,
  );
  let layer1End = activeTaskStartIndex > 0 ? activeTaskStartIndex : 0;
  // M10.8: when a newer subwave settlement wake-up starts another wave inside the active
  // macro task, evaporate thinking from earlier waves up to the trailing K=6 assistant
  // turns counted from that latest active wave (keeping those tail turns byte-intact).
  if (latestSubwaveSettlementIndex > activeTaskStartIndex) {
    const keepK = resolveKeepRecentAssistantTurns(options?.thinkingEvaporation);
    const waveBoundary = Math.max(activeTaskStartIndex, latestSubwaveSettlementIndex);
    const assistantIndexes: number[] = [];
    for (let i = waveBoundary; i < messages.length; i++) {
      if (messages[i]?.role === "assistant") assistantIndexes.push(i);
    }
    const tailFloor =
      assistantIndexes.length > keepK
        ? assistantIndexes[assistantIndexes.length - keepK]!
        : waveBoundary;
    layer1End = Math.max(layer1End, tailFloor);
  }

  let commitCutoffExclusiveIndex = 0;
  for (const batch of analysis.activeBatches) {
    if (!batch.thinkingEvaporation) continue;
    const candidateEnd = resolveAnchorExclusiveEndIndex(
      analysis,
      messages,
      batch.thinkingEvaporation,
    );
    if (candidateEnd > commitCutoffExclusiveIndex) {
      commitCutoffExclusiveIndex = candidateEnd;
    }
  }

  const evapEndIndex = Math.min(
    messages.length,
    Math.max(layer1End, commitCutoffExclusiveIndex),
  );
  if (evapEndIndex <= 0) {
    return {
      messages,
      appliedCount: 0,
      evaporatedTokens: 0,
      evaporatedTokensBySignature: new Map(),
      activeTaskStartIndex,
      commitCutoffExclusiveIndex,
    };
  }

  let output: AgentMessage[] | undefined;
  let appliedCount = 0;
  let evaporatedTokens = 0;
  const evaporatedTokensBySignature = new Map<string, number>();
  for (let i = 0; i < evapEndIndex; i++) {
    const original = messages[i]!;
    const { message, stripped, evaporatedTokens: msgEvap } =
      stripThinkingBlocksFromAssistantMessage(original);
    if (!stripped) continue;
    if (!output) output = messages.slice();
    output[i] = message;
    appliedCount++;
    evaporatedTokens += msgEvap;
    if (msgEvap > 0) {
      const sig = messageIdentitySignature(original, { ignoreThinking: true });
      if (sig !== undefined) {
        evaporatedTokensBySignature.set(
          sig,
          (evaporatedTokensBySignature.get(sig) ?? 0) + msgEvap,
        );
      }
    }
  }

  return {
    messages: output ?? messages,
    appliedCount,
    evaporatedTokens,
    evaporatedTokensBySignature,
    activeTaskStartIndex,
    commitCutoffExclusiveIndex,
  };
}
