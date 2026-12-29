import type { RuntimeModelInfo } from "./runtime-adapter.ts";
import type {
  ErrorHandlingConfig,
  ErrorRule,
  ErrorRuleAction,
  ErrorRuleEvalContext,
} from "./error-rules.ts";
import type {
  ActiveModelCooldown,
  ClassifiedError,
  IpcAction,
  ModelCooldownEntry,
  ModelCooldownStatus,
  WorkerBinding,
  WorkerHistoryQuery,
  WorkerHistoryResult,
  WorkerThinkingLevel,
} from "./types.ts";

export type {
  ErrorHandlingConfig,
  ErrorRule,
  ErrorRuleAction,
  ErrorRuleMatch,
  ErrorRuleRetryMode,
  ErrorRuleDegenerationMatch,
  ErrorRuleEvalContext,
  ErrorRuleEvaluation,
} from "./error-rules.ts";

export const BRIDGE_SPI_SYMBOL = Symbol.for("pi.intersession.bridge.v1");

/**
 * M10.3.4: minimal read-only activity snapshot of the online worker tree.
 * `offline` / `suspended` / `discarded` nodes are excluded from the online set.
 * A worker is non-complete-idle when any status, housekeeping, async operation,
 * non-detach background job or non-terminal task indicates live work.
 */
export interface OnlineWorkersActivitySnapshot {
  hasNonIdleOnlineWorkers: boolean;
  onlineWorkerCount: number;
  nonIdleWorkerCount: number;
  nonIdleWorkers: readonly string[];
}

/** M10.3.4: thin state-sync notice published by session compaction consumers. */
export interface PendingPseudoCompactNotice {
  pendingCount: number;
  deferredByDraft?: boolean;
  /** Number of entries currently staged in the main-session hold-prepend queue. */
  heldQueueCount?: number;
}

/** M10.3.4: thin weak-probe SPI consumed across package boundaries. */
export interface BridgeOnlineActivitySpi {
  hasNonIdleOnlineWorkers(): boolean;
  getOnlineWorkersActivity(): OnlineWorkersActivitySnapshot;
  subscribeOnlineActivityChanged(listener: () => void): () => void;
  /** True when the host already renders an aboveEditor status line that can carry the notice. */
  hasAboveEditorStatusWidget?(): boolean;
  dispose?(): void;
}

export const EMPTY_ONLINE_WORKERS_ACTIVITY: OnlineWorkersActivitySnapshot = {
  hasNonIdleOnlineWorkers: false,
  onlineWorkerCount: 0,
  nonIdleWorkerCount: 0,
  nonIdleWorkers: [],
};

export const EMPTY_PENDING_PSEUDO_COMPACT_NOTICE: PendingPseudoCompactNotice = {
  pendingCount: 0,
  deferredByDraft: false,
};


export interface ModelCatalogEntry {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  thinkingLevels?: readonly string[];
  supportedThinkingLevels?: readonly string[];
}

export interface DefaultModelSelection {
  model?: string;
  preferredModel?: string;
  fallbackFrom?: string;
  reason?: string;
}

export interface ModelPriorityContext {
  profile?: string;
  catalog?: readonly ModelCatalogEntry[];
  backend?: string;
  /** Optional worker instance name for per-worker fallback override resolution. */
  workerName?: string;
  /** Live counts of active (non-offline) workers by normalized model id. */
  activeCountsByModel?: Record<string, number>;
  /** Live counts of active (non-offline) workers by profile id. */
  activeTotalByProfile?: Record<string, number>;
}

/**
 * Pure-mechanism context supplied when the host asks whether a concrete model may
 * be selected for a (profile, backend) session. All fields are structural; the
 * kernel performs no business-specific filtering itself.
 */
export interface ModelSelectabilityContext {
  profile: string;
  backend: string;
  modelId: string;
}

/**
 * Pure-mechanism context supplied by the bridge host when a policy resolves the
 * system/first-turn prompt for a child worker. All fields are structural; the
 * kernel produces no role-specific or business-specific literals.
 */
export interface SystemPromptResolveContext {
  profile: string;
  backend: string;
  workerName: string;
  /** Persistent profile directory (source of truth for prompt files). */
  profileDir: string;
  /** Frozen point-in-time snapshot directory when the host has materialized one. */
  snapshotDir?: string;
  readOnly: boolean;
  tools: readonly string[];
}

/**
 * Result of `ModePolicy.resolveSystemPrompt`.
 * - `string` or `{ filePath }`: an existing prompt file path (snapshot mirror preferred).
 * - `{ content }`: in-memory prompt text; the host materializes a deterministic
 *   cache file for backends that require a file path, or passes content inline.
 */
export type ResolvedSystemPrompt = { filePath?: string; content?: string } | string;

export interface InPlaceErrorRetryDecision {
  delayMs: number;
  maxRetries: number;
  reason?: string;
}

/**
 * Settlement hold decision returned by `ModelStrategyProvider.evaluateTurnSettlement`.
 * `hold_and_retry` withholds passive delivery of the current turn (no error notice /
 * settlement notice) and re-prompts the worker, optionally detouring to a temporary
 * model and scheduling a probe-back to the original model.
 */
export interface TurnSettlementHoldDecision {
  action: "hold_and_retry";
  retryMode: "same_model" | "switch_model";
  targetModel?: string;
  delayMs?: number;
  promptOverride?: string;
  reason?: string;
  marker?: string;
  recordCooldown?: boolean;
  probeBackAfterMs?: number;
  maxAttempts?: number;
}

