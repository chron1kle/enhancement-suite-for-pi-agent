import { existsSync } from "node:fs";
import { copyFile, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage, type Usage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  sessionEntryToContextMessages,
  withFileMutationQueue,
  type BranchSummaryEntry,
  type CompactionEntry,
  type ContextEditEntry,
  type CustomEntry,
  type ModelChangeEntry,
  type SessionEntry,
  type SessionHeader,
  type SessionInfoEntry,
  type SessionManager,
  type ThinkingLevelChangeEntry,
} from "@earendil-works/pi-coding-agent";
import {
  backupAndAtomicallyReplaceSessionFileFromOps,
  buildAtomicToolSpans,
  DEFAULT_OVERWRITE_CUSTOM_TYPES,
  dedupeOverwriteCustomSkeletons,
  ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
  extractSelfContextFoldData,
  formatBytes,
  generateUniqueId,
  getRollingBackupPath,
  getSkeletonAncestorChain,
  measureWriteOpsBytes,
  orderSkeletonNodesForSerialization,
  pruneSessionFile,
  readEntryLineFromHandle,
  remapCompactionFirstKeptIdsOnSkeletons,
  removeOrphanLabelAndEditSkeletons,
  resolveActiveFoldsOnSkeletonPath,
  scanSessionSkeletonsStream,
  validateSkeletonTree,
  type SkeletonValidationNode,
} from "./prune.ts";
import type {
  CompactRangeOptions,
  CompactRangeOutcome,
  CompactRangeReport,
  EntrySkeleton,
  GraftRangeResult,
  RangeCompactionSummary,
  SelfContextFoldSkeletonData,
  SelfContextUnfoldSkeletonData,
  SkeletonScanResult,
  SnappedRangeResolution,
  SnappedRangeSuccess,
  WriteOp,
} from "./types.ts";
import {
  asContextEditEntry,
  asCustomEntry,
  asRecord,
  asSessionEntry,
  asSystemMessage,
  extractMessageRecord,
} from "./record-guards.ts";

type LabelEntry = Extract<SessionEntry, { type: "label" }>;

interface ToolSpan {
  start: number;
  end: number;
}

const SELF_CONTEXT_FOLD_CUSTOM_TYPE = "self-context-fold";
const SELF_CONTEXT_UNFOLD_CUSTOM_TYPE = "self-context-unfold";
export const ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE = "enhanced-tree-compaction-idmap";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSelfCompactionCustomType(customType: string): boolean {
  return (
    customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE ||
    customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE
  );
}

function isInternalCustomType(customType: string): boolean {
  return (
    isSelfCompactionCustomType(customType) ||
    customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE ||
    customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE
  );
}

/**
 * Stateful chronological ledger tracker for `self-context-fold` and `self-context-unfold`
 * events across Head -> Middle (compacted) -> Tail (cloned).
 *
 * Ensures:
 * - Multiple middle fold/unfold events are processed in exact order (never overwrite-collapsed).
 * - Fold batches absorbed entirely by the compacted middle range are recorded in `droppedBatchIds`.
 * - Subsequent `self-context-unfold` events (including `target: "last"`) are resolved against
 *   the original branch stack and rewritten or skipped so they never accidentally pop surviving
 *   Head fold batches.
 */
interface SelfCompactionHeadRecord {
  type: SessionEntry["type"];
  customType?: string;
  data?: unknown;
  foldData?: SelfContextFoldSkeletonData;
  unfoldData?: SelfContextUnfoldSkeletonData;
}

class SelfCompactionEventLedger {
  private readonly originalActiveStack: string[] = [];
  private readonly emittedActiveSet = new Set<string>();
  private readonly droppedBatchIds = new Set<string>();
  private readonly headIds: Set<string>;
  private readonly rangeEntryIds: Set<string>;
  private readonly summaryEntryId: string;

  constructor(
    headEntries: readonly SelfCompactionHeadRecord[],
    headIds: Set<string>,
    rangeEntryIds: Set<string>,
    summaryEntryId: string,
  ) {
    this.headIds = headIds;
    this.rangeEntryIds = rangeEntryIds;
    this.summaryEntryId = summaryEntryId;
    for (const entry of headEntries) {
      if (entry.type !== "custom" || !entry.customType || !isSelfCompactionCustomType(entry.customType)) {
        continue;
      }

      if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
        const batchId =
          entry.foldData?.batchId ??
          (isRecord(entry.data) && typeof entry.data.batchId === "string"
            ? entry.data.batchId
            : undefined);
        if (batchId) {
          this.originalActiveStack.push(batchId);
          this.emittedActiveSet.add(batchId);
        }
      } else if (entry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE) {
        const unfoldRecord: Record<string, unknown> | undefined = entry.unfoldData
          ? extractMessageRecord(entry.unfoldData)
          : isRecord(entry.data)
            ? entry.data
            : undefined;
        if (!unfoldRecord) continue;
        const removed = this.applyUnfoldToOriginalStack(unfoldRecord);
        for (const bid of removed) {
          this.emittedActiveSet.delete(bid);
        }
      }
    }
  }

  private applyUnfoldToOriginalStack(data: Record<string, unknown>): string[] {
    const removed: string[] = [];
    if (data.target === "all") {
      removed.push(...this.originalActiveStack);
      this.originalActiveStack.length = 0;
      return removed;
    }
    if (data.target === "last") {
      const popped = this.originalActiveStack.pop();
      if (popped !== undefined) removed.push(popped);
      return removed;
    }
    if (Array.isArray(data.unfoldedBatchIds) && data.unfoldedBatchIds.length > 0) {
      const targetSet = new Set(
        data.unfoldedBatchIds.filter((id): id is string => typeof id === "string" && id.length > 0),
      );
      for (let i = this.originalActiveStack.length - 1; i >= 0; i--) {
        const bid = this.originalActiveStack[i]!;
        if (targetSet.has(bid)) {
          removed.push(bid);
          this.originalActiveStack.splice(i, 1);
        }
      }
      removed.reverse();
      return removed;
    }
    if (typeof data.target === "string" && data.target.length > 0) {
      const idx = this.originalActiveStack.indexOf(data.target);
      if (idx >= 0) {
        removed.push(this.originalActiveStack[idx]!);
        this.originalActiveStack.splice(idx, 1);
      }
      return removed;
    }
    return removed;
  }

  processEntry(
    entry: CustomEntry,
    idMap: Map<string, string>,
  ): { skip: boolean; data: unknown } {
    const cloned = structuredClone(entry.data);
    if (!isRecord(cloned)) {
      return { skip: false, data: cloned };
    }

    const remapSingleId = (id: string): string => {
      const mapped = idMap.get(id);
      if (mapped !== undefined) return mapped;
      if (this.headIds.has(id)) return id;
      if (this.rangeEntryIds.has(id)) return this.summaryEntryId;
      return id;
    };

    for (const field of [
      "startId",
      "endId",
      "targetId",
      "targetEntryId",
      "entryId",
      "protectedFromEntryId",
    ]) {
      const val = cloned[field];
      if (typeof val === "string" && val.length > 0) {
        cloned[field] = remapSingleId(val);
      }
    }

    if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
      const batchId = typeof cloned.batchId === "string" && cloned.batchId ? cloned.batchId : undefined;

      let remainingRanges = 0;
      if (Array.isArray(cloned.ranges)) {
        const nextRanges: unknown[] = [];
        for (const item of cloned.ranges) {
          if (!isRecord(item)) {
            nextRanges.push(item);
            continue;
          }
          const rawStart = typeof item.startId === "string" ? item.startId : undefined;
          const rawEnd = typeof item.endId === "string" ? item.endId : undefined;

          if (rawStart && rawEnd && this.rangeEntryIds.has(rawStart) && this.rangeEntryIds.has(rawEnd)) {
            // Entire folded range was already absorbed into the grafted branch_summary node
            continue;
          }

          if (rawStart) item.startId = remapSingleId(rawStart);
          if (rawEnd) item.endId = remapSingleId(rawEnd);
          nextRanges.push(item);
        }
        cloned.ranges = nextRanges;
        remainingRanges = nextRanges.length;
      }

      let remainingStubs = 0;
      if (Array.isArray(cloned.stubToolResults)) {
        const nextStubs: unknown[] = [];
        for (const item of cloned.stubToolResults) {
          if (!isRecord(item)) {
            nextStubs.push(item);
            continue;
          }
          const rawEntryId = typeof item.entryId === "string" ? item.entryId : undefined;
          if (rawEntryId && this.rangeEntryIds.has(rawEntryId)) {
            // Stubbed toolResult was already absorbed into the grafted branch_summary node
            continue;
          }
          if (rawEntryId) {
            item.entryId = remapSingleId(rawEntryId);
          }
          nextStubs.push(item);
        }
        cloned.stubToolResults = nextStubs;
        remainingStubs = nextStubs.length;
      }

      if (remainingRanges === 0 && remainingStubs === 0) {
        if (batchId) {
          this.originalActiveStack.push(batchId);
          this.droppedBatchIds.add(batchId);
        }
        return { skip: true, data: cloned };
      }

      if (batchId) {
        this.originalActiveStack.push(batchId);
        this.emittedActiveSet.add(batchId);
      }
      return { skip: false, data: cloned };
    }

    // entry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE
    const originalRemoved = this.applyUnfoldToOriginalStack(cloned);
    const survivingTargets: string[] = [];
    const seenSurviving = new Set<string>();
    for (const bid of originalRemoved) {
      if (this.emittedActiveSet.has(bid) && !seenSurviving.has(bid)) {
        seenSurviving.add(bid);
        survivingTargets.push(bid);
      }
      this.emittedActiveSet.delete(bid);
    }

    if (survivingTargets.length === 0) {
      // Every batch affected by this unfold was either dropped (absorbed into middle range) or inactive.
      // Never emit an unfold that could accidentally pop a surviving Head batch!
      return { skip: true, data: cloned };
    }

    const remappedSurviving = survivingTargets.map((bid) => idMap.get(bid) ?? bid);
    if (cloned.target === "all") {
      cloned.unfoldedBatchIds = remappedSurviving;
    } else if (cloned.target === "last") {
      // Rewrite `target: "last"` to explicit surviving batchId(s) so stack-order differences cannot misfire
      cloned.target = remappedSurviving[0]!;
      cloned.unfoldedBatchIds = remappedSurviving;
    } else {
      cloned.unfoldedBatchIds = remappedSurviving;
      if (
        typeof cloned.target === "string" &&
        (this.droppedBatchIds.has(cloned.target) || !remappedSurviving.includes(cloned.target))
      ) {
        cloned.target = remappedSurviving[0]!;
      }
    }

    return { skip: false, data: cloned };
  }
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function applyContextEdit(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
  const messages = sessionEntryToContextMessages(entry);
  if (!edit) return messages;
  if (edit.replacement === null) return [];
  const replacementContent = edit.replacement.content;
  return messages.map((message) => {
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "toolResult" &&
      message.role !== "custom"
    ) {
      return message;
    }
    const content =
      (message.role === "assistant" || message.role === "toolResult") &&
      typeof replacementContent === "string"
        ? [{ type: "text" as const, text: replacementContent }]
        : replacementContent;
    return { ...message, content } as AgentMessage;
  });
}

function extractFileOpsFromEntries(entries: SessionEntry[]): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const readSet = new Set<string>();
  const modifiedSet = new Set<string>();

  for (const entry of entries) {
    if ((entry.type === "branch_summary" || entry.type === "compaction") && isRecord(entry.details)) {
      if (Array.isArray(entry.details.readFiles)) {
        for (const file of entry.details.readFiles) {
          if (typeof file === "string" && file) readSet.add(file);
        }
      }
      if (Array.isArray(entry.details.modifiedFiles)) {
        for (const file of entry.details.modifiedFiles) {
          if (typeof file === "string" && file) modifiedSet.add(file);
        }
      }
    }

    if (entry.type === "message" && entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
      for (const block of entry.message.content) {
        if (!isRecord(block) || block.type !== "toolCall" || typeof block.name !== "string") continue;
        const args = isRecord(block.arguments) ? block.arguments : {};
        const rawPath = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
        if (!rawPath) continue;
        if (block.name === "read") {
          readSet.add(rawPath);
        } else if (block.name === "edit" || block.name === "write") {
          modifiedSet.add(rawPath);
        }
      }
    }
  }

  for (const modified of modifiedSet) {
    readSet.delete(modified);
  }

  return {
    readFiles: [...readSet],
    modifiedFiles: [...modifiedSet],
  };
}

export function formatFileOperationsFooter(readFiles: string[], modifiedFiles: string[]): string {
  const parts: string[] = [];
  if (readFiles.length > 0) {
    parts.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    parts.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  }
  return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}

function appendFileOperationsIfMissing(
  summary: string,
  readFiles: string[],
  modifiedFiles: string[],
): string {
  const trimmed = summary.trim();
  if (trimmed.includes("<read-files>") || trimmed.includes("<modified-files>")) {
    return trimmed;
  }
  return `${trimmed}${formatFileOperationsFooter(readFiles, modifiedFiles)}`;
}

interface RangeSnapDescriptor {
  id: string;
  type: SessionEntry["type"];
  role?: string;
  firstKeptEntryId?: string;
  toolCallIds?: readonly string[];
  toolCallId?: string;
}

type SnapRangeBoundaryResult =
  | { valid: false; anchorId: string; cursorId: string; reason: string }
  | {
      valid: true;
      anchorId: string;
      cursorId: string;
      startIndex: number;
      endIndex: number;
      startEntryId: string;
      endEntryId: string;
      branchParentId: string | null;
      snapped: boolean;
      graftKind: "branch_summary" | "prefix_compaction";
      latestCompactionIdx: number;
      clampedToCompactionBoundary: boolean;
      notice?: string;
    };

function isLeadingSetupDescriptor(desc: RangeSnapDescriptor): boolean {
  if (desc.type === "message" && desc.role === "system") return true;
  return (
    desc.type === "model_change" ||
    desc.type === "thinking_level_change" ||
    desc.type === "session_info"
  );
}

