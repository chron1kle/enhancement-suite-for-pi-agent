import type { ErrorRoutingEscalation } from "./spi.ts";

export type WorkerBackend = string;

export type SwitchModelMode = "hot" | "next_turn" | "unsupported";

export interface SouthboundCliPrimitives {
  execution: {
    persistentProcess: boolean;
    runTurn: boolean;
    resumeTurn: boolean;
    steerActiveTurn: boolean;
    abortTurn: boolean;
  };
  model: {
    listModels: boolean;
    switchModelMode: SwitchModelMode;
  };
  observation: {
    liveOutputDelta: boolean;
    nativeToolTelemetry: boolean;
    readHistory: boolean;
  };
  bridge: {
    interactiveUiSuspend: boolean;
    managedBgLifecycle: boolean;
    mountControlPlaneIpc: boolean;
    selfCompaction: boolean;
  };
}

export type ErrorCategory =
  | "RATE_LIMIT"
  | "MODEL_NOT_FOUND"
  | "AUTH"
  | "TIMEOUT"
  | "CONTEXT_OVERFLOW"
  | "UPSTREAM_5XX"
  | "INVALID_REQUEST"
  | "UNKNOWN";

export interface ClassifiedError {
  category: ErrorCategory;
  retryable: boolean;
  retryAfterMs?: number;
  message: string;
}

export type SteerMode = "live_and_idle" | "idle_only" | "unsupported";
export type NorthboundModelSwitchMode = "hot_in_session" | "next_turn_in_session" | "unsupported";
export type VerificationBasis = "objective_tool_telemetry" | "artifact_and_history";

export interface UnavailableActionReason {
  action: string;
  reason: string;
}

export interface EffectiveCapabilityBook {
  backend: WorkerBackend;
  profile: string;
  availableParentActions: string[];
  unavailableParentActions: UnavailableActionReason[];
  steerMode: SteerMode;
  modelSwitchMode: NorthboundModelSwitchMode;
  verificationBasis: VerificationBasis;
  canSpawnSubworkers: boolean;
  selfCompaction: boolean;
  effectiveWorkerTools: string[];
}

export interface WorkerContextUsage {
  /** Latest authoritative (input+cacheRead+cacheWrite+output) or conservatively estimated token count. */
  usedTokens: number;
  /** Context window of the worker's currently bound model, if known. */
  contextWindow?: number;
  /** Context utilization percentage (0..100+) when contextWindow > 0. */
  percent?: number;
  /** True when usedTokens is character-estimated or adjusted after compaction/fold before next provider usage. */
  estimated?: boolean;
  updatedAt: number;
}

export interface ModelCooldownEntry {
  model: string;
  fallbackModel: string;
  profile?: string;
  reason: string;
  triggeredAt: number;
  cooldownUntil: number;
}

export interface ActiveModelCooldown {
  model: string;
  fallbackModel?: string;
  profile?: string;
  reason: string;
  triggeredAt: number;
  cooldownUntil: number;
  remainingMs: number;
}

export interface ModelCooldownStatus {
  active: boolean;
  model: string;
  fallbackModel: string;
  reason?: string;
  triggeredAt?: number;
  cooldownUntil?: number;
  remainingMs: number;
  /** All currently active per-model cooldowns, sorted oldest-triggered first. */
  activeCooldowns?: ActiveModelCooldown[];
}

export interface TopologyModelPriorityInfo {
  cooldownMs: number;
  profileChains: Record<string, string[]>;
  activeCooldowns: ActiveModelCooldown[];
}

export type WorkerStatus =
  | "offline"
  | "starting"
  | "waiting_llm"
  | "running_tool"
  | "idle"
  | "error"
  | "waiting_ask_tool"
  | "pending_idle";

export type StoppedWaitingMode = "soft" | "force";

/**
 * Independent stop-waiting overlay persisted on `WorkerBinding` without altering
 * `WorkerStatus` or converting active tasks to terminal states.
 */
export interface StoppedWaitingState {
  mode: StoppedWaitingMode;
  requestedAt: number;
  pendingDeliveryAfterUnfreeze?: boolean;
  reason?: string;
}

export type WorkerLifecycle = "active" | "suspended" | "discarded";

/** Distinguishes explicit manual suspension, lifecycle teardown, and pure complete-idle auto-suspend. */
export type WorkerSuspendReason = "manual" | "lifecycle" | "idle_timeout";