export interface TurnSettlementContext {
  worker: string;
  taskId?: string;
  profile?: string;
  backend?: string;
  model?: string;
  errorMessage?: string;
  classified?: ClassifiedError;
  turnOutputTokens?: number;
  turnOutputTokensEstimated?: boolean;
  /** 1-based hold attempt number about to be made. */
  attempt: number;
  /** Models excluded for detour selection during the post-probe-back observation window. */
  excludedModels?: string[];
  /** True while the worker is inside the 5m observation window after a probe-back. */
  observationActive?: boolean;
  /** Tool calls observed in the current turn (0 when none). */
  toolCallCount?: number;
  pendingAsk?: boolean;
  pendingBackground?: boolean;
  pendingSubtree?: boolean;
  /** True only when in-place error retry or thinking-level downgrade was attempted and exhausted. */
  retriesExhausted?: boolean;
  thinkingDowngradeExhausted?: boolean;
  /** True when auto-fallback is halted (e.g. quota exhausted) for this turn. */
  quotaHalted?: boolean;
  /** Clean HTTP status when available; 200 for a clean turn, parsed from errors otherwise. */
  httpStatus?: number;
  /** M10.3.1: true when Stage-2 degeneration judge (or static fallback) flagged this turn. */
  degenerationDetected?: boolean;
  /** M10.3.1: concise reason emitted by the degeneration judge or static fallback. */
  degenerationReason?: string;
  /** M10.3.1: policy max consecutive implicit-degeneration replays per task (default 2). */
  degenerationMaxReplays?: number;
  /** M10.4b: true when the worker carries an active `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean;
}

export type TurnSettlementDecision =
  | "deliver"
  | TurnSettlementHoldDecision
  | undefined;

export type BridgeEventType =
  | "settlement_held"
  | "model_detoured"
  | "probe_back_succeeded"
  | "probe_back_failed"
  | "turn_settled"
  | "worker_error"
  | "worker_unbound"
  | "session_report"
  /** Generic event channel carrying an error-routing context or escalation snapshot. */
  | "bridge_event"
  | "auto_retry_start"
  | "auto_retry_end"
  | "error_rule_matched"
  | "error_rule_exhausted"
  | "degeneration_detected"
  | "web_studio_switched"
  | "web_studio_restored";

export type WorkerOutputFrameSource =
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "stderr";

/** Generic, policy-agnostic observation frame surfaced by the kernel's output hooks. */
export interface WorkerOutputFrame {
  worker: string;
  profile?: string;
  backend?: string;
  parent?: string;
  taskId?: string;
  source: WorkerOutputFrameSource;
  text: string;
  toolName?: string;
  isError?: boolean;
  at: number;
}

/** Generic policy action request forwarded from an authorized IPC caller. */
export interface PolicyActionRequest {
  worker: string;
  profile?: string;
  action: string;
  payload?: Record<string, unknown>;
}

export interface WorkerSessionRotationOptions {
  /** Max archive shards to retain per worker (default 2). */
  maxArchiveShards?: number;
  /** Minimum file size in bytes before rotating (optional; OR condition with minEntries when both set). */
  minBytes?: number;
  /** Minimum JSONL non-empty line count before rotating (optional; OR condition with minBytes when both set). */
  minEntries?: number;
  reason?: string;
}

export interface WorkerSessionRotationResult {
  rotated: boolean;
  reason?: string;
  worker: string;
  previousSessionFile?: string;
  archiveFile?: string;
  nextSessionFile?: string;
  prunedArchives?: string[];
  bytesBefore?: number;
  entriesBefore?: number;
}

export interface WorkerHealthActiveTool {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  dwellMs: number;
}

export interface WorkerHealthSnapshot {
  name: string;
  profile?: string;
  backend?: string;
  parent?: string;
  status: string;
  lifecycle?: string;
  model?: string;
  thinkingLevel?: string;
  resident?: boolean;
  statusEnteredAt?: number;
  statusDwellMs?: number;
  activeToolCount: number;
  oldestActiveTool?: WorkerHealthActiveTool;
  contextTokens?: number;
  contextWindow?: number;
  contextPct?: number;
  lastDeltaAt?: number;
  streamSilenceMs?: number;
  lastLlmReplyAt?: number;
  replyDeltaMs?: number;
  errorStreak: number;
  retryStreak: number;
  pid?: number;
  quotaHalted?: boolean;
  haltMarker?: string;
  lastError?: string;
  /** Effective self-compaction capability derived from backend primitives and injected worker tools. */
  selfCompaction?: boolean;
  /** Objective deadlock-detection fields for lifecycle monitor reconciliation. */
  hasNonTerminalTasks: boolean;
  activeExecutionCount: number;
  liveBgJobCount: number;
  waitingAskCount: number;
  /** Number of quota-halted workers observed in this manager snapshot. */
  quotaHaltedCount: number;
  /** M10.4b: true while the worker is parked/stopping under a `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean;
}

export interface WorkerProcessActivitySnapshot {
  worker: string;
  backend?: string;
  pid?: number;
  alive: boolean;
  childPids: number[];
  cpuTimeMs: number;
  ioBytes: number;
  probeOk?: boolean;
  detail?: string;
}

export interface HostWorkerSummary {
  name: string;
  profile?: string;
  backend?: string;
  parent?: string;
  status: string;
  lifecycle: string;
  sessionFile?: string;
  contextTokens?: number;
  contextWindow?: number;
  resident?: boolean;
  /** Effective self-compaction capability derived from backend primitives and injected worker tools. */
  selfCompaction?: boolean;
  /** M10.4b: true while the worker is parked/stopping under a `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean;
}

export interface BridgeKernelEventLike {
  type: string;
  eventType?: string;
  worker?: string;
  backend?: string;
  profile?: string;
  at?: number;
  toolCallCount?: number;
  /** Ordered list of tool names executed during the turn (used for zero-frame gating). */
  toolNames?: string[];
  recentToolSummary?: string;
  recentErrorPreview?: string;
  contextTokens?: number;
  contextWindow?: number;
  [key: string]: unknown;
}

/**
 * Kernel -> policy broadcast event emitted by the bridge host via `ModePolicy.onBridgeEvent`.
 * Event payloads are intentionally generic (no concrete model/provider names are produced by the kernel).
 */
export interface BridgeEvent extends BridgeKernelEventLike {
  type: BridgeEventType;
  eventType?: string;
  worker: string;
  backend?: string;
  profile?: string;
  at: number;
  taskId?: string;
  model?: string;
  fromModel?: string;
  toModel?: string;
  targetModel?: string;
  reason?: string;
  marker?: string;
  errorMessage?: string;
  success?: boolean;
  finalError?: string;
  retryMode?: "same_model" | "switch_model";
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  probeBackAfterMs?: number;
  taskStatus?: string;
  replyTo?: string;
  parent?: string;
  lifecycle?: string;
  sourceTimestamp?: number;
  turnOutputTokens?: number;
  turnOutputTokensEstimated?: boolean;
  toolCallCount?: number;
  /** Ordered list of tool names executed during the turn (used for zero-frame gating). */
  toolNames?: string[];
  recentToolSummary?: string;
  recentErrorPreview?: string;
  contextTokens?: number;
  contextWindow?: number;
  /** Target recipient for `session_report` events (resolved direct parent or resident node). */
  target?: string;
  /** Effective delivery mode after quota/cooldown arbitration. */
  reportMode?: "memo" | "alert";
  /** Caller-requested mode before any soft-downgrade. */
  requestedMode?: "memo" | "alert";
  category?:
    | "progress_milestone"
    | "contract_drift"
    | "risk_warning"
    | "monitor_ack"
    | "monitor_request";
  message?: string;
  status?: string;
  rateLimited?: boolean;
  rateLimitReason?: string;
  /** Signal bundle for `bridge_event` consumers (also mirrored on TurnSettlementContext). */
  pendingAsk?: boolean;
  pendingBackground?: boolean;
  pendingSubtree?: boolean;
  retriesExhausted?: boolean;
  thinkingDowngradeExhausted?: boolean;
  quotaHalted?: boolean;
  httpStatus?: number;
  classified?: ClassifiedError;
  severity?: "info" | "warning" | "error";
  escalationSource?: "resident" | "kernel";
  escalated?: boolean;
  deferredToResident?: boolean;
  diagnosticSummary?: string;
  diagnostic?: Record<string, unknown>;
}

export interface AutoFallbackSuppressionDecision {
  suppress: boolean;
  /** Optional concise marker surfaced to parent/root error notices (e.g. "[QUOTA_EXHAUSTED_HALTED]"). */
  marker?: string;
  /** Optional explanation recorded in activity, ledger, and parent/root notices. */
  reason?: string;
  /** When true (default when suppress=true), also skip recording a cooldown entry. */
  skipCooldown?: boolean;
}

/** Optional context passed to `ModelStrategyProvider.getModelStatusHints`. */
export interface ModelStatusHintsContext {
  profile?: string;
  backend?: string;
}

/** Optional read-only runtime status hint for a single model (policy-owned). */
export interface ModelStatusHint {
  /** Remaining `-web -> -studio` temporary hold in milliseconds. */
  studioHoldRemainingMs?: number;
  /** Concise policy-owned display tags (e.g. `free`, `heavy`, `primary`, `pool`). */
  tags?: readonly string[];
}

export interface ModelStrategyProvider {
  readonly cooldownMs: number;
  readonly preferredModel: string;
  readonly fallbackModel: string;
  normalizeModelId?(model?: string): string | undefined;
  formatShortModelLabel?(model: string): string;
  getPriorityChain(profile?: string): string[];
  getProfileChains(): Record<string, string[]>;
  /** M10.15: per-worker (single-instance) fallback order override (empty clears). */
  setWorkerFallbackOverride?(workerName: string, models?: readonly string[]): void;
  getWorkerFallbackOverride?(workerName: string): string[] | undefined;
  clearWorkerFallbackOverride?(workerName?: string): void;
  /** M10.15: profile-level fallback chain override (empty restores baseline). */
  setProfileFallbackChain?(profile: string, models?: readonly string[]): void;
  getProfileFallbackChain?(profile: string): string[] | undefined;
  /** M10.15 U3-A: clear all profile overrides and restore baselines (branch reload isolation). */
  clearProfileFallbackChains?(): void;
  /** M10.15: effective fallback chain (worker override > profile chain). */
  getEffectiveFallbackChain?(profile?: string, workerName?: string): string[];
  isPreferredModel(model?: string, profile?: string): boolean;
  isFallbackModel(model?: string, profile?: string): boolean;
  isModelInCooldown(model: string): boolean;
  isInCooldown(modelOrProfile?: string): boolean;
  getActiveCooldowns(profile?: string): ActiveModelCooldown[];
  getCooldownStatus(profile?: string): ModelCooldownStatus;
  clearCooldown(model?: string): void;
  /**
   * Optional read-only hook returning per-model runtime status hints (e.g. temporary
   * `-web -> -studio` hold remaining ms and concise policy tags) without coupling
   * the bridge kernel to policy internals or private model identifiers.
   */
  getModelStatusHints?(
    modelIds?: readonly string[],
    context?: ModelStatusHintsContext,
  ): Record<string, ModelStatusHint>;
  selectDefaultModel(
    catalog?: readonly ModelCatalogEntry[],
    profile?: string,
    backend?: string,
    context?: ModelPriorityContext,
  ): DefaultModelSelection;
  clampThinkingLevel(
    requested: WorkerThinkingLevel,
    modelMeta?: Partial<ModelCatalogEntry>,
    runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
    backend?: string,
  ): WorkerThinkingLevel;
  /**
   * Optional generic hook: resolve the default thinking level for a concrete model.
   * The kernel calls this when a worker has no caller-pinned thinking level
   * (bind without explicit level, unpinned model switch, cooldown fallback/recovery)
   * so a policy can express per-model default effort without leaking model names into the kernel.
   * Return `undefined` to fall back to the backend policy default / kernel default.
   */
  resolveDefaultThinkingLevel?(
    model?: string,
    profile?: string,
    backend?: string,
  ): WorkerThinkingLevel | undefined;
  resolveThinkingDowngradeOnError?(
    errorMessage: string,
    currentLevel: WorkerThinkingLevel | undefined,
    model: string | undefined,
    backend?: string,
  ): WorkerThinkingLevel | undefined;
  resolveInPlaceRetryOnError?(
    errorMessage: string,
    attempt: number,
    model: string | undefined,
    profile?: string,
    backend?: string,
  ): InPlaceErrorRetryDecision | undefined;
  shouldSuppressAutoFallbackOnError?(
    errorMessage: string,
    model: string | undefined,
    classified: ClassifiedError,
    context?: ModelPriorityContext,
  ): AutoFallbackSuppressionDecision | boolean | undefined;
  recordError(
    model: string | undefined,
    classified: ClassifiedError,
    context?: ModelPriorityContext,
  ): { triggered: boolean; entry?: ModelCooldownEntry; fallbackModel?: string };
  recordManualFallback(
    fromModel: string | undefined,
    toModel: string | undefined,
    reason?: string,
    cooldownMinutes?: number,
    context?: ModelPriorityContext,
  ): { triggered: boolean; entry?: ModelCooldownEntry };
  shouldRecoverToPreferred(
    binding: Pick<WorkerBinding, "model" | "preferredModel" | "fallbackFrom" | "pinnedModel"> &
      Partial<Pick<WorkerBinding, "profile" | "backend">>,
    catalog?: readonly ModelCatalogEntry[],
  ): string | undefined;
  /**
   * Optional generic hook: decide whether the current pi-rpc turn settlement should be
   * delivered normally ("deliver"/undefined) or withheld and retried ("hold_and_retry").
   */
  evaluateTurnSettlement?(
    context: TurnSettlementContext,
  ): TurnSettlementDecision;
}

export interface ProfilePolicySpec {
  id: string;
  description?: string;
  enabled?: boolean;
  disabledReason?: string;
  promptFile?: string;
  /** Optional per-backend prompt file override (relative to profileDir or absolute). */
  promptFilesByBackend?: Record<string, string>;
  tools: string[];
  readOnly?: boolean;
  canSpawnChildren?: boolean;
  controlPlane?: boolean;
  allowedParents?: string[];
  allowedChildProfiles?: string[];
  observationScope?: "subtree" | "all";
  allowedIpcActions?: IpcAction[];
  suppressPendingIdleNotice?: boolean;
  /** Resident profiles are auto-bound (or resumed) when delegation mode becomes active and are protected from GC/discard. */
  resident?: boolean;
  /** Default worker name used when auto-binding a resident profile (defaults to the profile id). */
  residentDefaultName?: string;
  /** Suppresses passive turn-settled / worker-error notices and human direct-steer memo sync; TUI and advisory_steer stay available. */
  silentLifecycle?: boolean;
  /** Allows human direct-steer to wake an `idle` worker via a generic dormant prompt. */
  allowIdleDirectSteer?: boolean;
  /** Authorizes advisory_steer delivery to the root session proxy. */
  canAdviseRoot?: boolean;
  /** Authorizes advisory_steer delivery to any worker across the whole topology. */
  canAdviseAny?: boolean;
  /** Allows a non-root caller bound to this profile to emit a generic UI notice through the bridge host. */
  allowUiNotice?: boolean;
  /** Authorizes a bound caller to invoke the generic policy-action IPC channel. */
  allowPolicyAction?: boolean;
  /** Optional advisory header text rendered for advisory_steer messages (e.g. a policy-defined tag). */
  advisoryHeader?: string;
  /** Enables branch-memory for managed child sessions (memory_query + offline int-* + three-state phase control). */
  branchMemoryEnabled?: boolean;
  /** Enables lightweight branch-memory for managed child sessions (memory_query + offline int-* only; no Handbook). */
  branchMemoryLight?: boolean;
  /** Enables explicit three-state context phase control and #1..#N multi-segment consecutive node substitution. */
  contextPhaseControl?: boolean;
  /** Physical zero-tool mode: allows empty tool sets, skips governance tool merging, and passes `--no-tools` to `pi-rpc`. */
  noTools?: boolean;
  /** Physical zero-extension mode: passes `--no-extensions` to `pi-rpc` and disables extension-backed governance env flags. */
  noExtensions?: boolean;
  /** Explicit `false` forces `PI_SELF_COMPACTION_DISABLED="1"` and sets `capabilityBook.selfCompaction = false`. */
  selfCompaction?: boolean;
  /** Isolated model chain: skips leaf `-web -> -studio` rewriting on explicit `model` and refuses silent fallback on default-model selection failure. */
  isolatedModelChain?: boolean;
}

export interface TopologyPolicySpec {
  rootActor?: string;
  defaultRootChildProfile?: string;
  defaultSubtreeChildProfile?: string;
  maxTotalWorkers?: number;
  /** Pure complete-idle auto-suspend delay for non-resident workers (ms; <=0 or non-finite disables). */
  leafIdleSuspendMs?: number;
  /** Default running_tool watchdog timeout for managed pi-rpc workers (ms; <=0 disables). */
  runningToolTimeoutMs?: number;
  maxDepth?: number;
  depthNoticeThreshold?: number;
  allowRootLeafWorkers?: boolean;
  profiles: Record<string, ProfilePolicySpec>;
}

export interface BackendPolicySpec {
  defaultModel?: string;
  defaultProvider?: string;
  defaultThinkingLevel?: WorkerThinkingLevel;
  defaultTimeout?: string;
  allowUnlistedBareModel?: boolean;
  firstTurnPromptFile?: string;
  builtinModels?: RuntimeModelInfo[];
  normalizeModel?(rawModel?: string, thinkingLevel?: WorkerThinkingLevel): string | undefined;
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
}

/**
 * Pure-mechanism context for synchronous error routing arbitration.
 * The kernel supplies only structural facts: no role-specific or model-specific literals.
 */
export interface ErrorRoutingContext {
  worker: string;
  taskId?: string;
  errorMessage: string;
  classified?: ClassifiedError;
  model?: string;
  profile?: string;
  backend?: string;
  parent?: string;
  /** Online resident worker eligible to take over recovery, when one is bound. */
  resident?: string;
  /** Resident profile id declared by topology, when any. */
  residentProfile?: string;
  /** 1-based error occurrence count for this worker/task. */
  attempt: number;
  at: number;
}

/**
 * Pure-mechanism error routing decision.
 * - `deliver` / `hold_and_retry`: report to parent as usual (hold/retry is governed separately).
 * - `defer_to_resident`: suppress parent onWorkerError and the immediate FAILED onTurnSettled;
 *   the online resident takes over recovery, with a deadlock fallback timer.
 */
export type ErrorRoutingDecision =
  | "deliver"
  | "hold_and_retry"
  | "defer_to_resident"
  | {
      action: "deliver" | "hold_and_retry" | "defer_to_resident";
      /** Deadlock fallback timeout (ms). Defaults to 180_000ms when omitted. */
      timeoutMs?: number;
      reason?: string;
      marker?: string;
      /** Optional explicit resident target override. */
      target?: string;
    };

/** Diagnostic payload carried by a one-shot escalation to the parent. */
export interface ErrorRoutingEscalation {
  worker: string;
  taskId?: string;
  errorMessage?: string;
  classifiedError?: ClassifiedError;
  reason?: string;
  /** Human-readable diagnostic summary of the resident's failed recovery attempt. */
  summary?: string;
  diagnostic?: Record<string, unknown>;
  /** Which component initiated the escalation (policy/resident or kernel fallback). */
  escalationSource?: "resident" | "kernel";
  /** Optional alternate message field for policy callers that do not use errorMessage. */
  message?: string;
  /** Optional model override when no deferred record exists. */
  model?: string;
  /** Explicitly opt in to structured escalation when no deferred error record exists. */
  allowNonDeferred?: boolean;
  at?: number;
}

export interface ResidentResetEvent {
  worker: string;
  mode: "manual_reset" | "corrupt_reinit";
  previousSessionFile?: string;
  nextSessionFile?: string;
}

export interface ResidentRecoveredEvent {
  worker: string;
  mode: "initial" | "resumed" | "corrupt_reinit" | "manual_reset";
  downtimeMs: number;
}

export interface ResidentStatusSnapshot {
  worker: string;
  profile?: string;
  resident: boolean;
  active: boolean;
  paused: boolean;
  circuitOpen: boolean;
  circuitCooldownRemainingMs: number;
  backoffLevel: number;
  sessionFile?: string;
  deferredErrors: number;
  mode?: "initial" | "resumed" | "corrupt_reinit" | "manual_reset";
  downtimeMs?: number;
}

export interface PauseStateSnapshot {
  paused: boolean;
  epoch: number;
  pausedAt?: number;
  resumedAt?: number;
  /**
   * Cumulative frozen milliseconds as of now (includes the in-progress pause segment
   * while paused).
   */
  pausedOffsetMs: number;
  /** Resume stagger interval (ms, default DEFAULT_STW_RESUME_STAGGER_MS = 2500, range 1000..15000). */
  staggerMs: number;
  /** Requests/turns genuinely in flight on the network (not parked at the gate). */
  inFlightCount: number;
  /** Nodes parked at the gate awaiting unfreeze or stagger countdown. */
  frozenWaiterCount: number;
  /** Whether the post-unfreeze stagger drain window is active. */
  staggering: boolean;
  reason?: string;
}

export interface ModePolicy {
  id: string;
  commandName: string;
  shortcut?: string;
  stateEntryType?: string;
  profileDir: string;
  policyConfigPath?: string;
  sessionsRoot?: string;
  /**
   * Runtime-safe persistent sessions root guaranteed to reside outside shipped/built
   * package directories (`dist` / `dist-dev` / `src`). Preferred over `sessionsRoot`
   * for all disk writes when present.
   */
  readonly runtimeSessionsRoot?: string;
  frontstagePromptFile?: string;
  fallbackFrontstageInstructions?: string;
  frontstageTools?: string[];
  /**
   * Suffixes of session companion directories cleaned by `/delegation gc` together with
   * their `<stem>.jsonl`. Defaults to `[".branch-memory"]` when omitted. Generic suffixes
   * only: no concrete extension names or private paths.
   */
  companionDirSuffixes?: readonly string[];
  /**
   * Optional explicit allowlist of subdirectories under `profileDir` whose nested
   * markdown files are frozen into the policy snapshot. Defaults to `["prompts"]`.
   * Entries are relative directory paths; path traversal is rejected.
   */
  promptSubdirs?: readonly string[];
  /**
   * External directories whose `*.md` / `*.json` files are mirrored into
   * `policySnapshotDir/<targetSubdir>/` alongside the profile snapshot.
   * `targetSubdir` must be relative and inside the snapshot root; `.` and
   * `node_modules` entries are skipped.
   */
  extraSnapshotDirs?: readonly { sourceDir: string; targetSubdir: string }[];
  /**
   * Historical recoverable session roots. Session validation, startup orphan
   * sweeps and GC recognize these directories and never delete them as orphans.
   */
  legacySessionsDirs?: readonly string[];
  topology: TopologyPolicySpec;
  backends?: Record<string, BackendPolicySpec>;
  defaultBackend?: string;
  /** When false (default true), disable Pi RPC's built-in blind auto-retry on managed workers. */
  disablePiNativeAutoRetry?: boolean;
  /** Static/base error handling rule configuration; merged with global/local overlays. */
  errorHandling?: ErrorHandlingConfig;
  /** M10.3.1: optional stateless semantic judge model (`provider/modelId`). Unset disables LLM judge. */
  degenerationJudgeModel?: string;
  /** M10.3.1: hard timeout (ms) for each stateless degeneration judge call. Defaults to 8_000ms. */
  degenerationJudgeTimeoutMs?: number;
  /** M10.3.1: max consecutive implicit-degeneration replays per task. Defaults to 2. */
  degenerationMaxReplays?: number;
  /** Hot-reloadable error handling configuration (policy may statSync refresh merged layers). */
  getErrorHandlingConfig?(): ErrorHandlingConfig;
  /** Set or reset a rule override at global or local scope. */
  applyErrorRuleOverride?(op: {
    scope: "local" | "global";
    mode: "set" | "reset";
    ruleId?: string;
    patch?: Partial<ErrorRule> & {
      delaysSec?: number[];
      modelCooldownSec?: number;
      action?: ErrorRuleAction;
      enabled?: boolean;
    };
  }): { ok: boolean; error?: string; config?: ErrorHandlingConfig };
  /** Resolve the next healthy model (or halt) when a rule action exhausts. */
  resolveModelOnErrorRule?(ctx: {
    rule: ErrorRule;
    model?: string;
    profile?: string;
    workerName?: string;
    backend?: string;
    catalog?: readonly ModelCatalogEntry[];
    action: ErrorRuleAction;
  }): {
    nextModel?: string;
    halt?: boolean;
    marker?: string;
    reason?: string;
    cooldownMs?: number;
    studioHoldMs?: number;
  };
  /** Optional dedicated error-rule event sink; `onBridgeEvent` is also broadcast. */
  onErrorRuleEvent?(event: BridgeEvent): void | Promise<void>;
  /**
   * Optional generic model selectability filter. Returning `false` hides the model
   * from the session model mixer for that (profile, backend) session. Absent means
   * every model is selectable (subject to the generic backend rules).
   */
  isModelSelectable?(ctx: ModelSelectabilityContext): boolean;
  /**
   * Optional generic hook resolving the system/first-turn prompt for a (profile, backend)
   * worker. Returning `undefined` preserves the legacy `promptFile` / `${profile}.md` /
   * `worker.md` and `firstTurnPromptFile` resolution chain.
   */
  resolveSystemPrompt?(ctx: SystemPromptResolveContext): ResolvedSystemPrompt | undefined;
  modelStrategy?: ModelStrategyProvider;
  /** Optional synchronous error routing hook invoked before parent error delivery. */
  evaluateErrorRouting?(ctx: ErrorRoutingContext): ErrorRoutingDecision;
  /** Optional broadcast hook for kernel lifecycle events (settlement held, detour, probe-back, ...). */
  onBridgeEvent?(event: BridgeEvent): void | Promise<void>;
  /**
   * Pure-mechanism output observation gate. When absent or false the kernel performs no
   * output-frame formatting/allocation at all. Callbacks are always best-effort isolated.
   */
  hasActiveOutputWatchers?(): boolean;
  /** Receive generic output frames (assistant lines, tool calls/results, stderr lines). */
  onWorkerOutputFrame?(frame: WorkerOutputFrame): void | Promise<void>;
  /** Generic policy action handler invoked through the authorized policy-action IPC channel. */
  onPolicyAction?(request: PolicyActionRequest): unknown | Promise<unknown>;
  /** Best-effort teardown hook invoked once when the policy is replaced or the host disposes. */
  dispose?(): void;
  /**
   * Grace period (ms) during which an offline(discarded) worker is protected from
   * physical GC. Defaults to 30 minutes when omitted.
   */
  discardGraceMs?: number;
  /**
   * Optional code-only hook supplying extra environment variables for newly bound
   * child workers. Core security variables are never overwritten by this hook.
   */
  extraWorkerEnv?(ctx: {
    workerName: string;
    profile: string;
    rootSessionId?: string;
    sessionGroupDir?: string;
    persistentRoot: string;
    sessionsRoot?: string;
  }): Record<string, string> | undefined;
  /**
   * Optional code-only hook notified whenever the host's active session group
   * changes (session start, fork, tree switch, ...).
   */
  onSessionChanged?(info: {
    rootSessionId?: string;
    rootSessionFile?: string;
    sessionGroupDir?: string;
    reason?: string;
    persistentRoot?: string;
    sessionsRoot?: string;
    /** False when the local process is a read-only secondary lease holder; true for owner/takeover. */
    isOwner?: boolean;
  }): void | Promise<void>;
  /** Notified when a resident session is reinitialized (manual reset or corrupt-session rebirth). */
  onResidentReset?(event: ResidentResetEvent): void | Promise<void>;
  /** Notified whenever a resident worker completes a successful startup handshake. */
  onResidentRecovered?(event: ResidentRecoveredEvent): void | Promise<void>;
  /** Notified when the soft pause gate state changes (pure mechanism snapshot). */
  onPauseStateChanged?(snapshot: PauseStateSnapshot): void | Promise<void>;
}

export type DelegationModePolicy = ModePolicy;

export interface UiNoticePayload {
  title: string;
  message: string;
  level?: "info" | "warning" | "error";
  dedupeKey?: string;
  details?: Record<string, unknown>;
}

export interface BridgeHost {
  mountPolicy(policy: ModePolicy): void;
  dispose(): void;
  /**
   * Optional generic advisory delivery hook. Forwards an advisory hint to a target
   * worker through the host's own control path. The kernel produces no role/model
   * specific literals; policy decides addressing and authorization.
   */
  deliverAdvisory?(
    target: string,
    message: string,
    options?: { urgent?: boolean; caller?: string },
  ): Promise<unknown>;
  /**
   * Optional generic model-switch hook. Requests the host to switch a target
   * worker's model (and optional thinking level) through its own control path.
   */
  switchWorkerModel?(
    target: string,
    model?: string,
    options?: { thinkingLevel?: string; reason?: string; interrupt?: boolean; recover?: boolean },
  ): Promise<unknown>;
  /**
   * Optional one-shot escalation channel: deliver a diagnostic error summary to the
   * parent when a resident cannot self-heal a deferred error. The kernel invokes this
   * through its own fallback path; policy/resident may also call it directly.
   */
  escalateWorkerError?(
    workerName: string,
    payload: ErrorRoutingEscalation,
  ): Promise<unknown> | unknown;
  /** Generic read-only health snapshot of all bound workers (pure mechanism telemetry). */
  getWorkersHealthSnapshot?(): WorkerHealthSnapshot[];
  /** Generic read-only history slice for a bound worker. */
  getWorkerHistorySlice?(
    target: string,
    query?: WorkerHistoryQuery,
  ): Promise<WorkerHistoryResult>;
  /** Generic live process-tree activity probe for a bound worker. */
  probeWorkerProcessActivity?(target: string): Promise<WorkerProcessActivitySnapshot>;
  /**
   * Optional generic UI notice sink. The host renders an informational notice in
   * the local UI and in a transient display message that is stripped from LLM context.
   */
  emitUiNotice?(notice: UiNoticePayload): { delivered: boolean; deduplicated?: boolean; reason?: string };
  /**
   * Optional idle-window session shard rotation. Archives the current pi-rpc session file,
   * allocates a fresh shard and switches the worker onto it. Never interrupts an active turn.
   */
  rotateWorkerSession?(
    target: string,
    options?: WorkerSessionRotationOptions,
  ): Promise<WorkerSessionRotationResult>;
  /** Optional read-only snapshot of all currently bound workers. */
  listWorkers?(): HostWorkerSummary[];
  /** One-shot objective pending_idle reconciliation across the whole worker tree. */
  reconcilePendingIdleTree?(): { checked: number; converged: string[]; settledTasks: string[] };
  /** Restart a resident worker against its existing session file (clears pause and circuit gates). */
  restartResident?(name?: string): Promise<ResidentStatusSnapshot | undefined>;
  /** Reinitialize a resident worker with a fresh session file, archiving the previous one. */
  resetResident?(name?: string): Promise<ResidentStatusSnapshot | undefined>;
  /** Read-only status of a resident worker (or all resident workers when name is omitted). */
  getResidentStatus?(name?: string): ResidentStatusSnapshot[] | ResidentStatusSnapshot | undefined;
  /** Immediately release every pending defer_to_resident error hold back to its parent. */
  flushDeferredErrors?(reason: string): number;
  /** Whether the soft pause gate is currently closed in this process. */
  isPaused?(): boolean;
  /** Cumulative frozen milliseconds as of `now` in this process. */
  getPausedOffsetMs?(now?: number): number;
  /** Pure-mechanism snapshot of the soft pause gate. */
  getPauseState?(): PauseStateSnapshot;
  /** M10.3.4: read-only online worker activity query (no cross-jiti handoff). */
  hasNonIdleOnlineWorkers?(): boolean;
  getOnlineWorkersActivity?(): OnlineWorkersActivitySnapshot;
  subscribeOnlineActivityChanged?(listener: () => void): () => void;
  /** M10.3.4: whether the host has an aboveEditor status widget mounted. */
  hasAboveEditorStatusWidget?(): boolean;
  /** M10.5b: read-only main-session Hold-and-Prepend queue state. */
  hasPendingHoldQueue?(): boolean;
  getHoldQueueCount?(): number;
  subscribeHoldQueueChanged?(listener: () => void): () => void;
  /** M10.6: read-only historical task archive & subworker lookup. */
  getTaskArchiveMetadata?(taskId: string): TaskArchiveMetadata | null;
  /** M10.8: read-only subwave archive lookup. */
  getSubwaveArchiveCandidates?(scope?: { parentTaskId?: string; worker?: string; limit?: number }): SubwaveArchiveCandidate[];
  /** M10.8: read-only managed node snapshot for idle and capabilities. */
  getManagedNodeSnapshot?(worker?: string): ManagedNodeSnapshot | null;
  /** M10.8: read-only self physical-prune eligibility. */
  getSelfPhysicalPruneEligibility?(worker: string, options?: { ignoreStableWindow?: boolean }): SelfPhysicalPruneEligibility;
  /** M10.8: read-only bridge activity capabilities. */
  getBridgeActivityCapabilities?(): BridgeActivityCapabilities;
}

/** M10.6: read-only archived subworker metadata associated with a parent task. */
export interface TaskArchiveSubworkerEntry {
  worker: string;
  taskId: string;
  status: string;
  sessionFile?: string;
  artifactPath?: string;
}

/** M10.6: read-only task archive snapshot exposed across packages via BridgeSpiRegistry. */
export interface TaskArchiveMetadata {
  taskId: string;
  isTerminal: boolean;
  status?: string;
  goal?: string;
  subworkers: TaskArchiveSubworkerEntry[];
}

export interface SubwaveArchiveCandidate {
  taskId: string;
  worker: string;
  parentTaskId?: string;
  isTerminal: boolean;
  status?: string;
  goal?: string;
  dispatchedAt?: number;
  settledAt?: number;
  sessionFile?: string;
  artifactPath?: string;
  subworkers: TaskArchiveSubworkerEntry[];
}

export interface ManagedNodeSnapshot {
  worker?: string;
  canSpawn: boolean;
  pendingIdle: boolean;
  settledSubtasks: Array<Omit<SubwaveArchiveCandidate, "subworkers">>;
}

export interface SelfPhysicalPruneEligibility {
  eligible: boolean;
  reason?: "streaming" | "active_bg" | "waiting_ask" | "housekeeping" | "in_flight_operation" | "not_stable_pending_idle" | "frozen" | "pending_memos" | "unavailable";
  observedAt?: number;
  stableSince?: number;
}

export interface BridgeActivityCapabilities {
  subwaveArchive: boolean;
  managedNodeSnapshot: boolean;
  selfPruneEligibility: boolean;
}

const disposedPolicies = new WeakSet<object>();

/** Invoke a policy's optional teardown hook at most once, never propagating errors. */
export function disposeModePolicy(policy: ModePolicy | undefined): void {
  if (!policy || typeof policy.dispose !== "function") return;
  if (disposedPolicies.has(policy)) return;
  disposedPolicies.add(policy);
  try {
    policy.dispose();
  } catch {
    // Best-effort cleanup; a policy hook must never break host teardown.
  }
}

export class BridgeSpiRegistry {
  private activeHost: BridgeHost | undefined;
  private latestPolicy: ModePolicy | undefined;
  private onlineActivitySpi: BridgeOnlineActivitySpi | undefined;
  private unsubscribeOnlineActivity: (() => void) | undefined;
  private readonly onlineActivityListeners = new Set<() => void>();
  private pendingPseudoCompactNotice: PendingPseudoCompactNotice = {
    ...EMPTY_PENDING_PSEUDO_COMPACT_NOTICE,
  };
  private readonly pendingNoticeListeners = new Set<
    (notice: PendingPseudoCompactNotice) => void
  >();
  private holdQueueSpi:
    | {
        hasPendingHoldQueue: () => boolean;
        getHoldQueueCount: () => number;
        subscribeHoldQueueChanged: (listener: () => void) => () => void;
      }
    | undefined;
  private unsubscribeHoldQueue: (() => void) | undefined;
  private readonly holdQueueListeners = new Set<() => void>();
  private taskArchiveSpi: ((taskId: string) => TaskArchiveMetadata | null) | undefined;
  private subwaveArchiveSpi: ((scope?: { parentTaskId?: string; worker?: string; limit?: number }) => SubwaveArchiveCandidate[]) | undefined;
  private managedNodeSnapshotSpi: ((worker?: string) => ManagedNodeSnapshot | null) | undefined;
  private selfPruneEligibilitySpi: ((worker: string, options?: { ignoreStableWindow?: boolean }) => SelfPhysicalPruneEligibility) | undefined;
  private bridgeActivityCapabilitiesSpi: (() => BridgeActivityCapabilities) | undefined;

