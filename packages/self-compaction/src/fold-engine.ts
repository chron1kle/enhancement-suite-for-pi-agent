import { asRecord, extractMessageRecord } from "./record-guards.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { extractAssistantToolCallIds, messageIdentitySignature } from "./message-identity.ts";
import { estimateTextTokens, getCompressibleSlots, isSlotProtected } from "./tree-analysis.ts";
import {
  formatStubbedToolResultText,
  STUBBED_TOOL_RESULT_MARKER_KEY,
  TASK_ARCHIVE_LABEL_PREFIX,
  type BranchAnalysis,
  type CommitRangeInput,
  type CommitStubInput,
  type CommitValidationOptions,
  type CommitValidationResult,
  type PersistedFoldRange,
  type PersistedStubToolResult,
  type ResolvedFoldRange,
} from "./types.ts";

/** Format the replacement summary block injected into context for a folded range. */
export function formatFoldedRangeSummary(range: {
  startId: string;
  endId: string;
  summary: string;
  label?: string;
  originalEntryCount: number;
}): string {
  const labelPart = range.label ? ` | ${range.label}` : "";
  const header = `[Compacted Context Block: ${range.startId}..${range.endId}${labelPart} | ${range.originalEntryCount} entries folded]`;
  return `${header}\n${range.summary.trim()}`;
}

/** Create a provider-safe UserMessage representing a folded context range. */
export function createFoldSummaryMessage(range: ResolvedFoldRange): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text: formatFoldedRangeSummary(range) }],
    timestamp: range.createdAtMs,
  };
}

/**
 * Index of every toolCallId that has both an assistant call side and at least one
 * toolResult side, over either canonical slot indices or event message indices.
 */
interface ToolCallPairIndex {
  assistantByCallId: Map<string, number>;
  resultsByCallId: Map<string, number[]>;
  pairedCallIds: Set<string>;
  callIdsByPosition: Map<number, Set<string>>;
}

function buildToolCallPairIndex(
  items: Array<{ id: number; message: AgentMessage }>,
): ToolCallPairIndex {
  const assistantByCallId = new Map<string, number>();
  const resultsByCallId = new Map<string, number[]>();
  const callIdsByPosition = new Map<number, Set<string>>();

  const addCallId = (id: number, callId: string): void => {
    let set = callIdsByPosition.get(id);
    if (!set) {
      set = new Set<string>();
      callIdsByPosition.set(id, set);
    }
    set.add(callId);
  };

  for (const { id, message } of items) {
    const m = extractMessageRecord(message);
    if (m.role === "assistant") {
      for (const callId of extractAssistantToolCallIds(message)) {
        assistantByCallId.set(callId, id);
        addCallId(id, callId);
      }
    } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
      const list = resultsByCallId.get(m.toolCallId) ?? [];
      list.push(id);
      resultsByCallId.set(m.toolCallId, list);
      addCallId(id, m.toolCallId);
    }
  }

  const pairedCallIds = new Set<string>();
  for (const callId of assistantByCallId.keys()) {
    if ((resultsByCallId.get(callId)?.length ?? 0) > 0) pairedCallIds.add(callId);
  }
  return { assistantByCallId, resultsByCallId, pairedCallIds, callIdsByPosition };
}

/** Expand a candidate range to whole toolCallId pairs (to fixpoint), returning snap reasons. */
function expandRangeForToolCallPairs(
  startIndex: number,
  endIndex: number,
  pairIndex: ToolCallPairIndex,
): { startIndex: number; endIndex: number; reasons: string[] } {
  let start = startIndex;
  let end = endIndex;
  const reasons: string[] = [];
  let changed = true;

  while (changed) {
    changed = false;
    for (let pos = start; pos <= end; pos++) {
      const callIds = pairIndex.callIdsByPosition.get(pos);
      if (!callIds) continue;
      for (const callId of callIds) {
        if (!pairIndex.pairedCallIds.has(callId)) continue;
        const assistantIdx = pairIndex.assistantByCallId.get(callId);
        const resultIndices = pairIndex.resultsByCallId.get(callId) ?? [];
        const allIndices = [assistantIdx, ...resultIndices].filter(
          (idx): idx is number => idx !== undefined,
        );
        if (allIndices.length === 0) continue;
        const minIdx = Math.min(...allIndices);
        const maxIdx = Math.max(...allIndices);
        if (minIdx < start || maxIdx > end) {
          start = Math.min(start, minIdx);
          end = Math.max(end, maxIdx);
          reasons.push(`toolCallId pair ${callId}`);
          changed = true;
        }
      }
    }
  }
  return { startIndex: start, endIndex: end, reasons };
}

/** Whether a tool name belongs to the compact_* self-compaction control family. */
function isCompactControlToolName(name: unknown): boolean {
  return typeof name === "string" && name.trim().toLowerCase().startsWith("compact_");
}

/**
 * Validate, normalize, safety-snap, and check overlaps for candidate ranges in `compact_commit`.
 * When `options.allowTailStubs` is true (unarmed B1 fast path) or a stub item locates its target
 * via `tail` / `toolCallId`, only eligible closed non-control toolResults are targeted and the
 * active-tail `isSlotProtected` guard is waived (system entries, unclosed tool spans, and
 * `compact_*` control outputs are always excluded).
 */