export type WorkerOfflineReason =
  | "unbound"
  | "suspended"
  | "discarded"
  | "crashed"
  | "legacy_incompatible"
  | "shutdown";

export type TaskWorkerState = Extract<
  WorkerStatus,
  "waiting_llm" | "running_tool" | "idle" | "error" | "waiting_ask_tool" | "pending_idle" | "offline"
>;

export type WorkerThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface WorkerBinding {
  name: string;
  cwd: string;
  cliPath: string;
  profileDir: string;
  sessionFile?: string;
  /** Rotation archive shard paths currently retained for this worker. */
  archiveSessionFiles?: string[];
  /** Backend-native conversation/session identifier (e.g. agy conversation_id for -r resume). */
  remoteSessionId?: string;
  tools: string[];
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  /** Caller-desired thinking level before runtime model clamping (persisted across suspend/resume). */
  desiredThinkingLevel?: WorkerThinkingLevel;
  /**
   * True when the caller explicitly pinned this worker's thinking level (e.g. worker_bind /
   * worker_model(action:"set") with an explicit thinkingLevel or `model:thinking` suffix).
   * When false or undefined the desired level follows the model/strategy default and is
   * recomputed on model switch, cooldown fallback, cooldown recovery, and resume.
   */
  pinnedThinkingLevel?: boolean;
  /** Optional per-turn timeout override (e.g. '20m' for agy-cli). */
  timeout?: string;
  /** Preferred default model when worker is on a temporary cooldown fallback (e.g. primary -> fallback). */
  preferredModel?: string;
  /** Model from which this worker temporarily fell back during cooldown. */
  fallbackFrom?: string;
  /** True when caller explicitly pinned this worker's model (disables auto-recovery). */
  pinnedModel?: boolean;
  backend: WorkerBackend;
  profile: string;
  /** Northbound effective capability book derived from southbound primitives × profile × tools. */
  capabilityBook?: EffectiveCapabilityBook;
  /** Latest observed or estimated context window usage snapshot. */
  contextUsage?: WorkerContextUsage;
  /** Latest observed message count in the worker session. */
  messageCount?: number;
  lastError?: string;
  status: WorkerStatus;
  lifecycle?: WorkerLifecycle;
  offlineReason?: WorkerOfflineReason;
  /** Distinguishes explicit manual suspension, lifecycle teardown, and pure complete-idle auto-suspend. */
  suspendReason?: WorkerSuspendReason;
  discardedAt?: number;
  /** @deprecated Legacy alias migrated to discardedAt on load. */
  retiredAt?: number;
  parent?: string;
  children: string[];
  depth?: number;
  observeScope?: "subtree" | "all";
  observeTargets?: string[];
  createdBy?: string;
  boundAt: number;
  lastSeen: number;
  stateUpdatedAt: number;
  /**
   * Timestamp (ms) when the current `status` was entered. Updated strictly on
   * real status transitions (`prevStatus !== nextStatus`) and initial bind, never
   * on heartbeat or streaming delta refreshes.
   */
  statusEnteredAt?: number;
  /**
   * Persistent high-water mark for passive turn notifications. It is anchored to the
   * timestamp (and tie-breaker entryId/seq key) of the final assistant message delivered upstream.
   */
  lastProcessedOutputAt?: number;
  lastProcessedOutputKey?: string;
  /**
   * Accumulated active work time in milliseconds (non-negative integer). Only the
   * `starting | waiting_llm | running_tool` states accrue time; settled at persistence
   * boundaries (never on the 250ms UI tick) and preserved across suspend/resume.
   */
  accumulatedWorkMs?: number;
  /**
   * Timestamp (ms) of the last *valid* assistant reply end for this worker. Used to
   * display the live "since last LLM reply" delta; `-` before the first reply.
   */
  lastLlmReplyAt?: number;
  /** Single-line sanitized preview of the latest assistant/live message for folded offline display (<= 120 chars). */
  lastMessagePreview?: string;
  /** Timestamp (ms) when `lastMessagePreview` was last captured. */
  lastMessageAt?: number;
  /** Persistent stop-waiting overlay set by `/stop [force]` and cleared on steer/clear/abort/unbind. */
  stoppedWaiting?: StoppedWaitingState;
}