function buildToolExecutionSpansFromDescriptors(
  path: readonly RangeSnapDescriptor[],
): ToolSpan[] {
  return buildAtomicToolSpans(path).spans.map((span) => ({
    start: span.start,
    end: span.end,
  }));
}

function toRangeSnapDescriptor(entry: SessionEntry): RangeSnapDescriptor {
  if (entry.type === "message") {
    const msg = entry.message;
    let toolCallIds: string[] | undefined;
    let toolCallId: string | undefined;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const ids: string[] = [];
      for (const block of msg.content) {
        if (
          isRecord(block) &&
          block.type === "toolCall" &&
          typeof block.id === "string" &&
          block.id.length > 0
        ) {
          ids.push(block.id);
        }
      }
      if (ids.length > 0) toolCallIds = ids;
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
      toolCallId = msg.toolCallId;
    }
    return {
      id: entry.id,
      type: entry.type,
      role: msg.role,
      toolCallIds,
      toolCallId,
    };
  }
  if (entry.type === "compaction") {
    return {
      id: entry.id,
      type: entry.type,
      firstKeptEntryId: entry.firstKeptEntryId,
    };
  }
  return { id: entry.id, type: entry.type };
}

function snapRangeBoundaries(
  path: readonly RangeSnapDescriptor[],
  anchorId: string,
  cursorId: string,
): SnapRangeBoundaryResult {
  if (path.length === 0) {
    return { valid: false, anchorId, cursorId, reason: "Active branch has no entries." };
  }

  const indexById = new Map<string, number>();
  path.forEach((entry, idx) => indexById.set(entry.id, idx));

  const anchorIdx = indexById.get(anchorId);
  const cursorIdx = indexById.get(cursorId);

  if (anchorIdx === undefined || cursorIdx === undefined) {
    return {
      valid: false,
      anchorId,
      cursorId,
      reason: "Range endpoints must both be on the active branch (•).",
    };
  }

  const rawStart = Math.min(anchorIdx, cursorIdx);
  const rawEnd = Math.max(anchorIdx, cursorIdx);
  let startIndex = rawStart;
  let endIndex = rawEnd;

  // Check interaction with any existing CompactionEntry on the active branch
  let latestCompactionIdx = -1;
  let latestCompaction: RangeSnapDescriptor | undefined;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]?.type === "compaction") {
      latestCompactionIdx = i;
      latestCompaction = path[i];
      break;
    }
  }

  let firstKeptIdx = -1;
  let clampedToCompactionBoundary = false;
  let notice: string | undefined;
  const markClamped = (boundaryId: string): void => {
    clampedToCompactionBoundary = true;
    notice = `Auto-aligned range start to latest compaction boundary (${boundaryId}).`;
  };

  if (latestCompaction && latestCompactionIdx >= 0) {
    firstKeptIdx =
      latestCompaction.firstKeptEntryId === latestCompaction.id
        ? latestCompactionIdx
        : (indexById.get(latestCompaction.firstKeptEntryId ?? "") ?? -1);

    if (firstKeptIdx >= 0 && endIndex < firstKeptIdx) {
      return {
        valid: false,
        anchorId,
        cursorId,
        reason:
          "Selected range is completely before the latest compaction boundary (outside active context). Use Prune to physically trim compacted-out history.",
      };
    }

    if (firstKeptIdx >= 0 && startIndex < firstKeptIdx && endIndex >= firstKeptIdx) {
      startIndex = firstKeptIdx;
      markClamped(path[firstKeptIdx]!.id);
    }
  }

  // Keep leading root system/setup entries in Head so the initial prompt/tool checkpoint stays at index 0
  if (startIndex === 0) {
    let firstNonSetup = 0;
    while (firstNonSetup < path.length && isLeadingSetupDescriptor(path[firstNonSetup]!)) {
      firstNonSetup++;
    }
    if (firstNonSetup > endIndex) {
      return {
        valid: false,
        anchorId,
        cursorId,
        reason: "Selected range only contains initial session setup metadata.",
      };
    }
    startIndex = firstNonSetup;
  }

  // If the selection straddles an existing CompactionEntry, absorb from firstKeptIdx so dead pre-compaction entries do not resurrect
  let graftKind: "branch_summary" | "prefix_compaction" = "branch_summary";
  if (latestCompactionIdx >= 0 && startIndex <= latestCompactionIdx && latestCompactionIdx <= endIndex) {
    if (firstKeptIdx >= 0) {
      startIndex = Math.min(startIndex, firstKeptIdx);
    }
    graftKind = "prefix_compaction";
  }

  // Expand boundaries across any overlapping assistant(toolCall)..toolResult spans (fixpoint)
  const spans = buildToolExecutionSpansFromDescriptors(path);
  let changed = true;
  while (changed) {
    changed = false;
    for (const span of spans) {
      if (span.start <= endIndex && span.end >= startIndex) {
        const clampedSpanStart =
          firstKeptIdx >= 0 ? Math.max(span.start, firstKeptIdx) : span.start;
        if (firstKeptIdx >= 0 && span.start < firstKeptIdx && !clampedToCompactionBoundary) {
          markClamped(path[firstKeptIdx]!.id);
        }
        if (clampedSpanStart < startIndex) {
          startIndex = clampedSpanStart;
          changed = true;
        }
        if (span.end > endIndex) {
          endIndex = span.end;
          changed = true;
        }
      }
    }
    if (
      latestCompactionIdx >= 0 &&
      graftKind === "branch_summary" &&
      startIndex <= latestCompactionIdx &&
      latestCompactionIdx <= endIndex
    ) {
      if (firstKeptIdx >= 0 && firstKeptIdx < startIndex) {
        startIndex = firstKeptIdx;
        changed = true;
      }
      graftKind = "prefix_compaction";
    }
  }

  return {
    valid: true,
    anchorId,
    cursorId,
    startIndex,
    endIndex,
    startEntryId: path[startIndex]!.id,
    endEntryId: path[endIndex]!.id,
    branchParentId: startIndex > 0 ? path[startIndex - 1]!.id : null,
    snapped: startIndex !== rawStart || endIndex !== rawEnd,
    graftKind,
    latestCompactionIdx,
    clampedToCompactionBoundary,
    ...(notice ? { notice } : {}),
  };
}

/**
 * Resolve and validate a range [anchorId .. cursorId] on the active branch path,
 * snapping boundaries to preserve leading setup entries and indivisible toolCall/toolResult spans.
 */
export function resolveSnappedRange(
  path: SessionEntry[],
  anchorId: string,
  cursorId: string,
): SnappedRangeResolution {
  const snapped = snapRangeBoundaries(path.map(toRangeSnapDescriptor), anchorId, cursorId);
  if (!snapped.valid) {
    return snapped;
  }

  const { startIndex, endIndex, startEntryId, endEntryId, branchParentId, graftKind } = snapped;
  const headEntries = path.slice(0, startIndex);
  const rangeEntries = path.slice(startIndex, endIndex + 1);
  const tailEntries = path.slice(endIndex + 1);

  // Build active context_edit map up to endIndex
  const editsByTarget = new Map<string, ContextEditEntry>();
  for (let i = 0; i <= endIndex; i++) {
    const entry = path[i];
    if (entry?.type === "context_edit") {
      editsByTarget.set(entry.targetId, entry);
    }
  }

  // Extract model-visible messages inside [startIndex .. endIndex]
  const messagesToSummarize: AgentMessage[] = [];
  for (const entry of rangeEntries) {
    const projected = applyContextEdit(entry, editsByTarget.get(entry.id));
    for (const msg of projected) {
      if (msg.role === "system") continue;
      messagesToSummarize.push(msg);
    }
  }

  if (messagesToSummarize.length === 0) {
    return {
      valid: false,
      anchorId,
      cursorId,
      reason: "Selected range contains no model-visible conversation messages to compact.",
    };
  }

  const estimatedTokens = messagesToSummarize.reduce((sum, msg) => sum + estimateTokens(msg), 0);
  const { readFiles, modifiedFiles } = extractFileOpsFromEntries(rangeEntries);
  const rangeEntryIds = new Set(rangeEntries.map((entry) => entry.id));

  return {
    valid: true,
    anchorId,
    cursorId,
    startIndex,
    endIndex,
    startEntryId,
    endEntryId,
    branchParentId,
    snapped: snapped.snapped,
    rangeEntryIds,
    rangeEntries,
    headEntries,
    tailEntries,
    messagesToSummarize,
    estimatedTokens,
    readFiles,
    modifiedFiles,
    graftKind,
    ...(snapped.clampedToCompactionBoundary ? { clampedToCompactionBoundary: true } : {}),
    ...(snapped.notice ? { notice: snapped.notice } : {}),
  };
}

/**
 * Graft a compacted summary node onto a SessionManager, preserving net state deltas from the
 * compacted range and replaying/cloning the kept tail entries onto the new branch.
 */
