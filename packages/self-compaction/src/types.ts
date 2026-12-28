import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const SELF_CONTEXT_FOLD_CUSTOM_TYPE = "self-context-fold";
export const SELF_CONTEXT_UNFOLD_CUSTOM_TYPE = "self-context-unfold";

/** M10.5b: main-session hold-and-prepend queue persistence custom entries.
 * They are bookkeeping-only and must be ignored by branch analysis and fold alignment.
 */
export const HOLD_PREPEND_QUEUE_CUSTOM_TYPE = "hold-prepend-queue";

/** M10.6: label prefix marking a persisted fold range that carries a structured task archive card. */
export const TASK_ARCHIVE_LABEL_PREFIX = "task-archive:";

/** Idempotency marker key written into a toolResult message's `details` when a stub is physically baked. */
export const STUBBED_TOOL_RESULT_MARKER_KEY = "piStubbedToolResult";

/** A single committed fold range persisted inside a self-context-fold CustomEntry. */
export interface PersistedFoldRange {
  startId: string;
  endId: string;
  summary: string;
  label?: string;
  /** Number of context-contributing entries folded when committed (informational). */
  originalEntryCount: number;
  /** Estimated original token count of the folded slice (informational). */
  originalTokens: number;
  /** Estimated token count of the replacement summary message (informational). */
  summaryTokens: number;
}

/**
 * A tool result that is folded in place: the protocol shell (role, toolCallId, toolName,
 * isError) is preserved while its payload is replaced by a short summary on projection.
 * Contract field names are shared verbatim with the enhanced-tree side.
 */
export interface PersistedStubToolResult {
  entryId: string;
  toolCallId?: string;
  toolName?: string;
  summary: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
}

/** The `details.piStubbedToolResult` idempotency marker written by enhanced-tree on physical bakes. */
export interface StubbedToolResultMarker {
  batchId: string;
  originalEntryId: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
}

/** Build the canonical in-place stub projection text shared with enhanced-tree. */
export function formatStubbedToolResultText(summary: string, label?: string): string {
  return `[Stubbed Tool Result${label ? ` (${label})` : ""}]\n${summary}`;
}

/** Persisted anchor recorded on `compact_commit` to evict early thinking blocks inside a long active task. */
export interface PersistedThinkingEvaporationAnchor {
  /** Number of trailing assistant messages preserved intact at commit time (default: 6). */
  keepRecentAssistantTurns: number;
  /** First assistant entry ID of the preserved trailing window (strictly earlier assistant entries evaporate). */
  keepFromEntryId: string;
  /** Inclusive last assistant entry ID strictly before `keepFromEntryId`. */
  cutoffEntryId: string;
  /** Active task start entry ID when the anchor was recorded, if present. */
  taskStartEntryId?: string;
}

/** Payload persisted via pi.appendEntry("self-context-fold", data). */
export interface SelfContextFoldData {
  /** 1 = range folds only; 2 = carries a non-empty `stubToolResults` list. Readers accept 1, 2 or missing. */
  version: 1 | 2;
  batchId: string;
  createdAt: string;
  induction: string;
  currentGoal?: string;
  ranges: PersistedFoldRange[];
  /** Present (possibly non-empty) only when the batch also stubs tool results in place. */
  stubToolResults?: PersistedStubToolResult[];
  /** True when emitted by the unarmed tail stub fast path (no ranges, must not trigger physical prune). */
  stubOnly?: boolean;
  /** Optional commit-time thinking evaporation anchor (replayed on reload/recovery). */
  thinkingEvaporation?: PersistedThinkingEvaporationAnchor;
}

/** Payload persisted via pi.appendEntry("self-context-unfold", data). */
export interface SelfContextUnfoldData {
  version: 1;
  createdAt: string;
  /** "last", "all", or a specific batchId. */
  target: string;
  /** Resolved batchIds removed by this unfold action (for auditability). */
  unfoldedBatchIds: string[];
}