export type IpcAction =
  | "subtree"
  | "bind"
  | "unbind"
  | "model"
  | "delegate"
  | "status"
  | "steer"
  | "abort"
  | "history"
  | "answer"
  | "advisory_steer"
  | "context_guidance"
  | "ui_notice"
  | "policy_action"
  | "session_report";

export interface TopologyNode {
  name: string;
  parent?: string;
  depth: number;
  status: WorkerStatus;
  lifecycle?: WorkerLifecycle;
  profile: string;
  canSpawnChildren?: boolean;
  backend?: WorkerBackend;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  fallbackFrom?: string;
  capabilitySummary?: string;
  contextUsage?: WorkerContextUsage;
  messageCount?: number;
  children: TopologyNode[];
  activeTasks: Array<{
    taskId: string;
    status: TaskStatus;
    workerState?: TaskWorkerState;
  }>;
  pendingAsk?: { requestId: string; question: string; urgency: "normal" | "high" };
  error?: string;
  /** Passive snapshot of an unsettled Direct-Steer receipt for this node. */
  directSteerPhase?: "queued" | "responding";
}

export interface TopologySnapshot {
  caller: string;
  root: TopologyNode[];
  nodes: TopologyNode[];
  generatedAt: number;
  depthNoticeThreshold?: number;
  /** Memos for this caller that were queued while it could not be safely interrupted. */
  pendingMemos?: string[];
  /** Tiered pi-rpc model policy and currently active per-model cooldowns. */
  modelPriority?: TopologyModelPriorityInfo;
}

export type TaskStatus =
  | "DISPATCHED"
  | "RUNNING"
  | "SETTLED"
  | "BLOCKED"
  | "NEED_DECISION"
  | "FAILED"
  | "ABORTED";

export interface ContextGuidancePayload {
  disposable?: string;
  retain?: string;
  note?: string;
  /** Wake an idle worker for a silent t1 settlement housekeeping turn instead of queueing a memo. */
  wakeIdle?: boolean;
  /** Shadow housekeeping turn that doesn't create a TaskRecord and quietly falls back to pending_idle. */
  shadow?: boolean;
}

export interface TaskSpec {
  taskId: string;
  worker: string;
  goal: string;
  scope?: string;
  constraints?: string[];
  acceptance: string[];
  artifactPath?: string;
  replyTo?: string;
  parentTaskId?: string;
  contextGuidance?: ContextGuidancePayload;
  /** Why this task is an indivisible unit-task (information closure + acceptance closure). */
  unitRationale?: string;
  /** Task boundary kind: macro, unit, or rework. */
  taskKind?: "macro" | "unit" | "rework";
}

export interface PendingJob {
  id: string;
  description: string;
  status?: string;
  jobId?: string;
  label?: string;
  command?: string;
  cwd?: string;
  pid?: number;
  logPath?: string;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  elapsedMs?: number;
  /** True when this is a long-lived background service that does not block task settlement. */
  detach?: boolean;
}

/** A live UI dialog raised by a worker session through Pi's native RPC UI channel. */
export interface PendingWorkerAsk {
  requestId: string;
  worker: string;
  taskId?: string;
  toolCallId?: string;
  question: string;
  options?: string[];
  urgency: "normal" | "high";
  method: string;
  requestedAt: number;
  source: "ask_user" | "ui-fallback";
}

export interface WorkerAskNotice extends PendingWorkerAsk {}

export interface TaskRecord {
  taskId: string;
  worker: string;
  parentTaskId?: string;
  spec: TaskSpec;
  status: TaskStatus;
  workerState?: TaskWorkerState;
  pendingJobs?: PendingJob[];
  stateUpdatedAt?: number;
  dispatchedAt: number;
  settledAt?: number;
  lastError?: string;
  lastAssistantText?: string;
}

export interface WorkerToolPolicy {
  version: number;
  backend?: WorkerBackend;
  profile?: string;
  tools: string[];
  profiles?: Record<string, string[]>;
}