  registerBridgeHost(host: BridgeHost): void {
    const previous = this.activeHost;
    if (previous && previous !== host) {
      try {
        previous.dispose();
      } catch {
        // Best-effort cleanup of replaced host on /reload.
      }
    }
    this.activeHost = host;
    if (
      typeof host.hasNonIdleOnlineWorkers === "function" &&
      typeof host.getOnlineWorkersActivity === "function" &&
      typeof host.subscribeOnlineActivityChanged === "function"
    ) {
      this.registerOnlineActivitySpi({
        hasNonIdleOnlineWorkers: () => host.hasNonIdleOnlineWorkers!(),
        getOnlineWorkersActivity: () => host.getOnlineWorkersActivity!(),
        subscribeOnlineActivityChanged: (listener) =>
          host.subscribeOnlineActivityChanged!(listener),
        ...(typeof host.hasAboveEditorStatusWidget === "function"
          ? { hasAboveEditorStatusWidget: () => host.hasAboveEditorStatusWidget!() }
          : {}),
      });
    }
    if (
      typeof host.hasPendingHoldQueue === "function" &&
      typeof host.getHoldQueueCount === "function" &&
      typeof host.subscribeHoldQueueChanged === "function"
    ) {
      this.unsubscribeHoldQueue?.();
      this.holdQueueSpi = {
        hasPendingHoldQueue: () => host.hasPendingHoldQueue!(),
        getHoldQueueCount: () => host.getHoldQueueCount!(),
        subscribeHoldQueueChanged: (listener) => host.subscribeHoldQueueChanged!(listener),
      };
      this.unsubscribeHoldQueue = this.holdQueueSpi.subscribeHoldQueueChanged(() => {
        for (const listener of [...this.holdQueueListeners]) {
          try {
            listener();
          } catch {
            // A consumer failure must never break hold-queue broadcast.
          }
        }
      });
      for (const listener of [...this.holdQueueListeners]) {
        try {
          listener();
        } catch {
          // Best-effort initial sync notification.
        }
      }
    }
    this.taskArchiveSpi =
      typeof host.getTaskArchiveMetadata === "function"
        ? (taskId) => host.getTaskArchiveMetadata!(taskId)
        : undefined;
    this.subwaveArchiveSpi =
      typeof host.getSubwaveArchiveCandidates === "function"
        ? (scope) => host.getSubwaveArchiveCandidates!(scope)
        : undefined;
    this.managedNodeSnapshotSpi =
      typeof host.getManagedNodeSnapshot === "function"
        ? (worker) => host.getManagedNodeSnapshot!(worker)
        : undefined;
    this.selfPruneEligibilitySpi =
      typeof host.getSelfPhysicalPruneEligibility === "function"
        ? (worker, options) => host.getSelfPhysicalPruneEligibility!(worker, options)
        : undefined;
    this.bridgeActivityCapabilitiesSpi =
      typeof host.getBridgeActivityCapabilities === "function"
        ? () => host.getBridgeActivityCapabilities!()
        : undefined;
    if (this.latestPolicy) {
      host.mountPolicy(this.latestPolicy);
    }
  }