/** In-memory Stage 1 -> Stage 2 armed state (never persisted to disk). */
export interface ArmedState {
  armed: true;
  induction: string;
  currentGoal?: string;
  protectedFromEntryId: string;
  remainingAttempts: number;
  armedAt: string;
  /** Set when the one-shot full-fold soft rejection has fired in this armed cycle (never consumes the arm). */
  softRejectedOnce?: boolean;
}

/** An atomic [assistant(toolCall) .. matching toolResult] span in the context entry list. */
export interface AtomicToolSpan {
  /** Index of the assistant entry in the active context entry list. */
  startIndex: number;
  /** Index of the last toolResult entry belonging to this assistant message (startIndex if unclosed). */
  endIndex: number;
  assistantEntryId: string;
  lastEntryId: string;
  toolNames: string[];
  toolCallIds: string[];
  /** True when every emitted toolCall has a matching toolResult inside the span. */
  closed: boolean;
}

/** One entry in the active compaction-aware branch projection. */
export interface ContextSlot {
  /** Index within the filtered context-contributing entry list. */
  index: number;
  entry: SessionEntry;
  /** Non-system messages produced by this entry (what pi.on("context") sees). */
  visibleMessages: AgentMessage[];
  /** Whether this entry carries a system message (leading/root system init). */
  isSystemEntry: boolean;
  /** Human-readable role / tool tag for outline display. */
  roleLabel: string;
  /** Estimated tokens of this entry's visible content. */
  estimatedTokens: number;
  /** Concise single-line snippet of the entry's content. */
  snippet: string;
  /** Atomic span that this entry belongs to, if any. */
  atomicSpan?: AtomicToolSpan;
  /** Anchor classification: only the latest active [TASK-PROMPT] and explicit [ANCHOR] entries. */
  anchorKind?: "task-prompt" | "task-instruction";
  /** True when the message already carries a physical `details.piStubbedToolResult` bake. */
  isBakedStub?: boolean;
  /** Entry id of a later slot that superseded this read/edit probe of the same path. */
  supersededBy?: string;
}

/** A fold range resolved against the current active context slots. */
export interface ResolvedFoldRange {
  batchId: string;
  createdAt: string;
  createdAtMs: number;
  startId: string;
  endId: string;
  startIndex: number;
  endIndex: number;
  summary: string;
  label?: string;
  originalEntryCount: number;
  originalTokens: number;
  summaryTokens: number;
}

/** Active fold batch after replaying self-context-fold and self-context-unfold entries on the branch. */
export interface ActiveFoldBatch {
  batchId: string;
  createdAt: string;
  induction: string;
  currentGoal?: string;
  ranges: PersistedFoldRange[];
  stubToolResults: PersistedStubToolResult[];
  thinkingEvaporation?: PersistedThinkingEvaporationAnchor;
}

/** Full branch analysis used by prepare, context projection, outline, commit, and /self-compact. */
export interface BranchAnalysis {
  /** All context-contributing entries in order (including system entries for explicit protection display). */
  slots: ContextSlot[];
  /** Quick lookup from entry.id -> slot index. */
  indexById: Map<string, number>;
  /** All detected atomic tool call spans. */
  atomicSpans: AtomicToolSpan[];
  /** Active (non-unfolded) fold batches in chronological order. */
  activeBatches: ActiveFoldBatch[];
  /** Effective disjoint fold ranges currently active on this branch (sorted by startIndex). */
  effectiveRanges: ResolvedFoldRange[];
  /** Stub tool results currently active (logical folds; unfolding the batch restores them). */
  activeStubToolResults: PersistedStubToolResult[];
  /** Entry IDs of protected anchor entries on this branch (latest [TASK-PROMPT] + explicit [ANCHOR]). */
  anchorEntryIds: string[];
  /** Index of the start of the current protected tail (entries >= this index are protected). */
  protectedFromIndex: number;
  /** Entry ID corresponding to protectedFromIndex, or undefined if the branch has no context slots. */
  protectedFromEntryId: string | undefined;
}

/** Input range passed by LLM to compact_commit. */
export interface CommitRangeInput {
  startId: string;
  endId: string;
  summary: string;
  label?: string;
}