export interface DelegationModeState {
  enabled: boolean;
  epoch: number;
  toolsBeforeDelegation?: string[];
  updatedAt: number;
  deleted?: boolean;
  /** Host process pid that last persisted delegation state (for /reload vs cold reentry). */
  lastHostPid?: number;
  /** True when the last host process exited cleanly. */
  cleanShutdown?: boolean;
  /** Names of online workers immediately before a same-PID /reload. */
  onlineBeforeReload?: string[];
  /** M10.15: persistent default Scheduling Policy template (Slot 0). */
  defaultSchedulingPolicyTemplate?: string;
  /** M10.15: per-worker fallback order overrides (single-instance). */
  workerFallbackOverrides?: Record<string, string[]>;
  /** M10.15: per-profile fallback chain overrides. */
  profileFallbackOverrides?: Record<string, string[]>;
}

export interface DelegationLiveWorkerTelemetry {
  status?: WorkerStatus;
  stateUpdatedAt?: number;
  lastSeen?: number;
  messageCount?: number;
  contextUsage?: WorkerContextUsage;
  accumulatedWorkMs?: number;
  lastLlmReplyAt?: number;
}

export interface DelegationLiveState {
  version: 1;
  sessionId?: string;
  updatedAt: number;
  workers: Record<string, DelegationLiveWorkerTelemetry>;
}

export interface PersistedDelegationState {
  mode: DelegationModeState;
  workers: Record<string, WorkerBinding>;
  tasks: Record<string, TaskRecord>;
}

export interface Change {
  path: string;
  action: "created" | "modified" | "deleted" | "read-only";
}

export interface Evidence {
  command: string;
  exitCode: number;
  keyOutput: string;
  artifact?: string;
}

/**
 * The final structured report shape used by the frontstage role profile. Workers do not
 * emit this protocol; Proxy writes it after reviewing natural output plus tool telemetry.
 */
export interface WorkerReport {
  taskId: string;
  status: "DONE" | "BLOCKED" | "NEED_DECISION";
  conclusion: string;
  changes: Change[];
  evidence: Evidence[];
  risks: string[];
  nextSteps: string[];
}

export interface WorkerLiveSnapshot {
  worker: string;
  taskId?: string;
  activity: string;
  runStartedAt?: number;
  /** Timestamp of the most recent streaming delta or tool execution event (not notice/status updates). */
  lastDeltaAt?: number;
  /** Pure-memory Δ anchor (status transition, tool step, or streaming delta). Never written to JSONL. */
  lastActivityAt?: number;
  /** Ongoing pause-segment duration (historical pauses already shifted out of anchors). */
  ongoingPausedMs?: number;
  /** Elapsed milliseconds since last stream delta while waiting on LLM with no active tool. */
  silenceMs?: number;
  /** Non-destructive advisory hint when waiting_llm exceeds the silence threshold. */
  silenceWarning?: string;
  /**
   * In-memory start timestamp of the current active work segment (only present while the
   * worker is in `starting | waiting_llm | running_tool`). The UI computes the live work
   * timer as `accumulatedWorkMs + (workSegmentStartedAt ? now - workSegmentStartedAt : 0)`.
   */
  workSegmentStartedAt?: number;
  /** Timestamp of the last valid assistant reply end (mirrors WorkerBinding for the UI). */
  lastLlmReplyAt?: number;
  updatedAt: number;
  lines: string[];
}

export interface DirectSteerRecord {
  id: string;
  worker: string;
  instruction: string;
  at: number;
  recentLines: string[];
  memoTargets: string[];
}

export interface PendingDirectSteerTool {
  toolCallId?: string;
  toolName: string;
  isError: boolean;
  summary?: string;
}

/**
 * Per-worker FIFO receipt for a human Direct-Steer dispatch. Ancestors receive a
 * single first-turn completion report anchored on the next `turn_start` (or a
 * merged boundary notice), never a duplicate synchronous memo at dispatch time.
 */
export interface PendingDirectSteerReceipt {
  id: string;
  worker: string;
  instruction: string;
  at: number;
  recentLines: string[];
  memoTargets: string[];
  phase: "queued" | "consuming_turn" | "awaiting_next_turn";
  assistantReplyText?: string;
  stopReason?: string;
  tools: PendingDirectSteerTool[];
}

export interface DirectSteerResult {
  worker: string;
  instruction: string;
  at: number;
  recentLines: string[];
  memoTargets: string[];
  delivered: boolean;
}

export interface AdvisorySteerResult {
  worker: string;
  caller: string;
  delivered: boolean;
  mode: "steer" | "memo" | "wake" | "root" | "rejected";
  reason?: string;
  urgent?: boolean;
  at: number;
}

export type SessionReportMode = "memo" | "alert";