export function validateAndNormalizeCommitRanges(
  analysis: BranchAnalysis,
  rawRanges: CommitRangeInput[],
  rawStubs: CommitStubInput[] = [],
  options?: CommitValidationOptions,
): CommitValidationResult {
  const errors: string[] = [];
  const allowTailStubs = options?.allowTailStubs === true;
  const stubs = Array.isArray(rawStubs) ? rawStubs : [];
  if ((!Array.isArray(rawRanges) || rawRanges.length === 0) && stubs.length === 0) {
    return {
      ok: false,
      errors: [
        "No ranges or stubToolResults provided. Pass `ranges: [{ startId, endId, summary }]`, `stubToolResults: [{ entryId | tail | toolCallId, summary, toolName? }]`, or `{ cancel: true }` to abort.",
      ],
    };
  }
  const ranges = Array.isArray(rawRanges) ? rawRanges : [];
  const slotPairIndex = buildToolCallPairIndex(
    analysis.slots.flatMap((slot) =>
      slot.visibleMessages.map((message) => ({ id: slot.index, message })),
    ),
  );

  interface CandidateRange {
    inputIndex: number;
    startIndex: number;
    endIndex: number;
    summary: string;
    label?: string;
    snapped: boolean;
    snapReason?: string;
  }

  const candidates: CandidateRange[] = [];

  for (let idx = 0; idx < ranges.length; idx++) {
    const item = ranges[idx];
    const tag = `ranges[${idx}]`;
    const startId = typeof item?.startId === "string" ? item.startId.trim() : "";
    const endId = typeof item?.endId === "string" ? item.endId.trim() : "";
    const summary = typeof item?.summary === "string" ? item.summary.trim() : "";
    const label = typeof item?.label === "string" && item.label.trim() ? item.label.trim() : undefined;

    if (!startId || !endId) {
      errors.push(`${tag}: both startId and endId must be non-empty strings.`);
      continue;
    }
    if (!summary) {
      errors.push(`${tag} (${startId}..${endId}): summary must be non-empty.`);
      continue;
    }

    const rawStartIdx = analysis.indexById.get(startId);
    const rawEndIdx = analysis.indexById.get(endId);

    if (rawStartIdx === undefined) {
      errors.push(`${tag}: startId "${startId}" does not exist in the active branch context.`);
      continue;
    }
    if (rawEndIdx === undefined) {
      errors.push(`${tag}: endId "${endId}" does not exist in the active branch context.`);
      continue;
    }

    // 1. Auto-swap reversed boundaries.
    let startIndex = Math.min(rawStartIdx, rawEndIdx);
    let endIndex = Math.max(rawStartIdx, rawEndIdx);
    const initialStartId = analysis.slots[startIndex].entry.id;
    const initialEndId = analysis.slots[endIndex].entry.id;

    // 2. Safety snapping: expand outward to whole atomic tool spans and whole prior folded blocks.
    let changed = true;
    const snapReasons: string[] = [];
    while (changed) {
      changed = false;

      for (const span of analysis.atomicSpans) {
        if (span.startIndex <= endIndex && span.endIndex >= startIndex) {
          if (span.startIndex < startIndex || span.endIndex > endIndex) {
            startIndex = Math.min(startIndex, span.startIndex);
            endIndex = Math.max(endIndex, span.endIndex);
            snapReasons.push(`atomicSpan ${span.assistantEntryId}..${span.lastEntryId}`);
            changed = true;
          }
        }
      }

      for (const existingFold of analysis.effectiveRanges) {
        if (existingFold.startIndex <= endIndex && existingFold.endIndex >= startIndex) {
          if (existingFold.startIndex < startIndex || existingFold.endIndex > endIndex) {
            startIndex = Math.min(startIndex, existingFold.startIndex);
            endIndex = Math.max(endIndex, existingFold.endIndex);
            snapReasons.push(`existing fold ${existingFold.startId}..${existingFold.endId}`);
            changed = true;
          }
        }
      }

      // Independent post-atomicSpan toolCallId pair invariant: never let a range
      // cut through an assistant(toolCall) / toolResult pair by toolCallId.
      const pairExpansion = expandRangeForToolCallPairs(startIndex, endIndex, slotPairIndex);
      if (pairExpansion.startIndex < startIndex || pairExpansion.endIndex > endIndex) {
        startIndex = pairExpansion.startIndex;
        endIndex = pairExpansion.endIndex;
        snapReasons.push(...pairExpansion.reasons);
        changed = true;
      }
    }

    const snappedStartId = analysis.slots[startIndex].entry.id;
    const snappedEndId = analysis.slots[endIndex].entry.id;
    const snapped = snappedStartId !== initialStartId || snappedEndId !== initialEndId;

    // 3. Reject touching protected leading system entries or protected active-turn tail.
    let touchedProtected: string | undefined;
    for (let i = startIndex; i <= endIndex; i++) {
      if (isSlotProtected(analysis, i)) {
        touchedProtected = analysis.slots[i].entry.id;
        break;
      }
    }

    if (touchedProtected) {
      const snapNote = snapped
        ? ` (after safety-snapping ${initialStartId}..${initialEndId} -> ${snappedStartId}..${snappedEndId})`
        : "";
      errors.push(
        `${tag} (${snappedStartId}..${snappedEndId})${snapNote}: touches protected entry "${touchedProtected}" (system initialization or active turn starting at "${analysis.protectedFromEntryId ?? "unknown"}").`,
      );
      continue;
    }

    candidates.push({
      inputIndex: idx,
      startIndex,
      endIndex,
      summary,
      label,
      snapped,
      snapReason:
        snapped && snapReasons.length > 0
          ? `${initialStartId}..${initialEndId} -> ${snappedStartId}..${snappedEndId} (${Array.from(new Set(snapReasons)).join(", ")})`
          : undefined,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 4. Sort and reject overlapping ranges (after snapping).
  candidates.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);

  for (let i = 0; i < candidates.length - 1; i++) {
    const curr = candidates[i];
    const next = candidates[i + 1];
    if (curr.endIndex >= next.startIndex) {
      const currStartId = analysis.slots[curr.startIndex].entry.id;
      const currEndId = analysis.slots[curr.endIndex].entry.id;
      const nextStartId = analysis.slots[next.startIndex].entry.id;
      const nextEndId = analysis.slots[next.endIndex].entry.id;
      errors.push(
        `Overlapping ranges detected after boundary alignment: ranges[${curr.inputIndex}] (${currStartId}..${currEndId}) overlaps with ranges[${next.inputIndex}] (${nextStartId}..${nextEndId}). Merge them or choose disjoint ranges.`,
      );
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 5. Validate stub tool results: shell-preserving, in-place payload replacement.
  // Chronological list of eligible closed non-control toolResults used for tail / toolCallId lookup.
  // Excludes system entries, compact_* control outputs, and partial results inside unclosed tool spans.
  const eligibleClosedToolResults: Array<{ slotIndex: number; entryId: string; toolCallId?: string }> = [];
  for (const slot of analysis.slots) {
    if (slot.isSystemEntry || slot.entry.type !== "message") continue;
    const m = extractMessageRecord(slot.entry.message);
    if (m.role !== "toolResult") continue;
    if (isCompactControlToolName(m.toolName)) continue;
    if (slot.atomicSpan && !slot.atomicSpan.closed) continue;
    eligibleClosedToolResults.push({
      slotIndex: slot.index,
      entryId: slot.entry.id,
      ...(typeof m.toolCallId === "string" ? { toolCallId: m.toolCallId } : {}),
    });
  }

  const normalizedStubs: PersistedStubToolResult[] = [];
  const seenStubIds = new Set<string>();
  for (let idx = 0; idx < stubs.length; idx++) {
    const item = stubs[idx];
    const tag = `stubToolResults[${idx}]`;
    const entryIdInput = typeof item?.entryId === "string" ? item.entryId.trim() : "";
    const toolCallIdInput = typeof item?.toolCallId === "string" ? item.toolCallId.trim() : "";
    const hasTail = item?.tail !== undefined && item?.tail !== null;
    const expectedToolName =
      typeof item?.toolName === "string" && item.toolName.trim()
        ? item.toolName.trim()
        : undefined;
    const summary = typeof item?.summary === "string" ? item.summary.trim() : "";
    const label = typeof item?.label === "string" && item.label.trim() ? item.label.trim() : undefined;

    if (!summary) {
      errors.push(`${tag}: summary must be non-empty.`);
      continue;
    }
    const locatorCount =
      Number(Boolean(entryIdInput)) + Number(Boolean(toolCallIdInput)) + Number(hasTail);
    if (locatorCount === 0) {
      errors.push(`${tag}: at least one of entryId, toolCallId, or tail must be provided.`);
      continue;
    }
    if (locatorCount > 1) {
      errors.push(
        `${tag}: provide exactly one locator (entryId, toolCallId, or tail); mixing multiple locators is not allowed.`,
      );
      continue;
    }
    if (hasTail && (typeof item?.tail !== "number" || !Number.isInteger(item.tail) || item.tail < 1)) {
      errors.push(`${tag}: tail must be a positive integer (1 = newest eligible closed toolResult).`);
      continue;
    }

    const usesLocator = Boolean(toolCallIdInput) || hasTail;
    let slotIdx: number | undefined;

    if (entryIdInput) {
      slotIdx = analysis.indexById.get(entryIdInput);
      if (slotIdx === undefined) {
        errors.push(`${tag}: entryId "${entryIdInput}" does not exist in the active branch context.`);
        continue;
      }
    } else if (toolCallIdInput) {
      for (let k = eligibleClosedToolResults.length - 1; k >= 0; k--) {
        if (eligibleClosedToolResults[k].toolCallId === toolCallIdInput) {
          slotIdx = eligibleClosedToolResults[k].slotIndex;
          break;
        }
      }
      if (slotIdx === undefined) {
        errors.push(
          `${tag}: toolCallId "${toolCallIdInput}" does not match an eligible closed non-control toolResult (system entries, compact_* outputs, and unclosed tool calls are excluded).`,
        );
        continue;
      }
    } else {
      const tail = item.tail as number;
      if (tail > eligibleClosedToolResults.length) {
        errors.push(
          `${tag}: tail ${tail} is out of range: only ${eligibleClosedToolResults.length} eligible closed non-control toolResult(s) available.`,
        );
        continue;
      }
      slotIdx = eligibleClosedToolResults[eligibleClosedToolResults.length - tail]!.slotIndex;
    }

    const slot = analysis.slots[slotIdx];
    const entryId = slot.entry.id;
    if (seenStubIds.has(entryId)) {
      errors.push(`${tag}: duplicate stub for entryId "${entryId}" in the same batch.`);
      continue;
    }
    seenStubIds.add(entryId);

    const msg = slot.entry.type === "message"
      ? extractMessageRecord(slot.entry.message)
      : undefined;
    if (!msg || msg.role !== "toolResult") {
      errors.push(`${tag}: entry "${entryId}" is not a toolResult message.`);
      continue;
    }

    if (allowTailStubs || usesLocator) {
      if (isCompactControlToolName(msg.toolName)) {
        errors.push(`${tag}: entry "${entryId}" is a compact_* control tool result and cannot be stubbed.`);
        continue;
      }
      if (slot.atomicSpan && !slot.atomicSpan.closed) {
        errors.push(`${tag}: entry "${entryId}" belongs to an unclosed in-flight tool call span and cannot be stubbed.`);
        continue;
      }
    }

    if (slot.isSystemEntry || (!(allowTailStubs || usesLocator) && isSlotProtected(analysis, slotIdx))) {
      errors.push(`${tag}: entry "${entryId}" is protected (system entry or active tail).`);
      continue;
    }
    const overlapping = candidates.find((c) => slotIdx! >= c.startIndex && slotIdx! <= c.endIndex);
    if (overlapping) {
      errors.push(`${tag}: entry "${entryId}" overlaps with ranges[${overlapping.inputIndex}] in the same batch.`);
      continue;
    }
    if (expectedToolName !== undefined && msg.toolName !== expectedToolName) {
      errors.push(
        `${tag}: toolName "${expectedToolName}" does not match target toolResult toolName "${String(msg.toolName ?? "")}" for entry "${entryId}".`,
      );
      continue;
    }
    if (slot.isBakedStub) {
      errors.push(`${tag}: entry "${entryId}" is already stubbed (details.${STUBBED_TOOL_RESULT_MARKER_KEY} present); refusing to double-count.`);
      continue;
    }
    if (analysis.activeStubToolResults.some((s) => s.entryId === entryId)) {
      errors.push(`${tag}: entry "${entryId}" is already stubbed by an active batch; refusing to double-count.`);
      continue;
    }

    const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
    const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
    const originalTokens = slot.estimatedTokens;
    const summaryTokens = estimateTextTokens(formatStubbedToolResultText(summary, label));
    normalizedStubs.push({
      entryId,
      toolCallId,
      toolName,
      summary,
      label,
      originalTokens,
      summaryTokens,
    });
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const stubSavedTokens = normalizedStubs.reduce(
    (sum, s) => sum + Math.max(0, s.originalTokens - s.summaryTokens),
    0,
  );

  // 6. Build normalized PersistedFoldRange entries and token savings stats.
  const normalizedRanges: PersistedFoldRange[] = [];
  const snappedNotes: string[] = [];
  let totalOriginalEntries = 0;
  let totalOriginalTokens = 0;
  let totalSummaryTokens = 0;

  // Active logical stubs still hold the original payload in the session, but in projection they
  // already cost only their summary. Charge them at that cost inside a covering range so
  // estimateWorkingMemory does not subtract the stub saving a second time.
  const logicalStubByEntryId = new Map<string, PersistedStubToolResult>();
  for (const stub of analysis.activeStubToolResults) {
    const idx = analysis.indexById.get(stub.entryId);
    if (idx !== undefined && !analysis.slots[idx].isBakedStub) {
      logicalStubByEntryId.set(stub.entryId, stub);
    }
  }

  for (const c of candidates) {
    const startId = analysis.slots[c.startIndex].entry.id;
    const endId = analysis.slots[c.endIndex].entry.id;
    const originalEntryCount = c.endIndex - c.startIndex + 1;

    // Compute current effective token cost of the covered slice (accounting for any prior folds being merged).
    let sliceTokens = 0;
    const priorFoldsInSlice = analysis.effectiveRanges.filter(
      (f) => f.startIndex >= c.startIndex && f.endIndex <= c.endIndex,
    );
    const foldByStart = new Map(priorFoldsInSlice.map((f) => [f.startIndex, f]));
    for (let i = c.startIndex; i <= c.endIndex; i++) {
      const prior = foldByStart.get(i);
      if (prior) {
        sliceTokens += prior.summaryTokens;
        i = prior.endIndex;
      } else {
        const slot = analysis.slots[i];
        const stub = logicalStubByEntryId.get(slot.entry.id);
        sliceTokens += stub
          ? (stub.summaryTokens > 0 ? stub.summaryTokens : estimateTextTokens(stub.summary))
          : slot.estimatedTokens;
      }
    }

    const formattedText = formatFoldedRangeSummary({
      startId,
      endId,
      summary: c.summary,
      label: c.label,
      originalEntryCount,
    });
    const summaryTokens = estimateTextTokens(formattedText);

    normalizedRanges.push({
      startId,
      endId,
      summary: c.summary,
      label: c.label,
      originalEntryCount,
      originalTokens: sliceTokens,
      summaryTokens,
    });

    if (c.snapReason) {
      snappedNotes.push(c.snapReason);
    }

    totalOriginalEntries += originalEntryCount;
    totalOriginalTokens += sliceTokens;
    totalSummaryTokens += summaryTokens;
  }

  return {
    ok: true,
    normalizedRanges,
    snappedNotes,
    totalOriginalEntries,
    totalOriginalTokens,
    totalSummaryTokens,
    estimatedSavedTokens: Math.max(0, totalOriginalTokens - totalSummaryTokens),
    normalizedStubs,
    stubSavedTokens,
  };
}

interface AlignmentAnchor {
  canonIdx: number;
  eventIdx: number;
}

function signatureCounts(signatures: Array<string | undefined>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const sig of signatures) {
    if (sig === undefined) continue;
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  return counts;
}

/**
 * Strictly increasing maximum common anchor chain over signatures that occur exactly once
 * in both canonical and event sequences (patience LIS, O(n log n)).
 */
function computeUniqueAnchors(
  canonSigs: string[],
  eventSigs: Array<string | undefined>,
): AlignmentAnchor[] {
  const canonFreq = signatureCounts(canonSigs);
  const eventFreq = signatureCounts(eventSigs);
  const eventFirstIndex = new Map<string, number>();
  for (let i = 0; i < eventSigs.length; i++) {
    const sig = eventSigs[i];
    if (sig !== undefined && !eventFirstIndex.has(sig)) eventFirstIndex.set(sig, i);
  }

  const candidates: AlignmentAnchor[] = [];
  for (let i = 0; i < canonSigs.length; i++) {
    const sig = canonSigs[i];
    if (canonFreq.get(sig) !== 1 || eventFreq.get(sig) !== 1) continue;
    const j = eventFirstIndex.get(sig);
    if (j !== undefined) candidates.push({ canonIdx: i, eventIdx: j });
  }

  const tails: number[] = [];
  const prev: number[] = new Array(candidates.length).fill(-1);
  for (let i = 0; i < candidates.length; i++) {
    const val = candidates[i].eventIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[tails[mid]].eventIdx < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const chain: AlignmentAnchor[] = [];
  let cursor = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cursor >= 0) {
    chain.push(candidates[cursor]);
    cursor = prev[cursor];
  }
  chain.reverse();
  return chain;
}

function foldOwnerForSlot(
  analysis: BranchAnalysis,
  slotIndex: number,
): ResolvedFoldRange | undefined {
  return analysis.effectiveRanges.find(
    (r) => slotIndex >= r.startIndex && slotIndex <= r.endIndex,
  );
}

/**
 * Project active fold ranges onto `event.messages` in `pi.on("context")`.
 *
 * Strong-identity alignment (never role-only): unique signatures establish a strictly
 * increasing anchor chain (LIS) that partitions alignment into disjoint local windows;
 * duplicate-signature count mismatches that straddle a fold boundary are treated as
 * ambiguous and their fold range is skipped rather than guessing which copy was filtered.
 * Each fold range removes ONLY its own matched indices, never a blind `[minIdx..maxIdx]` span.
 */
export function applyFoldsToMessages(
  eventMessages: AgentMessage[],
  analysis: BranchAnalysis,
): { messages: AgentMessage[]; appliedCount: number } {
  if (analysis.effectiveRanges.length === 0 || eventMessages.length === 0) {
    return { messages: eventMessages, appliedCount: 0 };
  }

  // Flatten canonical matchable messages with their owning slot index.
  const canonical: Array<{ slotIndex: number; signature: string }> = [];
  for (const slot of analysis.slots) {
    for (const msg of slot.visibleMessages) {
      const signature = messageIdentitySignature(msg);
      if (signature === undefined) continue;
      canonical.push({ slotIndex: slot.index, signature });
    }
  }

  if (canonical.length === 0) {
    return { messages: eventMessages, appliedCount: 0 };
  }

  const eventSignatures = eventMessages.map((msg) => messageIdentitySignature(msg));
  const slotToEventIndices = new Map<number, number[]>();
  const eventToSlotIndex = new Map<number, number>();
  const contaminatedRanges = new Set<ResolvedFoldRange>();

  const recordMatch = (slotIdx: number, eventIdx: number): void => {
    const list = slotToEventIndices.get(slotIdx);
    if (list) list.push(eventIdx);
    else slotToEventIndices.set(slotIdx, [eventIdx]);
    eventToSlotIndex.set(eventIdx, slotIdx);
  };

  // Strict fast path: strong identity must match 1:1 on the canonical prefix.
  // A front deletion + tail insertion of equal length and role sequence cannot enter here.
  let directAligned = eventMessages.length >= canonical.length;
  if (directAligned) {
    for (let i = 0; i < canonical.length; i++) {
      if (eventSignatures[i] !== canonical[i].signature) {
        directAligned = false;
        break;
      }
    }
  }

  if (directAligned) {
    for (let i = 0; i < canonical.length; i++) {
      recordMatch(canonical[i].slotIndex, i);
    }
  } else {
    // Anchor-bounded alignment: unique signatures partition the sequences into disjoint
    // local windows, so a filtered duplicate can never jump across a unique anchor.
    const anchors = computeUniqueAnchors(
      canonical.map((c) => c.signature),
      eventSignatures,
    );
    const boundaries: AlignmentAnchor[] = [
      { canonIdx: -1, eventIdx: -1 },
      ...anchors,
      { canonIdx: canonical.length, eventIdx: eventMessages.length },
    ];

    for (let b = 0; b < boundaries.length - 1; b++) {
      const prev = boundaries[b];
      const next = boundaries[b + 1];

      if (next.canonIdx < canonical.length && next.eventIdx < eventMessages.length) {
        recordMatch(canonical[next.canonIdx].slotIndex, next.eventIdx);
      }

      const cStart = prev.canonIdx + 1;
      const cEnd = next.canonIdx - 1;
      const eStart = prev.eventIdx + 1;
      const eEnd = next.eventIdx - 1;
      if (cStart > cEnd || eStart > eEnd) continue;

      const canonWindow = canonical.slice(cStart, cEnd + 1);
      const eventWindow = eventSignatures.slice(eStart, eEnd + 1);
      const canonCount = signatureCounts(canonWindow.map((c) => c.signature));
      const eventCount = signatureCounts(eventWindow);
      const eventPositionsBySig = new Map<string, number[]>();
      for (let k = 0; k < eventWindow.length; k++) {
        const sig = eventWindow[k];
        if (sig === undefined) continue;
        const list = eventPositionsBySig.get(sig) ?? [];
        list.push(eStart + k);
        eventPositionsBySig.set(sig, list);
      }

      const pairs: Array<{ canonIdx: number; eventIdx: number }> = [];
      for (const [sig, m] of canonCount) {
        const n = eventCount.get(sig) ?? 0;
        const canonPositions: number[] = [];
        for (let k = 0; k < canonWindow.length; k++) {
          if (canonWindow[k].signature === sig) canonPositions.push(cStart + k);
        }
        const eventPositions = eventPositionsBySig.get(sig) ?? [];

        if (m === n) {
          for (let k = 0; k < m; k++) {
            pairs.push({ canonIdx: canonPositions[k], eventIdx: eventPositions[k] });
          }
          continue;
        }

        // Duplicate-count mismatch: check whether the canonical copies straddle a fold boundary.
        const owners = canonPositions.map((cIdx) =>
          foldOwnerForSlot(analysis, canonical[cIdx].slotIndex),
        );
        const distinctOwners = new Set(owners);
        if (distinctOwners.size > 1) {
          for (const owner of distinctOwners) {
            if (owner) contaminatedRanges.add(owner);
          }
          console.warn(
            `[self-compaction] Ambiguous duplicate signature in local alignment window: ` +
              `${m} canonical vs ${n} event occurrences straddle a fold boundary; skipping affected fold range(s).`,
          );
          continue;
        }

        // All canonical copies share one fold owner (or are all unfolded): consuming
        // min(m, n) in order cannot misattribute across a fold boundary.
        const pairCount = Math.min(m, n);
        for (let k = 0; k < pairCount; k++) {
          pairs.push({ canonIdx: canonPositions[k], eventIdx: eventPositions[k] });
        }
      }

      pairs.sort((a, b) => a.canonIdx - b.canonIdx);
      let lastEventIdx = prev.eventIdx;
      for (const pair of pairs) {
        if (pair.eventIdx <= lastEventIdx) continue;
        lastEventIdx = pair.eventIdx;
        recordMatch(canonical[pair.canonIdx].slotIndex, pair.eventIdx);
      }
    }
  }

  interface RangePlan {
    range: ResolvedFoldRange;
    matchedIndices: number[];
    slotIndices: Set<number>;
    removeIndices: Set<number>;
    summaryMessage: UserMessage;
  }

  // Exact matched-index consumption per fold range (no [minIdx..maxIdx] span erasure).
  const rangePlans: RangePlan[] = [];
  for (const range of analysis.effectiveRanges) {
    if (contaminatedRanges.has(range)) {
      console.warn(
        `[self-compaction] Skipping fold range ${range.startId}..${range.endId}: ` +
          `ambiguous duplicate signatures straddle its boundary.`,
      );
      continue;
    }
    const matchedIndices: number[] = [];
    const slotIndices = new Set<number>();
    for (let s = range.startIndex; s <= range.endIndex; s++) {
      slotIndices.add(s);
      const indices = slotToEventIndices.get(s);
      if (!indices) continue;
      for (const idx of indices) matchedIndices.push(idx);
    }
    matchedIndices.sort((a, b) => a - b);
    if (matchedIndices.length === 0) {
      console.warn(
        `[self-compaction] Skipping fold range ${range.startId}..${range.endId}: ` +
          `0 matched messages in eventMessages.`,
      );
      continue;
    }
    rangePlans.push({
      range,
      matchedIndices,
      slotIndices,
      removeIndices: new Set(matchedIndices),
      summaryMessage: createFoldSummaryMessage(range),
    });
  }

  if (rangePlans.length === 0) {
    return { messages: eventMessages, appliedCount: 0 };
  }
  rangePlans.sort((a, b) => a.matchedIndices[0] - b.matchedIndices[0]);

  // Output-side toolCallId paired invariant over originally-paired pairs.
  const pairIndex = buildToolCallPairIndex(eventMessages.map((message, id) => ({ id, message })));
  const committedRemove = new Set<number>();
  const validPlans: RangePlan[] = [];

  const violatesPairInvariant = (remove: Set<number>): boolean => {
    for (const callId of pairIndex.pairedCallIds) {
      const assistantIdx = pairIndex.assistantByCallId.get(callId);
      const resultIndices = pairIndex.resultsByCallId.get(callId) ?? [];
      const assistantRemoved = assistantIdx !== undefined && remove.has(assistantIdx);
      const resultsRemoved = resultIndices.filter((idx) => remove.has(idx)).length;
      if (
        (assistantRemoved || resultsRemoved > 0) &&
        !(assistantRemoved && resultsRemoved === resultIndices.length)
      ) {
        return true;
      }
    }
    return false;
  };

  for (const plan of rangePlans) {
    const extraRemove = new Set<number>();
    let canClose = true;
    let violationDetail = "";
    // M10.6: structured task archive ranges deliberately cover whole historical task
    // intervals, including implicit `task-instruction` short-sentence anchors inside them.
    const isArchiveRange =
      typeof plan.range.label === "string" && plan.range.label.startsWith(TASK_ARCHIVE_LABEL_PREFIX);

    for (const idx of plan.matchedIndices) {
      const callIds = pairIndex.callIdsByPosition.get(idx);
      if (!callIds) continue;
      for (const callId of callIds) {
        if (!pairIndex.pairedCallIds.has(callId)) continue;
        const assistantIdx = pairIndex.assistantByCallId.get(callId);
        const resultIndices = pairIndex.resultsByCallId.get(callId) ?? [];
        const counterparts = [assistantIdx, ...resultIndices].filter(
          (cIdx): cIdx is number => cIdx !== undefined && !plan.removeIndices.has(cIdx),
        );
        for (const cIdx of counterparts) {
          const slotIdx = eventToSlotIndex.get(cIdx);
          if (
            slotIdx === undefined ||
            !plan.slotIndices.has(slotIdx) ||
            isSlotProtected(analysis, slotIdx) ||
            (!isArchiveRange &&
              analysis.anchorEntryIds.includes(analysis.slots[slotIdx].entry.id))
          ) {
            canClose = false;
            violationDetail = `toolCallId "${callId}" has a paired counterpart at event index ${cIdx} outside the foldable slot set`;
            break;
          }
          extraRemove.add(cIdx);
        }
        if (!canClose) break;
      }
      if (!canClose) break;
    }

    const candidateRemove = new Set<number>([
      ...committedRemove,
      ...plan.removeIndices,
      ...extraRemove,
    ]);
    if (!canClose || violatesPairInvariant(candidateRemove)) {
      console.warn(
        `[self-compaction] Skipping fold range ${plan.range.startId}..${plan.range.endId}: ` +
          `${violationDetail || "toolCallId pairing would be broken"}.`, 
      );
      continue;
    }

    for (const idx of [...plan.removeIndices, ...extraRemove]) committedRemove.add(idx);
    validPlans.push({ ...plan, removeIndices: new Set([...plan.removeIndices, ...extraRemove]) });
  }

  if (validPlans.length === 0) {
    return { messages: eventMessages, appliedCount: 0 };
  }

  const summaryByFirstIndex = new Map<number, UserMessage>();
  for (const plan of validPlans) {
    let first = Number.POSITIVE_INFINITY;
    for (const idx of plan.removeIndices) {
      if (idx < first) first = idx;
    }
    summaryByFirstIndex.set(first, plan.summaryMessage);
  }

  const output: AgentMessage[] = [];
  for (let mIdx = 0; mIdx < eventMessages.length; mIdx++) {
    const summary = summaryByFirstIndex.get(mIdx);
    if (summary) output.push(summary);
    if (committedRemove.has(mIdx)) continue;
    output.push(eventMessages[mIdx]);
  }

  return { messages: output, appliedCount: validPlans.length };
}

/**
 * Apply active logical stubs in place: clone the message object and content array, then replace
 * only the payload text. The protocol shell (role, toolCallId, toolName, isError, ...) and the
 * in-memory SessionEntry tree stay untouched. Physical bakes are never double counted.
 */
export function applyStubToolResults(
  eventMessages: AgentMessage[],
  analysis: BranchAnalysis,
): { messages: AgentMessage[]; appliedCount: number } {
  if (analysis.activeStubToolResults.length === 0 || eventMessages.length === 0) {
    return { messages: eventMessages, appliedCount: 0 };
  }

  const output = eventMessages.slice();
  let appliedCount = 0;

  for (const stub of analysis.activeStubToolResults) {
    const slotIdx = analysis.indexById.get(stub.entryId);
    if (slotIdx === undefined) continue;
    const slot = analysis.slots[slotIdx];
    if (slot.isBakedStub) continue;

    const target = slot.visibleMessages.find((m) => m.role === "toolResult");
    if (!target) continue;

    let msgIdx = -1;
    // P2-3: prefer strong identity (role + toolCallId + timestamp) over a bare toolCallId
    // match, so repeated toolCallIds cannot cause a stale target to be stubbed.
    const targetSig = messageIdentitySignature(target);
    if (targetSig !== undefined) {
      msgIdx = output.findIndex((m) => messageIdentitySignature(m) === targetSig);
    }
    if (msgIdx < 0) {
      const callId = stub.toolCallId ?? extractMessageRecord(target).toolCallId;
      if (typeof callId === "string") {
        msgIdx = output.findIndex(
          (m) => m.role === "toolResult" && extractMessageRecord(m).toolCallId === callId,
        );
      }
    }
    if (msgIdx < 0) continue;

    const original = extractMessageRecord(output[msgIdx]);
    const clone: Record<string, unknown> = { ...original };
    clone.content = [{ type: "text", text: formatStubbedToolResultText(stub.summary, stub.label) }];

    // Idempotency marker shared with enhanced-tree, written only onto the projected clone.
    const batch = analysis.activeBatches.find((b) => b.stubToolResults.some((s) => s.entryId === stub.entryId));
    const details = original.details && typeof original.details === "object"
      ? { ...(original.details as Record<string, unknown>) }
      : {};
    details[STUBBED_TOOL_RESULT_MARKER_KEY] = {
      batchId: batch?.batchId ?? "unknown",
      originalEntryId: stub.entryId,
      ...(stub.label ? { label: stub.label } : {}),
      originalTokens: stub.originalTokens,
      summaryTokens: stub.summaryTokens,
    };
    clone.details = details;

    output[msgIdx] = clone as AgentMessage;
    appliedCount++;
  }

  return { messages: output, appliedCount };
}

export interface FullFoldGuardResult {
  triggered: boolean;
  reason?: "mass-coverage" | "all-anchors-folded";
  coveragePercent?: number;
  survivingAnchors: string[];
  message?: string;
}

/**
 * One-shot mass-fold guard. `stubToolResults` keep the protocol shell in place and are
 * deliberately NOT counted as removed entries in the coverage ratio (documented口径).
 * Coverage merges this batch's ranges with every already-effective fold, deduplicated by
 * slot index, so two smaller ranges cannot bypass the 85% threshold. A stub-only batch
 * (no normalizedRanges) keeps every protocol shell and is always allowed through.
 */
export function checkFullFoldGuard(
  analysis: BranchAnalysis,
  normalizedRanges: PersistedFoldRange[],
  allowFullFold: boolean,
): FullFoldGuardResult {
  const compressible = getCompressibleSlots(analysis);
  const covered = new Set<number>();

  for (const r of analysis.effectiveRanges) {
    for (let i = r.startIndex; i <= r.endIndex; i++) covered.add(i);
  }
  for (const r of normalizedRanges) {
    const s = analysis.indexById.get(r.startId);
    const e = analysis.indexById.get(r.endId);
    if (s === undefined || e === undefined) continue;
    for (let i = Math.min(s, e); i <= Math.max(s, e); i++) covered.add(i);
  }

  const compressibleIdx = new Set(compressible.map((s) => s.index));
  let folded = 0;
  for (const i of covered) {
    if (compressibleIdx.has(i)) folded++;
  }
  const coveragePercent = compressible.length > 0 ? (folded / compressible.length) * 100 : 0;
  const survivingAnchors = analysis.anchorEntryIds.filter((id) => {
    const idx = analysis.indexById.get(id);
    return idx !== undefined && !covered.has(idx);
  });

  if (allowFullFold || compressible.length < 30 || normalizedRanges.length === 0) {
    return { triggered: false, survivingAnchors };
  }

  if (coveragePercent > 85) {
    return {
      triggered: true,
      reason: "mass-coverage",
      coveragePercent,
      survivingAnchors,
      message: [
        `Full-fold guard: this batch would fold ${coveragePercent.toFixed(1)}% of ${compressible.length} compressible context entries (leaving only ${(100 - coveragePercent).toFixed(1)}%; threshold >85%).`,
        survivingAnchors.length > 0
          ? `Surviving active [ANCHOR] / latest [TASK-PROMPT] to keep outside your ranges: ${survivingAnchors.join(", ")}.`
          : "No protected anchor survives; split the fold into smaller ranges or stub oversized tool results.",
        "Split the ranges across turns, keep an anchor outside the ranges, prefer stubToolResults, or pass allowFullFold: true to override.",
      ].join(" "),
    };
  }

  if (analysis.anchorEntryIds.length > 0 && survivingAnchors.length === 0) {
    return {
      triggered: true,
      reason: "all-anchors-folded",
      coveragePercent,
      survivingAnchors,
      message: [
        "Full-fold guard: this batch would fold every protected anchor (explicit [ANCHOR] / latest [TASK-PROMPT]) on the branch.",
        `Candidate anchors to preserve: ${analysis.anchorEntryIds.join(", ")}.`,
        "Keep at least one anchor outside the ranges, split into smaller batches, use stubToolResults, or pass allowFullFold: true to override.",
      ].join(" "),
    };
  }

  return { triggered: false, coveragePercent, survivingAnchors };
}