  registerOnlineActivitySpi(spi: BridgeOnlineActivitySpi): void {
    const previous = this.onlineActivitySpi;
    if (previous === spi) return;
    if (previous) {
      this.unsubscribeOnlineActivity?.();
      this.unsubscribeOnlineActivity = undefined;
      try {
        previous.dispose?.();
      } catch {
        // Best-effort teardown of replaced activity provider.
      }
    }
    this.onlineActivitySpi = spi;
    this.unsubscribeOnlineActivity = spi.subscribeOnlineActivityChanged(() => {
      for (const listener of [...this.onlineActivityListeners]) {
        try {
          listener();
        } catch {
          // A consumer failure must never break activity broadcast.
        }
      }
    });
  }

  getOnlineActivitySpi(): BridgeOnlineActivitySpi | undefined {
    return this.onlineActivitySpi;
  }

  hasNonIdleOnlineWorkers(): boolean {
    try {
      return this.onlineActivitySpi?.hasNonIdleOnlineWorkers() ?? false;
    } catch {
      return false;
    }
  }

  getOnlineWorkersActivity(): OnlineWorkersActivitySnapshot {
    try {
      return (
        this.onlineActivitySpi?.getOnlineWorkersActivity() ?? {
          ...EMPTY_ONLINE_WORKERS_ACTIVITY,
        }
      );
    } catch {
      return { ...EMPTY_ONLINE_WORKERS_ACTIVITY };
    }
  }

