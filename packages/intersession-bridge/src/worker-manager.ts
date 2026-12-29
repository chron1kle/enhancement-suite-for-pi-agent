import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { JsonAgentSessionEvent, RpcClientOptions, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { parseDurationMs, type AgyProcessRunner, type AgyProcessTreeProber } from "./agy-adapter.ts";
import { isPidAlive } from "./bg-manager.ts";
import { formatWorkerHistorySkeleton } from "./history-format.ts";
import {
  deriveHandbookPath,
  isSchedulingPolicyEligibleProfile,
  readSchedulingPolicyFromDisk,
  writeSchedulingPolicyToDisk,
} from "./schedule-policy-overlay.ts";
import {
  killDescendantProcesses,
  killProcessTreeAsync,
  sampleProcessTree,
} from "./process-probe.ts";
import {
  BackendRegistry,
  classifyCommonError,
  defaultBackendRegistry,
  derivePermissionIntent,
  type BackendAdapterContext,
} from "./backend-registry.ts";
import {
  assertLeafControlToolsAllowed,
  deriveEffectiveCapabilityBook,
  formatCapabilitySummary,
  validateProfileAdmission,
} from "./capability-book.ts";
import {
  extractAssistantTerminalError,
  stripInteractionSummaryTags,
  WorkerLiveTracker,
  ADVISORY_STEER_HEADER,
} from "./live-output.ts";
import type {
  AutoFallbackSuppressionDecision,
  BackendPolicySpec,
  BridgeEvent,
  ErrorRoutingContext,
  ErrorRoutingDecision,
  ErrorRoutingEscalation,
  InPlaceErrorRetryDecision,
  ModePolicy,
  ModelCatalogEntry,
  ModelStrategyProvider,
  ProfilePolicySpec,
  TopologyPolicySpec,
  TurnSettlementContext,
  TurnSettlementDecision,
  TurnSettlementHoldDecision,
  UiNoticePayload,
  HostWorkerSummary,
  OnlineWorkersActivitySnapshot,
  WorkerHealthActiveTool,
  WorkerHealthSnapshot,
  WorkerProcessActivitySnapshot,
  PolicyActionRequest,
  ResidentStatusSnapshot,
  ResolvedSystemPrompt,
  SystemPromptResolveContext,
  TaskArchiveMetadata,
  TaskArchiveSubworkerEntry,
  SubwaveArchiveCandidate,
  ManagedNodeSnapshot,
  SelfPhysicalPruneEligibility,
  BridgeActivityCapabilities,
  WorkerOutputFrame,
  WorkerOutputFrameSource,
  WorkerSessionRotationOptions,
  WorkerSessionRotationResult,
} from "./spi.ts";
import { disposeModePolicy } from "./spi.ts";
import {
  DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS,
  DEFAULT_DEGENERATION_MAX_REPLAYS,
  DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN,
  DEGENERATION_PHYSICAL_MAX_OUTPUT_TOKENS,
  defaultErrorHandlingConfig,
  ErrorAttemptTracker,
  evaluateErrorRules,
  extractHttpStatusCode,
  mergeErrorHandlingLayers,
  testErrorAgainstRules,
  validateErrorHandlingConfig,
  validateErrorRulePatch,
  type ErrorHandlingConfig,
  type ErrorRule,
  type ErrorRuleAction,
  type ErrorRuleEvalContext,
} from "./error-rules.ts";
import {
  DEGENERATION_JUDGE_MAX_TRIGGER_CHARS,
  estimateConservativeTokens,
  staticFallbackVerdict,
  truncateTriggerInput,
  type DegenerationJudgeFn,
  type DegenerationJudgeVerdict,
} from "./degeneration-judge.ts";
import {
  atomicWriteJsonSync,
  isShippedPackageSessionsPath,
  readDiscardLedger,
  removeDiscardLedgerEntries,
  resolvePersistentSessionsRoot,
  sessionGroupDir as runtimeSessionGroupDir,
  upsertDiscardLedgerEntry,
  DEFAULT_DISCARD_GC_GRACE_MS,
  resolveSnapshotPromptPath,
  writeDeterministicPromptCache,
  type DiscardLedgerEntry,
} from "./runtime-profile.ts";
import {
  DEFAULT_THINKING_LEVEL,
  extractSupportedThinkingLevels,
  findCatalogEntry,
  formatCooldownStatusLine,
  formatCooldownStatusLines,
  isPiRpcBackendId,
  ModelPriorityManager,
  modelsMatch,
  PassThroughModelStrategy,
  THINKING_LEVEL_ORDER,
} from "./model-priority.ts";
import {
  correlateToolResults,
  filterHistoryEntries,
  forEachJsonlLine,
  extractMessageOutputTokens,
  formatBytesOrChars,
  formatToolArgSummary,
  historyEntryFromMessage,
  messageText,
  toTimestamp,
  type RpcClientLike,
  type WorkerRuntimeAdapter,
} from "./runtime-adapter.ts";
import {
  getActivePauseClock,
  isGloballyPaused,
  pauseAwareSleep,
  PauseAwareTimer,
  setActivePauseClock,
  STW_PAUSE_FILE_ENV,
  STW_PAUSE_FILE_NAME,
  STW_POLL_INTERVAL_MS,
  type PauseClock,
  type StwPauseController,
} from "./stw-pause.ts";
import {
  STW_STOP_FILE_ENV,
  STW_STOP_FILE_NAME,
  type StwStopController,
} from "./stw-stop.ts";
import type { DelegationStateStore } from "./state.ts";
import { IpcForbiddenError } from "./ipc-server.ts";
import {
  allocateWorkerSession,
  isSameSessionFilePath,
  normalizeSessionPathKey,
  writeSessionMeta,
} from "./session-storage.ts";
import {
  buildTopologySnapshot,
  canControl,
  canObserve,
  computeContextPercent,
  CONTROL_TOOLS,
  depthOf,
  descendants,
  findProfilePolicy,
  formatContextUsage,
  formatWorkerStatus,
  PROXY,
  resolveRootActor,
  topologicalOrder,
  treePrefix,
  type ProxyControlSnapshotInput,
  type TopologyLimits,
} from "./topology.ts";
import { formatStatusTimestamp, type WorkerPanelEntry } from "./tui-panel.ts";
import { parseAskUserTitle } from "./worker-tools.ts";
import { getMessages } from "./i18n/index.ts";
import type {
  AdvisorySteerResult,
  ClassifiedError,
  ContextGuidancePayload,
  DelegationStatusSummary,
  DirectSteerRecord,
  DirectSteerResult,
  ModelCooldownStatus,
  PendingDirectSteerReceipt,
  PendingJob,
  PendingWorkerAsk,
  RootSessionReportNotice,
  SessionReportCategory,
  SessionReportMode,
  SessionReportRecord,
  StoppedWaitingMode,
  StoppedWaitingState,
  TaskAbortedNotice,
  TaskRecord,
  TaskSpec,
  TaskStatus,
  TaskWorkerState,
  IpcAction,
  TopologyNode,
  TopologySnapshot,
  ToolTelemetryBash,
  ToolTelemetryFile,
  TurnSettledNotice,
  TurnToolTelemetry,
  WorkerBackend,
  WorkerBinding,
  WorkerContextUsage,
  WorkerAskNotice,
  WorkerErrorEscalation,
  WorkerErrorNotice,
  WorkerHistoryEntry,
  WorkerHistoryQuery,
  WorkerHistoryResult,
  WorkerLiveSnapshot,
  WorkerModelOption,
  WorkerModelStatus,
  WorkerOfflineReason,
  WorkerStatus,
  WorkerSuspendReason,
  WorkerThinkingLevel,
  WorkerVerificationResult,
} from "./types.ts";

const ANSI_AND_CONTROL_RE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const TOOL_CALL_FRAME_LIMIT = 8192;
const TOOL_RESULT_FRAME_LIMIT = 16384;
export const DEFAULT_LEAF_IDLE_SUSPEND_MS = 180_000;
/** Default `/freeze`-aware watchdog timeout for managed `pi-rpc` `running_tool` execution. */
export const DEFAULT_RUNNING_TOOL_TIMEOUT_MS = 20 * 60 * 1000;
export const MAX_MESSAGE_PREVIEW_LENGTH = 120;

/**
 * Strip ANSI/OSC/control sequences, collapse newlines and whitespace runs into single spaces,
 * and truncate cleanly to <= 120 characters without splitting UTF-16 surrogate pairs.
 */
export function sanitizeMessagePreview(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(ANSI_AND_CONTROL_RE, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_MESSAGE_PREVIEW_LENGTH) return cleaned;
  let headEnd = MAX_MESSAGE_PREVIEW_LENGTH - 1;
  const lastCode = cleaned.charCodeAt(headEnd - 1);
  if (headEnd > 0 && lastCode >= 0xd800 && lastCode <= 0xdbff) {
    headEnd -= 1;
  }
  return `${cleaned.slice(0, headEnd)}…`;
}

function signatureOfOnlineActivity(snapshot: OnlineWorkersActivitySnapshot): string {
  return `${snapshot.hasNonIdleOnlineWorkers ? 1 : 0}|${snapshot.onlineWorkerCount}|${[...snapshot.nonIdleWorkers].sort().join(",")}`;
}

function resolveLeafIdleSuspendMs(value?: number): number {
  if (value === undefined) return DEFAULT_LEAF_IDLE_SUSPEND_MS;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function cleanWorkerOutputText(value: string): string {
  return stripInteractionSummaryTags(value.replace(ANSI_AND_CONTROL_RE, ""));
}

function extractToolCallText(args: unknown): string {
  if (typeof args === "string") return args;
  if (args === undefined || args === null) return "";
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
}

function truncateToolCallText(text: string, limit: number = TOOL_CALL_FRAME_LIMIT): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const marker = "...[truncated]";
  if (limit <= marker.length) return marker.slice(0, limit);
  return `${text.slice(0, limit - marker.length)}${marker}`;
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    const parts: string[] = [];
    for (const item of result) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
      }
    }
    return parts.join("\n");
  }
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content)) return extractToolResultText(record.content);
  }
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result) ?? "";
  } catch {
    return String(result);
  }
}

function truncateToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_FRAME_LIMIT) return text;
  const marker = `\n...[truncated ${text.length - TOOL_RESULT_FRAME_LIMIT} chars]...\n`;
  const budget = TOOL_RESULT_FRAME_LIMIT - marker.length;
  const headLen = Math.ceil(budget / 2);
  const tailLen = budget - headLen;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

export const TERMINAL_STATUSES = new Set<TaskStatus>([
  "SETTLED",
  "BLOCKED",
  "NEED_DECISION",
  "FAILED",
  "ABORTED",
]);

/** Worker statuses that accrue the accumulated-work timer (timer W). */
export const ACTIVE_WORK_STATUSES = new Set<WorkerStatus>([
  "starting",
  "waiting_llm",
  "running_tool",
  "pending_idle",
  "waiting_ask_tool",
]);

/** Worker statuses that represent active in-flight execution streams (excludes pending_idle / waiting_ask_tool). */
const EXECUTING_STREAM_STATUSES = new Set<WorkerStatus>([
  "starting",
  "waiting_llm",
  "running_tool",
]);

export function isActiveWorkStatus(status: WorkerStatus | undefined): boolean {
  return status !== undefined && ACTIVE_WORK_STATUSES.has(status);
}

const MAX_THINKING_DOWNGRADE_RETRIES = 3;
const DEFAULT_PHYSICAL_PRUNE_TIMEOUT_MS = 60_000;
/** Maximum consecutive physical-prune failures before disarming until the next self-context-fold. */
export const MAX_PHYSICAL_PRUNE_RETRIES = 3;
/** Per-attempt backoff before retrying a failed physical prune (index 0 keeps the first retry immediate). */
export const PHYSICAL_PRUNE_RETRY_BACKOFF_MS = [0, 30_000] as const;
/** Default detour probe-back delay and post-probe-back observation window (5 minutes each). */
export const DEFAULT_DETOUR_PROBE_BACK_MS = 300_000;
export const DETOUR_OBSERVATION_WINDOW_MS = 300_000;
/** Maximum settlement holds per worker turn before the error is delivered normally. */
export const DEFAULT_SETTLEMENT_HOLD_MAX_ATTEMPTS = 2;
/** Deadlock fallback timeout for resident-deferred errors (3 minutes). */
export const DEFAULT_DEFER_ERROR_TIMEOUT_MS = 180_000;
/** Default exponential backoff for resident supervisor recovery. */
export const DEFAULT_RESIDENT_BACKOFF_MS = [2_000, 6_000, 15_000] as const;
export const DEFAULT_RESIDENT_EARLY_CRASH_THRESHOLD_MS = 5_000;
export const DEFAULT_RESIDENT_CORRUPT_HANDSHAKE_FAILURE_THRESHOLD = 2;
export const DEFAULT_RESIDENT_CIRCUIT_WINDOW_MS = 300_000;
export const DEFAULT_RESIDENT_CIRCUIT_MAX_FAILURES = 3;
export const DEFAULT_RESIDENT_CIRCUIT_COOLDOWN_MS = 300_000;

/**
 * Generous default budget for initial worker startup / get_state handshake.
 * Decoupled from `probeTimeoutMs` (runtime control probes) and from `agyTimeout`
 * (backend command duration), because a fresh RPC child cold start can take tens
 * of seconds while extension hosts and MCP servers initialize.
 */
export const DEFAULT_STARTUP_HANDSHAKE_TIMEOUT_MS = 90_000;
/** Per-attempt get_state wait; upstream RpcClient.send() hardcodes a 30s timer. */
const STARTUP_HANDSHAKE_ATTEMPT_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_HANDSHAKE_RETRY_DELAY_MS = 250;
const DEFAULT_RESIDENT_RESUME_RETRY_DELAY_MS = 2_000;
const DEFAULT_RESIDENT_RESUME_MAX_ATTEMPTS = 2;
/** Capacity cap for the in-memory delivered-ask dedupe set (oldest entries evicted first). */
export const MAX_SYNC_DELIVERED_ASKS = 256;
/** Locate the sibling enhanced-tree prune CLI matching the current build stage. */
export function findDefaultPruneCliPath(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  const stage = basename(dir);
  const candidates: string[] = [];
  if (stage === "dist" || stage === "dist-dev") {
    // Prefer the isomorphic build stage (dist -> dist, dist-dev -> dist-dev).
    candidates.push(resolvePath(dir, `../../enhanced-tree/${stage}/prune-cli.js`));
  }
  candidates.push(
    resolvePath(dir, "../../enhanced-tree/dist/prune-cli.js"),
    resolvePath(dir, "../../enhanced-tree/dist-dev/prune-cli.js"),
    resolvePath(dir, "../../enhanced-tree/src/prune-cli.ts"),
  );
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

const DEFAULT_PRUNE_CLI_PATH = findDefaultPruneCliPath();

export type {
  TaskAbortedNotice,
  WorkerErrorEscalation,
  WorkerErrorNotice,
} from "./types.ts";

export const VALID_THINKING_LEVELS = new Set<WorkerThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type { RpcClientLike } from "./runtime-adapter.ts";
export { formatContextUsage } from "./topology.ts";

export interface BindWorkerOptions {
  name: string;
  cwd: string;
  cliPath?: string;
  profileDir?: string;
  sessionFile?: string;
  remoteSessionId?: string;
  tools?: string[];
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  desiredThinkingLevel?: WorkerThinkingLevel;
  pinnedThinkingLevel?: boolean;
  preferredModel?: string;
  fallbackFrom?: string;
  pinnedModel?: boolean;
  parent?: string;
  backend?: WorkerBackend;
  profile?: string;
  observeScope?: "subtree" | "all";
  observeTargets?: string[];
  timeout?: string;
  /** Optional explicit override for the initial startup / get_state handshake budget (ms). */
  startupHandshakeTimeoutMs?: number;
  caller?: string;
  /** Preserves the original creating actor on transparent auto-wake / resume. */
  createdBy?: string;
  parentSessionId?: string;
  parentSessionFile?: string;
}

export interface ManagerOptions {
  profileDir: string;
  cliPath: string;
  defaultTools: string[];
  allowedWorkerTools: string[];
  backend?: WorkerBackend;
  profile?: string;
  probeTimeoutMs?: number;
  /** Total budget (ms) for initial RPC child startup / get_state handshake. Defaults to 90_000ms. */
  startupHandshakeTimeoutMs?: number;
  /** Delay (ms) between cold-start get_state retries within the handshake budget. */
  startupHandshakeRetryDelayMs?: number;
  /** Backoff (ms) before retrying a cold-start handshake failure for a resident node. */
  residentResumeRetryDelayMs?: number;
  /** Maximum attempts for resident cold-start handshake (default 2: initial + 1 retry). */
  residentResumeMaxAttempts?: number;
  backendRegistry?: BackendRegistry;
  modelPriority?: ModelStrategyProvider;
  topology?: TopologyPolicySpec;
  backendPolicies?: Record<string, BackendPolicySpec>;
  policyConfigPath?: string;
  createClient?: (options: RpcClientOptions) => RpcClientLike;
  createAdapter?: (
    options: RpcClientOptions,
    workerName: string,
    backend?: WorkerBackend,
  ) => WorkerRuntimeAdapter;
  agyBin?: string;
  agyTimeout?: string;
  agySandbox?: boolean;
  agySpillDir?: string;
  agyRunner?: AgyProcessRunner;
  agyProbeProcessTree?: AgyProcessTreeProber;
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
  /** Deadlock fallback timeout (ms) for errors deferred to an online resident. Defaults to 180_000ms. */
  deferErrorTimeoutMs?: number;
  /** M10.3.1: optional stateless semantic judge for Stage-2 implicit degeneration arbitration. */
  degenerationJudge?: DegenerationJudgeFn;
  /** M10.3.1: generic configured model spec (`provider/modelId`) for the degeneration judge. */
  degenerationJudgeModel?: string;
  /** M10.3.1: hard timeout (ms) for each stateless degeneration judge call. Defaults to 8_000ms. */
  degenerationJudgeTimeoutMs?: number;
  /** M10.3.1: max consecutive implicit-degeneration replays per task. Defaults to 2. */
  degenerationMaxReplays?: number;
  /** Backoff schedule (ms) for resident supervisor automatic recovery. Defaults to [2_000, 6_000, 15_000]. */
  residentSupervisorBackoffMs?: readonly number[];
  /** Resident crash within this window after a successful handshake marks the session corrupt (default 5_000ms). */
  residentEarlyCrashThresholdMs?: number;
  /** Consecutive handshake failures against the same non-empty session file before rebirth (default 2). */
  residentCorruptHandshakeFailureThreshold?: number;
  /** Hard timeout (ms) for a silent t1 housekeeping wake before abort. Defaults to 90_000ms. */
  housekeepingTimeoutMs?: number;
  /** M10.8 Track 2b: minimum stable pending_idle quiet window before self physical-prune (ms). */
  selfPhysicalPruneStableMs?: number;
  /** M10.8 Track 3: context token high-water mark that triggers automatic shadow housekeeping (default 180_000). */
  shadowHousekeepingCtxThreshold?: number;
  /** M10.8 Track 3: minimum unarchived terminal child tasks that triggers shadow housekeeping (default 3). */
  shadowHousekeepingSubtaskThreshold?: number;
  /** M10.8 Track 3: cooldown window for shadow housekeeping dedupe (default 300_000ms). */
  shadowHousekeepingCooldownMs?: number;
  /** Sliding window (ms) counting automatic resident recovery failures (default 300_000ms). */
  residentCircuitWindowMs?: number;
  /** Automatic recovery failures inside the window before circuit-open (default 3). */
  residentCircuitMaxFailures?: number;
  /** Circuit-open cooldown (ms) before one lazy re-probe (default 300_000ms). */
  residentCircuitCooldownMs?: number;
  /** Optional clock override for deterministic supervisor timing. */
  now?: () => number;
  onTurnSettled?: (notice: TurnSettledNotice) => unknown;
  onWorkerError?: (notice: WorkerErrorNotice) => unknown;
  /** Optional generic UI notice sink used by the supervisor for deduplicated circuit alerts. */
  emitUiNotice?: (notice: UiNoticePayload) => unknown;
  onWorkerAsk?: (notice: WorkerAskNotice) => unknown;
  /** Deliver an advisory_steer message to the root session proxy (e.g. pi.sendMessage followUp). */
  onRootAdvisory?: (notice: RootAdvisoryNotice) => boolean | void | Promise<boolean | void>;
  /** Generic host-side UI notice sink invoked by the `ui_notice` IPC action. */
  onUiNotice?: (notice: UiNoticePayload) => { delivered: boolean; deduplicated?: boolean; reason?: string };
  /** Alert-mode session report to the root session (wakes the root turn). */
  onRootSessionReport?: (notice: RootSessionReportNotice) => boolean | void | Promise<boolean | void>;
  /** Optional policy-level bridge event observer (also supplied by ModePolicy.onBridgeEvent). */
  onBridgeEvent?: (event: BridgeEvent) => unknown;
  onParentNotice?: (
    parent: string,
    text: string,
    kind: "settled" | "error" | "ask" | "abort",
  ) => boolean | void | Promise<boolean | void>;
  onTaskAborted?: (notice: TaskAbortedNotice) => unknown;
  maxDepth?: number;
  maxTotalWorkers?: number;
  /** Pure complete-idle auto-suspend delay for non-resident leaf nodes (ms; <=0 or non-finite disables). */
  leafIdleSuspendMs?: number;
  /** Watchdog timeout (ms) for a single managed pi-rpc `running_tool` turn (default 20m; <=0 disables). */
  runningToolTimeoutMs?: number;
  /** Optional DI override for descendant tool-subtree termination on abort/tool-timeout. */
  killToolSubtree?: (pid: number, workerName: string) => Promise<{ killedPids: number[]; probeOk: boolean }>;
  /** Optional DI override for full worker process-tree termination during stopWorker(). */
  killProcessTree?: (pid: number, workerName: string) => Promise<void>;
  /** Path to enhanced-tree prune CLI (`prune-cli.js` / `prune-cli.ts`) for idle physical pruning. */
  pruneCliPath?: string;
  /** Optional custom physical prune runner override (primarily for tests). */
  physicalPruneRunner?: (
    sessionFile: string,
    worker: string,
  ) => Promise<{ ok: boolean; prunedEntries?: number; error?: string }>;
  /** Test-only escape hatch: allow proxy to bind leaf workers directly. Production keeps this false. */
  allowRootLeafWorkers?: boolean;
  profileTools?: Record<string, string[]>;
  sessionsRoot?: string;
  ipcUrl?: string;
  parentSessionId?: string;
  parentSessionFile?: string;
}

function getSoftStopDirective(): string {
  return getMessages().worker.softStopDirective;
}

export interface StopRequestResult {
  mode: StoppedWaitingMode;
  stopped: string[];
  queuedForUnfreeze: string[];
  agyPendingNaturalEnd: string[];
  agyAbortedForResume: string[];
  skipped: string[];
}

export interface ClearStopResult {
  cleared: string[];
}

export interface WorkerManagerOptions extends ManagerOptions {}

interface DeferredErrorRecord {
  worker: string;
  taskId?: string;
  errorMessage: string;
  classifiedError?: ClassifiedError;
  reason?: string;
  marker?: string;
  model?: string;
  resident?: string;
  at: number;
  dedupeKey: string;
  timer: PauseAwareTimer;
  timeoutMs: number;
  cooldownPayload: Record<string, unknown>;
  suppressionPayload: Record<string, unknown>;
  tailLines: string[];
}

/** In-flight silent t1 settlement housekeeping turn (no TaskRecord, no SETTLED echo). */
interface HousekeepingWorkerState {
  caller: string;
  startedAt: number;
  outcome?: "settled" | "error" | "timeout";
  abortAwaitingSettle?: boolean;
  abortSettled?: boolean;
  abortFallbackFired?: boolean;
  /** M10.8 Track 3: zero-echo shadow housekeeping shot. */
  shadow?: boolean;
  clearTimer: () => void;
  clearFallbackTimer?: () => void;
}

/** Single-slot task queued behind a running housekeeping turn until prune completes. */
interface QueuedHousekeepingTask {
  record: TaskRecord;
  spec: TaskSpec;
  pendingSteers: string[];
}

interface ResidentSupervisorState {
  worker: string;
  backoffIndex: number;
  recoveryTimer?: PauseAwareTimer;
  circuitOpen: boolean;
  circuitOpenedAt: number;
  circuitNoticeKey?: string;
  lazyEnsureTimer?: PauseAwareTimer;
  failureTimestamps: number[];
  handshakeFailures: Map<string, { count: number; lastAt: number }>;
  lastHandshakeAt: number;
  downtimeSince?: number;
  lastRecoveryMode?: "initial" | "resumed" | "corrupt_reinit" | "manual_reset";
  lastDowntimeMs?: number;
}

/** Frozen snapshot paths supplied by the host for child-worker binding. */
export interface WorkerRuntimePaths {
  procDir?: string;
  policySnapshotDir?: string;
  agyPromptsDir?: string;
  policyConfigPath?: string;
  systemPromptPath?: string;
  firstTurnPromptPath?: string;
}

export interface RootAdvisoryNotice {
  caller: string;
  header: string;
  message: string;
  text: string;
  urgent: boolean;
  at: number;
}

interface DetourState {
  originalModel?: string;
  detourModel?: string;
  lastDetourModel?: string;
  reason?: string;
  marker?: string;
  probeBackAfterMs: number;
  probeBackPending?: boolean;
  observationPendingStart?: boolean;
  observationStartedAt?: number;
  observationWindowMs: number;
  excludedModels: Set<string>;
}

interface InspectionCheckpoint {
  checkedAt: number;
  status: WorkerStatus;
  rpcStatus: string;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  messageCount?: number;
  tailSignature: string;
  stateUpdatedAt: number;
}

interface FinalAssistantObserved {
  text: string;
  timestamp: number;
  key: string;
  error?: string;
  stopReason?: string;
  /** Per-message (last-hop) tool call count from this assistant message's content blocks. */
  lastHopToolCallCount: number;
  /** True when this assistant message contains a non-empty thinking block. */
  lastHopHasThinking: boolean;
  /** Per-message (last-hop) output tokens (positive usage.output or conservative text estimate). */
  lastHopOutputTokens: number;
}

interface PendingToolCall {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

interface PendingBashCall {
  command: string;
  startedAt: number;
}

interface MutableTelemetry extends TurnToolTelemetry {
  pendingBash: Map<string, PendingBashCall>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BLOCKING_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const BG_TOOL_NAMES = new Set(["bg_run", "bg_status", "bg_stop"]);
/** IPC actions that can mutate store/worker state (blocked during an in-place reload). */
const IPC_WRITE_ACTIONS = new Set<IpcAction>([
  "bind",
  "unbind",
  "model",
  "delegate",
  "steer",
  "abort",
  "answer",
  "advisory_steer",
  "context_guidance",
  "session_report",
]);

/** IpcActions that can start a new LLM turn or child process; all others bypass the pause gate. */
const IPC_PAUSE_GATED_ACTIONS = new Set<IpcAction>([
  "bind",
  "model",
  "delegate",
  "steer",
  "advisory_steer",
  "context_guidance",
]);

const PARENT_ALERT_COOLDOWN_MS = 60_000;
const PARENT_ALERT_MAX_PER_TASK = 5;
const RESIDENT_MEMO_COOLDOWN_MS = 5_000;
const RESIDENT_ALERT_COOLDOWN_MS = 30_000;
const RESIDENT_ALERT_MAX_PER_TASK = 10;
const RECENT_SESSION_REPORT_LIMIT = 8;

/**
 * Context governance tools that a managed pi-rpc node must retain even when a caller
 * supplies an explicit `tools` whitelist, provided the profile/policy authorizes them.
 */
const CONTEXT_GOVERNANCE_TOOLS = [
  "compact_prepare",
  "compact_commit",
  "phase_transition",
  "memory_query",
] as const;

const TOOL_ALIASES: Record<string, string> = {
  bash: "bash",
  shell: "bash",
  powershell: "powershell",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "find",
  find: "find",
  ls: "ls",
  list: "ls",
  codemode: "codemode",
  tool_search: "tool_search",
  list_mcp_resources: "list_mcp_resources",
  list_mcp_resource_templates: "list_mcp_resource_templates",
  read_mcp_resource: "read_mcp_resource",
  ask_user: "ask_user",
  bg_run: "bg_run",
  bg_status: "bg_status",
  bg_stop: "bg_stop",
  worker_bind: "worker_bind",
  worker_unbind: "worker_unbind",
  worker_model: "worker_model",
  delegate_task: "delegate_task",
  task_status: "task_status",
  task_steer: "task_steer",
  task_abort: "task_abort",
  worker_history: "worker_history",
  worker_answer: "worker_answer",
  advisory_steer: "advisory_steer",
  context_guidance: "context_guidance",
  compact_prepare: "compact_prepare",
  compact_commit: "compact_commit",
};

// Pi registers MCP tools as mcp__<server>__<tool> (non-[A-Za-z0-9_] chars sanitized to '_').
// Require non-empty [A-Za-z0-9_] segments containing at least one alphanumeric char so malformed
// forms like "mcp__", "mcp__srv", "mcp__srv__", or "mcp____tool" are rejected.
const MCP_EXACT_TOOL_NAME_RE =
  /^mcp__(?=[A-Za-z0-9_]*[A-Za-z0-9])[A-Za-z0-9_]+__(?=[A-Za-z0-9_]*[A-Za-z0-9])[A-Za-z0-9_]+$/;
// Server-scoped prefix wildcard matching Pi's createToolNameMatcher (e.g. mcp__srv__* or mcp__srv__read_*);
// blanket mcp__* without a server boundary is intentionally rejected.
const MCP_PREFIX_WILDCARD_RE =
  /^mcp__(?=[A-Za-z0-9_]*[A-Za-z0-9])[A-Za-z0-9_]+__[A-Za-z0-9_]*\*$/;
// Generic legal tool-name shape for custom extension tools declared by a policy allowlist.
// Kept deliberately conservative: must start with a letter, then only ASCII letters/digits/_-.
const GENERIC_TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

function normalizeToolToken(raw: string, genericAllowed?: ReadonlySet<string>): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const alias = TOOL_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  // Preserve exact casing for MCP tool names because Pi's toolNameMatcher is case-sensitive.
  if (MCP_EXACT_TOOL_NAME_RE.test(trimmed) || MCP_PREFIX_WILDCARD_RE.test(trimmed)) {
    return trimmed;
  }
  // A policy-declared custom extension tool passes through verbatim only when it is a
  // syntactically legal name AND explicitly present in the caller's raw allowlist.
  // Exact casing is preserved; no allowlist means arbitrary custom names are rejected.
  if (genericAllowed?.has(trimmed) && GENERIC_TOOL_NAME_RE.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function isToolAuthorizedByAllowlist(
  name: string,
  allowedSet: ReadonlySet<string>,
  allowedMcpPrefixes: readonly string[],
): boolean {
  if (allowedSet.has(name)) return true;
  if (!name.startsWith("mcp__") || allowedMcpPrefixes.length === 0) return false;
  return allowedMcpPrefixes.some((prefix) => name.startsWith(prefix));
}

function findProfileTools(
  profile: string,
  profilePolicy?: ProfilePolicySpec,
  profileToolsMap?: Record<string, string[]>,
  fallbackMap?: Record<string, string[]>,
): string[] | undefined {
  if (profilePolicy?.tools) return profilePolicy.tools;
  const lookup = (map?: Record<string, string[]>): string[] | undefined => {
    if (!map) return undefined;
    if (map[profile]) return map[profile];
    const lower = profile.trim().toLowerCase();
    if (!lower) return undefined;
    if (map[lower]) return map[lower];
    for (const [k, tools] of Object.entries(map)) {
      if (k.trim().toLowerCase() === lower) return tools;
    }
    return undefined;
  };
  return lookup(profileToolsMap) ?? lookup(fallbackMap);
}

/**
 * Normalize requested tools against built-in aliases and valid Pi MCP tool names (`mcp__*`),
 * preserving exact case for MCP names and enforcing strict membership against `allowed` when provided.
 */
export function normalizeTools(tools: string[], allowed?: string[]): string[] {
  // Raw allowlist (trimmed, exact case) is used to authorize policy-declared custom
  // extension tools that are not in TOOL_ALIASES and are not mcp__* names.
  const rawAllowedSet = allowed
    ? new Set(allowed.map((token) => token.trim()).filter(Boolean))
    : undefined;
  let allowedSet: Set<string> | undefined;
  let allowedMcpPrefixes: string[] = [];
  if (allowed) {
    allowedSet = new Set<string>();
    const prefixes: string[] = [];
    for (const rawAllowed of allowed) {
      const normalizedAllowed = normalizeToolToken(rawAllowed, rawAllowedSet);
      if (!normalizedAllowed) continue;
      allowedSet.add(normalizedAllowed);
      if (MCP_PREFIX_WILDCARD_RE.test(normalizedAllowed)) {
        prefixes.push(normalizedAllowed.slice(0, -1));
      }
    }
    allowedMcpPrefixes = prefixes;
  }

  const normalized: string[] = [];
  for (const raw of tools) {
    const name = normalizeToolToken(raw, rawAllowedSet);
    if (!name || normalized.includes(name)) continue;
    if (allowedSet && !isToolAuthorizedByAllowlist(name, allowedSet, allowedMcpPrefixes)) {
      continue;
    }
    normalized.push(name);
  }
  return normalized;
}

/** True when a profile represents a leaf role subject to one-way `-web -> -studio` normalization. */
function isLeafWebNormalizedProfile(
  profile: string | undefined,
  profilePolicy?: ProfilePolicySpec,
): boolean {
  if (profilePolicy?.isolatedModelChain === true) return false;
  const key = profile?.trim().toLowerCase() ?? "";
  if (key === "worker" || key === "read-only") return true;
  if (profilePolicy) {
    return !(
      profilePolicy.canSpawnChildren ||
      profilePolicy.resident ||
      profilePolicy.controlPlane
    );
  }
  return false;
}

/**
 * Normalize `*-web` models to their paired `*-studio` replacement for leaf profiles
 * (`worker` / `read-only` or non-spawning, non-resident, non-control-plane profiles).
 * Non-leaf profiles and `agy/`-prefixed models are returned unchanged.
 */
export function normalizeLeafWebModel(
  model: string | undefined,
  profile?: string,
  profilePolicy?: ProfilePolicySpec,
  pairs?: Readonly<Record<string, string>>,
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith("agy/")) return trimmed;
  if (!isLeafWebNormalizedProfile(profile, profilePolicy)) return trimmed;
  if (pairs) {
    const lower = trimmed.toLowerCase();
    for (const [k, v] of Object.entries(pairs)) {
      if (k.trim().toLowerCase() === lower && v.trim().toLowerCase().endsWith("-studio")) {
        return v.trim();
      }
    }
  }
  if (trimmed.toLowerCase().endsWith("-web")) {
    return `${trimmed.slice(0, -4)}-studio`;
  }
  return trimmed;
}

/**
 * True when `model` has a paired `-studio` replacement under `webToStudioPairs` or the
 * one-way `-web -> -studio` naming rule. Generic policy-driven check (zero private literals);
 * used only to allow explicit manual `worker_model(action="set")` switches to paired `*-web`.
 */
export function hasPairedStudioWebModel(
  model: string | undefined,
  pairs?: Readonly<Record<string, string>>,
): boolean {
  const trimmed = model?.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith("agy/")) return false;
  const baseLower = trimmed.toLowerCase();
  if (pairs) {
    for (const [webKey, studioVal] of Object.entries(pairs)) {
      if (webKey.trim().toLowerCase() === baseLower) {
        return typeof studioVal === "string" && studioVal.trim().toLowerCase().endsWith("-studio");
      }
    }
  }
  return baseLower.endsWith("-web");
}

export function parseModelSpec(
  raw?: string,
  normalizeModelId?: (model?: string) => string | undefined,
): {
  modelPattern?: string;
  thinkingLevel?: WorkerThinkingLevel;
} {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  const normalized = (normalizeModelId ? normalizeModelId(trimmed) : undefined)?.trim() || trimmed;
  const colonIdx = normalized.lastIndexOf(":");
  if (colonIdx > 0) {
    const suffix = normalized.slice(colonIdx + 1).toLowerCase() as WorkerThinkingLevel;
    if (VALID_THINKING_LEVELS.has(suffix)) {
      const base = normalized.slice(0, colonIdx);
      return {
        modelPattern: (normalizeModelId ? normalizeModelId(base) : undefined)?.trim() || base,
        thinkingLevel: suffix,
      };
    }
  }
  return { modelPattern: normalized };
}

/**
 * Resolve an existing working directory, falling back to the first valid anchor when
 * a persisted worktree/path was deleted. Prevents Windows `spawn node ENOENT`.
 */
export function resolveSafeWorkerCwd(
  cwd: string | undefined,
  ...fallbacks: Array<string | undefined>
): string | undefined {
  for (const candidate of [cwd, ...fallbacks]) {
    if (!candidate || typeof candidate !== "string") continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Ignore inaccessible paths.
    }
  }
  return undefined;
}

/**
 * Build the `bind()` options used to resume a persisted worker binding. A pinned historical
 * binding forwards its explicit thinking level; an unpinned binding omits `thinkingLevel` and
 * historical `desiredThinkingLevel` so bind() recomputes the target model's default level.
 */
export function buildResumeBindOptions(binding: WorkerBinding): BindWorkerOptions {
  return {
    name: binding.name,
    // P2-18: preserve the original cwd so bind() performs a single, noticed fallback.
    cwd: binding.cwd,
    cliPath: binding.cliPath,
    profileDir: binding.profileDir,
    ...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
    ...(binding.remoteSessionId ? { remoteSessionId: binding.remoteSessionId } : {}),
    tools: binding.tools,
    model: binding.model,
    ...(binding.pinnedThinkingLevel === true
      ? {
          thinkingLevel: binding.thinkingLevel,
          ...(binding.desiredThinkingLevel
            ? { desiredThinkingLevel: binding.desiredThinkingLevel }
            : {}),
          pinnedThinkingLevel: true,
        }
      : { pinnedThinkingLevel: false }),
    ...(binding.timeout ? { timeout: binding.timeout } : {}),
    ...(binding.preferredModel ? { preferredModel: binding.preferredModel } : {}),
    ...(binding.fallbackFrom ? { fallbackFrom: binding.fallbackFrom } : {}),
    pinnedModel: binding.pinnedModel ?? false,
    ...(binding.parent ? { parent: binding.parent } : {}),
    ...(binding.backend ? { backend: binding.backend } : {}),
    ...(binding.profile ? { profile: binding.profile } : {}),
    ...(binding.observeScope ? { observeScope: binding.observeScope } : {}),
    ...(binding.observeTargets ? { observeTargets: binding.observeTargets } : {}),
  };
}

function formatRpcModel(model: unknown): string | undefined {
  if (!isRecord(model)) return undefined;
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id = typeof model.id === "string" ? model.id : "";
  if (provider && id) return `${provider}/${id}`;
  return id || undefined;
}

function extractContextWindow(model: unknown): number | undefined {
  if (!isRecord(model)) return undefined;
  const cw = model.contextWindow;
  if (typeof cw === "number" && Number.isFinite(cw) && cw > 0) return Math.round(cw);
  return undefined;
}

export function extractUsageTokens(message: unknown): number | undefined {
  if (!isRecord(message) || !isRecord(message.usage)) return undefined;
  const usage = message.usage;
  const num = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  const input = num(usage.input);
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  const output = num(usage.output);
  const partsSum = input + cacheRead + cacheWrite + output;

  // Cache accounting differs by provider: some report `input` already including cached
  // tokens with cacheRead/cacheWrite as a breakdown, while others report them separately.
  // Align with self-compaction's extractRealUsageTokens: when `totalTokens` is present
  // and plausible (within 0.5x..1.5x of partsSum, or parts are missing), trust it as the
  // authoritative prompt+completion count; otherwise fall back to partsSum.
  const reported = num(usage.totalTokens);
  if (
    reported > 0 &&
    (partsSum === 0 || (reported >= partsSum * 0.5 && reported <= partsSum * 1.5))
  ) {
    return Math.round(reported);
  }
  return partsSum > 0 ? Math.round(partsSum) : undefined;
}

function estimateMessageChars(
  message: unknown,
  options: { includeErrorMessage?: boolean } = {},
): number {
  if (typeof message === "string") return message.length;
  if (!isRecord(message)) return 0;
  let chars = 0;
  if (typeof message.content === "string") {
    chars += message.content.length;
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === "string") {
        chars += part.length;
      } else if (isRecord(part)) {
        if (typeof part.text === "string") chars += part.text.length;
        if (typeof part.thinking === "string") chars += part.thinking.length;
        if (typeof part.output === "string") chars += part.output.length;
        if (part.arguments !== undefined) {
          try {
            chars += JSON.stringify(part.arguments).length;
          } catch {
            // Ignore unserializable arguments.
          }
        }
      }
    }
  }
  if (typeof message.command === "string") chars += message.command.length;
  if (options.includeErrorMessage !== false && typeof message.errorMessage === "string") {
    chars += message.errorMessage.length;
  }
  return chars;
}

export function estimateTokensFromMessages(messages: unknown[]): number {
  let total = 0;
  for (const msg of messages) {
    const chars = estimateMessageChars(msg);
    if (chars > 0) total += Math.ceil(chars / 4) + 4;
  }
  return total;
}

function buildContextUsage(
  usedTokens: number,
  contextWindow: number | undefined,
  estimated: boolean,
  updatedAt = Date.now(),
): WorkerContextUsage {
  const clamped = Math.max(0, Math.round(usedTokens));
  const validWindow =
    contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.round(contextWindow)
      : undefined;
  const percent = computeContextPercent(clamped, validWindow);
  return {
    usedTokens: clamped,
    ...(validWindow ? { contextWindow: validWindow } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(estimated ? { estimated: true } : {}),
    updatedAt,
  };
}

function findLatestTurnAssistant(messages: unknown[]): {
  text: string;
  error?: string;
  stopReason?: string;
  timestamp?: number;
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isRecord(msg)) continue;
    if (msg.role === "user") break;
    if (msg.role === "assistant") {
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      const error =
        stopReason === "error"
          ? typeof msg.errorMessage === "string" && msg.errorMessage.trim()
            ? msg.errorMessage.trim()
            : "Unknown provider/HTTP error"
          : undefined;
      return {
        text: messageText(msg),
        ...(error ? { error } : {}),
        ...(stopReason ? { stopReason } : {}),
        timestamp: toTimestamp(msg.timestamp),
      };
    }
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isRecord(msg) || msg.role !== "assistant") continue;
    const text = messageText(msg);
    if (text) return { text, timestamp: toTimestamp(msg.timestamp) };
  }

  return { text: "" };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (${ms}ms)`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (timer) clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Upstream RpcClient sends time out with this message; local deadline wraps use the same vocabulary. */
function isStartupHandshakeTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout waiting for response to get_state|startup getstate timeout/i.test(message);
}

function formatContextGuidanceBlock(
  caller: string,
  payload: ContextGuidancePayload,
): string | undefined {
  const parts: string[] = [];
  const m = getMessages().worker.contextGuidance;
  if (payload.disposable?.trim()) parts.push(m.disposable(payload.disposable.trim()));
  if (payload.retain?.trim()) parts.push(m.retain(payload.retain.trim()));
  if (payload.note?.trim()) parts.push(m.note(payload.note.trim()));
  if (parts.length === 0) return undefined;
  return [
    `[Advisory Context Guidance from ${caller}]`,
    m.disclaimer,
    ...parts,
  ].join("\n");
}

function buildTaskPrompt(task: TaskRecord): string {
  const m = getMessages().worker.taskPrompt;
  const lines = [
    `[Task #${task.taskId}] ${task.spec.goal}`,
    "",
    m.goal(task.spec.goal),
    m.scope(task.spec.scope ?? m.noScope),
    m.constraints(task.spec.constraints?.length ? task.spec.constraints.join("；") : m.noConstraints),
    m.acceptance(task.spec.acceptance.join("；")),
  ];

  if (task.spec.taskKind) {
    lines.splice(2, 0, m.taskKind(task.spec.taskKind));
  }
  if (task.spec.unitRationale?.trim()) {
    lines.splice(task.spec.taskKind ? 3 : 2, 0, m.unitRationale(task.spec.unitRationale.trim()));
  }

  if (task.spec.artifactPath) {
    lines.push(m.artifactPath(task.spec.artifactPath));
  }

  if (task.spec.contextGuidance) {
    const guidance = task.spec.contextGuidance;
    const gLines = formatContextGuidanceBlock(task.spec.replyTo ?? "parent", guidance);
    if (gLines) {
      lines.push("", gLines);
    }
  }

  lines.push(m.workStyle, m.finalReply);

  return lines.join("\n");
}

function newTelemetry(): MutableTelemetry {
  return {
    files: [],
    bash: [],
    tools: [],
    finishedAt: Date.now(),
    pendingBash: new Map(),
  };
}

function stringRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function pathsFromPatch(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\*\s*(?:Update|Add|Delete|Create)?\s*File:\s*(.+?)\s*$/i);
    if (match?.[1]) paths.push(match[1].trim());
  }
  return paths;
}

function filePathsFromArgs(toolName: string, args: unknown): Array<{ path: string; action: ToolTelemetryFile["action"] }> {
  if (toolName !== "edit" && toolName !== "write") return [];
  const record = stringRecord(args);
  const candidates: string[] = [];
  for (const key of ["path", "file_path", "filePath", "target_file", "filename"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) candidates.push(value.trim());
  }
  for (const key of ["patch", "diff"]) {
    const value = record[key];
    if (typeof value === "string") candidates.push(...pathsFromPatch(value));
  }
  const action: ToolTelemetryFile["action"] = toolName === "edit" ? "edit" : "write";
  const seen = new Set<string>();
  return candidates
    .filter((path) => {
      if (seen.has(path)) return false;
      seen.add(path);
      return true;
    })
    .map((path) => ({ path, action }));
}

function structuredField(result: unknown, key: string): unknown {
  if (!isRecord(result)) return undefined;
  if (isRecord(result.details) && result.details[key] !== undefined) return result.details[key];
  if (isRecord(result.structuredContent) && result.structuredContent[key] !== undefined) {
    return result.structuredContent[key];
  }
  return result[key];
}

function normalizePendingJob(raw: unknown): PendingJob | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" ? raw.id : typeof raw.jobId === "string" ? raw.jobId : undefined;
  if (!id) return undefined;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined;
  const command = typeof raw.command === "string" ? raw.command : "";
  return {
    id,
    description: label ?? command ?? id,
    ...(typeof raw.status === "string" ? { status: raw.status } : {}),
    jobId: id,
    ...(label ? { label } : {}),
    ...(command ? { command } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
    ...(typeof raw.logPath === "string" ? { logPath: raw.logPath } : {}),
    ...(typeof raw.startedAt === "number" ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.finishedAt === "number" ? { finishedAt: raw.finishedAt } : {}),
    ...(raw.exitCode === null || typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
    ...(typeof raw.elapsedMs === "number" ? { elapsedMs: raw.elapsedMs } : {}),
    ...(raw.detach === true ? { detach: true } : {}),
  };
}

function pendingJobsFromResult(result: unknown): PendingJob[] | undefined {
  const raw = structuredField(result, "activeJobs");
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map(normalizePendingJob)
    .filter((job): job is PendingJob => Boolean(job));
}

function parseConfirmAnswer(answer: string): boolean | undefined {
  const normalized = answer.trim().toLowerCase();
  if (["yes", "y", "true", "1", "confirm", "ok"].includes(normalized)) return true;
  if (["no", "n", "false", "0", "deny", "cancel"].includes(normalized)) return false;
  return undefined;
}

function supportsNativeTypeScript(nodeVersion: string = process.versions.node): boolean {
  const clean = nodeVersion.replace(/^v/i, "");
  const parts = clean.split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10);
  const minor = Number.parseInt(parts[1] ?? "0", 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) return false;
  if (major >= 24) return true;
  if (major === 23) return minor >= 6;
  if (major === 22) return minor >= 18;
  return false;
}

function isTsLoaderValue(val: string): boolean {
  const lower = val.toLowerCase();
  return lower.includes("tsx") || lower.includes("ts-node") || lower.includes("jiti");
}

function sanitizeLoaderExecArgv(execArgv: readonly string[] = process.execArgv): string[] {
  const safe: string[] = [];
  const skipWithValueFlags = new Set([
    "-e",
    "--eval",
    "-p",
    "--print",
    "--inspect-port",
    "--debug-port",
    "--max-old-space-size",
    "--max-semi-space-size",
    "--title",
    "--test-name-pattern",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-shard",
  ]);
  const loaderPairFlags = new Set([
    "--import",
    "--loader",
    "--experimental-loader",
    "-r",
    "--require",
  ]);

  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    if (skipWithValueFlags.has(arg)) {
      i++;
      continue;
    }
    if (
      arg.startsWith("--inspect") ||
      arg.startsWith("--debug") ||
      arg.startsWith("--max-old-space-size=") ||
      arg.startsWith("--max-semi-space-size=") ||
      arg.startsWith("--eval=") ||
      arg.startsWith("--print=") ||
      arg.startsWith("--test") ||
      arg.startsWith("--watch") ||
      arg === "-c" ||
      arg === "--check"
    ) {
      continue;
    }
    if (arg === "--experimental-strip-types") {
      safe.push(arg);
      continue;
    }
    if (loaderPairFlags.has(arg)) {
      const next = execArgv[i + 1];
      if (next !== undefined) {
        if (isTsLoaderValue(next)) safe.push(arg, next);
        i++;
      }
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (loaderPairFlags.has(flag) && isTsLoaderValue(val)) safe.push(arg);
    }
  }
  return safe;
}

function resolveDefaultTsxImportUrl(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    return pathToFileURL(req.resolve("tsx")).href;
  } catch {
    return undefined;
  }
}

function buildPruneCliSpawnArgs(
  cliPath: string,
  cliArgs: readonly string[],
  nodeVersion: string = process.versions.node,
): string[] {
  const lower = cliPath.toLowerCase();
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return [cliPath, ...cliArgs];
  }
  if (supportsNativeTypeScript(nodeVersion)) {
    return [cliPath, ...cliArgs];
  }
  const sanitized = sanitizeLoaderExecArgv(process.execArgv);
  if (sanitized.length > 0) {
    return [...sanitized, cliPath, ...cliArgs];
  }
  const clean = nodeVersion.replace(/^v/i, "");
  const [majStr, minStr] = clean.split(".");
  const major = Number.parseInt(majStr ?? "0", 10);
  const minor = Number.parseInt(minStr ?? "0", 10);
  if ((major === 22 && minor >= 6) || major === 23) {
    return ["--experimental-strip-types", cliPath, ...cliArgs];
  }
  const tsxUrl = resolveDefaultTsxImportUrl();
  if (tsxUrl) {
    return ["--import", tsxUrl, cliPath, ...cliArgs];
  }
  return [cliPath, ...cliArgs];
}

interface PruneCliJsonEnvelope {
  ok: boolean;
  error?: string;
  result?: {
    originalEntryCount?: number;
    prunedEntryCount?: number;
  };
}

function parseLastPruneJsonLine(stdout: string): PruneCliJsonEnvelope | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!;
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed) && typeof parsed.ok === "boolean") {
        return parsed as unknown as PruneCliJsonEnvelope;
      }
    } catch {
      // Keep searching upwards.
    }
  }
  return null;
}

async function runPruneCliSubprocess(
  cliPath: string,
  sessionFile: string,
  timeoutMs: number = DEFAULT_PHYSICAL_PRUNE_TIMEOUT_MS,
): Promise<{ ok: true; prunedEntries?: number }> {
  const spawnArgs = buildPruneCliSpawnArgs(cliPath, [
    "prune",
    sessionFile,
    "--all-branches",
    "--bake-folds",
    "--json",
  ]);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, spawnArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    timeoutHandle = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      fail(new Error(`Physical prune subprocess timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timeoutHandle.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const envelope = parseLastPruneJsonLine(stdoutText);
      if (envelope) {
        if (envelope.ok) {
          const orig = envelope.result?.originalEntryCount;
          const pruned = envelope.result?.prunedEntryCount;
          const prunedEntries =
            typeof orig === "number" && typeof pruned === "number"
              ? Math.max(0, orig - pruned)
              : undefined;
          resolvePromise({ ok: true, prunedEntries });
        } else {
          rejectPromise(new Error(envelope.error || "Physical prune subprocess failed."));
        }
        return;
      }
      const detail =
        stderrText || stdoutText.trim() || `exit code ${code ?? "null"} (signal ${signal ?? "none"})`;
      rejectPromise(new Error(`Physical prune subprocess exited unexpectedly (${code ?? signal}): ${detail}`));
    });
  });
}

function commandFromArgs(toolName: string, args: unknown): string | undefined {
  if (toolName !== "bash" && toolName !== "powershell") return undefined;
  const record = stringRecord(args);
  const command = typeof record.command === "string" ? record.command.trim() : "";
  return command || undefined;
}

function keyOutputFromResult(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  // Real Pi bash tools put the model-facing output in `content` (array of text parts).
  // `structuredContent.output` is the full (possibly truncated-on-disk) capture.
  let text = "";
  if (Array.isArray(result.content)) text = messageText({ content: result.content });
  if (!text && isRecord(result.structuredContent) && typeof result.structuredContent.output === "string") {
    text = result.structuredContent.output;
  }
  if (!text && typeof result.output === "string") text = result.output;
  const lines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const key = lines.slice(-12).join("\n");
  if (!key) return undefined;
  return key.length > 4000 ? `${key.slice(0, 3997)}...` : key;
}

function exitCodeFromResult(result: unknown): number | undefined {
  if (!isRecord(result)) return undefined;
  // Real Pi bash results carry the exit status as `structuredContent.exit_code`
  // (snake_case). Older/adapter shapes may use any of the following aliases.
  const candidates: unknown[] = [
    isRecord(result.structuredContent) ? result.structuredContent.exit_code : undefined,
    isRecord(result.structuredContent) ? result.structuredContent.exitCode : undefined,
    result.exit_code,
    result.exitCode,
    isRecord(result.details) ? result.details.exitCode : undefined,
    isRecord(result.details) ? result.details.code : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "string" && /^-?\d+$/.test(candidate.trim())) {
      const parsed = Number(candidate.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function serializeTelemetry(telemetry: MutableTelemetry): TurnToolTelemetry {
  return {
    files: telemetry.files,
    bash: telemetry.bash,
    tools: telemetry.tools,
    ...(telemetry.startedAt !== undefined ? { startedAt: telemetry.startedAt } : {}),
    finishedAt: Date.now(),
  };
}

export function normalizeHistoryRole(raw: unknown): WorkerHistoryQuery["role"] {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (["assistant", "user", "tool", "bash", "error", "all"].includes(value)) {
    return value as NonNullable<WorkerHistoryQuery["role"]>;
  }
  return undefined;
}

const STOP_ALL_CONCURRENCY_BATCH_SIZE = 5;
const SYNC_LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncNonBusy(ms: number): void {
  const duration = Math.max(1, Math.floor(ms));
  try {
    Atomics.wait(SYNC_LOCK_SLEEP_BUF, 0, 0, duration);
  } catch {
    // Fallback only if Atomics.wait is unavailable in the host runtime.
    const until = Date.now() + duration;
    while (Date.now() < until) {
      // Bounded fallback wait.
    }
  }
}

export class WorkerManager {
  private readonly adapters = new Map<string, WorkerRuntimeAdapter>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly activeTaskByWorker = new Map<string, string>();
  private readonly lastAssistantText = new Map<string, string>();
  private readonly finalAssistantByWorker = new Map<string, FinalAssistantObserved>();
  private readonly lastTriggerInputByWorker = new Map<string, string>();
  private readonly degenerationReplayAttemptsByTask = new Map<string, number>();
  private readonly degenerationJudgeInFlightByWorker = new Map<
    string,
    { turnGen: number; adapter: WorkerRuntimeAdapter; controller: AbortController }
  >();
  private readonly turnGenerationByWorker = new Map<string, number>();
  private readonly degenerationJudgeFn?: DegenerationJudgeFn;
  private readonly telemetryByWorker = new Map<string, MutableTelemetry>();
  private readonly pendingToolsByWorker = new Map<string, Map<string, PendingToolCall>>();
  private readonly activeToolsByWorker = new Map<string, Map<string, WorkerHealthActiveTool>>();
  private readonly errorStreakByWorker = new Map<string, number>();
  private readonly retryStreakByWorker = new Map<string, number>();
  private readonly quotaHaltedByWorker = new Map<string, string>();
  private readonly pendingDirectSteerReceipts = new Map<string, PendingDirectSteerReceipt[]>();
  private readonly turnStartedAt = new Map<string, number>();
  private readonly inFlightDelivery = new Set<string>();
  private readonly abortedByWorker = new Set<string>();
  private readonly retryingByWorker = new Set<string>();
  private readonly explicitAbortPending = new Set<string>();
  private readonly modelSwitchAbortByWorker = new Set<string>();
  private readonly healedErrorAnchorByWorker = new Map<string, number>();
  private readonly foldSavingsByWorker = new Map<string, Array<{ batchId: string; savedTokens: number }>>();
  private readonly lastErrorByWorker = new Map<string, string>();
  private readonly notifiedErrorKeys = new Set<string>();
  private readonly lastInspectionByWorker = new Map<string, InspectionCheckpoint>();
  private readonly pendingAsks = new Map<string, PendingWorkerAsk>();
  /** Single-task [SPLIT_CHALLENGE] guard: taskId -> number of challenge rounds already forwarded. */
  private readonly splitChallengeRoundsByTask = new Map<string, number>();
  private readonly activeBgJobsByWorker = new Map<string, PendingJob[]>();
  private readonly contextWindowByWorker = new Map<string, number>();
  private readonly contextUsageByWorker = new Map<string, WorkerContextUsage>();
  private readonly modelContextWindowsByWorker = new Map<string, Map<string, number>>();
  private readonly modelCatalogByWorker = new Map<string, ModelCatalogEntry[]>();
  private readonly desiredThinkingByWorker = new Map<string, WorkerThinkingLevel>();
  private readonly lastFoldOrCompactionAt = new Map<string, number>();
  private readonly ipcTokens = new Map<string, string>();
  private readonly syncDeliveredAsks = new Set<string>();
  private readonly pendingMemosByWorker = new Map<string, string[]>();
  private readonly housekeepingWorkers = new Map<string, HousekeepingWorkerState>();
  private readonly queuedTaskByWorker = new Map<string, QueuedHousekeepingTask>();
  private readonly housekeepingGateByWorker = new Map<string, Promise<void>>();
  private readonly settleInFlightByWorker = new Map<string, Promise<void>>();
  private readonly pendingAskNoticesByWorker = new Map<string, string[]>();
  private readonly unpairedAskToolCallIdsByWorker = new Map<string, string[]>();
  private readonly injectTailByWorker = new Map<string, Promise<void>>();
  private readonly directSteerRecords: DirectSteerRecord[] = [];
  private readonly directSteerWokenPendingIdle = new Set<string>();
  private readonly sessionReportRecords: SessionReportRecord[] = [];
  private readonly parentAlertStateByWorker = new Map<
    string,
    { taskKey: string; count: number; lastAlertAt: number }
  >();
  private readonly residentReportStateByWorker = new Map<
    string,
    { taskKey: string; lastMemoAt: number; alertCount: number; lastAlertAt: number }
  >();
  private readonly turnOutputTokensByWorker = new Map<string, { tokens: number; estimated: boolean }>();
  private readonly settlementHoldAttemptsByWorker = new Map<string, number>();
  private readonly detourStateByWorker = new Map<string, DetourState>();
  private readonly detourProbeTimers = new Map<
    string,
    { timer: PauseAwareTimer; cancel: () => void }
  >();
  private readonly deferredErrorByWorker = new Map<string, DeferredErrorRecord>();
  private readonly residentSupervisor = new Map<string, ResidentSupervisorState>();
  private readonly residentManuallyPaused = new Set<string>();
  private readonly lastResidentSessionFileByWorker = new Map<string, string>();
  private readonly errorRoutingAttemptsByWorker = new Map<string, number>();
  private readonly escalatedErrorKeys = new Set<string>();
  /** Suppresses a second crashedDrift report after RPC timeout already reported it. */
  private readonly verificationReportedCrashWorkers = new Set<string>();
  /** Workers whose adapters are being deliberately torn down; never report [crashed] for them. */
  private readonly controlledStoppingWorkers = new Set<string>();
  /** Single-flight dedupe for concurrent controlled stopWorker() calls. */
  private readonly controlledStopPromises = new Map<string, Promise<void>>();
  /** True during stopAll()/disposeInternal(): all verification probes and crash reports are suppressed. */
  private stoppingAll = false;
  /** Children whose bg_run exited with a followUp wakeup still pending delivery. */
  private readonly pendingBgFollowUpByWorker = new Set<string>();
  private activePolicy?: ModePolicy;
  private sessionWritable = true;
  private mountedPolicyForDispose?: ModePolicy;
  private runtimePaths: WorkerRuntimePaths = {};
  private readonly inPlaceRetryTimers = new Map<
    string,
    { timer: PauseAwareTimer; cancel: () => void }
  >();
  /** Pure complete-idle auto-suspend timers for non-resident leaf nodes (logical /freeze clock). */
  private readonly leafIdleSuspendTimers = new Map<
    string,
    { timer: PauseAwareTimer; idleSinceLogicalMs: number; delayMs: number }
  >();
  /** `/freeze`-aware watchdog timers guarding managed `pi-rpc` `running_tool` dwell time. */
  private readonly runningToolTimers = new Map<
    string,
    { timer: PauseAwareTimer; toolCallId: string; toolName: string; timeoutMs: number }
  >();
  /** Single-flight dedupe for transparent idle_timeout auto-wake inside dispatch(). */
  private readonly pendingAutoWakeByWorker = new Map<string, Promise<WorkerBinding>>();
  private leafIdleSuspendMs: number = DEFAULT_LEAF_IDLE_SUSPEND_MS;
  private stwController?: StwPauseController;
  private stopController?: StwStopController;
  /** Cached active-clock anchors for wall-clock timestamps (lazy, never rewrites stored wall time). */
  private readonly statusEnteredActiveAtByWorker = new Map<string, { wallTs: number; activeAt: number }>();
  private readonly lastLlmReplyActiveAtByWorker = new Map<string, { wallTs: number; activeAt: number }>();
  private readonly activeToolStartedActiveAt = new WeakMap<WorkerHealthActiveTool, number>();
  private readonly inFlightTimerOps = new Set<Promise<void>>();
  /**
   * Unified tracking for every async chain that can write to the store. stopAll()
   * drains this set while the caller holds structural-write suppression, so no
   * callback can resume in the two-hook gap and append a stale entry.
   */
  private readonly inFlightWriteOps = new Set<Promise<unknown>>();
  /** Fast-reject child IPC writes during an in-place session reload. */
  private ipcWriteBlocked = false;
  /** Suppresses verification error auto-reporting during cold reentry / fork isolation. */
  private coldReentryStandby = false;
  private ipcWriteBlockTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingErrorNoticeByWorker = new Map<string, Promise<void>>();
  private readonly pendingPhysicalPrune = new Set<string>();
  private readonly physicalPruneRetries = new Map<
    string,
    { attempts: number; nextRetryAt: number }
  >();
  private readonly physicalPruneInFlight = new Map<string, Promise<void>>();
  /** M10.8 Track 2b: cancelable timers for self physical-prune while pending_idle. */
  private readonly selfPrunePendingIdleTimers = new Map<string, PauseAwareTimer>();
  /** M10.8 Track 3: per-worker dedupe and cooldown for automatic shadow housekeeping. */
  private readonly shadowHousekeepingStateByWorker = new Map<
    string,
    { key: string; at: number }
  >();
  /** M10.8 Track 2b/3: parent notices buffered while housekeeping or physical prune is in flight. */
  private readonly deferredParentNoticesByWorker = new Map<
    string,
    Array<{ text: string; kind: "settled" | "error" | "ask" | "abort" }>
  >();
  /** Serializes session rotations against each other and against physical prunes. */
  private readonly rotationInFlight = new Map<string, Promise<unknown>>();
  private readonly lastPromptByWorker = new Map<string, string>();
  private readonly thinkingDowngradeAttemptsByWorker = new Map<string, number>();
  private readonly inPlaceErrorRetryAttemptsByWorker = new Map<string, number>();
  private mainSession: { id: string; file?: string } | undefined;
  private limits: TopologyLimits;
  private readonly pruneCliPath: string;
  private allowRootLeafWorkers: boolean;
  private readonly registry: BackendRegistry;
  private modelPriority: ModelStrategyProvider;
  private topology?: TopologyPolicySpec;
  private backendPolicies: Record<string, BackendPolicySpec>;
  private policyConfigPath?: string;
  private profileTools?: Record<string, string[]>;
  private allowedWorkerTools: string[];
  private profileDir: string;
  private sessionsRoot?: string;
  private defaultBackend?: string;
  private readonly live = new WorkerLiveTracker(80, {
    shouldEmitAssistantLines: (worker) => this.shouldEmitOutputFrame(worker),
    onAssistantLine: (worker, line, taskId) => {
      this.emitOutputFrameFromHook(worker, "assistant", line, { taskId });
    },
    onStderrLine: (worker, line, taskId) => {
      this.emitOutputFrameFromHook(worker, "stderr", line, { taskId, isError: true });
    },
  });
  private readonly uiListeners = new Set<() => void>();
  private readonly onlineActivityListeners = new Set<() => void>();
  private lastOnlineActivitySignature = "";
  private uiThrottleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly store: DelegationStateStore,
    private readonly options: ManagerOptions,
  ) {
    this.topology = options.topology;
    this.backendPolicies = { ...(options.backendPolicies ?? {}) };
    this.policyConfigPath = options.policyConfigPath;
    this.profileDir = options.profileDir;
    this.sessionsRoot =
      options.sessionsRoot &&
      isShippedPackageSessionsPath(options.sessionsRoot, { profileDir: options.profileDir })
        ? resolvePersistentSessionsRoot({
            profileDir: options.profileDir,
            sessionsRoot: options.sessionsRoot,
          })
        : options.sessionsRoot;
    this.degenerationJudgeFn = options.degenerationJudge;
    this.defaultBackend = options.backend;
    this.allowedWorkerTools = [...options.allowedWorkerTools];
    if (options.profileTools) {
      this.profileTools = { ...options.profileTools };
    } else if (options.topology?.profiles) {
      this.profileTools = Object.fromEntries(
        Object.entries(options.topology.profiles).map(([k, spec]) => [k, [...spec.tools]]),
      );
    }

    const requestedMaxDepth = options.maxDepth ?? options.topology?.maxDepth;
    this.limits = {
      ...(Number.isInteger(requestedMaxDepth) && (requestedMaxDepth ?? 0) > 0
        ? { maxDepth: requestedMaxDepth }
        : {}),
      maxTotalWorkers: options.maxTotalWorkers ?? options.topology?.maxTotalWorkers ?? 24,
    };
    this.leafIdleSuspendMs = resolveLeafIdleSuspendMs(
      options.leafIdleSuspendMs ?? options.topology?.leafIdleSuspendMs,
    );
    this.pruneCliPath =
      options.pruneCliPath ??
      (process.env.PI_ENHANCED_TREE_PRUNE_CLI?.trim() || DEFAULT_PRUNE_CLI_PATH);
    this.allowRootLeafWorkers =
      options.allowRootLeafWorkers ?? options.topology?.allowRootLeafWorkers ?? false;
    this.registry = options.backendRegistry ?? defaultBackendRegistry;
    this.modelPriority = options.modelPriority ?? new PassThroughModelStrategy();
    // P1-11: gate cooldown writes/pruning from construction, not only on applyPolicy().
    if (this.modelPriority instanceof ModelPriorityManager) {
      this.modelPriority.setPauseGate(() => this.isPaused());
    }
    if (options.backend && this.registry.has(options.backend)) {
      this.registry.setDefaultId(options.backend);
    }
    if (options.parentSessionId) {
      this.mainSession = { id: options.parentSessionId, file: options.parentSessionFile };
    }
  }

  getRootActor(): string {
    return resolveRootActor(this.topology);
  }

  /** Host updates the frozen runtime snapshot paths on mount / session start / reload. */
  setRuntimePaths(paths: WorkerRuntimePaths): void {
    this.runtimePaths = { ...paths };
  }

  getRuntimePaths(): WorkerRuntimePaths {
    return { ...this.runtimePaths };
  }

  getDiscardGraceMs(): number | undefined {
    return this.activePolicy?.discardGraceMs;
  }

  /** Policy-declared historical recoverable session directories. */
  getLegacySessionsDirs(): readonly string[] {
    return this.activePolicy?.legacySessionsDirs ?? [];
  }

  /** Secondary (read-only) lease state gates resident auto-launch and GC. */
  setSessionWritable(writable: boolean): void {
    this.sessionWritable = writable;
  }

  isSessionWritable(): boolean {
    return this.sessionWritable;
  }

  private assertSessionWritable(action: string): void {
    if (!this.sessionWritable) {
      throw new Error(
        `Session is read-only (secondary window): cannot execute "${action}". Run /delegation takeover first.`,
      );
    }
  }

  /** Absolute path of the local policy-overrides.json overlay in the persistent session state dir. */
  private errorOverridesPath(): string | undefined {
    const candidates = [
      this.getSessionsRoot()?.trim(),
      this.mainSession?.file ? dirname(this.mainSession.file) : undefined,
      this.options.parentSessionFile?.trim()
        ? dirname(this.options.parentSessionFile.trim())
        : undefined,
    ];
    const persistentDir = candidates.find(
      (dir): dir is string =>
        Boolean(dir && !isShippedPackageSessionsPath(dir, { profileDir: this.profileDir })),
    );
    // Never write into profileDir or any shipped package build tree (dist/ | dist-dev/ | src/).
    return persistentDir ? join(persistentDir, "policy-overrides.json") : undefined;
  }

  private readErrorOverridesFile(): ErrorHandlingConfig | undefined {
    const path = this.errorOverridesPath();
    if (!path || !existsSync(path)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      return validateErrorHandlingConfig(parsed).ok ? (parsed as ErrorHandlingConfig) : undefined;
    } catch {
      return undefined;
    }
  }

  private writeErrorOverridesFile(config: ErrorHandlingConfig): void {
    const path = this.errorOverridesPath();
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const lockPath = `${path}.lock`;
    const started = Date.now();
    let backoffMs = 5;
    for (;;) {
      try {
        const lockToken = randomBytes(8).toString("hex");
        const fd = openSync(lockPath, "wx");
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: lockToken }), undefined, "utf8");
        } catch {
          // Ignore lock-body write errors; fallback below still preserves atomic data write.
        }
        try {
          atomicWriteJsonSync(path, config);
        } finally {
          closeSync(fd);
          try {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
            if (parsed?.token === lockToken) {
              unlinkSync(lockPath);
            }
          } catch {
            // Best-effort lock release; staleness breaker handles leftovers.
          }
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        let stale = false;
        try {
          stale = Date.now() - statSync(lockPath).mtimeMs > 15_000;
        } catch {
          stale = true;
        }
        if (stale) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Another contender may have removed it first.
          }
          continue;
        }
        const remaining = 2_000 - (Date.now() - started);
        if (remaining <= 0) throw error;
        sleepSyncNonBusy(Math.min(backoffMs, remaining));
        backoffMs = Math.min(40, backoffMs * 2);
      }
    }
  }

  /** Hot-reload the effective error-rules config (policy SPI > static + persistent local overlay). */
  refreshErrorHandlingConfig(): ErrorHandlingConfig {
    const policy = this.activePolicy;
    const getConfig = policy?.getErrorHandlingConfig;
    const fromPolicy = typeof getConfig === "function" ? getConfig.call(policy) : undefined;
    if (fromPolicy && Array.isArray(fromPolicy.rules)) {
      this.errorHandlingConfig = fromPolicy;
      return fromPolicy;
    }
    this.errorHandlingConfig = mergeErrorHandlingLayers(
      defaultErrorHandlingConfig(),
      policy?.errorHandling,
      this.readErrorOverridesFile(),
    );
    return this.errorHandlingConfig;
  }

  /** Replace the persistent-local policy-overrides.json overlay with an editor-produced config. */
  replaceLocalErrorHandlingConfig(config: unknown): { ok: boolean; error?: string } {
    this.assertSessionWritable("replaceLocalErrorHandlingConfig");
    const valid = validateErrorHandlingConfig(config);
    if (!valid.ok) return valid;
    try {
      this.writeErrorOverridesFile(config as ErrorHandlingConfig);
      this.refreshErrorHandlingConfig();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  getErrorHandlingConfig(): ErrorHandlingConfig {
    return this.refreshErrorHandlingConfig();
  }

  /** Apply a /delegation errors set|reset override with policy or local-file persistence. */
  applyErrorRuleOverride(op: {
    scope: "local" | "global";
    mode: "set" | "reset";
    ruleId?: string;
    patch?: Partial<ErrorRule> & {
      delaysSec?: number[];
      modelCooldownSec?: number;
      action?: ErrorRuleAction;
      enabled?: boolean;
    };
  }): { ok: boolean; error?: string; config?: ErrorHandlingConfig } {
    this.assertSessionWritable("applyErrorRuleOverride");
    const check = validateErrorRulePatch(op.patch ?? {});
    if (!check.ok) return { ok: false, error: check.error };
    const policy = this.activePolicy;
    const applyOverride = policy?.applyErrorRuleOverride;
    const policyResult = typeof applyOverride === "function" ? applyOverride.call(policy, op) : undefined;
    if (policyResult) {
      if (policyResult.ok) this.refreshErrorHandlingConfig();
      return policyResult;
    }
    // Standalone fallback: maintain a local policy-overrides.json overlay.
    const config = this.getErrorHandlingConfig();
    if (op.mode === "reset") {
      const local = this.readErrorOverridesFile();
      if (!local) return { ok: true, config };
      const nextRules = op.ruleId
        ? local.rules.filter((rule) => rule.id !== op.ruleId)
        : [];
      const next: ErrorHandlingConfig = { ...local, rules: nextRules };
      this.writeErrorOverridesFile(next);
    } else {
      if (!op.ruleId) return { ok: false, error: "ruleId is required for set" };
      const patch = op.patch ?? {};
      const existing = config.rules.find((rule) => rule.id === op.ruleId);
      if (!existing) return { ok: false, error: `Unknown rule id: ${op.ruleId}` };
      const merged: ErrorRule = {
        ...existing,
        ...patch,
        id: op.ruleId,
        source: "local",
        match: { ...existing.match, ...(patch.match ?? {}) },
        retry: {
          ...existing.retry,
          ...(patch.retry ?? {}),
          ...(patch.delaysSec !== undefined ? { delaysSec: patch.delaysSec } : {}),
        },
        onExhausted: {
          ...existing.onExhausted,
          ...(patch.onExhausted ?? {}),
          ...(patch.action !== undefined ? { action: patch.action } : {}),
          ...(patch.modelCooldownSec !== undefined
            ? { modelCooldownSec: patch.modelCooldownSec }
            : {}),
        },
      };
      const local = this.readErrorOverridesFile() ?? { rules: [] };
      const next: ErrorHandlingConfig = {
        ...local,
        rules: [...local.rules.filter((rule) => rule.id !== op.ruleId), merged],
      };
      const valid = validateErrorHandlingConfig(mergeErrorHandlingLayers(defaultErrorHandlingConfig(), next));
      if (!valid.ok) return { ok: false, error: valid.error };
      this.writeErrorOverridesFile(next);
    }
    return { ok: true, config: this.refreshErrorHandlingConfig() };
  }

  /** Pure diagnostic evaluation used by `/delegation errors test`. */
  testErrorAgainstRulesForText(
    rawMessage: string,
    options: { model?: string; profile?: string; backend?: string; statusCode?: number } = {},
  ): ReturnType<typeof evaluateErrorRules> {
    const ctx: ErrorRuleEvalContext = { rawMessage, ...options };
    return evaluateErrorRules(this.getErrorHandlingConfig(), ctx) ?? undefined;
  }

  /** Broadcast a generic error-rule event through `onErrorRuleEvent` + `onBridgeEvent`. */
  private emitErrorRuleEvent(
    type:
      | "error_rule_matched"
      | "error_rule_exhausted"
      | "degeneration_detected"
      | "web_studio_switched"
      | "web_studio_restored",
    worker: string,
    details: Record<string, unknown> = {},
  ): void {
    const event = {
      type,
      worker,
      at: Date.now(),
      ...details,
    } as Parameters<NonNullable<ModePolicy["onBridgeEvent"]>>[0];
    try {
      const policy = this.activePolicy;
      const onErrorRuleEvent = policy?.onErrorRuleEvent;
      if (typeof onErrorRuleEvent === "function") onErrorRuleEvent.call(policy, event);
    } catch {
      // Best-effort dedicated sink.
    }
    this.emitBridgeEvent(event);
  }

  /** Schedule a STW-aware restore of the preferred model after a studio hold window. */
  private scheduleStudioRestore(workerName: string, holdMs: number, preferredModel: string): void {
    this.clearStudioRestoreTimer(workerName);
    if (!Number.isFinite(holdMs) || holdMs <= 0) return;
    this.studioHoldUntilByWorker.set(workerName, Date.now() + holdMs);
    this.studioHoldModelByWorker.set(workerName, preferredModel);
    const timer = new PauseAwareTimer(() => {
      this.studioRestoreTimerByWorker.delete(workerName);
      this.maybeRestoreStudioModel(workerName);
    }, holdMs);
    this.studioRestoreTimerByWorker.set(workerName, timer);
  }

  private clearStudioRestoreTimer(workerName: string): void {
    this.studioRestoreTimerByWorker.get(workerName)?.cancel();
    this.studioRestoreTimerByWorker.delete(workerName);
    this.studioHoldUntilByWorker.delete(workerName);
    this.studioHoldModelByWorker.delete(workerName);
  }

  /** Restore the preferred model only at a safe boundary (never mid-stream). */
  private async maybeRestoreStudioModel(workerName: string): Promise<void> {
    const preferred = this.studioHoldModelByWorker.get(workerName);
    const until = this.studioHoldUntilByWorker.get(workerName);
    if (!preferred || until === undefined || Date.now() < until) return;
    const binding = this.store.getWorker(workerName);
    const adapter = this.adapters.get(workerName);
    if (!binding || !adapter?.setModel || this.disposed || this.isPaused()) return;
    const state = await this.getAdapterState(workerName).catch(() => undefined);
    if (state?.isStreaming) return;
    if (binding.status !== "idle" && binding.status !== "pending_idle") return;
    if (this.normalizeModelKey(binding.model) === this.normalizeModelKey(preferred)) {
      this.clearStudioRestoreTimer(workerName);
      return;
    }
    try {
      const target = await this.resolveModelTarget(adapter, preferred, workerName);
      const applied = await adapter.setModel(target.provider, target.modelId);
      const appliedModel =
        applied?.provider && applied?.id
          ? `${applied.provider}/${applied.id}`
          : `${target.provider}/${target.modelId}`;
      this.store.updateWorker(workerName, { model: appliedModel, stateUpdatedAt: Date.now() });
      this.bumpTurnGeneration(workerName);
      this.live.appendNotice(workerName, `⟳ Studio hold expired; restored preferred model ${appliedModel}`, {
        activity: `restored -> ${appliedModel}`,
      });
      this.emitErrorRuleEvent("web_studio_restored", workerName, { model: appliedModel });
      this.notifyUiChange(true);
    } catch {
      // Best-effort restoration; keep the healthy fallback model on failure.
    } finally {
      this.clearStudioRestoreTimer(workerName);
    }
  }

  private normalizeExplicitModelForProfile(
    model: string | undefined,
    profile: string | undefined,
    backend?: string,
  ): string | undefined {
    if (!model || !isPiRpcBackendId(backend)) return model;
    const profilePolicy = findProfilePolicy(this.topology, profile);
    if (profilePolicy?.isolatedModelChain === true) return model;
    const rawConfig = this.getErrorHandlingConfig() as unknown as Record<string, unknown> | undefined;
    const rawPairs = rawConfig?.webToStudioPairs;
    const pairs = isRecord(rawPairs)
      ? (Object.fromEntries(
          Object.entries(rawPairs).filter(([, value]) => typeof value === "string"),
        ) as Record<string, string>)
      : undefined;
    return normalizeLeafWebModel(
      model,
      profile,
      findProfilePolicy(this.topology, profile),
      pairs,
    );
  }

  private normalizeModelKey(model?: string): string {
    return (this.modelPriority.normalizeModelId?.(model) ?? model?.trim() ?? "").toLowerCase();
  }

  /**
   * Snapshot of active (non-offline) worker counts by model and by profile, used
   * as the optional 4th concurrency context for `selectDefaultModel`.
   */
  collectActiveModelCounts(): {
    activeCountsByModel: Record<string, number>;
    activeTotalByProfile: Record<string, number>;
  } {
    const activeCountsByModel: Record<string, number> = {};
    const activeTotalByProfile: Record<string, number> = {};
    for (const binding of this.store.listWorkers()) {
      if (binding.status === "offline") continue;
      const profile = binding.profile?.trim();
      if (profile) {
        activeTotalByProfile[profile] = (activeTotalByProfile[profile] ?? 0) + 1;
      }
      const model = binding.model?.trim();
      if (model) {
        const key = this.modelPriority.normalizeModelId?.(model) ?? model;
        activeCountsByModel[key] = (activeCountsByModel[key] ?? 0) + 1;
      }
    }
    return { activeCountsByModel, activeTotalByProfile };
  }

  getTopology(): TopologyPolicySpec | undefined {
    return this.topology;
  }

  applyPolicy(policy: ModePolicy): void {
    if (this.mountedPolicyForDispose !== policy) {
      disposeModePolicy(this.mountedPolicyForDispose);
      this.mountedPolicyForDispose = policy;
    }
    this.activePolicy = policy;
    this.topology = policy.topology;
    this.leafIdleSuspendMs = resolveLeafIdleSuspendMs(
      policy.topology?.leafIdleSuspendMs ?? this.options.leafIdleSuspendMs,
    );
    this.backendPolicies = { ...(policy.backends ?? {}) };
    this.policyConfigPath = policy.policyConfigPath;
    this.modelPriority = policy.modelStrategy ?? new PassThroughModelStrategy();
    if (this.modelPriority instanceof ModelPriorityManager) {
      this.modelPriority.setPauseGate(() => this.isPaused());
    }
    // M10.15 U3-A P0-2: rehydrate persisted fallback overrides on every policy (re)apply.
    this.applyPersistedFallbackOverrides();
    this.profileDir = policy.profileDir;
    if (
      policy.runtimeSessionsRoot !== undefined ||
      policy.sessionsRoot !== undefined ||
      !this.sessionsRoot?.trim() ||
      isShippedPackageSessionsPath(this.sessionsRoot, policy)
    ) {
      const resolvedSessionsRoot = resolvePersistentSessionsRoot(policy);
      if (resolvedSessionsRoot) {
        this.sessionsRoot = resolvedSessionsRoot;
      }
    }
    this.refreshErrorHandlingConfig();
    if (policy.defaultBackend !== undefined) {
      this.defaultBackend = policy.defaultBackend;
      if (this.registry.has(policy.defaultBackend)) {
        this.registry.setDefaultId(policy.defaultBackend);
      }
    }
    this.profileTools = Object.fromEntries(
      Object.entries(policy.topology.profiles).map(([k, spec]) => [k, [...spec.tools]]),
    );
    const derivedAllowed = [
      ...new Set(
        Object.values(policy.topology.profiles)
          .filter((spec) => spec.enabled !== false)
          .flatMap((spec) => spec.tools),
      ),
    ];
    if (derivedAllowed.length > 0 || Object.keys(policy.topology.profiles).length > 0) {
      this.allowedWorkerTools = derivedAllowed;
    }
    this.allowRootLeafWorkers =
      policy.topology.allowRootLeafWorkers ?? this.options.allowRootLeafWorkers ?? false;
    const nextMaxDepth = policy.topology.maxDepth ?? this.options.maxDepth;
    this.limits = {
      ...(Number.isInteger(nextMaxDepth) && (nextMaxDepth ?? 0) > 0
        ? { maxDepth: nextMaxDepth }
        : {}),
      maxTotalWorkers:
        policy.topology.maxTotalWorkers ?? this.options.maxTotalWorkers ?? this.limits.maxTotalWorkers,
    };
    this.resyncAllLeafIdleSuspendTimers();
  }

  private normalizeModel(model?: string): string | undefined {
    if (model === undefined) return undefined;
    const fn = this.modelPriority.normalizeModelId;
    return fn ? (fn(model) ?? model) : model;
  }

  private resolveBackendPolicy(backend?: string): BackendPolicySpec | undefined {
    if (!backend) return undefined;
    if (this.backendPolicies[backend]) return this.backendPolicies[backend];
    const normalizedId = this.registry.normalizeId(backend);
    if (this.backendPolicies[normalizedId]) return this.backendPolicies[normalizedId];
    const targetLower = normalizedId.toLowerCase();
    for (const [key, spec] of Object.entries(this.backendPolicies)) {
      if (key.trim().toLowerCase() === targetLower || this.registry.normalizeId(key).toLowerCase() === targetLower) {
        return spec;
      }
    }
    return undefined;
  }

  /**
   * Unified resolver for a model's default thinking level. Prefers the policy SPI hook
   * (`ModelStrategyProvider.resolveDefaultThinkingLevel`), then the backend policy default,
   * then the kernel default for pi-rpc workers. The kernel itself never knows concrete model names.
   */
  private resolveDefaultThinkingForModel(
    model: string | undefined,
    profile: string | undefined,
    backend: string | undefined,
  ): WorkerThinkingLevel | undefined {
    const fromStrategy = this.modelPriority.resolveDefaultThinkingLevel?.(model, profile, backend);
    if (fromStrategy !== undefined) return fromStrategy;
    const backendPolicy = this.resolveBackendPolicy(backend);
    if (backendPolicy?.defaultThinkingLevel !== undefined) {
      return backendPolicy.defaultThinkingLevel;
    }
    return isPiRpcBackendId(backend) ? DEFAULT_THINKING_LEVEL : undefined;
  }

  private resolveBackendProbeIntervalMs(backend?: string): number | undefined {
    const policy = this.resolveBackendPolicy(backend);
    if (typeof policy?.probeIntervalMs === "number" && Number.isFinite(policy.probeIntervalMs)) {
      return Math.max(0, Math.floor(policy.probeIntervalMs));
    }
    if (typeof this.options.probeIntervalMs === "number" && Number.isFinite(this.options.probeIntervalMs)) {
      return Math.max(0, Math.floor(this.options.probeIntervalMs));
    }
    return undefined;
  }

  private resolveBackendMaxZeroActivityMs(backend?: string): number | undefined {
    const policy = this.resolveBackendPolicy(backend);
    if (typeof policy?.maxZeroActivityMs === "number" && Number.isFinite(policy.maxZeroActivityMs)) {
      return Math.max(0, Math.floor(policy.maxZeroActivityMs));
    }
    if (
      typeof this.options.maxZeroActivityMs === "number" &&
      Number.isFinite(this.options.maxZeroActivityMs)
    ) {
      return Math.max(0, Math.floor(this.options.maxZeroActivityMs));
    }
    return undefined;
  }

  getBackendRegistry(): BackendRegistry {
    return this.registry;
  }

  getModelPriority(): ModelStrategyProvider {
    return this.modelPriority;
  }

  /** M10.15 U1-C: persist a single-instance fallback order override. */
  setWorkerFallbackOverride(workerName: string, models?: readonly string[]): void {
    this.assertSessionWritable("setWorkerFallbackOverride");
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    this.modelPriority.setWorkerFallbackOverride?.(workerName, cleaned.length ? cleaned : undefined);
    const current = { ...(this.store.getMode().workerFallbackOverrides ?? {}) };
    if (cleaned.length > 0) current[workerName] = cleaned;
    else delete current[workerName];
    this.store.setMode({
      workerFallbackOverrides: Object.keys(current).length > 0 ? current : undefined,
    });
  }

  getWorkerFallbackOverride(workerName: string): string[] | undefined {
    const fromStrategy = this.modelPriority.getWorkerFallbackOverride?.(workerName);
    if (fromStrategy && fromStrategy.length > 0) return [...fromStrategy];
    const persisted = this.store.getMode().workerFallbackOverrides?.[workerName];
    return persisted && persisted.length > 0 ? [...persisted] : undefined;
  }

  /** M10.15 U1-C: persist a profile-wide fallback chain override. */
  setProfileFallbackChain(profile: string, models?: readonly string[]): void {
    this.assertSessionWritable("setProfileFallbackChain");
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    this.modelPriority.setProfileFallbackChain?.(profile, cleaned.length ? cleaned : undefined);
    const current = { ...(this.store.getMode().profileFallbackOverrides ?? {}) };
    if (cleaned.length > 0) current[profile] = cleaned;
    else delete current[profile];
    this.store.setMode({
      profileFallbackOverrides: Object.keys(current).length > 0 ? current : undefined,
    });
  }

  getProfileFallbackChain(profile: string): string[] | undefined {
    const fromStrategy = this.modelPriority.getProfileFallbackChain?.(profile);
    if (fromStrategy && fromStrategy.length > 0) return [...fromStrategy];
    const persisted = this.store.getMode().profileFallbackOverrides?.[profile];
    return persisted && persisted.length > 0 ? [...persisted] : undefined;
  }

  /** M10.15 U1-C: persistent Slot 0 default Scheduling Policy template. */
  getDefaultSchedulingPolicyTemplate(): string {
    return this.store.getMode().defaultSchedulingPolicyTemplate ?? "";
  }

  setDefaultSchedulingPolicyTemplate(text: string): void {
    this.assertSessionWritable("setDefaultSchedulingPolicyTemplate");
    this.store.setMode({ defaultSchedulingPolicyTemplate: text });
  }

  /** Rehydrate persisted fallback overrides into the active strategy after load/reload. */
  applyPersistedFallbackOverrides(): void {
    // Clear stale overrides first so cross-branch / cross-session worker entries never leak.
    this.modelPriority.clearWorkerFallbackOverride?.();
    this.modelPriority.clearProfileFallbackChains?.();
    const mode = this.store.getMode();
    for (const [workerName, models] of Object.entries(mode.workerFallbackOverrides ?? {})) {
      this.modelPriority.setWorkerFallbackOverride?.(workerName, models);
    }
    for (const [profile, models] of Object.entries(mode.profileFallbackOverrides ?? {})) {
      this.modelPriority.setProfileFallbackChain?.(profile, models);
    }
  }

  /**
   * M10.15 U1-C: when a newly bound orchestrator satisfies the zero-role-literal
   * capability predicate and has no non-empty Scheduling Policy on disk, inherit
   * the persisted default template into its HANDBOOK.md 6th section.
   */
  private inheritDefaultSchedulingPolicy(profile: string, sessionFile?: string): void {
    const template = this.store.getMode().defaultSchedulingPolicyTemplate;
    if (!template || !template.trim()) return;
    const spec = this.topology?.profiles?.[profile];
    if (!isSchedulingPolicyEligibleProfile(spec)) return;
    const handbookPath = deriveHandbookPath(sessionFile);
    if (!handbookPath) return;
    try {
      const existing = readSchedulingPolicyFromDisk(handbookPath);
      if (existing.trim().length > 0) return;
      writeSchedulingPolicyToDisk(handbookPath, template);
    } catch {
      // Best-effort inheritance; never fail worker_bind on template prefill.
    }
  }

  setMainSession(id: string, file?: string): void {
    this.mainSession = { id, file };
    this.store.setSessionContext(id, file);
  }

  /** Attach the process-local soft pause controller (also activates the generic pause clock). */
  setStwController(controller?: StwPauseController): void {
    this.stwController = controller;
    setActivePauseClock(controller);
  }

  getStwController(): StwPauseController | undefined {
    return this.stwController;
  }

  /** Attach the host-side single-writer stop-gate controller and sync persisted overlays. */
  setStopController(controller?: StwStopController): void {
    this.stopController = controller;
    if (!controller) return;
    for (const binding of this.store.listWorkers()) {
      const sw = binding.stoppedWaiting;
      if (!sw) continue;
      controller.setWorkerStop(binding.name, {
        mode: sw.mode,
        requestedAt: sw.requestedAt,
        ...(sw.reason ? { reason: sw.reason } : {}),
      });
    }
  }

  getStopController(): StwStopController | undefined {
    return this.stopController;
  }

  getStoppedWaiting(workerName: string): StoppedWaitingState | undefined {
    return this.store.getWorker(workerName)?.stoppedWaiting;
  }

  isWorkerStoppedWaiting(workerName: string): boolean {
    return Boolean(this.store.getWorker(workerName)?.stoppedWaiting);
  }

  private setStoppedWaitingOverlay(workerName: string, overlay: StoppedWaitingState): void {
    const now = Date.now();
    this.clearLeafIdleSuspendTimer(workerName);
    this.clearInPlaceRetryTimer(workerName);
    this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
    this.clearDetourProbeTimer(workerName);
    this.cancelInFlightDegenerationJudge(workerName);
    this.store.updateWorker(workerName, {
      stoppedWaiting: overlay,
      stateUpdatedAt: now,
    });
    this.stopController?.setWorkerStop(workerName, {
      mode: overlay.mode,
      requestedAt: overlay.requestedAt,
      ...(overlay.reason ? { reason: overlay.reason } : {}),
    });
    this.notifyUiChange(true);
  }

  private clearStoppedWaiting(workerName: string, reason?: string): boolean {
    this.stopController?.clearWorkerStop(workerName);
    const binding = this.store.getWorker(workerName);
    if (!binding?.stoppedWaiting) return false;
    this.store.updateWorker(workerName, {
      stoppedWaiting: undefined,
      stateUpdatedAt: Date.now(),
    });
    this.syncLeafIdleSuspendTimer(workerName);
    this.notifyUiChange(true);
    void this.store.appendLedger("worker_stop_cleared", {
      worker: workerName,
      ...(reason ? { reason } : {}),
    });
    return true;
  }

  private async deliverSoftStopToWorker(
    workerName: string,
  ): Promise<"pi-rpc" | "agy-cli" | "skipped"> {
    const binding = this.store.getWorker(workerName);
    const adapter = this.adapters.get(workerName);
    if (!binding || !adapter || binding.status === "offline") return "skipped";
    if (!binding.stoppedWaiting || binding.stoppedWaiting.mode !== "soft") return "skipped";
    if (adapter.capabilities.liveSteer) {
      const state = await this.getAdapterState(workerName).catch(() => undefined);
      try {
        if (state?.isStreaming) {
          await adapter.steer(getSoftStopDirective());
        } else {
          await adapter.followUp(getSoftStopDirective());
        }
      } catch {
        // Overlay remains active; do not abort or crash on transient delivery failure.
      }
      this.live.appendNotice(workerName, "⏹ soft-stop requested (graceful wind-down)", {
        activity: "stopping (soft)",
      });
      this.notifyUiChange(true);
      return "pi-rpc";
    }
    try {
      await adapter.clearQueue?.();
    } catch {
      // Best-effort queue clear for non-live-steer backends.
    }
    this.live.appendNotice(
      workerName,
      "⏹ soft-stop marked (followUpQueue/retries cleared; waiting for current turn to end naturally)",
      { activity: "stopping (agy-cli natural end)" },
    );
    this.notifyUiChange(true);
    return "agy-cli";
  }

  private flushDeferredSoftStops(): void {
    const toDeliver: string[] = [];
    for (const binding of this.store.listWorkers()) {
      const sw = binding.stoppedWaiting;
      if (!sw || sw.mode !== "soft" || !sw.pendingDeliveryAfterUnfreeze) continue;
      if (binding.status === "offline" || !this.adapters.has(binding.name)) continue;
      this.store.updateWorker(binding.name, {
        stoppedWaiting: { ...sw, pendingDeliveryAfterUnfreeze: false },
        stateUpdatedAt: Date.now(),
      });
      toDeliver.push(binding.name);
    }
    if (toDeliver.length === 0) return;
    for (const name of toDeliver) {
      void this.trackWriteOp(this.deliverSoftStopToWorker(name));
    }
  }

  async requestStop(
    mode: StoppedWaitingMode,
    options: { reason?: string } = {},
  ): Promise<StopRequestResult> {
    const result: StopRequestResult = {
      mode,
      stopped: [],
      queuedForUnfreeze: [],
      agyPendingNaturalEnd: [],
      agyAbortedForResume: [],
      skipped: [],
    };
    const now = Date.now();
    const currentlyPaused = this.isPaused();
    const reason = options.reason?.trim() || undefined;

    for (const binding of this.store.listWorkers()) {
      const name = binding.name;
      if (
        binding.status === "offline" ||
        binding.lifecycle === "discarded" ||
        binding.lifecycle === "suspended" ||
        !this.adapters.has(name)
      ) {
        continue;
      }
      if (this.isResidentProfile(binding.profile)) {
        result.skipped.push(`${name}: resident`);
        continue;
      }
      if (this.housekeepingWorkers.has(name)) {
        result.skipped.push(`${name}: housekeeping`);
        continue;
      }
      if (binding.status === "waiting_ask_tool" || this.pendingAsksFor(name).length > 0) {
        result.skipped.push(`${name}: waiting_ask_tool`);
        continue;
      }
      const existingStop = binding.stoppedWaiting;
      const hasActiveTask = this.ownsActiveTask(name);
      const isActiveStatus =
        binding.status !== "idle" && binding.status !== "error";
      const hasRetryTimer = this.inPlaceRetryTimers.has(name);
      if (!existingStop && !isActiveStatus && !hasActiveTask && !hasRetryTimer) {
        continue;
      }
      if (mode === "soft" && existingStop?.mode === "force") {
        result.skipped.push(`${name}: already force-stopped`);
        continue;
      }

      const adapter = this.adapters.get(name)!;
      if (mode === "soft") {
        const overlay: StoppedWaitingState = {
          mode: "soft",
          requestedAt: now,
          pendingDeliveryAfterUnfreeze: currentlyPaused,
          ...(reason ? { reason } : {}),
        };
        this.setStoppedWaitingOverlay(name, overlay);
        if (currentlyPaused) {
          this.live.appendNotice(name, "⏹ soft-stop queued for /unfreeze first beat", {
            activity: "stopped-waiting (queued for /unfreeze)",
          });
          this.notifyUiChange(true);
          result.queuedForUnfreeze.push(name);
        } else {
          const deliveredKind = await this.deliverSoftStopToWorker(name);
          if (deliveredKind === "agy-cli") result.agyPendingNaturalEnd.push(name);
          else if (deliveredKind === "pi-rpc") result.stopped.push(name);
        }
        await this.store.appendLedger("worker_stop_requested", {
          worker: name,
          mode: "soft",
          queuedForUnfreeze: currentlyPaused,
          ...(reason ? { reason } : {}),
        });
        continue;
      }

      // Hard stop (`force`)
      const overlay: StoppedWaitingState = {
        mode: "force",
        requestedAt: now,
        pendingDeliveryAfterUnfreeze: false,
        ...(reason ? { reason } : {}),
      };
      this.setStoppedWaitingOverlay(name, overlay);
      if (this.isPiRpcWorker(binding.backend)) {
        try {
          await adapter.clearQueue?.();
        } catch {
          // Best-effort RPC queue drain; stop-gate file already armed for tool_call terminate:true.
        }
        this.live.appendNotice(name, "⏹ force-stop armed (tool_call terminate + clearQueue)", {
          activity: "stopping (force)",
        });
        this.notifyUiChange(true);
        result.stopped.push(name);
      } else {
        // agy-cli: preserve remoteSessionId for -r resume and keep task non-terminal RUNNING.
        const remoteSessionId = adapter.getRemoteSessionId?.();
        if (remoteSessionId && binding.remoteSessionId !== remoteSessionId) {
          this.store.updateWorker(name, { remoteSessionId, stateUpdatedAt: Date.now() });
        }
        this.explicitAbortPending.add(name);
        try {
          await adapter.clearQueue?.();
        } catch {
          // Best-effort queue clear.
        }
        try {
          await adapter.abort();
        } finally {
          this.explicitAbortPending.delete(name);
        }
        const postRemoteId = adapter.getRemoteSessionId?.();
        if (postRemoteId && this.store.getWorker(name)?.remoteSessionId !== postRemoteId) {
          this.store.updateWorker(name, { remoteSessionId: postRemoteId, stateUpdatedAt: Date.now() });
        }
        if (this.pendingAsksFor(name).length === 0) {
          this.setObjectiveStatus(name, "idle");
        }
        this.live.appendNotice(
          name,
          "⏹ force-stop aborted agy-cli turn (remoteSessionId preserved; task stays RUNNING)",
          { activity: "stopped-waiting (force)", clearRunTimer: true },
        );
        this.notifyUiChange(true);
        result.agyAbortedForResume.push(name);
      }
      await this.store.appendLedger("worker_stop_requested", {
        worker: name,
        mode: "force",
        backend: binding.backend,
        ...(reason ? { reason } : {}),
      });
    }

    this.store.flushSync();
    return result;
  }

  async clearStop(workerName?: string): Promise<ClearStopResult> {
    const cleared: string[] = [];
    if (workerName) {
      if (this.clearStoppedWaiting(workerName, "stop_clear")) {
        cleared.push(workerName);
      }
    } else {
      for (const binding of this.store.listWorkers()) {
        if (binding.stoppedWaiting && this.clearStoppedWaiting(binding.name, "stop_clear")) {
          cleared.push(binding.name);
        }
      }
      this.stopController?.clearAll();
    }
    if (cleared.length > 0) this.store.flushSync();
    return { cleared };
  }

  private getPauseClock(): PauseClock | undefined {
    return this.stwController ?? getActivePauseClock();
  }

  isPaused(): boolean {
    return this.getPauseClock()?.isPaused() === true || isGloballyPaused();
  }

  getPausedOffsetMs(now = Date.now()): number {
    // P1-10: `now` must always be a wall-clock timestamp; never pass activeNow().
    const wallNow = Number.isFinite(now) ? now : Date.now();
    return this.getPauseClock()?.getPausedOffsetMs(wallNow) ?? 0;
  }

  /** Wall-clock time with all frozen intervals subtracted (for pause-invariant deadlines). */
  activeNow(): number {
    const now = this.nowMs();
    return now - this.getPausedOffsetMs(now);
  }

  /** Timeout whose remaining active duration freezes across pause segments. */
  private async pauseAwareWithTimeout<T>(op: Promise<T>, activeMs: number, label: string): Promise<T> {
    let timer: PauseAwareTimer | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = new PauseAwareTimer(() => reject(new Error(`${label} (${activeMs}ms)`)), activeMs);
    });
    void timeout.catch(() => {});
    try {
      return await Promise.race([op, timeout]);
    } finally {
      timer?.cancel();
    }
  }

  /** Gate RPC/IPC dispatch across the pause and stagger wave without ever rejecting. */
  async awaitPauseGate(signal?: AbortSignal): Promise<void> {
    if (this.stwController) {
      await this.stwController.awaitRelease(signal);
      return;
    }
    while (this.isPaused() && !signal?.aborted) {
      await pauseAwareSleep(STW_POLL_INTERVAL_MS, signal);
    }
  }

  /** Freeze or resume all kernel-managed timers and W/Δ anchors at a pause boundary. */
  onPauseStateChanged(paused: boolean): void {
    if (paused) {
      if (this.pauseStartedWallAt !== undefined) return;
      const now = Date.now();
      this.pauseStartedWallAt = now;
      this.pauseStartedOffsetMs = this.getPausedOffsetMs(now);
      // P1-1: freeze-entry prewarm. Lock anchors for every uncached worker/tool using
      // the closed (pre-freeze) paused offset so no historical freeze is double-charged
      // or missed on the first post-unfreeze sample (e.g. direct store writes / disk restore).
      const pausedAt = this.stwController?.getPauseState().pausedAt ?? now;
      const ongoingPausedMs = Math.max(0, now - pausedAt);
      const closedOffset = Math.max(0, this.getPausedOffsetMs(now) - ongoingPausedMs);
      for (const binding of this.store.listWorkers()) {
        const name = binding.name;
        if (
          binding.statusEnteredAt !== undefined &&
          this.statusEnteredActiveAtByWorker.get(name)?.wallTs !== binding.statusEnteredAt
        ) {
          const wallTs = Math.min(binding.statusEnteredAt, pausedAt);
          this.statusEnteredActiveAtByWorker.set(name, { wallTs: binding.statusEnteredAt, activeAt: wallTs - closedOffset });
        }
        if (
          binding.lastLlmReplyAt !== undefined &&
          this.lastLlmReplyActiveAtByWorker.get(name)?.wallTs !== binding.lastLlmReplyAt
        ) {
          const wallTs = Math.min(binding.lastLlmReplyAt, pausedAt);
          this.lastLlmReplyActiveAtByWorker.set(name, { wallTs: binding.lastLlmReplyAt, activeAt: wallTs - closedOffset });
        }
        for (const tool of this.activeToolsByWorker.get(name)?.values() ?? []) {
          if (!this.activeToolStartedActiveAt.has(tool)) {
            this.activeToolStartedActiveAt.set(tool, Math.min(tool.startedAt, pausedAt) - closedOffset);
          }
        }
      }
      for (const worker of this.store.listWorkers()) {
        const elapsed = this.live.settleWorkSegment(worker.name, now);
        if (elapsed !== undefined) {
          const binding = this.store.getWorker(worker.name);
          if (binding) {
            this.store.updateWorker(worker.name, {
              accumulatedWorkMs: Math.max(0, Math.floor((binding.accumulatedWorkMs ?? 0) + elapsed)),
              ...(binding.status !== worker.status ? { stateUpdatedAt: now } : {}),
            });
          }
        }
      }
    } else {
      // M10.4b: deliver soft-stop directives queued during /freeze on the very first beat of /unfreeze.
      this.flushDeferredSoftStops();
      if (this.pauseStartedWallAt === undefined) return;
      const now = Date.now();
      const delta = Math.max(0, this.getPausedOffsetMs(now) - (this.pauseStartedOffsetMs ?? 0));
      this.pauseStartedWallAt = undefined;
      this.pauseStartedOffsetMs = undefined;
      this.live.shiftTimers(delta, now);
      // P1-8: resume the W work segment for active workers after anchors were shifted.
      for (const worker of this.store.listWorkers()) {
        if (isActiveWorkStatus(worker.status)) {
          this.live.resumeWorkSegment(worker.name, now);
        }
      }
      if (this.modelPriority instanceof ModelPriorityManager) {
        this.modelPriority.shiftCooldowns(delta);
      }
      // P1-9: reset agy zero-activity probe baselines via the adapter's explicit method.
      for (const [name, adapter] of this.adapters.entries()) {
        const reset = (adapter as unknown as { resetProbeBaseline?: () => void }).resetProbeBaseline;
        if (typeof reset === "function") {
          try {
            reset.call(adapter);
          } catch {
            // Best-effort baseline reset.
          }
        }
        void name;
      }
      this.resyncAllLeafIdleSuspendTimers();
    }
    for (const entry of this.inPlaceRetryTimers.values()) {
      if (paused) entry.timer.pause();
      else entry.timer.resume();
    }
    for (const entry of this.detourProbeTimers.values()) {
      if (paused) entry.timer.pause();
      else entry.timer.resume();
    }
    for (const entry of this.leafIdleSuspendTimers.values()) {
      if (paused) entry.timer.pause();
      else entry.timer.resume();
    }
    for (const record of this.deferredErrorByWorker.values()) {
      if (paused) record.timer.pause();
      else record.timer.resume();
    }
    for (const state of this.residentSupervisor.values()) {
      if (paused) {
        state.recoveryTimer?.pause();
        state.lazyEnsureTimer?.pause();
      } else {
        state.recoveryTimer?.resume();
        state.lazyEnsureTimer?.resume();
      }
    }
    this.notifyUiChange(true);
  }

  private pauseStartedWallAt?: number;
  private pauseStartedOffsetMs?: number;

  flushStateSync(): void {
    this.store.flushSync();
  }

  getMainSession(): { id: string; file?: string } | undefined {
    return this.mainSession;
  }

  getSessionsRoot(): string | undefined {
    const candidate = this.sessionsRoot ?? this.options.sessionsRoot;
    if (!candidate?.trim()) return undefined;
    if (isShippedPackageSessionsPath(candidate, { profileDir: this.profileDir })) {
      return resolvePersistentSessionsRoot({
        profileDir: this.profileDir,
        sessionsRoot: candidate,
        runtimeSessionsRoot: this.activePolicy?.runtimeSessionsRoot,
      });
    }
    return candidate;
  }

  getTopologyLimits(): TopologyLimits {
    return { ...this.limits };
  }

  getAllowRootLeafWorkers(): boolean {
    return this.allowRootLeafWorkers;
  }

  private isResidentProfile(profile?: string): boolean {
    const policy = findProfilePolicy(this.topology, profile);
    return policy?.enabled !== false && policy?.resident === true;
  }

  private isSilentLifecycleWorker(workerName: string): boolean {
    const binding = this.store.getWorker(workerName);
    if (!binding) return false;
    return findProfilePolicy(this.topology, binding.profile)?.silentLifecycle === true;
  }

  private clearNotifiedErrorKeys(workerName: string): void {
    this.verificationReportedCrashWorkers.delete(workerName);
    const prefix = `${workerName}:`;
    for (const key of [...this.notifiedErrorKeys]) {
      if (key.startsWith(prefix)) this.notifiedErrorKeys.delete(key);
    }
    for (const key of [...this.escalatedErrorKeys]) {
      if (key.startsWith(prefix)) this.escalatedErrorKeys.delete(key);
    }
  }

  /** Bounded insertion-ordered dedupe set: evicts oldest entries beyond MAX_SYNC_DELIVERED_ASKS. */
  private rememberDeliveredAsk(requestId: string): void {
    this.syncDeliveredAsks.add(requestId);
    if (this.syncDeliveredAsks.size > MAX_SYNC_DELIVERED_ASKS) {
      const overflow = this.syncDeliveredAsks.size - MAX_SYNC_DELIVERED_ASKS;
      let removed = 0;
      for (const key of this.syncDeliveredAsks) {
        this.syncDeliveredAsks.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  private getTurnToolCallCount(workerName: string): number {
    return this.telemetryByWorker.get(workerName)?.tools.length ?? 0;
  }

  private buildRecentToolSummary(workerName: string): string | undefined {
    const tools = this.telemetryByWorker.get(workerName)?.tools;
    if (!tools || tools.length === 0) return undefined;
    const recent = tools.slice(-5);
    const parts = recent.map((t) => {
      let desc = t.toolName;
      if (t.argSummary) desc += `(${t.argSummary})`;
      if (t.resultChars !== undefined) desc += `[${formatBytesOrChars(t.resultChars)}]`;
      if (t.isError) desc += `[error]`;
      return desc;
    });
    const joined = parts.join("; ");
    return joined.length > 400 ? `${joined.slice(0, 397)}...` : joined;
  }

  private buildRecentErrorPreview(rawError: string | undefined): string | undefined {
    if (!rawError) return undefined;
    const trimmed = rawError.trim();
    if (!trimmed) return undefined;
    if (trimmed.length <= 600) return trimmed;
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length <= 2) {
      return `${trimmed.slice(0, 250)}\n...[error truncated]...\n${trimmed.slice(-300)}`;
    }
    const firstLine = lines[0]!.slice(0, 250);
    const lastLine = lines[lines.length - 1]!.slice(0, 300);
    return `${firstLine}\n...[error lines omitted]...\n${lastLine}`;
  }

  private emitBridgeEvent(rawEvent: BridgeEvent): void {
    const worker = rawEvent.worker;
    const binding = worker ? this.store.getWorker(worker) : undefined;
    const backend = rawEvent.backend ?? binding?.backend;
    const profile = rawEvent.profile ?? binding?.profile;
    const parent = rawEvent.parent ?? binding?.parent;
    const contextUsage = worker ? this.getEffectiveContextUsage(worker) : undefined;
    const contextTokens = rawEvent.contextTokens ?? contextUsage?.usedTokens;
    const contextWindow =
      rawEvent.contextWindow ??
      contextUsage?.contextWindow ??
      (worker ? this.resolveContextWindow(worker) : undefined);
    const toolCallCount =
      rawEvent.toolCallCount ?? (worker ? this.getTurnToolCallCount(worker) : undefined);
    const recentToolSummary =
      rawEvent.recentToolSummary ?? (worker ? this.buildRecentToolSummary(worker) : undefined);
    const isErrorEvent =
      rawEvent.type === "worker_error" || rawEvent.type === "probe_back_failed";
    const errorSource = rawEvent.errorMessage || (isErrorEvent ? rawEvent.reason : undefined);
    const recentErrorPreview =
      rawEvent.recentErrorPreview ?? this.buildRecentErrorPreview(errorSource);

    const event: BridgeEvent = {
      ...rawEvent,
      eventType: rawEvent.eventType ?? rawEvent.type,
      ...(backend !== undefined ? { backend } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(toolCallCount !== undefined ? { toolCallCount } : {}),
      ...(recentToolSummary !== undefined ? { recentToolSummary } : {}),
      ...(recentErrorPreview !== undefined ? { recentErrorPreview } : {}),
    };

    const policy = this.activePolicy;
    const handlers: Array<{ fn: (event: BridgeEvent) => unknown; thisArg: unknown }> = [];
    if (this.options.onBridgeEvent) {
      handlers.push({ fn: this.options.onBridgeEvent, thisArg: this.options });
    }
    if (typeof policy?.onBridgeEvent === "function") {
      handlers.push({ fn: policy.onBridgeEvent, thisArg: policy });
    }
    for (const { fn, thisArg } of handlers) {
      try {
        void Promise.resolve(fn.call(thisArg, event)).catch(() => {});
      } catch {
        // Best-effort policy broadcast; observer errors must never break the kernel.
      }
    }
  }

  /**
   * Zero-allocation gate: no frame string is built unless a policy actually has an
   * active watcher. Resident and lifecycle-silent profiles are skipped to prevent
   * self-referential observation loops.
   */
  private shouldEmitOutputFrame(workerName: string): boolean {
    const policy = this.activePolicy;
    const onFrame = policy?.onWorkerOutputFrame;
    const hasWatchers = policy?.hasActiveOutputWatchers;
    if (typeof onFrame !== "function" || typeof hasWatchers !== "function") {
      return false;
    }
    try {
      if (!hasWatchers.call(policy)) return false;
    } catch {
      return false;
    }
    const binding = this.store.getWorker(workerName);
    if (!binding) return false;
    const profileSpec = findProfilePolicy(this.topology, binding.profile);
    if (profileSpec?.resident === true || profileSpec?.silentLifecycle === true) return false;
    return true;
  }

  private emitOutputFrame(frame: WorkerOutputFrame): void {
    const policy = this.activePolicy;
    const fn = policy?.onWorkerOutputFrame;
    if (typeof fn !== "function") return;
    try {
      void Promise.resolve(fn.call(policy, frame)).catch(() => {});
    } catch {
      // Best-effort observation hook; never disturb the stream reader.
    }
  }

  private emitOutputFrameFromHook(
    worker: string,
    source: WorkerOutputFrameSource,
    text: string,
    extras: { taskId?: string; toolName?: string; isError?: boolean } = {},
  ): void {
    if (!this.shouldEmitOutputFrame(worker)) return;
    const binding = this.store.getWorker(worker);
    this.emitOutputFrame({
      worker,
      ...(binding?.profile ? { profile: binding.profile } : {}),
      ...(binding?.backend ? { backend: binding.backend } : {}),
      ...(binding?.parent ? { parent: binding.parent } : {}),
      ...(extras.taskId ? { taskId: extras.taskId } : {}),
      source,
      text,
      ...(extras.toolName ? { toolName: extras.toolName } : {}),
      ...(extras.isError !== undefined ? { isError: extras.isError } : {}),
      at: Date.now(),
    });
  }

  /** Accumulate whole-turn output tokens from message_end (usage.output or ceil(chars/4) estimate). */
  private accumulateTurnOutputTokens(workerName: string, message: Record<string, unknown>): void {
    const prev = this.turnOutputTokensByWorker.get(workerName) ?? { tokens: 0, estimated: false };
    const reported = extractMessageOutputTokens(message);
    if (reported !== undefined) {
      this.turnOutputTokensByWorker.set(workerName, {
        tokens: prev.tokens + reported,
        estimated: prev.estimated,
      });
      return;
    }
    // Text estimate only counts message body: an error-only message (empty content,
    // errorMessage present) produced no model output and must not inflate output tokens.
    const chars = estimateMessageChars(message, { includeErrorMessage: false });
    if (chars <= 0) return;
    this.turnOutputTokensByWorker.set(workerName, {
      tokens: prev.tokens + Math.ceil(chars / 4),
      estimated: true,
    });
  }

  listWorkerBindings(): WorkerBinding[] {
    return this.store.listWorkers().map((worker) => ({ ...worker, children: [...worker.children] }));
  }

  listWorkers(): HostWorkerSummary[] {
    return this.store.listWorkers().map((worker) => ({
      name: worker.name,
      ...(worker.profile ? { profile: worker.profile } : {}),
      ...(worker.backend ? { backend: worker.backend } : {}),
      ...(worker.parent ? { parent: worker.parent } : {}),
      status: String(worker.status),
      lifecycle: String(worker.lifecycle ?? "active"),
      ...(worker.sessionFile ? { sessionFile: worker.sessionFile } : {}),
      ...(worker.contextUsage?.usedTokens !== undefined
        ? { contextTokens: worker.contextUsage.usedTokens }
        : {}),
      ...(worker.contextUsage?.contextWindow !== undefined
        ? { contextWindow: worker.contextUsage.contextWindow }
        : {}),
      ...(worker.profile ? { resident: this.isResidentProfile(worker.profile) } : {}),
      ...(worker.capabilityBook?.selfCompaction !== undefined
        ? { selfCompaction: worker.capabilityBook.selfCompaction }
        : {}),
      ...(worker.stoppedWaiting ? { stoppedWaiting: true } : {}),
    }));
  }

  /**
   * Rotate a worker's JSONL session file into an archive shard during an idle window.
   * Never interrupts a running turn: busy workers are rejected before any file I/O.
   */
  async rotateWorkerSession(
    target: string,
    options: WorkerSessionRotationOptions = {},
  ): Promise<WorkerSessionRotationResult> {
    this.assertSessionWritable("rotateWorkerSession");
    if (this.rotationInFlight.has(target) || this.physicalPruneInFlight.has(target)) {
      return { rotated: false, reason: "worker_busy", worker: target };
    }
    const op = this.performRotateWorkerSession(target, options);
    this.rotationInFlight.set(target, op);
    try {
      return await op;
    } finally {
      if (this.rotationInFlight.get(target) === op) {
        this.rotationInFlight.delete(target);
      }
      this.syncLeafIdleSuspendTimer(target);
    }
  }

  private async performRotateWorkerSession(
    target: string,
    options: WorkerSessionRotationOptions = {},
  ): Promise<WorkerSessionRotationResult> {
    const binding = this.store.getWorker(target);
    if (!binding) throw new Error(`Unknown worker: ${target}`);
    if (target === this.getRootActor()) {
      throw new Error(`Cannot rotate root actor session: ${target}`);
    }
    if (binding.status === "offline") {
      throw new Error(`Cannot rotate offline worker: ${target}`);
    }
    if (!this.isPiRpcWorker(binding.backend)) {
      throw new Error(`Session rotation requires pi-rpc backend: ${target}`);
    }
    const adapter = this.adapters.get(target);
    if (!adapter?.switchSession) {
      throw new Error(`Adapter does not support session switching: ${target}`);
    }

    let state: RpcSessionState;
    try {
      state = await this.getAdapterState(target);
    } catch {
      return { rotated: false, reason: "worker_busy", worker: target };
    }
    if (
      state.isStreaming ||
      this.isWorkerStopped(target) ||
      binding.status === "waiting_llm" ||
      binding.status === "running_tool" ||
      binding.status === "waiting_ask_tool" ||
      this.pendingAsksFor(target).length > 0 ||
      (this.pendingToolsByWorker.get(target)?.size ?? 0) > 0 ||
      this.inFlightDelivery.has(target)
    ) {
      return { rotated: false, reason: "worker_busy", worker: target };
    }

    const sessionFile = binding.sessionFile;
    if (!sessionFile) throw new Error(`Worker ${target} has no session file`);
    let bytesBefore = 0;
    let entriesBefore = 0;
    try {
      const contents = await readFile(sessionFile, "utf8");
      bytesBefore = Buffer.byteLength(contents, "utf8");
      entriesBefore = contents.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    } catch {
      // A missing or unreadable file counts as empty for threshold purposes.
    }
    const meetsMinBytes = options.minBytes !== undefined && bytesBefore >= options.minBytes;
    const meetsMinEntries = options.minEntries !== undefined && entriesBefore >= options.minEntries;
    if (
      (options.minBytes !== undefined || options.minEntries !== undefined) &&
      !meetsMinBytes &&
      !meetsMinEntries
    ) {
      return {
        rotated: false,
        reason: "below_threshold",
        worker: target,
        bytesBefore,
        entriesBefore,
      };
    }

    const dir = dirname(sessionFile);
    // Re-check after the async read: the worker may have become busy while we
    // measured the session file, before touching disk.
    const latestBeforeRename = this.store.getWorker(target);
    let stateBeforeRename: RpcSessionState | undefined;
    try {
      stateBeforeRename = await this.getAdapterState(target);
    } catch {
      return { rotated: false, reason: "worker_busy", worker: target };
    }
    if (
      stateBeforeRename.isStreaming ||
      this.isWorkerStopped(target) ||
      !latestBeforeRename ||
      latestBeforeRename.status === "offline" ||
      latestBeforeRename.status === "waiting_llm" ||
      latestBeforeRename.status === "running_tool" ||
      latestBeforeRename.status === "waiting_ask_tool" ||
      this.pendingAsksFor(target).length > 0 ||
      (this.pendingToolsByWorker.get(target)?.size ?? 0) > 0 ||
      this.inFlightDelivery.has(target)
    ) {
      return { rotated: false, reason: "worker_busy", worker: target };
    }

    const stem = basename(sessionFile, ".jsonl");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let archiveFile = join(dir, `${stem}-archive-${stamp}.jsonl`);
    for (let suffix = 1; existsSync(archiveFile); suffix += 1) {
      archiveFile = join(dir, `${stem}-archive-${stamp}-${suffix}.jsonl`);
    }
    await rename(sessionFile, archiveFile);

    const sessionsRoot = this.getSessionsRoot();
    const mainSession = this.mainSession;
    if (!sessionsRoot || !mainSession) {
      await rename(archiveFile, sessionFile);
      throw new Error(`Cannot allocate a replacement session for ${target}`);
    }
    let nextSessionFile: string;
    let allocatedSessionFile: string | undefined;
    try {
      nextSessionFile = await allocateWorkerSession(
        sessionsRoot,
        mainSession.id,
        mainSession.file,
        target,
        this.store.getMode().epoch,
      );
      allocatedSessionFile = nextSessionFile;
      await writeSessionMeta(sessionsRoot, mainSession.id, mainSession.file, process.pid);
      await adapter.switchSession(nextSessionFile);
    } catch (err) {
      await rename(archiveFile, sessionFile);
      if (allocatedSessionFile) {
        try {
          await unlink(allocatedSessionFile);
        } catch {
          // Ignore an allocation that never reached disk.
        }
      }
      throw err;
    }

    const latestAfterSwitch = this.store.getWorker(target);
    if (
      !latestAfterSwitch ||
      this.isWorkerStopped(target) ||
      latestAfterSwitch.status === "offline"
    ) {
      // The worker was unbound or stopped while the switch was in flight; undo
      // the disk/adapter move so the store remains authoritative. Restore the
      // original file on disk first: switching the adapter back while the
      // original still lives under the archive name would leave it pointing at
      // a path that does not exist.
      try {
        await rename(archiveFile, sessionFile);
      } catch {
        // Ignore cleanup failures.
      }
      try {
        await unlink(nextSessionFile);
      } catch {
        // Ignore cleanup failures.
      }
      try {
        await adapter.switchSession(sessionFile);
      } catch {
        // Adapter may already have been torn down.
      }
      return { rotated: false, reason: "worker_busy", worker: target };
    }

    const rawMax = options.maxArchiveShards;
    const maxShards =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(1, Math.floor(rawMax))
        : 2;
    // Rotation allocates a brand-new random stem every turn, so shards from older
    // sessions cannot be found by string prefix alone. Gather them from the
    // persisted list, the freshly renamed shard, and same-stem disk shards.
    const candidates = new Map<string, { file: string; mtime: number; rank: number }>();
    const remember = async (file: string, rank: number): Promise<void> => {
      const key = normalizeSessionPathKey(file);
      if (candidates.has(key)) return;
      try {
        const info = await stat(file);
        if (!info.isFile()) return;
        candidates.set(key, { file, mtime: info.mtimeMs, rank });
      } catch {
        // Ignore shards that vanished during the sweep.
      }
    };
    // The just-created shard wins same-millisecond ties over older shards.
    await remember(archiveFile, 0);
    const current = this.store.getWorker(target);
    for (const file of current?.archiveSessionFiles ?? []) {
      if (typeof file === "string" && file.trim()) await remember(file, 1);
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(`${stem}-archive-`) || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      await remember(join(dir, entry.name), 1);
    }
    const archives = [...candidates.values()].sort(
      (a, b) => b.mtime - a.mtime || a.rank - b.rank || b.file.localeCompare(a.file),
    );
    const prunedArchives: string[] = [];
    for (const archive of archives.slice(maxShards)) {
      try {
        await unlink(archive.file);
        prunedArchives.push(archive.file);
      } catch {
        // Ignore shards already removed by another cleanup path.
      }
    }
    const retainedArchiveFiles = archives.slice(0, maxShards).map((archive) => archive.file);
    this.store.updateWorker(target, {
      sessionFile: nextSessionFile,
      archiveSessionFiles: retainedArchiveFiles,
    });

    return {
      rotated: true,
      ...(options.reason ? { reason: options.reason } : {}),
      worker: target,
      previousSessionFile: sessionFile,
      archiveFile,
      nextSessionFile,
      prunedArchives,
      bytesBefore,
      entriesBefore,
    };
  }

  /**
   * Record a worker in the per-session discard ledger whenever it enters
   * offline(discarded). Grace-window observability and GC read this ledger even
   * after the worker has been stripped from `store.workers`.
   */
  private recordDiscardLedger(name: string, discardedAt?: number): void {
    const root = this.getSessionsRoot();
    const main = this.mainSession;
    if (!root || !main) return;
    const binding = this.store.getWorker(name);
    if (!binding) return;
    const at = discardedAt ?? binding.discardedAt ?? Date.now();
    const task = this.store
      .listTasks()
      .filter((item) => item.worker === name)
      .sort((a, b) => (b.stateUpdatedAt ?? b.dispatchedAt) - (a.stateUpdatedAt ?? a.dispatchedAt))[0];
    const entry: DiscardLedgerEntry = {
      name,
      profile: binding.profile,
      backend: binding.backend,
      discardedAt: at,
      ...(binding.parent ? { parent: binding.parent } : {}),
      ...(binding.model ? { model: binding.model } : {}),
      ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
      ...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
      ...(binding.archiveSessionFiles?.length
        ? { archiveSessionFiles: binding.archiveSessionFiles }
        : {}),
      ...(binding.lastError ? { lastError: binding.lastError } : {}),
      ...(task?.lastAssistantText ? { lastTaskSummary: task.lastAssistantText.slice(0, 400) } : {}),
      ...(binding.contextUsage ? { contextUsage: binding.contextUsage } : {}),
    };
    try {
      upsertDiscardLedgerEntry(root, main.id, entry);
    } catch {
      // Best-effort observability ledger; never block a discard transition.
    }
  }

  /** Remove workers from the discard ledger after physical GC collection. */
  forgetDiscardLedger(names: string[]): void {
    const root = this.getSessionsRoot();
    const main = this.mainSession;
    if (!root || !main || names.length === 0) return;
    try {
      removeDiscardLedgerEntries(root, main.id, names);
    } catch {
      // Best-effort.
    }
  }

  /** Read the current session's discard ledger. */
  getDiscardLedger(): Record<string, DiscardLedgerEntry> {
    const root = this.getSessionsRoot();
    const main = this.mainSession;
    if (!root || !main) return {};
    try {
      return readDiscardLedger(root, main.id).entries;
    } catch {
      return {};
    }
  }

  /**
   * Structured view of grace-window discarded workers for `task_status`. Non-root
   * callers only see ledger entries they are allowed to observe.
   */
  getRecentlyDiscarded(options: {
    now?: number;
    graceMs?: number;
    caller?: string;
    policyGraceMs?: number;
  } = {}): Array<DiscardLedgerEntry & { remainingGraceMin: number }> {
    const now = options.now ?? Date.now();
    const graceMs =
      options.graceMs ??
      options.policyGraceMs ??
      this.activePolicy?.discardGraceMs ??
      DEFAULT_DISCARD_GC_GRACE_MS;
    const caller = options.caller ?? this.getRootActor();
    const rootActor = this.getRootActor();
    const workers = this.store.listWorkers();
    const byName = new Map(workers.map((worker) => [worker.name, worker]));
    const callerBinding = byName.get(caller);
    const callerPolicy = findProfilePolicy(this.topology, callerBinding?.profile);
    const globalObserver = callerPolicy?.observationScope === "all";
    const result: Array<DiscardLedgerEntry & { remainingGraceMin: number }> = [];
    for (const entry of Object.values(this.getDiscardLedger())) {
      const age = now - entry.discardedAt;
      // A negative age means discardedAt is ahead of `now` (minor clock skew):
      // keep the entry grace-protected instead of hiding it from observers.
      if (age >= graceMs) continue;
      if (caller !== rootActor && !globalObserver) {
        const allowed =
          entry.parent === caller ||
          (entry.parent ? descendants(workers, caller).includes(entry.parent) : false);
        if (!allowed) continue;
      }
      result.push({
        ...entry,
        remainingGraceMin: Math.max(1, Math.ceil((graceMs - Math.max(0, age)) / 60_000)),
      });
    }
    return result.sort((a, b) => b.discardedAt - a.discardedAt);
  }

  /** Persist silently archived legacy nodes once, including parent-child pruning. */
  archiveResumeIncompatibleWorkers(workers: WorkerBinding[]): void {
    if (workers.length === 0) return;
    const now = Date.now();
    const archivedNames = new Set(workers.map((worker) => worker.name));
    const patches: Array<{ name: string; patch: Partial<WorkerBinding> }> = workers.map((worker) => ({
      name: worker.name,
      patch: {
        status: "offline" as const,
        lifecycle: "discarded" as const,
        offlineReason: "legacy_incompatible" as const,
        discardedAt: now,
        stateUpdatedAt: now,
      },
    }));
    for (const parentName of new Set(workers.map((worker) => worker.parent).filter(Boolean))) {
      const parent = this.store.getWorker(parentName!);
      if (!parent || archivedNames.has(parent.name)) continue;
      patches.push({
        name: parent.name,
        patch: {
          children: parent.children.filter((child) => !archivedNames.has(child)),
          stateUpdatedAt: now,
        },
      });
    }
    this.store.patchWorkers(patches);
    for (const worker of workers) this.recordDiscardLedger(worker.name, worker.discardedAt ?? now);
    this.store.flushSync();
  }

  removeWorkersForGc(
    names: string[],
    options: { removeTasks?: boolean } = {},
  ): { workers: string[]; tasks: string[] } {
    // Resident profile nodes are protected from GC removal.
    const removable = names.filter((name) => {
      const binding = this.store.getWorker(name);
      return !binding || !this.isResidentProfile(binding.profile);
    });
    if (removable.length === 0) return { workers: [], tasks: [] };
    for (const name of removable) {
      this.clearInPlaceRetryTimer(name);
      this.clearLeafIdleSuspendTimer(name);
    this.clearRunningToolTimer(name);
      this.inPlaceErrorRetryAttemptsByWorker.delete(name);
    }
    const result = this.store.removeWorkers(removable, options);
    for (const name of result.workers) {
      this.clearInPlaceRetryTimer(name);
      this.clearLeafIdleSuspendTimer(name);
    this.clearRunningToolTimer(name);
      this.inPlaceErrorRetryAttemptsByWorker.delete(name);
      this.pendingAskNoticesByWorker.delete(name);
      this.unpairedAskToolCallIdsByWorker.delete(name);
      this.injectTailByWorker.delete(name);
      this.directSteerWokenPendingIdle.delete(name);
      this.pendingPhysicalPrune.delete(name);
      this.physicalPruneRetries.delete(name);
      this.clearDetourProbeTimer(name);
      this.detourStateByWorker.delete(name);
      this.settlementHoldAttemptsByWorker.delete(name);
      this.turnOutputTokensByWorker.delete(name);
      this.clearNotifiedErrorKeys(name);
      this.unsubscribers.get(name)?.();
      this.unsubscribers.delete(name);
      this.adapters.delete(name);
      this.ipcTokens.delete(name);
      this.live.setActivity(name, "offline", undefined, true);
    }
    if (result.workers.length > 0) {
      this.forgetDiscardLedger(result.workers);
      this.notifyUiChange(true);
    }
    return result;
  }

  issueIpcToken(worker: string): string {
    const existing = this.ipcTokens.get(worker);
    if (existing) return existing;
    const token = randomBytes(24).toString("hex");
    this.ipcTokens.set(worker, token);
    return token;
  }

  resolveIpcCaller(token: string): string | undefined {
    for (const [worker, value] of this.ipcTokens) {
      if (value === token) return worker;
    }
    return undefined;
  }

  isWorkerOnline(worker: string): boolean {
    return this.adapters.has(worker);
  }

  /** Deliver a cross-layer notice into an online worker without writing a delegation event. */
  private serializeWorkerInject<T>(worker: string, op: () => Promise<T>): Promise<T> {
    const prev = this.injectTailByWorker.get(worker) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(op);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.injectTailByWorker.set(worker, tail);
    void tail.then(() => {
      if (this.injectTailByWorker.get(worker) === tail) {
        this.injectTailByWorker.delete(worker);
      }
    });
    return next;
  }

  private isWorkerWaitingAsk(worker: string): boolean {
    const binding = this.store.getWorker(worker);
    return binding?.status === "waiting_ask_tool" || this.pendingAsksFor(worker).length > 0;
  }

  private queuePendingAskNotice(worker: string, text: string): void {
    const list = this.pendingAskNoticesByWorker.get(worker) ?? [];
    list.push(text);
    this.pendingAskNoticesByWorker.set(worker, list);
    const activeTaskId = this.activeTaskByWorker.get(worker);
    const preview = (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 120);
    this.live.appendNotice(
      worker,
      `⏸ Queued notice while waiting_ask_tool (queued=${list.length}): ${preview}`,
      { ...(activeTaskId ? { taskId: activeTaskId } : {}) },
    );
    this.notifyUiChange(false);
  }

  private async deliverWorkerInjection(worker: string, text: string): Promise<boolean> {
    if (this.disposed) return false;
    const adapter = this.adapters.get(worker);
    if (!adapter) return false;
    this.clearInPlaceRetryTimer(worker);
    this.inPlaceErrorRetryAttemptsByWorker.delete(worker);
    try {
      const binding = this.store.getWorker(worker);
      const state = await adapter.getState();
      if (state.isStreaming) {
        try {
          await adapter.followUp(text);
          this.recordLastTriggerInput(worker, text);
          const trimmedInjection = text.trimStart();
          if (
            !this.lastPromptByWorker.get(worker) ||
            trimmedInjection.startsWith("[Subworker Turn Settled]") ||
            trimmedInjection.startsWith("[Task") ||
            trimmedInjection.startsWith("[Steer")
          ) {
            this.lastPromptByWorker.set(worker, text);
          }
          this.bumpTurnGeneration(worker);
          return true;
        } catch {
          if (this.isWorkerWaitingAsk(worker)) {
            this.queuePendingAskNotice(worker, text);
            return true;
          }
          return false;
        }
      }
      if (this.isWorkerWaitingAsk(worker)) {
        this.queuePendingAskNotice(worker, text);
        return true;
      }
      if (binding?.status === "pending_idle") {
        try {
          await this.wakeDormantWithPrompt(worker, text);
          return true;
        } catch {
          // Streaming may have started concurrently via directSteer; fall back to followUp
          // without reverting waiting_llm status.
          const latestState = await adapter.getState().catch(() => undefined);
          if (latestState?.isStreaming) {
            await adapter.followUp(text);
            this.recordLastTriggerInput(worker, text);
            const trimmedInjection = text.trimStart();
            if (
              !this.lastPromptByWorker.get(worker) ||
              trimmedInjection.startsWith("[Subworker Turn Settled]") ||
              trimmedInjection.startsWith("[Task") ||
              trimmedInjection.startsWith("[Steer")
            ) {
              this.lastPromptByWorker.set(worker, text);
            }
            this.bumpTurnGeneration(worker);
            return true;
          }
          if (this.isWorkerWaitingAsk(worker)) {
            this.queuePendingAskNotice(worker, text);
            return true;
          }
          return false;
        }
      }
      // Idle / plain prompt path: drain any pending idle-window physical prune first so
      // the prompt never lands on a session file about to be rewritten.
      await this.awaitPendingPhysicalPrune(worker);
      if (this.disposed || !this.adapters.has(worker)) return false;
      const refreshedBinding = this.store.getWorker(worker) ?? binding;
      const prevStatus = refreshedBinding?.status;
      this.setObjectiveStatus(worker, "waiting_llm");
      this.recordLastTriggerInput(worker, text);
      this.lastPromptByWorker.set(worker, text);
      this.bumpTurnGeneration(worker);
      try {
        await adapter.prompt(text);
        return true;
      } catch {
        const latestState = await adapter.getState().catch(() => undefined);
        if (latestState?.isStreaming) {
          await adapter.followUp(text);
          this.recordLastTriggerInput(worker, text);
          return true;
        }
        if (
          prevStatus &&
          prevStatus !== "waiting_llm" &&
          this.store.getWorker(worker)?.status === "waiting_llm"
        ) {
          this.setObjectiveStatus(worker, prevStatus);
        }
        if (this.isWorkerWaitingAsk(worker)) {
          this.queuePendingAskNotice(worker, text);
          return true;
        }
        return false;
      }
    } catch {
      return false;
    }
  }

  private async flushPendingAskNotices(worker: string): Promise<void> {
    if (this.disposed || !this.adapters.has(worker)) return;
    await this.serializeWorkerInject(worker, async () => {
      if (this.disposed || !this.adapters.has(worker) || this.isWorkerWaitingAsk(worker)) {
        return;
      }
      const queued = this.pendingAskNoticesByWorker.get(worker);
      if (!queued || queued.length === 0) return;
      this.pendingAskNoticesByWorker.delete(worker);

      for (let i = 0; i < queued.length; i += 1) {
        if (this.disposed || !this.adapters.has(worker)) return;
        if (this.isWorkerWaitingAsk(worker)) {
          const existing = this.pendingAskNoticesByWorker.get(worker) ?? [];
          this.pendingAskNoticesByWorker.set(worker, [...queued.slice(i), ...existing]);
          return;
        }
        const delivered = await this.deliverWorkerInjection(worker, queued[i]!);
        if (!delivered) {
          if (!this.disposed && this.adapters.has(worker)) {
            const existing = this.pendingAskNoticesByWorker.get(worker) ?? [];
            this.pendingAskNoticesByWorker.set(worker, [...queued.slice(i), ...existing]);
          }
          return;
        }
      }
    });
  }

  async injectToWorker(worker: string, text: string): Promise<boolean> {
    if (this.disposed || !this.adapters.has(worker)) return false;
    return this.serializeWorkerInject(worker, () => this.deliverWorkerInjection(worker, text));
  }

  private authorize(caller: string, target: string, action: IpcAction, args: Record<string, unknown> = {}): void {
    // Grace-window discarded workers may be absent from store.workers but remain
    // observable offline via the discard ledger. Allow read-only history for the
    // root actor and observers (mirrors getRecentlyDiscarded authorization).
    if (action === "history" && !this.store.getWorker(target)) {
      const ledgerEntry = this.getDiscardLedger()[target];
      if (ledgerEntry?.sessionFile) {
        const rootActor = this.getRootActor();
        const workers = this.store.listWorkers();
        const callerBinding = workers.find((worker) => worker.name === caller);
        const callerPolicy = findProfilePolicy(this.topology, callerBinding?.profile);
        const allowed =
          caller === rootActor ||
          callerPolicy?.observationScope === "all" ||
          ledgerEntry.parent === caller ||
          (ledgerEntry.parent ? descendants(workers, caller).includes(ledgerEntry.parent) : false);
        if (!allowed) throw new IpcForbiddenError(`${caller} cannot observe discarded worker ${target}`);
        return;
      }
    }
    const decision = canControl(caller, target, action, this.store.listWorkers(), this.limits, {
      parent: typeof args.parent === "string" ? args.parent : caller,
      profile: typeof args.profile === "string" ? args.profile : undefined,
      tools: Array.isArray(args.tools) ? args.tools.filter((t): t is string => typeof t === "string") : undefined,
      allowRootLeafWorkers: this.allowRootLeafWorkers,
      topology: this.topology,
    });
    if (!decision.allowed) throw new IpcForbiddenError(decision.reason ?? "Action not allowed");
  }

  private isPiRpcWorker(backend?: string): boolean {
    if (!backend) return true;
    return this.registry.normalizeId(backend) === "pi-rpc" && isPiRpcBackendId(backend);
  }

  private getWorkerCooldownStatus(
    binding: Pick<WorkerBinding, "backend" | "profile">,
  ): ModelCooldownStatus | undefined {
    if (!this.isPiRpcWorker(binding.backend)) return undefined;
    return this.modelPriority.getCooldownStatus(binding.profile);
  }

  private rememberModelCatalog(
    workerName: string,
    catalog: readonly ModelCatalogEntry[],
  ): void {
    this.modelCatalogByWorker.set(workerName, [...catalog]);
    const map = this.modelContextWindowsByWorker.get(workerName) ?? new Map<string, number>();
    for (const item of catalog) {
      if (typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0) {
        const cw = Math.round(item.contextWindow);
        map.set(`${item.provider}/${item.id}`.toLowerCase(), cw);
        if (!map.has(item.id.toLowerCase())) map.set(item.id.toLowerCase(), cw);
      }
    }
    this.modelContextWindowsByWorker.set(workerName, map);
  }

  private async ensureModelCatalog(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
  ): Promise<ModelCatalogEntry[] | undefined> {
    const cached = this.modelCatalogByWorker.get(workerName);
    if (cached && cached.length > 0) return cached;
    if (!adapter.getAvailableModels) return undefined;
    try {
      const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
      const catalog = await withTimeout(
        adapter.getAvailableModels(),
        timeoutMs,
        `RPC getAvailableModels timeout for ${workerName}`,
      );
      this.rememberModelCatalog(workerName, catalog);
      return catalog;
    } catch {
      return undefined;
    }
  }

  private extractRpcModelMeta(rpcModel: unknown): Partial<ModelCatalogEntry> | undefined {
    if (!isRecord(rpcModel)) return undefined;
    const meta: Partial<ModelCatalogEntry> = {};
    if (typeof rpcModel.provider === "string") meta.provider = rpcModel.provider;
    if (typeof rpcModel.id === "string") meta.id = rpcModel.id;
    if (typeof rpcModel.reasoning === "boolean") meta.reasoning = rpcModel.reasoning;
    if (typeof rpcModel.contextWindow === "number") meta.contextWindow = rpcModel.contextWindow;
    if (isRecord(rpcModel.thinkingLevelMap)) {
      meta.thinkingLevelMap = rpcModel.thinkingLevelMap as Record<string, string | null | undefined>;
    }
    if (Array.isArray(rpcModel.thinkingLevels)) {
      meta.thinkingLevels = rpcModel.thinkingLevels.filter((v): v is string => typeof v === "string");
    }
    if (Array.isArray(rpcModel.supportedThinkingLevels)) {
      meta.supportedThinkingLevels = rpcModel.supportedThinkingLevels.filter(
        (v): v is string => typeof v === "string",
      );
    }
    return meta;
  }

  private async clampAndApplyThinkingLevel(
    workerName: string,
    backend: string,
    adapter: WorkerRuntimeAdapter,
    activeModel: string | undefined,
    rpcModel: unknown,
    requestedThinking: WorkerThinkingLevel,
    currentRpcThinking?: WorkerThinkingLevel,
  ): Promise<{
    thinkingLevel: WorkerThinkingLevel;
    clamped: boolean;
    availableLevels?: WorkerThinkingLevel[];
  }> {
    if (!this.isPiRpcWorker(backend)) {
      return { thinkingLevel: requestedThinking, clamped: false };
    }

    const catalog = await this.ensureModelCatalog(workerName, adapter);
    const catalogEntry = findCatalogEntry(catalog, activeModel, this.modelPriority.normalizeModelId);
    const rpcModelName = formatRpcModel(rpcModel);
    const rpcMeta =
      !activeModel || modelsMatch(activeModel, rpcModelName, this.modelPriority.normalizeModelId)
        ? this.extractRpcModelMeta(rpcModel)
        : undefined;
    const mergedMeta: Partial<ModelCatalogEntry> | undefined =
      catalogEntry || rpcMeta
        ? {
            ...rpcMeta,
            ...catalogEntry,
            ...(catalogEntry?.reasoning !== undefined
              ? { reasoning: catalogEntry.reasoning }
              : rpcMeta?.reasoning !== undefined
                ? { reasoning: rpcMeta.reasoning }
                : {}),
            ...(catalogEntry?.thinkingLevelMap
              ? { thinkingLevelMap: catalogEntry.thinkingLevelMap }
              : rpcMeta?.thinkingLevelMap
                ? { thinkingLevelMap: rpcMeta.thinkingLevelMap }
                : {}),
            ...(catalogEntry?.thinkingLevels
              ? { thinkingLevels: catalogEntry.thinkingLevels }
              : rpcMeta?.thinkingLevels
                ? { thinkingLevels: rpcMeta.thinkingLevels }
                : {}),
            ...(catalogEntry?.supportedThinkingLevels
              ? { supportedThinkingLevels: catalogEntry.supportedThinkingLevels }
              : rpcMeta?.supportedThinkingLevels
                ? { supportedThinkingLevels: rpcMeta.supportedThinkingLevels }
                : {}),
          }
        : undefined;

    let availableLevels: WorkerThinkingLevel[] | undefined;
    const explicitMeta = extractSupportedThinkingLevels(mergedMeta);
    if (!explicitMeta && adapter.getAvailableThinkingLevels) {
      try {
        const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
        availableLevels = await withTimeout(
          adapter.getAvailableThinkingLevels(),
          timeoutMs,
          `RPC getAvailableThinkingLevels timeout for ${workerName}`,
        );
      } catch {
        // Best-effort runtime thinking level probe.
      }
    }

    const effective = this.modelPriority.clampThinkingLevel(
      requestedThinking,
      mergedMeta,
      availableLevels,
      backend,
    );
    const clamped = effective !== requestedThinking;

    if (
      adapter.setThinkingLevel &&
      (clamped || (currentRpcThinking !== undefined && effective !== currentRpcThinking))
    ) {
      try {
        await adapter.setThinkingLevel(effective);
      } catch {
        // Best-effort; keep clamped target so we never forward an unsupported level.
      }
    }

    return { thinkingLevel: effective, clamped, availableLevels };
  }

  private resolveContextWindow(
    workerName: string,
    rpcModel?: unknown,
    modelName?: string,
  ): number | undefined {
    const direct = extractContextWindow(rpcModel);
    if (direct) {
      this.contextWindowByWorker.set(workerName, direct);
      return direct;
    }
    const catalogMap = this.modelContextWindowsByWorker.get(workerName);
    const lookup = (modelName ?? formatRpcModel(rpcModel))?.trim().toLowerCase();
    if (catalogMap && lookup) {
      const byFull = catalogMap.get(lookup);
      if (byFull) {
        this.contextWindowByWorker.set(workerName, byFull);
        return byFull;
      }
      const slashIdx = lookup.indexOf("/");
      if (slashIdx >= 0) {
        const byBare = catalogMap.get(lookup.slice(slashIdx + 1));
        if (byBare) {
          this.contextWindowByWorker.set(workerName, byBare);
          return byBare;
        }
      }
    }
    return (
      this.contextWindowByWorker.get(workerName) ??
      this.store.getWorker(workerName)?.contextUsage?.contextWindow ??
      this.adapters.get(workerName)?.getContextUsage?.()?.contextWindow
    );
  }

  private getEffectiveContextUsage(workerName: string): WorkerContextUsage | undefined {
    return this.contextUsageByWorker.get(workerName) ?? this.store.getWorker(workerName)?.contextUsage;
  }

  private recordContextUsage(
    workerName: string,
    usage: WorkerContextUsage,
    persist = true,
  ): WorkerContextUsage {
    this.contextUsageByWorker.set(workerName, usage);
    if (persist) {
      const binding = this.store.getWorker(workerName);
      if (binding) {
        this.store.updateWorker(workerName, {
          contextUsage: usage,
          stateUpdatedAt: binding.stateUpdatedAt,
        });
      }
    }
    return usage;
  }

  private refreshContextUsageFromMessage(
    workerName: string,
    message: unknown,
    persist: boolean,
  ): boolean {
    const usedTokens = extractUsageTokens(message);
    if (usedTokens === undefined) return false;
    const contextWindow = this.resolveContextWindow(workerName);
    const usage = buildContextUsage(usedTokens, contextWindow, false);
    this.recordContextUsage(workerName, usage, persist);
    return true;
  }

  private addEstimatedPromptTokens(workerName: string, promptText: string): void {
    const prev = this.getEffectiveContextUsage(workerName);
    if (prev && !prev.estimated) return;
    const delta = Math.ceil(promptText.length / 4) + 4;
    if (delta <= 0) return;
    const contextWindow = this.resolveContextWindow(workerName);
    const nextUsed = (prev?.usedTokens ?? 0) + delta;
    this.recordContextUsage(workerName, buildContextUsage(nextUsed, contextWindow, true), true);
  }

  private workersWithLiveContext(): WorkerBinding[] {
    return this.store.listWorkers().map((worker) => {
      const liveUsage = this.contextUsageByWorker.get(worker.name);
      if (!liveUsage || liveUsage === worker.contextUsage) return worker;
      return { ...worker, contextUsage: liveUsage };
    });
  }

  getTopologySnapshot(
    caller: string,
    options: { acknowledgeMemos?: boolean } = {},
  ): TopologySnapshot {
    const rootActor = this.getRootActor();
    if (caller !== rootActor && !this.store.getWorker(caller)) {
      throw new IpcForbiddenError(`Unknown caller: ${caller}`);
    }
    const snapshot = buildTopologySnapshot(
      this.workersWithLiveContext(),
      this.store.listTasks(),
      this.getPendingAsks(),
      caller,
      { topology: this.topology },
    );
    const annotateDirectSteer = (nodes: TopologyNode[]): TopologyNode[] =>
      nodes.map((node) => {
        const receipts = this.pendingDirectSteerReceiptsFor(node.name);
        const phase: TopologyNode["directSteerPhase"] = receipts.some(
          (receipt) => receipt.phase === "consuming_turn",
        )
          ? "responding"
          : receipts.some((receipt) => receipt.phase === "queued")
            ? "queued"
            : undefined;
        return {
          ...node,
          ...(phase ? { directSteerPhase: phase } : {}),
          children: annotateDirectSteer(node.children),
        };
      });
    // Context-hook reads are peeks only: show pending memos without consuming them.
    // They are ACKed when a request actually advances (or an explicit subtree ACK).
    const pendingMemos =
      options.acknowledgeMemos === false
        ? [...(this.pendingMemosByWorker.get(caller) ?? [])]
        : this.flushPendingMemos(caller);
    return {
      ...snapshot,
      nodes: annotateDirectSteer(snapshot.nodes),
      root: annotateDirectSteer(snapshot.root),
      ...(pendingMemos.length ? { pendingMemos } : {}),
      modelPriority: {
        cooldownMs: this.modelPriority.cooldownMs,
        profileChains: this.modelPriority.getProfileChains(),
        activeCooldowns: this.modelPriority.getActiveCooldowns(),
      },
    };
  }

  getProxyControlSnapshotInput(): ProxyControlSnapshotInput {
    const policyProfiles = Object.entries(this.topology?.profiles ?? {})
      .filter(([, spec]) => spec.enabled !== false)
      .map(([k]) => k);
    const legacyProfiles = Object.keys(this.profileTools ?? this.options.profileTools ?? {});
    const profiles = [...new Set([...policyProfiles, ...legacyProfiles])];
    return {
      backends: this.registry.list(),
      profiles,
      limits: { ...this.limits },
      topology: this.topology,
      ...(this.topology?.depthNoticeThreshold !== undefined
        ? { depthNoticeThreshold: this.topology.depthNoticeThreshold }
        : {}),
      rootActor: this.getRootActor(),
      ...(this.modelPriority.formatShortModelLabel
        ? { formatShortModelLabel: this.modelPriority.formatShortModelLabel }
        : {}),
      modelPriority: {
        preferredModel: this.modelPriority.preferredModel,
        fallbackModel: this.modelPriority.fallbackModel,
        cooldownMs: this.modelPriority.cooldownMs,
        cooldownStatus: this.modelPriority.getCooldownStatus(),
        profileChains: this.modelPriority.getProfileChains(),
      },
      workers: this.workersWithLiveContext(),
      tasks: this.store.listTasks(),
      asks: this.getPendingAsks(),
      recentDirectSteers: this.directSteerRecords.map((record) => ({ ...record })),
      recentSessionReports: this.sessionReportRecords.map((record) => ({ ...record })),
    };
  }

  /** Single entry point used by the loopback IPC server. */
  async dispatchIpc(
    caller: string,
    action: IpcAction,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw new Error(`IPC ${action} was aborted`);
    if (this.ipcWriteBlocked && IPC_WRITE_ACTIONS.has(action)) {
      throw new Error(`IPC ${action} is temporarily blocked during an in-place session reload`);
    }
    if (!this.sessionWritable && IPC_WRITE_ACTIONS.has(action)) {
      this.assertSessionWritable(`IPC ${action}`);
    }
    // Track the whole chain so stopAll() can drain an IPC write that entered
    // before the reload barrier. Otherwise it could resume after teardown and
    // append to the freshly rewritten session file.
    return this.trackWriteOp(this.dispatchIpcInner(caller, action, args, signal));
  }

  private async dispatchIpcInner(
    caller: string,
    action: IpcAction,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    // P0-1: only gate actions that can start a new LLM turn or child process.
    // Read-only, local, cancellation, and drain-essential actions stay responsive.
    if (IPC_PAUSE_GATED_ACTIONS.has(action)) {
      await this.awaitPauseGate(signal);
      if (signal?.aborted) throw new Error(`IPC ${action} aborted`);
    }
    // delegate carries the new taskId before the task record exists.
    if (
      action !== "delegate" &&
      typeof args.taskId === "string" &&
      args.taskId &&
      !this.store.getTask(args.taskId)
    ) {
      throw new Error(`Unknown task: ${args.taskId}`);
    }
    if (action === "subtree") {
      return this.getTopologySnapshot(caller, {
        acknowledgeMemos: args.acknowledgeMemos !== false,
      });
    }
    const target =
      action === "session_report"
        ? typeof args.target === "string" && args.target.trim()
          ? args.target.trim()
          : "parent"
        : action === "advisory_steer"
          ? typeof args.worker === "string" && args.worker.trim()
            ? args.worker.trim()
            : typeof args.target === "string" && args.target.trim()
              ? args.target.trim()
              : this.getRootActor()
          : typeof args.worker === "string"
          ? args.worker
          : typeof args.name === "string"
            ? args.name
            : typeof args.taskId === "string"
              ? this.store.getTask(args.taskId)?.worker ?? ""
              : "";
    this.authorize(caller, action === "policy_action" ? caller : target, action, args);

    switch (action) {
      case "bind":
        return this.bind({
          name: target,
          cwd: typeof args.cwd === "string" ? args.cwd : process.cwd(),
          profile: typeof args.profile === "string" ? args.profile : "worker",
          backend: typeof args.backend === "string" ? args.backend : undefined,
          caller,
          parent: caller,
          model: typeof args.model === "string" ? args.model : undefined,
          thinkingLevel: args.thinkingLevel as WorkerThinkingLevel | undefined,
          ...(typeof args.session === "string" ? { sessionFile: args.session } : {}),
          timeout: typeof args.timeout === "string" ? args.timeout : undefined,
          tools: Array.isArray(args.tools)
            ? args.tools.filter((tool): tool is string => typeof tool === "string")
            : undefined,
          observeScope:
            args.observeScope === "subtree" || args.observeScope === "all" ? args.observeScope : undefined,
        });
      case "unbind": {
        const mode = args.mode === "suspend" ? "suspend" : "discard";
        await this.unbind(target, { caller, mode });
        return {
          worker: target,
          status: "offline",
          lifecycle: mode === "suspend" ? "suspended" : "discarded",
          mode,
        };
      }
      case "model": {
        const modelAction = typeof args.action === "string" ? args.action : undefined;
        if (
          modelAction === "get" ||
          (!modelAction &&
            !args.model &&
            !args.thinkingLevel &&
            !args.interrupt &&
            !args.recover &&
            args.pin === undefined)
        ) {
          return this.getWorkerModel(target);
        }
        if (modelAction === "list") {
          return this.listWorkerModels(
            target,
            typeof args.filter === "string" ? args.filter : undefined,
          );
        }
        return this.setWorkerModel(target, {
          action: typeof args.action === "string" ? args.action : undefined,
          filter: typeof args.filter === "string" ? args.filter : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          thinkingLevel: args.thinkingLevel as WorkerThinkingLevel | undefined,
          reason: typeof args.reason === "string" ? args.reason : undefined,
          cooldownMinutes: typeof args.cooldownMinutes === "number" ? args.cooldownMinutes : undefined,
          pin: typeof args.pin === "boolean" ? args.pin : undefined,
          interrupt: args.interrupt === true,
          recover: args.recover === true,
        });
      }
      case "delegate": {
        const taskId = typeof args.taskId === "string" && args.taskId ? args.taskId : generateTaskId();
        const rawGuidance = isRecord(args.contextGuidance) ? args.contextGuidance : undefined;
        const contextGuidance: ContextGuidancePayload | undefined = rawGuidance
          ? {
              ...(typeof rawGuidance.disposable === "string" ? { disposable: rawGuidance.disposable } : {}),
              ...(typeof rawGuidance.retain === "string" ? { retain: rawGuidance.retain } : {}),
              ...(typeof rawGuidance.note === "string" ? { note: rawGuidance.note } : {}),
            }
          : undefined;
        const rawParentTaskId =
          typeof args.parentTaskId === "string" && args.parentTaskId.trim()
            ? args.parentTaskId.trim()
            : this.activeTaskByWorker.get(caller);
        const spec: TaskSpec = {
          taskId,
          worker: target,
          goal: String(args.goal ?? ""),
          scope: typeof args.scope === "string" ? args.scope : undefined,
          constraints: Array.isArray(args.constraints)
            ? args.constraints.filter((item): item is string => typeof item === "string")
            : undefined,
          acceptance: Array.isArray(args.acceptance)
            ? args.acceptance.filter((item): item is string => typeof item === "string")
            : [],
          artifactPath: typeof args.artifactPath === "string" ? args.artifactPath : undefined,
          replyTo: typeof args.replyTo === "string" ? args.replyTo : caller,
          ...(rawParentTaskId && rawParentTaskId !== taskId ? { parentTaskId: rawParentTaskId } : {}),
          ...(contextGuidance ? { contextGuidance } : {}),
        };
        return this.dispatch(spec);
      }
      case "status":
        return {
          lines: await this.status(target || undefined, { caller }),
          summary: this.getStatusSummary(),
        };
      case "steer":
        await this.steer(String(args.taskId ?? ""), String(args.message ?? ""));
        return { taskId: args.taskId, queued: true };
      case "abort":
        await this.abort(String(args.taskId ?? ""), { caller });
        return { taskId: args.taskId, status: "ABORTED" };
      case "history": {
        const query: WorkerHistoryQuery = {
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
          ...(args.since !== undefined ? { since: args.since as number | string } : {}),
          ...(typeof args.role === "string" ? { role: normalizeHistoryRole(args.role) } : {}),
          onlyErrors: args.onlyErrors === true,
          includeTools: args.includeTools === true,
          tail: args.tail === true,
          ...(typeof args.grep === "string" ? { grep: args.grep } : {}),
          ...(typeof args.entryId === "string" ? { entryId: args.entryId } : {}),
          raw: args.raw === true,
          skeleton: args.skeleton === true,
        };
        const entries = await this.history(target, query);
        const meta = entries as unknown as WorkerHistoryResult;
        if (query.skeleton === true) {
          const skel = formatWorkerHistorySkeleton({ worker: target, entries, meta });
          return {
            entries: [],
            skeleton: skel.output,
            totalCount: typeof meta.totalCount === "number" ? meta.totalCount : entries.length,
            matchedCount: typeof meta.matchedCount === "number" ? meta.matchedCount : entries.length,
            hasMore: false,
            truncated: false,
          };
        }
        return {
          entries: [...entries],
          totalCount: typeof meta.totalCount === "number" ? meta.totalCount : entries.length,
          matchedCount: typeof meta.matchedCount === "number" ? meta.matchedCount : entries.length,
          hasMore: meta.hasMore === true,
          ...(meta.truncated !== undefined ? { truncated: meta.truncated } : {}),
          ...(meta.budgetChars !== undefined ? { budgetChars: meta.budgetChars } : {}),
          ...(meta.omittedEntryCount !== undefined ? { omittedEntryCount: meta.omittedEntryCount } : {}),
        };
      }
      case "answer": {
        const answerReq = {
          ...(typeof args.answer === "string" ? { answer: args.answer } : {}),
          ...(typeof args.requestId === "string" ? { requestId: args.requestId } : {}),
          ...(args.cancel === true ? { cancel: true } : {}),
        };
        const ask = await this.answerAsk(target, answerReq);
        return {
          worker: target,
          answered: true,
          requestId: ask.requestId,
          ...(ask.taskId ? { taskId: ask.taskId } : {}),
        };
      }
      case "advisory_steer": {
        const message = typeof args.message === "string" ? args.message : "";
        const urgent = args.urgent === true;
        return this.advisorySteer(caller, target, message, { urgent });
      }
      case "context_guidance": {
        const payload: ContextGuidancePayload = {
          ...(typeof args.disposable === "string" ? { disposable: args.disposable } : {}),
          ...(typeof args.retain === "string" ? { retain: args.retain } : {}),
          ...(typeof args.note === "string" ? { note: args.note } : {}),
          ...(args.wakeIdle === true ? { wakeIdle: true } : {}),
        };
        return this.contextGuidance(caller, target, payload);
      }
      case "session_report": {
        return this.sessionReport(caller, target, args);
      }
      case "ui_notice": {
        if (!this.options.onUiNotice) {
          return { delivered: false, reason: "Host has no UI notice sink" };
        }
        const notice: UiNoticePayload = {
          title: typeof args.title === "string" ? args.title : "",
          message: typeof args.message === "string" ? args.message : "",
          ...(args.level === "info" || args.level === "warning" || args.level === "error"
            ? { level: args.level as "info" | "warning" | "error" }
            : {}),
          ...(typeof args.dedupeKey === "string" && args.dedupeKey ? { dedupeKey: args.dedupeKey } : {}),
          ...(args.details !== null && typeof args.details === "object" && !Array.isArray(args.details)
            ? { details: args.details as Record<string, unknown> }
            : {}),
        };
        if (!notice.title.trim()) throw new Error("ui_notice requires a non-empty title string");
        if (!notice.message.trim()) throw new Error("ui_notice requires a non-empty message string");
        return this.options.onUiNotice(notice);
      }
      case "policy_action": {
        if (typeof args.action !== "string" || !args.action.trim()) {
          throw new Error("policy_action requires a non-empty action string");
        }
        const payload = args.payload;
        if (
          payload !== undefined &&
          (payload === null || typeof payload !== "object" || Array.isArray(payload))
        ) {
          throw new Error("policy_action payload must be a plain object or undefined");
        }
        const policy = this.activePolicy;
        const onPolicyAction = policy?.onPolicyAction;
        if (typeof onPolicyAction !== "function") {
          throw new Error("No policy action handler is mounted");
        }
        const binding = this.store.getWorker(caller);
        const request: PolicyActionRequest = {
          worker: caller,
          ...(binding?.profile ? { profile: binding.profile } : {}),
          action: args.action.trim(),
          ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
        };
        return onPolicyAction.call(policy, request);
      }
      default:
        throw new IpcForbiddenError(`Unsupported action: ${action}`);
    }
  }

  /** Single-flight transparent wake for an `idle_timeout` worker (and its `idle_timeout` ancestor chain). */
  private async wakeIdleTimeoutSingle(binding: WorkerBinding): Promise<WorkerBinding | undefined> {
    if (
      binding.status !== "offline" ||
      binding.lifecycle !== "suspended" ||
      binding.offlineReason !== "suspended" ||
      binding.suspendReason !== "idle_timeout" ||
      this.disposed ||
      !this.sessionWritable ||
      this.isPaused() ||
      (this.isPiRpcWorker(binding.backend) && !binding.sessionFile)
    ) {
      return binding;
    }
    const name = binding.name;
    let wakePromise = this.pendingAutoWakeByWorker.get(name);
    if (!wakePromise) {
      wakePromise = this.trackWriteOp(
        this.bind({
          ...buildResumeBindOptions(binding),
          parent: binding.parent ?? this.getRootActor(),
          caller: this.getRootActor(),
          ...(binding.createdBy ? { createdBy: binding.createdBy } : {}),
        }),
      );
      this.pendingAutoWakeByWorker.set(name, wakePromise);
      const clearPendingWake = () => {
        if (this.pendingAutoWakeByWorker.get(name) === wakePromise) {
          this.pendingAutoWakeByWorker.delete(name);
        }
      };
      void wakePromise.then(clearPendingWake, clearPendingWake);
    }
    await wakePromise;
    return this.store.getWorker(name);
  }

  /**
   * Wake `targetName` and any `idle_timeout` ancestors from highest ancestor downward
   * so parent nodes are always online before children resume or deliver reports.
   */
  private async wakeIdleTimeoutChain(targetName: string): Promise<WorkerBinding | undefined> {
    const rootActor = this.getRootActor();
    const chain: WorkerBinding[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = targetName;
    while (cursor && cursor !== rootActor && !seen.has(cursor)) {
      seen.add(cursor);
      const cur = this.store.getWorker(cursor);
      if (!cur) break;
      if (
        cur.status === "offline" &&
        cur.lifecycle === "suspended" &&
        cur.offlineReason === "suspended" &&
        cur.suspendReason === "idle_timeout"
      ) {
        chain.push(cur);
      }
      cursor = cur.parent;
    }
    chain.reverse();
    let last: WorkerBinding | undefined = this.store.getWorker(targetName);
    for (const node of chain) {
      // Join any in-flight wake first, then wake strictly parent-before-child.
      const existing = this.pendingAutoWakeByWorker.get(node.name);
      if (existing) await existing;
      const fresh = this.store.getWorker(node.name);
      if (!fresh) continue;
      last = await this.wakeIdleTimeoutSingle(fresh);
    }
    return last ?? this.store.getWorker(targetName);
  }

  private buildMessagePreviewPatch(
    workerName: string,
    rawText: string | undefined,
    at = Date.now(),
  ): Partial<WorkerBinding> {
    const preview = sanitizeMessagePreview(rawText);
    if (!preview) return {};
    const existing = this.store.getWorker(workerName);
    if (existing?.lastMessagePreview === preview) return {};
    return { lastMessagePreview: preview, lastMessageAt: at };
  }

  private recordMessagePreview(
    workerName: string,
    rawText: string | undefined,
    at = Date.now(),
  ): void {
    const patch = this.buildMessagePreviewPatch(workerName, rawText, at);
    if (Object.keys(patch).length === 0) return;
    this.store.updateWorker(workerName, patch);
  }

  /** Route a cross-layer notice to the parent worker; returns false when root actor must be notified. */
  async notifyParent(
    worker: string,
    text: string,
    kind: "settled" | "error" | "ask" | "abort",
  ): Promise<boolean> {
    // M10.8 Track 3 hard anti-echo: a zero-echo shadow housekeeping turn never
    // reports a parent SETTLED (nor creates a TaskRecord).
    if (kind === "settled" && this.housekeepingWorkers.get(worker)?.shadow === true) {
      return true;
    }
    if (this.suppressedBoundaryDirectSteerNotice.delete(worker)) return true;
    this.consumePendingDirectSteerForBoundary(
      worker,
      kind === "abort" ? "aborted" : kind === "error" ? "error" : kind === "ask" ? "waiting_ask_tool" : "settled_in_first_turn",
    );
    const rootActor = this.getRootActor();
    const binding = this.store.getWorker(worker);
    const parent = binding?.parent;
    if (!parent || parent === rootActor || !binding) {
      return false;
    }
    // M10.8 Track 2b/3: buffer child notices while the parent is inside a shadow
    // housekeeping turn or a physical-prune + switchSession window. Flush in order
    // once the parent's maintenance window closes; never lose a notice or emit a
    // spurious parent SETTLED echo.
    const parentHousekeeping = this.housekeepingWorkers.get(parent);
    if (
      parentHousekeeping?.shadow === true ||
      this.physicalPruneInFlight.has(parent)
    ) {
      const queue = this.deferredParentNoticesByWorker.get(parent) ?? [];
      queue.push({ text, kind });
      this.deferredParentNoticesByWorker.set(parent, queue);
      return true;
    }
    const parentBinding = this.store.getWorker(parent);
    if (
      parentBinding &&
      !this.adapters.has(parent) &&
      parentBinding.status === "offline" &&
      parentBinding.lifecycle === "suspended" &&
      parentBinding.offlineReason === "suspended" &&
      parentBinding.suspendReason === "idle_timeout"
    ) {
      try {
        await this.wakeIdleTimeoutChain(parent);
      } catch {
        // Wake failure (quota/pause/missing file) must never drop the notice;
        // returning false delivers the full body to the root actor.
      }
    }
    if (!this.adapters.has(parent)) {
      return false;
    }
    const memos = this.flushPendingMemos(parent);
    const routedText = memos.length ? `${text}\n\n${memos.join("\n\n")}` : text;
    try {
      const result = this.options.onParentNotice
        ? await this.options.onParentNotice(parent, routedText, kind)
        : await this.injectToWorker(parent, routedText);
      if (result === false) {
        this.prependPendingMemos(parent, memos);
        return false;
      }
      return true;
    } catch {
      this.prependPendingMemos(parent, memos);
      return false;
    }
  }

  /** M10.8 Track 2b/3: flush buffered child notices in FIFO arrival order after maintenance closes. */
  private flushDeferredParentNotices(parent: string): void {
    if (
      this.disposed ||
      !this.adapters.has(parent) ||
      this.housekeepingWorkers.get(parent)?.shadow === true ||
      this.physicalPruneInFlight.has(parent)
    ) {
      return;
    }
    const queue = this.deferredParentNoticesByWorker.get(parent);
    if (!queue || queue.length === 0) return;
    this.deferredParentNoticesByWorker.delete(parent);
    // M10.8 P2 gap 4②: register the drain chain in inFlightWriteOps so stopAll() can
    // safely await deferred parent notices instead of tearing down mid-notification.
    void this.trackWriteOp(
      (async () => {
        for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (
          this.disposed ||
          !this.adapters.has(parent) ||
          this.housekeepingWorkers.get(parent)?.shadow === true ||
          this.physicalPruneInFlight.has(parent)
        ) {
          const remaining = queue.slice(i);
          const existing = this.deferredParentNoticesByWorker.get(parent) ?? [];
          this.deferredParentNoticesByWorker.set(parent, [...remaining, ...existing]);
          break;
        }
        try {
          const ok = await this.notifyParentDirect(parent, item.text, item.kind);
          if (!ok) {
            const remaining = queue.slice(i);
            const existing = this.deferredParentNoticesByWorker.get(parent) ?? [];
            this.deferredParentNoticesByWorker.set(parent, [...remaining, ...existing]);
            break;
          }
        } catch {
          const remaining = queue.slice(i);
          const existing = this.deferredParentNoticesByWorker.get(parent) ?? [];
          this.deferredParentNoticesByWorker.set(parent, [...remaining, ...existing]);
          break;
        }
        }
      })(),
    );
  }

  private async notifyParentDirect(
    parent: string,
    text: string,
    kind: "settled" | "error" | "ask" | "abort",
  ): Promise<boolean> {
    const memos = this.flushPendingMemos(parent);
    const routedText = memos.length ? `${text}\n\n${memos.join("\n\n")}` : text;
    try {
      const result = this.options.onParentNotice
        ? await this.options.onParentNotice(parent, routedText, kind)
        : await this.injectToWorker(parent, routedText);
      if (result === false) {
        this.prependPendingMemos(parent, memos);
        return false;
      }
      return true;
    } catch {
      this.prependPendingMemos(parent, memos);
      return false;
    }
  }

  onUiChange(listener: () => void): () => void {
    this.uiListeners.add(listener);
    return () => {
      this.uiListeners.delete(listener);
    };
  }

  /**
   * M10.3.4: subscribe to persistent online-activity changes (including full-tree
   * convergence back to `complete idle`). Listeners are notified only when the
   * computed activity signature actually changes.
   */
  onOnlineActivityChanged(listener: () => void): () => void {
    this.onlineActivityListeners.add(listener);
    const snapshot = this.getOnlineWorkersActivity();
    this.lastOnlineActivitySignature = signatureOfOnlineActivity(snapshot);
    return () => {
      this.onlineActivityListeners.delete(listener);
    };
  }

  /**
   * M10.3.4: thin read-only online-activity query.
   * Excludes `offline` / `suspended` / `discarded` workers. Any online worker with
   * a non-idle status, housekeeping gate, async operation (physical prune, rotation,
   * pending model op), non-detach active bg job, active tool, pending ask, in-flight
   * delivery or non-terminal task is considered non-`complete idle`.
   */
  getOnlineWorkersActivity(): OnlineWorkersActivitySnapshot {
    const nonIdleWorkers: string[] = [];
    const nonIdleStatuses = new Set<string>([
      "starting",
      "waiting_llm",
      "running_tool",
      "pending_idle",
      "waiting_ask_tool",
      "error",
    ]);
    const tasks = this.store.listTasks();
    let onlineWorkerCount = 0;
    for (const binding of this.store.listWorkers()) {
      if (binding.status === "offline") continue;
      if (binding.lifecycle === "suspended" || binding.lifecycle === "discarded") continue;
      onlineWorkerCount++;
      const name = binding.name;
      const busy =
        nonIdleStatuses.has(binding.status) ||
        this.housekeepingWorkers.has(name) ||
        this.housekeepingGateByWorker.has(name) ||
        this.pendingModelOpByWorker.has(name) ||
        this.pendingPhysicalPrune.has(name) ||
        this.physicalPruneInFlight.has(name) ||
        this.rotationInFlight.has(name) ||
        (this.activeToolsByWorker.get(name)?.size ?? 0) > 0 ||
        this.pendingAsksFor(name).length > 0 ||
        this.inFlightDelivery.has(name) ||
        this.getActiveBgJobs(name).some((job) => !job.detach) ||
        tasks.some((task) => task.worker === name && !TERMINAL_STATUSES.has(task.status));
      if (busy) nonIdleWorkers.push(name);
    }
    return {
      hasNonIdleOnlineWorkers: nonIdleWorkers.length > 0,
      onlineWorkerCount,
      nonIdleWorkerCount: nonIdleWorkers.length,
      nonIdleWorkers,
    };
  }

  hasNonIdleOnlineWorkers(): boolean {
    return this.getOnlineWorkersActivity().hasNonIdleOnlineWorkers;
  }

  private notifyOnlineActivityChanged(): void {
    if (this.onlineActivityListeners.size === 0) return;
    const snapshot = this.getOnlineWorkersActivity();
    const signature = signatureOfOnlineActivity(snapshot);
    if (signature === this.lastOnlineActivitySignature) return;
    this.lastOnlineActivitySignature = signature;
    for (const listener of [...this.onlineActivityListeners]) {
      try {
        listener();
      } catch {
        // Best-effort notification; a listener must never break the manager.
      }
    }
  }

  private notifyUiChange(immediate = false): void {
    this.notifyOnlineActivityChanged();
    if (this.uiListeners.size === 0) return;
    if (immediate) {
      if (this.uiThrottleTimer) {
        clearTimeout(this.uiThrottleTimer);
        this.uiThrottleTimer = undefined;
      }
      for (const listener of this.uiListeners) listener();
      return;
    }
    if (this.uiThrottleTimer) return;
    this.uiThrottleTimer = setTimeout(() => {
      this.uiThrottleTimer = undefined;
      for (const listener of this.uiListeners) listener();
    }, 65);
    this.uiThrottleTimer.unref?.();
  }

  getLiveSnapshot(worker: string, tailLines = 5): WorkerLiveSnapshot {
    return this.live.getSnapshot(worker, tailLines, {
      workerStatus: this.store.getWorker(worker)?.status,
    });
  }

  private clearInPlaceRetryTimer(workerName: string): void {
    const entry = this.inPlaceRetryTimers.get(workerName);
    if (!entry) return;
    this.inPlaceRetryTimers.delete(workerName);
    entry.cancel();
  }

  private sleepInPlaceRetry(workerName: string, delayMs: number): Promise<boolean> {
    this.clearInPlaceRetryTimer(workerName);
    if (this.disposed) return Promise.resolve(false);
    if (delayMs <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolvePromise) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (this.inPlaceRetryTimers.get(workerName) === entry) {
          this.inPlaceRetryTimers.delete(workerName);
        }
        resolvePromise(ok);
      };
      let entry: { timer: PauseAwareTimer; cancel: () => void };
      const timer = new PauseAwareTimer(() => {
        done(!this.disposed);
      }, delayMs);
      entry = {
        timer,
        cancel: () => {
          timer.cancel();
          done(false);
        },
      };
      this.inPlaceRetryTimers.set(workerName, entry);
    });
  }

  /** Register an async write chain so stopAll() can drain it before teardown. */
  private trackWriteOp<T>(promise: Promise<T>): Promise<T> {
    this.inFlightWriteOps.add(promise);
    void promise.then(
      () => {
        this.inFlightWriteOps.delete(promise);
      },
      () => {
        this.inFlightWriteOps.delete(promise);
      },
    );
    return promise;
  }

  /** True once a worker adapter has been detached or its binding is offline. */
  private isWorkerStopped(workerName: string): boolean {
    return !this.adapters.has(workerName) || this.store.getWorker(workerName)?.status === "offline";
  }

  /** True while the whole runtime or a specific worker is in a deliberate controlled shutdown. */
  private isControlledStopping(workerName: string): boolean {
    return this.stoppingAll || this.controlledStoppingWorkers.has(workerName);
  }

  /**
   * First synchronous step of every controlled teardown path: atomically mark the worker
   * as intentionally stopping and remove its event listener BEFORE any kill, stdin close,
   * adapter deletion, or async taskkill. Prevents unexpected-exit / [crashed] false reports.
   */
  private beginControlledStop(workerName: string): void {
    this.controlledStoppingWorkers.add(workerName);
    try {
      this.unsubscribers.get(workerName)?.();
    } catch {
      // Best-effort listener removal during teardown.
    }
    this.unsubscribers.delete(workerName);
    this.pendingBgFollowUpByWorker.delete(workerName);
  }

  /**
   * Block IPC write actions for a bounded window so a cancelled switch never
   * leaves the manager permanently locked. session_start / session_shutdown
   * clear the block explicitly as soon as the host's intent is known.
   */
  blockIpcWritesForReload(windowMs = 2000): void {
    this.setIpcWriteBlocked(true);
    if (this.ipcWriteBlockTimer) clearTimeout(this.ipcWriteBlockTimer);
    this.ipcWriteBlockTimer = setTimeout(() => {
      this.ipcWriteBlockTimer = undefined;
      this.ipcWriteBlocked = false;
    }, windowMs);
    this.ipcWriteBlockTimer.unref?.();
  }

  /**
   * Once the same-file session_shutdown confirms the reload is real, disarm the
   * bounded timer and keep the barrier held until the new runtime's session_start
   * calls setIpcWriteBlocked(false). The timer alone must never release the gap.
   */
  holdIpcWriteBlockForReload(): void {
    if (this.ipcWriteBlockTimer) {
      clearTimeout(this.ipcWriteBlockTimer);
      this.ipcWriteBlockTimer = undefined;
    }
    this.ipcWriteBlocked = true;
  }

  setIpcWriteBlocked(blocked: boolean): void {
    if (!blocked && this.ipcWriteBlockTimer) {
      clearTimeout(this.ipcWriteBlockTimer);
      this.ipcWriteBlockTimer = undefined;
    }
    this.ipcWriteBlocked = blocked;
  }

  private runTrackedTimerOp(op: () => Promise<void>): void {
    const p = op().finally(() => {
      this.inFlightTimerOps.delete(p);
    });
    this.inFlightTimerOps.add(p);
    this.trackWriteOp(p);
    void p;
  }

  private clearAllTimers(): void {
    for (const entry of [...this.inPlaceRetryTimers.values()]) {
      entry.cancel();
    }
    this.inPlaceRetryTimers.clear();
    for (const entry of [...this.detourProbeTimers.values()]) {
      entry.cancel();
    }
    this.detourProbeTimers.clear();
    this.clearAllLeafIdleSuspendTimers();
    for (const timer of [...this.selfPrunePendingIdleTimers.values()]) {
      timer.cancel();
    }
    this.selfPrunePendingIdleTimers.clear();
    this.clearAllRunningToolTimers();
    for (const timer of [...this.studioRestoreTimerByWorker.values()]) {
      timer.cancel();
    }
    this.studioRestoreTimerByWorker.clear();
    for (const record of [...this.deferredErrorByWorker.values()]) {
      record.timer.cancel();
    }
    this.deferredErrorByWorker.clear();
    for (const state of [...this.housekeepingWorkers.values()]) {
      state.clearTimer();
      state.clearFallbackTimer?.();
    }
    this.housekeepingWorkers.clear();
    this.queuedTaskByWorker.clear();
    this.housekeepingGateByWorker.clear();
    this.settleInFlightByWorker.clear();
    this.clearResidentSupervisorTimers();
    this.verificationReportedCrashWorkers.clear();
    if (this.uiThrottleTimer) {
      clearTimeout(this.uiThrottleTimer);
      this.uiThrottleTimer = undefined;
    }
  }

  private disposeInternal(silent: boolean): void {
    // First synchronous step: freeze all crash/verification reporting and atomically
    // detach every adapter's event listener before any process teardown begins.
    this.stoppingAll = true;
    for (const name of [...this.adapters.keys()]) {
      this.beginControlledStop(name);
    }
    this.disposed = true;
    this.clearAllTimers();
    this.pendingAskNoticesByWorker.clear();
    this.unpairedAskToolCallIdsByWorker.clear();
    this.splitChallengeRoundsByTask.clear();
    this.injectTailByWorker.clear();
    this.lastPromptByWorker.clear();
    this.lastTriggerInputByWorker.clear();
    this.degenerationReplayAttemptsByTask.clear();
    for (const key of [...this.degenerationJudgeInFlightByWorker.keys()]) {
      this.cancelInFlightDegenerationJudge(key);
    }
    this.degenerationJudgeInFlightByWorker.clear();
    try {
      const disposeResult = this.degenerationJudgeFn?.dispose?.();
      if (disposeResult && typeof (disposeResult as Promise<void>).catch === "function") {
        void (disposeResult as Promise<void>).catch(() => {
          // Isolate async judge teardown errors.
        });
      }
    } catch {
      // Isolate sync judge teardown errors.
    }
    this.turnGenerationByWorker.clear();
    this.thinkingDowngradeAttemptsByWorker.clear();
    this.inPlaceErrorRetryAttemptsByWorker.clear();
    this.detourStateByWorker.clear();
    this.settlementHoldAttemptsByWorker.clear();
    this.turnOutputTokensByWorker.clear();
    this.errorRoutingAttemptsByWorker.clear();
    this.uiListeners.clear();
    this.onlineActivityListeners.clear();
    try {
      disposeModePolicy(this.mountedPolicyForDispose);
    } catch {
      // Best-effort cleanup; never break kernel teardown.
    }
    this.activePolicy = undefined;
    if (silent) {
      this.store.disposeSilently();
    } else {
      this.store.flushSync();
    }
  }

  dispose(): void {
    this.disposeInternal(false);
  }

  /**
   * Silently tear down runtime timers, listeners, and child adapters without
   * mutating the ExtensionContext/store (safe when old Pi runtime is invalidated on /reload).
   */
  shutdownSilently(): void {
    this.disposeInternal(true);
    for (const unsub of this.unsubscribers.values()) {
      try {
        unsub();
      } catch {
        // Ignore cleanup failures during reload/disposal.
      }
    }
    this.unsubscribers.clear();
    for (const adapter of this.adapters.values()) {
      try {
        void adapter.stop().catch(() => {});
      } catch {
        // Ignore cleanup failures during reload/disposal.
      }
    }
    this.adapters.clear();
    this.controlledStoppingWorkers.clear();
  }

  private queuePendingMemo(worker: string, memo: string): void {
    const list = this.pendingMemosByWorker.get(worker) ?? [];
    list.push(memo);
    this.pendingMemosByWorker.set(worker, list.slice(-8));
  }

  private flushPendingMemos(worker: string): string[] {
    const memos = this.pendingMemosByWorker.get(worker) ?? [];
    this.pendingMemosByWorker.delete(worker);
    return memos;
  }

  private prependPendingMemos(worker: string, memos: string[]): void {
    if (memos.length === 0) return;
    const existing = this.pendingMemosByWorker.get(worker) ?? [];
    this.pendingMemosByWorker.set(worker, [...memos, ...existing].slice(-8));
  }

  /** Per-worker critical section serializing housekeeping enqueue and post-prune drain. */
  private async serializeHousekeeping<T>(worker: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.housekeepingGateByWorker.get(worker) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = prev.then(() => current, () => current);
    this.housekeepingGateByWorker.set(worker, gate);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.housekeepingGateByWorker.get(worker) === gate) {
        this.housekeepingGateByWorker.delete(worker);
      }
      this.syncLeafIdleSuspendTimer(worker);
    }
  }

  private housekeepingTimeoutMs(): number {
    const configured = this.options.housekeepingTimeoutMs;
    return typeof configured === "number" && Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : 90_000;
  }

  /** Clear the housekeeping marker + primary & abort-fallback timers. */
  private endHousekeeping(worker: string): HousekeepingWorkerState | undefined {
    const state = this.housekeepingWorkers.get(worker);
    if (!state) return undefined;
    state.clearTimer();
    state.clearFallbackTimer?.();
    this.housekeepingWorkers.delete(worker);
    this.syncLeafIdleSuspendTimer(worker);
    this.flushDeferredParentNotices(worker);
    return state;
  }

  private clearLeafIdleSuspendTimer(worker: string): void {
    this.leafIdleSuspendTimers.get(worker)?.timer.cancel();
    this.leafIdleSuspendTimers.delete(worker);
  }

  private clearAllLeafIdleSuspendTimers(): void {
    for (const entry of this.leafIdleSuspendTimers.values()) entry.timer.cancel();
    this.leafIdleSuspendTimers.clear();
  }

  private resolveRunningToolTimeoutMs(workerName: string): number {
    const binding = this.store.getWorker(workerName);
    if (!binding || !this.isPiRpcWorker(binding.backend)) return 0;
    const rawBindingTimeout = binding.timeout?.trim().toLowerCase();
    if (rawBindingTimeout !== undefined && rawBindingTimeout.length > 0) {
      if (
        rawBindingTimeout === "0" ||
        rawBindingTimeout === "0ms" ||
        rawBindingTimeout === "0s" ||
        rawBindingTimeout === "0m" ||
        rawBindingTimeout === "0h" ||
        rawBindingTimeout === "off" ||
        rawBindingTimeout === "none"
      ) {
        return 0;
      }
      const parsed = parseDurationMs(rawBindingTimeout);
      if (parsed !== undefined && parsed > 0) return parsed;
    }
    if (this.options.runningToolTimeoutMs !== undefined) {
      const value = this.options.runningToolTimeoutMs;
      return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    }
    if (this.topology?.runningToolTimeoutMs !== undefined) {
      const value = this.topology.runningToolTimeoutMs;
      return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    }
    const backendDefault = this.backendPolicies?.["pi-rpc"]?.defaultTimeout;
    if (backendDefault) {
      const parsed = parseDurationMs(backendDefault);
      if (parsed !== undefined && parsed > 0) return parsed;
    }
    return DEFAULT_RUNNING_TOOL_TIMEOUT_MS;
  }

  private clearRunningToolTimer(workerName: string): void {
    const entry = this.runningToolTimers.get(workerName);
    if (!entry) return;
    this.runningToolTimers.delete(workerName);
    entry.timer.cancel();
  }

  private clearAllRunningToolTimers(): void {
    for (const entry of this.runningToolTimers.values()) entry.timer.cancel();
    this.runningToolTimers.clear();
  }

  private async killWorkerToolSubtree(workerName: string, pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
    try {
      if (this.options.killToolSubtree) {
        await this.options.killToolSubtree(pid, workerName);
      } else {
        await killDescendantProcesses(pid);
      }
    } catch {
      // Best-effort tool subtree cleanup; never mask the abort/timeout path.
    }
  }

  private async killWorkerProcessTree(workerName: string, pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
    try {
      if (this.options.killProcessTree) {
        await this.options.killProcessTree(pid, workerName);
      } else {
        await killProcessTreeAsync(pid);
      }
    } catch {
      // Best-effort full-tree cleanup on worker stop.
    }
  }

  private armRunningToolTimer(workerName: string, toolCallId: string, toolName: string): void {
    this.clearRunningToolTimer(workerName);
    if (this.disposed) return;
    if (toolName === "ask_user" || this.pendingAsksFor(workerName).length > 0) return;
    const timeoutMs = this.resolveRunningToolTimeoutMs(workerName);
    if (timeoutMs <= 0) return;
    const timer = new PauseAwareTimer(() => {
      const current = this.runningToolTimers.get(workerName);
      if (!current || current.toolCallId !== toolCallId) return;
      this.runningToolTimers.delete(workerName);
      this.runTrackedTimerOp(() =>
        this.onRunningToolTimeout(workerName, toolCallId, toolName, timeoutMs),
      );
    }, timeoutMs);
    this.runningToolTimers.set(workerName, { timer, toolCallId, toolName, timeoutMs });
  }

  private async onRunningToolTimeout(
    workerName: string,
    toolCallId: string,
    toolName: string,
    timeoutMs: number,
  ): Promise<void> {
    if (this.disposed) return;
    const pending = this.pendingToolsByWorker.get(workerName);
    if (!pending?.has(toolCallId)) return;
    if (this.pendingAsksFor(workerName).length > 0) return;

    const secs = Math.max(1, Math.round(timeoutMs / 1000));
    const reason = `running_tool timeout exceeded (${secs}s) on tool "${toolName}" (toolCallId=${toolCallId})`;
    const adapter = this.adapters.get(workerName);
    const workerPid = adapter?.getPid?.();
    if (workerPid && workerPid !== process.pid) {
      await this.killWorkerToolSubtree(workerName, workerPid);
    }

    const activeTaskId = this.activeTaskByWorker.get(workerName);
    if (activeTaskId) {
      try {
        await this.abort(activeTaskId, { reason, skipSubtreeKill: true });
      } catch {
        // Fallback cleanup if task vanished or adapter failed during abort.
        this.pendingToolsByWorker.set(workerName, new Map());
        this.activeToolsByWorker.delete(workerName);
      }
      await this.store.appendLedger("running_tool_timeout", {
        worker: workerName,
        taskId: activeTaskId,
        toolCallId,
        toolName,
        timeoutMs,
      });
      return;
    }

    this.pendingToolsByWorker.set(workerName, new Map());
    this.activeToolsByWorker.delete(workerName);
    this.explicitAbortPending.add(workerName);
    try {
      await adapter?.abort();
    } catch {
      // Best-effort abort of non-task stalled turn.
    }
    const now = Date.now();
    const binding = this.store.getWorker(workerName);
    this.store.updateWorker(workerName, {
      status: "error",
      lastError: reason,
      ...this.workTimerTransitionPatch(workerName, binding?.status, "error", now),
      stateUpdatedAt: now,
    });
    this.live.appendNotice(workerName, `✗ ${reason}`, { clearRunTimer: true });
    this.notifyUiChange(true);
    const routed = await this.notifyParent(
      workerName,
      `[Subworker Tool Timeout] ${workerName}: ${reason}`,
      "error",
    );
    if (!routed) {
      await this.options.onWorkerError?.({
        worker: workerName,
        ...(binding?.model ? { model: binding.model } : {}),
        errorMessage: reason,
        classifiedError: {
          category: "TIMEOUT",
          retryable: false,
          message: reason,
        },
        tailLines: this.live.getSnapshot(workerName, 6).lines,
      });
    }
    await this.store.appendLedger("running_tool_timeout", {
      worker: workerName,
      toolCallId,
      toolName,
      timeoutMs,
    });
  }

  /**
   * M10.5b: policy-capability auto-suspend candidate predicate (zero hardcoded roles).
   * Every non-root worker whose profile is not marked `resident: true` is eligible
   * to suspend after `leafIdleSuspendMs` (default 180_000ms) once its entire subtree
   * and maintenance operations are completely quiet.
   */
  private isLeafIdleSuspendCandidate(binding: WorkerBinding): boolean {
    if (binding.name === this.getRootActor()) return false;
    const profilePolicy = findProfilePolicy(this.topology, binding.profile);
    return profilePolicy?.resident !== true;
  }

  /** All synchronous exemptions from pure complete-idle auto-suspend. */
  private isLeafIdleSuspendExempt(
    binding: WorkerBinding,
    options: { ignoreOwnHousekeepingGate?: boolean } = {},
  ): boolean {
    const name = binding.name;
    return (
      this.disposed ||
      !this.sessionWritable ||
      this.isPaused() ||
      this.leafIdleSuspendMs <= 0 ||
      this.isResidentProfile(binding.profile) ||
      Boolean(binding.stoppedWaiting) ||
      !this.adapters.has(name) ||
      binding.status !== "idle" ||
      binding.lifecycle !== "active" ||
      this.inFlightDelivery.has(name) ||
      (this.pendingToolsByWorker.get(name)?.size ?? 0) > 0 ||
      this.inPlaceRetryTimers.has(name) ||
      this.detourProbeTimers.has(name) ||
      this.deferredErrorByWorker.has(name) ||
      this.pendingModelOpByWorker.has(name) ||
      (!options.ignoreOwnHousekeepingGate && this.housekeepingGateByWorker.has(name)) ||
      this.housekeepingWorkers.has(name) ||
      this.queuedTaskByWorker.has(name) ||
      this.settleInFlightByWorker.has(name) ||
      this.quotaHaltedByWorker.has(name) ||
      this.pendingPhysicalPrune.has(name) ||
      this.physicalPruneInFlight.has(name) ||
      this.rotationInFlight.has(name) ||
      this.pendingAsksFor(name).length > 0 ||
      this.ownsActiveTask(name) ||
      this.shouldRemainPendingIdle(name) ||
      this.hasNonTerminalChildTasks(name, { includeHousekeepingAndMaintenance: true }) ||
      this.hasLiveBgJobs(name)
    );
  }

  /** Re-verify every synchronous exemption plus live adapter state at the timer boundary. */
  private async canAutoSuspendIdleLeaf(
    worker: string,
    ignoreOwnHousekeepingGate = false,
  ): Promise<boolean> {
    const binding = this.store.getWorker(worker);
    if (!binding || !this.isLeafIdleSuspendCandidate(binding)) return false;
    if (this.isLeafIdleSuspendExempt(binding, { ignoreOwnHousekeepingGate })) return false;
    const adapter = this.adapters.get(worker);
    if (!adapter) return false;
    const state = await this.getAdapterState(worker).catch(() => undefined);
    if (!state) return false;
    if (state.isStreaming || state.isCompacting || (state.pendingMessageCount ?? 0) > 0) return false;
    const refreshed = this.store.getWorker(worker);
    return Boolean(
      refreshed && !this.isLeafIdleSuspendExempt(refreshed, { ignoreOwnHousekeepingGate }),
    );
  }

  /** Arm, reset or cancel the pure complete-idle auto-suspend timer for one worker. */
  private syncLeafIdleSuspendTimer(worker: string): void {
    const binding = this.store.getWorker(worker);
    if (
      !binding ||
      !this.isLeafIdleSuspendCandidate(binding) ||
      this.isLeafIdleSuspendExempt(binding)
    ) {
      this.clearLeafIdleSuspendTimer(worker);
      return;
    }
    const idleSinceLogicalMs =
      binding.statusEnteredAt !== undefined
        ? this.statusEnteredActiveAt(worker, binding.statusEnteredAt)
        : this.activeNow();
    const existing = this.leafIdleSuspendTimers.get(worker);
    if (
      existing &&
      existing.idleSinceLogicalMs === idleSinceLogicalMs &&
      existing.delayMs === this.leafIdleSuspendMs
    ) {
      return;
    }
    this.clearLeafIdleSuspendTimer(worker);
    const delayMs = this.leafIdleSuspendMs;
    const timer = new PauseAwareTimer(() => {
      this.leafIdleSuspendTimers.delete(worker);
      this.runTrackedTimerOp(() =>
        this.serializeHousekeeping(worker, async () => {
          if (!(await this.canAutoSuspendIdleLeaf(worker, true))) {
            // Busy / exempt at the deadline: postpone via resync after gate release rather than dropping.
            return;
          }
          await this.stopWorker(worker, {
            suspendForResume: true,
            reason: "suspended",
            suspendReason: "idle_timeout",
            ledgerEvent: "worker_suspended",
            ledgerData: { suspendReason: "idle_timeout" },
          });
        }),
      );
    }, delayMs);
    this.leafIdleSuspendTimers.set(worker, { timer, idleSinceLogicalMs, delayMs });
  }

  /** Re-arm / cancel all existing leaf idle timers after a policy or pause change. */
  private resyncAllLeafIdleSuspendTimers(): void {
    for (const name of [...this.leafIdleSuspendTimers.keys(), ...this.adapters.keys()]) {
      this.syncLeafIdleSuspendTimer(name);
    }
  }

  private formatHousekeepingGuidanceText(caller: string, payload: ContextGuidancePayload): string {
    const advisory = formatContextGuidanceBlock(caller, {
      ...(payload.disposable !== undefined ? { disposable: payload.disposable } : {}),
      ...(payload.retain !== undefined ? { retain: payload.retain } : {}),
      ...(payload.note !== undefined ? { note: payload.note } : {}),
    });
    const advisoryLines = advisory ? advisory.split("\n").slice(1) : [];
    const m = getMessages().worker.housekeeping;
    return [
      `[Housekeeping Context Guidance from ${caller}]`,
      m.intro,
      ...advisoryLines,
      m.outro,
    ].join("\n");
  }

  private scheduleHousekeepingTimeout(worker: string, state: HousekeepingWorkerState): void {
    let settled = false;
    const timer = new PauseAwareTimer(() => {
      if (this.disposed || settled || this.housekeepingWorkers.get(worker) !== state || state.outcome) return;
      settled = true;
      state.outcome = "timeout";
      state.abortAwaitingSettle = true;
      state.abortSettled = false;
      state.clearTimer();
      this.explicitAbortPending.add(worker);
      this.live.appendNotice(worker, "↳ housekeeping timeout fallback: aborting silent turn", {
        activity: "housekeeping abort (timeout)",
      });
      this.notifyUiChange(true);
      this.runTrackedTimerOp(async () => {
        const adapter = this.adapters.get(worker);
        if (!adapter) {
          if (this.disposed || this.housekeepingWorkers.get(worker) !== state) return;
          state.abortAwaitingSettle = false;
          state.abortFallbackFired = true;
          this.explicitAbortPending.delete(worker);
          this.setObjectiveStatus(worker, "error");
          await this.drainQueuedHousekeepingTask(worker);
          return;
        }
        try {
              const hkBinding = this.store.getWorker(worker);
          const hkPid = adapter.getPid?.();
          if (
            hkPid &&
            hkPid !== process.pid &&
            hkBinding &&
            this.isPiRpcWorker(hkBinding.backend) &&
            (process.platform === "win32" || Boolean(this.options.killToolSubtree))
          ) {
            await this.killWorkerToolSubtree(worker, hkPid);
          }
          await adapter.abort();
        } catch {
          // Best-effort abort; still wait for agent_settled or secondary fallback timeout.
        }
        if (this.disposed || this.housekeepingWorkers.get(worker) !== state) return;
        // If agent_settled already arrived during await adapter.abort(), settle path owns drain.
        if (state.abortSettled || !state.abortAwaitingSettle) return;
        const fallbackDelayMs = Math.min(this.housekeepingTimeoutMs(), 5_000);
        let fallbackDone = false;
        const fallbackTimer = new PauseAwareTimer(() => {
          if (fallbackDone || this.disposed || this.housekeepingWorkers.get(worker) !== state) return;
          fallbackDone = true;
          state.abortAwaitingSettle = false;
          state.abortFallbackFired = true;
          state.clearFallbackTimer?.();
          this.explicitAbortPending.delete(worker);
          this.setObjectiveStatus(worker, "error");
          this.live.appendNotice(
            worker,
            "↳ housekeeping abort did not settle before fallback timeout; failing queued task safely",
            { activity: "housekeeping abort fallback" },
          );
          this.notifyUiChange(true);
          this.runTrackedTimerOp(() => this.drainQueuedHousekeepingTask(worker));
        }, fallbackDelayMs);
        state.clearFallbackTimer = () => {
          if (fallbackDone) return;
          fallbackDone = true;
          fallbackTimer.cancel();
        };
      });
    }, this.housekeepingTimeoutMs());
    state.clearTimer = () => {
      if (settled) return;
      settled = true;
      timer.cancel();
    };
  }

  /** Start a silent t1 housekeeping wake turn (no TaskRecord, no directSteerWokenPendingIdle). */
  private async startHousekeepingWake(
    caller: string,
    worker: string,
    payload: ContextGuidancePayload,
    adapter: WorkerRuntimeAdapter,
    at: number,
  ): Promise<AdvisorySteerResult | undefined> {
    const text = this.formatHousekeepingGuidanceText(caller, payload);
    const now = Date.now();
    const state: HousekeepingWorkerState = {
      caller,
      startedAt: now,
      ...(payload.shadow ? { shadow: true } : {}),
      clearTimer: () => {},
    };
    this.scheduleHousekeepingTimeout(worker, state);
    this.housekeepingWorkers.set(worker, state);

    this.explicitAbortPending.delete(worker);
    this.modelSwitchAbortByWorker.delete(worker);
    this.finalAssistantByWorker.delete(worker);
    this.lastErrorByWorker.delete(worker);
    this.abortedByWorker.delete(worker);
    this.telemetryByWorker.set(worker, newTelemetry());
    this.pendingToolsByWorker.set(worker, new Map());
    this.turnOutputTokensByWorker.delete(worker);
    this.settlementHoldAttemptsByWorker.delete(worker);
    this.clearInPlaceRetryTimer(worker);
    this.inPlaceErrorRetryAttemptsByWorker.delete(worker);
    this.turnStartedAt.set(worker, now);
    this.setObjectiveStatus(worker, "waiting_llm");
    this.lastPromptByWorker.set(worker, text);
    this.thinkingDowngradeAttemptsByWorker.delete(worker);

    try {
      const disposition = await adapter.prompt(text);
      if (disposition === "handled") {
        throw new Error("Housekeeping prompt was handled without starting a run");
      }
      this.addEstimatedPromptTokens(worker, text);
    } catch (error) {
      this.endHousekeeping(worker);
      this.turnStartedAt.delete(worker);
      this.setObjectiveStatus(worker, "idle");
      this.syncLeafIdleSuspendTimer(worker);
      const reason = error instanceof Error ? error.message : String(error);
      await this.store.appendLedger("context_guidance", {
        caller,
        target: worker,
        mode: "rejected",
        housekeeping: true,
        reason,
      });
      return {
        worker,
        caller,
        delivered: false,
        mode: "rejected",
        reason,
        at,
      };
    }

    this.live.appendNotice(worker, `↳ housekeeping context_guidance from ${caller}`, {
      activity: `housekeeping context_guidance from ${caller}`,
    });
    this.notifyUiChange(true);
    await this.store.appendLedger("context_guidance", {
      caller,
      target: worker,
      mode: "wake",
      housekeeping: true,
    });
    return { worker, caller, delivered: true, mode: "wake", at };
  }

  /** Drain the single queued task only after deliverTurnSettled and physical prune complete. */
  private async drainQueuedHousekeepingTask(workerName: string): Promise<void> {
    await this.awaitPendingPhysicalPrune(workerName);
    await this.serializeHousekeeping(workerName, async () => {
      const state = this.housekeepingWorkers.get(workerName);
      const queued = this.queuedTaskByWorker.get(workerName);
      if (!state && !queued) return;
      // A fresh housekeeping turn with no outcome has not settled yet; never clear or drain it.
      if (state && !state.outcome) return;
      // Wait for an aborted housekeeping turn's agent_settled (or secondary fallback) before draining.
      if (state && state.abortAwaitingSettle) return;
      this.endHousekeeping(workerName);
      if (!queued) return;
      this.queuedTaskByWorker.delete(workerName);

      const outcome = state?.outcome ?? "settled";

      const binding = this.store.getWorker(workerName);
      const adapter = this.adapters.get(workerName);
      const unrecoverable =
        outcome === "error" ||
        Boolean(state?.abortFallbackFired) ||
        (outcome === "timeout" && !state?.abortSettled) ||
        this.explicitAbortPending.has(workerName) ||
        !binding ||
        binding.status === "offline" ||
        binding.status === "error" ||
        !adapter;
      if (unrecoverable) {
        const reason = `Housekeeping ${outcome} before queued task #${queued.record.taskId} could start`;
        await this.failQueuedHousekeepingTask(workerName, queued, reason);
        return;
      }
      await this.launchQueuedHousekeepingTask(workerName, queued, adapter);
    });
    this.syncLeafIdleSuspendTimer(workerName);
  }

  private async failQueuedHousekeepingTask(
    workerName: string,
    queued: QueuedHousekeepingTask,
    reason: string,
  ): Promise<void> {
    const latest = this.store.getTask(queued.record.taskId);
    if (!latest || TERMINAL_STATUSES.has(latest.status)) {
      return;
    }
    const now = Date.now();
    this.store.updateTask(queued.record.taskId, {
      status: "FAILED",
      lastError: reason,
      stateUpdatedAt: now,
      settledAt: now,
    });
    this.live.setActivity(workerName, `failed: ${reason}`, queued.record.taskId, true);
    this.notifyUiChange(true);
    await this.notifyParent(
      workerName,
      `[Subworker Error] ${workerName} #${queued.record.taskId} FAILED: ${reason}`,
      "error",
    );
    this.refreshAncestorsAfterSettle(workerName);
    await this.store.appendLedger("task_failed", {
      taskId: queued.record.taskId,
      worker: workerName,
      error: reason,
      housekeeping: true,
    });
  }

  private async launchQueuedHousekeepingTask(
    workerName: string,
    queued: QueuedHousekeepingTask,
    adapter: WorkerRuntimeAdapter,
  ): Promise<void> {
    if (this.explicitAbortPending.has(workerName)) {
      await this.failQueuedHousekeepingTask(
        workerName,
        queued,
        `Refusing to launch queued task #${queued.record.taskId} while prior abort is still unconverged`,
      );
      return;
    }
    const now = Date.now();
    const record = queued.record;
    this.lastErrorByWorker.delete(workerName);
    this.directSteerWokenPendingIdle.delete(workerName);
    this.explicitAbortPending.delete(workerName);
    this.modelSwitchAbortByWorker.delete(workerName);
    this.pendingErrorNoticeByWorker.delete(workerName);
    this.clearDeferredError(workerName);
    this.clearInPlaceRetryTimer(workerName);
    this.turnStartedAt.set(workerName, now);
    this.finalAssistantByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.settlementHoldAttemptsByWorker.delete(workerName);
    this.activeTaskByWorker.set(workerName, record.taskId);
    this.store.updateTask(record.taskId, {
      status: "RUNNING",
      workerState: "waiting_llm",
      lastError: undefined,
      stateUpdatedAt: now,
    });
    this.setObjectiveStatus(workerName, "waiting_llm");
    this.live.onTaskDispatched(workerName, record.taskId, record.spec.goal);
    this.notifyUiChange(true);

    const flushedMemos = this.flushPendingMemos(workerName);
    const promptText = buildTaskPrompt(record);
    const steerPrefix = queued.pendingSteers.length > 0 ? `${queued.pendingSteers.join("\n\n")}\n\n` : "";
    const memoPrefix = flushedMemos.length > 0 ? `${flushedMemos.join("\n\n")}\n\n` : "";
    const finalPrompt = `${memoPrefix}${steerPrefix}${promptText}`;
    this.lastPromptByWorker.set(workerName, finalPrompt);
    this.recordLastTriggerInput(workerName, finalPrompt);
    this.degenerationReplayAttemptsByTask.delete(this.degenerationTaskKey(workerName, record.taskId));
    this.bumpTurnGeneration(workerName);
    this.thinkingDowngradeAttemptsByWorker.delete(workerName);
    this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
    try {
      const disposition = await adapter.prompt(finalPrompt);
      this.addEstimatedPromptTokens(workerName, finalPrompt);
      if (disposition === "handled") {
        throw new Error("Task prompt was handled without starting a run");
      }
      await this.store.appendLedger("task_dispatched", {
        taskId: record.taskId,
        worker: workerName,
        replyTo: record.spec.replyTo,
        drainedAfterHousekeeping: true,
      });
    } catch (error) {
      this.prependPendingMemos(workerName, flushedMemos);
      const failedAt = Date.now();
      const errMsg = error instanceof Error ? error.message : String(error);
      this.store.updateTask(record.taskId, {
        status: "FAILED",
        lastError: errMsg,
        stateUpdatedAt: failedAt,
      });
      this.setObjectiveStatus(workerName, "idle");
      this.activeTaskByWorker.delete(workerName);
      this.live.setActivity(workerName, `failed: ${errMsg}`, record.taskId, true);
      this.notifyUiChange(true);
      this.syncLeafIdleSuspendTimer(workerName);
      await this.store.appendLedger("task_failed", { taskId: record.taskId, error: errMsg });
      await this.notifyParent(
        workerName,
        `[Subworker Error] ${workerName} #${record.taskId} FAILED: ${errMsg}`,
        "error",
      );
    }
  }

  private pendingAsksFor(worker: string): PendingWorkerAsk[] {
    return [...this.pendingAsks.values()]
      .filter((ask) => ask.worker === worker)
      .sort((a, b) => a.requestedAt - b.requestedAt);
  }

  getPendingAsks(worker?: string): PendingWorkerAsk[] {
    return worker ? this.pendingAsksFor(worker) : [...this.pendingAsks.values()];
  }

  getActiveBgJobs(worker: string): PendingJob[] {
    return (this.activeBgJobsByWorker.get(worker) ?? []).filter((job) => job.status === "running");
  }

  /** Live non-detached background jobs that objectively block task settlement. */
  getBlockingBgJobs(worker: string): PendingJob[] {
    this.hasLiveBgJobs(worker);
    return this.getActiveBgJobs(worker).filter((job) => !job.detach);
  }

  private formatPendingIdleBlockers(worker: string): string {
    const parts: string[] = [];
    const workers = this.store.listWorkers();
    const tasks = this.store.listTasks();
    const unsettledChildren: string[] = [];
    for (const childName of descendants(workers, worker)) {
      const binding = workers.find((item) => item.name === childName);
      if (binding?.lifecycle === "discarded") continue;
      const childTasks = tasks.filter((t) => t.worker === childName && !TERMINAL_STATUSES.has(t.status));
      if (childTasks.length > 0) {
        unsettledChildren.push(
          ...childTasks.map((t) => `${childName}(#${t.taskId}:${binding?.status ?? t.workerState ?? t.status})`),
        );
      } else if (binding && binding.status !== "idle" && binding.status !== "offline" && binding.status !== "error") {
        unsettledChildren.push(`${childName}(${binding.status})`);
      }
    }
    if (unsettledChildren.length > 0) {
      parts.push(`unsettled subworkers [${unsettledChildren.join(", ")}]`);
    }
    const jobs = this.getBlockingBgJobs(worker);
    if (jobs.length > 0) {
      parts.push(
        `blocking bg jobs [${jobs.map((j) => `${j.jobId}${j.pid ? ` pid=${j.pid}` : ""} "${j.command}"`).join(", ")}]`,
      );
    }
    return parts.length > 0 ? parts.join(" and ") : "pending objective blockers";
  }

  /** Objective live bg jobs: stale entries with dead OS PIDs are cleared immediately. */
  hasLiveBgJobs(worker: string): boolean {
    const jobs = this.activeBgJobsByWorker.get(worker);
    if (!jobs || jobs.length === 0) return false;
    const live = jobs.filter(
      (job) => job.status === "running" && (job.pid === undefined || job.pid <= 0 || isPidAlive(job.pid)),
    );
    if (live.length === 0) this.activeBgJobsByWorker.delete(worker);
    else if (live.length !== jobs.length) this.activeBgJobsByWorker.set(worker, live);
    return live.some((job) => !job.detach);
  }

  /**
   * Objective non-terminal child tasks / active descendants.
   * By default preserves M10.3 pending_idle convergence (silent housekeeping without
   * a non-terminal task and taskless error nodes do not stall parent pending_idle).
   * When `includeHousekeepingAndMaintenance` is true (parent auto-suspend exemptions),
   * descendant housekeeping, prune/rotation, live bg jobs, and taskless error states
   * also exempt the ancestor from `idle_timeout`.
   */
  hasNonTerminalChildTasks(
    worker: string,
    options: { includeHousekeepingAndMaintenance?: boolean } = {},
  ): boolean {
    const includeExtras = options.includeHousekeepingAndMaintenance === true;
    const workers = this.store.listWorkers();
    const tasks = this.store.listTasks();
    return descendants(workers, worker).some((name) => {
      const binding = workers.find((item) => item.name === name);
      if (binding?.lifecycle === "discarded") return false;
      // M10.8 Track 4: offline(suspended|discarded) descendants cannot hold ghost
      // non-terminal TaskRecords that lock an ancestor in pending_idle forever.
      if (binding?.status === "offline" && binding.lifecycle === "suspended") {
        return false;
      }
      const hasNonTerminalTask = tasks.some(
        (task) => task.worker === name && !TERMINAL_STATUSES.has(task.status),
      );
      if (includeExtras) {
        if (
          this.housekeepingWorkers.has(name) ||
          this.housekeepingGateByWorker.has(name) ||
          this.pendingPhysicalPrune.has(name) ||
          this.physicalPruneInFlight.has(name) ||
          this.rotationInFlight.has(name) ||
          this.hasLiveBgJobs(name)
        ) {
          return true;
        }
        if (binding && binding.status === "error") return true;
      } else {
        // M10.3 Track A: a silent housekeeping turn with no non-terminal task must not
        // block an ancestor's pending_idle convergence.
        if (this.housekeepingWorkers.has(name) && !hasNonTerminalTask) return false;
      }
      // M10.7.1: a direct child still running an RPC turn or holding a live non-detached
      // bg_run job keeps the parent orchestrator safely in pending_idle.
      if (this.hasLiveBgJobs(name)) return true;
      if (binding && binding.status !== "idle" && binding.status !== "offline" && binding.status !== "error") {
        return true;
      }
      return hasNonTerminalTask;
    });
  }

  /**
   * Pure objective pending_idle predicate: an online, non-streaming, non-error,
   * non-ask node stays pending_idle iff it owns an active non-terminal task AND
   * has non-terminal child tasks or live blocking (non-detached) bg jobs.
   */
  shouldRemainPendingIdle(worker: string): boolean {
    return this.ownsActiveTask(worker) && (this.hasNonTerminalChildTasks(worker) || this.hasLiveBgJobs(worker));
  }

  /**
   * One-shot whole-tree objective reconciliation. Converges stale `pending_idle`
   * nodes (and their open tasks) to `idle`, clears sticky dead bg markers, and
   * refreshes ancestors. Exposed via BridgeHost for lifecycle monitor callers.
   */
  reconcilePendingIdleTree(): { checked: number; converged: string[]; settledTasks: string[] } {
    const workers = this.store.listWorkers();
    const converged: string[] = [];
    const settledTasks: string[] = [];
    for (const binding of workers) {
      const name = binding.name;
      // Clear stale sticky bg markers on every node, not only pending_idle ones.
      this.hasLiveBgJobs(name);
      if (binding.status !== "pending_idle") continue;
      if (binding.lifecycle === "suspended" || binding.lifecycle === "discarded") continue;
      if (binding.stoppedWaiting) continue;
      if (this.pendingAsksFor(name).length > 0 || (this.pendingToolsByWorker.get(name)?.size ?? 0) > 0) {
        continue;
      }
      if (this.shouldRemainPendingIdle(name)) continue;
      this.setObjectiveStatus(name, "idle");
      const openTask = this.store
        .listTasks()
        .find((task) => task.worker === name && !TERMINAL_STATUSES.has(task.status));
      if (openTask) {
        settledTasks.push(openTask.taskId);
        this.store.updateTask(openTask.taskId, {
          status: "SETTLED",
          workerState: "idle",
          lastError: undefined,
          settledAt: Date.now(),
          stateUpdatedAt: Date.now(),
        });
        if (this.activeTaskByWorker.get(name) === openTask.taskId) {
          this.activeTaskByWorker.delete(name);
        }
      }
      converged.push(name);
      this.refreshAncestorsAfterSettle(name);
      this.syncLeafIdleSuspendTimer(name);
    }
    return { checked: workers.length, converged, settledTasks };
  }

  private ownsActiveTask(worker: string): boolean {
    return this.store
      .listTasks()
      .some((task) => task.worker === worker && !TERMINAL_STATUSES.has(task.status));
  }

  private subtreeHasPending(worker: string): boolean {
    const workers = this.store.listWorkers();
    const tasks = this.store.listTasks();
    return descendants(workers, worker).some((name) => {
      const binding = workers.find((item) => item.name === name);
      if (binding?.lifecycle === "discarded") return false;
      if (binding?.status === "offline" && binding.lifecycle === "suspended") {
        return false;
      }
      const hasNonTerminalTask = tasks.some(
        (task) => task.worker === name && !TERMINAL_STATUSES.has(task.status),
      );
      if (this.housekeepingWorkers.has(name) && !hasNonTerminalTask) return false;
      if (this.hasLiveBgJobs(name)) return true;
      if (binding && binding.status !== "idle" && binding.status !== "offline" && binding.status !== "error") {
        return true;
      }
      return hasNonTerminalTask;
    });
  }

  /**
   * True while the worker's own RPC turn has not reached agent_settled/delivery.
   * Used to prevent delegation-bg-state zero-job callbacks from prematurely SETTLING
   * an active TaskRecord while a followUp wakeup or live tool call is still in flight.
   */
  private isRpcTurnActive(worker: string): boolean {
    const binding = this.store.getWorker(worker);
    if (!binding) return false;
    return (
      binding.status === "waiting_llm" ||
      binding.status === "running_tool" ||
      this.inFlightDelivery.has(worker) ||
      this.turnStartedAt.has(worker) ||
      this.pendingBgFollowUpByWorker.has(worker)
    );
  }

  /**
   * Watermark keys identify a specific output entry. A content hash keeps duplicate
   * replays idempotent while still allowing two different messages in the same ms.
   */
  private outputKey(
    worker: string,
    message: Record<string, unknown>,
    rawEvent: Record<string, unknown>,
    timestamp: number,
  ): string {
    for (const candidate of [message.id, message.entryId, rawEvent.id, rawEvent.entryId, rawEvent.messageId]) {
      if (typeof candidate === "string" && candidate) return `id:${candidate}`;
      if (typeof candidate === "number" && Number.isFinite(candidate)) return `id:${candidate}`;
    }
    // Without an entry id, the timestamp is the only stable identity. Content may
    // legitimately differ between two events carrying the same id/timestamp, so an
    // explicit entryId/seq is required before we treat them as distinct outputs.
    if (typeof rawEvent.seq === "number" && Number.isFinite(rawEvent.seq)) {
      return `seq:${rawEvent.seq}`;
    }
    return `ts:${timestamp}`;
  }

  /**
   * Walk the parent chain after any child convergence. An ancestor in pending_idle
   * returns to idle once its whole subtree is quiet.
   */
  private refreshAncestorsAfterSettle(child: string): void {
    const rootActor = this.getRootActor();
    let cursor = this.store.getWorker(child)?.parent;
    const seen = new Set<string>([child]);
    while (cursor && cursor !== rootActor && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = cursor;
      cursor = this.store.getWorker(parent)?.parent;
      const binding = this.store.getWorker(parent);
      if (!binding) continue;
      // Only a parent that is already converging in pending_idle may be flipped to
      // idle here. A parent still waiting_llm/running_tool or already offline/error
      // owns its own task and must not be settled prematurely.
      if (binding.status !== "pending_idle") break;
      const converged =
        !this.hasNonTerminalChildTasks(parent) &&
        !this.hasLiveBgJobs(parent) &&
        this.pendingAsksFor(parent).length === 0 &&
        (this.pendingToolsByWorker.get(parent)?.size ?? 0) === 0;
      if (!converged) continue;
      this.setObjectiveStatus(parent, "idle");
      const activeTask = this.store
        .listTasks()
        .find((task) => task.worker === parent && !TERMINAL_STATUSES.has(task.status));
      if (activeTask) {
        this.store.updateTask(activeTask.taskId, {
          status: "SETTLED",
          workerState: "idle",
          lastError: undefined,
          settledAt: Date.now(),
          stateUpdatedAt: Date.now(),
        });
        if (this.activeTaskByWorker.get(parent) === activeTask.taskId) {
          this.activeTaskByWorker.delete(parent);
        }
      }
    }
  }

  private refreshParentAfterChildSettle(child: string): void {
    this.refreshAncestorsAfterSettle(child);
  }

  /**
   * Reply to a suspended worker UI request using Pi's native extension_ui_response channel.
   * The worker tool receives the answer verbatim as its tool result.
   */
  async answerAsk(
    worker: string,
    request: { answer?: string; requestId?: string; cancel?: boolean },
  ): Promise<PendingWorkerAsk> {
    this.assertSessionWritable("answerAsk");
    const candidates = this.pendingAsksFor(worker);
    let ask: PendingWorkerAsk | undefined;
    if (request.requestId?.trim()) {
      ask = this.pendingAsks.get(request.requestId.trim());
      if (!ask || ask.worker !== worker) {
        throw new Error(`Unknown pending question ${request.requestId} for worker ${worker}`);
      }
    } else if (candidates.length === 0) {
      throw new Error(`No pending question for worker ${worker}`);
    } else if (candidates.length > 1) {
      throw new Error(
        `Worker ${worker} has ${candidates.length} pending questions; supply requestId (${candidates
          .map((item) => item.requestId)
          .join(", ")}).`,
      );
    } else {
      ask = candidates[0];
    }
    if (!ask) throw new Error(`No pending question for worker ${worker}`);
    if (!request.cancel && !request.answer?.trim()) {
      throw new Error(`Answer for ${ask.requestId} cannot be empty (use cancel to dismiss)`);
    }

    let payload: { value: string } | { confirmed: boolean } | { cancelled: true };
    if (request.cancel) {
      payload = { cancelled: true };
    } else if (ask.method === "confirm") {
      const confirmed = parseConfirmAnswer(request.answer!);
      if (confirmed === undefined) {
        throw new Error(
          `Confirmation ${ask.requestId} needs a boolean answer (yes/y/true/1/confirm or no/n/false/0).`,
        );
      }
      payload = { confirmed };
    } else {
      payload = { value: request.answer! };
    }

    await this.awaitPendingPhysicalPrune(worker);
    const adapter = this.requireAdapter(worker);
    await adapter.respondToUi(ask.requestId, payload);
    this.pendingAsks.delete(ask.requestId);

    const remaining = this.pendingAsksFor(worker);
    const hasPendingAskNotices = (this.pendingAskNoticesByWorker.get(worker)?.length ?? 0) > 0;
    const hasPendingTools = (this.pendingToolsByWorker.get(worker)?.size ?? 0) > 0;
    const nextStatus: WorkerStatus = remaining.length
      ? "waiting_ask_tool"
      : this.activeTaskByWorker.has(worker) || hasPendingAskNotices || hasPendingTools
        ? "waiting_llm"
        : this.ownsActiveTask(worker) && (this.getBlockingBgJobs(worker).length > 0 || this.subtreeHasPending(worker))
          ? "pending_idle"
          : "idle";
    this.setObjectiveStatus(worker, nextStatus);
    this.syncLeafIdleSuspendTimer(worker);
    this.live.appendNotice(worker, `✓ answered ${ask.requestId}: ${ask.question}`, {
      taskId: ask.taskId,
      activity: request.cancel ? `cancelled question ${ask.requestId}` : `answered ${ask.requestId}`,
    });
    this.notifyUiChange(true);
    const flushPromise = remaining.length === 0 ? this.flushPendingAskNotices(worker) : undefined;
    await this.store.appendLedger("worker_ask_answered", {
      worker,
      requestId: ask.requestId,
      taskId: ask.taskId,
      cancelled: request.cancel === true,
    });
    if (flushPromise) await flushPromise;
    return ask;
  }

  private removeUnpairedAskToolCallId(worker: string, toolCallId: string): void {
    const queue = this.unpairedAskToolCallIdsByWorker.get(worker);
    if (!queue) return;
    const idx = queue.indexOf(toolCallId);
    if (idx < 0) return;
    queue.splice(idx, 1);
    if (queue.length === 0) this.unpairedAskToolCallIdsByWorker.delete(worker);
  }

  private claimAskToolCallId(worker: string, explicitToolCallId?: string): string | undefined {
    if (explicitToolCallId) {
      this.removeUnpairedAskToolCallId(worker, explicitToolCallId);
      return explicitToolCallId;
    }
    const queue = this.unpairedAskToolCallIdsByWorker.get(worker);
    if (!queue || queue.length === 0) return undefined;
    const claimed = queue.shift();
    if (queue.length === 0) this.unpairedAskToolCallIdsByWorker.delete(worker);
    return claimed;
  }

  private handleUiRequest(
    worker: string,
    event: Record<string, unknown>,
    taskId: string | undefined,
  ): void {
    const method = typeof event.method === "string" ? event.method : "";
    if (!BLOCKING_UI_METHODS.has(method)) return;
    const requestId = typeof event.id === "string" && event.id.trim() ? event.id : "";
    if (!requestId || this.syncDeliveredAsks.has(requestId)) return;
    this.rememberDeliveredAsk(requestId);

    const parsed = parseAskUserTitle(typeof event.title === "string" ? event.title : "");
    const options = Array.isArray(event.options)
      ? event.options.filter((option): option is string => typeof option === "string" && option.trim().length > 0)
      : undefined;
    const fallbackText = typeof event.message === "string" && event.message.trim()
      ? event.message
      : typeof event.title === "string" && event.title.trim()
        ? event.title
        : method;
    const source: PendingWorkerAsk["source"] = parsed ? "ask_user" : "ui-fallback";
    const questionText = (parsed?.question || fallbackText).trim();
    // Single-task [SPLIT_CHALLENGE] guard: at most one round reaches the parent for final adjudication.
    const activeTaskId = taskId ?? this.activeTaskByWorker.get(worker);
    if (source === "ask_user" && activeTaskId && /^\[split_challenge\]/i.test(questionText)) {
      const rounds = this.splitChallengeRoundsByTask.get(activeTaskId) ?? 0;
      if (rounds >= 1) {
        const m = getMessages().worker.splitChallenge;
        const rejection = m.rejection;
        const adapter = this.adapters.get(worker);
        void Promise.resolve(adapter?.respondToUi(requestId, { value: rejection })).catch(() => {
          // Best-effort direct rejection; never block the worker scheduler.
        });
        this.live.appendNotice(
          worker,
          m.notice,
          { taskId: activeTaskId, activity: "split_challenge_limit_reached" },
        );
        this.notifyUiChange(true);
        void Promise.resolve(
          this.notifyParent(
            worker,
            m.parentNotice(activeTaskId, rounds + 1),
            "ask",
          ),
        ).catch(() => {
          // Non-blocking parent hint; scheduling continues uninterrupted.
        });
        return;
      }
      this.splitChallengeRoundsByTask.set(activeTaskId, 1);
    }
    const rawEventToolCallId =
      typeof event.toolCallId === "string" || typeof event.toolCallId === "number"
        ? String(event.toolCallId).trim()
        : "";
    const toolCallId =
      source === "ask_user"
        ? this.claimAskToolCallId(worker, rawEventToolCallId || undefined)
        : undefined;
    const ask: PendingWorkerAsk = {
      requestId,
      worker,
      ...(taskId ? { taskId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      question: parsed?.question || fallbackText,
      ...(options?.length ? { options } : {}),
      urgency: parsed?.urgency ?? "normal",
      method,
      requestedAt: Date.now(),
      source,
    };
    this.pendingAsks.set(requestId, ask);
    this.setObjectiveStatus(worker, "waiting_ask_tool");
    this.live.appendNotice(worker, `? [${ask.source === "ask_user" ? "ask_user" : `ui:${method}`}] ${ask.question}`, {
      taskId,
      activity: `waiting for answer: ${ask.question.slice(0, 80)}`,
    });
    this.notifyUiChange(true);
    if (this.suppressedBoundaryDirectSteerNotice.delete(worker)) return;
    this.consumePendingDirectSteerForBoundary(worker, "waiting_ask_tool");
    void Promise.resolve(this.options.onWorkerAsk?.(ask)).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      this.live.appendNotice(worker, `✗ Failed to publish question: ${msg}`, { taskId });
    });
  }

  /**
   * Worker-side managed jobs append a CustomEntry (no LLM turn, no assistant timestamp change).
   * Harness uses it to converge pending_idle deterministically without a second SETTLED report.
   */
  private handleAppendedEntry(worker: string, event: Record<string, unknown>): void {
    const entry = isRecord(event.entry) ? event.entry : undefined;
    if (!entry) return;
    if (entry.customType === "self-context-fold" && isRecord(entry.data)) {
      const now = Date.now();
      const batchId = typeof entry.data.batchId === "string" ? entry.data.batchId : `fold-${now}`;
      this.lastFoldOrCompactionAt.set(worker, now);
      let savedTokens = 0;
      if (Array.isArray(entry.data.ranges)) {
        for (const range of entry.data.ranges) {
          if (!isRecord(range)) continue;
          const orig = typeof range.originalTokens === "number" && Number.isFinite(range.originalTokens) ? range.originalTokens : 0;
          const summ = typeof range.summaryTokens === "number" && Number.isFinite(range.summaryTokens) ? range.summaryTokens : 0;
          if (orig > summ) savedTokens += Math.max(0, orig - summ);
        }
      }
      if (Array.isArray(entry.data.stubToolResults)) {
        for (const stub of entry.data.stubToolResults) {
          if (!isRecord(stub)) continue;
          const orig = typeof stub.originalTokens === "number" && Number.isFinite(stub.originalTokens) ? stub.originalTokens : 0;
          const summ = typeof stub.summaryTokens === "number" && Number.isFinite(stub.summaryTokens) ? stub.summaryTokens : 0;
          if (orig > summ) savedTokens += Math.max(0, orig - summ);
        }
      }
      if (savedTokens > 0) {
        const savings = this.foldSavingsByWorker.get(worker) ?? [];
        savings.push({ batchId, savedTokens });
        this.foldSavingsByWorker.set(worker, savings);
      }
      const prev = this.getEffectiveContextUsage(worker);
      if (prev) {
        const nextUsed = Math.max(0, prev.usedTokens - savedTokens);
        const contextWindow = prev.contextWindow ?? this.resolveContextWindow(worker);
        this.recordContextUsage(worker, buildContextUsage(nextUsed, contextWindow, true, now), true);
      }
      this.live.appendNotice(
        worker,
        `↳ self-context-fold: saved ~${Math.round(savedTokens)} tokens`,
        { activity: `self-compact saved ~${Math.round(savedTokens)} tokens` },
      );
      const isStubOnlyFold =
        entry.data.stubOnly === true &&
        (!Array.isArray(entry.data.ranges) || entry.data.ranges.length === 0);
      const binding = this.store.getWorker(worker);
      if (
        !isStubOnlyFold &&
        worker !== this.getRootActor() &&
        binding &&
        isPiRpcBackendId(binding.backend)
      ) {
        this.physicalPruneRetries.delete(worker);
        this.pendingPhysicalPrune.add(worker);
      }
      this.notifyUiChange(true);
      this.syncLeafIdleSuspendTimer(worker);
      return;
    }
    if (entry.customType === "self-context-unfold") {
      const now = Date.now();
      this.lastFoldOrCompactionAt.set(worker, now);
      const data = isRecord(entry.data) ? entry.data : {};
      const savings = this.foldSavingsByWorker.get(worker) ?? [];
      const requestedIds = Array.isArray(data.unfoldedBatchIds)
        ? data.unfoldedBatchIds.filter((id): id is string => typeof id === "string")
        : [];
      let restoredTokens = 0;
      const remaining: Array<{ batchId: string; savedTokens: number }> = [];
      for (const saving of savings) {
        const shouldRestore =
          data.target === "all" ||
          requestedIds.includes(saving.batchId) ||
          (data.target === "last" && saving === savings[savings.length - 1]) ||
          data.target === saving.batchId;
        if (shouldRestore) restoredTokens += saving.savedTokens;
        else remaining.push(saving);
      }
      if (remaining.length > 0) this.foldSavingsByWorker.set(worker, remaining);
      else this.foldSavingsByWorker.delete(worker);
      const prev = this.getEffectiveContextUsage(worker);
      if (prev) {
        const contextWindow = prev.contextWindow ?? this.resolveContextWindow(worker);
        this.recordContextUsage(
          worker,
          buildContextUsage(prev.usedTokens + restoredTokens, contextWindow, true, now),
          true,
        );
      }
      this.live.appendNotice(
        worker,
        `↳ self-context-unfold: restored ~${Math.round(restoredTokens)} tokens`,
        { activity: `self-compact restored ~${Math.round(restoredTokens)} tokens` },
      );
      this.notifyUiChange(true);
      return;
    }
    if (entry.customType !== "delegation-bg-state" || !isRecord(entry.data)) return;
    const jobs = pendingJobsFromResult({ details: entry.data });
    if (!jobs) return;
    const followUpPending = entry.data.followUpPending === true;
    if (followUpPending) this.pendingBgFollowUpByWorker.add(worker);
    else if (!jobs.some((job) => !job.detach && job.status === "running")) {
      this.pendingBgFollowUpByWorker.delete(worker);
    }
    this.activeBgJobsByWorker.set(worker, jobs);
    const activeJobs = jobs.filter(
      (job) =>
        !job.detach &&
        job.status === "running" &&
        (job.pid === undefined || job.pid <= 0 || isPidAlive(job.pid)),
    );
    const hasActiveTask = this.store
      .listTasks()
      .some((task) => task.worker === worker && !TERMINAL_STATUSES.has(task.status));
    const hasAsk = this.pendingAsksFor(worker).length > 0;
    const hasPendingTool = (this.pendingToolsByWorker.get(worker)?.size ?? 0) > 0;
    if (this.getStoppedWaiting(worker)) {
      this.live.appendNotice(worker, `↳ bg-state: ${activeJobs.length} active job(s) (stopped-waiting)`, {
        activity: `stopped-waiting (bg active=${activeJobs.length})`,
      });
      this.notifyUiChange(true);
      this.notifyOnlineActivityChanged();
      return;
    }
    let convergedTask: TaskRecord | undefined;
    const bindingStatus = this.store.getWorker(worker)?.status;
    const canSettleAfterBgZero =
      activeJobs.length === 0 &&
      !hasAsk &&
      !hasPendingTool &&
      !followUpPending &&
      !this.pendingBgFollowUpByWorker.has(worker) &&
      !this.isRpcTurnActive(worker) &&
      bindingStatus === "pending_idle" &&
      !this.hasNonTerminalChildTasks(worker);
    if (canSettleAfterBgZero) {
      // The task stays RUNNING while pending_idle, so converge it here without
      // emitting a second passive settlement notice. Never settle while the child's
      // own RPC turn is still active or a bg followUp wakeup is still pending.
      const openTask = this.store
        .listTasks()
        .find((task) => task.worker === worker && !TERMINAL_STATUSES.has(task.status));
      if (openTask) {
        convergedTask = openTask;
        this.store.updateTask(openTask.taskId, {
          status: "SETTLED",
          workerState: "idle",
          lastError: undefined,
          settledAt: Date.now(),
          stateUpdatedAt: Date.now(),
        });
        if (this.activeTaskByWorker.get(worker) === openTask.taskId) {
          this.activeTaskByWorker.delete(worker);
        }
      }
      this.setObjectiveStatus(worker, "idle");
    } else if (activeJobs.length > 0 && hasActiveTask) {
      this.setObjectiveStatus(worker, "pending_idle");
    }
    this.live.appendNotice(worker, `↳ bg-state: ${activeJobs.length} active job(s)`, {
      activity: `bg jobs active=${activeJobs.length}`,
    });
    this.notifyUiChange(true);
    this.notifyOnlineActivityChanged();
    const parentName = this.store.getWorker(worker)?.parent;
    if (
      convergedTask &&
      parentName &&
      parentName !== this.getRootActor() &&
      this.adapters.has(parentName) &&
      !this.isSilentLifecycleWorker(worker)
    ) {
      void this.trackWriteOp(
        this.notifyParent(
          worker,
          `[Subworker Turn Settled] ${worker} #${convergedTask.taskId} SETTLED: Background jobs completed.`,
          "settled",
        ).finally(() => {
          // The worker may have been suspended while the notice was in flight.
          if (!this.isWorkerStopped(worker)) this.refreshAncestorsAfterSettle(worker);
        }),
      );
      return;
    }
    if (convergedTask && activeJobs.length === 0) {
      this.reconcilePendingIdleTree();
    }
    this.refreshAncestorsAfterSettle(worker);
    this.syncLeafIdleSuspendTimer(worker);
  }

  private canAttemptPhysicalPrune(worker: string): boolean {
    const retry = this.physicalPruneRetries.get(worker);
    if (!retry) return true;
    if (retry.attempts >= MAX_PHYSICAL_PRUNE_RETRIES) {
      this.pendingPhysicalPrune.delete(worker);
      this.physicalPruneRetries.delete(worker);
      return false;
    }
    return Date.now() >= retry.nextRetryAt;
  }

  /** Wait for any in-flight or pending idle-window physical prune on a worker before starting a new turn or switching models. */
  private async awaitPendingPhysicalPrune(worker: string): Promise<void> {
    const housekeepingGate = this.housekeepingGateByWorker.get(worker);
    if (housekeepingGate) await housekeepingGate;
    const inFlight = this.physicalPruneInFlight.get(worker);
    if (inFlight) {
      await inFlight;
    }
    const rotation = this.rotationInFlight.get(worker);
    if (rotation) {
      await rotation;
    }
    if (inFlight) return;
    if (this.pendingPhysicalPrune.has(worker) && this.canAttemptPhysicalPrune(worker)) {
      const binding = this.store.getWorker(worker);
      if (binding && binding.status !== "offline") {
        await this.maybeRunPhysicalPrune(worker);
      }
    }
  }

  private maybeRunPhysicalPrune(
    worker: string,
    options?: { waitForDelivery?: Promise<void>; allowSelfPendingIdle?: boolean },
  ): Promise<void> {
    const existing = this.physicalPruneInFlight.get(worker);
    if (existing) {
      return existing.then(() => {
        if (this.pendingPhysicalPrune.has(worker) && this.canAttemptPhysicalPrune(worker)) {
          return this.maybeRunPhysicalPrune(worker, options);
        }
      });
    }
    const op = (async () => {
      if (options?.waitForDelivery) {
        try {
          await options.waitForDelivery;
        } catch {
          // Delivery failures are already handled inside deliverTurnSettled.
        }
      }
      await this.executePhysicalPrune(worker, options);
    })().finally(() => {
      let deleted = false;
      if (this.physicalPruneInFlight.get(worker) === op) {
        this.physicalPruneInFlight.delete(worker);
        deleted = true;
      }
      // Must run AFTER physicalPruneInFlight.delete so isLeafIdleSuspendExempt() sees
      // the cleared set and genuinely re-arms the leaf idle suspend timer.
      if (deleted) {
        // Safe to drain queued pending memo since we're unblocked now
        this.drainQueuedPendingMemosAfterPrune(worker);
        this.flushDeferredParentNotices(worker);
        this.syncLeafIdleSuspendTimer(worker);
        this.notifyOnlineActivityChanged();
      }
    });
    this.physicalPruneInFlight.set(worker, op);
    return op;
  }

  private drainQueuedPendingMemosAfterPrune(worker: string) {
    if (this.isWorkerStopped(worker) || this.isPaused()) return;
    const memos = this.flushPendingMemos(worker);
    if (memos.length > 0) {
      const merged = memos.join("\n\n");
      void this.trackWriteOp(this.injectToWorker(worker, merged));
    }
  }

  private async executePhysicalPrune(worker: string, options?: { allowSelfPendingIdle?: boolean }): Promise<void> {
    try {
      await this.executePhysicalPruneBody(worker, options);
    } finally {
      this.syncLeafIdleSuspendTimer(worker);
    }
  }

  private async executePhysicalPruneBody(worker: string, options?: { allowSelfPendingIdle?: boolean }): Promise<void> {
    // A9: defer physical prune while frozen; pendingPhysicalPrune stays armed.
    if (this.isPaused()) return;
    if (this.rotationInFlight.has(worker)) return;
    if (!this.pendingPhysicalPrune.has(worker)) return;
    if (!this.canAttemptPhysicalPrune(worker)) return;
    if (worker === this.getRootActor()) {
      this.pendingPhysicalPrune.delete(worker);
      this.physicalPruneRetries.delete(worker);
      return;
    }
    const binding = this.store.getWorker(worker);
    if (!binding || binding.status === "offline" || !isPiRpcBackendId(binding.backend)) {
      return;
    }

    if (options?.allowSelfPendingIdle && binding.status === "pending_idle") {
      const eligibility = this.getSelfPhysicalPruneEligibility(worker);
      if (!eligibility.eligible) {
        return;
      }
    } else if (
      binding.status === "waiting_ask_tool" ||
      this.pendingAsksFor(worker).length > 0 ||
      (this.pendingToolsByWorker.get(worker)?.size ?? 0) > 0 ||
      this.inFlightDelivery.has(worker)
    ) {
      return;
    }
    const sessionFile = binding.sessionFile;
    if (!sessionFile || !existsSync(sessionFile)) return;
    const adapter = this.adapters.get(worker);
    if (!adapter?.switchSession) return;

    let state: RpcSessionState;
    try {
      state = await this.getAdapterState(worker);
    } catch {
      return;
    }
    if (this.isWorkerStopped(worker)) return;
    if (state.isStreaming || state.isCompacting || (state.pendingMessageCount ?? 0) > 0) {
      // Another turn or compaction started before the idle window; keep pendingPhysicalPrune armed.
      return;
    }

    this.pendingPhysicalPrune.delete(worker);

    if (!this.options.physicalPruneRunner && !existsSync(this.pruneCliPath)) {
      this.physicalPruneRetries.delete(worker);
      this.live.appendNotice(
        worker,
        `⚠ physical prune skipped: prune-cli.ts not found (${this.pruneCliPath})`,
        { activity: "physical prune skipped (cli missing)" },
      );
      this.notifyUiChange(true);
      await this.store.appendLedger("worker_physical_prune_skipped", {
        worker,
        sessionFile,
        pruneCliPath: this.pruneCliPath,
        reason: "prune_cli_not_found",
      });
      return;
    }

    try {
      let prunedEntries: number | undefined;
      if (this.options.physicalPruneRunner) {
        const outcome = await this.options.physicalPruneRunner(sessionFile, worker);
        if (!outcome.ok) {
          throw new Error(outcome.error || "Physical prune runner failed");
        }
        prunedEntries = outcome.prunedEntries;
      } else {
        const outcome = await runPruneCliSubprocess(
          this.pruneCliPath,
          sessionFile,
          DEFAULT_PHYSICAL_PRUNE_TIMEOUT_MS,
        );
        prunedEntries = outcome.prunedEntries;
      }

      if (this.adapters.get(worker) !== adapter) return;
      const latestBinding = this.store.getWorker(worker);
      if (!latestBinding || latestBinding.status === "offline") return;
      const postState = await this.getAdapterState(worker);
      if (this.isWorkerStopped(worker)) return;
      if (postState.isStreaming || postState.isCompacting || (postState.pendingMessageCount ?? 0) > 0) {
        this.pendingPhysicalPrune.add(worker);
        return;
      }

      const switched = await adapter.switchSession(sessionFile);
      // switchSession awaits child IPC: the host may have suspended the worker
      // in the meantime. Re-check before mutating the store.
      if (this.isWorkerStopped(worker)) return;
      if (!switched.cancelled) {
        this.physicalPruneRetries.delete(worker);
        this.foldSavingsByWorker.delete(worker);
        this.lastFoldOrCompactionAt.set(worker, Date.now());
        const refreshedState = await this.getAdapterState(worker).catch(() => undefined);
        if (this.isWorkerStopped(worker)) return;
        const nextMessageCount =
          typeof refreshedState?.messageCount === "number"
            ? refreshedState.messageCount
            : latestBinding.messageCount;
        if (nextMessageCount !== undefined && nextMessageCount !== latestBinding.messageCount) {
          this.store.updateWorker(worker, {
            messageCount: nextMessageCount,
            stateUpdatedAt: Date.now(),
          });
        }
        if (adapter.getMessages) {
          const messages = await adapter.getMessages().catch(() => undefined);
          if (this.isWorkerStopped(worker)) return;
          if (messages && messages.length > 0) {
            const cw = this.resolveContextWindow(worker, refreshedState?.model, latestBinding.model);
            const estTokens = estimateTokensFromMessages(messages);
            if (estTokens > 0) {
              this.recordContextUsage(worker, buildContextUsage(estTokens, cw, true), true);
            }
          }
        }
        const detail = prunedEntries !== undefined ? ` (${prunedEntries} entries pruned)` : "";
        this.live.appendNotice(
          worker,
          `↳ physical-prune: compacted session & reloaded${detail}`,
          { activity: "physical-prune reloaded" },
        );
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_physical_prune", {
          worker,
          sessionFile,
          ...(prunedEntries !== undefined ? { prunedEntries } : {}),
        });
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const prevAttempts = this.physicalPruneRetries.get(worker)?.attempts ?? 0;
      const attempts = prevAttempts + 1;
      if (attempts >= MAX_PHYSICAL_PRUNE_RETRIES) {
        this.pendingPhysicalPrune.delete(worker);
        this.physicalPruneRetries.delete(worker);
        this.live.appendNotice(
          worker,
          `⚠ physical prune failed (${attempts}/${MAX_PHYSICAL_PRUNE_RETRIES}), giving up until next self-context-fold: ${errMsg}`,
          { activity: "physical prune abandoned" },
        );
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_physical_prune_failed", {
          worker,
          sessionFile,
          error: errMsg,
          attempts,
          maxRetries: MAX_PHYSICAL_PRUNE_RETRIES,
          exhausted: true,
        });
      } else {
        const backoffMs =
          PHYSICAL_PRUNE_RETRY_BACKOFF_MS[
            Math.min(prevAttempts, PHYSICAL_PRUNE_RETRY_BACKOFF_MS.length - 1)
          ] ?? 30_000;
        this.physicalPruneRetries.set(worker, {
          attempts,
          nextRetryAt: Date.now() + backoffMs,
        });
        // Re-arm the pending marker so a failed prune is retried after backoff instead of being lost.
        this.pendingPhysicalPrune.add(worker);
        const retryNote =
          backoffMs > 0 ? ` (retrying in ${Math.round(backoffMs / 1000)}s)` : "";
        this.live.appendNotice(
          worker,
          `⚠ physical prune failed (${attempts}/${MAX_PHYSICAL_PRUNE_RETRIES})${retryNote}: ${errMsg}`,
          { activity: "physical prune failed" },
        );
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_physical_prune_failed", {
          worker,
          sessionFile,
          error: errMsg,
          attempts,
          maxRetries: MAX_PHYSICAL_PRUNE_RETRIES,
          nextRetryDelayMs: backoffMs,
          exhausted: false,
        });
      }
    }
  }

  getStatusSummary(): DelegationStatusSummary {
    const mode = this.store.getMode();
    const workers = this.store.listWorkers();
    const tasks = this.store.listTasks();

    let active = 0;
    let pendingIdle = 0;
    let completeIdle = 0;
    let ready = 0;
    let offline = 0;
    let suspended = 0;
    let error = 0;
    let latest = mode.epoch > 0 ? mode.updatedAt : 0;

    for (const worker of workers) {
      if (worker.stateUpdatedAt > latest) latest = worker.stateUpdatedAt;
      switch (worker.status) {
        case "starting":
        case "waiting_llm":
        case "running_tool":
          active++;
          break;
        case "pending_idle":
        case "waiting_ask_tool":
          pendingIdle++;
          break;
        case "idle":
          completeIdle++;
          break;
        case "offline": {
          offline++;
          const lc = worker.lifecycle as string | undefined;
          if (lc !== "discarded" && lc !== "retired") suspended++;
          break;
        }
        case "error":
          error++;
          break;
      }
    }

    for (const task of tasks) {
      const ts = task.stateUpdatedAt ?? task.settledAt ?? task.dispatchedAt ?? 0;
      if (ts > latest) latest = ts;
    }

    return {
      enabled: mode.enabled && !mode.deleted,
      epoch: mode.epoch,
      deleted: Boolean(mode.deleted),
      active,
      pendingIdle,
      completeIdle,
      ready,
      offline,
      suspended,
      error,
      totalWorkers: workers.length,
      latestUpdatedAt: latest > 0 ? latest : undefined,
    };
  }

  getPanelEntries(tailLines = 5): WorkerPanelEntry[] {
    const workers = topologicalOrder(this.workersWithLiveContext());
    const allTasks = this.store.listTasks();
    const byName = new Map(workers.map((worker) => [worker.name, worker]));
    const rootNames = workers.filter((worker) => !worker.parent || !byName.has(worker.parent)).map((w) => w.name);
    return workers.map((binding) => {
      const activeTask = allTasks.find(
        (task) => task.worker === binding.name && !TERMINAL_STATUSES.has(task.status),
      );
      const parentName = binding.parent && byName.has(binding.parent) ? binding.parent : undefined;
      const siblings = parentName
        ? (byName.get(parentName)?.children ?? [])
        : rootNames;
      const isLast = siblings[siblings.length - 1] === binding.name;
      const profilePolicy = findProfilePolicy(this.topology, binding.profile);
      return {
        binding,
        activeTask,
        live: this.live.getSnapshot(binding.name, tailLines),
        treePrefix: treePrefix(depthOf(binding), isLast),
        ...(profilePolicy ? { profilePolicy } : {}),
      };
    });
  }

  private resolveStartupHandshakeBudget(options: BindWorkerOptions): {
    timeoutMs: number;
    retryDelayMs: number;
  } {
    const defaultMs = this.options.startupHandshakeTimeoutMs ?? DEFAULT_STARTUP_HANDSHAKE_TIMEOUT_MS;
    const explicitBindMs = options.startupHandshakeTimeoutMs;
    const explicitTimeoutMs = options.timeout !== undefined ? parseDurationMs(options.timeout) : undefined;
    // `options.timeout` is a backend duration override (agyTimeout / binding.timeout),
    // not a short runtime probe timeout. Honor larger caller budgets for the cold-start
    // handshake; never let a short backend duration collapse the startup default.
    let timeoutMs = defaultMs;
    if (explicitBindMs !== undefined && explicitBindMs > 0) timeoutMs = explicitBindMs;
    else if (explicitTimeoutMs !== undefined && explicitTimeoutMs > timeoutMs) timeoutMs = explicitTimeoutMs;
    return {
      timeoutMs,
      retryDelayMs:
        this.options.startupHandshakeRetryDelayMs ?? DEFAULT_STARTUP_HANDSHAKE_RETRY_DELAY_MS,
    };
  }

  /**
   * Wait for the initial get_state handshake within a generous cold-start budget.
   * Upstream RpcClient.send() enforces a hard 30s per-request timer with no timeout
   * option, so bounded retries of get_state are the only way to survive a slower
   * child startup without modifying upstream code. Non-timeout errors fail fast.
   */
  private async awaitStartupHandshake(
    name: string,
    adapter: WorkerRuntimeAdapter,
    deadline: number,
    retryDelayMs: number,
    handshakeStart: number,
    handshakeStartWall: number,
  ): Promise<RpcSessionState> {
    let lastError: unknown;
    for (;;) {
      const remaining = deadline - this.activeNow();
      if (remaining <= 0) {
        throw lastError ?? new Error(`Startup getState timeout for ${name} (0ms)`);
      }
      try {
        const wallTimeout = Math.max(
          1,
          Math.min(remaining, STARTUP_HANDSHAKE_ATTEMPT_TIMEOUT_MS) +
            this.getPausedOffsetMs() -
            this.getPausedOffsetMs(handshakeStartWall),
        );
        return await withTimeout(
          adapter.getState(),
          wallTimeout,
          `Startup getState timeout for ${name}`,
        );
      } catch (error) {
        lastError = error;
        if (!isStartupHandshakeTimeoutError(error)) throw error;
        const wait = Math.min(retryDelayMs, deadline - this.activeNow());
        if (wait <= 0) throw error;
        await pauseAwareSleep(wait);
      }
    }
  }

  private async reapFailedBindAdapter(name: string, adapter: WorkerRuntimeAdapter): Promise<void> {
    this.beginControlledStop(name);
    this.adapters.delete(name);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await withTimeout(adapter.stop(), 5_000, `Stop failed worker ${name}`);
          return;
        } catch {
          // Best-effort reap; retry once to ensure the child is terminated.
        }
      }
    } finally {
      // P1-1: rollbackFailedBind() allows an immediate same-name retry; never leave
      // the failed name latched in controlledStoppingWorkers or all future events
      // (handleEvent / verifyWorkers / error reports) would be silently suppressed.
      if (!this.stoppingAll) this.controlledStoppingWorkers.delete(name);
    }
  }

  private async rollbackFailedBind(args: {
    name: string;
    existing: WorkerBinding | undefined;
    parent: string;
    allocatedSessionFile: string | undefined;
    adapter: WorkerRuntimeAdapter;
    errText: string;
  }): Promise<void> {
    const { name, existing, parent, allocatedSessionFile, adapter, errText } = args;
    await this.reapFailedBindAdapter(name, adapter);
    this.ipcTokens.delete(name);
    this.lastErrorByWorker.delete(name);
    if (!existing) {
      // Never-succeeded worker: remove the ledger entry so an immediate same-name
      // retry is not blocked by `Worker already exists`, and clean its empty session.
      this.store.removeWorkers([name], { removeTasks: false });
      this.detachFromParentChildren(name, parent);
      if (allocatedSessionFile && existsSync(allocatedSessionFile)) {
        try {
          const st = await stat(allocatedSessionFile);
          if (st.isFile() && st.size === 0) await unlink(allocatedSessionFile);
        } catch {
          // Best-effort cleanup of a freshly allocated empty session file.
        }
      }
    } else {
      // Historical offline(suspended) worker: preserve its binding, sessionFile,
      // lifecycle and offline status; only record the failed resume diagnostic.
      const now = Date.now();
      this.store.updateWorker(name, {
        status: "offline",
        lifecycle: existing.lifecycle,
        offlineReason: existing.offlineReason,
        suspendReason: existing.suspendReason,
        lastError: errText,
        stateUpdatedAt: now,
      });
    }
    this.store.flushSync();
    this.live.setActivity(name, "offline", undefined, true);
    this.notifyUiChange(true);
  }

  private async bindWithStartupRetry(options: BindWorkerOptions): Promise<WorkerBinding> {
    const maxAttempts = Math.max(
      1,
      this.options.residentResumeMaxAttempts ?? DEFAULT_RESIDENT_RESUME_MAX_ATTEMPTS,
    );
    const delayMs = this.options.residentResumeRetryDelayMs ?? DEFAULT_RESIDENT_RESUME_RETRY_DELAY_MS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.bind(options);
      } catch (error) {
        lastError = error;
        if (attempt >= maxAttempts || !isStartupHandshakeTimeoutError(error)) throw error;
        await pauseAwareSleep(delayMs);
      }
    }
    throw lastError;
  }

  /**
   * Resolve the system/first-turn prompt for a (profile, backend) worker.
   * The generic policy hook takes precedence over the legacy file chain; all
   * results are normalized to snapshot-backed paths and/or inline content.
   */
  private resolvePromptForBind(params: {
    profile: string;
    backend: string;
    workerName: string;
    profileDir: string;
    snapshotDir?: string;
    readOnly: boolean;
    tools: readonly string[];
    profilePolicy?: ProfilePolicySpec;
    backendPolicy?: BackendPolicySpec;
  }): {
    systemPromptPath: string;
    agyFirstTurnPromptFile?: string;
    firstTurnPromptContent?: string;
  } {
    const { profile, backend, workerName, profileDir, snapshotDir, readOnly, tools, profilePolicy, backendPolicy } = params;
    const policy = this.activePolicy;
    const hook = policy?.resolveSystemPrompt;
    if (typeof hook === "function") {
      let resolved: ResolvedSystemPrompt | undefined;
      try {
        const ctx: SystemPromptResolveContext = {
          profile,
          backend,
          workerName,
          profileDir,
          ...(snapshotDir ? { snapshotDir } : {}),
          readOnly,
          tools,
        };
        resolved = hook.call(policy, ctx);
      } catch {
        // A policy hook failure must never block worker binding.
        resolved = undefined;
      }
      if (resolved !== undefined && resolved !== null) {
        let inlineContent: string | undefined;
        let rawFilePath: string | undefined;
        if (typeof resolved === "string") {
          rawFilePath = resolved.trim() || undefined;
        } else if (typeof resolved === "object") {
          if (typeof resolved.content === "string" && resolved.content.trim()) {
            inlineContent = resolved.content;
          } else if (typeof resolved.filePath === "string" && resolved.filePath.trim()) {
            rawFilePath = resolved.filePath.trim();
          }
        }
        if (inlineContent !== undefined) {
          const cacheDir =
            snapshotDir ??
            this.runtimePaths.procDir ??
            join(tmpdir(), "pi-delegation-prompt-cache", String(process.pid));
          const filePath = writeDeterministicPromptCache(cacheDir, profile, backend, inlineContent);
          return {
            systemPromptPath: filePath,
            agyFirstTurnPromptFile: filePath,
            firstTurnPromptContent: inlineContent,
          };
        }
        if (rawFilePath) {
          const mirrored = resolveSnapshotPromptPath(rawFilePath, snapshotDir, profileDir);
          if (existsSync(mirrored)) {
            return {
              systemPromptPath: mirrored,
              agyFirstTurnPromptFile: mirrored,
            };
          }
        }
      }
    }

    // Legacy 100% backward-compatible fallback chain.
    const backendPromptFile = profilePolicy?.promptFilesByBackend?.[backend]?.trim();
    const toPath = (raw?: string): string | undefined => {
      const trimmed = raw?.trim();
      if (!trimmed) return undefined;
      return isAbsolute(trimmed) ? trimmed : join(profileDir, trimmed);
    };
    const candidates = [toPath(backendPromptFile), toPath(profilePolicy?.promptFile)];
    const profilePrompt = join(profileDir, `${profile}.md`);
    const fallbackWorkerPrompt = join(profileDir, "worker.md");
    let persistentSystemPrompt = candidates.find((candidate) => candidate && existsSync(candidate)) ?? "";
    if (!persistentSystemPrompt) {
      persistentSystemPrompt = existsSync(profilePrompt)
        ? profilePrompt
        : existsSync(fallbackWorkerPrompt)
          ? fallbackWorkerPrompt
          : "";
    }
    const systemPromptPath =
      this.runtimePaths.systemPromptPath && existsSync(this.runtimePaths.systemPromptPath)
        ? this.runtimePaths.systemPromptPath
        : snapshotDir && persistentSystemPrompt
          ? resolveSnapshotPromptPath(persistentSystemPrompt, snapshotDir, profileDir)
          : persistentSystemPrompt;
    const agyFirstTurnPromptFile =
      this.runtimePaths.firstTurnPromptPath && existsSync(this.runtimePaths.firstTurnPromptPath)
        ? this.runtimePaths.firstTurnPromptPath
        : snapshotDir && backendPolicy?.firstTurnPromptFile
          ? resolveSnapshotPromptPath(backendPolicy.firstTurnPromptFile, snapshotDir, profileDir)
          : backendPolicy?.firstTurnPromptFile;
    return { systemPromptPath, agyFirstTurnPromptFile };
  }

  async bind(options: BindWorkerOptions): Promise<WorkerBinding> {
    if (!this.sessionWritable) {
      throw new Error(
        `Session is read-only (secondary window): cannot bind worker "${options.name}". Run /delegation takeover first.`,
      );
    }
    this.verificationReportedCrashWorkers.delete(options.name);
    this.pendingDirectSteerReceipts.delete(options.name);
    this.suppressedBoundaryDirectSteerNotice.delete(options.name);
    const existing = this.store.getWorker(options.name);
    // Missing-CWD ENOENT fallback: a persisted worktree may have been deleted.
    const safeCwd = resolveSafeWorkerCwd(
      options.cwd,
      existing?.cwd,
      existing?.profileDir,
      this.profileDir,
      this.mainSession?.file ? dirname(this.mainSession.file) : undefined,
      process.env.PI_DELEGATION_HOST_CWD,
      process.cwd(),
    );
    const effectiveCwd = safeCwd ?? options.cwd;
    if (safeCwd && safeCwd !== options.cwd) {
      try {
        this.options.emitUiNotice?.({
          title: "Worker working directory fallback",
          message: `Configured cwd was unavailable; rebound ${options.name} in ${safeCwd}`,
          level: "warning",
          dedupeKey: `missing-cwd:${options.name}`,
        });
      } catch {
        // Best-effort notice.
      }
    }
    const rootActor = this.getRootActor();
    const caller = options.caller ?? rootActor;
    const parent = caller === rootActor ? (options.parent ?? existing?.parent ?? rootActor) : caller;
    const parentIsRoot = parent === rootActor;
    const profile =
      options.profile ??
      existing?.profile ??
      (parentIsRoot
        ? (this.topology?.defaultRootChildProfile ?? this.options.profile ?? "default")
        : (this.topology?.defaultSubtreeChildProfile ?? this.options.profile ?? "default"));
    const profilePolicy = findProfilePolicy(this.topology, profile);
    const rawBackend = options.backend ?? existing?.backend ?? this.defaultBackend ?? this.options.backend;
    const normalizedBackend = this.registry.normalizeId(rawBackend);

    // Enforce lifecycle immutability for profile and backend on any existing worker (online or offline).
    if (existing) {
      if (options.profile !== undefined && options.profile !== existing.profile) {
        throw new Error(
          `Cannot change profile of existing worker "${options.name}" from "${existing.profile}" to "${options.profile}". Worker profile and backend are immutable for its entire lifecycle; use worker_model to switch models in-session or bind a new worker.`,
        );
      }
      const existingNormalizedBackend = this.registry.normalizeId(existing.backend);
      if (options.backend !== undefined && normalizedBackend !== existingNormalizedBackend) {
        throw new Error(
          `Cannot change backend of existing worker "${options.name}" from "${existing.backend}" to "${normalizedBackend}". Worker profile and backend are immutable for its entire lifecycle; use worker_model to switch models in-session or bind a new worker.`,
        );
      }
      if (existing.lifecycle === "discarded") {
        throw new Error(
          `Cannot bind or resume worker "${options.name}": offline(discarded) is irreversible (run /delegation gc to remove the ledger entry or bind a new worker name).`,
        );
      }
    }

    if (this.adapters.has(options.name)) {
      throw new Error(`Worker already bound: ${options.name}`);
    }

    const isNoToolsProfile = profilePolicy?.noTools === true;
    const isNoExtensionsProfile = profilePolicy?.noExtensions === true;
    const disableSelfCompaction =
      profilePolicy?.selfCompaction === false || isNoExtensionsProfile || isNoToolsProfile;
    const disableBranchMemory =
      profilePolicy?.branchMemoryEnabled === false || isNoExtensionsProfile;
    const profileTools = findProfileTools(
      profile,
      profilePolicy,
      this.profileTools,
      this.options.profileTools,
    );
    if (isNoToolsProfile && options.tools && options.tools.length > 0) {
      throw new Error(
        `Profile "${profile}" enforces noTools=true and does not allow granting tools via worker_bind(tools=[${options.tools.join(", ")}]).`,
      );
    }
    const requestedTools = isNoToolsProfile
      ? []
      : options.tools?.length
        ? options.tools
        : profileTools?.length
          ? profileTools
          : this.options.defaultTools;
    if (options.tools?.length) {
      assertLeafControlToolsAllowed(profile, options.tools, profilePolicy);
    }
    const permission = canControl(caller, options.name, "bind", this.store.listWorkers(), this.limits, {
      parent,
      profile,
      backend: normalizedBackend,
      tools: requestedTools,
      allowRootLeafWorkers: this.allowRootLeafWorkers,
      topology: this.topology,
    });
    if (!permission.allowed) throw new Error(permission.reason ?? "Bind not allowed");

    const plugin = this.registry.resolve(rawBackend);
    if (!plugin) {
      throw new Error(
        `Unsupported worker backend "${rawBackend ?? ""}". Registered backends: ${this.registry.listIds().join(", ")}.`,
      );
    }
    const backend = plugin.id;

    const admission = validateProfileAdmission(profile, plugin.primitives, backend, profilePolicy);
    if (!admission.admitted) {
      throw new Error(admission.reason ?? `Profile "${profile}" is not supported on backend "${backend}".`);
    }

    const isOrchestratorProfile = profile.trim().toLowerCase() === "orchestrator";
    const baseGloballyAuthorized = normalizeTools(requestedTools, this.allowedWorkerTools);
    const baseProfileAuthorized = profileTools
      ? normalizeTools(baseGloballyAuthorized, profileTools)
      : baseGloballyAuthorized;
    const baseAuthorized = isOrchestratorProfile
      ? baseProfileAuthorized.filter((tool) => tool !== "edit" && tool !== "write")
      : baseProfileAuthorized;

    // Track 2 Gap 1: an explicit `tools` whitelist must not silently strip context governance
    // tools from a managed pi-rpc leaf. Merge the profile/policy-authorized governance subset
    // only when at least one requested tool survives authorization (preserves the orchestrator
    // edit/write-only hard rejection).
    const governanceSource = profileTools ?? this.allowedWorkerTools;
    const governanceTools =
      !isNoToolsProfile &&
      !isNoExtensionsProfile &&
      profilePolicy?.selfCompaction !== false &&
      options.tools?.length &&
      baseAuthorized.length > 0 &&
      plugin.primitives.bridge.selfCompaction
        ? CONTEXT_GOVERNANCE_TOOLS.filter((tool) => governanceSource.includes(tool))
        : [];
    const effectiveRequestedTools = governanceTools.length
      ? [...requestedTools, ...governanceTools.filter((tool) => !requestedTools.includes(tool))]
      : requestedTools;

    const globallyAuthorizedTools = isNoToolsProfile
      ? []
      : normalizeTools(effectiveRequestedTools, [
          ...this.allowedWorkerTools,
          ...governanceTools,
        ]);
    const profileAuthorizedTools = isNoToolsProfile
      ? []
      : profileTools
        ? normalizeTools(globallyAuthorizedTools, [...profileTools, ...governanceTools])
        : globallyAuthorizedTools;
    // Kernel hard line: orchestrator never retains direct edit/write tools.
    const authorizedTools = isOrchestratorProfile
      ? profileAuthorizedTools.filter((tool) => tool !== "edit" && tool !== "write")
      : profileAuthorizedTools;
    if (!isNoToolsProfile && authorizedTools.length === 0) {
      const effectiveAllowedDisplay = profileTools
        ? [
            ...new Set([
              ...normalizeTools(this.allowedWorkerTools, profileTools),
              ...normalizeTools(profileTools, this.allowedWorkerTools),
            ]),
          ]
        : this.allowedWorkerTools;
      const forbiddenNote =
        isOrchestratorProfile && profileAuthorizedTools.length > 0
          ? ' Profile "orchestrator" forbids edit and write tools.'
          : "";
      throw new Error(
        `No authorized worker tools in [${effectiveRequestedTools.join(", ")}].${forbiddenNote} Allowed: ${effectiveAllowedDisplay.join(", ")}.`,
      );
    }

    const capabilityBook = deriveEffectiveCapabilityBook({
      backend,
      profile,
      primitives: plugin.primitives,
      requestedTools: authorizedTools,
      profilePolicy,
      canSpawnChildren: profilePolicy?.canSpawnChildren,
    });
    const tools = isNoToolsProfile ? [] : capabilityBook.effectiveWorkerTools;
    if (!isNoToolsProfile && tools.length === 0) {
      throw new Error(
        `No effective worker tools remain for backend "${backend}" (profile=${profile}) after capability filtering.`,
      );
    }

    const profileDir = options.profileDir || this.profileDir;
    const cliPath = options.cliPath ?? this.options.cliPath;
    const backendPolicy = this.resolveBackendPolicy(backend);
    const snapshotDir = this.runtimePaths.policySnapshotDir;
    const permissions = derivePermissionIntent(profile, tools, this.options.agySandbox, profilePolicy);
    const promptResolution = this.resolvePromptForBind({
      profile,
      backend,
      workerName: options.name,
      profileDir,
      snapshotDir,
      readOnly: profilePolicy?.readOnly === true,
      tools,
      profilePolicy,
      backendPolicy,
    });
    const systemPromptPath = promptResolution.systemPromptPath;
    const parsedModelRaw = parseModelSpec(options.model, this.modelPriority.normalizeModelId);
    const normalizedExplicitModel = this.normalizeExplicitModelForProfile(
      parsedModelRaw.modelPattern,
      profile,
      backend,
    );
    const parsedModel =
      normalizedExplicitModel !== parsedModelRaw.modelPattern
        ? { ...parsedModelRaw, modelPattern: normalizedExplicitModel }
        : parsedModelRaw;
    const explicitThinkingInput = options.thinkingLevel ?? parsedModel.thinkingLevel;
    // Explicit thinking input (option or `model:thinking` suffix) pins the level; otherwise the
    // desired level follows the model/strategy default and is recomputed on switch/fallback/resume.
    const pinnedThinkingLevel =
      explicitThinkingInput !== undefined || options.pinnedThinkingLevel === true;
    const defaultThinkingForModel = (model: string | undefined): WorkerThinkingLevel | undefined =>
      this.resolveDefaultThinkingForModel(model, profile, backend);
    const targetModelHint = parsedModel.modelPattern ?? backendPolicy?.defaultModel ?? existing?.model;
    const effectiveThinking: WorkerThinkingLevel | undefined = pinnedThinkingLevel
      ? (explicitThinkingInput ??
          options.desiredThinkingLevel ??
          existing?.desiredThinkingLevel ??
          defaultThinkingForModel(targetModelHint))
      : defaultThinkingForModel(targetModelHint);
    const matchesExistingClampedThinking =
      Boolean(existing?.desiredThinkingLevel) &&
      explicitThinkingInput !== undefined &&
      explicitThinkingInput === existing?.thinkingLevel &&
      existing?.desiredThinkingLevel !== existing?.thinkingLevel;
    let resolvedDesiredThinking: WorkerThinkingLevel = pinnedThinkingLevel
      ? (options.desiredThinkingLevel ??
          (matchesExistingClampedThinking
            ? existing!.desiredThinkingLevel!
            : (effectiveThinking ?? DEFAULT_THINKING_LEVEL)))
      : (effectiveThinking ?? DEFAULT_THINKING_LEVEL);
    const initialRemoteSessionId = options.remoteSessionId?.trim() || existing?.remoteSessionId;

    const explicitSessionFile = options.sessionFile?.trim();
    const existingSessionFile =
      existing && existing.lifecycle !== "discarded"
        ? existing.sessionFile?.trim()
        : undefined;
    let sessionFile = explicitSessionFile || existingSessionFile;
    if (
      existingSessionFile &&
      sessionFile &&
      isSameSessionFilePath(sessionFile, existingSessionFile) &&
      !existsSync(sessionFile)
    ) {
      throw new Error(
        `Cannot resume worker "${options.name}": previous session file is missing on disk (${existingSessionFile}). Restore the session file manually or reset the worker with worker_unbind(mode="discard") before rebinding.`,
      );
    }
    let allocatedSessionFile: string | undefined;
    const sessionsRoot = this.getSessionsRoot();
    const mainSession = options.parentSessionId
      ? { id: options.parentSessionId, file: options.parentSessionFile }
      : this.mainSession;
    let sessionGroupDir: string | undefined;
    if (sessionsRoot && mainSession) {
      sessionGroupDir = runtimeSessionGroupDir(sessionsRoot, mainSession.id);
      if (!sessionFile) {
        const epoch = this.store.getMode().epoch;
        sessionFile = await allocateWorkerSession(
          sessionsRoot,
          mainSession.id,
          mainSession.file,
          options.name,
          epoch,
        );
        allocatedSessionFile = sessionFile;
      }
      // Stamp the active host pid on the isolated session profile. This is later
      // released on shutdown and checked by GC / startup orphan sweep.
      await writeSessionMeta(sessionsRoot, mainSession.id, mainSession.file, process.pid);
    }

    const hasIpcCapability = Boolean(
      profilePolicy
        ? profilePolicy.canSpawnChildren ||
            profilePolicy.controlPlane ||
            (profilePolicy.allowedIpcActions && profilePolicy.allowedIpcActions.length > 0) ||
            tools.includes("session_report")
        : capabilityBook.canSpawnSubworkers ||
            tools.some((t) => CONTROL_TOOLS.has(t) || t === "session_report"),
    );
    const ipcToken =
      hasIpcCapability && plugin.primitives.bridge.mountControlPlaneIpc
        ? this.issueIpcToken(options.name)
        : undefined;
    const coreSecurityEnvKeys = new Set([
      "PI_DELEGATION_ROLE",
      "PI_DELEGATION_WORKER_TOOLS",
      "PI_DELEGATION_IPC_URL",
      "PI_DELEGATION_IPC_TOKEN",
      "PI_DELEGATION_WORKER_NAME",
      "PI_DELEGATION_PROFILE",
      "PI_DELEGATION_PERSISTENT_ROOT",
      "PI_DELEGATION_SESSIONS_DIR",
      "PI_DELEGATION_SESSION_GROUP_DIR",
      STW_PAUSE_FILE_ENV,
      STW_STOP_FILE_ENV,
      "PI_DELEGATION_ROOT_SESSION_ID",
      "PI_BRIDGE_POLICY_CONFIG",
      "PI_DELEGATION_PROFILE_DIR",
      "PI_SELF_COMPACTION_DISABLED",
      "PI_BRANCH_MEMORY_DISABLED",
      "PI_BRANCH_MEMORY_ENABLED",
      "PI_BRANCH_MEMORY_LIGHT_MODE",
      "PI_CONTEXT_PHASE_CONTROL",
    ]);
    const frozenPolicyConfig =
      this.runtimePaths.policyConfigPath && existsSync(this.runtimePaths.policyConfigPath)
        ? this.runtimePaths.policyConfigPath
        : this.activePolicy
          ? this.activePolicy.policyConfigPath
          : this.policyConfigPath;
    const stwPauseFile =
      process.env[STW_PAUSE_FILE_ENV]?.trim() ||
      (sessionsRoot && sessionGroupDir
        ? join(sessionGroupDir, STW_PAUSE_FILE_NAME)
        : undefined);
    const stwStopFile =
      process.env[STW_STOP_FILE_ENV]?.trim() ||
      (sessionsRoot && sessionGroupDir
        ? join(sessionGroupDir, STW_STOP_FILE_NAME)
        : undefined);
    const workerEnv: Record<string, string> = {
      PI_DELEGATION_ROLE: "worker",
      PI_DELEGATION_WORKER_TOOLS: isNoToolsProfile ? "" : tools.join(","),
      ...(frozenPolicyConfig ? { PI_BRIDGE_POLICY_CONFIG: frozenPolicyConfig } : {}),
      ...(snapshotDir ? { PI_DELEGATION_PROFILE_DIR: snapshotDir } : profileDir ? { PI_DELEGATION_PROFILE_DIR: profileDir } : {}),
      ...(ipcToken !== undefined
        ? {
            PI_DELEGATION_IPC_URL: this.options.ipcUrl ?? "",
            PI_DELEGATION_IPC_TOKEN: ipcToken,
          }
        : {}),
      PI_DELEGATION_WORKER_NAME: options.name,
      PI_DELEGATION_PROFILE: profile,
      // Persistent anchors: never redirected into os.tmpdir().
      ...(profileDir ? { PI_DELEGATION_PERSISTENT_ROOT: profileDir } : {}),
      ...(sessionsRoot ? { PI_DELEGATION_SESSIONS_DIR: sessionsRoot } : {}),
      ...(sessionsRoot && sessionGroupDir ? { PI_DELEGATION_SESSION_GROUP_DIR: sessionGroupDir } : {}),
      ...(stwPauseFile ? { [STW_PAUSE_FILE_ENV]: stwPauseFile } : {}),
      ...(stwStopFile ? { [STW_STOP_FILE_ENV]: stwStopFile } : {}),
      ...(mainSession ? { PI_DELEGATION_ROOT_SESSION_ID: mainSession.id } : {}),
      // Capability flags from ProfilePolicySpec only; never trust host env or role literals.
      ...(disableSelfCompaction ? { PI_SELF_COMPACTION_DISABLED: "1" } : {}),
      ...(disableBranchMemory ? { PI_BRANCH_MEMORY_DISABLED: "1" } : {}),
      ...(profilePolicy?.branchMemoryEnabled === true && !isNoExtensionsProfile
        ? { PI_BRANCH_MEMORY_ENABLED: "1" }
        : { PI_BRANCH_MEMORY_ENABLED: "0" }),
      ...(profilePolicy?.branchMemoryLight === true && !disableBranchMemory
        ? { PI_BRANCH_MEMORY_LIGHT_MODE: "1" }
        : { PI_BRANCH_MEMORY_LIGHT_MODE: "0" }),
      ...(profilePolicy?.contextPhaseControl === true && !disableBranchMemory
        ? { PI_CONTEXT_PHASE_CONTROL: "1" }
        : {}),
    };
    const policy = this.activePolicy;
    const extraWorkerEnv = policy?.extraWorkerEnv;
    if (typeof extraWorkerEnv === "function") {
      try {
        const extra = extraWorkerEnv.call(policy, {
          workerName: options.name,
          profile,
          ...(mainSession ? { rootSessionId: mainSession.id } : {}),
          ...(sessionGroupDir ? { sessionGroupDir } : {}),
          persistentRoot: profileDir,
          ...(sessionsRoot ? { sessionsRoot } : {}),
        });
        if (extra) {
          for (const [key, value] of Object.entries(extra)) {
            if (coreSecurityEnvKeys.has(key) || typeof value !== "string") continue;
            workerEnv[key] = value;
          }
        }
      } catch {
        // Policy hook failures never block a worker bind.
      }
    }
    const adapterCtx: BackendAdapterContext = {
      workerName: options.name,
      cwd: effectiveCwd,
      profile,
      profileDir,
      systemPromptPath,
      cliPath: options.cliPath,
      sessionFile,
      remoteSessionId: initialRemoteSessionId,
      initialLastTimestamp: existing?.lastProcessedOutputAt,
      model: parsedModel.modelPattern,
      thinkingLevel: effectiveThinking,
      permissions,
      ...(isNoToolsProfile ? { noTools: true } : {}),
      ...(isNoExtensionsProfile ? { noExtensions: true } : {}),
      env: workerEnv,
      defaultPiCliPath: this.options.cliPath,
      createPiClient: this.options.createClient,
      agyBin: this.options.agyBin,
      agyTimeout:
        options.timeout ??
        existing?.timeout ??
        backendPolicy?.defaultTimeout ??
        this.options.agyTimeout,
      agySandbox: this.options.agySandbox,
      // Default agy prompt spill into the process-level transient agy-prompts dir,
      // while still honoring an explicit caller-supplied override.
      agySpillDir:
        this.runtimePaths.agyPromptsDir ??
        this.options.agySpillDir ??
        undefined,
      agyRunner: this.options.agyRunner,
      agyDefaultModel: backendPolicy?.defaultModel,
      agyDefaultProvider: backendPolicy?.defaultProvider,
      agyDefaultThinkingLevel: backendPolicy?.defaultThinkingLevel,
      agyBuiltinModels: backendPolicy?.builtinModels,
      agyFirstTurnPromptFile: promptResolution.agyFirstTurnPromptFile,
      agyFirstTurnPromptContent: promptResolution.firstTurnPromptContent,
      agyNormalizeModel: backendPolicy?.normalizeModel,
      probeIntervalMs: this.resolveBackendProbeIntervalMs(backend),
      maxZeroActivityMs: this.resolveBackendMaxZeroActivityMs(backend),
      agyProbeProcessTree: this.options.agyProbeProcessTree,
      onRemoteSessionId: (convId) => {
        // A child can emit its remote id after the host suspended this worker;
        // skip the store write so no stale entry reaches a rewritten JSONL.
        if (this.isWorkerStopped(options.name)) return;
        const current = this.store.getWorker(options.name);
        if (current && current.remoteSessionId !== convId) {
          this.store.updateWorker(options.name, {
            remoteSessionId: convId,
            stateUpdatedAt: current.stateUpdatedAt,
          });
        }
      },
    };

    const rpcOptions: RpcClientOptions = {
      cliPath,
      cwd: effectiveCwd,
      model: parsedModel.modelPattern,
      env: workerEnv,
      args: [
        "--name",
        options.name,
        ...(systemPromptPath ? ["--system-prompt", systemPromptPath] : []),
        ...(isNoToolsProfile || tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
        ...(isNoExtensionsProfile ? ["--no-extensions"] : []),
        ...(effectiveThinking ? ["--thinking", effectiveThinking] : []),
        ...(sessionFile ? ["--session", sessionFile] : []),
      ],
    };
    const adapter = this.options.createAdapter
      ? this.options.createAdapter(rpcOptions, options.name, backend)
      : plugin.createAdapter(adapterCtx);

    const now = Date.now();
    // Only an explicit pin:true sets pinnedModel. Merely naming a model or
    // inheriting a cooldown fallback must never pin it.
    const resolvedPinnedModel =
      options.pinnedModel !== undefined
        ? options.pinnedModel
        : existing?.pinnedModel;
    const resolvedPreferredModel = this.normalizeModel(
      options.preferredModel !== undefined
        ? options.preferredModel
        : resolvedPinnedModel === true
          ? undefined
          : existing?.preferredModel,
    );
    const resolvedFallbackFrom = this.normalizeModel(
      options.fallbackFrom !== undefined
        ? options.fallbackFrom
        : resolvedPinnedModel === true
          ? undefined
          : existing?.fallbackFrom,
    );
    const binding: WorkerBinding = {
      name: options.name,
      cwd: effectiveCwd,
      cliPath,
      profileDir,
      sessionFile,
      ...(initialRemoteSessionId ? { remoteSessionId: initialRemoteSessionId } : {}),
      tools,
      model: parsedModel.modelPattern,
      thinkingLevel: effectiveThinking,
      desiredThinkingLevel: resolvedDesiredThinking,
      pinnedThinkingLevel,
      ...(resolvedPreferredModel ? { preferredModel: resolvedPreferredModel } : {}),
      ...(resolvedFallbackFrom ? { fallbackFrom: resolvedFallbackFrom } : {}),
      ...(resolvedPinnedModel !== undefined ? { pinnedModel: resolvedPinnedModel } : {}),
      ...(existing?.contextUsage ? { contextUsage: existing.contextUsage } : {}),
      ...(existing?.messageCount !== undefined ? { messageCount: existing.messageCount } : {}),
...((options.timeout ?? existing?.timeout)
        ? { timeout: options.timeout ?? existing!.timeout }
        : {}),
      backend,
      profile,
      capabilityBook,
      status: "starting",
      lifecycle: "active",
      parent,
      children: existing?.children ?? [],
      depth: parent === rootActor ? 1 : (depthOf(this.store.getWorker(parent)!) + 1),
      observeScope: options.observeScope,
      observeTargets: options.observeTargets,
      createdBy: options.createdBy ?? existing?.createdBy ?? (caller === rootActor ? undefined : caller),
      boundAt: now,
      lastSeen: now,
      stateUpdatedAt: now,
      statusEnteredAt: now,
      ...(existing?.lastProcessedOutputAt !== undefined
        ? { lastProcessedOutputAt: existing.lastProcessedOutputAt }
        : {}),
      ...(existing?.lastProcessedOutputKey !== undefined
        ? { lastProcessedOutputKey: existing.lastProcessedOutputKey }
        : {}),
      // Preserve the persistent work timers across suspend/resume and rebind. Never reset.
      ...(existing?.accumulatedWorkMs !== undefined
        ? { accumulatedWorkMs: existing.accumulatedWorkMs }
        : {}),
      ...(existing?.lastLlmReplyAt !== undefined
        ? { lastLlmReplyAt: existing.lastLlmReplyAt }
        : {}),
      ...(existing?.lastMessagePreview !== undefined
        ? { lastMessagePreview: existing.lastMessagePreview }
        : {}),
      ...(existing?.lastMessageAt !== undefined
        ? { lastMessageAt: existing.lastMessageAt }
        : {}),
    };

    this.store.setWorker(options.name, binding);
    this.noteStatusEnteredActiveAt(options.name, now);
    if (existing?.lastLlmReplyAt !== undefined) {
      this.noteLastLlmReplyActiveAt(options.name, existing.lastLlmReplyAt);
    }
    // A fresh binding is not a task: W stays unset until the first real dispatch.
    if (existing?.lastLlmReplyAt !== undefined) {
      this.live.noteLlmReply(options.name, existing.lastLlmReplyAt);
    }
    if (parent !== rootActor) {
      const parentBinding = this.store.getWorker(parent);
      if (parentBinding && !parentBinding.children.includes(options.name)) {
        this.store.updateWorker(parent, {
          children: [...parentBinding.children, options.name],
          stateUpdatedAt: parentBinding.stateUpdatedAt,
        });
      }
    }
    this.lastErrorByWorker.delete(options.name);
    this.live.setActivity(options.name, "starting...");
    this.notifyUiChange(true);

    const handshake = this.resolveStartupHandshakeBudget(options);
    const handshakeStart = this.activeNow();
    const handshakeStartWall = this.nowMs();
    const handshakeDeadline = handshakeStart + handshake.timeoutMs;
    try {
      await this.pauseAwareWithTimeout(
        adapter.start(),
        handshake.timeoutMs,
        `Startup start timeout for ${options.name}`,
      );
      // P2-3: stopAll()/dispose() may have released the manager while adapter.start()
      // was in flight. Tear this adapter down immediately instead of leaving it online.
      if (this.disposed) {
        this.unsubscribers.get(options.name)?.();
        this.unsubscribers.delete(options.name);
        this.adapters.delete(options.name);
        try {
          await adapter.stop();
        } catch {
          // Best-effort cleanup.
        }
        throw new Error(`WorkerManager disposed during startup of ${options.name}`);
      }
      // Disable Pi RPC's blind built-in auto-retry on managed workers so the
      // bridge's rule engine / cooldown / fallback decisions stay authoritative.
      if (
        (this.activePolicy?.disablePiNativeAutoRetry ?? true) !== false &&
        typeof adapter.setAutoRetry === "function"
      ) {
        try {
          await adapter.setAutoRetry(false);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.live.appendNotice(
            options.name,
            `⚠ Failed to disable Pi native auto-retry (best-effort): ${msg}`,
            { activity: `native auto-retry hint: ${msg}` },
          );
        }
      }
      const unsub = adapter.onEvent((event) => this.handleEvent(options.name, event));
      this.unsubscribers.set(options.name, unsub);
      this.adapters.set(options.name, adapter);
      // P1-1 / P2-2 double insurance: a successfully started fresh adapter clears
      // any stale controlled-stop marker from a prior failed bind and lifts the
      // one-time cold-reentry error-reporting suppression.
      this.controlledStoppingWorkers.delete(options.name);
      this.coldReentryStandby = false;

      let rpcState = await this.awaitStartupHandshake(
        options.name,
        adapter,
        handshakeDeadline,
        handshake.retryDelayMs,
        handshakeStart,
        handshakeStartWall,
      );
      const initialStatus: WorkerStatus = "idle";
      let activeModel = formatRpcModel(rpcState.model) ?? parsedModel.modelPattern;
      let preferredModel = binding.preferredModel;
      let fallbackFrom = binding.fallbackFrom;
      let pinnedModel = binding.pinnedModel;

      // Apply profile-tiered default model priority and thinking-level clamping strictly for pi-rpc.
      const isPiRpc = this.isPiRpcWorker(backend);
      this.desiredThinkingByWorker.set(options.name, resolvedDesiredThinking);
      let activeThinking: WorkerThinkingLevel | undefined =
        (rpcState.thinkingLevel as WorkerThinkingLevel | undefined) ?? effectiveThinking;

      if (isPiRpc) {
        const catalog = await this.ensureModelCatalog(options.name, adapter);
        const isIsolatedModelChain = profilePolicy?.isolatedModelChain === true;
        if (!parsedModel.modelPattern && !pinnedModel) {
          if (isIsolatedModelChain) {
            let selection: ReturnType<ModelStrategyProvider["selectDefaultModel"]>;
            try {
              selection = this.modelPriority.selectDefaultModel(
                catalog,
                profile,
                backend,
                this.collectActiveModelCounts(),
              );
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new Error(
                `Isolated model chain profile "${profile}" failed to select a default model: ${detail}. Configure profileChains.${profile} or pass an explicit model in worker_bind.`,
              );
            }
            const selectedModel = this.normalizeExplicitModelForProfile(
              selection?.model,
              profile,
              backend,
            );
            if (!selectedModel) {
              throw new Error(
                `Isolated model chain profile "${profile}" has no usable default model configured. Configure profileChains.${profile} or pass an explicit model in worker_bind.`,
              );
            }
            if (plugin.primitives.model.switchModelMode !== "hot" || !adapter.setModel) {
              throw new Error(
                `Isolated model chain profile "${profile}" cannot apply selected model "${selectedModel}" on backend "${backend}" (hot setModel unavailable).`,
              );
            }
            preferredModel = this.normalizeExplicitModelForProfile(
              selection.preferredModel,
              profile,
              backend,
            );
            fallbackFrom = selection.fallbackFrom;
            pinnedModel = false;
            if (!activeModel || activeModel.toLowerCase() !== selectedModel.toLowerCase()) {
              const slashIdx = selectedModel.indexOf("/");
              const provider = slashIdx > 0 ? selectedModel.slice(0, slashIdx) : "";
              const modelId = slashIdx > 0 ? selectedModel.slice(slashIdx + 1) : selectedModel;
              const applied = await adapter.setModel(provider, modelId);
              activeModel =
                applied?.provider && applied?.id
                  ? `${applied.provider}/${applied.id}`
                  : selectedModel;
              rpcState = await adapter.getState();
              activeModel = formatRpcModel(rpcState.model) ?? activeModel;
            }
          } else if (
            plugin.primitives.model.switchModelMode === "hot" &&
            catalog &&
            adapter.setModel
          ) {
            try {
              const selection = this.modelPriority.selectDefaultModel(catalog, profile, backend, this.collectActiveModelCounts());
              const selectedModel = this.normalizeExplicitModelForProfile(
                selection.model,
                profile,
                backend,
              );
              if (selectedModel) {
                preferredModel = this.normalizeExplicitModelForProfile(
                  selection.preferredModel,
                  profile,
                  backend,
                );
                fallbackFrom = selection.fallbackFrom;
                pinnedModel = false;
                if (!activeModel || activeModel.toLowerCase() !== selectedModel.toLowerCase()) {
                  const slashIdx = selectedModel.indexOf("/");
                  const provider = slashIdx > 0 ? selectedModel.slice(0, slashIdx) : "";
                  const modelId = slashIdx > 0 ? selectedModel.slice(slashIdx + 1) : selectedModel;
                  const applied = await adapter.setModel(provider, modelId);
                  activeModel =
                    applied?.provider && applied?.id
                      ? `${applied.provider}/${applied.id}`
                      : selectedModel;
                  rpcState = await adapter.getState();
                  activeModel = formatRpcModel(rpcState.model) ?? activeModel;
                }
              }
            } catch {
              // Best-effort default priority selection; keep adapter default if switch fails.
            }
          }
        }

        if (!pinnedThinkingLevel) {
          // Unpinned: the final selected model (including selectDefaultModel) decides the default.
          const modelDefaultThinking = defaultThinkingForModel(activeModel);
          if (modelDefaultThinking !== undefined) {
            resolvedDesiredThinking = modelDefaultThinking;
            this.desiredThinkingByWorker.set(options.name, resolvedDesiredThinking);
          }
        }

        const clamped = await this.clampAndApplyThinkingLevel(
          options.name,
          backend,
          adapter,
          activeModel,
          rpcState.model,
          resolvedDesiredThinking,
          rpcState.thinkingLevel as WorkerThinkingLevel | undefined,
        );
        activeThinking = clamped.thinkingLevel;
        if (clamped.clamped) {
          this.live.appendNotice(
            options.name,
            `⚙ Clamped thinkingLevel ${resolvedDesiredThinking} -> ${clamped.thinkingLevel} for ${activeModel ?? "default"}`,
          );
        }
      }
      const initialContextWindow = this.resolveContextWindow(options.name, rpcState.model, activeModel);
      if (existing?.contextUsage) {
        const refreshedUsage = buildContextUsage(
          existing.contextUsage.usedTokens,
          initialContextWindow ?? existing.contextUsage.contextWindow,
          Boolean(existing.contextUsage.estimated),
          existing.contextUsage.updatedAt,
        );
        this.contextUsageByWorker.set(options.name, refreshedUsage);
      }
      const initialMessageCount =
        typeof rpcState.messageCount === "number" ? rpcState.messageCount : existing?.messageCount;
      const hydratedRemoteId = adapter.getRemoteSessionId?.();
      const readyWorkPatch = this.workTimerTransitionPatch(
        options.name,
        "starting",
        initialStatus,
        Date.now(),
      );
      const ready = this.store.updateWorker(options.name, {
        status: initialStatus,
        ...readyWorkPatch,
        sessionFile: rpcState.sessionFile ?? sessionFile,
        ...(hydratedRemoteId ?? initialRemoteSessionId
          ? { remoteSessionId: hydratedRemoteId ?? initialRemoteSessionId }
          : {}),
        model: activeModel,
        thinkingLevel: activeThinking,
        desiredThinkingLevel: resolvedDesiredThinking,
        pinnedThinkingLevel,
        preferredModel,
        fallbackFrom,
        pinnedModel,
...((options.timeout ?? existing?.timeout)
          ? { timeout: options.timeout ?? existing!.timeout }
          : {}),
        capabilityBook,
        ...(this.contextUsageByWorker.get(options.name)
          ? { contextUsage: this.contextUsageByWorker.get(options.name) }
          : {}),
        ...(initialMessageCount !== undefined ? { messageCount: initialMessageCount } : {}),
        lastError: undefined,
        stateUpdatedAt: Date.now(),
      });
      this.live.onWorkerBound(options.name);
      this.notifyUiChange(true);
      this.syncLeafIdleSuspendTimer(options.name);
      await this.store.appendLedger("worker_bound", {
        worker: options.name,
        backend: adapter.backend,
        profile,
        model: activeModel,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        sessionFile: ready?.sessionFile,
      });
      this.inheritDefaultSchedulingPolicy(profile, ready?.sessionFile ?? sessionFile);
      return ready ?? binding;
    } catch (error) {
      const errText = error instanceof Error ? error.message : String(error);
      await this.rollbackFailedBind({
        name: options.name,
        existing,
        parent,
        allocatedSessionFile,
        adapter,
        errText,
      });
      this.live.appendNotice(options.name, `✗ bind failed: ${errText}`, {
        activity: `bind failed: ${errText}`,
        clearRunTimer: true,
      });
      this.notifyUiChange(true);
      throw error;
    }
  }

  private detachFromParentChildren(workerName: string, parentName?: string): void {
    if (!parentName || parentName === this.getRootActor()) return;
    const parent = this.store.getWorker(parentName);
    if (parent && parent.children.includes(workerName)) {
      this.store.updateWorker(parentName, {
        children: parent.children.filter((child) => child !== workerName),
        stateUpdatedAt: parent.stateUpdatedAt,
      });
    }
  }

  private async abortNonTerminalTasksForWorker(name: string, reason: string): Promise<void> {
    const now = Date.now();
    for (const task of this.store.listTasks()) {
      if (task.worker !== name || TERMINAL_STATUSES.has(task.status)) continue;
      this.splitChallengeRoundsByTask.delete(task.taskId);
      this.store.updateTask(task.taskId, {
        status: "ABORTED",
        workerState: "offline",
        settledAt: now,
        stateUpdatedAt: now,
        lastError: reason,
      });
      await this.store.appendLedger("task_aborted", {
        taskId: task.taskId,
        worker: name,
        reason,
      });
    }
  }

  private async upgradeOfflineWorkerToDiscarded(
    name: string,
    ledgerData: Record<string, unknown> = {},
  ): Promise<boolean> {
    const binding = this.store.getWorker(name);
    if (!binding) return false;
    if (binding.lifecycle === "discarded") return false;
    if (this.isResidentProfile(binding.profile)) return false;
    const now = Date.now();
    this.clearInPlaceRetryTimer(name);
    this.inPlaceErrorRetryAttemptsByWorker.delete(name);
    this.pendingAskNoticesByWorker.delete(name);
    this.unpairedAskToolCallIdsByWorker.delete(name);
    this.activeTaskByWorker.delete(name);
    this.clearDetourProbeTimer(name);
    this.clearDeferredError(name);
    this.detourStateByWorker.delete(name);
    this.settlementHoldAttemptsByWorker.delete(name);
    this.turnOutputTokensByWorker.delete(name);
    this.clearNotifiedErrorKeys(name);
    await this.abortNonTerminalTasksForWorker(name, "worker discarded");
    this.detachFromParentChildren(name, binding.parent);
    this.store.updateWorker(name, {
      status: "offline",
      lifecycle: "discarded",
      offlineReason: "discarded",
      discardedAt: now,
      stateUpdatedAt: now,
    });
    this.recordDiscardLedger(name, now);
    this.ipcTokens.delete(name);
    this.live.setActivity(name, "offline", undefined, true);
    this.notifyUiChange(true);
    this.refreshAncestorsAfterSettle(name);
    await this.store.appendLedger("worker_discarded", {
      worker: name,
      ...ledgerData,
    });
    return true;
  }

  async unbind(
    name: string,
    options: { caller?: string; cascade?: boolean; mode?: "discard" | "suspend" } = {},
  ): Promise<void> {
    this.assertSessionWritable("unbind");
    const caller = options.caller ?? this.getRootActor();
    const mode = options.mode === "suspend" ? "suspend" : "discard";
    const decision = canControl(caller, name, "unbind", this.store.listWorkers(), this.limits, {
      topology: this.topology,
    });
    if (!decision.allowed) throw new IpcForbiddenError(decision.reason ?? "Unbind not allowed");

    const primary = this.store.getWorker(name);
    if (primary && primary.lifecycle === "discarded" && mode === "suspend") {
      throw new Error(`Cannot suspend worker "${name}": offline(discarded) is irreversible.`);
    }

    const children = descendants(this.store.listWorkers(), name);
    const targets = options.cascade === false ? [name] : [...children.reverse(), name];
    if (mode !== "suspend") {
      for (const target of targets) {
        const targetBinding = this.store.getWorker(target);
        if (targetBinding && this.isResidentProfile(targetBinding.profile)) {
          throw new Error(
            `Cannot discard resident worker "${target}": resident profiles are protected from irreversible discard. Use mode="suspend" or /delegation off.`,
          );
        }
      }
    }
    for (const target of targets) {
      const targetBinding = this.store.getWorker(target);
      if (!targetBinding) continue;
      if (this.adapters.has(target) || targetBinding.status !== "offline") {
        await this.stopWorker(target, {
          suspendForResume: mode === "suspend",
          reason: mode === "suspend" ? "suspended" : "unbound",
          ...(mode === "suspend" ? { suspendReason: "manual" as const } : {}),
          ledgerEvent: "worker_unbound",
          ledgerData: { mode },
        });
      } else if (mode === "discard") {
        await this.upgradeOfflineWorkerToDiscarded(target);
      }
      this.clearStoppedWaiting(target, "worker_unbind");
      this.emitBridgeEvent({
        type: "worker_unbound",
        worker: target,
        parent: targetBinding.parent,
        lifecycle: mode === "suspend" ? "suspended" : "discarded",
        at: Date.now(),
      });
    }
    this.store.flushSync();
  }

  async discardWorkers(
    options: { workers?: string[]; allOffline?: boolean; caller?: string } = {},
  ): Promise<{ discarded: string[]; skipped: string[] }> {
    this.assertSessionWritable("discardWorkers");
    const rootActor = this.getRootActor();
    const caller = options.caller ?? rootActor;
    if (!options.allOffline && (!options.workers || options.workers.length === 0)) {
      throw new Error('Specify worker name(s) or "all" to discard.');
    }

    const discarded: string[] = [];
    const discardedSet = new Set<string>();
    const skipped: string[] = [];

    if (options.allOffline === true) {
      for (const worker of this.store.listWorkers()) {
        if (this.adapters.has(worker.name) || worker.status !== "offline") {
          skipped.push(`${worker.name}: online`);
          continue;
        }
        if (worker.lifecycle === "discarded") {
          skipped.push(`${worker.name}: already discarded`);
          continue;
        }
        if (this.isResidentProfile(worker.profile)) {
          skipped.push(`${worker.name}: resident (protected)`);
          continue;
        }
        if (caller !== rootActor) {
          const decision = canControl(caller, worker.name, "unbind", this.store.listWorkers(), this.limits, {
            topology: this.topology,
          });
          if (!decision.allowed) {
            skipped.push(`${worker.name}: ${decision.reason ?? "forbidden"}`);
            continue;
          }
        }
        const upgraded = await this.upgradeOfflineWorkerToDiscarded(worker.name, { allOffline: true });
        if (upgraded && !discardedSet.has(worker.name)) {
          discardedSet.add(worker.name);
          discarded.push(worker.name);
        }
      }
      if (discarded.length > 0) this.store.flushSync();
      return { discarded, skipped };
    }

    const seenRequested = new Set<string>();
    for (const rawName of options.workers ?? []) {
      const name = rawName.trim();
      if (!name || seenRequested.has(name)) continue;
      seenRequested.add(name);
      if (discardedSet.has(name)) continue;

      const existing = this.store.getWorker(name);
      if (!existing) {
        skipped.push(`${name}: unknown worker`);
        continue;
      }
      if (this.isResidentProfile(existing.profile)) {
        await this.discardResident(name);
        if (!discardedSet.has(name)) {
          discardedSet.add(name);
          discarded.push(name);
        }
        continue;
      }
      if (caller !== rootActor) {
        const decision = canControl(caller, name, "unbind", this.store.listWorkers(), this.limits, {
          topology: this.topology,
        });
        if (!decision.allowed) throw new IpcForbiddenError(decision.reason ?? "Discard not allowed");
      }

      if (
        !this.adapters.has(name) &&
        existing.status === "offline" &&
        existing.lifecycle === "discarded"
      ) {
        skipped.push(`${name}: already discarded`);
        continue;
      }

      if (this.adapters.has(name) || existing.status !== "offline") {
        const targets = [...descendants(this.store.listWorkers(), name).reverse(), name];
        const beforeLifecycles = new Map(
          targets.map((t) => [t, this.store.getWorker(t)?.lifecycle]),
        );
        await this.unbind(name, { caller, mode: "discard" });
        for (const t of targets) {
          const prev = beforeLifecycles.get(t);
          if (prev !== "discarded" && !discardedSet.has(t)) {
            discardedSet.add(t);
            discarded.push(t);
          }
        }
        continue;
      }

      // offline(suspended) -> upgrade to offline(discarded), cascading across descendants.
      const targets = [...descendants(this.store.listWorkers(), name).reverse(), name];
      for (const target of targets) {
        if (discardedSet.has(target)) continue;
        const targetBinding = this.store.getWorker(target);
        if (!targetBinding) continue;
        if (this.adapters.has(target) || targetBinding.status !== "offline") {
          await this.stopWorker(target, {
            suspendForResume: false,
            reason: "discarded",
            ledgerEvent: "worker_discarded",
          });
          discardedSet.add(target);
          discarded.push(target);
        } else {
          const upgraded = await this.upgradeOfflineWorkerToDiscarded(target);
          if (upgraded) {
            discardedSet.add(target);
            discarded.push(target);
          }
        }
      }
    }

    if (discarded.length > 0) this.store.flushSync();
    return { discarded, skipped };
  }

  private async stopWorker(
    name: string,
    options: {
      suspendForResume?: boolean;
      reason?: "suspended" | "shutdown" | "discarded" | "unbound";
      suspendReason?: WorkerSuspendReason;
      ledgerEvent?: "worker_unbound" | "worker_suspended" | "worker_discarded";
      ledgerData?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    // First synchronous step: atomically register the controlled-stop guard and remove
    // the adapter's unexpected-exit listener before any kill / stdin close / adapter delete.
    const inFlight = this.controlledStopPromises.get(name);
    if (inFlight) return inFlight;
    this.beginControlledStop(name);
    const stopPromise = this.stopWorkerInner(name, options).finally(() => {
      this.controlledStopPromises.delete(name);
      if (!this.stoppingAll) this.controlledStoppingWorkers.delete(name);
    });
    this.controlledStopPromises.set(name, stopPromise);
    return stopPromise;
  }

  private async stopWorkerInner(
    name: string,
    options: {
      suspendForResume?: boolean;
      reason?: "suspended" | "shutdown" | "discarded" | "unbound";
      suspendReason?: WorkerSuspendReason;
      ledgerEvent?: "worker_unbound" | "worker_suspended" | "worker_discarded";
      ledgerData?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    const suspend = options.suspendForResume === true;
    const existingBeforeStop = this.store.getWorker(name);
    const alreadyDiscarded = existingBeforeStop?.lifecycle === "discarded";
    // One-way irreversibility: never downgrade discarded back to suspended.
    let effectiveDiscard = alreadyDiscarded || !suspend;
    let reason: WorkerOfflineReason = effectiveDiscard
      ? alreadyDiscarded
        ? (existingBeforeStop?.offlineReason ?? "discarded")
        : options.reason === "discarded" || options.reason === "unbound"
          ? options.reason
          : "unbound"
      : (options.reason ?? "suspended");

    this.clearInPlaceRetryTimer(name);
    this.clearDetourProbeTimer(name);
    this.clearDeferredError(name);
    this.clearLeafIdleSuspendTimer(name);
    this.clearRunningToolTimer(name);
    if (options.ledgerEvent === "worker_unbound" || !suspend) {
      this.clearStoppedWaiting(name, options.ledgerEvent ?? "worker_stopped");
    }
    this.endHousekeeping(name);
    const queuedHousekeeping = this.queuedTaskByWorker.get(name);
    this.queuedTaskByWorker.delete(name);
    this.detourStateByWorker.delete(name);
    this.settlementHoldAttemptsByWorker.delete(name);
    this.turnOutputTokensByWorker.delete(name);
    this.clearNotifiedErrorKeys(name);
    this.unsubscribers.get(name)?.();
    this.unsubscribers.delete(name);

    const adapter = this.adapters.get(name);
    this.adapters.delete(name);
    this.pendingAskNoticesByWorker.delete(name);
    this.unpairedAskToolCallIdsByWorker.delete(name);
    this.injectTailByWorker.delete(name);
    this.lastErrorByWorker.delete(name);
    this.finalAssistantByWorker.delete(name);
    this.telemetryByWorker.delete(name);
    this.pendingToolsByWorker.delete(name);
    this.activeToolsByWorker.delete(name);
    this.statusEnteredActiveAtByWorker.delete(name);
    this.lastLlmReplyActiveAtByWorker.delete(name);
    this.errorStreakByWorker.delete(name);
    this.retryStreakByWorker.delete(name);
    this.quotaHaltedByWorker.delete(name);
    // R2-1: consume the pending receipt BEFORE deleting it so an unbound worker
    // still emits its authoritative "aborted" boundary report.
    this.consumePendingDirectSteerForBoundary(name, "aborted");
    this.pendingDirectSteerReceipts.delete(name);
    this.suppressedBoundaryDirectSteerNotice.delete(name);
    this.parentAlertStateByWorker.delete(name);
    this.residentReportStateByWorker.delete(name);
    this.retryingByWorker.delete(name);
    this.explicitAbortPending.delete(name);
    this.modelSwitchAbortByWorker.delete(name);
    this.healedErrorAnchorByWorker.delete(name);
    this.foldSavingsByWorker.delete(name);
    this.pendingErrorNoticeByWorker.delete(name);
    this.activeBgJobsByWorker.delete(name);
    this.contextWindowByWorker.delete(name);
    this.contextUsageByWorker.delete(name);
    this.modelContextWindowsByWorker.delete(name);
    this.modelCatalogByWorker.delete(name);
    this.desiredThinkingByWorker.delete(name);
    this.lastFoldOrCompactionAt.delete(name);
    this.directSteerWokenPendingIdle.delete(name);
    this.pendingPhysicalPrune.delete(name);
    this.physicalPruneRetries.delete(name);
    this.lastPromptByWorker.delete(name);
    this.lastTriggerInputByWorker.delete(name);
    this.cancelInFlightDegenerationJudge(name);
    this.turnGenerationByWorker.delete(name);
    for (const key of [...this.degenerationReplayAttemptsByTask.keys()]) {
      if (key.startsWith(`${name}\u0000`)) this.degenerationReplayAttemptsByTask.delete(key);
    }
    this.thinkingDowngradeAttemptsByWorker.delete(name);
    this.inPlaceErrorRetryAttemptsByWorker.delete(name);
    for (const [requestId, ask] of this.pendingAsks) {
      if (ask.worker === name) this.pendingAsks.delete(requestId);
    }
    this.splitChallengeRoundsByTask.delete(this.activeTaskByWorker.get(name) ?? "");
    this.turnStartedAt.delete(name);
    this.lastInspectionByWorker.delete(name);

    // activeTaskByWorker is keyed by worker name, not task id.
    this.activeTaskByWorker.delete(name);

    if (adapter) {
      const stopBinding = this.store.getWorker(name);
      const pidBeforeStop = adapter.getPid?.();
      const shouldKillTree =
        Boolean(pidBeforeStop && pidBeforeStop !== process.pid) &&
        Boolean(stopBinding && this.isPiRpcWorker(stopBinding.backend)) &&
        (process.platform === "win32" || Boolean(this.options.killProcessTree));
      if (shouldKillTree && pidBeforeStop) {
        // Kill the full worker process tree before adapter.stop() so Windows MSYS2
        // grandchildren (e.g. find.exe under bash.exe) cannot become orphaned mid-teardown.
        await this.killWorkerProcessTree(name, pidBeforeStop);
      }
      try {
        await adapter.stop();
      } catch {
        // Best-effort cleanup.
      }
    }

    const latest = this.store.getWorker(name);
    // A concurrent discard during adapter.stop() is strictly irreversible.
    if (latest?.lifecycle === "discarded" && !effectiveDiscard) {
      effectiveDiscard = true;
      reason = latest.offlineReason ?? "discarded";
    }
    // A concurrent explicit manual suspend must never be overwritten by idle_timeout.
    const effectiveSuspendReason: WorkerSuspendReason | undefined =
      reason === "suspended"
        ? options.suspendReason === "idle_timeout" && latest?.suspendReason === "manual"
          ? "manual"
          : (options.suspendReason ?? "lifecycle")
        : undefined;
    const binding = latest;
    let abortedQueuedTask = false;
    if (effectiveDiscard) {
      await this.abortNonTerminalTasksForWorker(name, reason);
      this.detachFromParentChildren(name, binding?.parent);
    } else if (queuedHousekeeping) {
      // On suspend, housekeeping is ended and cannot drain a never-started DISPATCHED task later.
      const queuedLatest = this.store.getTask(queuedHousekeeping.record.taskId);
      if (queuedLatest && !TERMINAL_STATUSES.has(queuedLatest.status)) {
        const abortAt = Date.now();
        this.store.updateTask(queuedLatest.taskId, {
          status: "ABORTED",
          workerState: "offline",
          settledAt: abortAt,
          stateUpdatedAt: abortAt,
          lastError: `worker suspended before queued task started`,
        });
        await this.store.appendLedger("task_aborted", {
          taskId: queuedLatest.taskId,
          worker: name,
          reason: "worker suspended before queued task started",
        });
        abortedQueuedTask = true;
      }
    }
    const now = Date.now();
    const preservedDiscardedAt = latest?.discardedAt ?? existingBeforeStop?.discardedAt ?? now;
    const workPatch = this.workTimerTransitionPatch(name, binding?.status, "offline", now);
    const existingPreview = latest?.lastMessagePreview ?? binding?.lastMessagePreview;
    const suspendPreviewFallback = !effectiveDiscard
      ? (sanitizeMessagePreview(this.lastAssistantText.get(name)) ??
        (!existingPreview
          ? sanitizeMessagePreview(
              [...this.live.getSnapshot(name, 5).lines].reverse().find((line) => line.trim().length > 0),
            )
          : undefined))
      : undefined;
    const previewPatch: Partial<WorkerBinding> =
      !effectiveDiscard && suspendPreviewFallback && existingPreview !== suspendPreviewFallback
        ? { lastMessagePreview: suspendPreviewFallback, lastMessageAt: now }
        : {};
    this.store.updateWorker(name, {
      status: "offline",
      lifecycle: effectiveDiscard ? "discarded" : "suspended",
      offlineReason: reason,
      ...(reason === "suspended"
        ? { suspendReason: effectiveSuspendReason }
        : { suspendReason: undefined }),
      discardedAt: effectiveDiscard ? preservedDiscardedAt : undefined,
      ...workPatch,
      ...previewPatch,
      stateUpdatedAt: now,
    });
    if (effectiveDiscard) this.recordDiscardLedger(name, preservedDiscardedAt);
    this.ipcTokens.delete(name);
    this.live.setActivity(name, "offline", undefined, true);
    this.notifyUiChange(true);
    if (effectiveDiscard || abortedQueuedTask) this.refreshAncestorsAfterSettle(name);
    const ledgerEvent =
      options.ledgerEvent ?? (effectiveDiscard ? "worker_unbound" : "worker_suspended");
    await this.store.appendLedger(ledgerEvent, {
      worker: name,
      reason,
      ...(options.ledgerData ?? {}),
    });
  }

  private requireAdapter(name: string): WorkerRuntimeAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) throw new Error(`Worker runtime is missing: ${name}`);
    return adapter;
  }

  private async getAdapterState(name: string): Promise<RpcSessionState> {
    const adapter = this.requireAdapter(name);
    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    return withTimeout(adapter.getState(), timeoutMs, `RPC getState timeout for ${name}`);
  }

  async getWorkerModel(name: string): Promise<WorkerModelStatus> {
    await this.awaitPendingModelOp(name);
    const binding = this.store.getWorker(name);
    if (!binding) throw new Error(`Worker is not bound: ${name}`);
    const cooldown = this.getWorkerCooldownStatus(binding);
    if (!this.adapters.has(name)) {
      return {
        worker: name,
        online: false,
        model: binding.model,
        thinkingLevel: binding.thinkingLevel,
        ...(binding.preferredModel ? { preferredModel: binding.preferredModel } : {}),
        ...(binding.fallbackFrom ? { fallbackFrom: binding.fallbackFrom } : {}),
        ...(binding.pinnedModel !== undefined ? { pinnedModel: binding.pinnedModel } : {}),
        ...(binding.pinnedThinkingLevel !== undefined
          ? { pinnedThinkingLevel: binding.pinnedThinkingLevel }
          : {}),
        ...(cooldown ? { cooldown } : {}),
      };
    }

    const adapter = this.requireAdapter(name);
    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    const state = await this.getAdapterState(name);
    const levels = adapter.getAvailableThinkingLevels
      ? await withTimeout(
          adapter.getAvailableThinkingLevels(),
          timeoutMs,
          `RPC getAvailableThinkingLevels timeout for ${name}`,
        )
      : undefined;

    const activeModel = formatRpcModel(state.model) ?? binding.model;
    const activeThinking =
      (state.thinkingLevel as WorkerThinkingLevel | undefined) ?? binding.thinkingLevel;

    if (activeModel !== binding.model || activeThinking !== binding.thinkingLevel) {
      this.store.updateWorker(name, {
        model: activeModel,
        thinkingLevel: activeThinking,
        stateUpdatedAt: binding.stateUpdatedAt,
      });
    }

    const latest = this.store.getWorker(name) ?? binding;
    return {
      worker: name,
      online: true,
      model: activeModel,
      thinkingLevel: activeThinking,
      availableThinkingLevels: levels,
      isStreaming: state.isStreaming,
      ...(latest.preferredModel ? { preferredModel: latest.preferredModel } : {}),
      ...(latest.fallbackFrom ? { fallbackFrom: latest.fallbackFrom } : {}),
      ...(latest.pinnedModel !== undefined ? { pinnedModel: latest.pinnedModel } : {}),
      ...(latest.pinnedThinkingLevel !== undefined
        ? { pinnedThinkingLevel: latest.pinnedThinkingLevel }
        : {}),
      ...(cooldown ? { cooldown } : {}),
    };
  }

  async listWorkerModels(
    name: string,
    filter?: string,
  ): Promise<{
    worker: string;
    current?: string;
    thinkingLevel?: WorkerThinkingLevel;
    models: WorkerModelOption[];
    cooldown?: ModelCooldownStatus;
  }> {
    await this.awaitPendingModelOp(name);
    const binding = this.store.getWorker(name);
    if (!binding) throw new Error(`Worker is not bound: ${name}`);
    const adapter = this.requireAdapter(name);
    if (!adapter.getAvailableModels) {
      throw new Error(`Worker ${name} has no active runtime supporting model listing`);
    }

    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    const [state, rawModels] = await Promise.all([
      this.getAdapterState(name),
      withTimeout(
        adapter.getAvailableModels(),
        timeoutMs,
        `RPC getAvailableModels timeout for ${name}`,
      ),
    ]);

    this.rememberModelCatalog(name, rawModels);
    const query = filter?.trim().toLowerCase();
    const models = rawModels
      .map(
        (m): WorkerModelOption => ({
          provider: m.provider,
          id: m.id,
          fullId: `${m.provider}/${m.id}`,
          name: m.name,
          contextWindow: m.contextWindow,
          reasoning: m.reasoning,
          ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
          ...(m.thinkingLevels ? { thinkingLevels: m.thinkingLevels } : {}),
          ...(m.supportedThinkingLevels ? { supportedThinkingLevels: m.supportedThinkingLevels } : {}),
        }),
      )
      .filter((m) => {
        if (!query) return true;
        return (
          m.fullId.toLowerCase().includes(query) ||
          m.id.toLowerCase().includes(query) ||
          m.provider.toLowerCase().includes(query) ||
          (m.name?.toLowerCase().includes(query) ?? false)
        );
      });

    const cooldown = this.getWorkerCooldownStatus(binding);
    return {
      worker: name,
      current: formatRpcModel(state.model) ?? binding.model,
      thinkingLevel:
        (state.thinkingLevel as WorkerThinkingLevel | undefined) ?? binding.thinkingLevel,
      models,
      ...(cooldown ? { cooldown } : {}),
    };
  }

  private async resolveModelTarget(
    adapter: WorkerRuntimeAdapter,
    modelPattern: string,
    workerName?: string,
  ): Promise<{ provider: string; modelId: string }> {
    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    const catalog = adapter.getAvailableModels
      ? await withTimeout(adapter.getAvailableModels(), timeoutMs, "RPC getAvailableModels timeout")
      : [];
    if (workerName && catalog.length > 0) {
      this.rememberModelCatalog(workerName, catalog);
    }

    const rawQuery = modelPattern.trim();
    const query = (this.normalizeModel(rawQuery) ?? rawQuery).trim();
    const lower = query.toLowerCase();

    if (catalog.length > 0) {
      const exactFull = catalog.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
      if (exactFull) return { provider: exactFull.provider, modelId: exactFull.id };
      if (query !== rawQuery) {
        const rawLower = rawQuery.toLowerCase();
        const rawExact = catalog.find((m) => `${m.provider}/${m.id}`.toLowerCase() === rawLower);
        if (rawExact) return { provider: rawExact.provider, modelId: rawExact.id };
      }
    }

    const slashIdx = query.indexOf("/");
    if (slashIdx > 0) {
      const providerPart = query.slice(0, slashIdx);
      const idPart = query.slice(slashIdx + 1);
      if (catalog.length > 0) {
        const fuzzyProvider = catalog.filter(
          (m) =>
            m.provider.toLowerCase() === providerPart.toLowerCase() &&
            (m.id.toLowerCase() === idPart.toLowerCase() ||
              m.id.toLowerCase().includes(idPart.toLowerCase())),
        );
        if (fuzzyProvider.length === 1) {
          return { provider: fuzzyProvider[0]!.provider, modelId: fuzzyProvider[0]!.id };
        }
        if (fuzzyProvider.length > 1) {
          throw new Error(
            `Ambiguous model "${query}". Candidates: ${fuzzyProvider
              .slice(0, 8)
              .map((m) => `${m.provider}/${m.id}`)
              .join(", ")}`,
          );
        }
      }
      return { provider: providerPart, modelId: idPart };
    }

    if (catalog.length === 0) {
      throw new Error(
        `Cannot resolve bare model "${query}" without provider. Specify "provider/modelId".`,
      );
    }

    const exactId = catalog.filter(
      (m) => m.id.toLowerCase() === lower || m.name?.toLowerCase() === lower,
    );
    if (exactId.length === 1) return { provider: exactId[0]!.provider, modelId: exactId[0]!.id };
    if (exactId.length > 1) {
      throw new Error(
        `Model "${query}" exists under multiple providers: ${exactId
          .map((m) => `${m.provider}/${m.id}`)
          .join(", ")}. Specify provider/modelId.`,
      );
    }

    const substringMatches = catalog.filter(
      (m) =>
        m.id.toLowerCase().includes(lower) ||
        `${m.provider}/${m.id}`.toLowerCase().includes(lower) ||
        (m.name?.toLowerCase().includes(lower) ?? false),
    );
    if (substringMatches.length === 1) {
      return {
        provider: substringMatches[0]!.provider,
        modelId: substringMatches[0]!.id,
      };
    }
    if (substringMatches.length > 1) {
      throw new Error(
        `Ambiguous model "${query}". Candidates: ${substringMatches
          .slice(0, 8)
          .map((m) => `${m.provider}/${m.id}`)
          .join(", ")}`,
      );
    }

    const plugin = this.registry.resolve(adapter.backend);
    if (plugin?.allowUnlistedBareModel) {
      return { provider: plugin.defaultProvider ?? adapter.backend, modelId: query };
    }

    throw new Error(
      `Model not found: "${query}". Use worker_model(action:"list") to inspect available models.`,
    );
  }

  async setWorkerModel(
    name: string,
    request: {
      action?: string;
      filter?: string;
      model?: string;
      thinkingLevel?: WorkerThinkingLevel;
      reason?: string;
      cooldownMinutes?: number;
      pin?: boolean;
      unpinThinking?: boolean;
      interrupt?: boolean;
      recover?: boolean;
    },
  ): Promise<WorkerModelStatus & { note?: string }> {
    this.assertSessionWritable("setWorkerModel");
    await this.awaitPendingModelOp(name);
    await this.awaitPendingPhysicalPrune(name);
    const binding = this.store.getWorker(name);
    if (!binding) throw new Error(`Worker is not bound: ${name}`);

    const parsedRaw = parseModelSpec(request.model, this.modelPriority.normalizeModelId);
    // Explicit manual switch (worker_model(action="set") / /delegation model mixer) may land on a
    // paired `*-web` model as a human emergency option; automatic paths keep the leaf guard.
    const rawErrorConfig = this.getErrorHandlingConfig() as unknown as Record<string, unknown> | undefined;
    const rawPairs = rawErrorConfig?.webToStudioPairs;
    const manualPairs = isRecord(rawPairs)
      ? (Object.fromEntries(
          Object.entries(rawPairs).filter(([, value]) => typeof value === "string"),
        ) as Record<string, string>)
      : undefined;
    const allowManualPairedWeb = hasPairedStudioWebModel(parsedRaw.modelPattern, manualPairs);
    const normalizedRequestModel = allowManualPairedWeb
      ? parsedRaw.modelPattern
      : this.normalizeExplicitModelForProfile(
          parsedRaw.modelPattern,
          binding.profile,
          binding.backend,
        );
    const webNormalizedNote =
      parsedRaw.modelPattern &&
      normalizedRequestModel &&
      normalizedRequestModel !== parsedRaw.modelPattern
        ? `Leaf profile "${binding.profile}" normalized ${parsedRaw.modelPattern} -> ${normalizedRequestModel}.`
        : undefined;
    const parsed =
      normalizedRequestModel !== parsedRaw.modelPattern
        ? { ...parsedRaw, modelPattern: normalizedRequestModel }
        : parsedRaw;
    const effectiveThinking = request.thinkingLevel ?? parsed.thinkingLevel;
    if (
      !parsed.modelPattern &&
      !effectiveThinking &&
      !request.interrupt &&
      !request.recover &&
      request.pin === undefined
    ) {
      throw new Error("Provide a target model and/or thinkingLevel.");
    }
    if (effectiveThinking && !VALID_THINKING_LEVELS.has(effectiveThinking)) {
      throw new Error(
        `Invalid thinkingLevel "${effectiveThinking}". Valid: ${[...VALID_THINKING_LEVELS].join(", ")}`,
      );
    }

    const isPiRpc = this.isPiRpcWorker(binding.backend);
    // Explicit thinking input pins the level; otherwise unpinned workers follow the model default.
    const pinnedThinking =
      request.unpinThinking !== true &&
      (effectiveThinking !== undefined || binding.pinnedThinkingLevel === true);
    const resolveDefaultThinkingFor = (model: string | undefined): WorkerThinkingLevel | undefined =>
      this.resolveDefaultThinkingForModel(model, binding.profile, binding.backend);
    const existingDesiredThinking = (): WorkerThinkingLevel =>
      this.desiredThinkingByWorker.get(name) ??
      binding.desiredThinkingLevel ??
      binding.thinkingLevel ??
      DEFAULT_THINKING_LEVEL;
    if (effectiveThinking) {
      this.desiredThinkingByWorker.set(name, effectiveThinking);
    }

    const computePriorityPatch = (
      previousModel: string | undefined,
      nextModel: string | undefined,
    ): { patch: Partial<WorkerBinding>; cooldownTriggered: boolean } => {
      const normPrev = this.normalizeModel(previousModel);
      const normNext = this.normalizeModel(nextModel);
      const normPref = this.normalizeModel(binding.preferredModel);
      const normFallbackFrom = this.normalizeModel(binding.fallbackFrom);
      // An explicit pin:false clears a previously pinned model, even with no model change.
      if (request.pin === false) return { patch: { pinnedModel: false }, cooldownTriggered: false };
      // M10.15 U3-A P0-1: pin:true must be honored even when no modelPattern is supplied
      // (e.g. Alt+P on the mixer), and only pi-rpc backends participate in pin recovery.
      if (request.pin === true && isPiRpc) {
        return {
          patch: { pinnedModel: true, fallbackFrom: undefined },
          cooldownTriggered: false,
        };
      }
      if (!parsed.modelPattern) return { patch: {}, cooldownTriggered: false };
      if (request.pin === true) {
        return { patch: {}, cooldownTriggered: false };
      }
      if (!isPiRpc) {
        // Non-pi-rpc backends (such as agy-cli) do not participate in Pi model cooldown chains.
        return { patch: {}, cooldownTriggered: false };
      }
      if (this.modelPriority.isPreferredModel(normNext, binding.profile)) {
        return {
          patch: {
            preferredModel: normNext,
            fallbackFrom: undefined,
            pinnedModel: false,
          },
          cooldownTriggered: false,
        };
      }
      const manual = this.modelPriority.recordManualFallback(
        normPrev,
        normNext,
        request.reason,
        request.cooldownMinutes,
        {
          profile: binding.profile,
          catalog: this.modelCatalogByWorker.get(name),
          backend: binding.backend,
          workerName: name,
        },
      );
      if (manual.triggered) {
        return {
          patch: {
            preferredModel: normPref ?? normPrev,
            fallbackFrom: normFallbackFrom ?? normPrev,
            pinnedModel: false,
          },
          cooldownTriggered: true,
        };
      }
      // An implicit pin would disable cooldown recovery forever. Only an explicit
      // pin:true may set pinnedModel here.
      return {
        patch: { fallbackFrom: undefined },
        cooldownTriggered: false,
      };
    };

    if (!this.adapters.has(name)) {
      const nextModel = parsed.modelPattern ?? binding.model;
      const recomputedDefault =
        !effectiveThinking && !pinnedThinking ? resolveDefaultThinkingFor(nextModel) : undefined;
      const desiredForStore =
        effectiveThinking ??
        recomputedDefault ??
        this.desiredThinkingByWorker.get(name) ??
        binding.desiredThinkingLevel;
      if (desiredForStore) this.desiredThinkingByWorker.set(name, desiredForStore);
      const { patch, cooldownTriggered } = computePriorityPatch(binding.model, nextModel);
      const updated = this.store.updateWorker(name, {
        model: nextModel,
        thinkingLevel: effectiveThinking ?? recomputedDefault ?? binding.thinkingLevel,
        ...(desiredForStore ? { desiredThinkingLevel: desiredForStore } : {}),
        pinnedThinkingLevel: pinnedThinking,
        ...patch,
        stateUpdatedAt: Date.now(),
      });
      this.notifyUiChange(true);
      const cooldown = this.getWorkerCooldownStatus(binding);
      return {
        worker: name,
        online: false,
        model: updated?.model,
        thinkingLevel: updated?.thinkingLevel,
        ...(updated?.preferredModel ? { preferredModel: updated.preferredModel } : {}),
        ...(updated?.fallbackFrom ? { fallbackFrom: updated.fallbackFrom } : {}),
        ...(updated?.pinnedModel !== undefined ? { pinnedModel: updated.pinnedModel } : {}),
        ...(updated?.pinnedThinkingLevel !== undefined
          ? { pinnedThinkingLevel: updated.pinnedThinkingLevel }
          : {}),
        ...(cooldown ? { cooldown } : {}),
        note: [
          webNormalizedNote,
          cooldownTriggered
            ? "Worker is offline; saved fallback model preference and activated preferred-model cooldown."
            : "Worker is offline; saved model preference for next resume/bind.",
        ]
          .filter(Boolean)
          .join(" "),
      };
    }

    const adapter = this.requireAdapter(name);
    let interruptArmed = false;
    let rePrompted = false;
    let clampedThinkingNote: string | undefined;
    try {
    if (request.interrupt === true) {
      const stuckTaskId = this.activeTaskByWorker.get(name);
      if (stuckTaskId) {
        this.modelSwitchAbortByWorker.add(name);
        interruptArmed = true;
      }
      await adapter.abort();
    }
    let appliedModelString: string | undefined;
    if (parsed.modelPattern) {
      if (!adapter.setModel) throw new Error(`Worker ${name} runtime does not support setModel`);
      const target = await this.resolveModelTarget(adapter, parsed.modelPattern, name);
      const applied = await adapter.setModel(target.provider, target.modelId);
      appliedModelString =
        applied?.provider && applied?.id
          ? `${applied.provider}/${applied.id}`
          : `${target.provider}/${target.modelId}`;
    }

    let state = await this.getAdapterState(name);
    let appliedThinking: WorkerThinkingLevel | undefined;
    let levels: WorkerThinkingLevel[] | undefined;
    let resolvedDesiredThinking: WorkerThinkingLevel | undefined = effectiveThinking;

    if (isPiRpc && (parsed.modelPattern || effectiveThinking)) {
      if (effectiveThinking && !adapter.setThinkingLevel) {
        throw new Error(`Worker ${name} runtime does not support setThinkingLevel`);
      }
      const activeForClamp = appliedModelString ?? formatRpcModel(state.model) ?? binding.model;
      const priorDesired = existingDesiredThinking();
      const requestedForClamp =
        effectiveThinking ??
        (pinnedThinking
          ? priorDesired
          : (resolveDefaultThinkingFor(activeForClamp) ?? priorDesired));
      resolvedDesiredThinking = requestedForClamp;
      this.desiredThinkingByWorker.set(name, requestedForClamp);
      const clampedResult = await this.clampAndApplyThinkingLevel(
        name,
        binding.backend,
        adapter,
        activeForClamp,
        state.model,
        requestedForClamp,
        state.thinkingLevel as WorkerThinkingLevel | undefined,
      );
      appliedThinking = clampedResult.thinkingLevel;
      levels = clampedResult.availableLevels;
      if (clampedResult.clamped) {
        clampedThinkingNote = `Clamped thinkingLevel ${requestedForClamp} -> ${clampedResult.thinkingLevel} for ${activeForClamp ?? "default"}.`;
      }
      state = await this.getAdapterState(name);
    } else if (effectiveThinking) {
      if (!adapter.setThinkingLevel) {
        throw new Error(`Worker ${name} runtime does not support setThinkingLevel`);
      }
      await adapter.setThinkingLevel(effectiveThinking);
      appliedThinking = effectiveThinking;
      state = await this.getAdapterState(name);
    }

    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    if (!levels && adapter.getAvailableThinkingLevels) {
      levels = await withTimeout(
        adapter.getAvailableThinkingLevels(),
        timeoutMs,
        `RPC getAvailableThinkingLevels timeout for ${name}`,
      );
    }

    const finalModel = appliedModelString ?? formatRpcModel(state.model) ?? binding.model;
    const finalThinking =
      appliedThinking ??
      (state.thinkingLevel as WorkerThinkingLevel | undefined) ??
      effectiveThinking ??
      binding.thinkingLevel;
    const nextContextWindow = this.resolveContextWindow(name, state.model, finalModel);
    const prevUsage = this.getEffectiveContextUsage(name);
    if (prevUsage && nextContextWindow && prevUsage.contextWindow !== nextContextWindow) {
      this.recordContextUsage(
        name,
        buildContextUsage(prevUsage.usedTokens, nextContextWindow, Boolean(prevUsage.estimated)),
        false,
      );
    }

    const { patch: priorityPatch, cooldownTriggered } = computePriorityPatch(
      binding.model,
      finalModel,
    );

    const hasActiveTasks = this.store
      .listTasks()
      .some((task) => task.worker === name && !TERMINAL_STATUSES.has(task.status));
    let healedStatus: WorkerStatus | undefined;
    const shouldHeal = request.recover === true || (binding.status === "error" && !state.isStreaming);
    if (shouldHeal) {
      this.healedErrorAnchorByWorker.set(name, Date.now());
      this.lastErrorByWorker.delete(name);
      this.quotaHaltedByWorker.delete(name);
      this.clearDeferredError(name);
      this.verificationReportedCrashWorkers.delete(name);
      if (!hasActiveTasks) healedStatus = "idle";
    }

    const now = Date.now();
    const updated = this.store.updateWorker(name, {
      model: finalModel,
      thinkingLevel: finalThinking,
      ...(resolvedDesiredThinking ? { desiredThinkingLevel: resolvedDesiredThinking } : {}),
      pinnedThinkingLevel: pinnedThinking,
      ...priorityPatch,
      ...(healedStatus ? { status: healedStatus, lastError: undefined } : {}),
      stateUpdatedAt: now,
    });
    if (finalModel !== binding.model || Boolean(appliedModelString)) {
      this.bumpTurnGeneration(name);
    }
    if (request.recover === true) {
      this.quotaHaltedByWorker.delete(name);
      await this.recoverModelSwitchedTurn(name);
      rePrompted = true;
    }

    const summaryLabel = `${finalModel ?? "default"}${finalThinking ? ` (thinking: ${finalThinking})` : ""}`;
    this.live.appendNotice(name, `⚙ Model switched to ${summaryLabel}`, {
      activity: `model -> ${summaryLabel}`,
    });
    this.notifyUiChange(true);
    this.syncLeafIdleSuspendTimer(name);
    await this.store.appendLedger("worker_model_changed", {
      worker: name,
      model: finalModel,
      thinkingLevel: finalThinking,
      ...(cooldownTriggered ? { cooldownTriggered: true, reason: request.reason } : {}),
    });

    const cooldown = this.getWorkerCooldownStatus(binding);
    const notes: string[] = [];
    if (webNormalizedNote) {
      notes.push(webNormalizedNote);
    }
    if (state.isStreaming) {
      notes.push("Worker is currently streaming; new model takes effect on the next model request.");
    }
    if (clampedThinkingNote) {
      notes.push(clampedThinkingNote);
    }
    if (cooldownTriggered && cooldown) {
      const cooldownLine = formatCooldownStatusLine(cooldown);
      if (cooldownLine) notes.push(cooldownLine);
    }
    if (rePrompted) {
      notes.push("Stuck turn was interrupted and re-prompted on the switched model; the original task remains active.");
    } else if (request.interrupt === true || request.recover === true) {
      notes.push("Turn was interrupted and the new model takes effect on the next request; no re-prompt was issued.");
    }

    return {
      worker: name,
      online: true,
      model: finalModel,
      thinkingLevel: finalThinking,
      availableThinkingLevels: levels,
      isStreaming: state.isStreaming,
      ...(updated?.preferredModel ? { preferredModel: updated.preferredModel } : {}),
      ...(updated?.fallbackFrom ? { fallbackFrom: updated.fallbackFrom } : {}),
      ...(updated?.pinnedModel !== undefined ? { pinnedModel: updated.pinnedModel } : {}),
      ...(updated?.pinnedThinkingLevel !== undefined
        ? { pinnedThinkingLevel: updated.pinnedThinkingLevel }
        : {}),
      ...(cooldown ? { cooldown } : {}),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
    } finally {
      // A failed switch, or an interrupt that was not handed off to a re-prompt,
      // must not leave an abort flag that swallows a later healthy settlement.
      if (interruptArmed && !rePrompted) this.modelSwitchAbortByWorker.delete(name);
    }
  }

  /**
   * Re-prompt the original task after a hot model switch. Also recovers tasks left in
   * FAILED / ERROR terminal state by resetting status back to RUNNING and clearing
   * stale settledAt / lastError so the recovered turn settles accurately as SETTLED.
   */
  private async recoverModelSwitchedTurn(name: string): Promise<void> {
    const adapter = this.adapters.get(name);
    if (!adapter) return;
    let taskId = this.activeTaskByWorker.get(name);
    let task = taskId ? this.store.getTask(taskId) : undefined;
    if (!task) {
      const latestTask = this.store
        .listTasks()
        .filter((t) => t.worker === name)
        .sort(
          (a, b) =>
            (b.stateUpdatedAt ?? b.settledAt ?? b.dispatchedAt) -
            (a.stateUpdatedAt ?? a.settledAt ?? a.dispatchedAt),
        )[0];
      if (
        latestTask &&
        (!TERMINAL_STATUSES.has(latestTask.status) ||
          latestTask.status === "FAILED" ||
          (latestTask.status as string) === "ERROR")
      ) {
        task = latestTask;
        taskId = latestTask.taskId;
      }
    }
    const now = Date.now();
    this.modelSwitchAbortByWorker.delete(name);
    this.explicitAbortPending.delete(name);
    this.abortedByWorker.delete(name);
    this.retryingByWorker.delete(name);
    this.finalAssistantByWorker.delete(name);
    this.bumpTurnGeneration(name);
    this.telemetryByWorker.set(name, newTelemetry());
    this.pendingToolsByWorker.set(name, new Map());
    this.turnOutputTokensByWorker.delete(name);
    this.settlementHoldAttemptsByWorker.delete(name);
    this.turnStartedAt.set(name, now);
    this.lastErrorByWorker.delete(name);
    for (const key of this.notifiedErrorKeys) {
      if (key.startsWith(`${name}:`)) this.notifiedErrorKeys.delete(key);
    }

    const recoverableTask =
      task &&
      (!TERMINAL_STATUSES.has(task.status) ||
        task.status === "FAILED" ||
        (task.status as string) === "ERROR")
        ? task
        : undefined;
    if (recoverableTask) {
      this.activeTaskByWorker.set(name, recoverableTask.taskId);
      taskId = recoverableTask.taskId;
      this.store.updateTask(recoverableTask.taskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        settledAt: undefined,
        lastError: undefined,
        stateUpdatedAt: now,
      });
    }
    this.store.updateWorker(name, {
      status: "waiting_llm",
      lastError: undefined,
      ...this.workTimerTransitionPatch(name, undefined, "waiting_llm", now),
      stateUpdatedAt: now,
    });
    const recoveryText = `[Hot Model Recovery]\n${recoverableTask ? buildTaskPrompt(recoverableTask) : "Continue the current objective from the latest checkpoint."}`;
    this.lastPromptByWorker.set(name, recoveryText);
    this.thinkingDowngradeAttemptsByWorker.delete(name);
    this.clearInPlaceRetryTimer(name);
    this.inPlaceErrorRetryAttemptsByWorker.delete(name);
    const state = await this.getAdapterState(name).catch(() => undefined);
    if (state?.isStreaming && adapter.capabilities.liveSteer) {
      await adapter.steer(recoveryText);
    } else {
      await adapter.prompt(recoveryText);
    }
    this.addEstimatedPromptTokens(name, recoveryText);
    this.live.appendNotice(name, `↻ model-switch recovery: re-prompted ${taskId ?? "current turn"}`, {
      activity: `model recovery -> ${taskId ?? "turn"}`,
      taskId,
    });
    this.notifyUiChange(true);
    await this.store.appendLedger("worker_model_recovered_turn", { worker: name, taskId });
  }

  private readonly pendingModelOpByWorker = new Map<string, Promise<void>>();
  /** Turn currently being auto-resumed on a cooldown fallback model; skip deferred error hijacking. */
  private readonly autoFallbackRecoverByWorker = new Set<string>();
  private readonly errorAttemptTracker = new ErrorAttemptTracker();
  private errorHandlingConfig: ErrorHandlingConfig = defaultErrorHandlingConfig();
  private readonly studioHoldUntilByWorker = new Map<string, number>();
  private readonly studioHoldModelByWorker = new Map<string, string>();
  private readonly studioRestoreTimerByWorker = new Map<string, PauseAwareTimer>();

  private async awaitPendingModelOp(workerName: string): Promise<void> {
    const pending = this.pendingModelOpByWorker.get(workerName);
    if (pending) {
      try {
        await pending;
      } catch {
        // Best-effort.
      }
    }
  }

  /**
   * Serialize a model-changing operation against other per-worker model ops
   * (setWorkerModel / cooldown fallback / cooldown recovery / detour switch / probe-back).
   */
  private async runSerializedModelOp(workerName: string, run: () => Promise<void>): Promise<void> {
    await this.awaitPendingModelOp(workerName);
    let op!: Promise<void>;
    op = (async () => {
      try {
        await run();
      } finally {
        if (this.pendingModelOpByWorker.get(workerName) === op) {
          this.pendingModelOpByWorker.delete(workerName);
        }
      }
    })();
    this.pendingModelOpByWorker.set(workerName, op);
    return op;
  }

  private async maybeRecoverFromCooldown(workerName: string): Promise<void> {
    try {
      await this.maybeRecoverFromCooldownBody(workerName);
    } finally {
      this.syncLeafIdleSuspendTimer(workerName);
    }
  }

  private async maybeRecoverFromCooldownBody(workerName: string): Promise<void> {
    await this.awaitPendingModelOp(workerName);
    const binding = this.store.getWorker(workerName);
    const adapter = this.adapters.get(workerName);
    if (!binding || !this.isPiRpcWorker(binding.backend) || !adapter?.setModel) return;
    const catalog = await this.ensureModelCatalog(workerName, adapter);
    const normalizedBinding = {
      ...binding,
      model: this.normalizeModel(binding.model),
      preferredModel: this.normalizeModel(binding.preferredModel),
      fallbackFrom: this.normalizeModel(binding.fallbackFrom),
    };
    const targetModel = this.normalizeModel(
      this.modelPriority.shouldRecoverToPreferred(normalizedBinding, catalog),
    );
    if (!targetModel) return;
    try {
      const target = await this.resolveModelTarget(adapter, targetModel, workerName);
      const applied = await adapter.setModel(target.provider, target.modelId);
      const appliedModel =
        applied?.provider && applied?.id
          ? `${applied.provider}/${applied.id}`
          : `${target.provider}/${target.modelId}`;
      const state = await this.getAdapterState(workerName).catch(() => undefined);
      const priorDesired =
        this.desiredThinkingByWorker.get(workerName) ??
        binding.desiredThinkingLevel ??
        DEFAULT_THINKING_LEVEL;
      const desiredThinking =
        binding.pinnedThinkingLevel === true
          ? priorDesired
          : (this.resolveDefaultThinkingForModel(appliedModel, binding.profile, binding.backend) ??
            priorDesired);
      this.desiredThinkingByWorker.set(workerName, desiredThinking);
      const clamped = await this.clampAndApplyThinkingLevel(
        workerName,
        binding.backend,
        adapter,
        appliedModel,
        state?.model,
        desiredThinking,
        state?.thinkingLevel as WorkerThinkingLevel | undefined,
      );
      const profileChain = this.modelPriority.getPriorityChain(binding.profile);
      const originalPreferred =
        normalizedBinding.preferredModel ?? normalizedBinding.fallbackFrom;
      const originalInProfileChain = Boolean(
        originalPreferred &&
          profileChain.some((m) => modelsMatch(m, originalPreferred, this.modelPriority.normalizeModelId)),
      );
      const reachedTop =
        originalPreferred && !originalInProfileChain
          ? modelsMatch(appliedModel, originalPreferred, this.modelPriority.normalizeModelId)
          : Boolean(
              originalPreferred &&
                modelsMatch(appliedModel, originalPreferred, this.modelPriority.normalizeModelId),
            ) ||
            Boolean(
              profileChain[0] &&
                modelsMatch(appliedModel, profileChain[0], this.modelPriority.normalizeModelId),
            ) ||
            this.modelPriority.isPreferredModel(appliedModel, binding.profile);
      this.store.updateWorker(workerName, {
        model: appliedModel,
        thinkingLevel: clamped.thinkingLevel,
        desiredThinkingLevel: desiredThinking,
        preferredModel: reachedTop
          ? appliedModel
          : (normalizedBinding.preferredModel ?? normalizedBinding.fallbackFrom),
        fallbackFrom: reachedTop ? undefined : normalizedBinding.fallbackFrom,
        stateUpdatedAt: Date.now(),
      });
      this.live.appendNotice(workerName, `⚙ Cooldown expired; recovered model to ${appliedModel}`, {
        activity: `model recovered -> ${appliedModel}`,
      });
      this.notifyUiChange(false);
      await this.store.appendLedger("worker_model_recovered", {
        worker: workerName,
        model: appliedModel,
        thinkingLevel: clamped.thinkingLevel,
      });
    } catch {
      // Best-effort: keep current fallback model if recovery fails.
    }
  }

  private scheduleCooldownFallback(
    workerName: string,
    fallbackModel: string,
    fromModel: string,
    autoRecover?: { promptText: string; activeTaskId?: string },
  ): void {
    const initialBinding = this.store.getWorker(workerName);
    if (!initialBinding || !this.isPiRpcWorker(initialBinding.backend)) return;
    const adapter = this.adapters.get(workerName);
    if (!adapter?.setModel || (autoRecover && !adapter.prompt)) return;
    if (autoRecover) this.autoFallbackRecoverByWorker.add(workerName);
    let op!: Promise<void>;
    op = (async () => {
      try {
        const target = await this.resolveModelTarget(adapter, fallbackModel, workerName);
        const applied = await adapter.setModel!(target.provider, target.modelId);
        const appliedModel =
          applied?.provider && applied?.id
            ? `${applied.provider}/${applied.id}`
            : `${target.provider}/${target.modelId}`;
        const latest = this.store.getWorker(workerName);
        if (!latest) return;
        const state = await this.getAdapterState(workerName).catch(() => undefined);
        const priorDesired =
          this.desiredThinkingByWorker.get(workerName) ??
          latest.desiredThinkingLevel ??
          DEFAULT_THINKING_LEVEL;
        const desiredThinking =
          latest.pinnedThinkingLevel === true
            ? priorDesired
            : (this.resolveDefaultThinkingForModel(appliedModel, latest.profile, latest.backend) ??
              priorDesired);
        this.desiredThinkingByWorker.set(workerName, desiredThinking);
        const clamped = await this.clampAndApplyThinkingLevel(
          workerName,
          latest.backend,
          adapter,
          appliedModel,
          state?.model,
          desiredThinking,
          state?.thinkingLevel as WorkerThinkingLevel | undefined,
        );
        // Re-check after every await: the worker may have been suspended while
        // the model lookup / thinking downgrade was in flight.
        if (this.isWorkerStopped(workerName) || this.store.getWorker(workerName)?.status === "offline") {
          return;
        }
        this.store.updateWorker(workerName, {
          model: appliedModel,
          thinkingLevel: clamped.thinkingLevel,
          desiredThinkingLevel: desiredThinking,
          preferredModel: latest.preferredModel ?? fromModel,
          fallbackFrom: latest.fallbackFrom ?? fromModel,
          stateUpdatedAt: Date.now(),
        });
        this.bumpTurnGeneration(workerName);
        this.live.appendNotice(
          workerName,
          `⚙ Model cooldown active for ${fromModel}; switched to fallback ${appliedModel}${clamped.clamped ? ` (thinking clamped -> ${clamped.thinkingLevel})` : ""}`,
          { activity: `fallback -> ${appliedModel}` },
        );
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_model_fallback", {
          worker: workerName,
          fromModel,
          fallbackModel: appliedModel,
          thinkingLevel: clamped.thinkingLevel,
          ...(autoRecover ? { autoRecovered: true } : {}),
        });
        if (!autoRecover) return;

        // After switching to a different healthy model, auto-resume the original
        // turn instead of leaving the worker in status=error or letting
        // defer_to_resident hijack an already recovered turn.
        const activeTaskId = autoRecover.activeTaskId ?? this.activeTaskByWorker.get(workerName);
        const activeTask = activeTaskId ? this.store.getTask(activeTaskId) : undefined;
        if (
          this.disposed ||
          this.adapters.get(workerName) !== adapter ||
          this.explicitAbortPending.has(workerName) ||
          this.modelSwitchAbortByWorker.has(workerName) ||
          this.isPaused() ||
          this.quotaHaltedByWorker.has(workerName) ||
          this.pendingAsksFor(workerName).length > 0 ||
          this.getBlockingBgJobs(workerName).length > 0 ||
          this.subtreeHasPending(workerName) ||
          (activeTaskId && activeTask && TERMINAL_STATUSES.has(activeTask.status))
        ) {
          return;
        }
        const now = Date.now();
        this.clearDeferredError(workerName);
        this.lastErrorByWorker.delete(workerName);
        this.finalAssistantByWorker.delete(workerName);
        this.telemetryByWorker.set(workerName, newTelemetry());
        this.pendingToolsByWorker.set(workerName, new Map());
        this.turnOutputTokensByWorker.delete(workerName);
        this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
        this.settlementHoldAttemptsByWorker.delete(workerName);
        this.turnStartedAt.set(workerName, now);
        const current = this.store.getWorker(workerName);
        this.store.updateWorker(workerName, {
          status: "waiting_llm",
          lastError: undefined,
          ...this.workTimerTransitionPatch(workerName, current?.status, "waiting_llm", now),
          stateUpdatedAt: now,
        });
        if (activeTask && !TERMINAL_STATUSES.has(activeTask.status)) {
          this.store.updateTask(activeTaskId!, {
            status: "RUNNING",
            workerState: "waiting_llm",
            lastError: undefined,
            stateUpdatedAt: now,
          });
        }
        this.live.appendNotice(
          workerName,
          `⟳ Switched to fallback ${appliedModel}; auto-resuming turn...`,
          { taskId: activeTaskId, activity: `auto-resuming on ${appliedModel}` },
        );
        this.notifyUiChange(true);
        await adapter.prompt(autoRecover.promptText);
      } catch (error) {
        if (autoRecover) {
          if (
            this.disposed ||
            this.adapters.get(workerName) !== adapter ||
            this.explicitAbortPending.has(workerName) ||
            this.modelSwitchAbortByWorker.has(workerName)
          ) {
            return;
          }
          const msg = error instanceof Error ? error.message : String(error);
          // Fallback setModel/prompt failure: fall back to the normal error route,
          // suppressing another automatic fallback loop.
          this.markError(workerName, msg, { allowAutoFallback: false });
          this.setObjectiveStatus(workerName, "error");
          void this.trackWriteOp(this.settleAndMaybePrune(workerName));
          this.notifyUiChange(true);
        }
        // Best-effort: if fallback model is unavailable, leave current model untouched.
      } finally {
        this.autoFallbackRecoverByWorker.delete(workerName);
        if (this.pendingModelOpByWorker.get(workerName) === op) {
          this.pendingModelOpByWorker.delete(workerName);
        }
      }
    })();
    this.pendingModelOpByWorker.set(workerName, op);
  }

  async dispatch(spec: TaskSpec): Promise<TaskRecord> {
    if (!this.sessionWritable) {
      throw new Error(
        `Session is read-only (secondary window): cannot delegate task "${spec.taskId}" to "${spec.worker}". Run /delegation takeover first.`,
      );
    }
    await this.awaitPauseGate();
    const workerName = spec.worker;
    this.errorAttemptTracker.resetTurn(this.turnAttemptKey(workerName, spec.taskId));
    this.maybeLazyEnsureResident();
    await this.awaitPendingPhysicalPrune(workerName);

    // Recover expired model cooldown outside serializeHousekeeping so dispatch never
    // awaits pendingModelOpByWorker while holding housekeepingGateByWorker (no ABBA cycle).
    // Unconditionally join an in-flight transparent auto-wake first: bind() writes
    // status: "starting" before the handshake completes, so reading preWorker without
    // this join would bypass the single-flight wake for a concurrent second dispatch().
    const existingWake = this.pendingAutoWakeByWorker.get(workerName);
    if (existingWake) await existingWake;
    let preWorker = this.store.getWorker(workerName);
    // M10.3.3 Track 2: transparent single-flight wake for pure complete-idle auto-suspended
    // leaves. Strictly after awaitPendingPhysicalPrune, strictly before maybeRecoverFromCooldown
    // and serializeHousekeeping (never holds housekeepingGateByWorker while bind() runs).
    if (
      preWorker &&
      preWorker.status === "offline" &&
      preWorker.lifecycle === "suspended" &&
      preWorker.offlineReason === "suspended" &&
      preWorker.suspendReason === "idle_timeout" &&
      !this.disposed &&
      this.sessionWritable &&
      !this.isPaused() &&
      (!this.isPiRpcWorker(preWorker.backend) || Boolean(preWorker.sessionFile))
    ) {
      let wakePromise = this.pendingAutoWakeByWorker.get(workerName);
      if (!wakePromise) {
        const parentName = preWorker.parent;
        const parentBinding =
          parentName && parentName !== this.getRootActor()
            ? this.store.getWorker(parentName)
            : undefined;
        const needsParentWake = Boolean(
          parentBinding &&
            parentBinding.status === "offline" &&
            parentBinding.lifecycle === "suspended" &&
            parentBinding.offlineReason === "suspended" &&
            parentBinding.suspendReason === "idle_timeout",
        );
        const startTargetWake = () =>
          this.bind({
            ...buildResumeBindOptions(preWorker!),
            parent: preWorker!.parent ?? this.getRootActor(),
            caller: this.getRootActor(),
            ...(preWorker!.createdBy ? { createdBy: preWorker!.createdBy } : {}),
          });
        wakePromise = this.trackWriteOp(
          needsParentWake && parentName
            ? (async () => {
                // Trap B: wake `idle_timeout` ancestors parent-first before resuming the target.
                try {
                  await this.wakeIdleTimeoutChain(parentName);
                } catch {
                  // Proceed so the target wake surfaces the authoritative quota/bind error.
                }
                return startTargetWake();
              })()
            : startTargetWake(),
        );
        this.pendingAutoWakeByWorker.set(workerName, wakePromise);
        const clearPendingWake = () => {
          if (this.pendingAutoWakeByWorker.get(workerName) === wakePromise) {
            this.pendingAutoWakeByWorker.delete(workerName);
          }
        };
        void wakePromise.then(clearPendingWake, clearPendingWake);
      }
      await wakePromise;
      preWorker = this.store.getWorker(workerName);
    }
    if (
      preWorker &&
      preWorker.status !== "offline" &&
      !preWorker.stoppedWaiting &&
      !this.housekeepingWorkers.has(workerName) &&
      !this.ownsActiveTask(workerName)
    ) {
      if (preWorker.status === "idle") {
        await this.maybeRecoverFromCooldown(workerName);
      } else if (preWorker.status === "error" && this.adapters.has(workerName)) {
        const preState = await this.getAdapterState(workerName).catch(() => undefined);
        if (!preState?.isStreaming) {
          await this.maybeRecoverFromCooldown(workerName);
        }
      }
    }

    // M10.3 Track A: Queue-Ahead behind a silent housekeeping turn. Hold the per-worker
    // critical section across readiness check, reservation, and Queue-Ahead decision to
    // eliminate TOCTOU races with both contextGuidance({ wakeIdle: true }) and drain.
    const dispatchReserved = await this.serializeHousekeeping(workerName, async () => {
      let currentWorker = this.store.getWorker(workerName);
      if (!currentWorker || currentWorker.status === "offline") {
        throw new Error(
          `Worker is not ready: ${workerName} (unbound or offline). Use worker_bind to create or resume it first.`,
        );
      }
      if (currentWorker.stoppedWaiting) {
        throw new Error(
          `Worker "${workerName}" is in stopped-waiting (${currentWorker.stoppedWaiting.mode}) state. Resume with task_steer / direct-steer, or run /stop clear before delegating a new task.`,
        );
      }

      if (this.housekeepingWorkers.has(workerName)) {
        const existingQueued = this.queuedTaskByWorker.get(workerName);
        if (existingQueued) {
          throw new Error(
            `Worker is busy with queued task ${existingQueued.record.taskId}: ${workerName} (housekeeping in progress)`,
          );
        }
        const activeTasks = this.store.listTasks().filter(
          (task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status),
        );
        if (activeTasks.length === 0) {
          const now = Date.now();
          const resolvedReplyTo = spec.replyTo ?? currentWorker.parent ?? this.getRootActor();
          const rawParentTaskId =
            spec.parentTaskId?.trim() ||
            (resolvedReplyTo ? this.activeTaskByWorker.get(resolvedReplyTo) : undefined);
          const parentTaskId =
            rawParentTaskId && rawParentTaskId !== spec.taskId ? rawParentTaskId : undefined;
          const routedSpec: TaskSpec = {
            ...spec,
            replyTo: resolvedReplyTo,
            ...(parentTaskId ? { parentTaskId } : {}),
          };
          const record: TaskRecord = {
            taskId: spec.taskId,
            worker: workerName,
            ...(parentTaskId ? { parentTaskId } : {}),
            spec: routedSpec,
            status: "DISPATCHED",
            workerState: "waiting_llm",
            stateUpdatedAt: now,
            dispatchedAt: now,
          };
          this.store.setTask(record);
          this.queuedTaskByWorker.set(workerName, { record, spec: routedSpec, pendingSteers: [] });
          this.live.onTaskDispatched(workerName, record.taskId, record.spec.goal);
          this.notifyUiChange(true);
          await this.store.appendLedger("task_dispatched", {
            taskId: record.taskId,
            worker: workerName,
            replyTo: routedSpec.replyTo,
            queuedBehindHousekeeping: true,
          });
          return { kind: "queued" as const, record };
        }
      }

      let activeTasksForWorker = this.store
        .listTasks()
        .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status));

      // Objective M10.2 B2 reconciliation before rejecting a task on a pending_idle node.
      if (currentWorker.status === "pending_idle") {
        this.reconcilePendingIdleTree();
        currentWorker = this.store.getWorker(workerName) ?? currentWorker;
        activeTasksForWorker = this.store
          .listTasks()
          .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status));
      }

      if (activeTasksForWorker.length > 0) {
        if (currentWorker.status === "error") {
          throw new Error(
            `Worker is not ready: ${workerName} (error). Active task #${activeTasksForWorker[0]!.taskId} hit an error (${currentWorker.lastError ?? "see task_status"}); use worker_model if needed, then task_steer to retry or task_abort before dispatching a new task.`,
          );
        }
        if (currentWorker.status === "pending_idle") {
          const blockers = this.formatPendingIdleBlockers(workerName);
          throw new Error(
            `Worker is not ready: ${workerName} (pending_idle). Active task #${activeTasksForWorker[0]!.taskId} is waiting for ${blockers}. Use task_steer (to stop/detach background jobs and settle) or task_abort.`,
          );
        }
        if (currentWorker.status !== "idle") {
          throw new Error(`Worker is busy with task ${activeTasksForWorker[0]!.taskId}: ${workerName} (${currentWorker.status})`);
        }
        throw new Error(`Worker is busy with task ${activeTasksForWorker[0]!.taskId}: ${workerName}`);
      }
      if (currentWorker.status === "error" && this.adapters.has(workerName)) {
        const state = await this.getAdapterState(workerName).catch(() => undefined);
        if (state?.isStreaming) {
          throw new Error(
            `Worker is not ready: ${workerName} (${currentWorker.status}). Adapter is currently streaming.`,
          );
        }
        this.healedErrorAnchorByWorker.set(workerName, Date.now());
        this.lastErrorByWorker.delete(workerName);
        this.store.updateWorker(workerName, {
          lastError: undefined,
          stateUpdatedAt: Date.now(),
        });
      } else if (currentWorker.status === "pending_idle") {
        const blockers = this.formatPendingIdleBlockers(workerName);
        throw new Error(
          `Worker is not ready: ${workerName} (pending_idle). Waiting for ${blockers}. Use task_steer (to stop/detach background jobs and settle) or task_abort.`,
        );
      } else if (currentWorker.status !== "idle") {
        throw new Error(
          `Worker is not ready: ${workerName} (${currentWorker.status}). Waiting for ongoing turn to settle.`,
        );
      }
      const adapter = this.requireAdapter(workerName);

      const now = Date.now();
      const resolvedReplyTo = spec.replyTo ?? currentWorker.parent ?? this.getRootActor();
      const rawParentTaskId =
        spec.parentTaskId?.trim() ||
        (resolvedReplyTo ? this.activeTaskByWorker.get(resolvedReplyTo) : undefined);
      const parentTaskId =
        rawParentTaskId && rawParentTaskId !== spec.taskId ? rawParentTaskId : undefined;
      const routedSpec: TaskSpec = {
        ...spec,
        replyTo: resolvedReplyTo,
        ...(parentTaskId ? { parentTaskId } : {}),
      };
      const record: TaskRecord = {
        taskId: spec.taskId,
        worker: workerName,
        ...(parentTaskId ? { parentTaskId } : {}),
        spec: routedSpec,
        status: "DISPATCHED",
        workerState: "waiting_llm",
        stateUpdatedAt: now,
        dispatchedAt: now,
      };

      this.lastErrorByWorker.delete(workerName);
      this.directSteerWokenPendingIdle.delete(workerName);
      // Dispatching a fresh task must not inherit a stale abort flag from a prior turn.
      this.explicitAbortPending.delete(workerName);
      this.modelSwitchAbortByWorker.delete(workerName);
      this.pendingErrorNoticeByWorker.delete(workerName);
      this.clearDeferredError(workerName);
      this.verificationReportedCrashWorkers.delete(workerName);
      this.clearInPlaceRetryTimer(workerName);
      this.turnStartedAt.set(workerName, now);
      this.finalAssistantByWorker.delete(workerName);
      this.telemetryByWorker.set(workerName, newTelemetry());
      this.pendingToolsByWorker.set(workerName, new Map());
      this.clearRunningToolTimer(workerName);
      this.turnOutputTokensByWorker.delete(workerName);
      this.settlementHoldAttemptsByWorker.delete(workerName);
      this.store.setTask(record);
      this.activeTaskByWorker.set(workerName, record.taskId);
      // A new task resets per-sender session_report quotas (task-keyed state).
      this.parentAlertStateByWorker.delete(workerName);
      this.residentReportStateByWorker.delete(workerName);
      this.quotaHaltedByWorker.delete(workerName);
      this.pendingDirectSteerReceipts.delete(workerName);
      this.suppressedBoundaryDirectSteerNotice.delete(workerName);
      const isNewTask = activeTasksForWorker.length === 0;
      this.store.updateWorker(workerName, {
        status: "waiting_llm",
        lastError: undefined,
        ...(isNewTask ? { accumulatedWorkMs: 0 } : {}),
        ...this.workTimerTransitionPatch(workerName, currentWorker.status, "waiting_llm", now),
        stateUpdatedAt: now,
      });
      return { kind: "reserved" as const, record, routedSpec, adapter };
    });
    if (dispatchReserved.kind === "queued") return dispatchReserved.record;
    const { record, routedSpec, adapter } = dispatchReserved;
    this.live.onTaskDispatched(workerName, record.taskId, record.spec.goal);
    this.notifyUiChange(true);
    await this.store.appendLedger("task_dispatched", {
      taskId: record.taskId,
      worker: workerName,
      replyTo: routedSpec.replyTo,
    });

    const promptText = buildTaskPrompt(record);
    const flushedMemos = this.flushPendingMemos(workerName);
    const finalPrompt = flushedMemos.length
      ? `${flushedMemos.join("\n\n")}\n\n${promptText}`
      : promptText;
    this.lastPromptByWorker.set(workerName, finalPrompt);
    this.recordLastTriggerInput(workerName, finalPrompt);
    this.degenerationReplayAttemptsByTask.delete(this.degenerationTaskKey(workerName, record.taskId));
    this.bumpTurnGeneration(workerName);
    this.thinkingDowngradeAttemptsByWorker.delete(workerName);
    this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
    try {
      const disposition = await adapter.prompt(finalPrompt);
      this.addEstimatedPromptTokens(workerName, finalPrompt);
      if (disposition === "handled") {
        const failedAt = Date.now();
        this.store.updateTask(record.taskId, {
          status: "FAILED",
          stateUpdatedAt: failedAt,
        });
        this.store.updateWorker(workerName, {
          status: "idle",
          ...this.workTimerTransitionPatch(workerName, undefined, "idle", failedAt),
          stateUpdatedAt: failedAt,
        });
        this.activeTaskByWorker.delete(workerName);
        this.live.setActivity(workerName, "dispatch failed (handled without run)", record.taskId, true);
        this.notifyUiChange(true);
        this.syncLeafIdleSuspendTimer(workerName);
        await this.store.appendLedger("task_failed", {
          taskId: record.taskId,
          reason: "prompt handled without run",
        });
        throw new Error(`Task prompt was handled without starting a run: ${record.taskId}`);
      }
      const running = this.store.updateTask(record.taskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        stateUpdatedAt: Date.now(),
      });
      this.notifyUiChange(true);
      return running ?? record;
    } catch (error) {
      this.prependPendingMemos(workerName, flushedMemos);
      const failedAt = Date.now();
      const errMsg = error instanceof Error ? error.message : String(error);
      this.store.updateTask(record.taskId, {
        status: "FAILED",
        lastError: errMsg,
        stateUpdatedAt: failedAt,
      });
      this.store.updateWorker(workerName, {
        status: "idle",
        ...this.workTimerTransitionPatch(workerName, undefined, "idle", failedAt),
        stateUpdatedAt: failedAt,
      });
      this.activeTaskByWorker.delete(workerName);
      this.live.setActivity(workerName, `failed: ${errMsg}`, record.taskId, true);
      this.notifyUiChange(true);
      this.syncLeafIdleSuspendTimer(workerName);
      await this.store.appendLedger("task_failed", { taskId: record.taskId, error: errMsg });
      throw error;
    }
  }

  async steer(taskId: string, message: string): Promise<void> {
    this.assertSessionWritable("steer");
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const queued = this.queuedTaskByWorker.get(task.worker);
    if (queued && queued.record.taskId === taskId) {
      // Never steer the running housekeeping turn; buffer for the queued task's launch.
      queued.pendingSteers.push(`[Task Steer #${taskId}] ${message}`);
      this.live.appendNotice(task.worker, `▶ [steer #${taskId}] ${message}`, {
        activity: `buffered behind housekeeping #${taskId}`,
        taskId,
      });
      this.notifyUiChange(true);
      await this.store.appendLedger("task_steered", { taskId, worker: task.worker, buffered: true });
      return;
    }
    await this.awaitPendingPhysicalPrune(task.worker);
    const adapter = this.requireAdapter(task.worker);
    // Steering a task arms a new turn; drop any stale abort suppression first.
    this.explicitAbortPending.delete(task.worker);
    this.modelSwitchAbortByWorker.delete(task.worker);

    this.clearInPlaceRetryTimer(task.worker);
    this.inPlaceErrorRetryAttemptsByWorker.delete(task.worker);
    this.turnOutputTokensByWorker.delete(task.worker);
    this.settlementHoldAttemptsByWorker.delete(task.worker);
    const prevStopped = this.getStoppedWaiting(task.worker);
    if (prevStopped) {
      this.clearStoppedWaiting(task.worker, "task_steer");
    }
    const state = await this.getAdapterState(task.worker);
    const now = Date.now();
    const steerText = `[Task Steer #${taskId}] ${message}`;
    if (state.isStreaming) {
      if (!adapter.capabilities.liveSteer) {
        if (prevStopped) this.setStoppedWaitingOverlay(task.worker, prevStopped);
        throw new Error(
          `Worker "${task.worker}" (backend=${adapter.backend}) does not support live steering while a turn is running. Wait for the current turn to settle, or call task_abort first.`,
        );
      }
      this.lastErrorByWorker.delete(task.worker);
      this.live.appendNotice(task.worker, `▶ [steer #${taskId}] ${message}`, {
        taskId,
      });
      this.notifyUiChange(true);
      this.lastPromptByWorker.set(task.worker, steerText);
      this.thinkingDowngradeAttemptsByWorker.delete(task.worker);
      try {
        await adapter.steer(steerText);
      } catch (error) {
        if (prevStopped) this.setStoppedWaitingOverlay(task.worker, prevStopped);
        throw error;
      }
    } else {
      await this.maybeRecoverFromCooldown(task.worker);
      this.lastErrorByWorker.delete(task.worker);
      this.activeTaskByWorker.set(task.worker, taskId);
      this.turnStartedAt.set(task.worker, now);
      this.finalAssistantByWorker.delete(task.worker);
      this.telemetryByWorker.set(task.worker, newTelemetry());
      this.pendingToolsByWorker.set(task.worker, new Map());
      this.store.updateTask(taskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        lastError: undefined,
        stateUpdatedAt: now,
      });
      this.store.updateWorker(task.worker, {
        status: "waiting_llm",
        lastError: undefined,
        ...this.workTimerTransitionPatch(task.worker, undefined, "waiting_llm", now),
        stateUpdatedAt: now,
      });
      this.live.appendNotice(task.worker, `▶ [steer #${taskId}] ${message}`, {
        activity: `resumed #${taskId} via steer`,
        taskId,
      });
      this.notifyUiChange(true);
      this.lastPromptByWorker.set(task.worker, steerText);
      this.thinkingDowngradeAttemptsByWorker.delete(task.worker);
      try {
        await adapter.prompt(steerText);
      } catch (error) {
        if (prevStopped) this.setStoppedWaitingOverlay(task.worker, prevStopped);
        throw error;
      }
      this.addEstimatedPromptTokens(task.worker, steerText);
    }
    await this.store.appendLedger("task_steered", { taskId, worker: task.worker });
  }

  private buildDirectSteerMemo(
    target: WorkerBinding,
    relation: string,
    instruction: string,
    recentLines: string[],
  ): string {
    return [
      "[Direct-Steer Memo]",
      `target: ${target.name} (${relation})`,
      "instruction:",
      instruction,
      "recent output before intervention:",
      ...recentLines.map((line) => `  │ ${line}`),
      "Evaluate the impact on your current plan and interface boundaries, coordinate with the owner as needed, and report upward when material.",
    ].join("\n");
  }

  private recentLinesForSteer(worker: string): string[] {
    const lines = this.getLiveSnapshot(worker, 8).lines
      .map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trim())
      .filter((line) => line.length > 0);
    return lines.length ? lines.slice(-8) : ["(no recent output)"];
  }

  /**
   * Wake a dormant node (pending_idle or policy-enabled idle) immediately via adapter.prompt(),
   * draining queued memos first. Never creates a synthetic state.tasks record; drives the W/Δ
   * timers (waiting_llm work segment + turnStartedAt) and live streaming output.
   */
  private async wakeDormantWithPrompt(workerName: string, promptText: string): Promise<void> {
    await this.awaitPauseGate();
    await this.awaitPendingPhysicalPrune(workerName);
    const adapter = this.requireAdapter(workerName);
    const queuedMemos = this.flushPendingMemos(workerName);
    const combinedPrompt = queuedMemos.length
      ? `${queuedMemos.join("\n\n")}\n\n${promptText}`
      : promptText;
    const wakeAt = Date.now();
    const activeTaskId =
      this.activeTaskByWorker.get(workerName) ??
      this.store
        .listTasks()
        .find((t) => t.worker === workerName && !TERMINAL_STATUSES.has(t.status))?.taskId;

    const prevTelemetry = this.telemetryByWorker.get(workerName);
    const prevPendingTools = this.pendingToolsByWorker.get(workerName);
    const prevTurnStartedAt = this.turnStartedAt.get(workerName);
    const prevFinalAssistant = this.finalAssistantByWorker.get(workerName);
    const wasWokenBefore = this.directSteerWokenPendingIdle.has(workerName);
    const prevWorkerStatus = this.store.getWorker(workerName)?.status;

    this.explicitAbortPending.delete(workerName);
    this.modelSwitchAbortByWorker.delete(workerName);
    this.finalAssistantByWorker.delete(workerName);
    this.lastErrorByWorker.delete(workerName);
    this.abortedByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.settlementHoldAttemptsByWorker.delete(workerName);
    this.turnStartedAt.set(workerName, wakeAt);
    this.directSteerWokenPendingIdle.add(workerName);

    if (activeTaskId) {
      this.activeTaskByWorker.set(workerName, activeTaskId);
      this.store.updateTask(activeTaskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        lastError: undefined,
        stateUpdatedAt: wakeAt,
      });
    }
    this.setObjectiveStatus(workerName, "waiting_llm");
    this.lastPromptByWorker.set(workerName, combinedPrompt);
    this.recordLastTriggerInput(workerName, combinedPrompt);
    this.bumpTurnGeneration(workerName);
    this.thinkingDowngradeAttemptsByWorker.delete(workerName);
    this.clearInPlaceRetryTimer(workerName);
    this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
    try {
      await adapter.prompt(combinedPrompt);
      this.addEstimatedPromptTokens(workerName, combinedPrompt);
    } catch (error) {
      this.prependPendingMemos(workerName, queuedMemos);
      const latestState = await adapter.getState().catch(() => undefined);
      if (latestState?.isStreaming) {
        if (prevTelemetry && (this.telemetryByWorker.get(workerName)?.tools.length ?? 0) === 0) {
          this.telemetryByWorker.set(workerName, prevTelemetry);
        }
        if (prevPendingTools && (this.pendingToolsByWorker.get(workerName)?.size ?? 0) === 0) {
          this.pendingToolsByWorker.set(workerName, prevPendingTools);
        }
        if (prevTurnStartedAt !== undefined) this.turnStartedAt.set(workerName, prevTurnStartedAt);
        if (prevFinalAssistant) this.finalAssistantByWorker.set(workerName, prevFinalAssistant);
        if (!wasWokenBefore) this.directSteerWokenPendingIdle.delete(workerName);
        const currentStatus = this.store.getWorker(workerName)?.status;
        if (
          currentStatus !== "running_tool" &&
          prevWorkerStatus &&
          prevWorkerStatus !== "pending_idle" &&
          prevWorkerStatus !== "idle"
        ) {
          this.setObjectiveStatus(workerName, prevWorkerStatus);
        }
        throw error;
      }
      this.directSteerWokenPendingIdle.delete(workerName);
      const fallbackStatus: WorkerStatus =
        this.ownsActiveTask(workerName) && (this.getBlockingBgJobs(workerName).length > 0 || this.subtreeHasPending(workerName))
          ? "pending_idle"
          : "idle";
      this.setObjectiveStatus(workerName, fallbackStatus);
      if (activeTaskId) {
        this.store.updateTask(activeTaskId, {
          workerState: fallbackStatus,
          stateUpdatedAt: Date.now(),
        });
      }
      throw error;
    }
  }

  private readonly suppressedBoundaryDirectSteerNotice = new Set<string>();

  private enqueuePendingDirectSteerReceipt(receipt: PendingDirectSteerReceipt): void {
    const list = this.pendingDirectSteerReceipts.get(receipt.worker) ?? [];
    list.push(receipt);
    if (list.length > 8) list.splice(0, list.length - 8);
    this.pendingDirectSteerReceipts.set(receipt.worker, list);
    this.notifyUiChange(false);
  }

  private pendingDirectSteerReceiptsFor(worker: string): PendingDirectSteerReceipt[] {
    return this.pendingDirectSteerReceipts.get(worker) ?? [];
  }

  private promotePendingDirectSteerReceipts(worker: string, userText: string): void {
    const text = userText.trim();
    const marker = "[External Direct-Steer]";
    if (!text.includes(marker)) return;
    const segments: string[] = [];
    let cursor = text.indexOf(marker);
    while (cursor >= 0) {
      let start = cursor + marker.length;
      if (text[start] === "\r") start += 1;
      if (text[start] === "\n") start += 1;
      const next = text.indexOf(marker, start);
      const end = next < 0 ? text.length : next;
      segments.push(text.slice(start, end).trim());
      cursor = next;
    }
    if (segments.length === 0) return;
    const list = this.pendingDirectSteerReceiptsFor(worker);
    for (const segment of segments) {
      const head = list.find((receipt) => receipt.phase === "queued");
      if (!head) break;
      if (segment.includes(head.instruction)) {
        head.phase = "consuming_turn";
        this.notifyUiChange(true);
      }
      // Each [External Direct-Steer] segment promotes at most one FIFO head receipt.
      break;
    }
  }

  private recordPendingDirectSteerTool(
    worker: string,
    toolCallId: string | undefined,
    toolName: string,
    isError: boolean,
    summary?: string,
  ): void {
    for (const receipt of this.pendingDirectSteerReceiptsFor(worker)) {
      if (receipt.phase !== "consuming_turn") continue;
      const existing = toolCallId
        ? receipt.tools.find((tool) => tool.toolCallId === toolCallId)
        : undefined;
      if (existing) {
        existing.toolName = toolName;
        existing.isError = isError;
        if (summary) existing.summary = summary;
        continue;
      }
      receipt.tools.push({
        ...(toolCallId ? { toolCallId } : {}),
        toolName,
        isError,
        ...(summary ? { summary } : {}),
      });
    }
  }

  private capturePendingDirectSteerReply(
    worker: string,
    replyText: string,
    stopReason?: string,
  ): void {
    for (const receipt of this.pendingDirectSteerReceiptsFor(worker)) {
      if (receipt.phase !== "consuming_turn") continue;
      if (receipt.assistantReplyText === undefined) receipt.assistantReplyText = replyText;
      if (receipt.stopReason === undefined && stopReason !== undefined) receipt.stopReason = stopReason;
    }
  }

  private formatDirectSteerReceipt(
    receipt: PendingDirectSteerReceipt,
    state: "entering_next_llm_turn" | "settled_in_first_turn" | "waiting_ask_tool" | "error" | "aborted",
  ): string {
    const reply = receipt.assistantReplyText?.trim() || "(no assistant reply text captured)";
    const tools = receipt.tools.length
      ? receipt.tools
          .map(
            (tool) =>
              `- ${tool.toolName}: ${tool.isError ? "FAIL" : "PASS"}${tool.summary ? ` (${tool.summary})` : ""}`,
          )
          .join("\n")
      : "- (none)";
    return [
      "[Direct-Steer First-Turn Report]",
      `worker: ${receipt.worker}`,
      `state: ${state}`,
      `original direct-steer: ${receipt.instruction}`,
      `first-turn assistant reply: ${reply}`,
      `first-turn tools (${receipt.tools.length}):`,
      tools,
      "Protocol guidance: when the parent's direction remains aligned with this first-turn direction, do NOT re-send a redundant duplicate task_steer; send a new task_steer only when changing direction or adding new requirements.",
    ].join("\n");
  }

  private async deliverDirectSteerReceipt(
    receipt: PendingDirectSteerReceipt,
    state: "entering_next_llm_turn" | "settled_in_first_turn" | "waiting_ask_tool" | "error" | "aborted",
  ): Promise<void> {
    const body = this.formatDirectSteerReceipt(receipt, state);
    const binding = this.store.getWorker(receipt.worker);
    const workerPolicy = binding ? findProfilePolicy(this.topology, binding.profile) : undefined;
    for (const target of receipt.memoTargets) {
      const ancestor = this.store.getWorker(target);
      if (!ancestor || !this.adapters.has(target)) continue;
      const ancestorPolicy = findProfilePolicy(this.topology, ancestor.profile);
      if (workerPolicy?.silentLifecycle === true || ancestorPolicy?.silentLifecycle === true) continue;
      const ancestorState = await this.getAdapterState(target).catch(() => undefined);
      const inFlightAncestor =
        ancestor.status === "waiting_llm" ||
        ancestor.status === "running_tool" ||
        ancestorState?.isStreaming === true;
      if (ancestor.status === "pending_idle" && !ancestorState?.isStreaming) {
        try {
          await this.wakeDormantWithPrompt(target, body);
        } catch {
          this.queuePendingMemo(target, body);
        }
      } else if (inFlightAncestor) {
        try {
          await this.adapters.get(target)!.steer(body);
        } catch {
          this.queuePendingMemo(target, body);
        }
      } else {
        this.queuePendingMemo(target, body);
      }
    }
  }

  private async flushFirstTurnDirectSteerReports(worker: string): Promise<void> {
    const list = this.pendingDirectSteerReceiptsFor(worker);
    if (list.length === 0) return;
    const ready = list.filter(
      (receipt) =>
        receipt.assistantReplyText !== undefined ||
        receipt.stopReason !== undefined,
    );
    if (ready.length === 0) return;
    const remaining = list.filter((receipt) => !ready.includes(receipt));
    this.pendingDirectSteerReceipts.set(worker, remaining);
    for (const receipt of ready) {
      receipt.phase = "awaiting_next_turn";
      await this.deliverDirectSteerReceipt(receipt, "entering_next_llm_turn");
    }
    this.notifyUiChange(true);
  }

  /**
   * Merge an unsettled Direct-Steer receipt into a boundary notice so ancestors receive
   * one combined notification instead of two separate notices milliseconds apart.
   */
  private hasDeliverableDirectSteerTarget(receipt: PendingDirectSteerReceipt): boolean {
    const binding = this.store.getWorker(receipt.worker);
    const workerPolicy = binding ? findProfilePolicy(this.topology, binding.profile) : undefined;
    if (workerPolicy?.silentLifecycle === true) return false;
    return receipt.memoTargets.some((target) => {
      const ancestor = this.store.getWorker(target);
      if (!ancestor || !this.adapters.has(target)) return false;
      const ancestorPolicy = findProfilePolicy(this.topology, ancestor.profile);
      return ancestorPolicy?.silentLifecycle !== true;
    });
  }

  private consumePendingDirectSteerForBoundary(
    worker: string,
    state: "settled_in_first_turn" | "waiting_ask_tool" | "error" | "aborted",
  ): boolean {
    const list = this.pendingDirectSteerReceipts.get(worker);
    if (!list || list.length === 0) return false;
    this.pendingDirectSteerReceipts.delete(worker);
    const deliverable = list.some((receipt) => this.hasDeliverableDirectSteerTarget(receipt));
    if (state !== "aborted" && deliverable) {
      this.suppressedBoundaryDirectSteerNotice.add(worker);
    }
    for (const receipt of list) {
      void this.trackWriteOp(this.deliverDirectSteerReceipt(receipt, state));
    }
    this.notifyUiChange(true);
    return deliverable;
  }

  /**
   * Redirect an in-flight worker without waiting for it to settle, and keep every
   * parent-capable ancestor synchronized through steer queues, immediate wake-up, or pending memos.
   */
  async directSteer(workerName: string, instruction: string): Promise<DirectSteerResult> {
    this.assertSessionWritable("directSteer");
    const trimmed = instruction.trim();
    if (!trimmed) throw new Error("Direct-steer instruction cannot be empty");
    const binding = this.store.getWorker(workerName);
    if (!binding || binding.status === "offline" || !this.adapters.has(workerName)) {
      throw new Error(
        `Cannot direct-steer ${workerName}: worker is offline or not bound. Do not use direct-steer on settled workers.`,
      );
    }
    const profilePolicy = findProfilePolicy(this.topology, binding.profile);
    const allowIdleDirectSteer = profilePolicy?.allowIdleDirectSteer === true;
    const isStoppedWaiting = Boolean(binding.stoppedWaiting);
    const inFlightStatuses = new Set<WorkerStatus>(["waiting_llm", "running_tool", "pending_idle"]);
    if (allowIdleDirectSteer || isStoppedWaiting) inFlightStatuses.add("idle");
    if (!inFlightStatuses.has(binding.status)) {
      const allowedList = allowIdleDirectSteer || isStoppedWaiting
        ? "waiting_llm / running_tool / pending_idle / idle"
        : "waiting_llm / running_tool / pending_idle";
      const deniedList = allowIdleDirectSteer || isStoppedWaiting
        ? "error or waiting_ask_tool"
        : "idle, error, or waiting_ask_tool";
      throw new Error(
        `Cannot direct-steer ${workerName}: status=${binding.status}. Direct-steer is only allowed for in-flight unsettled workers (${allowedList}), never for ${deniedList} workers.`,
      );
    }

    const inFlightPrune = this.physicalPruneInFlight.get(workerName);
    if (inFlightPrune) {
      await inFlightPrune;
    }
    const inFlightRotation = this.rotationInFlight.get(workerName);
    if (inFlightRotation) {
      await inFlightRotation;
    }

    const adapter = this.requireAdapter(workerName);
    const state = await this.getAdapterState(workerName);
    // Re-check after the async state probe: the turn may have settled while we waited.
    const latest = this.store.getWorker(workerName);
    const latestAllowsIdle = allowIdleDirectSteer || Boolean(latest?.stoppedWaiting);
    if (latestAllowsIdle) inFlightStatuses.add("idle");
    else inFlightStatuses.delete("idle");
    if (!latest || latest.status === "offline" || !inFlightStatuses.has(latest.status)) {
      throw new Error(
        `Cannot direct-steer ${workerName}: status=${latest?.status ?? "offline"} changed while checking the session. Direct-steer is only allowed for in-flight unsettled workers.`,
      );
    }
    const dormantTurn =
      (latest.status === "pending_idle" || latest.status === "idle") && !state.isStreaming;
    if (!dormantTurn && !adapter.capabilities.liveSteer) {
      throw new Error(
        `Cannot direct-steer ${workerName}: backend=${adapter.backend} does not support steering a running turn. Wait for settlement or abort the current turn first.`,
      );
    }

    const recentLines = this.recentLinesForSteer(workerName);
    const steerText = `[External Direct-Steer]\n${trimmed}`;
    this.clearInPlaceRetryTimer(workerName);
    this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);

    // Walk every ancestor parent-capable coordinator (direct parent, grandparent, ...).
    const rootActor = this.getRootActor();
    const upward: string[] = [workerName];
    const ancestorBindings: WorkerBinding[] = [];
    let cursor: WorkerBinding | undefined = binding;
    while (cursor?.parent && cursor.parent !== rootActor) {
      const parent = this.store.getWorker(cursor.parent);
      if (!parent) break;
      upward.push(parent.name);
      ancestorBindings.push(parent);
      cursor = parent;
    }
    const memoTargets: string[] = [];
    // silentLifecycle: suppress passive ancestor Direct-Steer Memo sync entirely.
    const silentMemoSuppressed = profilePolicy?.silentLifecycle === true;
    for (let index = 1; !silentMemoSuppressed && index < upward.length; index += 1) {
      const ancestor = ancestorBindings[index - 1]!;
      const ancestorPolicy = findProfilePolicy(this.topology, ancestor.profile);
      if (ancestorPolicy?.silentLifecycle === true) continue;
      const ancestorCanSpawn = Boolean(
        ancestorPolicy?.canSpawnChildren ?? ancestor.capabilityBook?.canSpawnSubworkers,
      );
      if (!ancestorCanSpawn || !this.adapters.has(ancestor.name)) continue;
      memoTargets.push(ancestor.name);
    }

    const at = Date.now();
    const receipt: PendingDirectSteerReceipt = {
      id: `DS-${at.toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`,
      worker: workerName,
      instruction: trimmed,
      at,
      recentLines,
      memoTargets,
      phase: "queued",
      tools: [],
    };
    // Enqueue before dispatch: an early user frame must be able to promote the receipt.
    this.enqueuePendingDirectSteerReceipt(receipt);
    const prevStopped = latest.stoppedWaiting;
    if (prevStopped) {
      this.clearStoppedWaiting(workerName, "direct_steer");
    }
    let delivered = false;
    try {
      if (dormantTurn) {
        // Dormant pending_idle / policy-enabled idle / stopped-waiting worker: wake via generic prompt with drained memos.
        await this.wakeDormantWithPrompt(workerName, steerText);
        delivered = true;
      } else {
        try {
          await adapter.steer(steerText);
          delivered = true;
        } catch (error) {
          if (latest.status !== "pending_idle" && latest.status !== "idle") throw error;
          await this.wakeDormantWithPrompt(workerName, steerText);
          delivered = true;
        }
      }
    } catch (error) {
      if (prevStopped) this.setStoppedWaitingOverlay(workerName, prevStopped);
      const list = this.pendingDirectSteerReceipts.get(workerName);
      if (list) {
        const idx = list.findIndex((item) => item.id === receipt.id);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.pendingDirectSteerReceipts.delete(workerName);
        this.notifyUiChange(true);
      }
      throw error;
    }
    const record: DirectSteerRecord = {
      id: receipt.id,
      worker: workerName,
      instruction: trimmed,
      at,
      recentLines,
      memoTargets,
    };
    this.directSteerRecords.push(record);
    if (this.directSteerRecords.length > 8) this.directSteerRecords.splice(0, this.directSteerRecords.length - 8);
    this.live.appendNotice(
      workerName,
      `↳ direct-steer: ${trimmed.slice(0, 120)}`,
      { activity: `direct-steer (${binding.status})` },
    );
    this.notifyUiChange(true);
    await this.store.appendLedger("direct_steer", {
      worker: workerName,
      instruction: trimmed,
      memoTargets,
      recentLines: recentLines.length,
    });
    return {
      worker: workerName,
      instruction: trimmed,
      at,
      recentLines,
      memoTargets,
      delivered,
    };
  }

  async abort(
    taskId: string,
    options: { reason?: string; caller?: string; skipSubtreeKill?: boolean } = {},
  ): Promise<void> {
    this.assertSessionWritable("abort");
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const queued = this.queuedTaskByWorker.get(task.worker);
    if (queued && queued.record.taskId === taskId) {
      // Dequeue only: never call adapter.abort(), which would kill the housekeeping turn.
      this.queuedTaskByWorker.delete(task.worker);
      const now = Date.now();
      this.store.updateTask(taskId, {
        status: "ABORTED",
        settledAt: now,
        stateUpdatedAt: now,
        ...(options.reason ? { lastError: options.reason } : {}),
      });
      this.live.setActivity(
        task.worker,
        `aborted #${taskId}${options.reason ? `: ${options.reason}` : ""}`,
        taskId,
        true,
      );
      this.notifyUiChange(true);
      const childBinding = this.store.getWorker(task.worker);
      const shouldNotifyParent = !options.caller || options.caller !== childBinding?.parent;
      if (shouldNotifyParent) {
        await this.notifyParent(
          task.worker,
          `[Subworker Aborted] ${task.worker} #${taskId} ABORTED${options.reason ? `: ${options.reason}` : ""}`,
          "abort",
        );
      }
      this.refreshAncestorsAfterSettle(task.worker);
      await this.store.appendLedger("task_aborted", {
        taskId,
        worker: task.worker,
        ...(options.reason ? { reason: options.reason } : {}),
        housekeeping: true,
      });
      return;
    }
    this.clearInPlaceRetryTimer(task.worker);
    this.clearRunningToolTimer(task.worker);
    this.inPlaceErrorRetryAttemptsByWorker.delete(task.worker);
    this.clearStoppedWaiting(task.worker, "task_abort");
    this.pendingAskNoticesByWorker.delete(task.worker);
    this.unpairedAskToolCallIdsByWorker.delete(task.worker);
    this.directSteerWokenPendingIdle.delete(task.worker);
    this.pendingToolsByWorker.set(task.worker, new Map());
    this.activeToolsByWorker.delete(task.worker);
    this.errorStreakByWorker.delete(task.worker);
    this.retryStreakByWorker.delete(task.worker);
    this.quotaHaltedByWorker.delete(task.worker);
    this.suppressedBoundaryDirectSteerNotice.delete(task.worker);
    const directSteerMerged = this.consumePendingDirectSteerForBoundary(task.worker, "aborted");

    const childBindingForAbort = this.store.getWorker(task.worker);
    const isOffline = !childBindingForAbort || childBindingForAbort.status === "offline" || !this.adapters.has(task.worker);
    if (isOffline && !TERMINAL_STATUSES.has(task.status)) {
      const now = Date.now();
      this.store.updateTask(taskId, {
        status: "ABORTED",
        settledAt: now,
        stateUpdatedAt: now,
        workerState: "offline",
        ...(options.reason ? { lastError: options.reason } : {}),
      });
      if (this.activeTaskByWorker.get(task.worker) === taskId) {
        this.activeTaskByWorker.delete(task.worker);
      }
      this.live.setActivity(
        task.worker,
        `aborted #${taskId} (offline)${options.reason ? `: ${options.reason}` : ""}`,
        taskId,
        true,
      );
      this.notifyUiChange(true);

      const shouldNotifyParent = !options.caller || options.caller !== childBindingForAbort?.parent;
      let routed = directSteerMerged;
      const abortNoticeText = `[Subworker Aborted] ${task.worker} #${taskId} ABORTED${options.reason ? `: ${options.reason}` : ""}`;
      if (shouldNotifyParent && !directSteerMerged) {
        routed = await this.notifyParent(task.worker, abortNoticeText, "abort");
      }
      this.refreshAncestorsAfterSettle(task.worker);
      this.reconcilePendingIdleTree();
      await this.store.appendLedger("task_aborted", {
        taskId,
        worker: task.worker,
        ...(options.reason ? { reason: options.reason } : {}),
      });
      if (shouldNotifyParent && !routed) {
        await this.options.onTaskAborted?.({
          taskId,
          worker: task.worker,
          reason: options.reason,
          routedToParent: false,
        });
      }
      return;
    }

    const adapter = this.requireAdapter(task.worker);
    // Only arm the suppression flag when there is an in-flight stream to interrupt.
    // A non-streaming adapter cannot emit an abort-driven error/settlement, so an
    // armed flag would wrongly swallow the next task's agent_settled.
    let wasStreaming = false;
    try {
      wasStreaming = (await this.getAdapterState(task.worker)).isStreaming === true;
    } catch {
      wasStreaming = false;
    }
    if (wasStreaming) this.explicitAbortPending.add(task.worker);
    this.bumpTurnGeneration(task.worker);
    this.degenerationReplayAttemptsByTask.delete(this.degenerationTaskKey(task.worker, taskId));
    try {
      for (const ask of this.pendingAsksFor(task.worker)) {
        try {
          await adapter.respondToUi(ask.requestId, { cancelled: true });
        } catch {
          // Best-effort: the run is being aborted anyway.
        }
        this.pendingAsks.delete(ask.requestId);
      }
      const abortBinding = this.store.getWorker(task.worker);
      const workerPid = adapter.getPid?.();
      if (
        !options.skipSubtreeKill &&
        workerPid &&
        workerPid !== process.pid &&
        abortBinding &&
        this.isPiRpcWorker(abortBinding.backend) &&
        (process.platform === "win32" || Boolean(this.options.killToolSubtree))
      ) {
        // Terminate descendant tool processes BEFORE adapter.abort() so MSYS2
        // grandchildren (e.g. find.exe) do not outlive bash.exe and pin stdout pipes.
        await this.killWorkerToolSubtree(task.worker, workerPid);
      }
      await adapter.abort();
    } finally {
      // abort() on a non-streaming turn cannot produce a stale settlement; clear
      // immediately so no later healthy turn is suppressed.
      if (!wasStreaming) this.explicitAbortPending.delete(task.worker);
    }
    const now = Date.now();
    this.store.updateTask(taskId, {
      status: "ABORTED",
      settledAt: now,
      stateUpdatedAt: now,
      ...(options.reason ? { lastError: options.reason } : {}),
    });
    this.store.updateWorker(task.worker, {
      status: "idle",
      lastError: undefined,
      ...this.workTimerTransitionPatch(task.worker, undefined, "idle", now),
      stateUpdatedAt: now,
    });
    if (this.activeTaskByWorker.get(task.worker) === taskId) {
      this.activeTaskByWorker.delete(task.worker);
    }
    this.live.setActivity(
      task.worker,
      `aborted #${taskId}${options.reason ? `: ${options.reason}` : ""}`,
      taskId,
      true,
    );
    if (options.reason) {
      this.live.appendNotice(task.worker, `✗ Task #${taskId} aborted: ${options.reason}`, {
        taskId,
        clearRunTimer: true,
      });
    }
    this.notifyUiChange(true);

    const childBinding = this.store.getWorker(task.worker);
    const shouldNotifyParent =
      !options.caller ||
      options.caller !== childBinding?.parent;
    const abortNoticeText = `[Subworker Aborted] ${task.worker} #${taskId} ABORTED${options.reason ? `: ${options.reason}` : ""}`;
    let routed = directSteerMerged;
    if (shouldNotifyParent && !directSteerMerged) {
      routed = await this.notifyParent(task.worker, abortNoticeText, "abort");
    }

    this.refreshAncestorsAfterSettle(task.worker);
    await this.store.appendLedger("task_aborted", {
      taskId,
      worker: task.worker,
      ...(options.reason ? { reason: options.reason } : {}),
    });
    this.syncLeafIdleSuspendTimer(task.worker);
    if (shouldNotifyParent && !routed) {
      await this.options.onTaskAborted?.({
        taskId,
        worker: task.worker,
        reason: options.reason,
        routedToParent: false,
      });
    }
  }

  async history(
    worker: string,
    query: WorkerHistoryQuery = {},
  ): Promise<WorkerHistoryEntry[]> {
    let binding = this.store.getWorker(worker);
    // Grace-window discarded workers may already be stripped from store.workers;
    // resolve their session file from the persistent discard ledger for offline
    // read-only history inspection.
    if (!binding) {
      const ledgerEntry = this.getDiscardLedger()[worker];
      if (ledgerEntry?.sessionFile) {
        binding = {
          name: worker,
          cwd: "",
          cliPath: "",
          profileDir: "",
          tools: [],
          backend: ledgerEntry.backend,
          profile: ledgerEntry.profile,
          sessionFile: ledgerEntry.sessionFile,
          status: "offline",
          lifecycle: "discarded",
          children: [],
          boundAt: ledgerEntry.discardedAt,
          lastSeen: ledgerEntry.discardedAt,
          stateUpdatedAt: ledgerEntry.discardedAt,
        } as WorkerBinding;
      }
    }
    if (!binding) throw new Error(`Worker is not bound: ${worker}`);
    const adapter = this.adapters.get(worker);
    if (adapter?.getHistory) {
      try {
        return await adapter.getHistory(query);
      } catch {
        // Fall back to the persisted session file when the live RPC query is unavailable.
      }
    }
    if (!binding.sessionFile) return [];
    const entries: WorkerHistoryEntry[] = [];
    let index = 0;
    await forEachJsonlLine(binding.sessionFile, (trimmed) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const message = isRecord(parsed.message) ? parsed.message : parsed;
      if (!message.role) return;
      const entry = historyEntryFromMessage(message, index, {
        ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
        timestamp: parsed.timestamp ?? message.timestamp,
        source: "file",
      });
      index += 1;
      if (entry) entries.push(entry);
    });
    return filterHistoryEntries(correlateToolResults(entries), query);
  }

  async getWorkerHistorySlice(
    target: string,
    query: WorkerHistoryQuery = {},
  ): Promise<WorkerHistoryResult> {
    const raw = await this.history(target, query);
    const meta = raw as unknown as Partial<WorkerHistoryResult>;
    const entries = Array.isArray(raw) ? [...raw] : (meta.entries ?? []);
    return {
      entries,
      totalCount: meta.totalCount ?? entries.length,
      matchedCount: meta.matchedCount ?? entries.length,
      hasMore: Boolean(meta.hasMore),
      truncated: Boolean(meta.truncated),
      ...(meta.budgetChars !== undefined ? { budgetChars: meta.budgetChars } : {}),
      ...(meta.omittedEntryCount !== undefined ? { omittedEntryCount: meta.omittedEntryCount } : {}),
    };
  }

  /** Wall-clock timestamp projected onto this process's active (unpaused) clock. */
  private activeAnchorFor(wallTs: number): number {
    return wallTs - this.getPausedOffsetMs(wallTs);
  }

  private statusEnteredActiveAt(worker: string, wallTs: number): number {
    const cached = this.statusEnteredActiveAtByWorker.get(worker);
    if (cached && cached.wallTs === wallTs) return cached.activeAt;
    const activeAt = this.activeAnchorFor(wallTs);
    this.statusEnteredActiveAtByWorker.set(worker, { wallTs, activeAt });
    return activeAt;
  }

  private lastLlmReplyActiveAt(worker: string, wallTs: number): number {
    const cached = this.lastLlmReplyActiveAtByWorker.get(worker);
    if (cached && cached.wallTs === wallTs) return cached.activeAt;
    const activeAt = this.activeAnchorFor(wallTs);
    this.lastLlmReplyActiveAtByWorker.set(worker, { wallTs, activeAt });
    return activeAt;
  }

  private activeToolStartedActiveAtFor(tool: WorkerHealthActiveTool): number {
    let activeAt = this.activeToolStartedActiveAt.get(tool);
    if (activeAt === undefined) {
      activeAt = this.activeAnchorFor(tool.startedAt);
      this.activeToolStartedActiveAt.set(tool, activeAt);
    }
    return activeAt;
  }

  /** Eagerly anchor wall-clock timestamps at their write site (before any later freeze). */
  private noteStatusEnteredActiveAt(worker: string, wallTs: number): void {
    this.statusEnteredActiveAtByWorker.set(worker, { wallTs, activeAt: this.activeAnchorFor(wallTs) });
  }

  private noteLastLlmReplyActiveAt(worker: string, wallTs: number): void {
    this.lastLlmReplyActiveAtByWorker.set(worker, { wallTs, activeAt: this.activeAnchorFor(wallTs) });
  }

  private noteActiveToolStartedActiveAt(tool: WorkerHealthActiveTool, wallTs: number): void {
    this.activeToolStartedActiveAt.set(tool, this.activeAnchorFor(wallTs));
  }

  getWorkersHealthSnapshot(): WorkerHealthSnapshot[] {
    const wallNow = this.nowMs();
    const activeNow = this.activeNow();
    return this.store.listWorkers().map((binding) => {
      const name = binding.name;
      const adapter = this.adapters.get(name);
      const pid = adapter?.getPid?.();
      const activeMap = this.activeToolsByWorker.get(name);
      const activeToolCount = activeMap?.size ?? 0;
      let oldestActiveTool: WorkerHealthActiveTool | undefined;
      if (activeMap && activeMap.size > 0) {
        for (const tool of activeMap.values()) {
          if (!oldestActiveTool || tool.startedAt < oldestActiveTool.startedAt) {
            oldestActiveTool = tool;
          }
        }
      }
      const contextUsage = this.getEffectiveContextUsage(name);
      const liveSnap = this.live.getSnapshot(name, 0, { workerStatus: binding.status });
      const lastLlmReplyAt = binding.lastLlmReplyAt ?? liveSnap.lastLlmReplyAt;
      const statusEnteredAt = binding.statusEnteredAt;
      const statusDwellMs =
        statusEnteredAt !== undefined
          ? Math.max(0, activeNow - this.statusEnteredActiveAt(name, statusEnteredAt))
          : undefined;
      const streamSilenceMs = liveSnap.silenceMs;
      // P1-1: binding.lastLlmReplyAt is unshifted wall time; liveSnap.lastLlmReplyAt
      // was already shifted by shiftTimers(). Never feed both bases into one cache.
      const replyDeltaMs =
        binding.lastLlmReplyAt !== undefined
          ? Math.max(0, activeNow - this.lastLlmReplyActiveAt(name, binding.lastLlmReplyAt))
          : liveSnap.lastLlmReplyAt !== undefined
            ? Math.max(0, wallNow - (liveSnap.ongoingPausedMs ?? 0) - liveSnap.lastLlmReplyAt)
            : undefined;
      const resident = Boolean(this.isResidentProfile(binding.profile));
      const haltMarker = this.quotaHaltedByWorker.get(name);
      this.hasLiveBgJobs(name);
      const liveBgJobCount = this.getActiveBgJobs(name).filter((job) => !job.detach).length;
      const waitingAskCount = this.pendingAsksFor(name).length;
      const hasNonTerminalTasks = this.store
        .listTasks()
        .some((task) => task.worker === name && !TERMINAL_STATUSES.has(task.status));
      const activeExecutionCount =
        (EXECUTING_STREAM_STATUSES.has(binding.status) ? 1 : 0) + activeToolCount;

      return {
        name,
        ...(binding.profile ? { profile: binding.profile } : {}),
        ...(binding.backend ? { backend: binding.backend } : {}),
        ...(binding.parent ? { parent: binding.parent } : {}),
        status: binding.status,
        ...(binding.lifecycle ? { lifecycle: binding.lifecycle } : {}),
        ...(binding.model ? { model: binding.model } : {}),
        ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
        resident,
        ...(statusEnteredAt !== undefined ? { statusEnteredAt } : {}),
        ...(statusDwellMs !== undefined ? { statusDwellMs } : {}),
        activeToolCount,
        ...(oldestActiveTool
          ? {
              oldestActiveTool: {
                ...oldestActiveTool,
                dwellMs: Math.max(0, activeNow - this.activeToolStartedActiveAtFor(oldestActiveTool)),
              },
            }
          : {}),
        ...(contextUsage?.usedTokens !== undefined ? { contextTokens: contextUsage.usedTokens } : {}),
        ...(contextUsage?.contextWindow !== undefined ? { contextWindow: contextUsage.contextWindow } : {}),
        ...(contextUsage?.percent !== undefined ? { contextPct: contextUsage.percent } : {}),
        ...(liveSnap.lastDeltaAt !== undefined ? { lastDeltaAt: liveSnap.lastDeltaAt } : {}),
        ...(streamSilenceMs !== undefined ? { streamSilenceMs } : {}),
        ...(lastLlmReplyAt !== undefined ? { lastLlmReplyAt } : {}),
        ...(replyDeltaMs !== undefined ? { replyDeltaMs } : {}),
        errorStreak: this.errorStreakByWorker.get(name) ?? 0,
        retryStreak: this.retryStreakByWorker.get(name) ?? 0,
        ...(pid !== undefined ? { pid } : {}),
        ...(haltMarker !== undefined ? { quotaHalted: true, haltMarker } : {}),
        ...(binding.lastError ? { lastError: binding.lastError } : {}),
        ...(binding.capabilityBook?.selfCompaction !== undefined
          ? { selfCompaction: binding.capabilityBook.selfCompaction }
          : {}),
        hasNonTerminalTasks,
        activeExecutionCount,
        liveBgJobCount,
        waitingAskCount,
        quotaHaltedCount: this.quotaHaltedByWorker.size,
        ...(binding.stoppedWaiting ? { stoppedWaiting: true } : {}),
      };
    });
  }

  async switchWorkerModel(
    target: string,
    model?: string,
    options?: {
      thinkingLevel?: string;
      reason?: string;
      interrupt?: boolean;
      recover?: boolean;
    },
  ): Promise<WorkerModelStatus & { note?: string }> {
    this.assertSessionWritable("switchWorkerModel");
    const binding = this.store.getWorker(target);
    if (!binding) {
      throw new Error(`Worker is not bound: ${target}`);
    }
    // Automated model switching must never bypass a quota-exhaustion halt,
    // even when the caller supplies an explicit target model.
    if (this.quotaHaltedByWorker.has(target)) {
      throw new Error(
        `Automatic model switch rejected: worker "${target}" is quota-halted.`,
      );
    }
    const adapter = this.adapters.get(target);
    if (
      binding.backend === "agy-cli" ||
      !this.isPiRpcWorker(binding.backend) ||
      (adapter && !adapter.setModel)
    ) {
      throw new Error(
        `Worker "${target}" (backend=${binding.backend}) does not support setModel/model switching.`,
      );
    }
    let targetModel = model?.trim();
    if (!targetModel) {
      if (!options?.recover) {
        throw new Error("Provide a target model, or set recover: true for automatic fallback.");
      }
      const currentModel = binding.model;
      const chain = this.modelPriority.getPriorityChain(binding.profile);
      if (!chain || chain.length === 0) {
        throw new Error(`No model priority chain configured for profile "${binding.profile}".`);
      }
      let candidate: string | undefined;
      const curIdx = currentModel
        ? chain.findIndex((m) => modelsMatch(m, currentModel, this.modelPriority.normalizeModelId))
        : -1;
      if (curIdx >= 0) {
        for (let i = curIdx + 1; i < chain.length; i++) {
          if (!this.modelPriority.isModelInCooldown(chain[i]!)) {
            candidate = chain[i];
            break;
          }
        }
      }
      if (!candidate) {
        for (const m of chain) {
          if (
            !modelsMatch(m, currentModel, this.modelPriority.normalizeModelId) &&
            !this.modelPriority.isModelInCooldown(m)
          ) {
            candidate = m;
            break;
          }
        }
      }
      if (!candidate) {
        throw new Error(
          `No healthy fallback model available for profile "${binding.profile}". All models in chain are in cooldown or unavailable.`,
        );
      }
      if (currentModel) {
        this.modelPriority.recordManualFallback(
          currentModel,
          candidate,
          options?.reason ?? "automatic recovery fallback",
          undefined,
          {
            profile: binding.profile,
            catalog: this.modelCatalogByWorker.get(target),
            backend: binding.backend,
            workerName: target,
          },
        );
      }
      targetModel = candidate;
    }

    const thinkingLevel = options?.thinkingLevel as WorkerThinkingLevel | undefined;
    return this.setWorkerModel(target, {
      model: targetModel,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(options?.reason ? { reason: options.reason } : {}),
      ...(options?.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
      ...(options?.recover !== undefined ? { recover: options.recover } : {}),
    });
  }

  async probeWorkerProcessActivity(target: string): Promise<WorkerProcessActivitySnapshot> {
    const binding = this.store.getWorker(target);
    const adapter = this.adapters.get(target);
    const pid = adapter?.getPid?.();
    if (!pid) {
      return {
        worker: target,
        backend: binding?.backend,
        alive: false,
        childPids: [],
        cpuTimeMs: 0,
        ioBytes: 0,
        probeOk: false,
        detail: "No active process PID found for worker.",
      };
    }
    const sample = await sampleProcessTree(pid);
    return {
      worker: target,
      backend: binding?.backend,
      pid,
      alive: sample.alive,
      childPids: sample.childPids,
      cpuTimeMs: sample.cpuTimeMs,
      ioBytes: sample.ioBytes,
      ...(sample.probeOk !== undefined ? { probeOk: sample.probeOk } : {}),
      ...(sample.detail ? { detail: sample.detail } : {}),
    };
  }

  async verifyWorkers(
    name?: string,
    options?: { recordInspection?: boolean; tailLines?: number; suppressErrorReport?: boolean },
  ): Promise<WorkerVerificationResult[]> {
    const workerNames = name ? [name] : this.store.listWorkers().map((worker) => worker.name);
    // P2-15: frozen verification returns a read-only view of bound workers so
    // /delegation status still shows every node and the active freeze state.
    if (this.isPaused()) {
      const results: WorkerVerificationResult[] = [];
      for (const workerName of workerNames) {
        if (!this.isPaused()) break;
        const binding = this.store.getWorker(workerName);
        if (!binding) continue;
        const tasks = this.store
          .listTasks()
          .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status))
          .map((task) => ({
            taskId: task.taskId,
            status: task.status,
            workerState: task.workerState,
            stateUpdatedAt: task.stateUpdatedAt,
          }));
        results.push({
          worker: workerName,
          previousStatus: binding.status,
          status: binding.status,
          ...(binding.lifecycle ? { lifecycle: binding.lifecycle } : {}),
          rpcStatus: `❄ frozen+${binding.status}`,
          ...(binding.model ? { model: binding.model } : {}),
          ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
          ...(binding.messageCount !== undefined ? { messageCount: binding.messageCount } : {}),
          ...(binding.contextUsage ? { contextUsage: binding.contextUsage } : {}),
          ...(binding.lastError ? { lastError: binding.lastError } : {}),
          reconciled: false,
          changedSinceLastCheck: false,
          changeSummary: "frozen (no RPC probe)",
          cwd: binding.cwd,
          stateUpdatedAt: binding.stateUpdatedAt,
          activeTasks: tasks,
          recentLines: [],
        });
      }
      return results;
    }
    const results: WorkerVerificationResult[] = [];
    const timeoutMs = this.options.probeTimeoutMs ?? 3_000;
    const tailLimit = options?.tailLines ?? 6;
    const recordInspection = options?.recordInspection === true;

    for (const workerName of workerNames) {
      // A1 / P2-15: recheck on every iteration; a freeze mid-loop stops probing immediately.
      if (this.isPaused()) break;
      // Controlled teardown / reload: never probe, never write [crashed], never overwrite suspendReason.
      if (this.isControlledStopping(workerName)) continue;
      let binding = this.store.getWorker(workerName);
      if (!binding) continue;

      const previousStatus = binding.status;
      let rpcStatus = "disconnected";
      let messageCount: number | undefined;
      let reconciled = false;
      let driftReason: string | undefined;
      const adapter = this.adapters.get(workerName);

      if (!adapter) {
        const driftedOffline = binding.status !== "offline" && binding.status !== "error";
        const crashedDrift =
          binding.lifecycle !== "discarded" &&
          binding.lifecycle !== "suspended" &&
          (driftedOffline || binding.status === "error");
        const alreadyReportedCrash = this.verificationReportedCrashWorkers.has(workerName);
        if (driftedOffline || crashedDrift) {
          const now = Date.now();
          const patch: Partial<WorkerBinding> = { stateUpdatedAt: now };
          if (driftedOffline || binding.status === "error") patch.status = "offline";
          if (crashedDrift) {
            patch.lifecycle = "suspended";
            patch.offlineReason = "crashed";
            patch.discardedAt = undefined;
          }
          binding = this.store.updateWorker(workerName, patch) ?? binding;
          this.clearInPlaceRetryTimer(workerName);
          const crashedTaskId = this.activeTaskByWorker.get(workerName);
          this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
          this.activeTaskByWorker.delete(workerName);
          this.live.setActivity(workerName, "offline (no live runtime process)", undefined, true);
          reconciled = true;
          driftReason = `${previousStatus} -> offline (no live runtime process)${crashedDrift ? " [crashed]" : ""}`;
          if (crashedDrift && !alreadyReportedCrash && !options?.suppressErrorReport) {
            this.reportVerificationError(
              workerName,
              `Worker ${workerName} runtime process disappeared (${driftReason})`,
              crashedTaskId,
            );
            if (this.isResidentProfile(workerName)) {
              this.handleResidentCrash(workerName);
            }
          }
        }
      } else {
        try {
          const state = await withTimeout(
            adapter.getState(),
            timeoutMs,
            `RPC getState timeout for ${workerName}`,
          );
          const pendingToolCount = this.pendingToolsByWorker.get(workerName)?.size ?? 0;
          const askCount = this.pendingAsksFor(workerName).length;
          const bgJobs = this.activeBgJobsByWorker.get(workerName) ?? [];
          const retryingInPlace = this.inPlaceRetryTimers.has(workerName);
          const observedStatus: WorkerStatus =
            askCount > 0
              ? "waiting_ask_tool"
              : state.isStreaming || state.isCompacting || retryingInPlace
                ? pendingToolCount > 0
                  ? "running_tool"
                  : "waiting_llm"
                : this.ownsActiveTask(workerName) && (this.getBlockingBgJobs(workerName).length > 0 || this.subtreeHasPending(workerName))
                  ? "pending_idle"
                  : "idle";
          messageCount = typeof state.messageCount === "number" ? state.messageCount : undefined;
          rpcStatus = [
            observedStatus,
            ...(!adapter.capabilities.persistentProcess ? ["on-demand"] : []),
            ...(state.isCompacting ? ["compacting"] : []),
            ...(state.pendingMessageCount > 0 ? [`queued(${state.pendingMessageCount})`] : []),
            ...(messageCount !== undefined ? [`msgs=${messageCount}`] : []),
          ].join("+");

          const liveModel = formatRpcModel(state.model) ?? binding.model;
          const liveThinking =
            (state.thinkingLevel as WorkerThinkingLevel | undefined) ?? binding.thinkingLevel;
          const liveContextWindow = this.resolveContextWindow(workerName, state.model, liveModel);

          if (
            (state.sessionFile && state.sessionFile !== binding.sessionFile) ||
            liveModel !== binding.model ||
            liveThinking !== binding.thinkingLevel ||
            (messageCount !== undefined && messageCount !== binding.messageCount)
          ) {
            binding =
              this.store.updateWorker(workerName, {
                sessionFile: state.sessionFile ?? binding.sessionFile,
                model: liveModel,
                thinkingLevel: liveThinking,
                ...(messageCount !== undefined ? { messageCount } : {}),
                stateUpdatedAt: binding.stateUpdatedAt,
              }) ?? binding;
          }

          const activeTasks = this.store
            .listTasks()
            .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status));

          const stderrText = adapter.getStderr?.();
          if (stderrText) this.live.ingestStderr(workerName, stderrText, activeTasks[0]?.taskId);

          let latestText = this.lastAssistantText.get(workerName) ?? "";
          let transcriptTurnError: string | undefined;
          if (adapter.getMessages) {
            const messages = await withTimeout(
              adapter.getMessages(),
              timeoutMs,
              `RPC getMessages timeout for ${workerName}`,
            );
            this.live.syncFromMessages(workerName, messages, activeTasks[0]?.taskId);
            const inspected = findLatestTurnAssistant(messages);
            if (inspected.text) {
              latestText = inspected.text;
              this.lastAssistantText.set(workerName, latestText);
            }
            // A model switch / successful retry heals only errors that predate the
            // anchor. Strictly compare the inspected timestamp: an error newer than
            // the heal is real and must never be wiped back to idle.
            const healedAt = this.healedErrorAnchorByWorker.get(workerName) ?? 0;
            const inspectedAt = inspected.timestamp ?? 0;
            const errorPredatesHeal = healedAt > 0 && inspectedAt > 0 && inspectedAt <= healedAt;
            if (!retryingInPlace && inspected.error && !errorPredatesHeal) {
              transcriptTurnError = inspected.error;
              this.lastErrorByWorker.set(workerName, inspected.error);
            } else if (inspected.stopReason === "stop" || inspected.stopReason === "toolUse") {
              this.lastErrorByWorker.delete(workerName);
            }
            // When errorPredatesHeal is true, leave lastErrorByWorker untouched: a
            // newer markError (which clears the anchor) must survive verification.

            const foldTs = this.lastFoldOrCompactionAt.get(workerName) ?? 0;
            let realTokens: number | undefined;
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i];
              if (!isRecord(msg) || msg.role !== "assistant") continue;
              const msgTs = toTimestamp(msg.timestamp) ?? 0;
              if (foldTs > 0 && msgTs < foldTs) break;
              const tokens = extractUsageTokens(msg);
              if (tokens !== undefined) {
                realTokens = tokens;
                break;
              }
            }
            if (realTokens !== undefined) {
              this.recordContextUsage(
                workerName,
                buildContextUsage(realTokens, liveContextWindow, false),
                true,
              );
            } else if (messages.length > 0) {
              const existingUsage = this.getEffectiveContextUsage(workerName);
              const preserveFoldedEstimate =
                foldTs > 0 && existingUsage?.estimated === true && existingUsage.updatedAt >= foldTs;
              if (!preserveFoldedEstimate && (!existingUsage || existingUsage.estimated)) {
                const estTokens = estimateTokensFromMessages(messages);
                if (estTokens > 0) {
                  this.recordContextUsage(
                    workerName,
                    buildContextUsage(estTokens, liveContextWindow, true),
                    true,
                  );
                }
              }
            }
          }
          if (!latestText && !state.isStreaming) {
            latestText =
              (await withTimeout(
                adapter.getLastAssistantText(),
                timeoutMs,
                `RPC getLastAssistantText timeout for ${workerName}`,
              )) ?? "";
            if (latestText) {
              this.lastAssistantText.set(workerName, latestText);
              this.live.seedFromAssistantText(workerName, latestText, activeTasks[0]?.taskId);
            }
          }

          const observedError = retryingInPlace
            ? undefined
            : (transcriptTurnError ?? this.lastErrorByWorker.get(workerName));
          const targetStatus: WorkerStatus = observedError ? "error" : observedStatus;
          const now = Date.now();
          if (targetStatus !== binding.status || observedError !== binding.lastError) {
            binding =
              this.store.updateWorker(workerName, {
                status: targetStatus,
                ...(observedError ? { lastError: observedError } : {}),
                ...this.workTimerTransitionPatch(workerName, binding.status, targetStatus, now),
                stateUpdatedAt: now,
              }) ?? binding;
            reconciled = previousStatus !== targetStatus;
            driftReason = `${previousStatus} -> ${targetStatus} (${rpcStatus})`;
            if (observedError) {
              this.live.setActivity(workerName, `Error: ${observedError}`, activeTasks[0]?.taskId, true);
            }
          }

          if (targetStatus === "running_tool" || targetStatus === "waiting_llm") {
            for (const task of activeTasks) {
              this.activeTaskByWorker.set(workerName, task.taskId);
              const workerState: TaskWorkerState = targetStatus;
              if (task.status !== "RUNNING" || task.workerState !== workerState) {
                this.store.updateTask(task.taskId, {
                  status: "RUNNING",
                  workerState,
                  stateUpdatedAt: now,
                });
                reconciled = true;
                driftReason ??= `task #${task.taskId} -> ${targetStatus}`;
              }
            }
          } else if (targetStatus === "pending_idle" || targetStatus === "waiting_ask_tool") {
            for (const task of activeTasks) {
              if (TERMINAL_STATUSES.has(task.status)) continue;
              if (task.workerState !== targetStatus) {
                this.store.updateTask(task.taskId, {
                  workerState: targetStatus,
                  ...(targetStatus === "pending_idle" ? { pendingJobs: bgJobs } : {}),
                  stateUpdatedAt: now,
                });
                reconciled = true;
                driftReason ??= `task #${task.taskId} -> ${targetStatus}`;
              }
            }
          }
        } catch (error) {
          if (this.isControlledStopping(workerName)) continue;
          const msg = error instanceof Error ? error.message : String(error);
          rpcStatus = `unreachable (${msg})`;
          const stderrText = adapter.getStderr?.();
          if (stderrText) this.live.ingestStderr(workerName, stderrText);
          this.unsubscribers.get(workerName)?.();
          this.unsubscribers.delete(workerName);
          this.adapters.delete(workerName);
          this.verificationReportedCrashWorkers.add(workerName);
          const now = Date.now();
          binding =
            this.store.updateWorker(workerName, {
              status: "error",
              lastError: msg,
              ...this.workTimerTransitionPatch(workerName, binding.status, "error", now),
              stateUpdatedAt: now,
            }) ?? binding;
          this.live.appendNotice(workerName, `✗ RPC error: ${msg}`, {
            activity: `RPC error: ${msg}`,
            clearRunTimer: true,
          });
          reconciled = previousStatus !== "error";
          driftReason = `${previousStatus} -> error (${msg})`;
          this.reportVerificationError(workerName, msg, this.activeTaskByWorker.get(workerName));
        }
      }

      const finalBinding = this.store.getWorker(workerName) ?? binding;
      const currentActiveTasks = this.store
        .listTasks()
        .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status))
        .map((task) => ({
          taskId: task.taskId,
          status: task.status,
          workerState: task.workerState,
          stateUpdatedAt: task.stateUpdatedAt,
        }));
      const liveSnap = this.live.getSnapshot(workerName, tailLimit, {
        workerStatus: finalBinding.status,
      });
      const tailSignature = liveSnap.lines.join("\n");
      const now = Date.now();

      const prevCheck = this.lastInspectionByWorker.get(workerName);
      let changedSinceLastCheck = true;
      let changeSummary = "initial check";

      if (prevCheck) {
        const elapsedSec = Math.max(0, Math.round((now - prevCheck.checkedAt) / 1000));
        const diffs: string[] = [];
        if (prevCheck.status !== finalBinding.status) diffs.push(`status ${prevCheck.status}->${finalBinding.status}`);
        if (prevCheck.rpcStatus !== rpcStatus) diffs.push(`rpc ${prevCheck.rpcStatus}->${rpcStatus}`);
        if (prevCheck.model !== finalBinding.model && finalBinding.model) {
          diffs.push(`model ${prevCheck.model ?? "default"}->${finalBinding.model}`);
        }
        if (
          messageCount !== undefined &&
          prevCheck.messageCount !== undefined &&
          messageCount !== prevCheck.messageCount
        ) {
          const delta = messageCount - prevCheck.messageCount;
          diffs.push(`${delta > 0 ? "+" : ""}${delta} msg(s)`);
        }
        if (prevCheck.tailSignature !== tailSignature) diffs.push("new TUI output");

        if (diffs.length === 0) {
          changedSinceLastCheck = false;
          changeSummary = `unchanged (${elapsedSec}s since last check)`;
        } else {
          changedSinceLastCheck = true;
          changeSummary = `changed: ${diffs.join(", ")} (${elapsedSec}s since last check)`;
        }
      }

      if (recordInspection) {
        this.lastInspectionByWorker.set(workerName, {
          checkedAt: now,
          status: finalBinding.status,
          rpcStatus,
          model: finalBinding.model,
          thinkingLevel: finalBinding.thinkingLevel,
          messageCount,
          tailSignature,
          stateUpdatedAt: finalBinding.stateUpdatedAt,
        });
      }

      results.push({
        worker: workerName,
        previousStatus,
        status: finalBinding.status,
        lifecycle: finalBinding.lifecycle,
        rpcStatus,
        model: finalBinding.model,
        thinkingLevel: finalBinding.thinkingLevel,
        messageCount,
        contextUsage: this.getEffectiveContextUsage(workerName),
        lastError: finalBinding.lastError,
        reconciled,
        driftReason,
        changedSinceLastCheck,
        changeSummary,
        cwd: finalBinding.cwd,
        stateUpdatedAt: finalBinding.stateUpdatedAt,
        activeTasks: currentActiveTasks,
        recentLines: liveSnap.lines,
        ...(liveSnap.silenceWarning ? { silenceWarning: liveSnap.silenceWarning } : {}),
      });
    }

    this.notifyUiChange(true);
    for (const workerName of workerNames) {
      this.syncLeafIdleSuspendTimer(workerName);
    }
    return results;
  }

  async status(
    name?: string,
    options: { caller?: string } = {},
  ): Promise<string[]> {
    const rootActor = this.getRootActor();
    const caller = options.caller ?? rootActor;
    if (name && !this.store.getWorker(name)) {
      return [`${name}: not bound. Use worker_bind to create it.`];
    }
    if (
      name &&
      caller !== rootActor &&
      !canObserve(caller, name, this.store.listWorkers(), this.topology)
    ) {
      throw new IpcForbiddenError(`${caller} cannot observe ${name}`);
    }

    const verified = await this.verifyWorkers(name, {
      recordInspection: true,
      tailLines: 6,
    });
    const summary = this.getStatusSummary();
    const updated = formatStatusTimestamp(summary.latestUpdatedAt);
    const summaryLine = `summary: workers=${summary.totalWorkers} | active=${summary.active} | pending-idle=${summary.pendingIdle} | idle=${summary.completeIdle}${summary.offline > 0 ? ` | offline=${summary.offline}` : ""}${summary.error > 0 ? ` | error=${summary.error}` : ""} | lastUpdated=${updated}`;

    const cooldownLines = formatCooldownStatusLines(this.modelPriority.getCooldownStatus());
    if (verified.length === 0) {
      return [
        summaryLine,
        ...cooldownLines,
        "No workers bound. Use /delegation bind ... or worker_bind to create one.",
      ];
    }

    const lines: string[] = [summaryLine, ...cooldownLines];
    const visibleWorkers =
      caller === rootActor
        ? this.store.listWorkers()
        : this.store
            .listWorkers()
            .filter((worker) => canObserve(caller, worker.name, this.store.listWorkers(), this.topology));
    const ordered = topologicalOrder(visibleWorkers);
    const prefixByWorker = new Map(
      this.getPanelEntries(0).map((entry) => [entry.binding.name, entry.treePrefix ?? ""]),
    );
    const byName = new Map(verified.map((item) => [item.worker, item]));
    for (const orderedWorker of ordered) {
      const item = byName.get(orderedWorker.name);
      if (!item) continue;
      const tasks = item.activeTasks.map((task) => {
        const ts = task.stateUpdatedAt ? formatStatusTimestamp(task.stateUpdatedAt) : "unknown";
        return task.workerState ? `${task.taskId}:${task.workerState}@${ts}` : `${task.taskId}:${task.status}@${ts}`;
      });
      const verifyTag = item.reconciled ? `reconciled(${item.driftReason})` : "verified(ok)";
      const baseModelLabel = item.model
        ? `${item.model}${item.thinkingLevel ? `:${item.thinkingLevel}` : ""}`
        : "default";
      const modelLabel = orderedWorker.fallbackFrom
        ? `${baseModelLabel}(fallback-from=${orderedWorker.fallbackFrom})`
        : baseModelLabel;
      const capPart = orderedWorker.capabilityBook
        ? ` cap=[${formatCapabilitySummary(orderedWorker.capabilityBook)}]`
        : "";
      const ctxStr = formatContextUsage(item.contextUsage ?? orderedWorker.contextUsage);
      const ctxPart = ctxStr ? ` ${ctxStr}` : "";
      const updatedIso = new Date(item.stateUpdatedAt).toISOString();
      const statusLabel = formatWorkerStatus({ status: item.status, lifecycle: item.lifecycle });
      lines.push(
        `${prefixByWorker.get(item.worker) ?? ""}${item.worker}: binding=${statusLabel} backend=${orderedWorker.backend} rpc=${item.rpcStatus}${ctxPart} model=${modelLabel}${capPart} check=${verifyTag} sinceLastCheck=[${item.changeSummary}] cwd=${item.cwd} updatedAt=${updatedIso} active=[${tasks.join(", ")}]`,
      );
      if (item.lastError) lines.push(`  last error: ${item.lastError}`);
      if (item.silenceWarning) lines.push(`  warning: ${item.silenceWarning}`);
      const asks = this.pendingAsksFor(item.worker);
      if (asks.length > 0) {
        lines.push(
          `  waiting_ask: ${asks.map((ask) => `${ask.requestId}[${ask.method}] ${ask.question}`).join(" | ")}`,
        );
      }
      const bgJobs = this.getActiveBgJobs(item.worker);
      if (bgJobs.length > 0) {
        lines.push(
          `  pendingJobs: ${bgJobs.map((job) => `${job.id}${job.label ? `(${job.label})` : ""}:${job.status ?? "running"}`).join(", ")}`,
        );
      }
      if (item.recentLines.length > 0) {
        lines.push(`  tui tail (last ${item.recentLines.length} line${item.recentLines.length > 1 ? "s" : ""}):`);
        for (const tailLine of item.recentLines) lines.push(`    │ ${tailLine}`);
      } else {
        lines.push("  tui tail: (no output yet)");
      }
    }
    // Grace-window observability: freshly discarded workers are intentionally kept
    // out of the below-editor tree but surface here as a compact read-only section.
    const recent = this.getRecentlyDiscarded({ caller });
    if (recent.length > 0) {
      lines.push("", `recentlyDiscarded (${recent.length}):`);
      for (const entry of recent) {
        const parts = [
          `name=${entry.name}`,
          `profile=${entry.profile}`,
          `backend=${entry.backend}`,
          ...(entry.model ? [`model=${entry.model}`] : []),
          `remainingGraceMin=${entry.remainingGraceMin}`,
          ...(entry.lastError ? [`lastError=${entry.lastError.replace(/\s+/g, " ").slice(0, 120)}`] : []),
          ...(entry.lastTaskSummary ? [`lastTaskSummary=${entry.lastTaskSummary.replace(/\s+/g, " ").slice(0, 120)}`] : []),
        ];
        lines.push(`  ${parts.join(" | ")}`);
      }
    }
    return lines;
  }

  async stopAll(
    options: { suspendForResume?: boolean; reason?: "suspended" | "shutdown" } = {},
  ): Promise<void> {
    const suspend = options.suspendForResume === true;
    const reason = options.reason ?? "suspended";
    // First synchronous step: freeze all verification probes and crash reporting for
    // the entire runtime before touching any worker adapter or child process.
    this.stoppingAll = true;
    const onlineAtStart = new Set(
      this.store.listWorkers().filter((w) => w.status !== "offline").map((w) => w.name),
    );
    const adapterNames = [...this.adapters.keys()];
    for (const name of adapterNames) this.beginControlledStop(name);
    try {
      for (let i = 0; i < adapterNames.length; i += STOP_ALL_CONCURRENCY_BATCH_SIZE) {
        const batch = adapterNames.slice(i, i + STOP_ALL_CONCURRENCY_BATCH_SIZE);
        await Promise.allSettled(
          batch.map((name) =>
            this.stopWorker(name, { suspendForResume: suspend, reason, suspendReason: "lifecycle" }),
          ),
        );
      }
      if (suspend) {
        const now = Date.now();
        const patches = this.store
          .listWorkers()
          .filter((worker) => worker.lifecycle !== "discarded")
          .map((worker) => {
            // Only an already-offline crashed node preserves its prior crash reason;
            // a node that was online at teardown start can never be marked crashed.
            const preserveCrashed =
              !onlineAtStart.has(worker.name) &&
              worker.status === "offline" &&
              worker.offlineReason === "crashed";
            const preserveManual = worker.status === "offline" && worker.suspendReason === "manual";
            const preserveIdleTimeout =
              worker.status === "offline" && worker.suspendReason === "idle_timeout";
            const preservedReason = preserveManual
              ? ("manual" as const)
              : preserveIdleTimeout
                ? ("idle_timeout" as const)
                : ("lifecycle" as const);
            return {
              name: worker.name,
              patch: {
                status: "offline" as const,
                lifecycle: "suspended" as const,
                offlineReason: preserveCrashed
                  ? ("crashed" as const)
                  : preserveManual || preserveIdleTimeout
                    ? (worker.offlineReason ?? reason)
                    : reason,
                suspendReason: preservedReason,
                discardedAt: undefined,
                stateUpdatedAt: now,
              },
            };
          });
        this.store.patchWorkers(patches);
      }
      this.clearAllTimers();
      this.detourStateByWorker.clear();
      this.settlementHoldAttemptsByWorker.clear();
      // Drain every async chain that can write to the store, including chains spawned
      // by an already-in-flight drain, so 0 timers / 0 adapters / 0 async writes remain
      // when the host enters the Pi native module reload window.
      for (let round = 0; round < 4; round++) {
        const inFlight = new Set<Promise<unknown>>([
          ...this.inFlightTimerOps,
          ...this.inFlightWriteOps,
          ...this.pendingModelOpByWorker.values(),
          ...this.physicalPruneInFlight.values(),
          ...this.rotationInFlight.values(),
          ...this.pendingErrorNoticeByWorker.values(),
          ...this.injectTailByWorker.values(),
          ...this.controlledStopPromises.values(),
        ]);
        if (inFlight.size === 0) break;
        await Promise.allSettled([...inFlight]);
      }
      this.store.flushSync();
      await this.store.waitForPendingLiveWrites();
    } finally {
      this.controlledStoppingWorkers.clear();
      this.stoppingAll = false;
    }
  }

  /**
   * B3 cold reentry / fork isolation: suppress verification error auto-reporting,
   * quarantine online workers as offline(suspended, lifecycle) on unclean exit,
   * abort non-terminal tasks, and drop in-memory runtime handles.
   */
  markColdReentryStandby(options: { unclean: boolean; reason?: string }): void {
    this.stoppingAll = true;
    for (const name of [...this.adapters.keys()]) this.beginControlledStop(name);
    this.coldReentryStandby = true;
    try {
      const now = Date.now();
      const reason = options.reason ?? "unclean_host_exit";
      const patches: Array<{ name: string; patch: Partial<WorkerBinding> }> = [];
      for (const binding of this.store.listWorkers()) {
        if (binding.lifecycle === "discarded") continue;
        if (options.unclean && binding.status !== "offline") {
          patches.push({
            name: binding.name,
            patch: {
              status: "offline",
              lifecycle: "suspended",
              offlineReason: "suspended",
              suspendReason: "lifecycle",
              stateUpdatedAt: now,
            },
          });
        } else if (options.unclean && binding.offlineReason === "crashed") {
          patches.push({
            name: binding.name,
            patch: {
              status: "offline",
              lifecycle: "suspended",
              offlineReason: "crashed",
              suspendReason: "lifecycle",
              stateUpdatedAt: now,
            },
          });
        }
      }
      if (patches.length > 0) this.store.patchWorkers(patches);
      if (options.unclean) {
        for (const task of this.store.listTasks()) {
          if (TERMINAL_STATUSES.has(task.status)) continue;
          this.store.updateTask(task.taskId, {
            status: "ABORTED",
            lastError: reason,
            settledAt: now,
            stateUpdatedAt: now,
          });
        }
      }
      this.clearAllTimers();
      this.adapters.clear();
      this.ipcTokens.clear();
      this.activeTaskByWorker.clear();
      this.pendingAsks.clear();
      this.activeBgJobsByWorker.clear();
      this.store.flushSync();
    } finally {
      // P2-3: a store failure must never permanently latch stoppingAll=true.
      this.stoppingAll = false;
      this.controlledStoppingWorkers.clear();
    }
  }

  /**
   * B3 fork isolation: stop inherited live adapters and clear inherited bindings/tasks
   * so a forked branch can never write into the parent branch's worker .jsonl files.
   */
  async resetForFork(): Promise<void> {
    await this.stopAll({ suspendForResume: false, reason: "shutdown" });
    this.markColdReentryStandby({ unclean: false });
    this.store.clearRuntimeBindings();
  }

  private resetTurnState(workerName: string): void {
    const now = Date.now();
    this.turnStartedAt.set(workerName, now);
    // A new agent_start supersedes any abort suppression armed for a prior turn.
    this.explicitAbortPending.delete(workerName);
    this.modelSwitchAbortByWorker.delete(workerName);
    this.abortedByWorker.delete(workerName);
    this.finalAssistantByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.unpairedAskToolCallIdsByWorker.delete(workerName);
  }

  /**
   * Reconcile the in-memory work segment on a status transition and return the persisted
   * `accumulatedWorkMs` patch to fold into the SAME binding write (boundary persistence).
   * Leaving any active-work state settles the open segment; entering one opens a new segment.
   */
  private workTimerTransitionPatch(
    workerName: string,
    fromStatus: WorkerStatus | undefined,
    toStatus: WorkerStatus,
    now: number,
  ): Partial<WorkerBinding> {
    const binding = this.store.getWorker(workerName);
    if (!binding) return {};
    const wasActive = isActiveWorkStatus(fromStatus ?? binding.status);
    const nowActive = isActiveWorkStatus(toStatus);
    if (fromStatus !== toStatus) {
      this.live.noteStatusChanged(workerName, now);
    }
    if (wasActive && !nowActive) {
      const elapsed = this.live.settleWorkSegment(workerName, now);
      if (elapsed === undefined) return {};
      return {
        accumulatedWorkMs: Math.max(0, Math.floor((binding.accumulatedWorkMs ?? 0) + elapsed)),
      };
    }
    if (!wasActive && nowActive) {
      this.live.onWorkStateEntered(workerName, now);
    }
    return {};
  }

  /**
   * Settlement boundary for a valid assistant reply end: persist the elapsed work delta and
   * `lastLlmReplyAt` together, then reopen a segment if the worker is still actively working.
   */
  private noteLlmReplyBoundary(workerName: string, timestamp: number): void {
    const binding = this.store.getWorker(workerName);
    if (!binding) return;
    const elapsed = this.live.settleWorkSegment(workerName, timestamp);
    const patch: Partial<WorkerBinding> = { lastLlmReplyAt: timestamp };
    if (elapsed !== undefined) {
      patch.accumulatedWorkMs = Math.max(
        0,
        Math.floor((binding.accumulatedWorkMs ?? 0) + elapsed),
      );
    }
    this.store.updateWorker(workerName, patch);
    this.noteLastLlmReplyActiveAt(workerName, timestamp);
    this.live.noteLlmReply(workerName, timestamp);
    if (isActiveWorkStatus(binding.status)) {
      this.live.onWorkStateEntered(workerName, timestamp);
    }
  }

  private setObjectiveStatus(workerName: string, status: WorkerStatus): void {
    const binding = this.store.getWorker(workerName);
    if (!binding || binding.status === status) return;
    const now = Date.now();
    const workPatch = this.workTimerTransitionPatch(workerName, binding.status, status, now);
    this.store.updateWorker(workerName, { status, ...workPatch, stateUpdatedAt: now });
    this.noteStatusEnteredActiveAt(workerName, now);
    this.notifyUiChange(false);
    this.syncLeafIdleSuspendTimer(workerName);
    if (status === "pending_idle") {
      this.onManagedNodeEnteredPendingIdle(workerName);
    } else {
      this.clearSelfPrunePendingIdleTimer(workerName);
    }
  }

  private clearSelfPrunePendingIdleTimer(workerName: string): void {
    const timer = this.selfPrunePendingIdleTimers.get(workerName);
    if (timer) {
      timer.cancel();
      this.selfPrunePendingIdleTimers.delete(workerName);
    }
  }

  /**
   * M10.8 Track 2b/3: on entering pure pending_idle, arm delayed self physical-prune
   * and evaluate high-water automatic shadow housekeeping for canSpawn nodes.
   */
  private onManagedNodeEnteredPendingIdle(workerName: string): void {
    if (this.disposed || this.isPaused() || !this.sessionWritable) return;
    if (workerName === this.getRootActor()) return;
    const binding = this.store.getWorker(workerName);
    if (!binding || !isPiRpcBackendId(binding.backend) || !this.adapters.has(workerName)) return;

    if (this.pendingPhysicalPrune.has(workerName)) {
      this.clearSelfPrunePendingIdleTimer(workerName);
      const delayMs = Math.max(0, this.options.selfPhysicalPruneStableMs ?? 30_000);
      const timer = new PauseAwareTimer(() => {
        if (this.selfPrunePendingIdleTimers.get(workerName) === timer) {
          this.selfPrunePendingIdleTimers.delete(workerName);
        }
        this.runTrackedTimerOp(async () => {
          if (this.pendingPhysicalPrune.has(workerName)) {
            await this.maybeRunPhysicalPrune(workerName, { allowSelfPendingIdle: true });
          }
        });
      }, delayMs);
      this.selfPrunePendingIdleTimers.set(workerName, timer);
    }

    this.maybeStartShadowHousekeeping(workerName);
  }

  /** M10.8 Track 3: objective high-water check + zero-echo shadow housekeeping wake. */
  private maybeStartShadowHousekeeping(workerName: string): void {
    if (this.disposed || this.isPaused() || !this.sessionWritable) return;
    const binding = this.store.getWorker(workerName);
    if (!binding || binding.status !== "pending_idle" || binding.stoppedWaiting) return;
    if (!isPiRpcBackendId(binding.backend) || !this.adapters.has(workerName)) return;
    if (this.isWorkerStopped(workerName)) return;
    if (
      this.housekeepingWorkers.has(workerName) ||
      this.housekeepingGateByWorker.has(workerName) ||
      this.pendingAsksFor(workerName).length > 0 ||
      this.physicalPruneInFlight.has(workerName) ||
      this.rotationInFlight.has(workerName) ||
      this.inFlightDelivery.has(workerName) ||
      this.pendingModelOpByWorker.has(workerName)
    ) {
      return;
    }
    if (!this.shouldRemainPendingIdle(workerName)) return;

    const profilePolicy = findProfilePolicy(this.topology, binding.profile);
    const canSpawn = Boolean(
      profilePolicy?.canSpawnChildren || binding.capabilityBook?.canSpawnSubworkers,
    );
    if (!canSpawn) return;

    const snapshot = this.getManagedNodeSnapshot(workerName);
    const settledSubtasks = snapshot?.settledSubtasks ?? [];
    const ctxTokens = binding.contextUsage?.usedTokens ?? 0;
    const ctxThreshold = this.options.shadowHousekeepingCtxThreshold ?? 180_000;
    const subtaskThreshold = this.options.shadowHousekeepingSubtaskThreshold ?? 3;
    const highWater = ctxTokens >= ctxThreshold || settledSubtasks.length >= subtaskThreshold;
    if (!highWater) return;

    const latestSettledSubtaskId = settledSubtasks.reduce(
      (latest, item) => Math.max(latest, item.settledAt ?? 0),
      0,
    );
    const ctxBucket = Math.floor(ctxTokens / 20_000);
    const key = `${workerName}:${latestSettledSubtaskId}:${ctxBucket}`;
    const now = this.activeNow();
    const previous = this.shadowHousekeepingStateByWorker.get(workerName);
    const cooldownMs = this.options.shadowHousekeepingCooldownMs ?? 300_000;
    if (previous && previous.key === key) return;
    if (previous && now - previous.at < cooldownMs) return;
    this.shadowHousekeepingStateByWorker.set(workerName, { key, at: now });

    const prompt = [
      "[Housekeeping Shadow Turn]",
      "Perform silent settlement housekeeping without creating any TaskRecord:",
      "1. Archive prior settled subwave tasks via archiveTasks.",
      "2. Trim bulky worker_history with stubToolResults.",
      "3. Sync HANDBOOK.md as needed.",
      "Do not report parent task SETTLED; return quietly to pending_idle.",
    ].join("\n");

    this.runTrackedTimerOp(async () => {
      try {
        await this.startHousekeepingWake(
          workerName,
          workerName,
          { wakeIdle: true, shadow: true, note: prompt },
          this.adapters.get(workerName)!,
          Date.now(),
        );
      } catch {
        // Shadow housekeeping is best-effort; never disrupt pending_idle convergence.
      }
    });
  }

  /** Resolve policy-driven auto-fallback suppression for an error on a pi-rpc worker. */
  private resolveAutoFallbackSuppression(
    workerName: string,
    binding: WorkerBinding,
    errorMessage: string,
    classified: ClassifiedError,
  ): {
    suppression?: AutoFallbackSuppressionDecision;
    autoFallbackSuppressed: boolean;
    suppressionMarker?: string;
    suppressionReason?: string;
  } {
    const isPiRpc = this.isPiRpcWorker(binding.backend);
    const rawSuppression = isPiRpc
      ? this.modelPriority.shouldSuppressAutoFallbackOnError?.(
          errorMessage,
          binding.model,
          classified,
          {
            profile: binding.profile,
            catalog: this.modelCatalogByWorker.get(workerName),
            backend: binding.backend,
            workerName,
          },
        )
      : undefined;
    const suppression: AutoFallbackSuppressionDecision | undefined =
      typeof rawSuppression === "boolean"
        ? rawSuppression
          ? { suppress: true }
          : undefined
        : rawSuppression?.suppress === true
          ? rawSuppression
          : undefined;
    const autoFallbackSuppressed = suppression?.suppress === true;
    const suppressionMarker = autoFallbackSuppressed
      ? suppression.marker?.trim() || undefined
      : undefined;
    const suppressionReason = autoFallbackSuppressed
      ? suppression.reason?.trim() || undefined
      : undefined;
    return {
      ...(suppression ? { suppression } : {}),
      autoFallbackSuppressed,
      ...(suppressionMarker ? { suppressionMarker } : {}),
      ...(suppressionReason ? { suppressionReason } : {}),
    };
  }

  /** Clear a pending resident-deferred error and its deadlock fallback timer. */
  private clearDeferredError(workerName: string): DeferredErrorRecord | undefined {
    const record = this.deferredErrorByWorker.get(workerName);
    if (!record) return undefined;
    record.timer.cancel();
    this.deferredErrorByWorker.delete(workerName);
    return record;
  }

  private resolveOnlineResident(
    excludeWorker?: string,
  ): { name: string; profile?: string } | undefined {
    for (const candidate of this.store.listWorkers()) {
      if (candidate.name === excludeWorker) continue;
      if (!this.isResidentProfile(candidate.profile)) continue;
      if (
        candidate.status === "offline" ||
        candidate.lifecycle === "discarded" ||
        candidate.lifecycle === "suspended"
      ) {
        continue;
      }
      if (!this.adapters.has(candidate.name)) continue;
      return { name: candidate.name, profile: candidate.profile };
    }
    return undefined;
  }

  /** Synchronous fail-open routing gate. Never throws; any ambiguity delivers directly. */
  private evaluateErrorRouting(
    workerName: string,
    ctx: Omit<ErrorRoutingContext, "resident" | "residentProfile" | "attempt" | "at">,
    dedupeKey: string,
  ): { defer: true; timeoutMs: number; reason?: string; resident?: string } | { defer: false } {
    const policy = this.activePolicy;
    const evaluate = policy?.evaluateErrorRouting;
    if (this.disposed || typeof evaluate !== "function") return { defer: false };
    // Hard self-referential deadlock guard: never defer an error of a resident
    // profile (or one whose error context identifies the resident profile) to
    // itself. Such errors must go straight to the policy self-heal hook / parent.
    if (
      this.isResidentProfile(this.store.getWorker(workerName)?.profile) ||
      this.isResidentProfile(ctx.profile) ||
      this.isSilentLifecycleWorker(workerName)
    ) {
      return { defer: false };
    }
    const resident = this.resolveOnlineResident(workerName);
    // Fail-open: no online resident can take over recovery.
    if (!resident) return { defer: false };
    // Circuit-open resident: bypass defer immediately so no business error waits 180s.
    if (this.getResidentSupervisorState(resident.name).circuitOpen) return { defer: false };
    const attempt = (this.errorRoutingAttemptsByWorker.get(workerName) ?? 0) + 1;
    this.errorRoutingAttemptsByWorker.set(workerName, attempt);
    const fullContext: ErrorRoutingContext = {
      ...ctx,
      resident: resident.name,
      ...(resident.profile ? { residentProfile: resident.profile } : {}),
      attempt,
      at: Date.now(),
    };
    let decision: ErrorRoutingDecision;
    try {
      decision = evaluate.call(policy, fullContext);
    } catch {
      return { defer: false };
    }
    const action = typeof decision === "string" ? decision : decision?.action;
    if (action !== "defer_to_resident") return { defer: false };
    const objectDecision = typeof decision === "object" && decision ? decision : undefined;
    // Fail-open: explicit target must be an online resident.
    if (objectDecision?.target && objectDecision.target !== resident.name) {
      return { defer: false };
    }
    const rawTimeoutMs = objectDecision?.timeoutMs;
    const defaultTimeoutMs = this.options.deferErrorTimeoutMs ?? DEFAULT_DEFER_ERROR_TIMEOUT_MS;
    const timeoutMs =
      typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? Math.max(1, Math.round(rawTimeoutMs))
        : Math.max(1, Math.round(defaultTimeoutMs));
    return { defer: true, timeoutMs, reason: objectDecision?.reason, resident: resident.name };
  }

  /** Deliver one passive parent error notice, respecting silentLifecycle and boundary dedupe. */
  private deliverWorkerErrorNotice(workerName: string, notice: WorkerErrorNotice): void {
    if (this.isControlledStopping(workerName)) return;
    if (!this.options.onWorkerError || this.isSilentLifecycleWorker(workerName)) return;
    if (this.suppressedBoundaryDirectSteerNotice.delete(workerName)) {
      this.pendingErrorNoticeByWorker.delete(workerName);
      return;
    }
    this.consumePendingDirectSteerForBoundary(workerName, "error");
    const errPromise = Promise.resolve(this.options.onWorkerError(notice)).then(
      () => undefined,
      () => undefined,
    );
    this.pendingErrorNoticeByWorker.set(workerName, errPromise);
  }

  /**
   * Unified error outlet shared by markError and verifyWorkers blind-spot reporting.
   * Broadcasts the kernel worker_error event and applies the synchronous routing gate
   * before any passive parent notification.
   */
  private emitRoutedError(
    workerName: string,
    errorMessage: string,
    options: {
      classified: ClassifiedError;
      activeTaskId?: string;
      binding?: WorkerBinding;
      cooldownPayload: Record<string, unknown>;
      suppressionPayload: Record<string, unknown>;
      tailLines: string[];
      dedupeKey: string;
      reason?: string;
    },
  ): void {
    const {
      classified,
      activeTaskId,
      binding,
      cooldownPayload,
      suppressionPayload,
      tailLines,
      dedupeKey,
    } = options;
    if (this.notifiedErrorKeys.has(dedupeKey)) return;
    this.notifiedErrorKeys.add(dedupeKey);
    if (!this.isResidentProfile(workerName)) this.maybeLazyEnsureResident();
    const suppressionMarker =
      typeof suppressionPayload.suppressionMarker === "string"
        ? suppressionPayload.suppressionMarker
        : undefined;
    const suppressionReason =
      typeof suppressionPayload.suppressionReason === "string"
        ? suppressionPayload.suppressionReason
        : undefined;
    this.emitBridgeEvent({
      type: "worker_error",
      worker: workerName,
      at: Date.now(),
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
      ...(binding?.model ? { model: binding.model } : {}),
      errorMessage,
      ...(suppressionMarker ? { marker: suppressionMarker } : {}),
      ...(suppressionReason ? { reason: suppressionReason } : {}),
    });
    const routing = this.evaluateErrorRouting(
      workerName,
      {
        worker: workerName,
        ...(activeTaskId ? { taskId: activeTaskId } : {}),
        errorMessage,
        classified,
        ...(binding?.model ? { model: binding.model } : {}),
        ...(binding?.profile ? { profile: binding.profile } : {}),
        ...(binding?.backend ? { backend: binding.backend } : {}),
        ...(binding?.parent ? { parent: binding.parent } : {}),
      },
      dedupeKey,
    );
    const notice: WorkerErrorNotice = {
      worker: workerName,
      task: activeTaskId ? this.store.getTask(activeTaskId) : undefined,
      model: binding?.model,
      errorMessage,
      classifiedError: classified,
      ...cooldownPayload,
      ...suppressionPayload,
      tailLines,
    };
    if (routing.defer) {
      this.clearDeferredError(workerName);
      const record: DeferredErrorRecord = {
        worker: workerName,
        taskId: activeTaskId,
        errorMessage,
        classifiedError: classified,
        reason: routing.reason,
        marker: suppressionMarker,
        model: binding?.model,
        resident: routing.resident,
        at: Date.now(),
        dedupeKey,
        timer: undefined as unknown as PauseAwareTimer,
        timeoutMs: routing.timeoutMs,
        cooldownPayload,
        suppressionPayload,
        tailLines,
      };
      record.timer = new PauseAwareTimer(() => {
        if (this.deferredErrorByWorker.get(workerName) !== record) return;
        // failOpenDeferredError clears the record and its timer itself; deleting here
        // would make the identity check look stale and leak the parent notice.
        this.runTrackedTimerOp(() => {
          this.failOpenDeferredError(workerName);
          return Promise.resolve();
        });
      }, routing.timeoutMs);
      this.deferredErrorByWorker.set(workerName, record);
      void this.store.appendLedger("worker_turn_error", {
        worker: workerName,
        taskId: activeTaskId,
        model: binding?.model,
        error: errorMessage,
        category: classified.category,
        ...cooldownPayload,
        ...suppressionPayload,
        deferredToResident: true,
        ...(routing.reason ? { reason: routing.reason } : {}),
      });
      return;
    }
    this.deliverWorkerErrorNotice(workerName, notice);
    void this.store.appendLedger("worker_turn_error", {
      worker: workerName,
      taskId: activeTaskId,
      model: binding?.model,
      error: errorMessage,
      category: classified.category,
      ...cooldownPayload,
      ...suppressionPayload,
    });
  }

  /** Report a passive verification-detected error through the same routing gate as markError. */
  private reportVerificationError(
    workerName: string,
    errorMessage: string,
    activeTaskId?: string,
  ): void {
    if (this.coldReentryStandby || this.isControlledStopping(workerName)) return;
    const binding = this.store.getWorker(workerName);
    const plugin = binding ? this.registry.resolve(binding.backend) : undefined;
    const classified = plugin?.classifyError
      ? plugin.classifyError(errorMessage)
      : classifyCommonError(errorMessage);
    const dedupeKey = `${workerName}:${activeTaskId ?? "none"}:${errorMessage}`;
    if (this.notifiedErrorKeys.has(dedupeKey)) return;
    const activeTasks = this.store
      .listTasks()
      .filter((task) => task.worker === workerName && !TERMINAL_STATUSES.has(task.status));
    const reportTaskId = activeTaskId ?? activeTasks[0]?.taskId;
    this.emitRoutedError(workerName, errorMessage, {
      classified,
      activeTaskId: reportTaskId,
      binding,
      cooldownPayload: {},
      suppressionPayload: {},
      tailLines: this.live.getSnapshot(workerName, 6).lines,
      dedupeKey,
    });
  }

  /**
   * Mark the failed task (and worker) terminal when a deferred error is reported via
   * the timeout fallback or an explicit escalation, so activeTaskByWorker never dangles.
   */
  private markDeferredTaskFailed(
    workerName: string,
    taskId: string | undefined,
    errorMessage: string,
  ): void {
    const task = taskId ? this.store.getTask(taskId) : undefined;
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    const now = Date.now();
    const binding = this.store.getWorker(workerName);
    this.lastErrorByWorker.set(workerName, errorMessage);
    this.store.updateTask(taskId!, {
      status: "FAILED",
      workerState: "error",
      lastError: errorMessage,
      settledAt: now,
      stateUpdatedAt: now,
    });
    this.store.updateWorker(workerName, {
      status: "error",
      lastError: errorMessage,
      ...this.workTimerTransitionPatch(workerName, binding?.status, "error", now),
      stateUpdatedAt: now,
    });
    if (this.activeTaskByWorker.get(workerName) === taskId) {
      this.activeTaskByWorker.delete(workerName);
    }
  }

  /** Deadlock fallback: resident never recovered/escalated within the timeout, fail open. */
  private failOpenDeferredError(workerName: string, reason = "defer_timeout_fail_open"): boolean {
    const record = this.clearDeferredError(workerName);
    if (!record || this.disposed) return false;
    this.markDeferredTaskFailed(workerName, record.taskId, record.errorMessage);
    this.deliverWorkerErrorNotice(workerName, {
      worker: workerName,
      task: record.taskId ? this.store.getTask(record.taskId) : undefined,
      model: record.model,
      errorMessage: record.errorMessage,
      classifiedError: record.classifiedError,
      ...record.cooldownPayload,
      ...record.suppressionPayload,
      tailLines: record.tailLines,
      escalationSource: "kernel",
    });
    this.emitBridgeEvent({
      type: "bridge_event",
      eventType: "error_escalation",
      severity: "error",
      worker: workerName,
      at: Date.now(),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(record.model ? { model: record.model } : {}),
      errorMessage: record.errorMessage,
      ...(record.classifiedError ? { classified: record.classifiedError } : {}),
      escalationSource: "kernel",
      escalated: true,
      deferredToResident: true,
      ...(record.suppressionPayload.autoFallbackSuppressed === true
        ? { quotaHalted: true }
        : {}),
      ...(record.marker ? { marker: record.marker } : {}),
      reason,
      diagnosticSummary: record.tailLines.join("\n") || undefined,
    });
    void this.store.appendLedger("worker_turn_error_escalated", {
      worker: workerName,
      taskId: record.taskId,
      error: record.errorMessage,
      reason,
      deferTimeoutMs: record.timeoutMs,
    });
    return true;
  }

  /**
   * Immediately release every pending defer_to_resident hold back to its parent.
   * Used by the policy layer when self-heal is exhausted or the circuit opens.
   */
  flushDeferredErrors(reason: string): number {
    let released = 0;
    for (const workerName of [...this.deferredErrorByWorker.keys()]) {
      if (this.failOpenDeferredError(workerName, reason)) released++;
    }
    return released;
  }

  /**
   * One-shot escalation from a resident/policy that could not self-heal a deferred error.
   * Carries a diagnostic summary to the parent and clears the pending deferral.
   */
  async escalateWorkerError(
    workerName: string,
    payload: Partial<WorkerErrorEscalation> = {},
  ): Promise<boolean> {
    if (this.disposed) return false;
    const record = this.deferredErrorByWorker.get(workerName);
    if (!record && !(payload.allowNonDeferred === true && Boolean(this.store.getWorker(workerName)))) {
      return false;
    }
    const taskId = payload.taskId ?? record?.taskId;
    const errorMessage =
      payload.errorMessage ??
      payload.message ??
      record?.errorMessage ??
      "Escalated worker error without diagnostic details";
    const summary = payload.summary ?? payload.diagnosticSummary;
    // Dedupe by worker + task + diagnostic content so a later task on the same worker
    // with a similar message is never swallowed by an earlier escalation.
    const escalationKey = `${workerName}:${taskId ?? "none"}:${summary ?? errorMessage}`;
    if (this.escalatedErrorKeys.has(escalationKey)) return false;
    this.escalatedErrorKeys.add(escalationKey);
    if (record) this.clearDeferredError(workerName);
    const dedupeKey = `${workerName}:${taskId ?? "none"}:${errorMessage}`;
    this.notifiedErrorKeys.add(dedupeKey);
    const classifiedError = payload.classifiedError ?? record?.classifiedError;
    const escalationSource = payload.escalationSource ?? "resident";
    const quotaHalted =
      record?.suppressionPayload.autoFallbackSuppressed === true ||
      this.quotaHaltedByWorker.has(workerName);
    this.markDeferredTaskFailed(workerName, taskId, errorMessage);
    const notice: WorkerErrorNotice = {
      worker: workerName,
      task: taskId ? this.store.getTask(taskId) : undefined,
      model: payload.model ?? record?.model ?? this.store.getWorker(workerName)?.model,
      errorMessage,
      ...(classifiedError ? { classifiedError } : {}),
      ...(record?.cooldownPayload ?? {}),
      ...(record?.suppressionPayload ?? {}),
      tailLines: record?.tailLines ?? [],
      escalated: true,
      escalationSource,
      deferredToResident: Boolean(record),
      ...(summary ? { diagnosticSummary: summary } : {}),
    };
    this.emitBridgeEvent({
      type: "bridge_event",
      eventType: "error_escalation",
      severity: "error",
      worker: workerName,
      at: payload.at ?? Date.now(),
      ...(taskId ? { taskId } : {}),
      ...(notice.model ? { model: notice.model } : {}),
      errorMessage,
      ...(classifiedError ? { classified: classifiedError } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
      ...(summary ? { diagnosticSummary: summary, recentErrorPreview: summary } : {}),
      ...(payload.diagnostic ? { diagnostic: payload.diagnostic } : {}),
      escalationSource,
      escalated: true,
      deferredToResident: Boolean(record),
      ...(quotaHalted ? { quotaHalted: true } : {}),
    });
    this.deliverWorkerErrorNotice(workerName, notice);
    void this.store.appendLedger("worker_turn_error_escalated", {
      worker: workerName,
      taskId,
      error: errorMessage,
      escalationSource,
      ...(summary ? { summary } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
    });
    return true;
  }

  /** Build a pure-mechanism rule evaluation context from worker/turn state. */
  private buildErrorRuleContext(
    workerName: string,
    rawMessage: string,
    options: {
      statusCode?: number;
      stopReason?: string;
      toolCallCount?: number;
      contextTokens?: number;
      messageCount?: number;
      promptText?: string;
      isDegenerationCandidate?: boolean;
    } = {},
  ): ErrorRuleEvalContext {
    const binding = this.store.getWorker(workerName);
    return {
      statusCode: options.statusCode ?? this.deriveTurnHttpStatus(rawMessage),
      rawMessage,
      model: binding?.model,
      profile: binding?.profile,
      backend: binding?.backend,
      stopReason: options.stopReason,
      toolCallCount: options.toolCallCount ?? this.getTurnToolCallCount(workerName),
      contextTokens: options.contextTokens ?? binding?.contextUsage?.usedTokens,
      contextChars: binding?.contextUsage?.usedTokens !== undefined ? binding.contextUsage.usedTokens * 4 : undefined,
      messageCount: options.messageCount ?? binding?.messageCount,
      promptText: options.promptText ?? this.lastPromptByWorker.get(workerName),
      isDegenerationCandidate: options.isDegenerationCandidate,
    };
  }

  private turnAttemptKey(workerName: string, activeTaskId?: string): string {
    return `${workerName}:${activeTaskId ?? "none"}`;
  }

  /** True when the mounted policy participates in the configurable error-rules loop. */
  private isErrorRulesAutoRecoverEnabled(): boolean {
    const policy = this.activePolicy;
    return Boolean(
      policy?.errorHandling ||
        policy?.getErrorHandlingConfig ||
        policy?.applyErrorRuleOverride,
    );
  }

  private recordLastTriggerInput(workerName: string, rawText: string): void {
    const truncated = truncateTriggerInput(rawText, DEGENERATION_JUDGE_MAX_TRIGGER_CHARS);
    if (truncated) {
      this.lastTriggerInputByWorker.set(workerName, truncated);
    }
  }

  private degenerationTaskKey(workerName: string, activeTaskId?: string): string {
    return `${workerName}\u0000${activeTaskId || "__no_task__"}`;
  }

  private cancelInFlightDegenerationJudge(workerName: string): void {
    const entry = this.degenerationJudgeInFlightByWorker.get(workerName);
    if (!entry) return;
    this.degenerationJudgeInFlightByWorker.delete(workerName);
    try {
      entry.controller.abort(new Error("degeneration_judge_cancelled"));
    } catch {
      // Best-effort cancellation.
    }
  }

  private bumpTurnGeneration(workerName: string): number {
    this.cancelInFlightDegenerationJudge(workerName);
    const next = (this.turnGenerationByWorker.get(workerName) ?? 0) + 1;
    this.turnGenerationByWorker.set(workerName, next);
    return next;
  }

  private getDegenerationConfig(): {
    judgeModel?: string;
    timeoutMs: number;
    maxReplays: number;
  } {
    const eh = this.getErrorHandlingConfig();
    const policy = this.activePolicy;
    const judgeModel =
      policy?.degenerationJudgeModel?.trim() ||
      this.options.degenerationJudgeModel?.trim() ||
      eh.degenerationJudgeModel?.trim() ||
      undefined;
    const policyTimeout =
      typeof policy?.degenerationJudgeTimeoutMs === "number" &&
      Number.isFinite(policy.degenerationJudgeTimeoutMs) &&
      policy.degenerationJudgeTimeoutMs > 0
        ? Math.round(policy.degenerationJudgeTimeoutMs)
        : undefined;
    const optionTimeout =
      typeof this.options.degenerationJudgeTimeoutMs === "number" &&
      Number.isFinite(this.options.degenerationJudgeTimeoutMs) &&
      this.options.degenerationJudgeTimeoutMs > 0
        ? Math.round(this.options.degenerationJudgeTimeoutMs)
        : undefined;
    const timeoutMs =
      policyTimeout ??
      optionTimeout ??
      (typeof eh.degenerationJudgeTimeoutMs === "number" &&
      Number.isFinite(eh.degenerationJudgeTimeoutMs) &&
      eh.degenerationJudgeTimeoutMs > 0
        ? Math.round(eh.degenerationJudgeTimeoutMs)
        : DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS);
    const policyMaxReplays =
      typeof policy?.degenerationMaxReplays === "number" &&
      Number.isFinite(policy.degenerationMaxReplays) &&
      policy.degenerationMaxReplays >= 1
        ? Math.floor(policy.degenerationMaxReplays)
        : undefined;
    const optionMaxReplays =
      typeof this.options.degenerationMaxReplays === "number" &&
      Number.isFinite(this.options.degenerationMaxReplays) &&
      this.options.degenerationMaxReplays >= 1
        ? Math.floor(this.options.degenerationMaxReplays)
        : undefined;
    const maxReplays =
      policyMaxReplays ??
      optionMaxReplays ??
      (typeof eh.degenerationMaxReplays === "number" &&
      Number.isFinite(eh.degenerationMaxReplays) &&
      eh.degenerationMaxReplays >= 1
        ? Math.floor(eh.degenerationMaxReplays)
        : DEFAULT_DEGENERATION_MAX_REPLAYS);
    return { ...(judgeModel ? { judgeModel } : {}), timeoutMs, maxReplays };
  }

  /** True when M10.3.1 Stage-1/Stage-2 implicit degeneration defense is enabled for this manager. */
  private isDegenerationGuardActive(): boolean {
    return (
      this.isErrorRulesAutoRecoverEnabled() ||
      Boolean(this.getDegenerationConfig().judgeModel) ||
      Boolean(this.degenerationJudgeFn)
    );
  }

  /**
   * M10.3.1 Stage-1 eligibility check (0 tokens):
   * - `pi-rpc` only (`agy-cli` excluded)
   * - Not a housekeeping internal settlement
   * - Non-reasoning models and effective `thinkingLevel === "off"` are exempt
   * - Strictly checks the LAST assistant message itself (no non-empty thinking block,
   *   0 last-hop tool calls, last-hop output tokens <= 30)
   */
  private matchesDegenerationPhysicalScreen(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
    state: { asks: PendingWorkerAsk[]; activeJobs: PendingJob[]; subtreePending: boolean },
  ): FinalAssistantObserved | undefined {
    if (state.asks.length > 0) return undefined;
    if (this.housekeepingWorkers.has(workerName)) return undefined;
    const binding = this.store.getWorker(workerName);
    if (!binding || !adapter?.prompt || !this.isPiRpcWorker(binding.backend)) return undefined;
    if (this.disposed || this.isPaused()) return undefined;
    if (this.explicitAbortPending.has(workerName) || this.modelSwitchAbortByWorker.has(workerName)) {
      return undefined;
    }
    const effectiveThinking =
      binding.thinkingLevel ??
      this.desiredThinkingByWorker.get(workerName) ??
      binding.desiredThinkingLevel;
    if (effectiveThinking === "off") return undefined;
    const catalog = this.modelCatalogByWorker.get(workerName);
    const catalogEntry = catalog
      ? findCatalogEntry(catalog, binding.model, this.modelPriority.normalizeModelId)
      : undefined;
    if (catalogEntry?.reasoning === false) return undefined;
    const observed = this.finalAssistantByWorker.get(workerName);
    if (!observed) return undefined;
    if (observed.error || observed.stopReason === "aborted" || observed.stopReason === "error") {
      return undefined;
    }
    if (
      observed.lastHopHasThinking ||
      observed.lastHopToolCallCount > 0 ||
      observed.lastHopOutputTokens > DEGENERATION_PHYSICAL_MAX_OUTPUT_TOKENS
    ) {
      return undefined;
    }
    return observed;
  }

  private async evaluateDegenerationVerdict(
    workerName: string,
    observed: FinalAssistantObserved,
    signal?: AbortSignal,
  ): Promise<DegenerationJudgeVerdict> {
    const cfg = this.getDegenerationConfig();
    if (!this.degenerationJudgeFn) {
      return staticFallbackVerdict(observed.text, "judge_model_unconfigured");
    }
    const triggerInput =
      this.lastTriggerInputByWorker.get(workerName) ??
      this.lastPromptByWorker.get(workerName) ??
      "";
    return this.degenerationJudgeFn({
      triggerInput,
      assistantText: observed.text,
      model: cfg.judgeModel,
      timeoutMs: cfg.timeoutMs,
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Recover a confirmed implicit degeneration (Stage-2 judge or static fallback).
   * Uses last-hop `toolCallCount === 0` so earlier tool calls in the turn never mask
   * degeneration on the final hop. Returns true when a replay/detour was scheduled.
   */
  private recoverConfirmedDegeneration(
    workerName: string,
    observed: FinalAssistantObserved,
    state: { asks: PendingWorkerAsk[]; activeJobs: PendingJob[]; subtreePending: boolean },
    verdict: DegenerationJudgeVerdict,
  ): boolean {
    const binding = this.store.getWorker(workerName);
    if (!binding) return false;
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const replayKey = this.degenerationTaskKey(workerName, activeTaskId);
    const { maxReplays } = this.getDegenerationConfig();
    const attempts = this.degenerationReplayAttemptsByTask.get(replayKey) ?? 0;
    const promptText =
      this.lastPromptByWorker.get(workerName) ||
      this.lastTriggerInputByWorker.get(workerName);
    if (!promptText) return false;

    const finalText = observed.text;
    const ctx = this.buildErrorRuleContext(workerName, finalText, {
      statusCode: 200,
      stopReason: observed.stopReason ?? "stop",
      toolCallCount: observed.lastHopToolCallCount,
      promptText,
      isDegenerationCandidate: true,
    });
    const config = this.getErrorHandlingConfig();
    let rule = evaluateErrorRules(config, ctx);
    if (!rule?.match.degeneration) {
      // Real semantic judge verdicts AND static_fallback (empty / short greeting)
      // both confirm HTTP 200 implicit degeneration even when prompt prefixes or
      // context thresholds wouldn't match static rules.
      if (verdict.source === "judge" || verdict.source === "static_fallback") {
        const configured = config.rules.find(
          (r) => r.id === "implicit-degeneration-http200" && r.enabled !== false,
        );
        const disabled = config.rules.some(
          (r) => r.id === "implicit-degeneration-http200" && r.enabled === false,
        );
        if (disabled) return false;
        rule = configured ?? {
          id: "implicit-degeneration-http200",
          priority: 15,
          source: "static",
          description: "Confirmed HTTP 200 implicit degeneration",
          match: {
            statusCodes: [200],
            messageMatchMode: "optional",
            degeneration: {
              stopReasons: ["stop"],
              requireZeroTools: true,
              progressiveHoldSec: [300, 900],
            },
          },
          retry: { mode: "same_model", delaysSec: [0] },
          onExhausted: { action: "fallback_and_recover", modelCooldownSec: 300 },
        };
      } else {
        return false;
      }
    }

    if (attempts >= maxReplays) {
      this.emitErrorRuleEvent("error_rule_exhausted", workerName, {
        ruleId: rule.id,
        ...(activeTaskId ? { taskId: activeTaskId } : {}),
        reason: "degeneration_max_replays_exhausted",
        attempts,
        maxReplays,
        judgeSource: verdict.source,
        judgeReason: verdict.reason,
      });
      this.live.appendNotice(
        workerName,
        `⚠ Implicit degeneration replay limit reached (${attempts}/${maxReplays}); releasing settlement (${verdict.reason})`,
        { ...(activeTaskId ? { taskId: activeTaskId } : {}) },
      );
      return false;
    }

    this.emitErrorRuleEvent("degeneration_detected", workerName, {
      ruleId: rule.id,
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
      toolCallCount: observed.lastHopToolCallCount,
      turnToolCallCount: this.getTurnToolCallCount(workerName),
      lastHopOutputTokens: observed.lastHopOutputTokens,
      contextTokens: ctx.contextTokens,
      messageCount: ctx.messageCount,
      judgeSource: verdict.source,
      judgeReason: verdict.reason,
    });
    // Policy settlement hook takes precedence (e.g. switch_model hold_and_retry
    // with a configured studioHoldMs / probeBackAfterMs).
    if (this.maybeHoldTurnSettlement(
      workerName,
      undefined,
      state,
      {
        toolCallCount: observed.lastHopToolCallCount,
        pendingAsk: false,
        pendingBackground: state.activeJobs.length > 0,
        pendingSubtree: state.subtreePending,
        retriesExhausted: false,
        thinkingDowngradeExhausted: true,
        quotaHalted: false,
        httpStatus: 200,
        allowPendingWork: true,
        promptOverride: promptText,
        degenerationDetected: true,
        degenerationReason: verdict.reason,
        degenerationMaxReplays: maxReplays,
      },
    )) {
      this.degenerationReplayAttemptsByTask.set(replayKey, attempts + 1);
      return true;
    }
    const target = this.resolveModelOnErrorRule(rule, binding, ctx, activeTaskId);
    if (!target.nextModel) return false;
    if (target.studioHoldMs && target.studioHoldMs > 0) {
      this.scheduleStudioRestore(workerName, target.studioHoldMs, binding.model ?? "");
    }
    this.emitErrorRuleEvent("web_studio_switched", workerName, {
      ruleId: rule.id,
      fromModel: binding.model,
      toModel: target.nextModel,
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
    });
    this.degenerationReplayAttemptsByTask.set(replayKey, attempts + 1);
    this.scheduleCooldownFallback(workerName, target.nextModel, binding.model ?? "", {
      promptText,
      activeTaskId,
    });
    return true;
  }

  /** Resolve a healthy alternate model / halt decision from the policy rule hook. */
  private resolveModelOnErrorRule(
    rule: ErrorRule,
    binding: WorkerBinding,
    ctx: ErrorRuleEvalContext,
    activeTaskId?: string,
  ): {
    nextModel?: string;
    halt?: boolean;
    marker?: string;
    reason?: string;
    cooldownMs?: number;
    studioHoldMs?: number;
  } {
    const policy = this.activePolicy;
    const hook = policy?.resolveModelOnErrorRule;
    if (typeof hook !== "function") return {};
    try {
      return hook.call(policy, {
        rule,
        model: binding.model,
        profile: binding.profile,
        workerName: binding.name,
        backend: binding.backend,
        catalog: this.modelCatalogByWorker.get(binding.name) ??
          (activeTaskId ? this.modelCatalogByWorker.get(binding.name) : undefined),
        action: rule.onExhausted.action,
      }) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Unified terminal error outlet. Returns true when a cooldown fallback was
   * scheduled with automatic prompt recovery, in which case the caller must not
   * overwrite the recovering worker with a terminal error status or settle notice.
   */
  private markError(
    workerName: string,
    errorMessage: string,
    options: { allowAutoFallback?: boolean; rule?: ErrorRule; ruleExhausted?: boolean } = {},
  ): boolean {
    const rule = options.rule;
    const housekeeping = this.housekeepingWorkers.get(workerName);
    if (housekeeping) {
      housekeeping.outcome = "error";
      housekeeping.clearTimer();
    }
    const ruleAction = rule?.onExhausted.action;
    const binding = this.store.getWorker(workerName);
    const ruleCtx = binding ? this.buildErrorRuleContext(workerName, errorMessage) : undefined;
    const ruleTarget = rule && binding && ruleCtx
      ? this.resolveModelOnErrorRule(rule, binding, ruleCtx, this.activeTaskByWorker.get(workerName))
      : undefined;
    let allowAutoFallback = options.allowAutoFallback !== false;
    let quotaHaltMarker: string | undefined;
    if (ruleAction === "halt_and_escalate") allowAutoFallback = false;
    if (ruleAction === "quota_fallback" && (ruleTarget?.halt || !ruleTarget?.nextModel)) {
      // Leaving the free pool for a paid model is forbidden: halt & escalate.
      allowAutoFallback = false;
      quotaHaltMarker = ruleTarget?.marker ?? "[QUOTA_EXHAUSTED_HALTED]";
    }
    if (options.ruleExhausted && rule) {
      this.emitErrorRuleEvent("error_rule_exhausted", workerName, {
        ruleId: rule.id,
        action: ruleAction,
        ...(ruleTarget?.reason ? { reason: ruleTarget.reason } : {}),
      });
    }
    const plugin = binding ? this.registry.resolve(binding.backend) : undefined;
    const classified = plugin?.classifyError
      ? plugin.classifyError(errorMessage)
      : classifyCommonError(errorMessage);
    const isPiRpc = Boolean(binding && this.isPiRpcWorker(binding.backend));
    const resolvedSuppression = binding
      ? this.resolveAutoFallbackSuppression(workerName, binding, errorMessage, classified)
      : { autoFallbackSuppressed: false };
    const suppression = resolvedSuppression.suppression;
    const autoFallbackSuppressed =
      resolvedSuppression.autoFallbackSuppressed || quotaHaltMarker !== undefined;
    const suppressionMarker = resolvedSuppression.suppressionMarker ?? quotaHaltMarker;
    const suppressionReason =
      resolvedSuppression.suppressionReason ??
      (quotaHaltMarker !== undefined
        ? "Free-tier pool exhausted; auto-fallback to a paid model suppressed"
        : undefined);
    if (quotaHaltMarker !== undefined) {
      this.quotaHaltedByWorker.set(workerName, quotaHaltMarker);
    }

    const shouldRecordCooldown =
      allowAutoFallback &&
      isPiRpc &&
      (!autoFallbackSuppressed || suppression?.skipCooldown === false);
    const cooldownResult = shouldRecordCooldown
      ? this.modelPriority.recordError(binding!.model, classified, {
          profile: binding!.profile,
          catalog: this.modelCatalogByWorker.get(workerName),
          backend: binding!.backend,
          workerName,
        })
      : { triggered: false };
    const currentModel = binding?.model;
    const normalizeModel = (model?: string): string =>
      (this.modelPriority.normalizeModelId?.(model) ?? model?.trim() ?? "").toLowerCase();
    // M10 retry cycles may return the canonical failed model as `fallbackModel`;
    // never treat a same-model result as a real fallback.
    const sameModelFallback = Boolean(
      cooldownResult.fallbackModel &&
        currentModel &&
        normalizeModel(cooldownResult.fallbackModel) === normalizeModel(currentModel),
    );
    const fallbackModel =
      allowAutoFallback &&
      !autoFallbackSuppressed &&
      ruleTarget?.nextModel &&
      currentModel &&
      normalizeModel(ruleTarget.nextModel) !== normalizeModel(currentModel)
        ? ruleTarget.nextModel
        : allowAutoFallback &&
            !autoFallbackSuppressed &&
            cooldownResult.triggered &&
            cooldownResult.fallbackModel &&
            !sameModelFallback
          ? cooldownResult.fallbackModel
          : undefined;
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const lastPrompt = this.lastPromptByWorker.get(workerName);
    const adapter = this.adapters.get(workerName);
    const canAutoRecover = Boolean(
      (options.rule !== undefined || this.isErrorRulesAutoRecoverEnabled()) &&
        fallbackModel &&
        binding &&
        isPiRpc &&
        adapter?.setModel &&
        typeof adapter.prompt === "function" &&
        lastPrompt &&
        !this.quotaHaltedByWorker.has(workerName) &&
        this.pendingAsksFor(workerName).length === 0 &&
        this.getBlockingBgJobs(workerName).length === 0 &&
        !this.subtreeHasPending(workerName) &&
        !this.explicitAbortPending.has(workerName) &&
        !this.modelSwitchAbortByWorker.has(workerName) &&
        !this.isPaused() &&
        !this.disposed &&
        !this.pendingModelOpByWorker.has(workerName) &&
        !this.housekeepingWorkers.has(workerName),
    );
    if (canAutoRecover) {
      if (ruleTarget?.studioHoldMs && ruleTarget.studioHoldMs > 0 && currentModel) {
        this.scheduleStudioRestore(workerName, ruleTarget.studioHoldMs, currentModel);
      }
      this.emitErrorRuleEvent("web_studio_switched", workerName, {
        ...(rule ? { ruleId: rule.id } : {}),
        ...(currentModel ? { fromModel: currentModel } : {}),
        toModel: fallbackModel,
        ...(activeTaskId ? { taskId: activeTaskId } : {}),
      });
      this.scheduleCooldownFallback(workerName, fallbackModel!, currentModel!, {
        promptText: lastPrompt!,
        activeTaskId,
      });
      return true;
    }

    // A fresh error supersedes any earlier heal anchor; future verification must
    // not treat this real error as an old transcript artifact.
    this.healedErrorAnchorByWorker.delete(workerName);
    this.lastErrorByWorker.set(workerName, errorMessage);
    const now = Date.now();
    const workPatch = this.workTimerTransitionPatch(workerName, binding?.status, "error", now);
    this.store.updateWorker(workerName, {
      status: "error",
      lastError: errorMessage,
      ...workPatch,
      stateUpdatedAt: now,
    });
    if (activeTaskId) {
      this.store.updateTask(activeTaskId, {
        lastError: errorMessage,
        stateUpdatedAt: Date.now(),
      });
    }
    this.live.setActivity(workerName, `Error: ${errorMessage}`, activeTaskId, true);
    this.notifyUiChange(true);

    if (fallbackModel && currentModel) {
      this.scheduleCooldownFallback(workerName, fallbackModel, currentModel);
    }

    if (autoFallbackSuppressed) {
      this.quotaHaltedByWorker.set(
        workerName,
        suppressionMarker ?? "[QUOTA_EXHAUSTED_HALTED]",
      );
      const markerPart = suppressionMarker ? `${suppressionMarker} ` : "";
      const modelPart = binding?.model ?? "current model";
      const reasonPart = suppressionReason ? ` (${suppressionReason})` : "";
      this.live.appendNotice(
        workerName,
        `⏸ ${markerPart}Auto-fallback suppressed; preserving ${modelPart} and session in place${reasonPart}`,
        {
          taskId: activeTaskId,
          activity: suppressionMarker
            ? `${suppressionMarker} halted on ${modelPart}`
            : `halted on ${modelPart} (auto-fallback suppressed)`,
          clearRunTimer: true,
        },
      );
      this.notifyUiChange(true);
    }

    const dedupeKey = `${workerName}:${activeTaskId ?? "none"}:${errorMessage}`;
    const snap = this.live.getSnapshot(workerName, 6);
    const cooldownPayload = cooldownResult.triggered
      ? {
          cooldownTriggered: true as const,
          ...(!autoFallbackSuppressed && cooldownResult.fallbackModel
            ? { fallbackModel: cooldownResult.fallbackModel }
            : {}),
        }
      : {};
    const suppressionPayload = autoFallbackSuppressed
      ? {
          autoFallbackSuppressed: true as const,
          ...(suppressionMarker ? { suppressionMarker } : {}),
          ...(suppressionReason ? { suppressionReason } : {}),
        }
      : {};
    this.emitRoutedError(workerName, errorMessage, {
      classified,
      activeTaskId,
      binding,
      cooldownPayload,
      suppressionPayload,
      tailLines: snap.lines,
      dedupeKey,
    });
    if (housekeeping) {
      // Never short-circuit housekeeping drain on an error settlement.
      void this.trackWriteOp(this.settleAndMaybePrune(workerName));
    }
    return false;
  }

  private async settleAndMaybePrune(workerName: string): Promise<void> {
    const existing = this.settleInFlightByWorker.get(workerName);
    if (existing) {
      await existing;
      return;
    }
    const settlePhase = (async () => {
      const deliveryPromise = this.deliverTurnSettled(workerName);
      if (this.pendingPhysicalPrune.has(workerName)) {
        await this.maybeRunPhysicalPrune(workerName, { waitForDelivery: deliveryPromise });
      }
      // Always ensure deliverTurnSettled finished (even if maybeRunPhysicalPrune joined an
      // already-in-flight prune that cleared pendingPhysicalPrune before awaiting deliveryPromise).
      await deliveryPromise;
    })().finally(() => {
      if (this.settleInFlightByWorker.get(workerName) === settlePhase) {
        this.settleInFlightByWorker.delete(workerName);
      }
    });
    this.settleInFlightByWorker.set(workerName, settlePhase);
    await settlePhase;
    // M10.3 Track A: release settleInFlightByWorker BEFORE draining so a newly launched
    // task's own settlement (even fast/same-tick) is never swallowed by the prior gate.
    await this.drainQueuedHousekeepingTask(workerName);
    // A detour probe-back that expired while the worker was running is deferred to settle.
    if (this.detourStateByWorker.get(workerName)?.probeBackPending) {
      await this.runDetourProbeBack(workerName);
    }
  }

  private async deliverTurnSettled(workerName: string): Promise<void> {
    if (this.inFlightDelivery.has(workerName)) return;

    const taskId = this.activeTaskByWorker.get(workerName);
    const housekeeping = this.housekeepingWorkers.get(workerName);
    const binding = this.store.getWorker(workerName);
    if (!binding) {
      this.directSteerWokenPendingIdle.delete(workerName);
      return;
    }

    const observed =
      this.finalAssistantByWorker.get(workerName) ??
      (this.lastAssistantText.has(workerName)
        ? {
            text: this.lastAssistantText.get(workerName) ?? "",
            timestamp: this.turnStartedAt.get(workerName) ?? Date.now(),
            key: `fallback:${this.turnStartedAt.get(workerName) ?? 0}`,
            lastHopToolCallCount: 0,
            lastHopHasThinking: false,
            lastHopOutputTokens: estimateConservativeTokens(
              this.lastAssistantText.get(workerName) ?? "",
            ),
          }
        : undefined);
    if (!observed) {
      this.directSteerWokenPendingIdle.delete(workerName);
      return;
    }

    const sourceTimestamp = observed.timestamp;
    const lastAt = binding.lastProcessedOutputAt ?? 0;
    if (sourceTimestamp < lastAt) {
      this.directSteerWokenPendingIdle.delete(workerName);
      return;
    }
    if (
      sourceTimestamp === lastAt &&
      observed.key === binding.lastProcessedOutputKey
    ) {
      this.directSteerWokenPendingIdle.delete(workerName);
      return;
    }

    const startedAtForThisTurn = this.turnStartedAt.get(workerName);
    this.inFlightDelivery.add(workerName);
    try {
      const wokenFromPendingIdle = this.directSteerWokenPendingIdle.delete(workerName);
      const now = Date.now();
      const task = taskId ? this.store.getTask(taskId) : undefined;
      const errorMessage = observed.error ?? this.lastErrorByWorker.get(workerName);
      const deferredError = this.deferredErrorByWorker.get(workerName);
      const deferredMatches =
        deferredError &&
        (!deferredError.taskId || !taskId || deferredError.taskId === taskId);
      const deferSuppressesFailedNotice = Boolean(errorMessage && deferredMatches);
      let taskStatus: TaskStatus = task?.status ?? "SETTLED";
      const pendingJobs = this.getActiveBgJobs(workerName);
      const blockingJobs = this.getBlockingBgJobs(workerName);
      const hasAsk = this.pendingAsksFor(workerName).length > 0;
      const subtreePending = this.subtreeHasPending(workerName);
      const hasOpenTask = Boolean(task && !TERMINAL_STATUSES.has(task.status));
      const settledWorkerState: TaskWorkerState = hasAsk
        ? "waiting_ask_tool"
        : hasOpenTask && (blockingJobs.length > 0 || subtreePending)
          ? "pending_idle"
          : "idle";
      if (housekeeping) {
        housekeeping.outcome = errorMessage ? "error" : "settled";
      }

      const previewPatch = this.buildMessagePreviewPatch(workerName, observed.text, now);
      if (task && !TERMINAL_STATUSES.has(task.status)) {
        if (errorMessage && deferSuppressesFailedNotice) {
          // Keep the task recoverable while the error is deferred; timeout or
          // escalateWorkerError will mark it FAILED and clear activeTaskByWorker.
          taskStatus = task.status;
          if (Object.keys(previewPatch).length > 0) {
            this.store.updateWorker(workerName, previewPatch);
          }
        } else if (errorMessage) {
          taskStatus = "FAILED";
          this.store.updateTask(taskId!, {
            status: "FAILED",
            workerState: "error",
            lastError: errorMessage,
            lastAssistantText: observed.text || task.lastAssistantText,
            settledAt: now,
            stateUpdatedAt: now,
          });
          this.store.updateWorker(workerName, {
            status: "error",
            lastError: errorMessage,
            ...this.workTimerTransitionPatch(workerName, binding.status, "error", now),
            ...previewPatch,
            stateUpdatedAt: now,
          });
        } else if (settledWorkerState === "idle") {
          // Only a truly idle turn settles the task. pending_idle / waiting_ask_tool
          // keep the task running so a later convergence can still deliver the result.
          taskStatus = "SETTLED";
          this.store.updateTask(taskId!, {
            status: "SETTLED",
            workerState: "idle",
            ...(pendingJobs.length > 0 ? { pendingJobs } : {}),
            lastError: undefined,
            lastAssistantText: observed.text || task.lastAssistantText,
            settledAt: now,
            stateUpdatedAt: now,
          });
          this.store.updateWorker(workerName, {
            status: "idle",
            lastError: undefined,
            ...this.workTimerTransitionPatch(workerName, binding.status, "idle", now),
            ...previewPatch,
            stateUpdatedAt: now,
          });
        } else {
          taskStatus = task.status;
          this.store.updateTask(taskId!, {
            workerState: settledWorkerState,
            ...(pendingJobs.length > 0 ? { pendingJobs } : {}),
            lastAssistantText: observed.text || task.lastAssistantText,
            stateUpdatedAt: now,
          });
          this.store.updateWorker(workerName, {
            status: settledWorkerState,
            lastError: undefined,
            ...this.workTimerTransitionPatch(workerName, binding.status, settledWorkerState, now),
            ...previewPatch,
            stateUpdatedAt: now,
          });
        }
      } else if (Object.keys(previewPatch).length > 0) {
        this.store.updateWorker(workerName, previewPatch);
      }

      const telemetry = this.telemetryByWorker.get(workerName) ?? newTelemetry();
      if (taskId && TERMINAL_STATUSES.has(taskStatus)) {
        this.splitChallengeRoundsByTask.delete(taskId);
      }
      const turnOutput = this.turnOutputTokensByWorker.get(workerName);
      const notice: TurnSettledNotice = {
        worker: workerName,
        ...(taskId ? { taskId } : {}),
        replyTo: task?.spec.replyTo ?? binding.parent ?? this.getRootActor(),
        text: observed.text,
        sourceTimestamp,
        aborted: this.abortedByWorker.has(workerName),
        ...(errorMessage ? { error: errorMessage } : {}),
        telemetry: serializeTelemetry(telemetry),
        model: binding.model,
        taskStatus,
        ...(pendingJobs.length > 0 ? { pendingJobs } : {}),
        ...(turnOutput
          ? {
              turnOutputTokens: turnOutput.tokens,
              turnOutputTokensEstimated: turnOutput.estimated,
            }
          : {}),
      };

      const pendingErr = this.pendingErrorNoticeByWorker.get(workerName);
      if (pendingErr) {
        this.pendingErrorNoticeByWorker.delete(workerName);
        await pendingErr;
      }

      const bindingPolicy = findProfilePolicy(this.topology, binding.profile);
      const suppressPolicy = Boolean(
        bindingPolicy?.suppressPendingIdleNotice ??
          bindingPolicy?.canSpawnChildren ??
          binding.capabilityBook?.canSpawnSubworkers,
      );
      const suppressPendingIdleNotice =
        settledWorkerState === "pending_idle" &&
        (suppressPolicy || wokenFromPendingIdle);
      // silentLifecycle: suppress passive onTurnSettled entirely (TUI live output,
      // ledger/watermark bookkeeping, and active advisory_steer stay available).
      const silentLifecycle = bindingPolicy?.silentLifecycle === true;
      // A successful recovery settles the task normally with zero error noise to parent.
      if (taskStatus === "SETTLED" && deferredError) {
        this.clearDeferredError(workerName);
      }
      // Always clear the boundary flag, even when this settlement is suppressed.
      const boundaryAlreadyNotified = this.suppressedBoundaryDirectSteerNotice.delete(workerName);
      if (
        !suppressPendingIdleNotice &&
        !silentLifecycle &&
        !deferSuppressesFailedNotice &&
        !housekeeping
      ) {
        if (!boundaryAlreadyNotified) {
          this.consumePendingDirectSteerForBoundary(
            workerName,
            settledWorkerState === "waiting_ask_tool"
              ? "waiting_ask_tool"
              : errorMessage
                ? "error"
                : "settled_in_first_turn",
          );
          await this.options.onTurnSettled?.(notice);
        }
      }
      const toolNames = telemetry.tools.map((tool) => tool.toolName);
      this.emitBridgeEvent({
        type: "turn_settled",
        worker: workerName,
        at: Date.now(),
        ...(taskId ? { taskId } : {}),
        ...(binding.model ? { model: binding.model } : {}),
        taskStatus,
        replyTo: notice.replyTo,
        sourceTimestamp,
        toolNames,
        ...(errorMessage ? { errorMessage } : {}),
        ...(turnOutput
          ? {
              turnOutputTokens: turnOutput.tokens,
              turnOutputTokensEstimated: turnOutput.estimated,
            }
          : {}),
      });
      this.settlementHoldAttemptsByWorker.delete(workerName);
      // The host may have suspended this worker while the parent notice was in
      // flight. Never write stale state into the freshly rewritten session file.
      if (this.isWorkerStopped(workerName)) return;
      this.refreshParentAfterChildSettle(workerName);
      // M10.7.1: after the child's own settlement and parent notifications have run,
      // re-evaluate pending_idle ancestors so direct-child active/bg guards converge
      // promptly without deadlock. Never run this before notifyParent (synthesis wake).
      this.reconcilePendingIdleTree();

      const latest = this.store.getWorker(workerName);
      if (latest && (latest.lastProcessedOutputAt ?? 0) <= sourceTimestamp) {
        this.store.updateWorker(workerName, {
          lastProcessedOutputAt: sourceTimestamp,
          lastProcessedOutputKey: observed.key,
          stateUpdatedAt: Date.now(),
        });
      }
      if (
        taskId &&
        settledWorkerState === "idle" &&
        !deferSuppressesFailedNotice &&
        this.activeTaskByWorker.get(workerName) === taskId
      ) {
        // pending_idle / waiting_ask_tool keep the task active for a later convergence.
        this.activeTaskByWorker.delete(workerName);
      }
      await this.store.appendLedger("turn_settled_delivered", {
        worker: workerName,
        taskId,
        sourceTimestamp,
        replyTo: notice.replyTo,
        toolFiles: notice.telemetry.files.length,
        toolBashes: notice.telemetry.bash.length,
        ...(housekeeping ? { housekeeping: true } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.live.appendNotice(workerName, `✗ Failed to deliver settled turn: ${msg}`, {
        activity: `delivery failed: ${msg}`,
      });
      this.notifyUiChange(true);
    } finally {
      this.inFlightDelivery.delete(workerName);
      if (this.turnStartedAt.get(workerName) === startedAtForThisTurn) {
        this.turnStartedAt.delete(workerName);
      }
      this.syncLeafIdleSuspendTimer(workerName);
    }
  }

  private clearDetourProbeTimer(workerName: string): void {
    const entry = this.detourProbeTimers.get(workerName);
    if (!entry) return;
    this.detourProbeTimers.delete(workerName);
    entry.cancel();
  }

  private scheduleDetourProbeBack(workerName: string, delayMs: number): void {
    this.clearDetourProbeTimer(workerName);
    if (this.disposed) return;
    let settled = false;
    const entry = {
      timer: undefined as unknown as PauseAwareTimer,
      cancel: () => {
        settled = true;
        entry.timer.cancel();
      },
    };
    entry.timer = new PauseAwareTimer(() => {
      if (settled) return;
      settled = true;
      if (this.detourProbeTimers.get(workerName) === entry) {
        this.detourProbeTimers.delete(workerName);
      }
      if (this.disposed) return;
      this.runTrackedTimerOp(() => this.runDetourProbeBack(workerName));
    }, Math.max(0, Math.floor(delayMs)));
    this.detourProbeTimers.set(workerName, entry);
  }

  /**
   * Bare detour model switch used by settlement hold: resolves the target model and calls
   * adapter.setModel directly. Never passes interrupt:true, never arms modelSwitchAbortByWorker,
   * and never sets pinnedModel:true. Unpinned thinking levels are recomputed for the new model.
   */
  private async performDetourModelSwitch(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
    targetModel: string,
    decision: Pick<TurnSettlementHoldDecision, "reason" | "marker" | "probeBackAfterMs">,
  ): Promise<void> {
    // Drain pending model/prune ops outside runSerializedModelOp so we never wait on
    // housekeepingGateByWorker while holding pendingModelOpByWorker.
    await this.awaitPendingModelOp(workerName);
    await this.awaitPendingPhysicalPrune(workerName);
    return this.runSerializedModelOp(workerName, async () => {
      const binding = this.store.getWorker(workerName);
      if (!binding || binding.status === "offline" || this.isWorkerStopped(workerName)) {
        throw new Error(`Worker ${workerName} is no longer online for detour model switch`);
      }
      // Re-check interrupts after waiting on pending model/prune ops.
      if (this.explicitAbortPending.has(workerName) || this.modelSwitchAbortByWorker.has(workerName)) {
        throw new Error(`Worker ${workerName} detour model switch cancelled by interrupt`);
      }
      if (!adapter.setModel) {
        throw new Error(`Worker ${workerName} runtime does not support setModel`);
      }
      const beforeState = await this.getAdapterState(workerName).catch(() => undefined);
      const originalModel = binding.model ?? formatRpcModel(beforeState?.model);
      const target = await this.resolveModelTarget(adapter, targetModel, workerName);
      const applied = await adapter.setModel(target.provider, target.modelId);
      const appliedModel =
        applied?.provider && applied?.id
          ? `${applied.provider}/${applied.id}`
          : `${target.provider}/${target.modelId}`;
      const state = await this.getAdapterState(workerName).catch(() => undefined);
      const priorDesired =
        this.desiredThinkingByWorker.get(workerName) ??
        binding.desiredThinkingLevel ??
        DEFAULT_THINKING_LEVEL;
      const desiredThinking =
        binding.pinnedThinkingLevel === true
          ? priorDesired
          : (this.resolveDefaultThinkingForModel(appliedModel, binding.profile, binding.backend) ??
            priorDesired);
      this.desiredThinkingByWorker.set(workerName, desiredThinking);
      const clamped = await this.clampAndApplyThinkingLevel(
        workerName,
        binding.backend,
        adapter,
        appliedModel,
        state?.model,
        desiredThinking,
        state?.thinkingLevel as WorkerThinkingLevel | undefined,
      );
      if (this.isWorkerStopped(workerName)) return;
      this.store.updateWorker(workerName, {
        model: appliedModel,
        thinkingLevel: clamped.thinkingLevel,
        desiredThinkingLevel: desiredThinking,
        stateUpdatedAt: Date.now(),
      });
      this.bumpTurnGeneration(workerName);
      this.clearDeferredError(workerName);
      const probeBackAfterMs = Math.max(
        1,
        Math.round(
          typeof decision.probeBackAfterMs === "number" && Number.isFinite(decision.probeBackAfterMs)
            ? decision.probeBackAfterMs
            : DEFAULT_DETOUR_PROBE_BACK_MS,
        ),
      );
      const existing = this.detourStateByWorker.get(workerName);
      const detourState: DetourState = {
        ...(existing?.originalModel ?? originalModel
          ? { originalModel: existing?.originalModel ?? originalModel }
          : {}),
        detourModel: appliedModel,
        probeBackAfterMs,
        probeBackPending: false,
        observationPendingStart: false,
        observationWindowMs: existing?.observationWindowMs ?? DETOUR_OBSERVATION_WINDOW_MS,
        excludedModels: existing?.excludedModels ?? new Set<string>(),
        ...(existing?.lastDetourModel ? { lastDetourModel: existing.lastDetourModel } : {}),
        ...(existing?.observationStartedAt !== undefined
          ? { observationStartedAt: existing.observationStartedAt }
          : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.marker ? { marker: decision.marker } : {}),
      };
      this.detourStateByWorker.set(workerName, detourState);
      if (detourState.originalModel) this.scheduleDetourProbeBack(workerName, probeBackAfterMs);
      this.emitBridgeEvent({
        type: "model_detoured",
        worker: workerName,
        at: Date.now(),
        ...(originalModel ? { fromModel: originalModel } : {}),
        toModel: appliedModel,
        model: appliedModel,
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.marker ? { marker: decision.marker } : {}),
        probeBackAfterMs,
      });
      this.live.appendNotice(
        workerName,
        `⚙ Model detoured to ${appliedModel}${originalModel ? ` (probe back to ${originalModel} in ${Math.round(probeBackAfterMs / 1000)}s)` : ""}`,
        { activity: `detour -> ${appliedModel}` },
      );
      this.notifyUiChange(true);
      await this.store.appendLedger("worker_model_detoured", {
        worker: workerName,
        fromModel: originalModel,
        toModel: appliedModel,
        probeBackAfterMs,
      });
    });
  }

  /**
   * Detour probe-back: restores the original model with a bare setModel after the detour
   * timer expires. Running workers defer to settle; idle/pending_idle probe back immediately.
   * A successful probe-back arms the 5m observation window starting at the first agent_start.
   */
  private async runDetourProbeBack(workerName: string): Promise<void> {
    const initialState = this.detourStateByWorker.get(workerName);
    if (!initialState?.originalModel) return;
    const initialBinding = this.store.getWorker(workerName);
    const initialAdapter = this.adapters.get(workerName);
    if (
      !initialBinding ||
      !initialAdapter ||
      initialBinding.status === "offline" ||
      this.isWorkerStopped(workerName)
    ) {
      this.clearDetourProbeTimer(workerName);
      this.detourStateByWorker.delete(workerName);
      return;
    }
    if (initialBinding.status !== "idle" && initialBinding.status !== "pending_idle") {
      initialState.probeBackPending = true;
      return;
    }
    // Drain pending model/prune ops outside runSerializedModelOp so we never wait on
    // housekeepingGateByWorker while holding pendingModelOpByWorker.
    await this.awaitPendingModelOp(workerName);
    await this.awaitPendingPhysicalPrune(workerName);
    return this.runSerializedModelOp(workerName, async () => {
      const state = this.detourStateByWorker.get(workerName);
      if (!state?.originalModel) return;
      const binding = this.store.getWorker(workerName);
      const adapter = this.adapters.get(workerName);
      if (!binding || !adapter || binding.status === "offline" || this.isWorkerStopped(workerName)) {
        this.clearDetourProbeTimer(workerName);
        this.detourStateByWorker.delete(workerName);
        return;
      }
      const rpcState = await this.getAdapterState(workerName).catch(() => undefined);
      const running =
        rpcState?.isStreaming === true ||
        binding.status === "waiting_llm" ||
        binding.status === "running_tool" ||
        binding.status === "starting";
      if (running || (binding.status !== "idle" && binding.status !== "pending_idle")) {
        state.probeBackPending = true;
        return;
      }
      // Re-check interrupts after waiting on pending model/prune ops.
      if (this.explicitAbortPending.has(workerName) || this.modelSwitchAbortByWorker.has(workerName)) {
        state.probeBackPending = true;
        return;
      }
      const latest = this.store.getWorker(workerName);
      if (!latest || this.isWorkerStopped(workerName)) return;
      if (latest.status !== "idle" && latest.status !== "pending_idle") {
        state.probeBackPending = true;
        return;
      }
      const postState = await this.getAdapterState(workerName).catch(() => undefined);
      if (postState?.isStreaming) {
        state.probeBackPending = true;
        return;
      }
      const originalModel = state.originalModel;
      const detourModel = state.detourModel;
      try {
        if (!adapter.setModel) {
          throw new Error(`Worker ${workerName} runtime does not support setModel`);
        }
        const target = await this.resolveModelTarget(adapter, originalModel, workerName);
        const applied = await adapter.setModel(target.provider, target.modelId);
        const appliedModel =
          applied?.provider && applied?.id
            ? `${applied.provider}/${applied.id}`
            : `${target.provider}/${target.modelId}`;
        const afterState = await this.getAdapterState(workerName).catch(() => undefined);
        const priorDesired =
          this.desiredThinkingByWorker.get(workerName) ??
          latest.desiredThinkingLevel ??
          DEFAULT_THINKING_LEVEL;
        const desiredThinking =
          latest.pinnedThinkingLevel === true
            ? priorDesired
            : (this.resolveDefaultThinkingForModel(appliedModel, latest.profile, latest.backend) ??
              priorDesired);
        this.desiredThinkingByWorker.set(workerName, desiredThinking);
        const clamped = await this.clampAndApplyThinkingLevel(
          workerName,
          latest.backend,
          adapter,
          appliedModel,
          afterState?.model,
          desiredThinking,
          afterState?.thinkingLevel as WorkerThinkingLevel | undefined,
        );
        if (this.isWorkerStopped(workerName)) return;
        this.store.updateWorker(workerName, {
          model: appliedModel,
          thinkingLevel: clamped.thinkingLevel,
          desiredThinkingLevel: desiredThinking,
          stateUpdatedAt: Date.now(),
        });
        if (detourModel) state.excludedModels.add(detourModel);
        state.originalModel = undefined;
        state.detourModel = undefined;
        state.probeBackPending = false;
        state.lastDetourModel = detourModel;
        state.observationStartedAt = undefined;
        state.observationPendingStart = true;
        this.emitBridgeEvent({
          type: "probe_back_succeeded",
          worker: workerName,
          at: Date.now(),
          ...(detourModel ? { fromModel: detourModel } : {}),
          toModel: appliedModel,
          model: appliedModel,
        });
        this.live.appendNotice(
          workerName,
          `↩ Probe-back restored ${appliedModel}${detourModel ? ` (detour ${detourModel})` : ""}`,
          { activity: `probe-back -> ${appliedModel}` },
        );
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_probe_back_succeeded", {
          worker: workerName,
          fromModel: detourModel,
          toModel: appliedModel,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        state.probeBackPending = false;
        state.originalModel = undefined;
        state.detourModel = undefined;
        state.observationPendingStart = false;
        // Probe-back failed, so the worker stays on the detour model: do not record it as an
        // excluded temporary model (no observation window is active to clear it later).
        this.emitBridgeEvent({
          type: "probe_back_failed",
          worker: workerName,
          at: Date.now(),
          ...(detourModel ? { fromModel: detourModel } : {}),
          toModel: originalModel,
          reason: msg,
        });
        this.live.appendNotice(workerName, `⚠ Probe-back failed: ${msg}`, {
          activity: "probe-back failed",
        });
        this.notifyUiChange(true);
        await this.store.appendLedger("worker_probe_back_failed", {
          worker: workerName,
          toModel: originalModel,
          error: msg,
        });
      }
    });
  }

  private deriveTurnHttpStatus(errorMessage?: string, classified?: ClassifiedError): number | undefined {
    if (!errorMessage && !classified?.message) return undefined;
    const text = `${classified?.message ?? ""} ${errorMessage ?? ""}`;
    // Recognize explicit upstream HTTP status codes in any common shape:
    // "HTTP 502", "HTTP/1.1 502", "status=502", "502: {...}", "upstream 502".
    // Word boundaries prevent 4-digit numbers from matching.
    const match = text.match(
      /(?:https?\/\d(?:\.\d)?[\s:]+|http[\s/:=-]*|status[\s:=]+|upstream[\s:]+)?\b([45]\d{2})\b/i,
    );
    // Unknown status must stay undefined so message-based fatal/overflow rules still match.
    return match ? Number(match[1]) : undefined;
  }

  /**
   * Evaluate the optional policy settlement hook. Returns true when the settlement is held
   * (no markError / no settleAndMaybePrune) and a retry has been scheduled.
   * Priority order: explicit/modelSwitch abort & pending work are already excluded by the caller;
   * thinkingDowngrade / inPlaceRetry ran before; auto-fallback suppression wins over hold.
   */
  private maybeHoldTurnSettlement(
    workerName: string,
    observedError: string | undefined,
    state: { asks: PendingWorkerAsk[]; activeJobs: PendingJob[]; subtreePending: boolean },
    signals: {
      toolCallCount?: number;
      pendingAsk?: boolean;
      pendingBackground?: boolean;
      pendingSubtree?: boolean;
      retriesExhausted?: boolean;
      thinkingDowngradeExhausted?: boolean;
      quotaHalted?: boolean;
      httpStatus?: number;
      allowPendingWork?: boolean;
      promptOverride?: string;
      degenerationDetected?: boolean;
      degenerationReason?: string;
      degenerationMaxReplays?: number;
    } = {},
  ): boolean {
    if (this.getStoppedWaiting(workerName)) return false;
    const pendingAsk = signals.pendingAsk ?? state.asks.length > 0;
    const pendingBackground = signals.pendingBackground ?? state.activeJobs.length > 0;
    const pendingSubtree = signals.pendingSubtree ?? state.subtreePending;
    if ((pendingAsk || pendingBackground || pendingSubtree) && !signals.allowPendingWork) return false;
    const binding = this.store.getWorker(workerName);
    const adapter = this.adapters.get(workerName);
    if (!binding || !adapter) return false;
    if (!this.isPiRpcWorker(binding.backend)) return false;
    const evaluate = this.modelPriority.evaluateTurnSettlement;
    if (typeof evaluate !== "function") return false;
    const plugin = this.registry.resolve(binding.backend);
    const classified = observedError
      ? plugin?.classifyError
        ? plugin.classifyError(observedError)
        : classifyCommonError(observedError)
      : undefined;
    const suppressionResult =
      observedError && classified
        ? this.resolveAutoFallbackSuppression(workerName, binding, observedError, classified)
        : undefined;
    if (suppressionResult?.autoFallbackSuppressed) return false;
    const quotaHalted =
      signals.quotaHalted ??
      suppressionResult?.autoFallbackSuppressed ??
      this.quotaHaltedByWorker.has(workerName);
    const toolCallCount = signals.toolCallCount ?? this.getTurnToolCallCount(workerName);
    const httpStatus = signals.httpStatus ?? this.deriveTurnHttpStatus(observedError, classified);
    const commonSignals = {
      toolCallCount,
      pendingAsk,
      pendingBackground,
      pendingSubtree,
      ...(signals.retriesExhausted !== undefined
        ? { retriesExhausted: signals.retriesExhausted }
        : {}),
      ...(signals.thinkingDowngradeExhausted !== undefined
        ? { thinkingDowngradeExhausted: signals.thinkingDowngradeExhausted }
        : {}),
      quotaHalted,
      httpStatus,
    };
    const attemptsSoFar =
      signals.degenerationDetected === true
        ? (this.degenerationReplayAttemptsByTask.get(
            this.degenerationTaskKey(workerName, this.activeTaskByWorker.get(workerName)),
          ) ?? 0)
        : (this.settlementHoldAttemptsByWorker.get(workerName) ?? 0);
    const detour = this.detourStateByWorker.get(workerName);
    const now = this.activeNow();
    let observationActive = false;
    if (detour) {
      if (detour.observationStartedAt !== undefined) {
        if (now - detour.observationStartedAt < detour.observationWindowMs) {
          observationActive = true;
        } else {
          // Observation window expired: the previous temporary model may be used again.
          detour.observationStartedAt = undefined;
          detour.lastDetourModel = undefined;
          detour.excludedModels.clear();
        }
      }
    }
    const turnOutput = this.turnOutputTokensByWorker.get(workerName);
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const context: TurnSettlementContext = {
      worker: workerName,
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
      profile: binding.profile,
      backend: binding.backend,
      ...(binding.model ? { model: binding.model } : {}),
      ...(observedError ? { errorMessage: observedError } : {}),
      ...(classified ? { classified } : {}),
      ...(turnOutput
        ? { turnOutputTokens: turnOutput.tokens, turnOutputTokensEstimated: turnOutput.estimated }
        : {}),
      ...commonSignals,
      attempt: attemptsSoFar + 1,
      ...(observationActive && detour?.excludedModels.size
        ? { excludedModels: [...detour.excludedModels] }
        : {}),
      observationActive,
      ...(signals.degenerationDetected === true
        ? {
            degenerationDetected: true,
            ...(signals.degenerationReason ? { degenerationReason: signals.degenerationReason } : {}),
            ...(signals.degenerationMaxReplays !== undefined
              ? { degenerationMaxReplays: signals.degenerationMaxReplays }
              : {}),
          }
        : {}),
    };
    let decision: TurnSettlementDecision;
    try {
      decision = evaluate.call(this.modelPriority, context);
    } catch {
      return false;
    }
    if (!decision || decision === "deliver" || decision.action !== "hold_and_retry") return false;
    const maxAttempts =
      typeof decision.maxAttempts === "number" &&
      Number.isFinite(decision.maxAttempts) &&
      decision.maxAttempts >= 1
        ? Math.floor(decision.maxAttempts)
        : DEFAULT_SETTLEMENT_HOLD_MAX_ATTEMPTS;
    if (attemptsSoFar >= maxAttempts) return false;
    let retryMode: "same_model" | "switch_model" =
      decision.retryMode === "switch_model" ? "switch_model" : "same_model";
    let targetModel = decision.targetModel?.trim() || undefined;
    if (
      retryMode === "switch_model" &&
      targetModel &&
      observationActive &&
      detour &&
      detour.excludedModels.size > 0 &&
      [...detour.excludedModels].some((excluded) =>
        modelsMatch(excluded, targetModel, this.modelPriority.normalizeModelId),
      )
    ) {
      // Anti ping-pong: exclude the previous temporary model during the observation window.
      retryMode = "same_model";
      targetModel = undefined;
    }
    if (retryMode === "switch_model" && !targetModel) retryMode = "same_model";

    if (signals.degenerationDetected !== true) {
      this.settlementHoldAttemptsByWorker.set(workerName, attemptsSoFar + 1);
    }
    if (decision.recordCooldown === true && observedError && classified && binding.model) {
      this.modelPriority.recordError(binding.model, classified, {
        profile: binding.profile,
        catalog: this.modelCatalogByWorker.get(workerName),
        backend: binding.backend,
        workerName,
      });
    }
    const delayMs =
      typeof decision.delayMs === "number" && Number.isFinite(decision.delayMs)
        ? Math.max(0, Math.round(decision.delayMs))
        : 0;
    const probeBackAfterMs =
      typeof decision.probeBackAfterMs === "number" && Number.isFinite(decision.probeBackAfterMs)
        ? Math.max(1, Math.round(decision.probeBackAfterMs))
        : undefined;
    this.emitBridgeEvent({
      type: "bridge_event",
      eventType: "error_routing_context",
      worker: workerName,
      at: Date.now(),
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
      ...(binding.model ? { model: binding.model } : {}),
      ...(observedError ? { errorMessage: observedError } : {}),
      ...(classified ? { classified } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.marker ? { marker: decision.marker } : {}),
      retryMode,
      ...(targetModel ? { targetModel } : {}),
      attempt: attemptsSoFar + 1,
      ...commonSignals,
    });
    this.emitBridgeEvent({
      type: "settlement_held",
      worker: workerName,
      at: Date.now(),
      ...(activeTaskId ? { taskId: activeTaskId } : {}),
      ...(binding.model ? { model: binding.model } : {}),
      ...(observedError ? { errorMessage: observedError } : {}),
      ...(classified ? { classified } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.marker ? { marker: decision.marker } : {}),
      retryMode,
      ...(targetModel ? { targetModel } : {}),
      attempt: attemptsSoFar + 1,
      maxAttempts,
      delayMs,
      ...(probeBackAfterMs !== undefined ? { probeBackAfterMs } : {}),
      ...(turnOutput
        ? { turnOutputTokens: turnOutput.tokens, turnOutputTokensEstimated: turnOutput.estimated }
        : {}),
      ...commonSignals,
    });
    this.live.appendNotice(
      workerName,
      `⏸ Settlement held (${attemptsSoFar + 1}/${maxAttempts}): ${decision.reason ?? (retryMode === "switch_model" ? `detour -> ${targetModel}` : "retrying same model")}`,
      { activity: `settlement held (${retryMode})` },
    );
    this.notifyUiChange(true);
    void this.store.appendLedger("turn_settlement_held", {
      worker: workerName,
      attempt: attemptsSoFar + 1,
      maxAttempts,
      retryMode,
      ...(targetModel ? { targetModel } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(observedError ? { error: observedError } : {}),
    });
    this.runTrackedTimerOp(() =>
      this.performSettlementHoldRetry(workerName, adapter, {
        retryMode,
        ...(targetModel ? { targetModel } : {}),
        delayMs,
        ...(decision.promptOverride ? { promptOverride: decision.promptOverride } : {}),
        ...(signals.promptOverride ? { promptOverride: signals.promptOverride } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.marker ? { marker: decision.marker } : {}),
        ...(probeBackAfterMs !== undefined ? { probeBackAfterMs } : {}),
      }),
    );
    return true;
  }

  private async performSettlementHoldRetry(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
    decision: {
      retryMode: "same_model" | "switch_model";
      targetModel?: string;
      delayMs: number;
      promptOverride?: string;
      reason?: string;
      marker?: string;
      probeBackAfterMs?: number;
    },
  ): Promise<void> {
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const now = Date.now();
    this.clearDeferredError(workerName);
    this.lastErrorByWorker.delete(workerName);
    this.finalAssistantByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.turnStartedAt.set(workerName, now);
    this.store.updateWorker(workerName, {
      status: "waiting_llm",
      lastError: undefined,
      ...this.workTimerTransitionPatch(workerName, undefined, "waiting_llm", now),
      stateUpdatedAt: now,
    });
    if (activeTaskId) {
      this.store.updateTask(activeTaskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        lastError: undefined,
        stateUpdatedAt: now,
      });
    }
    this.notifyUiChange(true);
    if (decision.delayMs > 0) {
      const wokeCleanly = await this.sleepInPlaceRetry(workerName, decision.delayMs);
      if (!wokeCleanly) return;
    }
    const currentBinding = this.store.getWorker(workerName);
    if (
      this.disposed ||
      this.adapters.get(workerName) !== adapter ||
      !currentBinding ||
      currentBinding.status === "offline" ||
      this.explicitAbortPending.has(workerName) ||
      this.modelSwitchAbortByWorker.has(workerName)
    ) {
      return;
    }
    const currentTask = activeTaskId ? this.store.getTask(activeTaskId) : undefined;
    if (currentTask && TERMINAL_STATUSES.has(currentTask.status)) return;
    if (decision.retryMode === "switch_model" && decision.targetModel) {
      try {
        await this.performDetourModelSwitch(workerName, adapter, decision.targetModel, decision);
      } catch (error) {
        if (
          this.disposed ||
          this.adapters.get(workerName) !== adapter ||
          this.isWorkerStopped(workerName) ||
          this.explicitAbortPending.has(workerName) ||
          this.modelSwitchAbortByWorker.has(workerName)
        ) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.markError(workerName, msg);
        this.setObjectiveStatus(workerName, "error");
        void this.trackWriteOp(this.settleAndMaybePrune(workerName));
        this.notifyUiChange(true);
        return;
      }
    }
    const taskForPrompt = activeTaskId ? this.store.getTask(activeTaskId) : undefined;
    const promptText =
      decision.promptOverride?.trim() ||
      this.lastPromptByWorker.get(workerName) ||
      (taskForPrompt
        ? buildTaskPrompt(taskForPrompt)
        : "Continue the current objective from the latest checkpoint.");
    this.lastPromptByWorker.set(workerName, promptText);
    try {
      await this.awaitPendingPhysicalPrune(workerName);
      const postPruneBinding = this.store.getWorker(workerName);
      if (
        this.disposed ||
        this.adapters.get(workerName) !== adapter ||
        !postPruneBinding ||
        postPruneBinding.status === "offline" ||
        this.explicitAbortPending.has(workerName) ||
        this.modelSwitchAbortByWorker.has(workerName)
      ) {
        return;
      }
      await adapter.prompt(promptText);
      this.addEstimatedPromptTokens(workerName, promptText);
    } catch (error) {
      if (
        this.disposed ||
        this.adapters.get(workerName) !== adapter ||
        this.explicitAbortPending.has(workerName) ||
        this.modelSwitchAbortByWorker.has(workerName)
      ) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.markError(workerName, msg);
      this.setObjectiveStatus(workerName, "error");
      void this.trackWriteOp(this.settleAndMaybePrune(workerName));
      this.notifyUiChange(true);
    }
  }

  /** Deliver a cross-tree advisory steer to a worker or (with canAdviseRoot) the root proxy. */
  async advisorySteer(
    caller: string,
    target: string,
    message: string,
    options: { urgent?: boolean } = {},
  ): Promise<AdvisorySteerResult> {
    this.assertSessionWritable("advisorySteer");
    const trimmed = message.trim();
    if (!trimmed) throw new Error("advisory_steer message cannot be empty");
    const rootActor = this.getRootActor();
    const resolvedTarget = target.trim() || rootActor;
    const decision = canControl(
      caller,
      resolvedTarget,
      "advisory_steer",
      this.store.listWorkers(),
      this.limits,
      { topology: this.topology },
    );
    if (!decision.allowed) {
      throw new IpcForbiddenError(decision.reason ?? "Action not allowed");
    }
    const callerBinding = this.store.getWorker(caller);
    const callerPolicy = findProfilePolicy(this.topology, callerBinding?.profile);
    const header = callerPolicy?.advisoryHeader?.trim() || ADVISORY_STEER_HEADER;
    const text = `${header} from=${caller}\n${trimmed}`;
    const at = this.nowMs();
    const urgent = options.urgent === true;
    if (resolvedTarget === rootActor) {
      let delivered = false;
      if (this.options.onRootAdvisory) {
        try {
          const result = await this.options.onRootAdvisory({
            caller,
            header,
            message: trimmed,
            text,
            urgent,
            at,
          });
          delivered = result !== false;
        } catch {
          delivered = false;
        }
      }
      await this.store.appendLedger("advisory_steer", {
        caller,
        target: rootActor,
        mode: delivered ? "root" : "rejected",
        urgent,
      });
      return {
        worker: rootActor,
        caller,
        delivered,
        mode: delivered ? "root" : "rejected",
        ...(delivered ? {} : { reason: "Root advisory channel is unavailable in this host" }),
        ...(urgent ? { urgent: true } : {}),
        at,
      };
    }
    const binding = this.store.getWorker(resolvedTarget);
    if (!binding) throw new Error(`Unknown worker: ${resolvedTarget}`);
    if (!this.isPiRpcWorker(binding.backend)) {
      const reason = `Worker "${resolvedTarget}" (backend=${binding.backend}) is a single-shot CLI guarded by its own harness and process-tree probe; advisory_steer is not delivered.`;
      this.live.appendNotice(
        resolvedTarget,
        `↳ advisory_steer rejected from ${caller}: ${reason}`,
        { activity: "advisory_steer rejected" },
      );
      await this.store.appendLedger("advisory_steer", {
        caller,
        target: resolvedTarget,
        mode: "rejected",
        reason,
      });
      return {
        worker: resolvedTarget,
        caller,
        delivered: false,
        mode: "rejected",
        reason,
        ...(urgent ? { urgent: true } : {}),
        at,
      };
    }
    const adapter = this.adapters.get(resolvedTarget);
    if (!adapter || binding.status === "offline") {
      const reason = `Worker "${resolvedTarget}" is offline; advisory_steer was not delivered.`;
      await this.store.appendLedger("advisory_steer", {
        caller,
        target: resolvedTarget,
        mode: "rejected",
        reason,
      });
      return {
        worker: resolvedTarget,
        caller,
        delivered: false,
        mode: "rejected",
        reason,
        ...(urgent ? { urgent: true } : {}),
        at,
      };
    }
    const rpcState = await this.getAdapterState(resolvedTarget).catch(() => undefined);
    const running =
      rpcState?.isStreaming === true ||
      binding.status === "waiting_llm" ||
      binding.status === "running_tool" ||
      binding.status === "starting";
    let mode: AdvisorySteerResult["mode"] = "memo";
    if (running) {
      try {
        await adapter.steer(text);
        mode = "steer";
      } catch {
        this.queuePendingMemo(resolvedTarget, text);
        mode = "memo";
      }
    } else if (binding.status === "pending_idle" || binding.status === "idle") {
      if (urgent) {
        try {
          await this.wakeDormantWithPrompt(resolvedTarget, text);
          mode = "wake";
        } catch {
          this.queuePendingMemo(resolvedTarget, text);
          mode = "memo";
        }
      } else {
        this.queuePendingMemo(resolvedTarget, text);
        mode = "memo";
      }
    } else {
      this.queuePendingMemo(resolvedTarget, text);
      mode = "memo";
    }
    this.live.appendNotice(
      resolvedTarget,
      `↳ advisory_steer from ${caller}: ${trimmed.slice(0, 120)}`,
      { activity: `advisory from ${caller}` },
    );
    this.notifyUiChange(true);
    await this.store.appendLedger("advisory_steer", {
      caller,
      target: resolvedTarget,
      mode,
      urgent,
    });
    return {
      worker: resolvedTarget,
      caller,
      delivered: true,
      mode,
      ...(urgent ? { urgent: true } : {}),
      at,
    };
  }

  /**
   * Deliver non-binding advisory context management guidance to a descendant worker.
   * Strictly enforces control-plane authorization (leaf workers cannot invoke this).
   */
  async contextGuidance(
    caller: string,
    target: string,
    payload: ContextGuidancePayload,
  ): Promise<AdvisorySteerResult> {
    this.assertSessionWritable("contextGuidance");
    const resolvedTarget = target.trim();
    if (!resolvedTarget) throw new Error("context_guidance target worker is required");
    const decision = canControl(
      caller,
      resolvedTarget,
      "context_guidance",
      this.store.listWorkers(),
      this.limits,
      { topology: this.topology },
    );
    if (!decision.allowed) {
      throw new IpcForbiddenError(decision.reason ?? "Action not allowed");
    }
    const text = formatContextGuidanceBlock(caller, payload);
    if (!text) {
      throw new Error("context_guidance requires at least one of disposable, retain, or note");
    }
    const at = this.nowMs();
    const binding = this.store.getWorker(resolvedTarget);
    const adapter = this.adapters.get(resolvedTarget);
    if (!binding || !adapter || binding.status === "offline") {
      const reason = `Worker "${resolvedTarget}" is offline; context_guidance was not delivered.`;
      await this.store.appendLedger("context_guidance", {
        caller,
        target: resolvedTarget,
        mode: "rejected",
        reason,
      });
      return {
        worker: resolvedTarget,
        caller,
        delivered: false,
        mode: "rejected",
        reason,
        at,
      };
    }
    if (binding.backend === "agy-cli") {
      const reason = `Worker "${resolvedTarget}" (backend=agy-cli) has no self-compaction tools; context_guidance was skipped.`;
      await this.store.appendLedger("context_guidance", {
        caller,
        target: resolvedTarget,
        mode: "rejected",
        reason,
      });
      return {
        worker: resolvedTarget,
        caller,
        delivered: false,
        mode: "rejected",
        reason,
        at,
      };
    }
    const rpcState = await this.getAdapterState(resolvedTarget).catch(() => undefined);
    let running =
      rpcState?.isStreaming === true ||
      binding.status === "waiting_llm" ||
      binding.status === "running_tool" ||
      binding.status === "starting";

    // M10.3 Track A: silent t1 housekeeping wake for an idle, non-streaming, task-free
    // descendant. Every other state keeps the existing steer / memo / rejected behavior.
    if (
      payload.wakeIdle === true &&
      binding.status === "idle" &&
      !rpcState?.isStreaming &&
      !this.ownsActiveTask(resolvedTarget)
    ) {
      if (
        this.physicalPruneInFlight.has(resolvedTarget) ||
        this.housekeepingGateByWorker.has(resolvedTarget) ||
        this.pendingPhysicalPrune.has(resolvedTarget) ||
        this.housekeepingWorkers.has(resolvedTarget)
      ) {
        await this.awaitPendingPhysicalPrune(resolvedTarget);
      }
      const wakeResult = await this.serializeHousekeeping(resolvedTarget, async () => {
        const refreshedBinding = this.store.getWorker(resolvedTarget);
        const refreshedRpcState =
          refreshedBinding && refreshedBinding.status !== "offline"
            ? await this.getAdapterState(resolvedTarget).catch(() => undefined)
            : undefined;
        if (refreshedBinding) {
          running =
            refreshedRpcState?.isStreaming === true ||
            refreshedBinding.status === "waiting_llm" ||
            refreshedBinding.status === "running_tool" ||
            refreshedBinding.status === "starting";
        }
        if (
          !refreshedBinding ||
          refreshedBinding.status !== "idle" ||
          refreshedRpcState?.isStreaming ||
          this.ownsActiveTask(resolvedTarget) ||
          this.housekeepingWorkers.has(resolvedTarget) ||
          this.queuedTaskByWorker.has(resolvedTarget) ||
          this.adapters.get(resolvedTarget) !== adapter
        ) {
          return undefined;
        }
        return await this.startHousekeepingWake(
          caller,
          resolvedTarget,
          payload,
          adapter,
          at,
        );
      });
      if (wakeResult) return wakeResult;
      // P2-1: if wakeIdle raced with an idle_timeout suspension, do not fall through
      // to queuePendingMemo() on an offline worker — reject explicitly instead.
      const currentBinding = this.store.getWorker(resolvedTarget);
      if (payload.wakeIdle === true && currentBinding?.status === "offline") {
        const reason = `Worker "${resolvedTarget}" went offline before housekeeping wake could start`;
        await this.store.appendLedger("context_guidance", {
          caller,
          target: resolvedTarget,
          mode: "rejected",
          housekeeping: true,
          reason,
        });
        return {
          worker: resolvedTarget,
          caller,
          delivered: false,
          mode: "rejected",
          reason,
          at,
        };
      }
    }

    let mode: AdvisorySteerResult["mode"] = "memo";
    if (running) {
      try {
        await adapter.steer(text);
        mode = "steer";
      } catch {
        this.queuePendingMemo(resolvedTarget, text);
        mode = "memo";
      }
    } else {
      this.queuePendingMemo(resolvedTarget, text);
      mode = "memo";
    }
    this.live.appendNotice(
      resolvedTarget,
      `↳ context_guidance from ${caller}`,
      { activity: `context_guidance from ${caller}` },
    );
    this.notifyUiChange(true);
    await this.store.appendLedger("context_guidance", {
      caller,
      target: resolvedTarget,
      mode,
    });
    return {
      worker: resolvedTarget,
      caller,
      delivered: true,
      mode,
      at,
    };
  }

  /**
   * Deliver a controlled, non-blocking cross-session report. `memo` never wakes a model;
   * `alert` is rate-limited and may steer/wake a direct parent or wake the root turn.
   * Resident targets receive a read-only bridge event instead of a wakeup.
   */
  async sessionReport(
    caller: string,
    rawTarget: string,
    args: Record<string, unknown> = {},
  ): Promise<SessionReportRecord & { guidance?: string }> {
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!message || message.length > 1200) {
      throw new Error(
        `session_report message must be 1..1200 characters (received ${message.length})`,
      );
    }
    const requestedMode: SessionReportMode = args.mode === "alert" ? "alert" : "memo";
    const category: SessionReportCategory | undefined =
      args.category === "progress_milestone" ||
      args.category === "contract_drift" ||
      args.category === "risk_warning" ||
      args.category === "monitor_ack" ||
      args.category === "monitor_request"
        ? args.category
        : undefined;
    const callerBinding = this.store.getWorker(caller);
    if (!callerBinding) throw new Error(`Unknown worker: ${caller}`);
    const rootActor = this.getRootActor();
    const targetName = (rawTarget || "parent").trim() || "parent";
    const directParent = callerBinding.parent?.trim() || rootActor;
    const isParentTarget = targetName === "parent" || targetName === directParent;
    const resolvedTarget = isParentTarget ? directParent : targetName;
    const targetKind: SessionReportRecord["targetKind"] = isParentTarget ? "parent" : "resident";
    const at = Date.now();
    // A12: cooldown/quota clocks use pause-invariant time so frozen intervals do not burn budget.
    const throttleNow = this.activeNow();
    const taskKey = this.activeTaskByWorker.get(caller) ?? "__unbound_turn__";
    const taskId = taskKey === "__unbound_turn__" ? undefined : taskKey;
    const contextUsage = this.getEffectiveContextUsage(caller);
    const contextTokens = contextUsage?.usedTokens;
    const ctxSummary = formatContextUsage(contextUsage);
    let effectiveMode: SessionReportMode | "throttled" = requestedMode;
    let rateLimited = false;
    let rateLimitReason: string | undefined;
    let guidance: string | undefined;

    if (targetKind === "parent" && requestedMode === "alert") {
      let state = this.parentAlertStateByWorker.get(caller);
      if (!state || state.taskKey !== taskKey) {
        state = { taskKey, count: 0, lastAlertAt: 0 };
        this.parentAlertStateByWorker.set(caller, state);
      }
      if (
        state.count >= PARENT_ALERT_MAX_PER_TASK ||
        throttleNow - state.lastAlertAt < PARENT_ALERT_COOLDOWN_MS
      ) {
        effectiveMode = "memo";
        rateLimited = true;
        rateLimitReason =
          state.count >= PARENT_ALERT_MAX_PER_TASK
            ? `parent_alert_task_cap_exceeded(${PARENT_ALERT_MAX_PER_TASK}/task)`
            : `parent_alert_cooldown_active(${Math.ceil((PARENT_ALERT_COOLDOWN_MS - (throttleNow - state.lastAlertAt)) / 1000)}s_remaining)`;
        guidance =
          "Alert quota/cooldown reached; delivered as zero-wakeup memo instead. Continue local execution until SETTLED, or call ask_user if genuinely blocked on a supervisor decision.";
      } else {
        state.count += 1;
        state.lastAlertAt = throttleNow;
      }
    } else if (targetKind === "resident") {
      let state = this.residentReportStateByWorker.get(caller);
      if (!state || state.taskKey !== taskKey) {
        state = { taskKey, lastMemoAt: 0, alertCount: 0, lastAlertAt: 0 };
        this.residentReportStateByWorker.set(caller, state);
      }
      if (requestedMode === "memo") {
        if (throttleNow - state.lastMemoAt < RESIDENT_MEMO_COOLDOWN_MS) {
          effectiveMode = "throttled";
          rateLimited = true;
          rateLimitReason = `resident_memo_cooldown_active(${Math.ceil((RESIDENT_MEMO_COOLDOWN_MS - (throttleNow - state.lastMemoAt)) / 1000)}s_remaining)`;
        } else {
          state.lastMemoAt = throttleNow;
        }
      } else if (
        state.alertCount >= RESIDENT_ALERT_MAX_PER_TASK ||
        throttleNow - state.lastAlertAt < RESIDENT_ALERT_COOLDOWN_MS
      ) {
        if (throttleNow - state.lastMemoAt >= RESIDENT_MEMO_COOLDOWN_MS) {
          effectiveMode = "memo";
          rateLimited = true;
          rateLimitReason =
            state.alertCount >= RESIDENT_ALERT_MAX_PER_TASK
              ? `resident_alert_task_cap_exceeded(${RESIDENT_ALERT_MAX_PER_TASK}/task)`
              : `resident_alert_cooldown_active(${Math.ceil((RESIDENT_ALERT_COOLDOWN_MS - (throttleNow - state.lastAlertAt)) / 1000)}s_remaining)`;
          state.lastMemoAt = throttleNow;
        } else {
          effectiveMode = "throttled";
          rateLimited = true;
          rateLimitReason = `resident_alert_cooldown_active(${Math.ceil((RESIDENT_ALERT_COOLDOWN_MS - (throttleNow - state.lastAlertAt)) / 1000)}s_remaining)`;
        }
      } else {
        state.alertCount += 1;
        state.lastAlertAt = throttleNow;
      }
    }

    const formattedText =
      `[Session Report] from=${caller}` +
      `${callerBinding.profile ? ` profile=${callerBinding.profile}` : ""}` +
      ` to=${resolvedTarget} mode=${effectiveMode}` +
      `${requestedMode !== effectiveMode ? `(downgraded_from=${requestedMode})` : ""}` +
      `${category ? ` category=${category}` : ""}` +
      ` status=${callerBinding.status}` +
      `${ctxSummary ? ` ctx=${ctxSummary}` : ""}` +
      `${taskId ? ` task=${taskId}` : ""}` +
      `\n${message}`;

    const record: SessionReportRecord & { guidance?: string } = {
      id: randomBytes(8).toString("hex"),
      from: caller,
      ...(callerBinding.profile ? { profile: callerBinding.profile } : {}),
      target: resolvedTarget,
      targetKind,
      requestedMode,
      effectiveMode,
      ...(category ? { category } : {}),
      message,
      status: callerBinding.status,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(taskId ? { taskId } : {}),
      ...(rateLimited ? { rateLimited: true, ...(rateLimitReason ? { rateLimitReason } : {}) } : {}),
      delivered: false,
      deliveryChannel: "throttled",
      at,
    };

    if (effectiveMode === "throttled") {
      this.live.appendNotice(
        caller,
        `↳ [Session Report -> ${resolvedTarget}] (throttled${category ? `/${category}` : ""}) ${message.slice(0, 120)}`,
        { activity: `report throttled -> ${resolvedTarget}` },
      );
      this.sessionReportRecords.push({ ...record });
      if (this.sessionReportRecords.length > RECENT_SESSION_REPORT_LIMIT) {
        this.sessionReportRecords.splice(0, this.sessionReportRecords.length - RECENT_SESSION_REPORT_LIMIT);
      }
      return { ...record, ...(guidance ? { guidance } : {}) };
    }

    if (targetKind === "parent" && resolvedTarget !== rootActor) {
      if (effectiveMode === "memo") {
        this.queuePendingMemo(resolvedTarget, formattedText);
        record.deliveryChannel = "pending_memo";
      } else {
        const binding = this.store.getWorker(resolvedTarget);
        const adapter = this.adapters.get(resolvedTarget);
        const rpcState =
          adapter && binding && this.isPiRpcWorker(binding.backend)
            ? await this.getAdapterState(resolvedTarget).catch(() => undefined)
            : undefined;
        const running =
          rpcState?.isStreaming === true ||
          binding?.status === "waiting_llm" ||
          binding?.status === "running_tool" ||
          binding?.status === "starting";
        if (running && adapter) {
          try {
            await adapter.steer(formattedText);
            record.deliveryChannel = "steer";
          } catch {
            this.queuePendingMemo(resolvedTarget, formattedText);
            record.deliveryChannel = "pending_memo";
          }
        } else if (binding?.status === "pending_idle" || binding?.status === "idle") {
          try {
            await this.wakeDormantWithPrompt(resolvedTarget, formattedText);
            record.deliveryChannel = "wake";
          } catch {
            this.queuePendingMemo(resolvedTarget, formattedText);
            record.deliveryChannel = "pending_memo";
          }
        } else {
          this.queuePendingMemo(resolvedTarget, formattedText);
          record.deliveryChannel = "pending_memo";
        }
      }
      record.delivered = true;
    } else if (targetKind === "parent" && resolvedTarget === rootActor) {
      const notice: UiNoticePayload = {
        title: effectiveMode === "alert" ? `Session Alert: ${caller}` : `Session Report: ${caller}`,
        message: `[${category ?? effectiveMode}] ${message.slice(0, 240)}`,
        level: effectiveMode === "alert" ? "warning" : "info",
        details: { ...record },
      };
      const uiResult = this.options.onUiNotice?.(notice);
      let rootDelivered = false;
      if (effectiveMode === "alert") {
        rootDelivered =
          this.options.onRootSessionReport?.({ record: { ...record }, text: formattedText, alert: true, at }) !==
          false;
        record.deliveryChannel = "root_alert";
      } else {
        record.deliveryChannel = "root_memo";
      }
      record.delivered = Boolean(this.options.onUiNotice) && uiResult?.delivered !== false ? true : rootDelivered;
    } else {
      this.emitBridgeEvent({
        type: "session_report",
        worker: caller,
        profile: callerBinding.profile,
        backend: callerBinding.backend,
        parent: callerBinding.parent,
        ...(taskId ? { taskId } : {}),
        target: resolvedTarget,
        reportMode: effectiveMode,
        requestedMode,
        ...(category ? { category } : {}),
        message,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        status: callerBinding.status,
        ...(rateLimited ? { rateLimited: true, ...(rateLimitReason ? { rateLimitReason } : {}) } : {}),
        at,
      });
      record.deliveryChannel = "resident_event";
      record.delivered = true;
    }

    this.live.appendNotice(
      caller,
      `↳ [Session Report -> ${resolvedTarget}] (${effectiveMode}${category ? `/${category}` : ""}) ${message.slice(0, 120)}`,
      { activity: `report -> ${resolvedTarget}` },
    );
    if (record.delivered && resolvedTarget !== rootActor) {
      this.live.appendNotice(
        resolvedTarget,
        `↳ [Session Report <- ${caller}] (${effectiveMode}${category ? `/${category}` : ""}) ${message.slice(0, 120)}`,
        { activity: `report <- ${caller}` },
      );
    }
    this.sessionReportRecords.push({ ...record });
    if (this.sessionReportRecords.length > RECENT_SESSION_REPORT_LIMIT) {
      this.sessionReportRecords.splice(0, this.sessionReportRecords.length - RECENT_SESSION_REPORT_LIMIT);
    }
    if (record.delivered) this.notifyUiChange(true);
    return { ...record, ...(guidance ? { guidance } : {}) };
  }

  /**
   * Auto-bind (or resume offline(suspended)) every resident profile node declared by the
   * active topology policy (`enabled !== false && resident === true`).
   */
  async ensureResidentWorkers(
    options: { cwd?: string } = {},
  ): Promise<{ bound: string[]; resumed: string[]; skipped: string[] }> {
    const result: { bound: string[]; resumed: string[]; skipped: string[] } = {
      bound: [],
      resumed: [],
      skipped: [],
    };
    if (!this.sessionWritable) return result;
    const rootActor = this.getRootActor();
    const profiles = this.topology?.profiles ?? {};
    for (const [profileKey, spec] of Object.entries(profiles)) {
      if (spec.enabled === false || spec.resident !== true) continue;
      const name = spec.residentDefaultName?.trim() || spec.id || profileKey;
      if (!name) continue;
      if (this.adapters.has(name)) {
        result.skipped.push(name);
        continue;
      }
      const existing = this.store.getWorker(name);
      if (existing) {
        if (
          existing.lifecycle === "discarded" ||
          existing.status !== "offline" ||
          existing.suspendReason === "manual" ||
          existing.suspendReason === "idle_timeout"
        ) {
          result.skipped.push(name);
          continue;
        }
        const parentBinding =
          existing.parent && existing.parent !== rootActor
            ? this.store.getWorker(existing.parent)
            : undefined;
        const parent =
          existing.parent &&
          existing.parent !== rootActor &&
          parentBinding &&
          parentBinding.lifecycle !== "discarded"
            ? existing.parent
            : rootActor;
        try {
          await this.bindWithStartupRetry({
            ...buildResumeBindOptions(existing),
            parent,
            caller: rootActor,
          });
          result.resumed.push(name);
          this.onResidentStartupSuccess(name, "resumed");
        } catch (error) {
          this.recordResidentBindFailure(name, "resume", error);
          result.skipped.push(name);
        }
        continue;
      }
      try {
        await this.bindWithStartupRetry({
          name,
          cwd: options.cwd ?? process.cwd(),
          profile: spec.id || profileKey,
          parent: rootActor,
          caller: rootActor,
        });
        result.bound.push(name);
        this.onResidentStartupSuccess(name, "initial");
      } catch (error) {
        this.recordResidentBindFailure(name, "bind", error);
        result.skipped.push(name);
      }
    }
    return result;
  }

  /** Surface resident lifecycle failures on the live feed instead of swallowing them. */
  private recordResidentBindFailure(workerName: string, phase: "bind" | "resume", error: unknown): void {
    const msg = error instanceof Error ? error.message : String(error);
    this.live.appendNotice(workerName, `✗ Resident worker ${phase} failed: ${msg}`, {
      activity: `resident ${phase} failed: ${msg}`,
    });
    if (this.isResidentProfile(this.store.getWorker(workerName)?.profile)) {
      this.handleResidentStartupFailure(workerName, this.store.getWorker(workerName)?.sessionFile, error);
    }
    this.notifyUiChange(true);
  }

  // ---- Resident supervisor: pure-mechanism self-healing, epoch rotation, circuit ----

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private getResidentSupervisorState(worker: string): ResidentSupervisorState {
    let state = this.residentSupervisor.get(worker);
    if (!state) {
      state = {
        worker,
        backoffIndex: 0,
        circuitOpen: false,
        circuitOpenedAt: 0,
        failureTimestamps: [],
        handshakeFailures: new Map(),
        lastHandshakeAt: 0,
      };
      this.residentSupervisor.set(worker, state);
    }
    return state;
  }

  private residentSupervisorActive(worker?: string): boolean {
    if (this.disposed || !this.sessionWritable) return false;
    const mode = this.store.getMode();
    if (!mode.enabled || mode.deleted) return false;
    if (worker && this.residentManuallyPaused.has(worker)) return false;
    return true;
  }

  private findResidentProfileSpec(worker: string): { id: string; profile: ProfilePolicySpec } | undefined {
    const profiles = this.topology?.profiles ?? {};
    for (const [key, spec] of Object.entries(profiles)) {
      if (spec.enabled === false || spec.resident !== true) continue;
      const name = spec.residentDefaultName?.trim() || spec.id || key;
      if (name === worker) return { id: spec.id || key, profile: spec };
    }
    return undefined;
  }

  private clearResidentRecoveryTimer(worker: string): void {
    const state = this.residentSupervisor.get(worker);
    if (!state) return;
    if (state.recoveryTimer) {
      state.recoveryTimer.cancel();
      state.recoveryTimer = undefined;
    }
    if (state.lazyEnsureTimer) {
      state.lazyEnsureTimer.cancel();
      state.lazyEnsureTimer = undefined;
    }
  }

  /** Clear every supervisor timer (called on off, session switch, shutdown, dispose). */
  clearResidentSupervisorTimers(): void {
    for (const worker of this.residentSupervisor.keys()) {
      this.clearResidentRecoveryTimer(worker);
    }
  }

  /** Clear manual-pause and residual circuit/backoff gates when delegation mode is (re)activated. */
  clearResidentManualPause(workerName?: string): void {
    const targets = new Set<string>();
    if (workerName) {
      targets.add(workerName);
      this.residentManuallyPaused.delete(workerName);
      for (const worker of this.residentSupervisor.keys()) {
        if (worker === workerName) targets.add(worker);
      }
    } else {
      for (const worker of this.residentManuallyPaused) targets.add(worker);
      for (const worker of this.residentSupervisor.keys()) targets.add(worker);
      this.residentManuallyPaused.clear();
    }
    for (const worker of targets) {
      this.clearResidentRecoveryTimer(worker);
      const state = this.residentSupervisor.get(worker);
      if (!state) continue;
      state.circuitOpen = false;
      state.circuitOpenedAt = 0;
      state.circuitNoticeKey = undefined;
      state.backoffIndex = 0;
      state.failureTimestamps = [];
      state.handshakeFailures.clear();
    }
  }

  private residentBackoffSchedule(): readonly number[] {
    const configured = this.options.residentSupervisorBackoffMs;
    if (configured && configured.length > 0) {
      return configured.filter((ms) => Number.isFinite(ms) && ms >= 0);
    }
    return DEFAULT_RESIDENT_BACKOFF_MS;
  }

  private residentCircuitCooldownMs(): number {
    return this.options.residentCircuitCooldownMs ?? DEFAULT_RESIDENT_CIRCUIT_COOLDOWN_MS;
  }

  private isResidentCircuitOpen(worker: string): boolean {
    const state = this.getResidentSupervisorState(worker);
    if (!state.circuitOpen) return false;
    if (this.activeNow() - state.circuitOpenedAt >= this.residentCircuitCooldownMs()) return false;
    return true;
  }

  private scheduleResidentRecovery(worker: string, delayMs: number): void {
    // A5: freeze backoff/circuit triggers and do not record failure stamps while paused.
    if (this.isPaused()) return;
    if (!this.residentSupervisorActive(worker)) return;
    const state = this.getResidentSupervisorState(worker);
    if (this.isResidentCircuitOpen(worker)) {
      this.scheduleResidentLazyEnsure(worker);
      return;
    }
    if (state.circuitOpen) state.circuitOpen = false;
    this.clearResidentRecoveryTimer(worker);
    if (state.downtimeSince === undefined) state.downtimeSince = this.activeNow();
    const timer = new PauseAwareTimer(() => {
      if (this.residentSupervisor.get(worker) !== state) return;
      state.recoveryTimer = undefined;
      this.runTrackedTimerOp(() => this.attemptResidentRecovery(worker));
    }, Math.max(0, delayMs));
    state.recoveryTimer = timer;
  }

  private scheduleResidentLazyEnsure(worker: string): void {
    if (this.isPaused()) return;
    if (!this.residentSupervisorActive(worker)) return;
    const state = this.getResidentSupervisorState(worker);
    if (state.lazyEnsureTimer) return;
    const remaining = Math.max(0, state.circuitOpenedAt + this.residentCircuitCooldownMs() - this.activeNow());
    const timer = new PauseAwareTimer(() => {
      if (this.residentSupervisor.get(worker) !== state) return;
      state.lazyEnsureTimer = undefined;
      if (!this.residentSupervisorActive(worker)) return;
      state.circuitOpen = false;
      state.backoffIndex = 0;
      state.failureTimestamps = [];
      this.runTrackedTimerOp(() => this.attemptResidentRecovery(worker));
    }, remaining);
    state.lazyEnsureTimer = timer;
  }

  /** Called on new business dispatch / business error so a cooled-down circuit lazily re-probes. */
  maybeLazyEnsureResident(): void {
    for (const worker of this.residentSupervisor.keys()) {
      const state = this.getResidentSupervisorState(worker);
      if (!state.circuitOpen || this.isResidentCircuitOpen(worker)) continue;
      if (this.residentSupervisorActive(worker)) {
        state.circuitOpen = false;
        state.backoffIndex = 0;
        state.failureTimestamps = [];
        this.runTrackedTimerOp(() => this.attemptResidentRecovery(worker));
      }
    }
  }

  private nextResidentBackoffMs(worker: string): number {
    const state = this.getResidentSupervisorState(worker);
    const schedule = this.residentBackoffSchedule();
    const delay = schedule[Math.min(state.backoffIndex, schedule.length - 1)] ?? 0;
    state.backoffIndex = Math.min(state.backoffIndex + 1, schedule.length - 1);
    return delay;
  }

  private recordResidentFailure(worker: string): void {
    // A5: a freeze must not burn backoff levels or failure timestamps.
    if (this.isPaused()) return;
    const state = this.getResidentSupervisorState(worker);
    const now = this.activeNow();
    const window = this.options.residentCircuitWindowMs ?? DEFAULT_RESIDENT_CIRCUIT_WINDOW_MS;
    state.failureTimestamps = state.failureTimestamps.filter((ts) => now - ts < window);
    state.failureTimestamps.push(now);
    const maxFailures = this.options.residentCircuitMaxFailures ?? DEFAULT_RESIDENT_CIRCUIT_MAX_FAILURES;
    if (state.failureTimestamps.length >= maxFailures) {
      this.openResidentCircuit(worker);
      return;
    }
    this.scheduleResidentRecovery(worker, this.nextResidentBackoffMs(worker));
  }

  private openResidentCircuit(worker: string): void {
    const state = this.getResidentSupervisorState(worker);
    this.clearResidentRecoveryTimer(worker);
    state.circuitOpen = true;
    state.circuitOpenedAt = this.activeNow();
    state.backoffIndex = 0;
    state.failureTimestamps = [];
    this.flushDeferredErrors("resident_circuit_open");
    const dedupeKey = `resident_circuit_open:${worker}`;
    this.options.emitUiNotice?.({
      title: "Resident worker circuit open",
      message: `Resident worker "${worker}" exceeded automatic recovery failures; business errors now fail open to their parents. A single lazy re-probe will run after cooldown or on manual restart/reset.`,
      level: "error",
      dedupeKey,
    });
    void this.store.appendLedger("resident_circuit_open", { worker, at: this.nowMs() });
    this.scheduleResidentLazyEnsure(worker);
  }

  /** Scenario: startup/rebind failed for a resident worker. */
  private handleResidentStartupFailure(worker: string, sessionFile: string | undefined, error: unknown): void {
    if (!this.isResidentProfile(worker)) return;
    if (!this.residentSupervisorActive(worker)) return;
    const state = this.getResidentSupervisorState(worker);
    const msg = error instanceof Error ? error.message : String(error);
    this.recordResidentHandshakeFailure(worker, sessionFile);
    if (this.shouldRebirthResidentSession(worker, sessionFile)) {
      void this.rebirthResidentSession(worker, "corrupt_reinit");
      return;
    }
    if (!this.isPaused()) {
      this.flushDeferredErrors("resident_startup_failed");
    }
    void this.store.appendLedger("resident_recovery_failed", { worker, phase: "startup", error: msg });
    this.recordResidentFailure(worker);
  }

  /** Scenario: running child exited unexpectedly or verification observed a crashed resident. */
  handleResidentCrash(worker: string): void {
    if (!this.isResidentProfile(worker)) return;
    if (!this.residentSupervisorActive(worker)) return;
    const state = this.getResidentSupervisorState(worker);
    const now = this.activeNow();
    const earlyThreshold =
      this.options.residentEarlyCrashThresholdMs ?? DEFAULT_RESIDENT_EARLY_CRASH_THRESHOLD_MS;
    const sessionFile = this.store.getWorker(worker)?.sessionFile;
    const earlyCrash = state.lastHandshakeAt > 0 && now - state.lastHandshakeAt < earlyThreshold;
    if (earlyCrash && sessionFile && this.isNonEmptyFileSync(sessionFile)) {
      void this.rebirthResidentSession(worker, "corrupt_reinit");
      return;
    }
    if (!this.isPaused()) {
      this.flushDeferredErrors("resident_crashed");
    }
    void this.store.appendLedger("resident_recovery_failed", { worker, phase: "runtime", at: this.nowMs() });
    this.recordResidentFailure(worker);
  }

  private isNonEmptyFileSync(filePath: string): boolean {
    try {
      const s = statSync(filePath);
      // Only used as a best-effort synchronous guard inside event handlers.
      return s.isFile() && s.size > 0;
    } catch {
      return false;
    }
  }

  private recordResidentHandshakeFailure(worker: string, sessionFile: string | undefined): void {
    if (!sessionFile) return;
    const state = this.getResidentSupervisorState(worker);
    const key = resolvePath(sessionFile);
    const prev = state.handshakeFailures.get(key);
    state.handshakeFailures.set(key, {
      count: (prev?.count ?? 0) + 1,
      lastAt: this.activeNow(),
    });
  }

  private shouldRebirthResidentSession(worker: string, sessionFile: string | undefined): boolean {
    if (!sessionFile) return false;
    const state = this.getResidentSupervisorState(worker);
    const entry = state.handshakeFailures.get(resolvePath(sessionFile));
    const threshold =
      this.options.residentCorruptHandshakeFailureThreshold ??
      DEFAULT_RESIDENT_CORRUPT_HANDSHAKE_FAILURE_THRESHOLD;
    return (entry?.count ?? 0) >= Math.max(1, threshold);
  }

  private async invokePolicyResidentHook(
    hookName: "onResidentReset" | "onResidentRecovered",
    event: unknown,
  ): Promise<void> {
    const policy = this.activePolicy;
    const hook = policy?.[hookName];
    if (typeof hook !== "function") return;
    try {
      await hook.call(policy, event as never);
    } catch {
      // Policy hooks are best-effort and must never block supervisor recovery.
    }
  }

  private onResidentStartupSuccess(
    worker: string,
    mode: "initial" | "resumed" | "corrupt_reinit" | "manual_reset",
  ): void {
    const state = this.getResidentSupervisorState(worker);
    const now = this.activeNow();
    const downtimeMs = state.downtimeSince !== undefined ? Math.max(0, now - state.downtimeSince) : 0;
    this.clearResidentRecoveryTimer(worker);
    state.circuitOpen = false;
    state.backoffIndex = 0;
    state.failureTimestamps = [];
    state.handshakeFailures.clear();
    state.lastHandshakeAt = now;
    state.downtimeSince = undefined;
    state.lastRecoveryMode = mode;
    state.lastDowntimeMs = downtimeMs;
    void this.invokePolicyResidentHook("onResidentRecovered", {
      worker,
      mode,
      downtimeMs,
    });
    this.maybeLazyEnsureResident();
  }

  /** Escalate one failed automatic recovery attempt according to backoff / corrupt / circuit rules. */
  private async attemptResidentRecovery(worker: string): Promise<void> {
    if (!this.residentSupervisorActive(worker)) return;
    if (this.adapters.has(worker)) {
      this.onResidentStartupSuccess(worker, "resumed");
      return;
    }
    const state = this.getResidentSupervisorState(worker);
    if (this.isResidentCircuitOpen(worker)) {
      this.scheduleResidentLazyEnsure(worker);
      return;
    }
    if (state.circuitOpen) state.circuitOpen = false;
    const existing = this.store.getWorker(worker);
    const spec = this.findResidentProfileSpec(worker);
    const profile = existing?.profile ?? spec?.id;
    if (!profile) return;
    const sessionFile = existing?.sessionFile;
    if (this.shouldRebirthResidentSession(worker, sessionFile)) {
      await this.rebirthResidentSession(worker, "corrupt_reinit");
      return;
    }
    const rootActor = this.getRootActor();
    try {
      if (existing) {
        await this.bindWithStartupRetry({
          ...buildResumeBindOptions(existing),
          parent: rootActor,
          caller: rootActor,
        });
      } else {
        await this.bindWithStartupRetry({
          name: worker,
          cwd: process.cwd(),
          profile,
          parent: rootActor,
          caller: rootActor,
        });
      }
      this.onResidentStartupSuccess(worker, existing ? "resumed" : "initial");
    } catch (error) {
      this.handleResidentStartupFailure(worker, sessionFile, error);
    }
  }

  private async archiveResidentSessionFile(
    previousSessionFile: string | undefined,
    mode: "corrupt_reinit" | "manual_reset",
  ): Promise<string | undefined> {
    if (!previousSessionFile) return undefined;
    const ext = ".jsonl";
    const stem = previousSessionFile.endsWith(ext)
      ? previousSessionFile.slice(0, -ext.length)
      : previousSessionFile;
    const epoch = this.store.getMode().epoch;
    const stamp = this.nowMs();
    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = attempt === 0 ? "" : `-${attempt}`;
      const archive =
        mode === "corrupt_reinit"
          ? `${stem}.corrupt-${stamp}${suffix}${ext}`
          : `${stem}.archive-e${epoch}-${stamp}${suffix}${ext}`;
      try {
        await rename(previousSessionFile, archive);
        return archive;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") continue;
        if (code === "ENOENT") return undefined;
        throw error;
      }
    }
    return undefined;
  }

  /**
   * Reinitialize a resident worker with a brand-new session file without ever
   * locking the resident name into offline(discarded). The previous file is kept
   * under a timestamped archive key for forensic inspection.
   */
  private async rebirthResidentSession(
    worker: string,
    mode: "corrupt_reinit" | "manual_reset",
  ): Promise<ResidentStatusSnapshot | undefined> {
    const state = this.getResidentSupervisorState(worker);
    const existing = this.store.getWorker(worker);
    const spec = this.findResidentProfileSpec(worker);
    const profile = existing?.profile ?? spec?.id;
    if (!profile) return undefined;
    this.clearResidentRecoveryTimer(worker);
    if (state.downtimeSince === undefined) state.downtimeSince = this.activeNow();
    const previousSessionFile = existing?.sessionFile ?? this.lastResidentSessionFileByWorker.get(worker);
    if (previousSessionFile) this.lastResidentSessionFileByWorker.delete(worker);
    if (this.adapters.has(worker)) {
      await this.stopWorker(worker, { suspendForResume: true, reason: "suspended" });
    }
    const archiveFile = await this.archiveResidentSessionFile(previousSessionFile, mode);
    if (archiveFile) {
      this.recordDiscardLedger(worker, this.nowMs());
      await this.store.appendLedger("resident_session_archived", {
        worker,
        mode,
        previousSessionFile,
        archiveFile,
        epoch: this.store.getMode().epoch,
        forensicRetentionMs: this.activePolicy?.discardGraceMs ?? DEFAULT_DISCARD_GC_GRACE_MS,
      });
    }
    this.store.removeWorker(worker);
    this.deferredErrorByWorker.delete(worker);
    this.notifiedErrorKeys.delete(`${worker}:none:`);
    try {
      await this.bindWithStartupRetry({
        name: worker,
        cwd: process.cwd(),
        profile,
        parent: this.getRootActor(),
        caller: this.getRootActor(),
      });
      const nextSessionFile = this.store.getWorker(worker)?.sessionFile;
      await this.invokePolicyResidentHook("onResidentReset", {
        worker,
        mode,
        previousSessionFile,
        nextSessionFile,
      });
      this.residentManuallyPaused.delete(worker);
      state.circuitOpen = false;
      state.failureTimestamps = [];
      state.handshakeFailures.clear();
      this.onResidentStartupSuccess(worker, mode);
      return this.singleResidentStatus(worker);
    } catch (error) {
      this.handleResidentStartupFailure(worker, undefined, error);
      return this.singleResidentStatus(worker);
    }
  }

  private singleResidentStatus(name?: string): ResidentStatusSnapshot | undefined {
    const status = this.getResidentStatus(name);
    return Array.isArray(status) ? status[0] : status;
  }

  /** Explicitly pause a resident worker (without locking its name) for manual debugging. */
  async discardResident(worker: string): Promise<void> {
    const state = this.getResidentSupervisorState(worker);
    this.clearResidentRecoveryTimer(worker);
    this.residentManuallyPaused.add(worker);
    const existing = this.store.getWorker(worker);
    if (existing) {
      if (this.adapters.has(worker)) {
        await this.stopWorker(worker, { suspendForResume: true, reason: "suspended" });
      }
      const archiveFile = await this.archiveResidentSessionFile(existing.sessionFile, "manual_reset");
      if (archiveFile) {
        this.recordDiscardLedger(worker, this.nowMs());
        await this.store.appendLedger("resident_session_archived", {
          worker,
          mode: "explicit_discard",
          previousSessionFile: existing.sessionFile,
          archiveFile,
          epoch: this.store.getMode().epoch,
        });
      }
      if (existing.sessionFile) this.lastResidentSessionFileByWorker.set(worker, existing.sessionFile);
      this.store.removeWorker(worker);
    }
    this.flushDeferredErrors("resident_paused");
    state.circuitOpen = false;
    state.downtimeSince = undefined;
    this.notifyUiChange(true);
  }

  /**
   * M10.6: read-only archived task lookup for cross-package consumers (via BridgeSpiRegistry).
   * Gracefully degrades when the parent task was evicted beyond MAX_PERSISTED_TERMINAL_TASKS
   * while child subworker task records still remain.
   */
  getTaskArchiveMetadata(taskId: string): TaskArchiveMetadata | null {
    const id = typeof taskId === "string" ? taskId.trim() : "";
    if (!id) return null;
    const target = this.store.getTask(id);
    const workers = this.store.listWorkers();
    const workersByName = new Map(workers.map((w) => [w.name, w]));
    const subworkers: TaskArchiveSubworkerEntry[] = [];
    for (const task of this.store.listTasks()) {
      if (task.taskId === id) continue;
      const parentId = task.parentTaskId ?? task.spec?.parentTaskId;
      if (parentId !== id) continue;
      const binding = workersByName.get(task.worker);
      subworkers.push({
        worker: task.worker,
        taskId: task.taskId,
        status: task.status,
        ...(binding?.sessionFile ? { sessionFile: binding.sessionFile } : {}),
        ...(task.spec?.artifactPath ? { artifactPath: task.spec.artifactPath } : {}),
      });
    }
    if (!target && subworkers.length === 0) return null;
    return {
      taskId: id,
      isTerminal: target ? TERMINAL_STATUSES.has(target.status) : true,
      ...(target ? { status: target.status } : {}),
      ...(target?.spec?.goal ? { goal: target.spec.goal } : {}),
      subworkers,
    };
  }

  getSubwaveArchiveCandidates(scope?: { parentTaskId?: string; worker?: string; limit?: number }): SubwaveArchiveCandidate[] {
    const results: SubwaveArchiveCandidate[] = [];
    const workers = this.store.listWorkers();
    const workersByName = new Map(workers.map((w) => [w.name, w]));

    // Group subtasks by parentTaskId
    const childrenByParent = new Map<string, TaskRecord[]>();

    for (const task of this.store.listTasks()) {
      const pId = task.parentTaskId ?? task.spec?.parentTaskId;
      if (pId) {
        let list = childrenByParent.get(pId);
        if (!list) {
          list = [];
          childrenByParent.set(pId, list);
        }
        list.push(task);
      }
    }

    for (const task of this.store.listTasks()) {
      if (scope?.parentTaskId && (task.parentTaskId ?? task.spec?.parentTaskId) !== scope.parentTaskId) continue;
      if (scope?.worker && task.worker !== scope.worker) continue;
      if (!TERMINAL_STATUSES.has(task.status)) continue;

      const binding = workersByName.get(task.worker);
      const subworkers: TaskArchiveSubworkerEntry[] = (childrenByParent.get(task.taskId) || []).map(child => {
        const cBinding = workersByName.get(child.worker);
        return {
          worker: child.worker,
          taskId: child.taskId,
          status: child.status,
          ...(cBinding?.sessionFile ? { sessionFile: cBinding.sessionFile } : {}),
          ...(child.spec?.artifactPath ? { artifactPath: child.spec.artifactPath } : {}),
        };
      });

      results.push({
        taskId: task.taskId,
        worker: task.worker,
        parentTaskId: task.parentTaskId ?? task.spec?.parentTaskId,
        isTerminal: true,
        status: task.status,
        ...(task.spec?.goal ? { goal: task.spec.goal } : {}),
        ...(task.dispatchedAt ? { dispatchedAt: task.dispatchedAt } : {}),
        ...(task.settledAt ? { settledAt: task.settledAt } : {}),
        ...(binding?.sessionFile ? { sessionFile: binding.sessionFile } : {}),
        ...(task.spec?.artifactPath ? { artifactPath: task.spec.artifactPath } : {}),
        subworkers,
      });
      if (scope?.limit && results.length >= scope.limit) break;
    }
    return results;
  }

  getManagedNodeSnapshot(workerName?: string): ManagedNodeSnapshot | null {
    if (!workerName) return null;
    const worker = this.store.getWorker(workerName);
    if (!worker) return null;

    const profilePolicy = findProfilePolicy(this.topology, worker.profile);
    const canSpawn = Boolean(
      profilePolicy?.canSpawnChildren || worker.capabilityBook?.canSpawnSubworkers,
    );
    const pendingIdle = worker.status === "pending_idle";
    const settledSubtasks: Array<Omit<SubwaveArchiveCandidate, "subworkers">> = [];
    const workersByName = new Map(this.store.listWorkers().map((w) => [w.name, w]));
    const tasks = this.store.listTasks();

    for (const task of tasks) {
      if (task.worker === workerName) continue;
      if (!TERMINAL_STATUSES.has(task.status)) continue;
      const pId = task.parentTaskId ?? task.spec?.parentTaskId;
      const binding = workersByName.get(task.worker);
      const parentTask = pId ? this.store.getTask(pId) : undefined;
      const isSubtask =
        (parentTask && parentTask.worker === workerName) ||
        (pId === workerName) ||
        (binding && binding.parent === workerName) ||
        (task.spec?.replyTo === workerName);
      if (!isSubtask) continue;
      settledSubtasks.push({
        taskId: task.taskId,
        worker: task.worker,
        parentTaskId: pId,
        isTerminal: true,
        status: task.status,
        ...(task.spec?.goal ? { goal: task.spec.goal } : {}),
        ...(task.dispatchedAt ? { dispatchedAt: task.dispatchedAt } : {}),
        ...(task.settledAt ? { settledAt: task.settledAt } : {}),
        ...(binding?.sessionFile ? { sessionFile: binding.sessionFile } : {}),
        ...(task.spec?.artifactPath ? { artifactPath: task.spec.artifactPath } : {}),
      });
    }

    return {
      worker: workerName,
      canSpawn,
      pendingIdle,
      settledSubtasks,
    };
  }

  getSelfPhysicalPruneEligibility(workerName: string, options?: { ignoreStableWindow?: boolean }): SelfPhysicalPruneEligibility {
    const now = Date.now();
    const worker = this.store.getWorker(workerName);
    if (!worker || worker.status !== "pending_idle" || this.isWorkerStopped(workerName)) {
      return { eligible: false, reason: "not_stable_pending_idle", observedAt: now };
    }
    if (this.isPaused()) {
      return { eligible: false, reason: "frozen", observedAt: now };
    }
    if (
      this.rotationInFlight.has(workerName) ||
      this.physicalPruneInFlight.has(workerName) ||
      this.pendingModelOpByWorker.has(workerName)
    ) {
      return { eligible: false, reason: "in_flight_operation", observedAt: now };
    }
    if (this.isRpcTurnActive(workerName)) {
      return { eligible: false, reason: "streaming", observedAt: now };
    }
    if (this.getBlockingBgJobs(workerName).length > 0) {
      return { eligible: false, reason: "active_bg", observedAt: now };
    }
    if (
      this.pendingAsksFor(workerName).length > 0 ||
      (this.pendingToolsByWorker.get(workerName)?.size ?? 0) > 0 ||
      this.getStoppedWaiting(workerName) ||
      (this.pendingAskNoticesByWorker.get(workerName)?.length ?? 0) > 0
    ) {
      return { eligible: false, reason: "waiting_ask", observedAt: now };
    }
    if (
      this.housekeepingWorkers.has(workerName) ||
      this.housekeepingGateByWorker.has(workerName) ||
      this.inFlightDelivery.has(workerName)
    ) {
      return { eligible: false, reason: "housekeeping", observedAt: now };
    }
    if ((this.pendingMemosByWorker.get(workerName)?.length ?? 0) > 0) {
      return { eligible: false, reason: "pending_memos", observedAt: now };
    }

    const stableSince = worker.statusEnteredAt ?? now;
    const stableWindowMs = this.options.selfPhysicalPruneStableMs ?? 30_000;
    if (!options?.ignoreStableWindow && stableWindowMs > 0 && now - stableSince < stableWindowMs) {
      return { eligible: false, reason: "not_stable_pending_idle", observedAt: now, stableSince };
    }
    return { eligible: true, observedAt: now, stableSince };
  }

  getBridgeActivityCapabilities(): BridgeActivityCapabilities {
    return {
      subwaveArchive: true,
      managedNodeSnapshot: true,
      selfPruneEligibility: true,
    };
  }

  async restartResident(name?: string): Promise<ResidentStatusSnapshot | undefined> {
    this.assertSessionWritable("restartResident");
    const worker = this.resolveResidentName(name);
    if (!worker) return undefined;
    const state = this.getResidentSupervisorState(worker);
    this.residentManuallyPaused.delete(worker);
    state.circuitOpen = false;
    state.backoffIndex = 0;
    state.failureTimestamps = [];
    state.handshakeFailures.clear();
    if (state.downtimeSince === undefined) state.downtimeSince = this.activeNow();
    this.clearResidentRecoveryTimer(worker);
    if (this.adapters.has(worker)) {
      await this.stopWorker(worker, { suspendForResume: true, reason: "suspended" });
    }
    const existing = this.store.getWorker(worker);
    const spec = this.findResidentProfileSpec(worker);
    const profile = existing?.profile ?? spec?.id;
    if (!profile) return undefined;
    try {
      if (existing) {
        await this.bindWithStartupRetry({
          ...buildResumeBindOptions(existing),
          parent: this.getRootActor(),
          caller: this.getRootActor(),
        });
        this.onResidentStartupSuccess(worker, "resumed");
      } else {
        await this.bindWithStartupRetry({
          name: worker,
          cwd: process.cwd(),
          profile,
          parent: this.getRootActor(),
          caller: this.getRootActor(),
        });
        this.onResidentStartupSuccess(worker, "initial");
      }
    } catch (error) {
      this.handleResidentStartupFailure(worker, existing?.sessionFile, error);
    }
    return this.singleResidentStatus(worker);
  }

  async resetResident(name?: string): Promise<ResidentStatusSnapshot | undefined> {
    this.assertSessionWritable("resetResident");
    const worker = this.resolveResidentName(name);
    if (!worker) return undefined;
    return this.rebirthResidentSession(worker, "manual_reset");
  }

  private resolveResidentName(name?: string): string | undefined {
    if (name) {
      const binding = this.store.getWorker(name);
      if (this.isResidentProfile(binding?.profile) || this.findResidentProfileSpec(name)) return name;
      return undefined;
    }
    for (const key of [...this.residentSupervisor.keys(), ...this.adapters.keys()]) {
      if (this.isResidentProfile(key)) return key;
    }
    const profiles = this.topology?.profiles ?? {};
    for (const [key, spec] of Object.entries(profiles)) {
      if (spec.enabled === false || spec.resident !== true) continue;
      return spec.residentDefaultName?.trim() || spec.id || key;
    }
    return undefined;
  }

  getResidentStatus(name?: string): ResidentStatusSnapshot[] | ResidentStatusSnapshot | undefined {
    if (name) {
      const worker = this.resolveResidentName(name);
      if (!worker) return undefined;
      return this.buildResidentStatus(worker);
    }
    const names = new Set<string>();
    for (const binding of this.store.listWorkers()) {
      if (this.isResidentProfile(binding.profile) || this.isResidentProfile(binding.name)) {
        names.add(binding.name);
      }
    }
    for (const worker of this.adapters.keys()) {
      const binding = this.store.getWorker(worker);
      if (this.isResidentProfile(binding?.profile) || this.isResidentProfile(worker)) {
        names.add(worker);
      }
    }
    const profiles = this.topology?.profiles ?? {};
    for (const [key, spec] of Object.entries(profiles)) {
      if (spec.enabled === false || spec.resident !== true) continue;
      names.add(spec.residentDefaultName?.trim() || spec.id || key);
    }
    return [...names].map((worker) => this.buildResidentStatus(worker));
  }

  private buildResidentStatus(worker: string): ResidentStatusSnapshot {
    const state = this.getResidentSupervisorState(worker);
    const binding = this.store.getWorker(worker);
    const cooldown = this.residentCircuitCooldownMs();
    const remaining = state.circuitOpen
      ? Math.max(0, state.circuitOpenedAt + cooldown - this.activeNow())
      : 0;
    return {
      worker,
      ...(binding?.profile ? { profile: binding.profile } : this.findResidentProfileSpec(worker)?.id
        ? { profile: this.findResidentProfileSpec(worker)?.id }
        : {}),
      resident: true,
      active: this.adapters.has(worker),
      paused: this.residentManuallyPaused.has(worker),
      circuitOpen: state.circuitOpen && remaining > 0,
      circuitCooldownRemainingMs: remaining,
      backoffLevel: state.backoffIndex,
      ...(binding?.sessionFile ? { sessionFile: binding.sessionFile } : {}),
      deferredErrors: this.deferredErrorByWorker.size,
      ...(state.lastRecoveryMode ? { mode: state.lastRecoveryMode } : {}),
      ...(state.lastDowntimeMs !== undefined ? { downtimeMs: state.lastDowntimeMs } : {}),
    };
  }

  private handleEvent(workerName: string, event: JsonAgentSessionEvent): void {
    if (this.isControlledStopping(workerName)) return;
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const rawEvent = event as unknown as Record<string, unknown>;
    const eventType = typeof rawEvent.type === "string" ? rawEvent.type : "";
    if (eventType === "extension_ui_request") {
      this.handleUiRequest(workerName, rawEvent, activeTaskId);
    }
    if (eventType === "entry_appended") {
      this.handleAppendedEntry(workerName, rawEvent);
    }
    // agy-cli emits this lightweight per-step anchor because it does not emit a native
    // assistant `message_end` between the tool-call steps of a single agent run.
    if (eventType === "llm_reply_end") {
      const anchorAt =
        toTimestamp(rawEvent.timestamp) ?? Date.now();
      this.noteLlmReplyBoundary(workerName, anchorAt);
    }
    const telemetry = this.telemetryByWorker.get(workerName) ?? newTelemetry();
    this.telemetryByWorker.set(workerName, telemetry);

    if (eventType === "agent_start") {
      this.activeToolsByWorker.set(workerName, new Map());
      this.retryStreakByWorker.delete(workerName);
      this.resetTurnState(workerName);
      this.lastErrorByWorker.delete(workerName);
      // Per-worker domain clear: never wipe sibling workers' dedupe keys.
      this.clearNotifiedErrorKeys(workerName);
      const detour = this.detourStateByWorker.get(workerName);
      if (detour?.observationPendingStart) {
        // 5m observation window starts from the first agent_start after probe-back.
        detour.observationPendingStart = false;
        detour.observationStartedAt = this.activeNow();
      }
      this.setObjectiveStatus(workerName, "waiting_llm");
    } else if (eventType === "turn_start") {
      // Pi emits `turn_start` for every LLM round-trip inside a single agent run
      // (once per tool batch), not once per delivered task. Accumulated objective
      // telemetry MUST survive until `agent_settled`, so only refresh the status.
      if (this.pendingAsksFor(workerName).length === 0) {
        this.setObjectiveStatus(workerName, "waiting_llm");
      }
      if ((this.pendingToolsByWorker.get(workerName)?.size ?? 0) === 0) {
        void this.trackWriteOp(this.flushFirstTurnDirectSteerReports(workerName));
      }
    }

    if (eventType === "message_start" || eventType === "message_end") {
      const message = rawEvent.message;
      if (isRecord(message) && message.role === "user") {
        const userText = messageText(message);
        this.promotePendingDirectSteerReceipts(workerName, userText);
      }
    }

    if (eventType === "message_start" || eventType === "message_update") {
      const assistantUpdate =
        isRecord(rawEvent.assistantMessageEvent) &&
        ["text_delta", "thinking_delta", "toolcall_start"].includes(
          String(rawEvent.assistantMessageEvent.type),
        );
      const message = rawEvent.message;
      const isAssistantStart =
        eventType === "message_start" && isRecord(message) && message.role === "assistant";
      if (
        (assistantUpdate || isAssistantStart) &&
        this.pendingAsksFor(workerName).length === 0 &&
        (this.pendingToolsByWorker.get(workerName)?.size ?? 0) === 0
      ) {
        this.setObjectiveStatus(workerName, "waiting_llm");
      }
      if (eventType === "message_update") {
        const usageSource =
          isRecord(message) && isRecord(message.usage)
            ? message
            : isRecord(rawEvent.assistantMessageEvent) && isRecord(rawEvent.assistantMessageEvent.message)
              ? rawEvent.assistantMessageEvent.message
              : undefined;
        if (usageSource && this.refreshContextUsageFromMessage(workerName, usageSource, false)) {
          this.notifyUiChange(false);
        }
      }
    }

    if (eventType === "tool_execution_start") {
      const toolCallId = String(rawEvent.toolCallId ?? `${eventType}-${Date.now()}`);
      const toolName = String(rawEvent.toolName ?? "tool");
      const argSummary = formatToolArgSummary(rawEvent.args);
      const rawAskToolCallId =
        toolName === "ask_user" &&
        (typeof rawEvent.toolCallId === "string" || typeof rawEvent.toolCallId === "number")
          ? String(rawEvent.toolCallId).trim()
          : "";
      if (rawAskToolCallId) {
        const activeAskCalls = this.unpairedAskToolCallIdsByWorker.get(workerName) ?? [];
        if (!activeAskCalls.includes(rawAskToolCallId)) {
          activeAskCalls.push(rawAskToolCallId);
          this.unpairedAskToolCallIdsByWorker.set(workerName, activeAskCalls);
        }
      }
      const pending = this.pendingToolsByWorker.get(workerName) ?? new Map();
      pending.set(toolCallId, { toolCallId, toolName, args: rawEvent.args });
      this.pendingToolsByWorker.set(workerName, pending);
      const activeTools = this.activeToolsByWorker.get(workerName) ?? new Map();
      const toolStartedAt = Date.now();
      const toolEntry: WorkerHealthActiveTool = { toolCallId, toolName, startedAt: toolStartedAt, dwellMs: 0 };
      activeTools.set(toolCallId, toolEntry);
      this.noteActiveToolStartedActiveAt(toolEntry, toolStartedAt);
      this.activeToolsByWorker.set(workerName, activeTools);
      if (toolName === "ask_user") {
        this.clearRunningToolTimer(workerName);
      } else {
        this.armRunningToolTimer(workerName, toolCallId, toolName);
      }
      this.recordPendingDirectSteerTool(
        workerName,
        toolCallId,
        toolName,
        false,
        argSummary || undefined,
      );
      telemetry.tools.push({
        toolCallId,
        toolName,
        ...(argSummary ? { argSummary } : {}),
      });
      if (telemetry.startedAt === undefined) telemetry.startedAt = Date.now();

      for (const file of filePathsFromArgs(toolName, rawEvent.args)) {
        telemetry.files.push({ ...file, toolCallId });
      }
      const command = commandFromArgs(toolName, rawEvent.args);
      if (command) {
        telemetry.pendingBash.set(toolCallId, { command, startedAt: Date.now() });
      }
      this.setObjectiveStatus(
        workerName,
        this.pendingAsksFor(workerName).length > 0 ? "waiting_ask_tool" : "running_tool",
      );
      if (this.shouldEmitOutputFrame(workerName)) {
        const rawArgsText = cleanWorkerOutputText(extractToolCallText(rawEvent.args));
        const budget = Math.max(0, TOOL_CALL_FRAME_LIMIT - toolName.length - 1);
        const argsText = truncateToolCallText(rawArgsText, budget);
        const text = argsText ? `${toolName} ${argsText}` : toolName;
        this.emitOutputFrameFromHook(
          workerName,
          "tool_call",
          text.length <= TOOL_CALL_FRAME_LIMIT ? text : truncateToolCallText(text),
          { toolName },
        );
      }
    }

    if (eventType === "tool_execution_end") {
      const toolCallId = String(rawEvent.toolCallId ?? "");
      const toolName = String(rawEvent.toolName ?? "tool");
      const pending = this.pendingToolsByWorker.get(workerName) ?? new Map();
      pending.delete(toolCallId);
      this.pendingToolsByWorker.set(workerName, pending);
      const activeTools = this.activeToolsByWorker.get(workerName) ?? new Map();
      activeTools.delete(toolCallId);
      this.activeToolsByWorker.set(workerName, activeTools);
      if (pending.size === 0 || this.pendingAsksFor(workerName).length > 0) {
        this.clearRunningToolTimer(workerName);
      } else if (this.runningToolTimers.get(workerName)?.toolCallId === toolCallId) {
        const nextPending = [...pending.values()].find((item) => item.toolName !== "ask_user");
        if (nextPending) {
          this.armRunningToolTimer(workerName, nextPending.toolCallId, nextPending.toolName);
        } else {
          this.clearRunningToolTimer(workerName);
        }
      }

      const isError = rawEvent.isError === true;
      if (isError) {
        this.errorStreakByWorker.set(workerName, (this.errorStreakByWorker.get(workerName) ?? 0) + 1);
      } else {
        this.errorStreakByWorker.delete(workerName);
      }
      this.recordPendingDirectSteerTool(
        workerName,
        toolCallId || undefined,
        toolName,
        isError,
        String(rawEvent.result ?? "").slice(0, 120) || undefined,
      );
      const toolRecord = telemetry.tools.find((tool) => tool.toolCallId === toolCallId);
      if (toolRecord) {
        toolRecord.isError = isError;
        const res = rawEvent.result;
        const resultChars =
          typeof res === "string"
            ? res.length
            : res !== undefined && res !== null
              ? JSON.stringify(res).length
              : undefined;
        if (resultChars !== undefined) toolRecord.resultChars = resultChars;
      }

      const bash = telemetry.pendingBash.get(toolCallId);
      if (bash) {
        const observed: ToolTelemetryBash = {
          command: bash.command,
          ...(exitCodeFromResult(rawEvent.result) !== undefined
            ? { exitCode: exitCodeFromResult(rawEvent.result) }
            : {}),
          ...(keyOutputFromResult(rawEvent.result) ? { keyOutput: keyOutputFromResult(rawEvent.result) } : {}),
          ...(isError ? { isError: true } : {}),
          toolCallId,
        };
        telemetry.bash.push(observed);
        telemetry.pendingBash.delete(toolCallId);
      }

      if (rawEvent.isError === true && (toolName === "edit" || toolName === "write")) {
        // A failed edit/write did not actually change any file. Drop the optimistic
        // entry recorded at tool_execution_start so telemetry stays objective.
        telemetry.files = telemetry.files.filter((file) => file.toolCallId !== toolCallId);
      }

      if (BG_TOOL_NAMES.has(toolName)) {
        const jobs = pendingJobsFromResult(rawEvent.result);
        if (jobs) this.activeBgJobsByWorker.set(workerName, jobs);
      }
      if (toolName === "ask_user") {
        const rawEndedToolCallId =
          typeof rawEvent.toolCallId === "string" || typeof rawEvent.toolCallId === "number"
            ? String(rawEvent.toolCallId).trim()
            : "";
        if (rawEndedToolCallId) {
          this.removeUnpairedAskToolCallId(workerName, rawEndedToolCallId);
          // Only delete the pending ask bound to this specific completed ask_user toolCallId
          // so a delayed tool_execution_end can never wipe a newer ask started during answerAsk/flush.
          for (const [id, ask] of this.pendingAsks) {
            if (ask.worker === workerName && ask.toolCallId === rawEndedToolCallId) {
              this.pendingAsks.delete(id);
            }
          }
          if (
            this.pendingAsksFor(workerName).length === 0 &&
            (this.pendingAskNoticesByWorker.get(workerName)?.length ?? 0) > 0
          ) {
            void this.flushPendingAskNotices(workerName);
          }
        }
      }

      this.setObjectiveStatus(
        workerName,
        this.pendingAsksFor(workerName).length > 0
          ? "waiting_ask_tool"
          : pending.size > 0
            ? "running_tool"
            : "waiting_llm",
      );
      if (this.shouldEmitOutputFrame(workerName)) {
        const resultText = truncateToolResultText(cleanWorkerOutputText(extractToolResultText(rawEvent.result)));
        this.emitOutputFrameFromHook(workerName, "tool_result", resultText, {
          toolName,
          isError: Boolean(rawEvent.isError),
        });
      }
    }

    if (eventType === "stderr_line" && this.shouldEmitOutputFrame(workerName)) {
      const line = cleanWorkerOutputText(String(rawEvent.line ?? ""));
      if (line) this.emitOutputFrameFromHook(workerName, "stderr", line, { isError: true });
    }

    if (eventType === "compaction_end") {
      const now = Date.now();
      this.lastFoldOrCompactionAt.set(workerName, now);
      const prev = this.getEffectiveContextUsage(workerName);
      const result = isRecord(rawEvent.result) ? rawEvent.result : undefined;
      const tokensAfter =
        result && typeof result.tokensAfter === "number" && Number.isFinite(result.tokensAfter)
          ? result.tokensAfter
          : undefined;
      if (tokensAfter !== undefined) {
        const cw = prev?.contextWindow ?? this.resolveContextWindow(workerName);
        this.recordContextUsage(workerName, buildContextUsage(tokensAfter, cw, true, now), true);
      } else if (prev) {
        const cw = prev.contextWindow ?? this.resolveContextWindow(workerName);
        this.recordContextUsage(workerName, buildContextUsage(prev.usedTokens, cw, true, now), true);
      }
      this.notifyUiChange(true);
    }

    if (eventType === "message_end") {
      const message = rawEvent.message;
      if (isRecord(message) && (message.role === "toolResult" || message.role === "user")) {
        const rawBody = messageText(message);
        const toolLabel =
          message.role === "toolResult" && typeof message.toolName === "string" && message.toolName.trim()
            ? `[toolResult:${message.toolName.trim()}] `
            : "";
        if (rawBody.trim()) {
          this.recordLastTriggerInput(workerName, `${toolLabel}${rawBody}`);
        }
      }
      if (isRecord(message) && message.role === "assistant") {
        const gotRealUsage = this.refreshContextUsageFromMessage(workerName, message, true);
        if (!gotRealUsage) {
          const chars = estimateMessageChars(message);
          if (chars > 0) {
            const prev = this.getEffectiveContextUsage(workerName);
            const cw = prev?.contextWindow ?? this.resolveContextWindow(workerName);
            const nextUsed = (prev?.usedTokens ?? 0) + Math.ceil(chars / 4) + 4;
            this.recordContextUsage(workerName, buildContextUsage(nextUsed, cw, true), true);
          }
        }
        // Whole-turn output token accounting (reported usage.output or ceil(chars/4) estimate).
        this.accumulateTurnOutputTokens(workerName, message);
        const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
        const terminalError = extractAssistantTerminalError(message);
        const timestamp =
          toTimestamp(message.timestamp) ??
          toTimestamp(rawEvent.timestamp) ??
          this.turnStartedAt.get(workerName) ??
          Date.now();
        const text = messageText(message);
        let lastHopToolCallCount = 0;
        let lastHopHasThinking = false;
        if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (!isRecord(part)) continue;
            if (part.type === "toolCall") {
              lastHopToolCallCount += 1;
            } else if (
              part.type === "thinking" &&
              typeof part.thinking === "string" &&
              part.thinking.trim().length > 0
            ) {
              lastHopHasThinking = true;
            }
          }
        }
        const reportedHopOutput = extractMessageOutputTokens(message);
        const lastHopOutputTokens =
          reportedHopOutput !== undefined && reportedHopOutput > 0
            ? reportedHopOutput
            : estimateConservativeTokens(text);
        const key = this.outputKey(workerName, message, rawEvent, timestamp);
        const abortedTurn =
          stopReason === "aborted" ||
          this.explicitAbortPending.has(workerName) ||
          this.modelSwitchAbortByWorker.has(workerName);
        const stagedError =
          !abortedTurn && !this.retryingByWorker.has(workerName) ? terminalError : undefined;
        // A valid, non-abort, non-error assistant reply end anchors the Δ timer.
        if (!abortedTurn && !stagedError && !this.retryingByWorker.has(workerName)) {
          this.noteLlmReplyBoundary(workerName, Date.now());
          this.errorStreakByWorker.delete(workerName);
          this.retryStreakByWorker.delete(workerName);
          this.capturePendingDirectSteerReply(workerName, text, stopReason);
        }
        // message_end is read-only staging. The single settlement outlet is
        // agent_settled; markError / cooldown / delivery never run from here.
        this.finalAssistantByWorker.set(workerName, {
          text,
          timestamp,
          key,
          ...(stagedError ? { error: stagedError } : {}),
          ...(stopReason ? { stopReason } : {}),
          lastHopToolCallCount,
          lastHopHasThinking,
          lastHopOutputTokens,
        });
        this.bumpTurnGeneration(workerName);
        if (text) {
          this.lastAssistantText.set(workerName, text);
          this.recordMessagePreview(workerName, text, timestamp || Date.now());
        }
        if (stagedError) {
          this.lastErrorByWorker.set(workerName, stagedError);
        } else if (stopReason === "stop" || stopReason === "toolUse" || abortedTurn) {
          this.lastErrorByWorker.delete(workerName);
        }
      }
    }

    if (eventType === "auto_retry_start") {
      // Transient retry failures must not trigger cooldowns or error notices.
      this.retryStreakByWorker.set(workerName, (this.retryStreakByWorker.get(workerName) ?? 0) + 1);
      this.retryingByWorker.add(workerName);
      this.lastErrorByWorker.delete(workerName);
      const staged = this.finalAssistantByWorker.get(workerName);
      if (staged?.error) delete staged.error;
      const binding = this.store.getWorker(workerName);
      this.emitBridgeEvent({
        type: "auto_retry_start",
        worker: workerName,
        at: toTimestamp(rawEvent.timestamp) ?? Date.now(),
        ...(activeTaskId ? { taskId: activeTaskId } : {}),
        ...(binding?.profile ? { profile: binding.profile } : {}),
        ...(binding?.backend ? { backend: binding.backend } : {}),
        ...(binding?.parent ? { parent: binding.parent } : {}),
        ...(binding?.model ? { model: binding.model } : {}),
        ...(typeof rawEvent.attempt === "number" ? { attempt: rawEvent.attempt } : {}),
        ...(typeof rawEvent.maxAttempts === "number" ? { maxAttempts: rawEvent.maxAttempts } : {}),
        ...(typeof rawEvent.delayMs === "number" ? { delayMs: rawEvent.delayMs } : {}),
        ...(typeof rawEvent.errorMessage === "string" ? { errorMessage: rawEvent.errorMessage } : {}),
      });
    }

    if (eventType === "auto_retry_end") {
      this.retryingByWorker.delete(workerName);
      const success = rawEvent.success !== false;
      if (!success) {
        // Final retry failure is staged for the agent_settled outlet only.
        this.lastErrorByWorker.set(workerName, String(rawEvent.finalError ?? "Retry failed"));
      } else {
        this.lastErrorByWorker.delete(workerName);
        this.retryStreakByWorker.delete(workerName);
        this.errorStreakByWorker.delete(workerName);
        const staged = this.finalAssistantByWorker.get(workerName);
        if (staged?.error) delete staged.error;
      }
      const binding = this.store.getWorker(workerName);
      this.emitBridgeEvent({
        type: "auto_retry_end",
        worker: workerName,
        at: toTimestamp(rawEvent.timestamp) ?? Date.now(),
        ...(activeTaskId ? { taskId: activeTaskId } : {}),
        ...(binding?.profile ? { profile: binding.profile } : {}),
        ...(binding?.backend ? { backend: binding.backend } : {}),
        ...(binding?.parent ? { parent: binding.parent } : {}),
        ...(binding?.model ? { model: binding.model } : {}),
        ...(typeof rawEvent.attempt === "number" ? { attempt: rawEvent.attempt } : {}),
        success,
        ...(typeof rawEvent.finalError === "string" ? { finalError: rawEvent.finalError } : {}),
        ...(typeof rawEvent.errorMessage === "string" ? { errorMessage: rawEvent.errorMessage } : {}),
      });
    }

    if (eventType === "agent_end") {
      this.pendingBgFollowUpByWorker.delete(workerName);
    }
    const liveChanged = this.live.onEvent(workerName, event, activeTaskId);

    if (eventType === "agent_settled") {
      this.pendingBgFollowUpByWorker.delete(workerName);
      const stoppedOverlay = this.getStoppedWaiting(workerName);
      if (stoppedOverlay) {
        // M10.4b: short-circuit at the very front of agent_settled before degeneration Judge,
        // thinking downgrade, in-place error retry, settlement hold (soft_reject_empty_turn),
        // and error rules. Keep active tasks non-terminal RUNNING and park the node quietly.
        this.retryingByWorker.delete(workerName);
        if (rawEvent.aborted === true) this.abortedByWorker.add(workerName);
        else this.abortedByWorker.delete(workerName);
        this.explicitAbortPending.delete(workerName);
        this.modelSwitchAbortByWorker.delete(workerName);
        this.clearInPlaceRetryTimer(workerName);
        this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
        this.thinkingDowngradeAttemptsByWorker.delete(workerName);
        this.cancelInFlightDegenerationJudge(workerName);
        this.clearRunningToolTimer(workerName);
        this.pendingToolsByWorker.set(workerName, new Map());
        this.activeToolsByWorker.set(workerName, new Map());
        this.unpairedAskToolCallIdsByWorker.delete(workerName);
        this.lastErrorByWorker.delete(workerName);
        this.finalAssistantByWorker.delete(workerName);
        this.turnStartedAt.delete(workerName);
        const asks = this.pendingAsksFor(workerName);
        this.setObjectiveStatus(workerName, asks.length > 0 ? "waiting_ask_tool" : "idle");
        this.live.setActivity(
          workerName,
          `stopped-waiting (${stoppedOverlay.mode})`,
          activeTaskId,
          true,
        );
        this.notifyUiChange(true);
        return;
      }
      const observedError = this.lastErrorByWorker.get(workerName);
      // Capture retry counters before the in-place retry map is reset below; these
      // signals distinguish an exhausted recovery chain from a non-retryable error.
      const inPlaceRetryAttempts = this.inPlaceErrorRetryAttemptsByWorker.get(workerName) ?? 0;
      const thinkingDowngradeAttempts =
        this.thinkingDowngradeAttemptsByWorker.get(workerName) ?? 0;
      const modelSwitchAbort = this.modelSwitchAbortByWorker.has(workerName);
      const explicitAbort = this.explicitAbortPending.has(workerName);
      this.retryingByWorker.delete(workerName);
      if (rawEvent.aborted === true) this.abortedByWorker.add(workerName);
      else this.abortedByWorker.delete(workerName);
      if (explicitAbort || modelSwitchAbort) {
        this.bumpTurnGeneration(workerName);
        const hkAbort =
          explicitAbort ? this.housekeepingWorkers.get(workerName) : undefined;
        const hkTimeoutSettled = Boolean(
          hkAbort && hkAbort.outcome === "timeout" && hkAbort.abortAwaitingSettle,
        );
        if (hkTimeoutSettled && hkAbort) {
          hkAbort.abortAwaitingSettle = false;
          hkAbort.abortSettled = true;
          hkAbort.clearFallbackTimer?.();
        }
        // R2-1: emit the "aborted" boundary report before dropping the receipt.
        this.consumePendingDirectSteerForBoundary(workerName, "aborted");
        this.pendingDirectSteerReceipts.delete(workerName);
        this.suppressedBoundaryDirectSteerNotice.delete(workerName);
        // abort() / hot model recovery already produced the authoritative result.
        // Do not emit a second settlement or mark an expected abort as an error.
        this.explicitAbortPending.delete(workerName);
        this.modelSwitchAbortByWorker.delete(workerName);
        this.clearInPlaceRetryTimer(workerName);
        this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
        this.finalAssistantByWorker.delete(workerName);
        this.lastErrorByWorker.delete(workerName);
        this.clearRunningToolTimer(workerName);
        this.pendingToolsByWorker.set(workerName, new Map());
        this.activeToolsByWorker.set(workerName, new Map());
        this.unpairedAskToolCallIdsByWorker.delete(workerName);
        this.turnStartedAt.delete(workerName);
        if (hkTimeoutSettled) {
          this.setObjectiveStatus(workerName, "idle");
          void this.trackWriteOp(
            (async () => {
              if (this.pendingPhysicalPrune.has(workerName)) {
                await this.maybeRunPhysicalPrune(workerName);
              }
              await this.drainQueuedHousekeepingTask(workerName);
              if (this.detourStateByWorker.get(workerName)?.probeBackPending) {
                await this.runDetourProbeBack(workerName);
              }
            })(),
          );
          this.notifyUiChange(true);
          return;
        }
        if (explicitAbort && this.pendingPhysicalPrune.has(workerName)) {
          void this.maybeRunPhysicalPrune(workerName);
        }
        if (this.detourStateByWorker.get(workerName)?.probeBackPending) {
          void this.trackWriteOp(this.runDetourProbeBack(workerName));
        }
        this.notifyUiChange(true);
        return;
      }
      this.clearRunningToolTimer(workerName);
      this.pendingToolsByWorker.set(workerName, new Map());
      this.activeToolsByWorker.set(workerName, new Map());
      this.unpairedAskToolCallIdsByWorker.delete(workerName);
      const allActiveJobs = this.getActiveBgJobs(workerName);
      this.activeBgJobsByWorker.set(workerName, allActiveJobs);
      const activeJobs = this.getBlockingBgJobs(workerName);
      const asks = this.pendingAsksFor(workerName);
      const subtreePending = this.subtreeHasPending(workerName);
      const adapter = this.adapters.get(workerName);
      const replayKey = this.degenerationTaskKey(workerName, activeTaskId);
      // M10.3.1 Stage-1 0-token physical screen -> Stage-2 stateless judge (or static fallback).
      if (!observedError && adapter && this.isDegenerationGuardActive()) {
        const suspectObserved = this.matchesDegenerationPhysicalScreen(workerName, adapter, {
          asks,
          activeJobs,
          subtreePending,
        });
        if (suspectObserved) {
          const judgeConfigured = Boolean(
            this.degenerationJudgeFn && this.getDegenerationConfig().judgeModel,
          );
          if (judgeConfigured) {
            const turnGen = this.turnGenerationByWorker.get(workerName) ?? 0;
            const suspectModel = this.store.getWorker(workerName)?.model;
            const existingJudge = this.degenerationJudgeInFlightByWorker.get(workerName);
            if (
              existingJudge &&
              existingJudge.adapter === adapter &&
              existingJudge.turnGen === turnGen
            ) {
              return;
            }
            if (existingJudge) {
              this.cancelInFlightDegenerationJudge(workerName);
            }
            const entry = { turnGen, adapter, controller: new AbortController() };
            this.degenerationJudgeInFlightByWorker.set(workerName, entry);
            this.runTrackedTimerOp(async () => {
              let verdict: DegenerationJudgeVerdict;
              try {
                verdict = await this.evaluateDegenerationVerdict(
                  workerName,
                  suspectObserved,
                  entry.controller.signal,
                );
              } catch (error) {
                verdict = staticFallbackVerdict(
                  suspectObserved.text,
                  error instanceof Error ? error.message : String(error),
                );
              } finally {
                if (this.degenerationJudgeInFlightByWorker.get(workerName) === entry) {
                  this.degenerationJudgeInFlightByWorker.delete(workerName);
                }
              }
              const activeTaskAfterJudge = activeTaskId
                ? this.store.getTask(activeTaskId)
                : undefined;
              const currentBindingAfterJudge = this.store.getWorker(workerName);
              if (
                this.disposed ||
                this.isPaused() ||
                Boolean(this.getStoppedWaiting(workerName)) ||
                this.explicitAbortPending.has(workerName) ||
                this.modelSwitchAbortByWorker.has(workerName) ||
                this.adapters.get(workerName) !== adapter ||
                (this.turnGenerationByWorker.get(workerName) ?? 0) !== turnGen ||
                !currentBindingAfterJudge ||
                currentBindingAfterJudge.model !== suspectModel ||
                (activeTaskAfterJudge && TERMINAL_STATUSES.has(activeTaskAfterJudge.status))
              ) {
                return;
              }
              if (!verdict.valid) {
                if (
                  this.recoverConfirmedDegeneration(
                    workerName,
                    suspectObserved,
                    { asks, activeJobs, subtreePending },
                    verdict,
                  )
                ) {
                  return;
                }
              } else {
                this.degenerationReplayAttemptsByTask.delete(replayKey);
              }
              this.finalizeAgentSettled(
                workerName,
                undefined,
                inPlaceRetryAttempts,
                thinkingDowngradeAttempts,
                asks,
                activeJobs,
                subtreePending,
                verdict.source === "judge" && verdict.valid === true,
              );
            });
            return;
          }
          const staticVerdict = staticFallbackVerdict(
            suspectObserved.text,
            "judge_model_unconfigured",
          );
          if (
            !staticVerdict.valid &&
            this.recoverConfirmedDegeneration(
              workerName,
              suspectObserved,
              { asks, activeJobs, subtreePending },
              staticVerdict,
            )
          ) {
            return;
          }
          if (staticVerdict.valid) {
            this.degenerationReplayAttemptsByTask.delete(replayKey);
          }
        } else {
          this.degenerationReplayAttemptsByTask.delete(replayKey);
        }
      }
      this.finalizeAgentSettled(
        workerName,
        observedError,
        inPlaceRetryAttempts,
        thinkingDowngradeAttempts,
        asks,
        activeJobs,
        subtreePending,
      );
      return;
    }

    if (liveChanged) {
      this.notifyUiChange(
        eventType === "tool_execution_start" ||
          eventType === "tool_execution_end" ||
          eventType === "auto_retry_start" ||
          eventType === "auto_retry_end" ||
          eventType === "extension_ui_request" ||
          eventType === "extension_error",
      );
    }
  }

  private finalizeAgentSettled(
    workerName: string,
    observedError: string | undefined,
    inPlaceRetryAttempts: number,
    thinkingDowngradeAttempts: number,
    asks: PendingWorkerAsk[],
    activeJobs: PendingJob[],
    subtreePending: boolean,
    judgeApprovedValid = false,
  ): void {
      if (this.getStoppedWaiting(workerName)) return;
      if (!observedError) {
        this.errorAttemptTracker.resetTurn(
          this.turnAttemptKey(workerName, this.activeTaskByWorker.get(workerName)),
        );
        void this.maybeRestoreStudioModel(workerName);
      }
      const hasActiveTask = this.ownsActiveTask(workerName);
      const settledStatus: WorkerStatus = asks.length > 0
        ? "waiting_ask_tool"
        : observedError
          ? "error"
          : hasActiveTask && (activeJobs.length > 0 || subtreePending)
            ? "pending_idle"
            : "idle";
      const thinkingDowngradeResolver =
        this.modelPriority.resolveThinkingDowngradeOnError?.bind(this.modelPriority);
      let thinkingDowngradeApplicable = false;
      if (
        observedError &&
        asks.length === 0 &&
        activeJobs.length === 0 &&
        !subtreePending &&
        thinkingDowngradeResolver
      ) {
        const binding = this.store.getWorker(workerName);
        const adapter = this.adapters.get(workerName);
        const lastPrompt = this.lastPromptByWorker.get(workerName);
        if (
          binding &&
          adapter?.setThinkingLevel &&
          lastPrompt &&
          this.isPiRpcWorker(binding.backend) &&
          binding.thinkingLevel
        ) {
          const nextLevel = thinkingDowngradeResolver(
            observedError,
            binding.thinkingLevel,
            binding.model,
            binding.backend,
          );
          const currentIdx = THINKING_LEVEL_ORDER.indexOf(binding.thinkingLevel);
          const nextIdx = nextLevel ? THINKING_LEVEL_ORDER.indexOf(nextLevel) : -1;
          thinkingDowngradeApplicable = Boolean(nextLevel && nextIdx >= 0 && nextIdx < currentIdx);
        }
      }
      if (
        observedError &&
        asks.length === 0 &&
        activeJobs.length === 0 &&
        !subtreePending &&
        thinkingDowngradeResolver
      ) {
        const binding = this.store.getWorker(workerName);
        const adapter = this.adapters.get(workerName);
        const lastPrompt = this.lastPromptByWorker.get(workerName);
        if (
          binding &&
          adapter?.setThinkingLevel &&
          lastPrompt &&
          this.isPiRpcWorker(binding.backend) &&
          binding.thinkingLevel
        ) {
          const attempts = this.thinkingDowngradeAttemptsByWorker.get(workerName) ?? 0;
          if (attempts < MAX_THINKING_DOWNGRADE_RETRIES) {
            const nextLevel = thinkingDowngradeResolver(
              observedError,
              binding.thinkingLevel,
              binding.model,
              binding.backend,
            );
            const currentIdx = THINKING_LEVEL_ORDER.indexOf(binding.thinkingLevel);
            const nextIdx = nextLevel ? THINKING_LEVEL_ORDER.indexOf(nextLevel) : -1;
            if (nextLevel && nextIdx >= 0 && nextIdx < currentIdx) {
              this.thinkingDowngradeAttemptsByWorker.set(workerName, attempts + 1);
              this.runTrackedTimerOp(() =>
                this.performInPlaceThinkingDowngradeRetry(
                  workerName,
                  adapter,
                  nextLevel,
                  lastPrompt,
                  attempts + 1,
                ),
              );
              return;
            }
          }
        }
      }
      let policyHandledRetry = false;
      const adapter = this.adapters.get(workerName);
      if (
        observedError &&
        asks.length === 0 &&
        activeJobs.length === 0 &&
        !subtreePending &&
        this.modelPriority.resolveInPlaceRetryOnError
      ) {
        const binding = this.store.getWorker(workerName);
        const lastPrompt = this.lastPromptByWorker.get(workerName);
        if (binding && adapter && lastPrompt && this.isPiRpcWorker(binding.backend)) {
          const currentAttempts = this.inPlaceErrorRetryAttemptsByWorker.get(workerName) ?? 0;
          const nextAttempt = currentAttempts + 1;
          const decision = this.modelPriority.resolveInPlaceRetryOnError(
            observedError,
            nextAttempt,
            binding.model,
            binding.profile,
            binding.backend,
          );
          const maxRetries =
            decision && typeof decision.maxRetries === "number" && Number.isFinite(decision.maxRetries)
              ? Math.floor(decision.maxRetries)
              : 0;
          const delayMs =
            decision && typeof decision.delayMs === "number" && Number.isFinite(decision.delayMs)
              ? Math.max(0, Math.round(decision.delayMs))
              : -1;
          if (decision && maxRetries >= 1 && delayMs >= 0 && nextAttempt <= maxRetries) {
            policyHandledRetry = true;
            this.inPlaceErrorRetryAttemptsByWorker.set(workerName, nextAttempt);
            this.runTrackedTimerOp(() =>
              this.performInPlaceErrorRetry(
                workerName,
                adapter,
                lastPrompt,
                nextAttempt,
                { ...decision, delayMs, maxRetries },
              ),
            );
            return;
          }
        }
      }
      this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
      let quotaHalted = false;
      if (observedError) {
        const currentBinding = this.store.getWorker(workerName);
        if (currentBinding) {
          const plugin = this.registry.resolve(currentBinding.backend);
          const classified = plugin?.classifyError
            ? plugin.classifyError(observedError)
            : classifyCommonError(observedError);
          quotaHalted = this.resolveAutoFallbackSuppression(
            workerName,
            currentBinding,
            observedError,
            classified,
          ).autoFallbackSuppressed;
        }
      }
      if (
        !judgeApprovedValid &&
        this.maybeHoldTurnSettlement(workerName, observedError, {
          asks,
          activeJobs,
          subtreePending,
        }, {
          toolCallCount: this.getTurnToolCallCount(workerName),
          pendingAsk: asks.length > 0,
          pendingBackground: activeJobs.length > 0,
          pendingSubtree: subtreePending,
          retriesExhausted: observedError ? inPlaceRetryAttempts > 0 : false,
          thinkingDowngradeExhausted: observedError
            ? (thinkingDowngradeAttempts > 0 || !thinkingDowngradeApplicable)
            : false,
          quotaHalted,
          httpStatus: this.deriveTurnHttpStatus(observedError),
        })
      ) {
        return;
      }
      // Configurable error-rules engine: only active when the mounted policy opts
      // in (errorHandling / getErrorHandlingConfig / applyErrorRuleOverride), and
      // runs only after explicit policy hooks (suppression, settlement hold,
      // resolveInPlaceRetryOnError) decline, preserving policy precedence.
      if (
        observedError &&
        this.isErrorRulesAutoRecoverEnabled() &&
        !quotaHalted &&
        adapter &&
        asks.length === 0 &&
        activeJobs.length === 0 &&
        !subtreePending &&
        !policyHandledRetry
      ) {
        const binding = this.store.getWorker(workerName);
        const lastPrompt = this.lastPromptByWorker.get(workerName);
        if (binding && lastPrompt && this.isPiRpcWorker(binding.backend)) {
          const turnKey = this.turnAttemptKey(workerName, this.activeTaskByWorker.get(workerName));
          const ruleEval = testErrorAgainstRules(
            this.getErrorHandlingConfig(),
            this.errorAttemptTracker,
            turnKey,
            this.buildErrorRuleContext(workerName, observedError),
          );
          if (ruleEval) {
            const rule = ruleEval.rule;
            if (ruleEval.exhausted) {
              this.errorAttemptTracker.resetTurn(turnKey);
              if (this.markError(workerName, observedError, { rule, ruleExhausted: true })) return;
            } else {
              this.errorAttemptTracker.recordAttempt(turnKey, rule.id);
              this.emitErrorRuleEvent("error_rule_matched", workerName, {
                ruleId: rule.id,
                attempt: ruleEval.attempt,
                maxAttempts: ruleEval.maxAttemptsForRule,
                delayMs: ruleEval.delayMs,
                action: rule.onExhausted.action,
              });
              this.runTrackedTimerOp(() =>
                this.performInPlaceErrorRetry(workerName, adapter, lastPrompt, ruleEval.attempt, {
                  delayMs: ruleEval.delayMs ?? 0,
                  maxRetries: ruleEval.maxAttemptsForRule,
                  reason: rule.description,
                  ruleId: rule.id,
                }),
              );
              return;
            }
          }
        }
      }
      let errorAlreadySettling = false;
      if (observedError) {
        // Single settlement outlet: cooldown, waiter wake and notice happen here.
        // Only consume the Direct-Steer receipt once in-place retry / thinking
        // downgrade and settlement hold have all declined to recover this turn.
        this.consumePendingDirectSteerForBoundary(
          workerName,
          asks.length > 0
            ? "waiting_ask_tool"
            : observedError
              ? "error"
              : "settled_in_first_turn",
        );
        if (this.markError(workerName, observedError)) return;
        if (this.housekeepingWorkers.has(workerName)) {
          // markError() already scheduled settleAndMaybePrune() for the housekeeping error path.
          errorAlreadySettling = true;
        }
      } else {
        this.consumePendingDirectSteerForBoundary(
          workerName,
          asks.length > 0 ? "waiting_ask_tool" : "settled_in_first_turn",
        );
      }
      this.setObjectiveStatus(workerName, settledStatus);
      const housekeepingAtSettle = this.housekeepingWorkers.get(workerName);
      if (housekeepingAtSettle && !housekeepingAtSettle.outcome && !observedError) {
        // Ensure a clean silent housekeeping turn that emits no assistant text (causing
        // deliverTurnSettled to return early) still clears housekeepingWorkers and drains.
        housekeepingAtSettle.outcome = "settled";
      }
      const settledTaskId = this.activeTaskByWorker.get(workerName);
      if (settledTaskId && (asks.length > 0 || (!observedError && (activeJobs.length > 0 || subtreePending)))) {
        this.store.updateTask(settledTaskId, {
          workerState: asks.length > 0 ? "waiting_ask_tool" : "pending_idle",
          ...(activeJobs.length > 0 ? { pendingJobs: activeJobs } : {}),
          stateUpdatedAt: Date.now(),
        });
      }
      if (!errorAlreadySettling) {
        void this.trackWriteOp(this.settleAndMaybePrune(workerName));
      }
      this.notifyUiChange(true);
  }

  private async performInPlaceErrorRetry(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
    promptText: string,
    attempt: number,
    decision: InPlaceErrorRetryDecision & { ruleId?: string },
  ): Promise<void> {
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const binding = this.store.getWorker(workerName);
    const now = Date.now();
    this.clearDeferredError(workerName);
    this.lastErrorByWorker.delete(workerName);
    this.finalAssistantByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.turnStartedAt.set(workerName, now);
    this.store.updateWorker(workerName, {
      status: "waiting_llm",
      lastError: undefined,
      ...this.workTimerTransitionPatch(workerName, undefined, "waiting_llm", now),
      stateUpdatedAt: now,
    });
    if (activeTaskId) {
      this.store.updateTask(activeTaskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        lastError: undefined,
        stateUpdatedAt: now,
      });
    }
    const reasonPart = decision.reason?.trim() ? ` (${decision.reason.trim()})` : "";
    const noticeText = decision.ruleId
      ? `⟳ [rule:${decision.ruleId}] ${decision.delayMs > 0 ? `${Math.round(decision.delayMs / 1000)}s ` : ""}(${attempt}/${decision.maxRetries}) on ${binding?.model ?? "current model"}${reasonPart}...`
      : `⟳ In-place retry (${attempt}/${decision.maxRetries}) on ${binding?.model ?? "current model"} after ${decision.delayMs}ms${reasonPart}...`;
    this.live.appendNotice(
      workerName,
      noticeText,
      {
        taskId: activeTaskId,
        activity: `${decision.ruleId ? `[rule:${decision.ruleId}] ` : ""}in-place retry (${attempt}/${decision.maxRetries}) in ${decision.delayMs}ms`,
      },
    );
    this.notifyUiChange(true);

    if (decision.delayMs > 0) {
      const wokeCleanly = await this.sleepInPlaceRetry(workerName, decision.delayMs);
      if (!wokeCleanly) return;
    }

    const currentTask = activeTaskId ? this.store.getTask(activeTaskId) : undefined;
    const currentBinding = this.store.getWorker(workerName);
    if (
      this.disposed ||
      this.adapters.get(workerName) !== adapter ||
      !currentBinding ||
      currentBinding.status === "offline" ||
      this.explicitAbortPending.has(workerName) ||
      this.modelSwitchAbortByWorker.has(workerName) ||
      (currentTask && TERMINAL_STATUSES.has(currentTask.status))
    ) {
      return;
    }

    try {
      await this.awaitPendingPhysicalPrune(workerName);
      const postPruneTask = activeTaskId ? this.store.getTask(activeTaskId) : undefined;
      const postPruneBinding = this.store.getWorker(workerName);
      if (
        this.disposed ||
        this.adapters.get(workerName) !== adapter ||
        !postPruneBinding ||
        postPruneBinding.status === "offline" ||
        this.explicitAbortPending.has(workerName) ||
        this.modelSwitchAbortByWorker.has(workerName) ||
        (postPruneTask && TERMINAL_STATUSES.has(postPruneTask.status))
      ) {
        return;
      }
      await adapter.prompt(promptText);
    } catch (error) {
      if (
        this.disposed ||
        this.adapters.get(workerName) !== adapter ||
        this.explicitAbortPending.has(workerName) ||
        this.modelSwitchAbortByWorker.has(workerName)
      ) {
        return;
      }
      this.inPlaceErrorRetryAttemptsByWorker.delete(workerName);
      const msg = error instanceof Error ? error.message : String(error);
      this.markError(workerName, msg);
      this.setObjectiveStatus(workerName, "error");
      void this.trackWriteOp(this.settleAndMaybePrune(workerName));
      this.notifyUiChange(true);
    }
  }

  private async performInPlaceThinkingDowngradeRetry(
    workerName: string,
    adapter: WorkerRuntimeAdapter,
    nextLevel: WorkerThinkingLevel,
    promptText: string,
    attempt: number,
  ): Promise<void> {
    const activeTaskId = this.activeTaskByWorker.get(workerName);
    const now = Date.now();
    this.lastErrorByWorker.delete(workerName);
    this.finalAssistantByWorker.delete(workerName);
    this.telemetryByWorker.set(workerName, newTelemetry());
    this.pendingToolsByWorker.set(workerName, new Map());
    this.turnOutputTokensByWorker.delete(workerName);
    this.turnStartedAt.set(workerName, now);
    this.store.updateWorker(workerName, {
      thinkingLevel: nextLevel,
      status: "waiting_llm",
      lastError: undefined,
      ...this.workTimerTransitionPatch(workerName, undefined, "waiting_llm", now),
      stateUpdatedAt: now,
    });
    if (activeTaskId) {
      this.store.updateTask(activeTaskId, {
        status: "RUNNING",
        workerState: "waiting_llm",
        lastError: undefined,
        stateUpdatedAt: now,
      });
    }
    this.live.appendNotice(
      workerName,
      `⚙ Downgrading thinking level -> ${nextLevel} (retry ${attempt}/${MAX_THINKING_DOWNGRADE_RETRIES}) and retrying...`,
      {
        taskId: activeTaskId,
        activity: `thinking -> ${nextLevel} (retry ${attempt})`,
      },
    );
    this.notifyUiChange(true);
    try {
      await adapter.setThinkingLevel!(nextLevel);
      if (this.disposed || !this.adapters.has(workerName) || this.explicitAbortPending.has(workerName)) {
        return;
      }
      await adapter.prompt(promptText);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.markError(workerName, msg);
      this.setObjectiveStatus(workerName, "error");
      void this.trackWriteOp(this.settleAndMaybePrune(workerName));
      this.notifyUiChange(true);
    }
  }

}

export function generateTaskId(): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `T-${stamp}-${random}`;
}
