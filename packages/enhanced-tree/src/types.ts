import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";

/** Filter mode for tree display (mirrors Pi v1.9.0 built-in TreeSelectorComponent) */
export type FilterMode = "default" | "no-tools" | "user-only" | "labeled-only" | "all";

export interface SnappedRangeSuccess {
  valid: true;
  anchorId: string;
  cursorId: string;
  /** First entry index on the active branch path included in the range */
  startIndex: number;
  /** Last entry index on the active branch path included in the range (inclusive) */
  endIndex: number;
  startEntryId: string;
  endEntryId: string;
  /** Parent entry ID from which the grafted summary branch will fork (null if grafting at root) */
  branchParentId: string | null;
  /** Whether startIndex or endIndex was expanded to preserve indivisible toolCall/toolResult spans or setup entries */
  snapped: boolean;
  /** IDs of all entries on the active branch inside [startIndex .. endIndex] */
  rangeEntryIds: Set<string>;
  /** Raw entries inside [startIndex .. endIndex] */
  rangeEntries: SessionEntry[];
  /** Raw entries kept before startIndex */
  headEntries: SessionEntry[];
  /** Raw entries kept after endIndex that will be cloned onto the summary node */
  tailEntries: SessionEntry[];
  /** Model-visible messages extracted from [startIndex .. endIndex] for summarization */
  messagesToSummarize: AgentMessage[];
  /** Estimated token count of the selected range */
  estimatedTokens: number;
  /** Cumulative read/modified files extracted from tool calls & nested summaries inside the range */
  readFiles: string[];
  modifiedFiles: string[];
  /** Strategy used to graft: branch_summary (standard middle/tail range) or prefix_compaction (when range absorbs an existing CompactionEntry from firstKeptEntryId) */
  graftKind: "branch_summary" | "prefix_compaction";
  /** True when startIndex was clamped to (or stopped at) the latest compaction boundary (firstKeptEntryId) */
  clampedToCompactionBoundary?: boolean;
  /** Friendly status notice describing automatic boundary alignment */
  notice?: string;
}

export interface SnappedRangeFailure {
  valid: false;
  anchorId: string;
  cursorId: string;
  reason: string;
}

export type SnappedRangeResolution = SnappedRangeSuccess | SnappedRangeFailure;

export interface RangeCompactionSummary {
  summary: string;
  usage?: Usage;
  readFiles: string[];
  modifiedFiles: string[];
}

export interface GraftRangeResult {
  graftKind: "branch_summary" | "prefix_compaction";
  summaryEntryId: string;
  newLeafId: string;
  compactedEntryCount: number;
  clonedTailCount: number;
  estimatedTokensBefore: number;
  idMap: Map<string, string>;
}

export type EnhancedTreeAction =
  | { type: "cancel" }
  | { type: "navigate"; targetEntryId: string }
  | {
      type: "compact-range";
      anchorEntryId: string;
      cursorEntryId: string;
      startEntryId: string;
      endEntryId: string;
    }
  | { type: "prune-session" }
  | { type: "delete-subtree"; targetEntryId: string };

export interface PruneOptions {
  /** If true, keep only the active branch [root .. currentLeaf] and drop labeled side branches too. */
  allBranches?: boolean;
  /** If true, physically bake active self-context-fold ranges into compact summary messages. */
  bakeFolds?: boolean;
  /** Overwrite-style custom entry types to deduplicate along each kept branch path. */
  overwriteCustomTypes?: readonly string[];
  /** Custom entry types to drop entirely from the pruned session (e.g. converged markers). */
  removeCustomTypes?: readonly string[];
  /** Explicit active leaf ID override (defaults to the last entry in the session file). */
  currentLeafId?: string | null;
  /**
   * Optional pre-measured original byte length (e.g. exact raw byte count accumulated while
   * streaming the session JSONL file) to avoid re-serializing unpruned entries just to compute size.
   */
  originalBytes?: number;
}

export interface PruneReport {
  sessionId: string;
  sessionFile?: string;
  dryRun: boolean;
  allBranches: boolean;
  bakeFolds: boolean;
  originalEntryCount: number;
  prunedEntryCount: number;
  originalBytes: number;
  prunedBytes: number;
  removedSideBranchCount: number;
  removedSideBranchEntries: number;
  dedupedSnapshotCount: number;
  removedOrphanLabelCount: number;
  bakedFoldCount: number;
  bakedFoldEntryCount: number;
  reparentedCount: number;
  currentLeafId: string | null;
  /** Lightweight custom anchor ID appended at EOF when currentLeafId still has retained children. */
  leafAnchorId?: string;
  /** Final leaf ID persisted at EOF (equals leafAnchorId when anchored, otherwise currentLeafId). */
  persistedLeafId: string | null;
  backupPath?: string;
}

export interface DeleteSubtreePlan {
  valid: boolean;
  reason?: string;
  requestedEntryId: string;
  /** Effective subtree root after any upward tool-span alignment. */
  effectiveRootId: string;
  snappedToToolCall: boolean;
  targetSummary: string;
  deletedEntryIds: Set<string>;
  deletedSubtreeEntryCount: number;
  removedOrphanLabelCount: number;
  removedOrphanContextEditCount: number;
  totalRemovedEntries: number;
  /** True only when previousLeafId itself lies inside the deleted subtree. */
  includesCurrentLeaf: boolean;
  previousLeafId: string | null;
  nextLeafId: string | null;
  /** Lightweight custom anchor ID appended at EOF when nextLeafId still has retained children. */
  leafAnchorId?: string;
  /** Final leaf ID persisted at EOF (equals leafAnchorId when anchored, otherwise nextLeafId). */
  persistedLeafId: string | null;
  nextLeafSummary: string | null;
  originalEntryCount: number;
  remainingEntryCount: number;
  originalBytes: number;
  remainingBytes: number;
}