export type SessionReportCategory =
  | "progress_milestone"
  | "contract_drift"
  | "risk_warning"
  | "monitor_ack"
  | "monitor_request";

/**
 * Controlled, non-blocking mid-flight report record. A leaf worker may report to its
 * direct parent (zero-wakeup memo by default) or to an online resident monitor node.
 * `effectiveMode="throttled"` means the report was soft-throttled (no delivery).
 */
export interface SessionReportRecord {
  id: string;
  from: string;
  profile?: string;
  target: string;
  targetKind: "parent" | "resident";
  requestedMode: SessionReportMode;
  effectiveMode: SessionReportMode | "throttled";
  category?: SessionReportCategory;
  message: string;
  status?: string;
  contextTokens?: number;
  taskId?: string;
  rateLimited?: boolean;
  rateLimitReason?: string;
  delivered: boolean;
  deliveryChannel:
    | "pending_memo"
    | "wake"
    | "steer"
    | "root_memo"
    | "root_alert"
    | "resident_event"
    | "throttled";
  at: number;
}

export interface RootSessionReportNotice {
  record: SessionReportRecord;
  text: string;
  alert: boolean;
  at: number;
}

export interface DelegationStatusSummary {
  enabled: boolean;
  epoch: number;
  deleted: boolean;
  active: number;
  pendingIdle: number;
  completeIdle: number;
  ready: number;
  offline: number;
  /** Offline workers with lifecycle !== "discarded" (e.g. suspended / idle_timeout), visible as folded rows. */
  suspended?: number;
  error: number;
  totalWorkers: number;
  latestUpdatedAt?: number;
  /** Live soft-pause banner rendered in footer status. */
  pauseBanner?: string;
}

export interface WorkerGcOptions {
  workers?: string[];
  scope?: "discarded" | "all";
  includeSuspended?: boolean;
  discardedOnly?: boolean;
  /** @deprecated Use scope: "discarded" or discardedOnly instead. */
  retiredOnly?: boolean;
  keepFiles?: boolean;
  keepTasks?: boolean;
  ignoreBranches?: boolean;
  dryRun?: boolean;
  /** Bypass the discard grace window and collect freshly discarded workers immediately. */
  force?: boolean;
  /** Override the discard grace window (ms). Defaults to policy.discardGraceMs or 30 minutes. */
  graceMs?: number;
  /** Override `now` for deterministic grace-window evaluation (primarily tests). */
  now?: number;
  /**
   * Suffixes of companion directories that shadow a `<stem>.jsonl` worker session and
   * should be cleaned together with it. Defaults to `[".branch-memory"]`; a policy may
   * override this list. Values are generic suffixes, never concrete extension paths.
   */
  companionDirSuffixes?: readonly string[];
}

export interface DelegationGcResult {
  workers: string[];
  tasks: string[];
  files: string[];
  skipped: string[];
  groups: { removed: string[]; kept: string[] };
  dryRun: boolean;
  /** Freshly discarded workers protected by the grace window (not collected). */
  graceProtected?: Array<{ name: string; remainingMinutes: number }>;
}

export interface WorkerModelOption {
  provider: string;
  id: string;
  fullId: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  thinkingLevels?: readonly string[];
  supportedThinkingLevels?: readonly string[];
}

export interface WorkerModelStatus {
  worker: string;
  online: boolean;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  availableThinkingLevels?: WorkerThinkingLevel[];
  isStreaming?: boolean;
  preferredModel?: string;
  fallbackFrom?: string;
  pinnedModel?: boolean;
  pinnedThinkingLevel?: boolean;
  cooldown?: ModelCooldownStatus;
}

export interface WorkerVerificationResult {
  worker: string;
  previousStatus: WorkerStatus;
  status: WorkerStatus;
  lifecycle?: WorkerLifecycle;
  rpcStatus: string;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  messageCount?: number;
  contextUsage?: WorkerContextUsage;
  lastError?: string;
  reconciled: boolean;
  driftReason?: string;
  changedSinceLastCheck: boolean;
  changeSummary: string;
  cwd: string;
  stateUpdatedAt: number;
  activeTasks: Array<{
    taskId: string;
    status: TaskStatus;
    workerState?: TaskWorkerState;
    stateUpdatedAt?: number;
  }>;
  recentLines: string[];
  silenceWarning?: string;
}