export function graftCompactedRange(
  manager: SessionManager,
  range: SnappedRangeSuccess,
  summary: RangeCompactionSummary,
  options?: { label?: string; overwriteCustomTypes?: readonly string[] },
): GraftRangeResult {
  const finalSummary = appendFileOperationsIfMissing(
    summary.summary,
    summary.readFiles,
    summary.modifiedFiles,
  );

  const summaryDetails = {
    readFiles: summary.readFiles,
    modifiedFiles: summary.modifiedFiles,
    compactedRange: {
      startEntryId: range.startEntryId,
      endEntryId: range.endEntryId,
      entryCount: range.rangeEntries.length,
      tokensBefore: range.estimatedTokens,
    },
  };

  if (range.graftKind === "prefix_compaction") {
    const firstKeptId = range.tailEntries[0]?.id ?? null;
    const summaryEntryId = manager.appendCompaction(
      finalSummary,
      firstKeptId,
      range.estimatedTokens,
      summaryDetails,
      false,
      summary.usage,
    );
    if (options?.label?.trim()) {
      manager.appendLabelChange(summaryEntryId, options.label.trim());
    }
    return {
      graftKind: "prefix_compaction",
      summaryEntryId,
      newLeafId: manager.getLeafId() ?? summaryEntryId,
      compactedEntryCount: range.rangeEntries.length,
      clonedTailCount: 0,
      estimatedTokensBefore: range.estimatedTokens,
      idMap: new Map(),
    };
  }

  const headIds = new Set(range.headEntries.map((entry) => entry.id));
  const overwriteTypes = new Set(
    options?.overwriteCustomTypes ?? DEFAULT_OVERWRITE_CUSTOM_TYPES,
  );

  // Capture existing resolved labels on tail entries before branching
  const tailLabels: Array<{ oldId: string; label: string }> = [];
  for (const entry of range.tailEntries) {
    const existingLabel = manager.getLabel(entry.id);
    if (existingLabel) {
      tailLabels.push({ oldId: entry.id, label: existingLabel });
    }
  }
  const tailLabelTargetIds = new Set(tailLabels.map((item) => item.oldId));

  // Collect active fold anchor IDs along the original active branch so referenced anchors survive
  const activePathFoldAnchorIds = new Set<string>();
  {
    const fullPath = [...range.headEntries, ...range.rangeEntries, ...range.tailEntries];
    const fullIndexById = new Map<string, number>();
    fullPath.forEach((e, idx) => fullIndexById.set(e.id, idx));
    const { ownerIndexByResultIndex } = buildAtomicToolSpans(fullPath.map(toRangeSnapDescriptor));
    const foldResolution = resolveActiveFoldsOnSkeletonPath(
      fullPath.map((e) => ({
        id: e.id,
        type: e.type,
        customType: e.type === "custom" ? e.customType : undefined,
        foldData:
          e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE
            ? extractSelfContextFoldData(e.data)
            : undefined,
        unfoldData:
          e.type === "custom" && e.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE
            ? extractUnfoldDataFromValue(e.data)
            : undefined,
      })),
    );
    for (const batch of foldResolution.activeBatches) {
      for (const r of batch.ranges) {
        activePathFoldAnchorIds.add(r.startId);
        activePathFoldAnchorIds.add(r.endId);
      }
      for (const s of batch.stubToolResults) {
        activePathFoldAnchorIds.add(s.entryId);
        const resultIdx = fullIndexById.get(s.entryId);
        if (resultIdx !== undefined) {
          const ownerIdx = ownerIndexByResultIndex.get(resultIdx);
          if (ownerIdx !== undefined) {
            activePathFoldAnchorIds.add(fullPath[ownerIdx]!.id);
          }
        }
      }
    }
  }

  // 1. Fork at branchParentId with a native branch_summary node
  const summaryEntryId = manager.branchWithSummary(
    range.branchParentId,
    finalSummary,
    summaryDetails,
    false,
    summary.usage,
  );

  const idMap = new Map<string, string>();

  // 2. Fold non-conversation state deltas from the compacted middle range
  const tailHasModelDetermination = range.tailEntries.some(
    (entry) =>
      entry.type === "model_change" ||
      (entry.type === "message" && entry.message.role === "assistant"),
  );
  const tailHasThinkingChange = range.tailEntries.some((entry) => entry.type === "thinking_level_change");
  const tailHasSessionInfo = range.tailEntries.some((entry) => entry.type === "session_info");
  const tailOverwriteCustomTypes = new Set(
    range.tailEntries
      .filter(
        (entry): entry is CustomEntry =>
          entry.type === "custom" &&
          !isInternalCustomType(entry.customType) &&
          overwriteTypes.has(entry.customType),
      )
      .map((entry) => entry.customType),
  );
  const tailEditedHeadTargets = new Set(
    range.tailEntries
      .filter((entry): entry is ContextEditEntry => entry.type === "context_edit")
      .map((entry) => entry.targetId),
  );

  let latestMiddleModel: { provider: string; modelId: string } | undefined;
  let latestMiddleThinking: ThinkingLevelChangeEntry | undefined;
  let latestMiddleSessionInfo: SessionInfoEntry | undefined;
  const latestMiddleCustomByType = new Map<string, { entry: CustomEntry; idx: number }>();
  const middlePreservedCustomEntries: Array<{ entry: CustomEntry; idx: number }> = [];
  const middleSelfCompactionEvents: CustomEntry[] = [];
  const middleIdMapEvents: CustomEntry[] = [];
  const latestMiddleHeadEdits = new Map<string, ContextEditEntry>();

  range.rangeEntries.forEach((entry, idx) => {
    if (entry.type === "message" && entry.message.role === "system") {
      // System messages carry prompt section and tool deltas; replay in order
      const newId = manager.appendMessage(structuredClone(entry.message));
      idMap.set(entry.id, newId);
    } else if (entry.type === "model_change") {
      latestMiddleModel = { provider: entry.provider, modelId: entry.modelId };
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      latestMiddleModel = { provider: entry.message.provider, modelId: entry.message.model };
    } else if (entry.type === "thinking_level_change") {
      latestMiddleThinking = entry;
    } else if (entry.type === "session_info") {
      latestMiddleSessionInfo = entry;
    } else if (entry.type === "custom") {
      if (isSelfCompactionCustomType(entry.customType)) {
        // Ordered append-only event ledger: never collapse via overwrite map
        middleSelfCompactionEvents.push(entry);
      } else if (entry.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE) {
        // Append-only compaction coordinate provenance: preserve in order across stacked compactions
        middleIdMapEvents.push(entry);
      } else if (entry.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE) {
        // Skip internal stale leaf anchors inside compacted range
      } else if (overwriteTypes.has(entry.customType)) {
        latestMiddleCustomByType.set(entry.customType, { entry, idx });
      } else {
        // Normal non-overwrite custom entries: preserve all chronologically
        middlePreservedCustomEntries.push({ entry, idx });
      }
    } else if (entry.type === "context_edit" && headIds.has(entry.targetId)) {
      latestMiddleHeadEdits.set(entry.targetId, entry);
    }
  });

  if (latestMiddleModel && !tailHasModelDetermination) {
    manager.appendModelChange(latestMiddleModel.provider, latestMiddleModel.modelId);
  }
  if (latestMiddleThinking && !tailHasThinkingChange) {
    manager.appendThinkingLevelChange(latestMiddleThinking.thinkingLevel);
  }
  if (latestMiddleSessionInfo && !tailHasSessionInfo && latestMiddleSessionInfo.name !== undefined) {
    manager.appendSessionInfo(latestMiddleSessionInfo.name);
  }

  const middleCustomToReplay: Array<{ entry: CustomEntry; idx: number }> = [
    ...middlePreservedCustomEntries,
  ];
  for (const [customType, item] of latestMiddleCustomByType) {
    if (!tailOverwriteCustomTypes.has(customType)) {
      middleCustomToReplay.push(item);
    }
  }
  middleCustomToReplay.sort((a, b) => a.idx - b.idx);
  for (const { entry: customEntry } of middleCustomToReplay) {
    const newId = manager.appendCustomEntry(
      customEntry.customType,
      structuredClone(customEntry.data),
    );
    idMap.set(customEntry.id, newId);
  }

  for (const [targetId, editEntry] of latestMiddleHeadEdits) {
    if (!tailEditedHeadTargets.has(targetId)) {
      const newId = manager.appendContextEdit(targetId, structuredClone(editEntry.replacement));
      idMap.set(editEntry.id, newId);
    }
  }

  // Replay middle enhanced-tree-compaction-idmap events chronologically so historical coordinate chains survive
  for (const idMapEvent of middleIdMapEvents) {
    const newId = manager.appendCustomEntry(
      idMapEvent.customType,
      structuredClone(idMapEvent.data),
    );
    idMap.set(idMapEvent.id, newId);
  }

  // Replay middle self-context-fold / self-context-unfold events chronologically
  const foldLedger = new SelfCompactionEventLedger(
    range.headEntries,
    headIds,
    range.rangeEntryIds,
    summaryEntryId,
  );
  const emptyIdMap = new Map<string, string>();
  for (const eventEntry of middleSelfCompactionEvents) {
    const processed = foldLedger.processEntry(eventEntry, emptyIdMap);
    if (!processed.skip) {
      const newId = manager.appendCustomEntry(eventEntry.customType, processed.data);
      idMap.set(eventEntry.id, newId);
    }
  }

  // 3. Replay / clone kept tail entries onto the grafted branch
  let clonedTailCount = 0;

  for (const entry of range.tailEntries) {
    switch (entry.type) {
      case "message": {
        const clonedMsg = structuredClone(entry.message);
        // Zero usage on cloned historical messages so session billing totals are never double-counted
        // and stale pre-compaction context token snapshots do not trigger premature auto-compaction.
        if (clonedMsg.role === "assistant") {
          clonedMsg.usage = zeroUsage();
        } else if (clonedMsg.role === "toolResult" && "usage" in clonedMsg && clonedMsg.usage) {
          delete clonedMsg.usage;
        }
        if (clonedMsg.role === "branchSummary" || clonedMsg.role === "compactionSummary") {
          break;
        }
        const newId = manager.appendMessage(clonedMsg);
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "custom_message": {
        const newId = manager.appendCustomMessageEntry(
          entry.customType,
          structuredClone(entry.content),
          entry.display,
          structuredClone(entry.details),
        );
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "branch_summary": {
        const currentLeaf = manager.getLeafId();
        const newId = manager.branchWithSummary(
          currentLeaf,
          entry.summary,
          structuredClone(entry.details),
          entry.fromHook,
          undefined,
        );
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "compaction": {
        let remappedFirstKept: string | null;
        if (entry.firstKeptEntryId === entry.id) {
          remappedFirstKept = null;
        } else if (headIds.has(entry.firstKeptEntryId)) {
          remappedFirstKept = entry.firstKeptEntryId;
        } else if (range.rangeEntryIds.has(entry.firstKeptEntryId)) {
          remappedFirstKept = summaryEntryId;
        } else {
          remappedFirstKept = idMap.get(entry.firstKeptEntryId) ?? summaryEntryId;
        }
        const newId = manager.appendCompaction(
          entry.summary,
          remappedFirstKept,
          entry.tokensBefore,
          structuredClone(entry.details),
          entry.fromHook,
          undefined,
        );
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "thinking_level_change": {
        const newId = manager.appendThinkingLevelChange(entry.thinkingLevel);
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "model_change": {
        const newId = manager.appendModelChange(entry.provider, entry.modelId);
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "custom": {
        if (
          entry.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE &&
          !activePathFoldAnchorIds.has(entry.id) &&
          !tailLabelTargetIds.has(entry.id)
        ) {
          break;
        }
        if (isSelfCompactionCustomType(entry.customType)) {
          const processed = foldLedger.processEntry(entry, idMap);
          if (!processed.skip) {
            const newId = manager.appendCustomEntry(entry.customType, processed.data);
            idMap.set(entry.id, newId);
            clonedTailCount++;
          }
        } else {
          const newId = manager.appendCustomEntry(entry.customType, structuredClone(entry.data));
          idMap.set(entry.id, newId);
          clonedTailCount++;
        }
        break;
      }
      case "session_info": {
        const newId = manager.appendSessionInfo(entry.name ?? "");
        idMap.set(entry.id, newId);
        clonedTailCount++;
        break;
      }
      case "context_edit": {
        if (headIds.has(entry.targetId)) {
          const newId = manager.appendContextEdit(entry.targetId, structuredClone(entry.replacement));
          idMap.set(entry.id, newId);
          clonedTailCount++;
        } else {
          const remappedTarget = idMap.get(entry.targetId);
          if (remappedTarget) {
            const newId = manager.appendContextEdit(remappedTarget, structuredClone(entry.replacement));
            idMap.set(entry.id, newId);
            clonedTailCount++;
          }
        }
        break;
      }
      case "usage":
      case "label":
        // Skip raw usage entries (to avoid double-billing) and inline label records (reapplied below).
        break;
    }
  }

  // 4. Reapply user labels on the summary node and cloned tail nodes
  if (options?.label?.trim()) {
    manager.appendLabelChange(summaryEntryId, options.label.trim());
  }
  for (const { oldId, label } of tailLabels) {
    const newId = idMap.get(oldId);
    if (newId) {
      manager.appendLabelChange(newId, label);
    }
  }

  // 5. Persist append-only oldId -> newId map for cross-compaction coordinate recovery (e.g., branch memory)
  manager.appendCustomEntry(ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
    summaryEntryId,
    compactedRange: summaryDetails.compactedRange,
    idMap: Object.fromEntries(idMap),
  });

  return {
    graftKind: "branch_summary",
    summaryEntryId,
    newLeafId: manager.getLeafId() ?? summaryEntryId,
    compactedEntryCount: range.rangeEntries.length,
    clonedTailCount,
    estimatedTokensBefore: range.estimatedTokens,
    idMap,
  };
}

interface CompactGraphNode {
  id: string;
  parentId: string | null;
  type: SessionEntry["type"];
  role?: string;
  customType?: string;
  targetId?: string;
  firstKeptEntryId?: string;
  foldData?: SelfContextFoldSkeletonData;
  unfoldData?: SelfContextUnfoldSkeletonData;
  hasExplicitParentId: boolean;
  orderIndex: number;
  source: "existing" | "graft-clone" | "synthetic";
  existingSkel?: EntrySkeleton;
  graftCloneSpec?: {
    newTimestamp: string;
    zeroUsage?: boolean;
    clearUsage?: boolean;
    newFromId?: string;
    newSystemMessage?: SystemMessage | null;
    newTargetId?: string;
    sanitizeSessionInfoName?: boolean;
  };
  syntheticEntry?: SessionEntry;
  isGraftedTail?: boolean;
}

export interface SkeletonCompactRangeOutcome {
  header: SessionHeader;
  ops: WriteOp[];
  graftOutcome: GraftRangeResult;
  report: CompactRangeReport;
}

function extractUnfoldDataFromValue(data: unknown): SelfContextUnfoldSkeletonData | undefined {
  if (!isRecord(data)) return undefined;
  if (typeof data.target !== "string" && !Array.isArray(data.unfoldedBatchIds)) {
    return undefined;
  }
  const unfoldedBatchIds = Array.isArray(data.unfoldedBatchIds)
    ? data.unfoldedBatchIds.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    ...(typeof data.target === "string" ? { target: data.target } : {}),
    ...(unfoldedBatchIds ? { unfoldedBatchIds } : {}),
  };
}

function toRangeSnapDescriptorFromSkeleton(skel: EntrySkeleton): RangeSnapDescriptor {
  return {
    id: skel.id,
    type: skel.type,
    role: skel.role,
    firstKeptEntryId: skel.firstKeptEntryId,
    toolCallIds: skel.toolCallIds,
    toolCallId: skel.toolCallId,
  };
}

async function computeCurrentSystemMessageFromNodes(
  fh: FileHandle,
  pathNodes: readonly {
    type: SessionEntry["type"];
    role?: string;
    existingSkel?: EntrySkeleton;
    syntheticEntry?: SessionEntry;
  }[],
): Promise<SystemMessage | undefined> {
  let lastCompIdx = -1;
  for (let i = pathNodes.length - 1; i >= 0; i--) {
    if (pathNodes[i]?.type === "compaction") {
      lastCompIdx = i;
      break;
    }
  }

  const sysMessages: SystemMessage[] = [];
  let startIdx = 0;

  if (lastCompIdx >= 0) {
    const compNode = pathNodes[lastCompIdx]!;
    let compObj: Record<string, unknown> | undefined;
    if (compNode.syntheticEntry) {
      compObj = asRecord(compNode.syntheticEntry);
    } else if (compNode.existingSkel) {
      compObj = await readEntryLineFromHandle(
        fh,
        compNode.existingSkel.byteOffset,
        compNode.existingSkel.strippedByteLength,
      );
    }
    if (compObj) {
      const sysMessage = asSystemMessage(compObj.systemMessage);
      if (sysMessage) sysMessages.push(sysMessage);
    }
    startIdx = lastCompIdx + 1;
  }

  for (let i = startIdx; i < pathNodes.length; i++) {
    const node = pathNodes[i]!;
    if (node.type !== "message" || node.role !== "system") continue;
    let msgObj: Record<string, unknown> | undefined;
    if (node.syntheticEntry && node.syntheticEntry.type === "message") {
      msgObj = extractMessageRecord(node.syntheticEntry.message);
    } else if (node.existingSkel) {
      const parsed = await readEntryLineFromHandle(
        fh,
        node.existingSkel.byteOffset,
        node.existingSkel.strippedByteLength,
      );
      if (isRecord(parsed.message)) {
        msgObj = parsed.message;
      }
    }
    if (msgObj && msgObj.role === "system") {
      const sysMessage = asSystemMessage(msgObj);
      if (sysMessage) sysMessages.push(sysMessage);
    }
  }

  return getCurrentSystemMessage(sysMessages);
}

/**
 * Two-pass zero-payload skeleton planner for `/enhanced-tree compact` (`compact-range`):
 * - Uses only lightweight `EntrySkeleton` metadata plus targeted single-line `FileHandle` reads
 *   for `[startIndex .. endIndex]` token estimation and `self-context-fold`/`unfold` events.
 * - Defaults to deduplicating `DEFAULT_OVERWRITE_CUSTOM_TYPES` per surviving branch leaf
 *   regardless of whether `pruneAfter` is `false` or `true`, while preserving all normal
 *   `custom` and `custom_message` entries verbatim.
 */
export async function planCompactRangeFromSkeletons(
  scan: SkeletonScanResult,
  fh: FileHandle,
  options: CompactRangeOptions,
): Promise<SkeletonCompactRangeOutcome> {
  if (!scan.header) {
    throw new Error("Session JSONL is missing a valid session header.");
  }

  const headerSkeleton = scan.header;
  const header = headerSkeleton.header;
  const skeletons = scan.skeletons;
  const pruneAfter = options.pruneAfter === true;
  const allBranches = options.allBranches === true;
  const overwriteTypes = new Set(options.overwriteCustomTypes ?? DEFAULT_OVERWRITE_CUSTOM_TYPES);

  const byId = new Map<string, EntrySkeleton>();
  const hasChildrenOriginal = new Set<string>();
  const existingIds = new Set<string>();
  const allNodesById = new Map<string, CompactGraphNode>();
  const orderById = new Map<string, number>();

  skeletons.forEach((skel, idx) => {
    byId.set(skel.id, skel);
    existingIds.add(skel.id);
    if (skel.parentId !== null) {
      hasChildrenOriginal.add(skel.parentId);
    }
    orderById.set(skel.id, idx);
    allNodesById.set(skel.id, {
      id: skel.id,
      parentId: skel.parentId ?? null,
      type: skel.type,
      role: skel.role,
      customType: skel.customType,
      targetId: skel.targetId,
      firstKeptEntryId: skel.firstKeptEntryId,
      foldData: skel.foldData,
      unfoldData: skel.unfoldData,
      hasExplicitParentId: skel.hasExplicitParentId,
      orderIndex: idx,
      source: "existing",
      existingSkel: skel,
    });
  });

  const requestedLeafId =
    options.currentLeafId !== undefined
      ? options.currentLeafId
      : skeletons.length > 0
        ? skeletons[skeletons.length - 1]!.id
        : null;

  if (requestedLeafId !== null && !byId.has(requestedLeafId)) {
    throw new Error(
      `Range is no longer valid on disk: Active leaf entry "${requestedLeafId}" not found in session.`,
    );
  }

  const activePath = requestedLeafId ? getSkeletonAncestorChain(requestedLeafId, byId) : [];
  const snapped = snapRangeBoundaries(
    activePath.map(toRangeSnapDescriptorFromSkeleton),
    options.anchorEntryId,
    options.cursorEntryId,
  );
  if (!snapped.valid) {
    throw new Error(`Range is no longer valid on disk: ${snapped.reason}`);
  }

  const { startIndex, endIndex, startEntryId, endEntryId, branchParentId, graftKind } = snapped;
  const headSkeletons = activePath.slice(0, startIndex);
  const rangeSkeletons = activePath.slice(startIndex, endIndex + 1);
  const tailSkeletons = activePath.slice(endIndex + 1);
  const headIds = new Set(headSkeletons.map((s) => s.id));
  const rangeEntryIds = new Set(rangeSkeletons.map((s) => s.id));

  // Targeted single-line reads across [startIndex .. endIndex] ONLY for model-visible message
  // validation and `estimatedTokens` (skipping `custom` payloads completely!).
  const editsByTarget = new Map<string, ContextEditEntry>();
  const latestRangeEditSkelByTarget = new Map<string, EntrySkeleton>();
  for (let i = 0; i <= endIndex; i++) {
    const skel = activePath[i];
    if (skel?.type === "context_edit" && skel.targetId && rangeEntryIds.has(skel.targetId)) {
      latestRangeEditSkelByTarget.set(skel.targetId, skel);
    }
  }
  for (const [targetId, editSkel] of latestRangeEditSkelByTarget) {
    const parsedEdit = asContextEditEntry(await readEntryLineFromHandle(
      fh,
      editSkel.byteOffset,
      editSkel.strippedByteLength,
    ));
    editsByTarget.set(targetId, parsedEdit);
  }

  let modelVisibleCount = 0;
  let estimatedTokens = 0;
  for (const skel of rangeSkeletons) {
    if (
      skel.type !== "message" &&
      skel.type !== "custom_message" &&
      skel.type !== "branch_summary" &&
      skel.type !== "compaction"
    ) {
      continue;
    }
    if (skel.type === "message" && skel.role === "system") continue;
    const edit = editsByTarget.get(skel.id);
    if (edit?.replacement === null) continue;

    const entry = asSessionEntry(await readEntryLineFromHandle(
      fh,
      skel.byteOffset,
      skel.strippedByteLength,
    ));
    const projected = applyContextEdit(entry, edit);
    for (const msg of projected) {
      if (msg.role === "system") continue;
      modelVisibleCount++;
      estimatedTokens += estimateTokens(msg);
    }
  }

  if (modelVisibleCount === 0) {
    throw new Error(
      "Range is no longer valid on disk: Selected range contains no model-visible conversation messages to compact.",
    );
  }

  // Resolve effective non-empty labels across the entire session (matching SessionManager._buildIndex)
  const effectiveLabelEntryByTarget = new Map<string, { label: string; labelSkel: EntrySkeleton }>();
  for (const skel of skeletons) {
    if (skel.type !== "label" || !skel.targetId) continue;
    if (skel.label && skel.label.trim().length > 0) {
      effectiveLabelEntryByTarget.set(skel.targetId, { label: skel.label, labelSkel: skel });
    } else {
      effectiveLabelEntryByTarget.delete(skel.targetId);
    }
  }

  const finalSummary = appendFileOperationsIfMissing(
    options.summary.summary,
    options.summary.readFiles,
    options.summary.modifiedFiles,
  );
  const summaryDetails = {
    readFiles: options.summary.readFiles,
    modifiedFiles: options.summary.modifiedFiles,
    compactedRange: {
      startEntryId,
      endEntryId,
      entryCount: rangeSkeletons.length,
      tokensBefore: estimatedTokens,
    },
  };

  let nextOrderIndex = skeletons.length;
  const graftedNodes: CompactGraphNode[] = [];
  const registerGraftedNode = (node: CompactGraphNode): void => {
    orderById.set(node.id, node.orderIndex);
    allNodesById.set(node.id, node);
    graftedNodes.push(node);
  };

  let summaryEntryId = "";
  let graftLeafId: string | null = null;
  const idMap = new Map<string, string>();

  if (graftKind === "prefix_compaction") {
    summaryEntryId = generateUniqueId(existingIds);
    const compTimestamp = new Date().toISOString();
    const sysMsg = await computeCurrentSystemMessageFromNodes(
      fh,
      activePath.map((s) => ({ type: s.type, role: s.role, existingSkel: s })),
    );
    const firstKeptId = tailSkeletons[0]?.id ?? summaryEntryId;
    const compEntry: CompactionEntry = {
      type: "compaction",
      id: summaryEntryId,
      parentId: requestedLeafId,
      timestamp: compTimestamp,
      summary: finalSummary,
      firstKeptEntryId: firstKeptId,
      tokensBefore: estimatedTokens,
      details: summaryDetails,
      fromHook: false,
      ...(options.summary.usage !== undefined ? { usage: options.summary.usage } : {}),
      ...(sysMsg
        ? { systemMessage: { ...sysMsg, timestamp: new Date(compTimestamp).getTime() } }
        : {}),
    };
    registerGraftedNode({
      id: summaryEntryId,
      parentId: requestedLeafId,
      type: "compaction",
      firstKeptEntryId: firstKeptId,
      hasExplicitParentId: true,
      orderIndex: nextOrderIndex++,
      source: "synthetic",
      syntheticEntry: compEntry,
    });
    graftLeafId = summaryEntryId;

    if (options.label?.trim()) {
      const lblId = generateUniqueId(existingIds);
      const lblText = options.label.trim();
      const lblEntry: LabelEntry = {
        type: "label",
        id: lblId,
        parentId: graftLeafId,
        timestamp: new Date().toISOString(),
        targetId: summaryEntryId,
        label: lblText,
      };
      registerGraftedNode({
        id: lblId,
        parentId: graftLeafId,
        type: "label",
        targetId: summaryEntryId,
        hasExplicitParentId: true,
        orderIndex: nextOrderIndex++,
        source: "synthetic",
        syntheticEntry: lblEntry,
      });
      graftLeafId = lblId;
    }
  } else {
    // branch_summary mode
    const tailLabels: Array<{ oldId: string; label: string }> = [];
    for (const skel of tailSkeletons) {
      const existingLabel = effectiveLabelEntryByTarget.get(skel.id);
      if (existingLabel) {
        tailLabels.push({ oldId: skel.id, label: existingLabel.label });
      }
    }
    const tailLabelTargetIds = new Set(tailLabels.map((item) => item.oldId));

    const activePathFoldAnchorIds = new Set<string>();
    {
      const activeIndexById = new Map<string, number>();
      activePath.forEach((s, idx) => activeIndexById.set(s.id, idx));
      const { ownerIndexByResultIndex } = buildAtomicToolSpans(activePath);
      const activeFoldRes = resolveActiveFoldsOnSkeletonPath(activePath);
      for (const batch of activeFoldRes.activeBatches) {
        for (const r of batch.ranges) {
          activePathFoldAnchorIds.add(r.startId);
          activePathFoldAnchorIds.add(r.endId);
        }
        for (const s of batch.stubToolResults) {
          activePathFoldAnchorIds.add(s.entryId);
          const resultIdx = activeIndexById.get(s.entryId);
          if (resultIdx !== undefined) {
            const ownerIdx = ownerIndexByResultIndex.get(resultIdx);
            if (ownerIdx !== undefined) {
              activePathFoldAnchorIds.add(activePath[ownerIdx]!.id);
            }
          }
        }
      }
    }

    summaryEntryId = generateUniqueId(existingIds);
    const branchSummaryEntry: BranchSummaryEntry = {
      type: "branch_summary",
      id: summaryEntryId,
      parentId: branchParentId,
      timestamp: new Date().toISOString(),
      fromId: requestedLeafId ?? "root",
      summary: finalSummary,
      details: summaryDetails,
      fromHook: false,
      ...(options.summary.usage !== undefined ? { usage: options.summary.usage } : {}),
    };
    registerGraftedNode({
      id: summaryEntryId,
      parentId: branchParentId,
      type: "branch_summary",
      hasExplicitParentId: true,
      orderIndex: nextOrderIndex++,
      source: "synthetic",
      syntheticEntry: branchSummaryEntry,
    });
    graftLeafId = summaryEntryId;

    const appendSyntheticNode = (entry: SessionEntry, isGraftedTail = false): void => {
      const foldData =
        entry.type === "custom" && entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE
          ? extractSelfContextFoldData(entry.data)
          : undefined;
      const unfoldData =
        entry.type === "custom" && entry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE
          ? extractUnfoldDataFromValue(entry.data)
          : undefined;
      registerGraftedNode({
        id: entry.id,
        parentId: graftLeafId,
        type: entry.type,
        role: entry.type === "message" ? entry.message.role : undefined,
        customType: entry.type === "custom" ? entry.customType : undefined,
        targetId:
          entry.type === "label" || entry.type === "context_edit" ? entry.targetId : undefined,
        firstKeptEntryId: entry.type === "compaction" ? entry.firstKeptEntryId : undefined,
        foldData,
        unfoldData,
        hasExplicitParentId: true,
        orderIndex: nextOrderIndex++,
        source: "synthetic",
        syntheticEntry: { ...entry, parentId: graftLeafId },
        isGraftedTail,
      });
      graftLeafId = entry.id;
    };

    const appendCloneNode = (
      sourceSkel: EntrySkeleton,
      newId: string,
      graftCloneSpec: CompactGraphNode["graftCloneSpec"],
      overrides?: {
        firstKeptEntryId?: string;
        targetId?: string;
        isGraftedTail?: boolean;
      },
    ): void => {
      registerGraftedNode({
        id: newId,
        parentId: graftLeafId,
        type: sourceSkel.type,
        role: sourceSkel.role,
        customType: sourceSkel.customType,
        targetId: overrides?.targetId ?? sourceSkel.targetId,
        firstKeptEntryId: overrides?.firstKeptEntryId ?? sourceSkel.firstKeptEntryId,
        foldData: sourceSkel.foldData,
        unfoldData: sourceSkel.unfoldData,
        hasExplicitParentId: true,
        orderIndex: nextOrderIndex++,
        source: "graft-clone",
        existingSkel: sourceSkel,
        graftCloneSpec,
        isGraftedTail: overrides?.isGraftedTail,
      });
      graftLeafId = newId;
    };

    // 2. Fold non-conversation state deltas from the compacted middle range
    const tailHasModelDetermination = tailSkeletons.some(
      (skel) =>
        skel.type === "model_change" || (skel.type === "message" && skel.role === "assistant"),
    );
    const tailHasThinkingChange = tailSkeletons.some(
      (skel) => skel.type === "thinking_level_change",
    );
    const tailHasSessionInfo = tailSkeletons.some((skel) => skel.type === "session_info");
    const tailOverwriteCustomTypes = new Set(
      tailSkeletons
        .filter(
          (skel) =>
            skel.type === "custom" &&
            skel.customType &&
            !isInternalCustomType(skel.customType) &&
            overwriteTypes.has(skel.customType),
        )
        .map((skel) => skel.customType!),
    );
    const tailEditedHeadTargets = new Set(
      tailSkeletons
        .filter((skel) => skel.type === "context_edit" && skel.targetId)
        .map((skel) => skel.targetId!),
    );

    let latestMiddleModel: { provider: string; modelId: string } | undefined;
    let latestMiddleThinking: string | undefined;
    let latestMiddleSessionInfoName: string | undefined;
    const latestMiddleCustomByType = new Map<string, { skel: EntrySkeleton; idx: number }>();
    const middlePreservedCustomEntries: Array<{ skel: EntrySkeleton; idx: number }> = [];
    const middleSelfCompactionEvents: EntrySkeleton[] = [];
    const middleIdMapEvents: EntrySkeleton[] = [];
    const latestMiddleHeadEdits = new Map<string, EntrySkeleton>();

    rangeSkeletons.forEach((skel, idx) => {
      if (skel.type === "message" && skel.role === "system") {
        const newId = generateUniqueId(existingIds);
        idMap.set(skel.id, newId);
        appendCloneNode(skel, newId, { newTimestamp: new Date().toISOString() });
      } else if (skel.type === "model_change" && skel.provider && skel.modelId) {
        latestMiddleModel = { provider: skel.provider, modelId: skel.modelId };
      } else if (
        skel.type === "message" &&
        skel.role === "assistant" &&
        skel.provider &&
        skel.modelId
      ) {
        latestMiddleModel = { provider: skel.provider, modelId: skel.modelId };
      } else if (skel.type === "thinking_level_change" && skel.thinkingLevel !== undefined) {
        latestMiddleThinking = skel.thinkingLevel;
      } else if (skel.type === "session_info") {
        latestMiddleSessionInfoName = skel.sessionInfoName;
      } else if (skel.type === "custom" && skel.customType) {
        if (isSelfCompactionCustomType(skel.customType)) {
          middleSelfCompactionEvents.push(skel);
        } else if (skel.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE) {
          middleIdMapEvents.push(skel);
        } else if (skel.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE) {
          // Skip stale leaf anchors inside compacted range
        } else if (overwriteTypes.has(skel.customType)) {
          latestMiddleCustomByType.set(skel.customType, { skel, idx });
        } else {
          middlePreservedCustomEntries.push({ skel, idx });
        }
      } else if (skel.type === "context_edit" && skel.targetId && headIds.has(skel.targetId)) {
        latestMiddleHeadEdits.set(skel.targetId, skel);
      }
    });

    if (latestMiddleModel && !tailHasModelDetermination) {
      const modelEntry: ModelChangeEntry = {
        type: "model_change",
        id: generateUniqueId(existingIds),
        parentId: graftLeafId,
        timestamp: new Date().toISOString(),
        provider: latestMiddleModel.provider,
        modelId: latestMiddleModel.modelId,
      };
      appendSyntheticNode(modelEntry);
    }
    if (latestMiddleThinking !== undefined && !tailHasThinkingChange) {
      const thinkingEntry: ThinkingLevelChangeEntry = {
        type: "thinking_level_change",
        id: generateUniqueId(existingIds),
        parentId: graftLeafId,
        timestamp: new Date().toISOString(),
        thinkingLevel: latestMiddleThinking,
      };
      appendSyntheticNode(thinkingEntry);
    }
    if (!tailHasSessionInfo && latestMiddleSessionInfoName !== undefined) {
      const infoEntry: SessionInfoEntry = {
        type: "session_info",
        id: generateUniqueId(existingIds),
        parentId: graftLeafId,
        timestamp: new Date().toISOString(),
        name: latestMiddleSessionInfoName.replace(/[\r\n]+/g, " ").trim(),
      };
      appendSyntheticNode(infoEntry);
    }

    const middleCustomToReplay: Array<{ skel: EntrySkeleton; idx: number }> = [
      ...middlePreservedCustomEntries,
    ];
    for (const [customType, item] of latestMiddleCustomByType) {
      if (!tailOverwriteCustomTypes.has(customType)) {
        middleCustomToReplay.push(item);
      }
    }
    middleCustomToReplay.sort((a, b) => a.idx - b.idx);
    for (const { skel: customSkel } of middleCustomToReplay) {
      const newId = generateUniqueId(existingIds);
      idMap.set(customSkel.id, newId);
      appendCloneNode(customSkel, newId, { newTimestamp: new Date().toISOString() });
    }

    for (const [, editSkel] of latestMiddleHeadEdits) {
      if (!tailEditedHeadTargets.has(editSkel.targetId!)) {
        const newId = generateUniqueId(existingIds);
        idMap.set(editSkel.id, newId);
        appendCloneNode(editSkel, newId, { newTimestamp: new Date().toISOString() });
      }
    }
    for (const idMapSkel of middleIdMapEvents) {
      const newId = generateUniqueId(existingIds);
      idMap.set(idMapSkel.id, newId);
      appendCloneNode(idMapSkel, newId, { newTimestamp: new Date().toISOString() });
    }

    // Initialize SelfCompactionEventLedger from headSkeletons without loading non-fold payloads
    const headLedgerRecords: SelfCompactionHeadRecord[] = [];
    for (const skel of headSkeletons) {
      if (
        skel.type === "custom" &&
        skel.customType &&
        isSelfCompactionCustomType(skel.customType)
      ) {
        if (skel.foldData || skel.unfoldData) {
          headLedgerRecords.push({
            type: skel.type,
            customType: skel.customType,
            foldData: skel.foldData,
            unfoldData: skel.unfoldData,
          });
        } else {
          const parsedHeadEvent = asCustomEntry(await readEntryLineFromHandle(
            fh,
            skel.byteOffset,
            skel.strippedByteLength,
          ));
          headLedgerRecords.push(parsedHeadEvent);
        }
      }
    }

    const foldLedger = new SelfCompactionEventLedger(
      headLedgerRecords,
      headIds,
      rangeEntryIds,
      summaryEntryId,
    );
    const emptyIdMap = new Map<string, string>();
    for (const eventSkel of middleSelfCompactionEvents) {
      const eventEntry = asCustomEntry(await readEntryLineFromHandle(
        fh,
        eventSkel.byteOffset,
        eventSkel.strippedByteLength,
      ));
      const processed = foldLedger.processEntry(eventEntry, emptyIdMap);
      if (!processed.skip) {
        const newId = generateUniqueId(existingIds);
        idMap.set(eventSkel.id, newId);
        appendSyntheticNode({
          type: "custom",
          customType: eventEntry.customType,
          data: processed.data,
          id: newId,
          parentId: graftLeafId,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // 3. Replay / clone kept tail entries onto the grafted branch (zero payload retention!)
    for (const skel of tailSkeletons) {
      switch (skel.type) {
        case "message": {
          if (skel.role === "branchSummary" || skel.role === "compactionSummary") {
            break;
          }
          const newId = generateUniqueId(existingIds);
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            {
              newTimestamp: new Date().toISOString(),
              zeroUsage: skel.role === "assistant" || skel.role === "toolResult",
            },
            { isGraftedTail: true },
          );
          break;
        }
        case "custom_message": {
          const newId = generateUniqueId(existingIds);
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            { newTimestamp: new Date().toISOString() },
            { isGraftedTail: true },
          );
          break;
        }
        case "branch_summary": {
          const newId = generateUniqueId(existingIds);
          const prevLeaf = graftLeafId ?? "root";
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            {
              newTimestamp: new Date().toISOString(),
              newFromId: prevLeaf,
              clearUsage: true,
            },
            { isGraftedTail: true },
          );
          break;
        }
        case "compaction": {
          const newId = generateUniqueId(existingIds);
          const origFirstKept = skel.firstKeptEntryId ?? "";
          let remappedFirstKept: string;
          if (origFirstKept === skel.id || origFirstKept === "") {
            remappedFirstKept = newId;
          } else if (headIds.has(origFirstKept)) {
            remappedFirstKept = origFirstKept;
          } else if (rangeEntryIds.has(origFirstKept)) {
            remappedFirstKept = summaryEntryId;
          } else {
            remappedFirstKept = idMap.get(origFirstKept) ?? summaryEntryId;
          }
          const compTimestamp = new Date().toISOString();
          const sysMsg = await computeCurrentSystemMessageFromNodes(fh, [
            ...headSkeletons.map((s) => ({ type: s.type, role: s.role, existingSkel: s })),
            ...graftedNodes.map((n) => ({
              type: n.type,
              role: n.role,
              existingSkel: n.existingSkel,
              syntheticEntry: n.syntheticEntry,
            })),
          ]);
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            {
              newTimestamp: compTimestamp,
              clearUsage: true,
              newSystemMessage: sysMsg
                ? { ...sysMsg, timestamp: new Date(compTimestamp).getTime() }
                : null,
            },
            { firstKeptEntryId: remappedFirstKept, isGraftedTail: true },
          );
          break;
        }
        case "thinking_level_change":
        case "model_change": {
          const newId = generateUniqueId(existingIds);
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            { newTimestamp: new Date().toISOString() },
            { isGraftedTail: true },
          );
          break;
        }
        case "custom": {
          if (
            skel.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE &&
            !activePathFoldAnchorIds.has(skel.id) &&
            !tailLabelTargetIds.has(skel.id)
          ) {
            break;
          }
          if (skel.customType && isSelfCompactionCustomType(skel.customType)) {
            const eventEntry = asCustomEntry(await readEntryLineFromHandle(
              fh,
              skel.byteOffset,
              skel.strippedByteLength,
            ));
            const processed = foldLedger.processEntry(eventEntry, idMap);
            if (!processed.skip) {
              const newId = generateUniqueId(existingIds);
              idMap.set(skel.id, newId);
              appendSyntheticNode(
                {
                  type: "custom",
                  customType: eventEntry.customType,
                  data: processed.data,
                  id: newId,
                  parentId: graftLeafId,
                  timestamp: new Date().toISOString(),
                },
                true,
              );
            }
          } else {
            const newId = generateUniqueId(existingIds);
            idMap.set(skel.id, newId);
            appendCloneNode(
              skel,
              newId,
              { newTimestamp: new Date().toISOString() },
              { isGraftedTail: true },
            );
          }
          break;
        }
        case "session_info": {
          const newId = generateUniqueId(existingIds);
          idMap.set(skel.id, newId);
          appendCloneNode(
            skel,
            newId,
            {
              newTimestamp: new Date().toISOString(),
              sanitizeSessionInfoName: true,
            },
            { isGraftedTail: true },
          );
          break;
        }
        case "context_edit": {
          if (!skel.targetId) break;
          let remappedTarget: string | undefined;
          if (headIds.has(skel.targetId)) {
            remappedTarget = skel.targetId;
          } else {
            remappedTarget = idMap.get(skel.targetId);
          }
          if (remappedTarget) {
            const newId = generateUniqueId(existingIds);
            idMap.set(skel.id, newId);
            appendCloneNode(
              skel,
              newId,
              {
                newTimestamp: new Date().toISOString(),
                newTargetId: remappedTarget,
              },
              { targetId: remappedTarget, isGraftedTail: true },
            );
          }
          break;
        }
        case "usage":
        case "label":
          break;
      }
    }

    // 4. Reapply user labels on the summary node and cloned tail nodes
    if (options.label?.trim()) {
      appendSyntheticNode({
        type: "label",
        id: generateUniqueId(existingIds),
        parentId: graftLeafId,
        timestamp: new Date().toISOString(),
        targetId: summaryEntryId,
        label: options.label.trim(),
      });
    } else if (pruneAfter && !allBranches) {
      const seenMidLabels = new Set<string>();
      const migratedMidLabels: string[] = [];
      for (const [targetId, { label }] of effectiveLabelEntryByTarget) {
        if (!rangeEntryIds.has(targetId)) continue;
        const trimmed = label.trim();
        if (!trimmed || seenMidLabels.has(trimmed)) continue;
        seenMidLabels.add(trimmed);
        migratedMidLabels.push(trimmed);
      }
      if (migratedMidLabels.length > 0) {
        appendSyntheticNode({
          type: "label",
          id: generateUniqueId(existingIds),
          parentId: graftLeafId,
          timestamp: new Date().toISOString(),
          targetId: summaryEntryId,
          label: migratedMidLabels.join(", "),
        });
      }
    }
    for (const { oldId, label } of tailLabels) {
      const newId = idMap.get(oldId);
      if (newId) {
        appendSyntheticNode({
          type: "label",
          id: generateUniqueId(existingIds),
          parentId: graftLeafId,
          timestamp: new Date().toISOString(),
          targetId: newId,
          label,
        });
      }
    }
  }

  // Step 3: Determine initial keptIds across existing + grafted nodes
  const keptIds = new Set<string>();
  const preservedLabelAnchorTarget = new Map<string, string>();
  let removedSideBranchCount = 0;
  let removedSideBranchEntries = 0;

  if (!pruneAfter) {
    for (const skel of skeletons) {
      keptIds.add(skel.id);
    }
    for (const node of graftedNodes) {
      keptIds.add(node.id);
    }
  } else {
    if (graftLeafId !== null) {
      for (const anc of getSkeletonAncestorChain(graftLeafId, allNodesById)) {
        keptIds.add(anc.id);
      }
    }
    if (!allBranches) {
      for (const [targetId, { labelSkel }] of effectiveLabelEntryByTarget) {
        if (!byId.has(targetId)) continue;
        // Bookmarks on cloned tail entries or compacted middle entries have been absorbed/migrated onto
        // the grafted branch; do not retain the abandoned pre-compaction branch solely for them.
        if (graftKind === "branch_summary" && (idMap.has(targetId) || rangeEntryIds.has(targetId))) {
          continue;
        }
        for (const anc of getSkeletonAncestorChain(targetId, allNodesById)) {
          keptIds.add(anc.id);
        }
        keptIds.add(labelSkel.id);
        preservedLabelAnchorTarget.set(labelSkel.id, targetId);
      }
    } else {
      for (const [targetId, { labelSkel }] of effectiveLabelEntryByTarget) {
        if (keptIds.has(targetId) && keptIds.has(labelSkel.id)) {
          keptIds.add(labelSkel.id);
        }
      }
    }

    for (const skel of skeletons) {
      if (!hasChildrenOriginal.has(skel.id) && !keptIds.has(skel.id)) {
        removedSideBranchCount++;
      }
      if (!keptIds.has(skel.id)) {
        removedSideBranchEntries++;
      }
    }
  }

  // Collect active fold anchors across ALL surviving branch leaves before deduplication
  const protectedFoldAnchorIds = new Set<string>();
  const preExistingMissingFoldAnchors = new Set<string>();
  {
    const survivingChildrenCount = new Map<string, number>();
    for (const id of keptIds) {
      survivingChildrenCount.set(id, 0);
    }
    for (const id of keptIds) {
      let curr = allNodesById.get(id)?.parentId ?? null;
      const guard = new Set<string>([id]);
      while (curr !== null && !guard.has(curr)) {
        guard.add(curr);
        if (keptIds.has(curr)) {
          survivingChildrenCount.set(curr, (survivingChildrenCount.get(curr) ?? 0) + 1);
          break;
        }
        curr = allNodesById.get(curr)?.parentId ?? null;
      }
    }

    for (const [leafId, count] of survivingChildrenCount) {
      if (count !== 0) continue;
      const path = getSkeletonAncestorChain(leafId, allNodesById);
      const pathIds = new Set(path.map((n) => n.id));
      const pathIndexById = new Map<string, number>();
      path.forEach((n, idx) => pathIndexById.set(n.id, idx));
      const { ownerIndexByResultIndex } = buildAtomicToolSpans(
        path.map((n) => ({
          type: n.type,
          role: n.role,
          toolCallIds: n.existingSkel?.toolCallIds,
          toolCallId: n.existingSkel?.toolCallId,
        })),
      );
      const resolution = resolveActiveFoldsOnSkeletonPath(path);
      for (const batch of resolution.activeBatches) {
        for (const r of batch.ranges) {
          protectedFoldAnchorIds.add(r.startId);
          protectedFoldAnchorIds.add(r.endId);
          if (!pathIds.has(r.startId)) preExistingMissingFoldAnchors.add(r.startId);
          if (!pathIds.has(r.endId)) preExistingMissingFoldAnchors.add(r.endId);
        }
        for (const s of batch.stubToolResults) {
          protectedFoldAnchorIds.add(s.entryId);
          const resultIdx = pathIndexById.get(s.entryId);
          if (resultIdx === undefined) {
            preExistingMissingFoldAnchors.add(s.entryId);
          } else {
            const ownerIdx = ownerIndexByResultIndex.get(resultIdx);
            if (ownerIdx !== undefined) {
              protectedFoldAnchorIds.add(path[ownerIdx]!.id);
            }
          }
        }
      }
    }
  }

  // When pruneAfter=true, strip obsolete internal leaf anchors across existing & grafted nodes
  if (pruneAfter) {
    const effectiveLabelTargetIds = new Set(effectiveLabelEntryByTarget.keys());
    const graftedLabelTargetIds = new Set<string>();
    for (const node of graftedNodes) {
      if (node.type === "label" && node.targetId) {
        graftedLabelTargetIds.add(node.targetId);
      }
    }
    for (const id of [...keptIds]) {
      const node = allNodesById.get(id);
      if (
        node &&
        (node.source === "existing" || node.source === "graft-clone") &&
        node.type === "custom" &&
        node.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE &&
        !protectedFoldAnchorIds.has(id) &&
        !effectiveLabelTargetIds.has(id) &&
        !graftedLabelTargetIds.has(id)
      ) {
        keptIds.delete(id);
      }
    }
  }

  // Step 4: Default deduplication of DEFAULT_OVERWRITE_CUSTOM_TYPES across ALL surviving branch leaves
  const resolveNearestKeptParent = (id: string): string | null => {
    let curr = allNodesById.get(id)?.parentId ?? null;
    const guard = new Set<string>([id]);
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      if (keptIds.has(curr) && curr !== id) {
        return curr;
      }
      curr = allNodesById.get(curr)?.parentId ?? null;
    }
    return null;
  };

  const dedupedIds = dedupeOverwriteCustomSkeletons(
    keptIds,
    (id) => allNodesById.get(id),
    resolveNearestKeptParent,
    overwriteTypes,
    protectedFoldAnchorIds,
  );
  const dedupedSnapshotCount = dedupedIds.length;

  const { removedOrphanLabelCount } = removeOrphanLabelAndEditSkeletons(
    keptIds,
    (id) => allNodesById.get(id),
  );

  // Clean deleted tail entries out of idMap & ensure graftLeafId points to a surviving kept node
  for (const [oldId, newId] of idMap) {
    if (!keptIds.has(newId)) {
      idMap.delete(oldId);
    }
  }
  while (graftLeafId !== null && !keptIds.has(graftLeafId)) {
    graftLeafId = allNodesById.get(graftLeafId)?.parentId ?? null;
  }

  const clonedTailCount =
    graftKind === "prefix_compaction"
      ? 0
      : graftedNodes.filter((n) => n.isGraftedTail && keptIds.has(n.id)).length;

  // Step 5 (graft): Persist append-only oldId -> newId map AFTER deduplication so every ID exists on disk
  if (graftKind === "branch_summary") {
    const idMapEntryId = generateUniqueId(existingIds);
    const idMapEntry: CustomEntry = {
      type: "custom",
      customType: ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
      id: idMapEntryId,
      parentId: graftLeafId,
      timestamp: new Date().toISOString(),
      data: {
        summaryEntryId,
        compactedRange: summaryDetails.compactedRange,
        idMap: Object.fromEntries(idMap),
      },
    };
    const idMapNode: CompactGraphNode = {
      id: idMapEntryId,
      parentId: graftLeafId,
      type: "custom",
      customType: ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
      hasExplicitParentId: true,
      orderIndex: nextOrderIndex++,
      source: "synthetic",
      syntheticEntry: idMapEntry,
    };
    registerGraftedNode(idMapNode);
    keptIds.add(idMapEntryId);
    graftLeafId = idMapEntryId;
  }

  const newLeafId = graftLeafId ?? summaryEntryId;

  // Remap any CompactionEntry.firstKeptEntryId pointing to a deduplicated/removed entry
  const nextFirstKeptById = remapCompactionFirstKeptIdsOnSkeletons(keptIds, allNodesById);

  // Re-stitch parentId pointers to nearest kept ancestor
  let reparentedCount = 0;
  const nextParentById = new Map<string, string | null>();
  const stitchedValidationNodes: SkeletonValidationNode[] = [];

  for (const id of keptIds) {
    const node = allNodesById.get(id);
    if (!node) continue;

    let nextParent = resolveNearestKeptParent(id);
    if (nextParent === null && node.source === "existing" && node.type === "label") {
      const targetAnchor = preservedLabelAnchorTarget.get(id);
      if (targetAnchor && targetAnchor !== id && keptIds.has(targetAnchor)) {
        nextParent = targetAnchor;
      }
    }

    if (node.source === "existing" && nextParent !== (node.existingSkel!.parentId ?? null)) {
      reparentedCount++;
    }
    nextParentById.set(id, nextParent);

    stitchedValidationNodes.push({
      id: node.id,
      parentId: nextParent,
      type: node.type,
      targetId: node.targetId,
      firstKeptEntryId: nextFirstKeptById.get(id) ?? node.firstKeptEntryId,
      customType: node.customType,
      foldData: node.foldData,
      unfoldData: node.unfoldData,
    });
  }

  const orderedNodes = orderSkeletonNodesForSerialization(
    stitchedValidationNodes,
    orderById,
    newLeafId,
  );
  const persistedLeafId =
    orderedNodes.length > 0 ? orderedNodes[orderedNodes.length - 1]!.id : null;

  validateSkeletonTree(header, orderedNodes, persistedLeafId, {
    validateActiveFolds: true,
    ignoreMissingFoldAnchorIds: preExistingMissingFoldAnchors,
  });

  // Build Pass 2 WriteOp[] plan
  const ops: WriteOp[] = [
    {
      kind: "passthrough",
      byteOffset: headerSkeleton.byteOffset,
      strippedByteLength: headerSkeleton.strippedByteLength,
    },
  ];

  for (const valNode of orderedNodes) {
    const node = allNodesById.get(valNode.id)!;
    const nextParent = nextParentById.get(valNode.id) ?? null;
    const remappedFirstKept = nextFirstKeptById.get(valNode.id);

    if (node.source === "synthetic") {
      const entry = structuredClone(node.syntheticEntry!);
      entry.parentId = nextParent;
      if (entry.type === "compaction" && remappedFirstKept !== undefined) {
        entry.firstKeptEntryId = remappedFirstKept;
      }
      ops.push({ kind: "synthetic", entry });
      continue;
    }

    if (node.source === "graft-clone") {
      const skel = node.existingSkel!;
      const spec = node.graftCloneSpec!;
      const effectiveFirstKept = remappedFirstKept ?? node.firstKeptEntryId;
      ops.push({
        kind: "patch",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
        newId: node.id,
        newParentId: nextParent,
        newTimestamp: spec.newTimestamp,
        ...(spec.zeroUsage ? { zeroUsage: true } : {}),
        ...(spec.clearUsage ? { clearUsage: true } : {}),
        ...(spec.newFromId !== undefined ? { newFromId: spec.newFromId } : {}),
        ...(effectiveFirstKept !== undefined ? { newFirstKeptEntryId: effectiveFirstKept } : {}),
        ...(spec.newSystemMessage !== undefined
          ? { newSystemMessage: spec.newSystemMessage }
          : {}),
        ...(spec.newTargetId !== undefined ? { newTargetId: spec.newTargetId } : {}),
        ...(spec.sanitizeSessionInfoName ? { sanitizeSessionInfoName: true } : {}),
      });
      continue;
    }

    const skel = node.existingSkel!;
    const needsPatch =
      nextParent !== (skel.parentId ?? null) ||
      !skel.hasExplicitParentId ||
      remappedFirstKept !== undefined;

    if (needsPatch) {
      ops.push({
        kind: "patch",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
        newParentId: nextParent,
        ...(remappedFirstKept !== undefined ? { newFirstKeptEntryId: remappedFirstKept } : {}),
      });
    } else {
      ops.push({
        kind: "passthrough",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
      });
    }
  }

  const graftOutcome: GraftRangeResult = {
    graftKind,
    summaryEntryId,
    newLeafId,
    compactedEntryCount: rangeSkeletons.length,
    clonedTailCount,
    estimatedTokensBefore: estimatedTokens,
    idMap,
  };

  const report: CompactRangeReport = {
    sessionId: header.id,
    dryRun: options.dryRun === true,
    pruneAfter,
    allBranches,
    graftKind,
    summaryEntryId,
    newLeafId,
    persistedLeafId,
    compactedEntryCount: rangeSkeletons.length,
    clonedTailCount,
    estimatedTokensBefore: estimatedTokens,
    originalEntryCount: skeletons.length,
    finalEntryCount: orderedNodes.length,
    originalBytes: scan.rawBytes,
    finalBytes: 0,
    removedSideBranchCount,
    removedSideBranchEntries,
    dedupedSnapshotCount,
    removedOrphanLabelCount,
    reparentedCount,
  };

  return {
    header,
    ops,
    graftOutcome,
    report,
  };
}

/**
 * Execute `/enhanced-tree compact` (`compact-range`) on a persisted session `.jsonl` file
 * via the Two-Pass Zero-Payload Skeleton Stream Engine, deduplicating `DEFAULT_OVERWRITE_CUSTOM_TYPES`
 * across all surviving branch leaves regardless of `pruneAfter`.
 */
export async function compactRangeInSessionFile(
  sessionFile: string,
  options: CompactRangeOptions,
): Promise<CompactRangeOutcome> {
  const dryRun = options.dryRun === true;

  return withFileMutationQueue(sessionFile, async () => {
    if (!existsSync(sessionFile)) {
      throw new Error(
        "Session file has not been persisted to disk yet (send at least one message first).",
      );
    }

    const scan = await scanSessionSkeletonsStream(sessionFile);
    let outcome: SkeletonCompactRangeOutcome;
    let measuredDryBytes = 0;

    const fh = await open(sessionFile, "r");
    try {
      outcome = await planCompactRangeFromSkeletons(scan, fh, options);
      if (dryRun) {
        measuredDryBytes = await measureWriteOpsBytes(fh, outcome.ops);
      }
    } finally {
      await fh.close();
    }

    if (dryRun) {
      return {
        graftOutcome: outcome.graftOutcome,
        report: {
          ...outcome.report,
          sessionFile,
          dryRun: true,
          finalBytes: measuredDryBytes,
        },
      };
    }

    const { backupPath, bytesWritten } = await backupAndAtomicallyReplaceSessionFileFromOps(
      sessionFile,
      outcome.header,
      outcome.ops,
    );

    if (options.pruneAfter && options.bakeFolds) {
      const rollingBackupPath = getRollingBackupPath(outcome.header.id);
      const holdingBackupTmp = `${rollingBackupPath}.hold-${process.pid}-${Date.now()}.tmp`;
      let movedBackupAside = false;
      try {
        if (existsSync(backupPath)) {
          await mkdir(dirname(holdingBackupTmp), { recursive: true });
          await copyFile(backupPath, holdingBackupTmp);
          movedBackupAside = true;
        }
        const bakedPrune = await pruneSessionFile(sessionFile, {
          allBranches: options.allBranches === true,
          bakeFolds: true,
          dryRun: false,
          currentLeafId: outcome.graftOutcome.newLeafId,
          overwriteCustomTypes: options.overwriteCustomTypes,
        });
        if (movedBackupAside && existsSync(holdingBackupTmp)) {
          await rename(holdingBackupTmp, rollingBackupPath);
          movedBackupAside = false;
        }
        return {
          graftOutcome: {
            ...outcome.graftOutcome,
            newLeafId: bakedPrune.persistedLeafId ?? outcome.graftOutcome.newLeafId,
          },
          report: {
            ...outcome.report,
            sessionFile,
            dryRun: false,
            finalEntryCount: bakedPrune.prunedEntryCount,
            finalBytes: bakedPrune.prunedBytes,
            persistedLeafId: bakedPrune.persistedLeafId,
            dedupedSnapshotCount: outcome.report.dedupedSnapshotCount + bakedPrune.dedupedSnapshotCount,
            removedOrphanLabelCount:
              outcome.report.removedOrphanLabelCount + bakedPrune.removedOrphanLabelCount,
            backupPath: rollingBackupPath,
          },
        };
      } finally {
        if (movedBackupAside) {
          try {
            await unlink(holdingBackupTmp);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }

    return {
      graftOutcome: outcome.graftOutcome,
      report: {
        ...outcome.report,
        sessionFile,
        dryRun: false,
        finalBytes: bytesWritten,
        backupPath,
      },
    };
  });
}

export function formatCompactRangeReport(report: CompactRangeReport): string {
  const prefix = report.dryRun ? "[Dry Run] Compact Range Estimate" : "Range Compacted";
  const savedBytes = Math.max(0, report.originalBytes - report.finalBytes);
  const savedPct =
    report.originalBytes > 0 ? ((savedBytes / report.originalBytes) * 100).toFixed(1) : "0.0";
  const lines = [
    `${prefix} (${report.graftKind}, pruneAfter=${String(report.pruneAfter)}):`,
    `• Compacted: ${report.compactedEntryCount} entries (~${report.estimatedTokensBefore.toLocaleString()} tokens) -> ${report.summaryEntryId}`,
    `• Cloned tail: ${report.clonedTailCount} entries (newLeaf=${report.newLeafId})`,
    `• File entries: ${report.originalEntryCount} -> ${report.finalEntryCount}`,
    `• Size: ${formatBytes(report.originalBytes)} -> ${formatBytes(report.finalBytes)} (-${formatBytes(savedBytes)}, ${savedPct}%)`,
    `• Deduped overwrite snapshots: ${report.dedupedSnapshotCount}`,
  ];
  if (report.pruneAfter) {
    lines.push(
      `• Removed side branches: ${report.removedSideBranchCount} (${report.removedSideBranchEntries} entries)`,
    );
  }
  if (report.backupPath) {
    lines.push(`• Rolling backup: ${report.backupPath}`);
  }
  return lines.join("\n");
}

/**
 * Global read-only SPI symbol exposed by `self-compaction` (weakly probed via `globalThis`).
 * Zero cross-package imports; when absent or invalid, local `estimateTokens` fallback runs.
 */
export const SELF_COMPACTION_SPI_SYMBOL = Symbol.for("pi.selfCompaction.spi.v1");

export const CONTEXT_BREAKDOWN_SEGMENT_KEYS = [
  "system_tools",
  "folded",
  "selected_or_heavy",
  "normal_history",
  "active_tail",
] as const;

export type ContextBreakdownSegmentKey = (typeof CONTEXT_BREAKDOWN_SEGMENT_KEYS)[number];

export const CONTEXT_BREAKDOWN_GLYPHS: Readonly<Record<ContextBreakdownSegmentKey, string>> = {
  system_tools: "█",
  folded: "▓",
  selected_or_heavy: "▒",
  normal_history: "░",
  active_tail: "·",
};

const LOCAL_HEAVY_OUTPUT_MIN_CHARS = 24_000;
const LOCAL_PROTECTED_TAIL_STEPS = 4;

export interface ContextBreakdownSegment {
  key: ContextBreakdownSegmentKey;
  labelKey?: string;
  label?: string;
  tokens: number;
  ratio: number;
}

export interface ContextBreakdownOptions {
  contextWindow?: number;
  selectedEntryIds?: readonly string[];
  selectedRange?: { startId: string; endId: string };
  locale?: "en" | "zh";
  protectedTailSteps?: number;
}

export interface ContextBreakdownSnapshot {
  version?: number;
  totalTokens: number;
  rawSegmentSum?: number;
  contextWindow: number | null;
  percent: number | null;
  usedProviderUsage: boolean;
  isEstimatedAfterFold?: boolean;
  calibrationDeltaTokens?: number;
  hasSelection: boolean;
  protectedFromIndex?: number;
  protectedFromEntryId?: string | null;
  heavyOutputCount?: number;
  heavyOutputTokens?: number;
  selectedTokens?: number;
  segments: ContextBreakdownSegment[];
}

export interface ResolvedContextBreakdown extends ContextBreakdownSnapshot {
  source: "spi" | "local";
}

export interface RangeCompressionProjection {
  source: "spi" | "local";
  rangeTokens: number;
  estimatedSummaryTokens: number;
  savedTokens: number;
  deltaPct: number;
  savedPctOfRange: number;
  limitedBenefit: boolean;
  before: ResolvedContextBreakdown;
  after: ResolvedContextBreakdown;
}

interface SelfCompactionSpiLike {
  getContextBreakdownSnapshot?(options?: ContextBreakdownOptions): unknown;
}

function isValidBreakdownSnapshot(raw: unknown): raw is ContextBreakdownSnapshot {
  if (!isRecord(raw)) return false;
  if (typeof raw.totalTokens !== "number" || !Number.isFinite(raw.totalTokens) || raw.totalTokens < 0) {
    return false;
  }
  if (!Array.isArray(raw.segments) || raw.segments.length === 0) return false;
  const seen = new Set<string>();
  for (const item of raw.segments) {
    if (!isRecord(item)) return false;
    if (typeof item.key !== "string") return false;
    if (!(CONTEXT_BREAKDOWN_SEGMENT_KEYS as readonly string[]).includes(item.key)) continue;
    if (typeof item.tokens !== "number" || !Number.isFinite(item.tokens) || item.tokens < 0) {
      return false;
    }
    seen.add(item.key);
  }
  return CONTEXT_BREAKDOWN_SEGMENT_KEYS.every((key) => seen.has(key));
}

function normalizeSpiSnapshot(raw: ContextBreakdownSnapshot): ContextBreakdownSnapshot {
  const byKey = new Map<ContextBreakdownSegmentKey, ContextBreakdownSegment>();
  for (const seg of raw.segments) {
    if ((CONTEXT_BREAKDOWN_SEGMENT_KEYS as readonly string[]).includes(seg.key)) {
      byKey.set(seg.key, seg);
    }
  }
  const segments: ContextBreakdownSegment[] = CONTEXT_BREAKDOWN_SEGMENT_KEYS.map((key) => {
    const found = byKey.get(key);
    const tokens = Math.max(0, Math.round(found?.tokens ?? 0));
    return {
      key,
      labelKey: found?.labelKey ?? key,
      label: typeof found?.label === "string" ? found.label : undefined,
      tokens,
      ratio: 0,
    };
  });
  const totalFromSegments = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const totalTokens = Math.max(totalFromSegments, Math.round(raw.totalTokens));
  for (const seg of segments) {
    seg.ratio = totalTokens > 0 ? seg.tokens / totalTokens : 0;
  }
  const contextWindow =
    typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
      ? raw.contextWindow
      : null;
  const percent = contextWindow !== null ? (totalTokens / contextWindow) * 100 : null;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    totalTokens,
    rawSegmentSum:
      typeof raw.rawSegmentSum === "number" && Number.isFinite(raw.rawSegmentSum)
        ? Math.max(0, Math.round(raw.rawSegmentSum))
        : totalFromSegments,
    contextWindow,
    percent,
    usedProviderUsage: raw.usedProviderUsage === true,
    isEstimatedAfterFold: raw.isEstimatedAfterFold === true,
    calibrationDeltaTokens:
      typeof raw.calibrationDeltaTokens === "number" && Number.isFinite(raw.calibrationDeltaTokens)
        ? Math.max(0, Math.round(raw.calibrationDeltaTokens))
        : 0,
    hasSelection: raw.hasSelection === true,
    protectedFromIndex:
      typeof raw.protectedFromIndex === "number" && Number.isFinite(raw.protectedFromIndex)
        ? raw.protectedFromIndex
        : undefined,
    protectedFromEntryId:
      typeof raw.protectedFromEntryId === "string" ? raw.protectedFromEntryId : null,
    heavyOutputCount:
      typeof raw.heavyOutputCount === "number" && Number.isFinite(raw.heavyOutputCount)
        ? Math.max(0, Math.round(raw.heavyOutputCount))
        : 0,
    heavyOutputTokens:
      typeof raw.heavyOutputTokens === "number" && Number.isFinite(raw.heavyOutputTokens)
        ? Math.max(0, Math.round(raw.heavyOutputTokens))
        : 0,
    selectedTokens:
      typeof raw.selectedTokens === "number" && Number.isFinite(raw.selectedTokens)
        ? Math.max(0, Math.round(raw.selectedTokens))
        : 0,
    segments,
  };
}

/**
 * Weakly probe `globalThis[Symbol.for("pi.selfCompaction.spi.v1")].getContextBreakdownSnapshot?.()`.
 * Returns `undefined` (never throws) when absent, malformed, or returning empty.
 */
export function readSelfCompactionBreakdownSnapshot(
  options?: ContextBreakdownOptions,
): ContextBreakdownSnapshot | undefined {
  const registry = (globalThis as Record<symbol, unknown>)[SELF_COMPACTION_SPI_SYMBOL];
  if (!registry || typeof registry !== "object") return undefined;
  const fn = (registry as SelfCompactionSpiLike).getContextBreakdownSnapshot;
  if (typeof fn !== "function") return undefined;
  try {
    const result = fn.call(registry, options);
    if (!isValidBreakdownSnapshot(result)) return undefined;
    return normalizeSpiSnapshot(result);
  } catch {
    return undefined;
  }
}

function estimateLocalTextTokens(text: string): number {
  if (!text) return 0;
  return estimateTokens({ role: "user", content: text, timestamp: 0 });
}

function extractToolResultTextLocal(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    const rec = asRecord(block);
    if (rec && rec.type === "text" && typeof rec.text === "string") {
      out += rec.text;
    }
  }
  return out;
}

function hasBakedStubMarker(entry: SessionEntry): boolean {
  if (entry.type !== "message") return false;
  const msg = extractMessageRecord(entry.message);
  if (msg.role !== "toolResult") return false;
  const details = asRecord(msg.details);
  return details !== undefined && "piStubbedToolResult" in details && details.piStubbedToolResult !== undefined;
}

function estimateCompactionSystemTokensLocal(entry: SessionEntry): number {
  const raw = extractMessageRecord(entry).systemMessage;
  if (typeof raw === "string") return estimateLocalTextTokens(raw);
  if (raw && typeof raw === "object") {
    return estimateTokens(raw as AgentMessage);
  }
  return 0;
}

interface LocalActiveFoldRange {
  startId: string;
  endId: string;
  summary: string;
}

function resolveLocalActiveFoldRanges(entries: SessionEntry[]): LocalActiveFoldRange[] {
  const batches: Array<{ batchId: string; ranges: LocalActiveFoldRange[] }> = [];
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
      const data = asRecord(entry.data);
      if (!data || typeof data.batchId !== "string" || !Array.isArray(data.ranges)) continue;
      const ranges: LocalActiveFoldRange[] = [];
      for (const r of data.ranges) {
        const rr = asRecord(r);
        if (
          rr &&
          typeof rr.startId === "string" &&
          typeof rr.endId === "string" &&
          typeof rr.summary === "string"
        ) {
          ranges.push({ startId: rr.startId, endId: rr.endId, summary: rr.summary });
        }
      }
      if (ranges.length > 0) {
        batches.push({ batchId: data.batchId, ranges });
      }
    } else if (entry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE) {
      const data = asRecord(entry.data);
      if (!data) continue;
      if (Array.isArray(data.unfoldedBatchIds)) {
        const drop = new Set(data.unfoldedBatchIds.filter((id): id is string => typeof id === "string"));
        for (let i = batches.length - 1; i >= 0; i--) {
          if (drop.has(batches[i]!.batchId)) batches.splice(i, 1);
        }
      } else if (data.target === "all") {
        batches.length = 0;
      } else if (data.target === "last" && batches.length > 0) {
        batches.pop();
      }
    }
  }
  return batches.flatMap((b) => b.ranges);
}

/**
 * Pure local 5-segment fallback using `@earendil-works/pi-coding-agent`'s `estimateTokens`.
 * Guarantees standalone loading and tests remain 100% stable when the self-compaction SPI is absent.
 */
export function estimateContextBreakdownLocal(
  activeBranchEntries: SessionEntry[],
  options: ContextBreakdownOptions = {},
): ContextBreakdownSnapshot {
  const indexById = new Map<string, number>();
  for (let i = 0; i < activeBranchEntries.length; i++) {
    indexById.set(activeBranchEntries[i]!.id, i);
  }

  // Locate latest compaction boundary to exclude compacted-out entries from the active request body.
  let latestCompactionIdx = -1;
  let startIdx = 0;
  let latestCompactionSystemTokens = 0;
  for (let i = activeBranchEntries.length - 1; i >= 0; i--) {
    const entry = activeBranchEntries[i]!;
    if (entry.type === "compaction") {
      latestCompactionIdx = i;
      const firstKeptIdx =
        entry.firstKeptEntryId === entry.id
          ? i
          : (indexById.get(entry.firstKeptEntryId ?? "") ?? i);
      startIdx = Math.max(0, Math.min(i, firstKeptIdx));
      latestCompactionSystemTokens = estimateCompactionSystemTokensLocal(entry);
      break;
    }
  }

  const activeSlice = activeBranchEntries.slice(startIdx);
  const editsByTarget = new Map<string, ContextEditEntry>();
  for (const entry of activeSlice) {
    if (entry.type === "context_edit") {
      editsByTarget.set(entry.targetId, entry);
    }
  }

  interface LocalSlot {
    entry: SessionEntry;
    messages: AgentMessage[];
    isSystem: boolean;
    tokens: number;
    isBakedStub: boolean;
  }

  const slots: LocalSlot[] = [];
  const slotIndexById = new Map<string, number>();
  for (const entry of activeSlice) {
    if (entry.type === "custom" || entry.type === "context_edit" || entry.type === "label") continue;
    const projected = applyContextEdit(entry, editsByTarget.get(entry.id));
    if (projected.length === 0) continue;
    const isSystem = entry.type === "message" && entry.message.role === "system";
    const msgs = isSystem ? projected : projected.filter((m) => m.role !== "system");
    if (msgs.length === 0) continue;
    const tokens = msgs.reduce((sum, msg) => sum + estimateTokens(msg), 0);
    slotIndexById.set(entry.id, slots.length);
    slots.push({
      entry,
      messages: msgs,
      isSystem,
      tokens,
      isBakedStub: hasBakedStubMarker(entry),
    });
  }

  // Resolve selection set (explicit IDs and/or [startId..endId] range).
  const selectedIds = new Set<string>();
  if (Array.isArray(options.selectedEntryIds)) {
    for (const id of options.selectedEntryIds) {
      if (typeof id === "string" && id.length > 0) selectedIds.add(id);
    }
  }
  if (options.selectedRange) {
    const a = indexById.get(options.selectedRange.startId);
    const b = indexById.get(options.selectedRange.endId);
    if (a !== undefined && b !== undefined) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) {
        selectedIds.add(activeBranchEntries[i]!.id);
      }
    }
  }
  const hasSelection = selectedIds.size > 0;

  // Compute protected tail boundary (K=4 turn/tool units + unclosed toolCall spans).
  const tailSteps =
    typeof options.protectedTailSteps === "number" &&
    Number.isFinite(options.protectedTailSteps) &&
    options.protectedTailSteps > 0
      ? Math.floor(options.protectedTailSteps)
      : LOCAL_PROTECTED_TAIL_STEPS;
  let protectedFromIndex = slots.length;
  let stepsSeen = 0;
  const openToolCallIds = new Set<string>();
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i]!;
    if (slot.isSystem) continue;
    let isStepBoundary = false;
    for (const msg of slot.messages) {
      const rec = extractMessageRecord(msg);
      if (msg.role === "toolResult" && typeof rec.toolCallId === "string") {
        openToolCallIds.add(rec.toolCallId);
      } else if (msg.role === "assistant") {
        if (Array.isArray(rec.content)) {
          for (const block of rec.content) {
            const b = asRecord(block);
            if (b && b.type === "toolCall" && typeof b.id === "string") {
              openToolCallIds.delete(b.id);
            }
          }
        }
        isStepBoundary = true;
      } else if (msg.role === "user" || msg.role === "custom") {
        isStepBoundary = true;
      }
    }
    protectedFromIndex = i;
    if (isStepBoundary && openToolCallIds.size === 0) {
      stepsSeen++;
      if (stepsSeen >= tailSteps) break;
    }
  }

  // Resolve active self-context-fold ranges overlapping the active slice.
  const localFolds = resolveLocalActiveFoldRanges(activeBranchEntries);
  const foldByStart = new Map<number, { endIndex: number; summaryTokens: number }>();
  for (const r of localFolds) {
    const si = slotIndexById.get(r.startId);
    const ei = slotIndexById.get(r.endId);
    if (si === undefined || ei === undefined) continue;
    const lo = Math.min(si, ei);
    const hi = Math.max(si, ei);
    foldByStart.set(lo, {
      endIndex: hi,
      summaryTokens: estimateLocalTextTokens(r.summary),
    });
  }

  let systemToolsTokens = latestCompactionSystemTokens;
  let foldedTokens = 0;
  let selectedOrHeavyTokens = 0;
  let normalHistoryTokens = 0;
  let activeTailTokens = 0;
  let heavyOutputCount = 0;
  let heavyOutputTokens = 0;
  let selectedTokens = 0;

  for (let i = 0; i < slots.length; i++) {
    const activeFold = foldByStart.get(i);
    if (activeFold) {
      let foldSelected = false;
      if (hasSelection) {
        for (let k = i; k <= activeFold.endIndex; k++) {
          if (selectedIds.has(slots[k]!.entry.id)) {
            foldSelected = true;
            break;
          }
        }
      }
      if (foldSelected) {
        selectedOrHeavyTokens += activeFold.summaryTokens;
        selectedTokens += activeFold.summaryTokens;
      } else {
        foldedTokens += activeFold.summaryTokens;
      }
      i = activeFold.endIndex;
      continue;
    }

    const slot = slots[i]!;
    if (slot.isSystem) {
      const entryIdx = indexById.get(slot.entry.id) ?? -1;
      if (latestCompactionIdx >= 0 && latestCompactionSystemTokens > 0 && entryIdx < latestCompactionIdx) {
        continue;
      }
      systemToolsTokens += slot.tokens;
      continue;
    }

    if (hasSelection && selectedIds.has(slot.entry.id)) {
      selectedOrHeavyTokens += slot.tokens;
      selectedTokens += slot.tokens;
      continue;
    }

    if (i >= protectedFromIndex) {
      activeTailTokens += slot.tokens;
      continue;
    }

    if (
      slot.entry.type === "branch_summary" ||
      slot.entry.type === "compaction" ||
      slot.isBakedStub
    ) {
      foldedTokens += slot.tokens;
      continue;
    }

    if (!hasSelection && !slot.isBakedStub) {
      let slotHeavyUsed = 0;
      for (const msg of slot.messages) {
        if (msg.role !== "toolResult") continue;
        const payloadText = extractToolResultTextLocal(extractMessageRecord(msg).content);
        if (payloadText.length > LOCAL_HEAVY_OUTPUT_MIN_CHARS) {
          heavyOutputCount++;
          const hTok = estimateLocalTextTokens(payloadText);
          const bounded = Math.min(hTok, Math.max(0, slot.tokens - slotHeavyUsed));
          slotHeavyUsed += bounded;
          heavyOutputTokens += hTok;
        }
      }
      if (slotHeavyUsed > 0) {
        selectedOrHeavyTokens += slotHeavyUsed;
        normalHistoryTokens += Math.max(0, slot.tokens - slotHeavyUsed);
        continue;
      }
    }

    normalHistoryTokens += slot.tokens;
  }

  const totalTokens =
    systemToolsTokens +
    foldedTokens +
    selectedOrHeavyTokens +
    normalHistoryTokens +
    activeTailTokens;

  const buckets: Record<ContextBreakdownSegmentKey, number> = {
    system_tools: systemToolsTokens,
    folded: foldedTokens,
    selected_or_heavy: selectedOrHeavyTokens,
    normal_history: normalHistoryTokens,
    active_tail: activeTailTokens,
  };

  const segments: ContextBreakdownSegment[] = CONTEXT_BREAKDOWN_SEGMENT_KEYS.map((key) => ({
    key,
    labelKey: key,
    tokens: buckets[key],
    ratio: totalTokens > 0 ? buckets[key] / totalTokens : 0,
  }));

  const validWindow =
    typeof options.contextWindow === "number" &&
    Number.isFinite(options.contextWindow) &&
    options.contextWindow > 0
      ? options.contextWindow
      : null;
  const percent = validWindow !== null ? (totalTokens / validWindow) * 100 : null;

  return {
    version: 1,
    totalTokens,
    rawSegmentSum: totalTokens,
    contextWindow: validWindow,
    percent,
    usedProviderUsage: false,
    isEstimatedAfterFold: false,
    calibrationDeltaTokens: 0,
    hasSelection,
    protectedFromIndex,
    protectedFromEntryId: slots[protectedFromIndex]?.entry.id ?? null,
    heavyOutputCount,
    heavyOutputTokens,
    selectedTokens,
    segments,
  };
}