  subscribeOnlineActivityChanged(listener: () => void): () => void {
    this.onlineActivityListeners.add(listener);
    return () => {
      this.onlineActivityListeners.delete(listener);
    };
  }

  hasAboveEditorStatusWidget(): boolean {
    try {
      return this.onlineActivitySpi?.hasAboveEditorStatusWidget?.() ?? false;
    } catch {
      return false;
    }
  }

  setPendingPseudoCompactNotice(notice: PendingPseudoCompactNotice): void {
    const next: PendingPseudoCompactNotice = {
      pendingCount: Math.max(0, Math.floor(notice.pendingCount || 0)),
      deferredByDraft: notice.deferredByDraft === true,
      ...(notice.heldQueueCount !== undefined
        ? { heldQueueCount: Math.max(0, Math.floor(notice.heldQueueCount || 0)) }
        : {}),
    };
    const prev = this.pendingPseudoCompactNotice;
    if (
      prev.pendingCount === next.pendingCount &&
      prev.deferredByDraft === next.deferredByDraft &&
      (prev.heldQueueCount ?? 0) === (next.heldQueueCount ?? 0)
    ) {
      return;
    }
    this.pendingPseudoCompactNotice = next;
    for (const listener of [...this.pendingNoticeListeners]) {
      try {
        listener(next);
      } catch {
        // Best-effort notice delivery.
      }
    }
  }