export interface PersistedStubToolResult {
  entryId: string;
  toolCallId?: string;
  toolName?: string;
  summary: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
}

export interface StubToolResultPatch {
  batchId: string;
  entryId: string;
  toolCallId?: string;
  summary: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
}

export interface PersistedFoldRangeSkeleton {
  startId: string;
  endId: string;
  summary: string;
  label?: string;
  originalEntryCount?: number;
}

export interface SelfContextFoldSkeletonData {
  version?: 1 | 2;
  batchId: string;
  createdAt: string;
  induction?: string;
  currentGoal?: string;
  ranges: PersistedFoldRangeSkeleton[];
  stubToolResults?: PersistedStubToolResult[];
}

export interface SelfContextUnfoldSkeletonData {
  target?: string;
  unfoldedBatchIds?: string[];
}

export interface EntrySkeleton {
  lineIndex: number;
  /** Byte offset in the original file pointing to the first payload byte (after any BOM on line 0). */
  byteOffset: number;
  /** Total raw byte length on disk for this line (including optional BOM, CR, and LF). */
  rawByteLength: number;
  /** Byte length of the line payload stripped of leading BOM (on line 0) and trailing CR/LF. */
  strippedByteLength: number;
  /** Whether the original JSON object explicitly contained a `parentId` property. */
  hasExplicitParentId: boolean;
  id: string;
  parentId: string | null;
  type: SessionEntry["type"];
  timestamp: string;
  customType?: string;
  targetId?: string;
  label?: string;
  firstKeptEntryId?: string;
  role?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  sessionInfoName?: string;
  toolCallIds?: string[];
  toolCallId?: string;
  isStubbedToolResult?: boolean;
  stubbedByBatchId?: string;
  /** Populated ONLY for `custom` entries with `customType === "self-context-fold"`. */
  foldData?: SelfContextFoldSkeletonData;
  /** Populated ONLY for `custom` entries with `customType === "self-context-unfold"`. */
  unfoldData?: SelfContextUnfoldSkeletonData;
  /** Bounded (<= 100 chars) summary extracted without retaining or concatenating full payload text. */
  briefSummary: string;
}

export interface SessionHeaderSkeleton {
  header: SessionHeader;
  lineIndex: number;
  byteOffset: number;
  rawByteLength: number;
  strippedByteLength: number;
}

export interface SkeletonScanResult {
  header: SessionHeaderSkeleton | null;
  skeletons: EntrySkeleton[];
  /** Exact raw byte size of the file read from disk. */
  rawBytes: number;
  /** Whether the last byte on disk was LF (0x0a). */
  endsWithNewline: boolean;
}

export type WriteOp =
  | {
      kind: "passthrough";
      byteOffset: number;
      strippedByteLength: number;
    }
  | {
      kind: "patch";
      byteOffset: number;
      strippedByteLength: number;
      newParentId: string | null;
      newId?: string;
      newTimestamp?: string;
      zeroUsage?: boolean;
      clearUsage?: boolean;
      newFromId?: string;
      newFirstKeptEntryId?: string;
      newSystemMessage?: SystemMessage | null;
      newTargetId?: string;
      sanitizeSessionInfoName?: boolean;
      foldEndpointRemap?: ReadonlyMap<string, string>;
      dropBakedFoldRanges?: ReadonlySet<string>;
      stubToolResult?: StubToolResultPatch;
    }
  | {
      kind: "synthetic";
      entry: SessionEntry;
    };

export interface CompactRangeOptions {
  anchorEntryId: string;
  cursorEntryId: string;
  summary: RangeCompactionSummary;
  label?: string;
  pruneAfter?: boolean;
  allBranches?: boolean;
  bakeFolds?: boolean;
  dryRun?: boolean;
  currentLeafId?: string | null;
  overwriteCustomTypes?: readonly string[];
}

export interface CompactRangeReport {
  sessionId: string;
  sessionFile?: string;
  dryRun: boolean;
  pruneAfter: boolean;
  allBranches: boolean;
  graftKind: "branch_summary" | "prefix_compaction";
  summaryEntryId: string;
  newLeafId: string;
  persistedLeafId: string | null;
  compactedEntryCount: number;
  clonedTailCount: number;
  estimatedTokensBefore: number;
  originalEntryCount: number;
  finalEntryCount: number;
  originalBytes: number;
  finalBytes: number;
  removedSideBranchCount: number;
  removedSideBranchEntries: number;
  dedupedSnapshotCount: number;
  removedOrphanLabelCount: number;
  reparentedCount: number;
  backupPath?: string;
}

export interface CompactRangeOutcome {
  graftOutcome: GraftRangeResult;
  report: CompactRangeReport;
}

export interface SubprocessMetrics {
  elapsedMs: number;
  heapUsedBytes: number;
  rssBytes: number;
}

export interface DeleteSubtreeReport {
  sessionId: string;
  sessionFile?: string;
  dryRun: boolean;
  requestedEntryId: string;
  effectiveRootId: string;
  snappedToToolCall: boolean;
  targetSummary: string;
  deletedSubtreeEntryCount: number;
  removedOrphanLabelCount: number;
  removedOrphanContextEditCount: number;
  totalRemovedEntries: number;
  includesCurrentLeaf: boolean;
  previousLeafId: string | null;
  nextLeafId: string | null;
  leafAnchorId?: string;
  persistedLeafId: string | null;
  nextLeafSummary: string | null;
  originalEntryCount: number;
  remainingEntryCount: number;
  originalBytes: number;
  remainingBytes: number;
  backupPath?: string;
}