/**
 * Resolve the 5-segment context breakdown via the `self-compaction` read-only SPI when present,
 * silently degrading to local `estimateTokens` estimation when absent or empty.
 */
export function resolveContextBreakdownSnapshot(
  activeBranchEntries: SessionEntry[],
  options: ContextBreakdownOptions = {},
): ResolvedContextBreakdown {
  const fromSpi = readSelfCompactionBreakdownSnapshot(options);
  if (fromSpi) {
    return { ...fromSpi, source: "spi" };
  }
  return { ...estimateContextBreakdownLocal(activeBranchEntries, options), source: "local" };
}

/**
 * Project estimated summary tokens for a selected range using:
 * `E_summary = Math.min(R, Math.min(4000, Math.max(800, Math.round(R * 0.08))))`.
 */
export function estimateSummaryTokensForRange(rangeTokens: number): {
  rangeTokens: number;
  estimatedSummaryTokens: number;
  savedTokens: number;
  savedPctOfRange: number;
  limitedBenefit: boolean;
} {
  const R = Math.max(0, Math.round(Number.isFinite(rangeTokens) ? rangeTokens : 0));
  const estimatedSummaryTokens = Math.min(R, Math.min(4000, Math.max(800, Math.round(R * 0.08))));
  const savedTokens = Math.max(0, R - estimatedSummaryTokens);
  const savedPctOfRange = R > 0 ? (savedTokens / R) * 100 : 0;
  const limitedBenefit = R <= 4000;
  return {
    rangeTokens: R,
    estimatedSummaryTokens,
    savedTokens,
    savedPctOfRange,
    limitedBenefit,
  };
}