  getPendingPseudoCompactNotice(): PendingPseudoCompactNotice {
    return { ...this.pendingPseudoCompactNotice };
  }

  subscribePendingPseudoCompactNotice(
    listener: (notice: PendingPseudoCompactNotice) => void,
  ): () => void {
    this.pendingNoticeListeners.add(listener);
    return () => {
      this.pendingNoticeListeners.delete(listener);
    };
  }

  hasPendingHoldQueue(): boolean {
    try {
      return this.holdQueueSpi?.hasPendingHoldQueue() ?? false;
    } catch {
      return false;
    }
  }

  getHoldQueueCount(): number {
    try {
      return Math.max(0, Math.floor(this.holdQueueSpi?.getHoldQueueCount() ?? 0));
    } catch {
      return 0;
    }
  }

  getTaskArchiveMetadata(taskId: string): TaskArchiveMetadata | null {
    try {
      return this.taskArchiveSpi?.(taskId) ?? null;
    } catch {
      return null;
    }
  }

  getSubwaveArchiveCandidates(scope?: { parentTaskId?: string; worker?: string; limit?: number }): SubwaveArchiveCandidate[] {
    try {
      return this.subwaveArchiveSpi?.(scope) ?? [];
    } catch {
      return [];
    }
  }

  getManagedNodeSnapshot(worker?: string): ManagedNodeSnapshot | null {
    try {
      return this.managedNodeSnapshotSpi?.(worker) ?? null;
    } catch {
      return null;
    }
  }