/** Input stub tool result passed by LLM to compact_commit. */
export interface CommitStubInput {
  /** Entry ID of a toolResult (optional when `tail` or `toolCallId` is provided). */
  entryId?: string;
  /** 1-based index counting backward among eligible closed non-control toolResults (1 = newest). */
  tail?: number;
  /** Exact toolCallId of an eligible closed non-control toolResult to locate. */
  toolCallId?: string;
  /** Optional guard: when provided, must exactly match the target toolResult's toolName. */
  toolName?: string;
  summary: string;
  label?: string;
}

/** Options for validateAndNormalizeCommitRanges. */
export interface CommitValidationOptions {
  /**
   * Enable B1 unarmed tail-stub semantics: resolve tail/toolCallId locators and waive
   * active-tail `isSlotProtected` for eligible closed non-control toolResults.
   * System entries, unclosed tool spans, and `compact_*` control outputs remain excluded.
   */
  allowTailStubs?: boolean;
}

/** Validation outcome for compact_commit. */
export interface CommitValidationSuccess {
  ok: true;
  normalizedRanges: PersistedFoldRange[];
  snappedNotes: string[];
  totalOriginalEntries: number;
  totalOriginalTokens: number;
  totalSummaryTokens: number;
  estimatedSavedTokens: number;
  /** Stub tool results validated for this batch (empty when none requested). */
  normalizedStubs: PersistedStubToolResult[];
  /** Saved tokens from stubbing (originalTokens - summaryTokens). */
  stubSavedTokens: number;
}

export interface CommitValidationError {
  ok: false;
  errors: string[];
}

export type CommitValidationResult = CommitValidationSuccess | CommitValidationError;

/** Configuration for the objective single-line [Working Memory] situational HUD. */
export interface WorkingMemoryOptions {
  /** Enable/disable the temporary [Working Memory] tail note (default: true). */
  enabled?: boolean;
  /** Utilization percentage at or above which the neutral overflow headroom note is shown (default: 65). */
  overflowWarningPercent?: number;
  /** Estimated token threshold for the neutral note when no context window is known (default: 500_000). */
  overflowWarningTokens?: number;
  /** Unfolded closed-task count at or above which the HUD lists archivable tasks (default: 3). */
  archivableTaskCountThreshold?: number;
  /** Unfolded terminal subwave count at or above which the HUD names archivable subwave taskIds (default: 2). */
  archivableSubwaveCountThreshold?: number;
  /** Estimated context token threshold at or above which the HUD lists archivable tasks (default: 180_000). */
  archivableContextTokensThreshold?: number;
}

/** M10.6 / M10.8: a terminal historical task or in-flight macro-task subwave eligible for fast-path archiving. */
export interface ArchivableTaskInfo {
  taskId: string;
  estimatedTokens: number;
  startEntryId: string;
  endEntryId: string;
  /** M10.8: historical macro task vs. terminal subwave inside an in-flight macro task. */
  kind?: "historical" | "subwave";
  /** M10.8: all member taskIds when multiple interleaved parallel subwaves were packed into one range. */
  memberTaskIds?: string[];
}

/** M10.6: model-authored semantic fields for one structured task archive card. */
export interface ArchiveTaskInput {
  taskId: string;
  status?: string;
  artifacts: string[];
  keyDecisions?: string[];
  residualRisks?: string[];
}

/** Configuration for cache-preserving two-layer CoT/thinking evaporation. */
export interface ThinkingEvaporationOptions {
  /** Enable/disable cross-task and commit-anchored thinking evaporation (default: true). */
  enabled?: boolean;
  /** Number of trailing assistant messages inside the active task kept intact on compact_commit (default: 6). */
  keepRecentAssistantTurns?: number;
}