function rebuildResolvedSnapshot(
  base: ResolvedContextBreakdown,
  buckets: Record<ContextBreakdownSegmentKey, number>,
  hasSelection: boolean,
  selectedTokens: number,
): ResolvedContextBreakdown {
  const totalTokens = CONTEXT_BREAKDOWN_SEGMENT_KEYS.reduce(
    (sum, key) => sum + Math.max(0, Math.round(buckets[key])),
    0,
  );
  const segments: ContextBreakdownSegment[] = CONTEXT_BREAKDOWN_SEGMENT_KEYS.map((key) => {
    const tokens = Math.max(0, Math.round(buckets[key]));
    return {
      key,
      labelKey: key,
      tokens,
      ratio: totalTokens > 0 ? tokens / totalTokens : 0,
    };
  });
  const percent = base.contextWindow !== null ? (totalTokens / base.contextWindow) * 100 : null;
  return {
    ...base,
    totalTokens,
    rawSegmentSum: Math.max(0, totalTokens - (base.calibrationDeltaTokens ?? 0)),
    percent,
    hasSelection,
    selectedTokens,
    segments,
  };
}

function extractBucketMap(snapshot: ContextBreakdownSnapshot): Record<ContextBreakdownSegmentKey, number> {
  const out: Record<ContextBreakdownSegmentKey, number> = {
    system_tools: 0,
    folded: 0,
    selected_or_heavy: 0,
    normal_history: 0,
    active_tail: 0,
  };
  for (const seg of snapshot.segments) {
    out[seg.key] = Math.max(0, Math.round(seg.tokens));
  }
  return out;
}