export interface ToolTelemetryFile {
  path: string;
  action: "edit" | "write" | "created" | "modified";
  toolCallId?: string;
}

export interface ToolTelemetryBash {
  command: string;
  exitCode?: number;
  keyOutput?: string;
  isError?: boolean;
  toolCallId?: string;
}

export interface ToolTelemetryTool {
  toolCallId: string;
  toolName: string;
  isError?: boolean;
  argSummary?: string;
  resultChars?: number;
}

export interface TurnToolTelemetry {
  files: ToolTelemetryFile[];
  bash: ToolTelemetryBash[];
  tools: ToolTelemetryTool[];
  startedAt?: number;
  finishedAt: number;
}

export interface TurnSettledNotice {
  worker: string;
  taskId?: string;
  replyTo: string;
  text: string;
  sourceTimestamp: number;
  aborted: boolean;
  error?: string;
  telemetry: TurnToolTelemetry;
  model?: string;
  taskStatus: TaskStatus;
  pendingJobs?: PendingJob[];
  turnOutputTokens?: number;
  turnOutputTokensEstimated?: boolean;
}

export interface TaskAbortedNotice {
  taskId: string;
  worker: string;
  reason?: string;
  routedToParent: boolean;
}

/** Escalation payload accepted by the host error-routing outlet. */
export interface WorkerErrorEscalation extends ErrorRoutingEscalation {
  /** Explicit opt-in for structured escalation without a deferred error record. */
  allowNonDeferred?: boolean;
  diagnosticSummary?: string;
  escalationSource?: "resident" | "kernel";
  model?: string;
}

export interface WorkerErrorNotice {
  worker: string;
  task?: TaskRecord;
  model?: string;
  errorMessage: string;
  classifiedError?: ClassifiedError;
  cooldownTriggered?: boolean;
  fallbackModel?: string;
  autoFallbackSuppressed?: boolean;
  suppressionMarker?: string;
  suppressionReason?: string;
  tailLines: string[];
  /** One-shot diagnostic summary attached when a deferred error is escalated to the parent. */
  diagnosticSummary?: string;
  escalated?: boolean;
  /** Origin of the one-shot escalation: policy/resident or kernel deadline fallback. */
  escalationSource?: "resident" | "kernel";
  deferredToResident?: boolean;
}

export type WorkerHistoryRole =
  | "assistant"
  | "user"
  | "tool"
  | "bash"
  | "error"
  | "all";

export interface WorkerHistoryToolCall {
  name: string;
  id?: string;
  argSummary?: string;
  resultChars?: number;
  isError?: boolean;
}

export interface WorkerHistoryEntry {
  index: number;
  id?: string;
  timestamp?: number;
  role: string;
  text: string;
  stopReason?: string;
  isError?: boolean;
  toolName?: string;
  toolCallId?: string;
  toolCalls?: WorkerHistoryToolCall[];
  source: "online" | "file";
}

export interface WorkerHistoryQuery {
  /** Ultra-light structured skeleton (<=1600 chars, zero raw body text). */
  skeleton?: boolean;
  limit?: number;
  offset?: number;
  since?: number | string;
  role?: WorkerHistoryRole;
  onlyErrors?: boolean;
  includeTools?: boolean;
  /** When true (and no offset/since cursor is given), slice the most recent `limit` entries in chronological order. */
  tail?: boolean;
  /** Case-insensitive substring match against text, toolName, role, id, tool arg summary. */
  grep?: string;
  /** Exact entry.id (or [index] ordinal) lookup to inspect single entry full text (bypasses regular truncation up to 60k). */
  entryId?: string;
  /** Exempts 280-char single-line slicing for entryId or raw=true with limit <= 3. */
  raw?: boolean;
}

export interface WorkerHistoryResult {
  entries: WorkerHistoryEntry[];
  totalCount: number;
  matchedCount: number;
  hasMore: boolean;
  truncated?: boolean;
  budgetChars?: number;
  omittedEntryCount?: number;
}

/** Structured view shared by worker-side background tools and the harness. */
export interface ManagedBackgroundJob {
  id: string;
  jobId: string;
  label?: string;
  detach?: boolean;
  command: string;
  cwd: string;
  pid?: number;
  logPath: string;
  status: "running" | "exited" | "failed" | "stopped";
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  elapsedMs: number;
  tail?: string[];
}