  getSelfPhysicalPruneEligibility(worker: string, options?: { ignoreStableWindow?: boolean }): SelfPhysicalPruneEligibility {
    try {
      return this.selfPruneEligibilitySpi?.(worker, options) ?? { eligible: false, reason: "unavailable" };
    } catch {
      return { eligible: false, reason: "unavailable" };
    }
  }

  getBridgeActivityCapabilities(): BridgeActivityCapabilities {
    try {
      return this.bridgeActivityCapabilitiesSpi?.() ?? {
        subwaveArchive: false,
        managedNodeSnapshot: false,
        selfPruneEligibility: false
      };
    } catch {
      return {
        subwaveArchive: false,
        managedNodeSnapshot: false,
        selfPruneEligibility: false
      };
    }
  }

  subscribeHoldQueueChanged(listener: () => void): () => void {
    this.holdQueueListeners.add(listener);
    return () => {
      this.holdQueueListeners.delete(listener);
    };
  }

  registerPolicy(policy: ModePolicy): void {
    const previous = this.latestPolicy;
    if (previous && previous !== policy) disposeModePolicy(previous);
    this.latestPolicy = policy;
    if (this.activeHost) {
      this.activeHost.mountPolicy(policy);
    }
  }

  getActiveHost(): BridgeHost | undefined {
    return this.activeHost;
  }

  getLatestPolicy(): ModePolicy | undefined {
    return this.latestPolicy;
  }