/**
 * Build the Before -> After (`est.`) dual-bar projection for a valid snapped range.
 * Uses `resolveSnappedRange()`'s `range.estimatedTokens` as `R`.
 */
export function buildRangeCompressionProjection(
  activeBranchEntries: SessionEntry[],
  range: SnappedRangeSuccess,
  options: { contextWindow?: number; locale?: "en" | "zh" } = {},
): RangeCompressionProjection {
  const est = estimateSummaryTokensForRange(range.estimatedTokens);
  let before = resolveContextBreakdownSnapshot(activeBranchEntries, {
    contextWindow: options.contextWindow,
    selectedEntryIds: Array.from(range.rangeEntryIds),
    selectedRange: { startId: range.startEntryId, endId: range.endEntryId },
    locale: options.locale,
  });

  // If a minimal SPI implementation ignored `selectedEntryIds`, isolate `R` into `selected_or_heavy`
  // while preserving total watermark, usage flag, and system_tools calibration.
  if (!before.hasSelection && est.rangeTokens > 0) {
    const b = extractBucketMap(before);
    let remaining = est.rangeTokens;
    const pullFrom = (key: ContextBreakdownSegmentKey): void => {
      const take = Math.min(b[key], remaining);
      b[key] -= take;
      remaining -= take;
    };
    const alreadySelectedOrHeavy = Math.min(b.selected_or_heavy, remaining);
    b.selected_or_heavy -= alreadySelectedOrHeavy;
    remaining -= alreadySelectedOrHeavy;
    pullFrom("normal_history");
    pullFrom("folded");
    pullFrom("active_tail");
    const isolated = alreadySelectedOrHeavy + (est.rangeTokens - remaining);
    b.selected_or_heavy = isolated;
    before = rebuildResolvedSnapshot(before, b, true, isolated);
  }

  const afterBuckets = extractBucketMap(before);
  const beforeSelected = afterBuckets.selected_or_heavy;
  const effectiveSummary = Math.min(beforeSelected, est.estimatedSummaryTokens);
  afterBuckets.selected_or_heavy = 0;
  afterBuckets.folded += effectiveSummary;
  const after = rebuildResolvedSnapshot(before, afterBuckets, false, 0);

  const deltaPct = before.totalTokens > 0 ? (est.savedTokens / before.totalTokens) * 100 : 0;

  return {
    source: before.source,
    rangeTokens: est.rangeTokens,
    estimatedSummaryTokens: est.estimatedSummaryTokens,
    savedTokens: est.savedTokens,
    deltaPct,
    savedPctOfRange: est.savedPctOfRange,
    limitedBenefit: est.limitedBenefit,
    before,
    after,
  };
}