/** Top-level options for createSelfCompactionExtension. */
export interface SelfCompactionOptions {
  workingMemory?: WorkingMemoryOptions;
  toolRetention?: ToolRetentionOptions;
  thinkingEvaporation?: ThinkingEvaporationOptions;
  /** Number of complete tool steps (or turn units) protected at the active tail (default: 4). */
  protectedTailSteps?: number;
  /**
   * M10.7: explicit three-phase state machine, tail phase HUD, #1..#N view node numbering,
   * and `phase_transition` node replacement (capability switch PI_CONTEXT_PHASE_CONTROL).
   * Defaults to false; env PI_CONTEXT_PHASE_CONTROL takes precedence when set.
   */
  contextPhaseControl?: boolean;
}

/** M10.7: the only three allowed work phases. */
export type WorkPhase = "reflect_plan" | "execute" | "verify";

/** Payload persisted via pi.appendEntry("self-phase-state", data). Never enters LLM context directly. */
export interface PersistedPhaseState {
  version: 1;
  phase: WorkPhase;
  updatedAt: string;
  reason?: string;
  turnCountAtUpdate: number;
}

/** Deterministic phase state reconstructed from the active branch. */
export interface PhaseStateSnapshot {
  phase: WorkPhase;
  updatedAt: string;
  updatedAtMs: number;
  turnsSinceUpdate: number;
  turnCountAtUpdate: number;
  reason?: string;
}

/** Computed working-memory snapshot for the active branch. */
export interface WorkingMemorySnapshot {
  estimatedTokens: number;
  /** Context token count reflecting active folds, stubs, and selective retention (alias of estimatedTokens). */
  contextTokens?: number;
  /** Projected post-retention tokens across all context slots. */
  projectedTokens?: number;
  contextWindow?: number;
  percent?: number;  /** Utilization percentage (0..100+) when contextWindow > 0. */
  usedProviderUsage: boolean;
  /** True when the total was extrapolated from pre-fold usage via the fold projection ratio. */
  isEstimatedAfterFold: boolean;
  unfoldedCount: number;
  /** Real user/task turns spanned by the unfolded range (synthetic user injections excluded). */
  taskTurns: number;
  /** Heavy toolResult payloads (> heavyOutputMinChars characters) in the unfolded range. */
  heavyOutputCount: number;
  /** Estimated tokens of those heavy toolResult payloads. */
  heavyOutputTokens: number;
  activeFoldCount: number;
  /** Compressible (non-protected, unfolded) entry count. */
  compressibleEntries: number;
  /** Estimated tokens of the compressible slice. */
  compressibleEstimatedTokens: number;
  /** New non-fold entries appended since the last effective fold/stub on this branch. */
  entriesSinceLastFold: number;
  /** M10.6: unfolded terminal historical tasks available for structured archiving. */
  unfoldedClosedTasks: number;
  /** M10.6: terminal historical tasks (oldest first) that compact_commit({ archiveTasks }) can archive. */
  archivableTasks: ArchivableTaskInfo[];
  /** M10.8: terminal subwaves inside the in-flight macro task, named in the HUD. */
  archivableSubwaves?: ArchivableTaskInfo[];
  /** M10.8: count of unarchived terminal subwaves (alias of archivableSubwaves.length). */
  archivableSubwaveCount?: number;
}

/** 2-tier classification for tool result retention (Tier A inspect tools vs default fidelity). */
export type ToolRetentionTier = "tier_a" | "tier_c";

/** A single parsed [[retain: ...]] directive from assistant text. */
export interface RetainDirective {
  target: string;
  items?: string;
  lines?: string;
  lineRanges?: Array<{ start: number; end: number }>;
  note?: string;
  raw: string;
}

/** Configuration options for tool retention. */
export interface ToolRetentionOptions {
  ephemeralToolNames?: string[];
  controlToolNames?: string[];
  controlToolPrefixes?: string[];
  sessionKey?: string;
  /** Extra synthetic user message prefixes (merged with built-ins and env override). */
  syntheticUserPrefixes?: string[];
}

/** Return value from applyToolRetention. */
export interface ToolRetentionResult {
  messages: AgentMessage[];
  appliedCount: number;
  savedTokensTotal: number;
  savedTokensByToolCallId: Map<string, number>;
  savedTokensByEntryId?: Map<string, number>;
}