  dispose(): void {
    this.unsubscribeOnlineActivity?.();
    this.unsubscribeOnlineActivity = undefined;
    this.onlineActivitySpi?.dispose?.();
    this.onlineActivitySpi = undefined;
    this.onlineActivityListeners.clear();
    this.pendingNoticeListeners.clear();
    this.pendingPseudoCompactNotice = { ...EMPTY_PENDING_PSEUDO_COMPACT_NOTICE };
    this.unsubscribeHoldQueue?.();
    this.unsubscribeHoldQueue = undefined;
    this.holdQueueSpi = undefined;
    this.holdQueueListeners.clear();
    this.taskArchiveSpi = undefined;
    this.subwaveArchiveSpi = undefined;
    this.managedNodeSnapshotSpi = undefined;
    this.selfPruneEligibilitySpi = undefined;
    this.bridgeActivityCapabilitiesSpi = undefined;
    const host = this.activeHost;
    const policy = this.latestPolicy;
    this.activeHost = undefined;
    this.latestPolicy = undefined;
    disposeModePolicy(policy);
    if (host) {
      try {
        host.dispose();
      } catch {
        // Ignore teardown error on reset.
      }
    }
  }
}

function isSpiRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDuckTypedSpiRegistry(value: unknown): value is BridgeSpiRegistry {
  if (!isSpiRecord(value)) return false;
  return (
    typeof value.registerBridgeHost === "function" &&
    typeof value.registerPolicy === "function"
  );
}

export function getBridgeSpiRegistry(): BridgeSpiRegistry {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[BRIDGE_SPI_SYMBOL];
  if (existing instanceof BridgeSpiRegistry) {
    return existing;
  }
  if (isDuckTypedSpiRegistry(existing)) {
    const target = existing as unknown as Record<string, unknown>;
    const companion = new BridgeSpiRegistry();
    let attached = false;
    const companionMethodNames = [
      "registerOnlineActivitySpi",
      "getOnlineActivitySpi",
      "hasNonIdleOnlineWorkers",
      "getOnlineWorkersActivity",
      "subscribeOnlineActivityChanged",
      "hasAboveEditorStatusWidget",
      "setPendingPseudoCompactNotice",
      "getPendingPseudoCompactNotice",
      "subscribePendingPseudoCompactNotice",
    ] as const;
    for (const name of companionMethodNames) {
      if (typeof target[name] !== "function") {
        attached = true;
        target[name] = (...args: unknown[]) =>
          (companion[name] as (...a: unknown[]) => unknown).apply(companion, args);
      }
    }

    // Hold-queue methods must always proxy `target`'s live host (never an isolated
    // companion that never receives `registerBridgeHost`).
    const resolveForeignHost = (): BridgeHost | undefined => {
      const getter = target.getActiveHost;
      if (typeof getter === "function") {
        return (getter.call(existing) as BridgeHost | undefined) ?? undefined;
      }
      return target.activeHost as BridgeHost | undefined;
    };
    const syncFromForeignAccessor = (): void => {
      if (typeof target.getActiveHost === "function" || "activeHost" in target) {
        const resolved = resolveForeignHost();
        if (resolved !== undefined) syncHoldHost(resolved);
      }
    };
    const holdMethodNames = [
      "hasPendingHoldQueue",
      "getHoldQueueCount",
      "subscribeHoldQueueChanged",
      "getTaskArchiveMetadata",
      "getSubwaveArchiveCandidates",
      "getManagedNodeSnapshot",
      "getSelfPhysicalPruneEligibility",
      "getBridgeActivityCapabilities",
    ] as const;
    const missingHoldMethods = holdMethodNames.some((name) => typeof target[name] !== "function");
    const holdHostMarker = Symbol.for("pi.intersession.bridge.v1.holdHostBridgeWrapped");
    const holdDisposeMarker = Symbol.for("pi.intersession.bridge.v1.holdDisposeWrapped");
    let holdAttached = false;
    let currentHoldHost: BridgeHost | undefined;
    let unsubscribeHoldHost: (() => void) | undefined;
    const holdListeners = new Set<() => void>();
    const syncHoldHost = (nextHost?: BridgeHost): void => {
      if (nextHost === currentHoldHost) return;
      unsubscribeHoldHost?.();
      unsubscribeHoldHost = undefined;
      currentHoldHost = nextHost;
      if (
        nextHost &&
        typeof nextHost.hasPendingHoldQueue === "function" &&
        typeof nextHost.getHoldQueueCount === "function" &&
        typeof nextHost.subscribeHoldQueueChanged === "function"
      ) {
        unsubscribeHoldHost = nextHost.subscribeHoldQueueChanged(() => {
          for (const listener of [...holdListeners]) {
            try {
              listener();
            } catch {
              // Consumer errors must never break hold-queue broadcast.
            }
          }
        });
      }
      for (const listener of [...holdListeners]) {
        try {
          listener();
        } catch {
          // Best-effort sync notification.
        }
      }
    };

    if (missingHoldMethods) {
      holdAttached = true;
      syncHoldHost(resolveForeignHost());
      if (
        typeof target.registerBridgeHost === "function" &&
        (target as Record<symbol, unknown>)[holdHostMarker] !== true
      ) {
        (target as Record<symbol, unknown>)[holdHostMarker] = true;
        const originalRegisterHost = target.registerBridgeHost as (host: BridgeHost) => void;
        target.registerBridgeHost = (host: BridgeHost) => {
          const result = originalRegisterHost.call(existing, host);
          syncHoldHost(host);
          return result;
        };
      }
      if (typeof target.hasPendingHoldQueue !== "function") {
        target.hasPendingHoldQueue = (): boolean => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.hasPendingHoldQueue?.() ?? false;
          } catch {
            return false;
          }
        };
      }
      if (typeof target.getHoldQueueCount !== "function") {
        target.getHoldQueueCount = (): number => {
          try {
            syncFromForeignAccessor();
            return Math.max(0, Math.floor(currentHoldHost?.getHoldQueueCount?.() ?? 0));
          } catch {
            return 0;
          }
        };
      }
      if (typeof target.subscribeHoldQueueChanged !== "function") {
        target.subscribeHoldQueueChanged = (listener: () => void): (() => void) => {
          syncFromForeignAccessor();
          holdListeners.add(listener);
          return () => {
            holdListeners.delete(listener);
          };
        };
      }
      if (typeof target.getTaskArchiveMetadata !== "function") {
        target.getTaskArchiveMetadata = (taskId: string): TaskArchiveMetadata | null => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.getTaskArchiveMetadata?.(taskId) ?? null;
          } catch {
            return null;
          }
        };
      }
      if (typeof target.getSubwaveArchiveCandidates !== "function") {
        target.getSubwaveArchiveCandidates = (scope?: { parentTaskId?: string; worker?: string; limit?: number }): SubwaveArchiveCandidate[] => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.getSubwaveArchiveCandidates?.(scope) ?? [];
          } catch {
            return [];
          }
        };
      }
      if (typeof target.getManagedNodeSnapshot !== "function") {
        target.getManagedNodeSnapshot = (worker?: string): ManagedNodeSnapshot | null => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.getManagedNodeSnapshot?.(worker) ?? null;
          } catch {
            return null;
          }
        };
      }
      if (typeof target.getSelfPhysicalPruneEligibility !== "function") {
        target.getSelfPhysicalPruneEligibility = (worker: string, options?: { ignoreStableWindow?: boolean }): SelfPhysicalPruneEligibility => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.getSelfPhysicalPruneEligibility?.(worker, options) ?? { eligible: false, reason: "unavailable" };
          } catch {
            return { eligible: false, reason: "unavailable" };
          }
        };
      }
      if (typeof target.getBridgeActivityCapabilities !== "function") {
        target.getBridgeActivityCapabilities = (): BridgeActivityCapabilities => {
          try {
            syncFromForeignAccessor();
            return currentHoldHost?.getBridgeActivityCapabilities?.() ?? {
              subwaveArchive: false,
              managedNodeSnapshot: false,
              selfPruneEligibility: false
            };
          } catch {
            return {
              subwaveArchive: false,
              managedNodeSnapshot: false,
              selfPruneEligibility: false
            };
          }
        };
      }
    }

    const originalDispose = target.dispose as (() => void) | undefined;
    const disposeMarker = Symbol.for("pi.intersession.bridge.v1.activityDisposeWrapped");
    if (
      attached &&
      typeof originalDispose === "function" &&
      (target as Record<symbol, unknown>)[disposeMarker] !== true
    ) {
      (target as Record<symbol, unknown>)[disposeMarker] = true;
      let activityDisposed = false;
      target.dispose = () => {
        if (activityDisposed) return;
        activityDisposed = true;
        try {
          originalDispose.call(existing);
        } finally {
          companion.dispose();
        }
      };
    }
    // Always chain hold teardown separately so an older activityDisposeWrapped marker
    // never skips clearing hold-queue listeners / host subscriptions.
    const prevDisposeForHold = target.dispose as (() => void) | undefined;
    if (
      holdAttached &&
      (target as Record<symbol, unknown>)[holdDisposeMarker] !== true
    ) {
      (target as Record<symbol, unknown>)[holdDisposeMarker] = true;
      let holdDisposed = false;
      target.dispose = () => {
        if (holdDisposed) return;
        holdDisposed = true;
        try {
          prevDisposeForHold?.call(existing);
        } finally {
          unsubscribeHoldHost?.();
          unsubscribeHoldHost = undefined;
          currentHoldHost = undefined;
          holdListeners.clear();
          companion.dispose();
        }
      };
    }
    return existing;
  }
  const registry = new BridgeSpiRegistry();
  if (isSpiRecord(existing)) {
    const seedHost =
      typeof existing.getActiveHost === "function"
        ? (existing.getActiveHost() as BridgeHost | undefined)
        : (existing.activeHost as BridgeHost | undefined);
    const seedPolicy =
      typeof existing.getLatestPolicy === "function"
        ? (existing.getLatestPolicy() as ModePolicy | undefined)
        : (existing.latestPolicy as ModePolicy | undefined);
    if (seedHost && typeof seedHost.mountPolicy === "function" && typeof seedHost.dispose === "function") {
      registry.registerBridgeHost(seedHost);
    }
    if (seedPolicy) {
      registry.registerPolicy(seedPolicy);
    }
  }
  g[BRIDGE_SPI_SYMBOL] = registry;
  return registry;
}

export function resetBridgeSpiRegistry(): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[BRIDGE_SPI_SYMBOL];
  if (isSpiRecord(existing) && typeof existing.dispose === "function") {
    try {
      (existing as { dispose: () => void }).dispose();
    } catch {
      // Ignore teardown error on reset.
    }
  }
  delete g[BRIDGE_SPI_SYMBOL];
}