/** Resolve bar cell count (12~20 cells) from terminal width; returns 0 on narrow widths (< 40). */
export function resolveBreakdownBarCells(availableWidth?: number): number {
  if (availableWidth === undefined || !Number.isFinite(availableWidth)) return 20;
  if (availableWidth < 40) return 0;
  if (availableWidth < 56) return 12;
  if (availableWidth < 80) return 16;
  return 20;
}

/** Allocate integer cell widths summing exactly to `barCells` using the largest-remainder method. */
export function allocateBreakdownBarCells(
  segments: readonly ContextBreakdownSegment[],
  barCells: number,
): number[] {
  const width = Math.max(0, Math.floor(barCells));
  if (width === 0 || segments.length === 0) return segments.map(() => 0);

  const total = segments.reduce((sum, seg) => sum + Math.max(0, seg.tokens), 0);
  if (total <= 0) return segments.map(() => 0);

  const exact = segments.map((seg) => (Math.max(0, seg.tokens) / total) * width);
  const floors = exact.map((v) => Math.floor(v));
  const remainders = exact.map((v, idx) => ({
    idx,
    rem: v - floors[idx]!,
    tokens: Math.max(0, segments[idx]!.tokens),
  }));
  let assigned = floors.reduce((sum, v) => sum + v, 0);

  const nonZero = remainders.filter((r) => r.tokens > 0);
  if (width >= nonZero.length) {
    for (const item of nonZero) {
      if (floors[item.idx] === 0) {
        floors[item.idx] = 1;
        assigned++;
      }
    }
    while (assigned > width) {
      let largestIdx = -1;
      let largestVal = 1;
      for (let i = 0; i < floors.length; i++) {
        if (floors[i]! > largestVal) {
          largestVal = floors[i]!;
          largestIdx = i;
        }
      }
      if (largestIdx < 0) break;
      floors[largestIdx] = floors[largestIdx]! - 1;
      assigned--;
    }
  }

  if (assigned < width) {
    const order = remainders
      .slice()
      .sort((a, b) => b.rem - a.rem || b.tokens - a.tokens || a.idx - b.idx);
    let cursor = 0;
    while (assigned < width && order.length > 0) {
      const target = order[cursor % order.length]!;
      floors[target.idx] = floors[target.idx]! + 1;
      assigned++;
      cursor++;
    }
  }

  return floors;
}
