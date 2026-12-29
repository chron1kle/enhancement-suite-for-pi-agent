import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS,
  DEFAULT_DEGENERATION_MAX_REPLAYS,
  DEFAULT_ERROR_HANDLING_CONFIG,
  DEFAULT_WEB_TO_STUDIO_PAIRS,
  isActivePolicyOverride,
  loadErrorHandlingLayers,
  mergeErrorHandlingLayers,
  validateSafeRegex,
  type ErrorHandlingConfig,
  type ErrorRule,
  type ErrorRuleAction,
} from "./error-rules.ts";
import { atomicWriteFileSync, withFileLockSync } from "./atomic-fs.ts";
import { ProxyWebStudioGuard } from "./proxy-web-studio-guard.ts";
import {
  AGY_LEAF_PREFERRED_MODEL,
  clampThinkingLevelForModel,
  hasPairedStudioModel,
  normalizeLeafWebModel,
  DEFAULT_IN_PLACE_MAX_RETRIES,
  DEFAULT_IN_PLACE_RETRY_DELAYS_MS,
  DEFAULT_MODEL_COOLDOWN_MS,
  DEFAULT_THINKING_LEVEL,
  DELEGATION_PROFILE_CHAINS,
  DelegationModelStrategy,
  EXPLICIT_LIGHT_MODEL,
  extractGatewayHttpStatusCodes,
  extractSupportedThinkingLevels,
  formatShortModelLabel,
  FREE_QUOTA_IN_PLACE_MAX_RETRIES,
  FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS,
  FREE_QUOTA_PROTECTED_MODELS,
  isFreeQuotaProtectedModel,
  isPiRpcBackendId,
  isQuotaOrBillingExhaustedError,
  isTransientUpstreamStreamError,
  isThinkingUnsupportedHttp400,
  LEAF_BACKUP_MODELS,
  LEAF_FALLBACK_MODEL,
  LEAF_MODEL_CHAIN,
  LEAF_PRIMARY_MODELS,
  LEAF_PRIMARY_RATIO,
  LEAF_TOP_PRIORITY_MODELS,
  LEAF_TOP_PRIORITY_RATIO,
  LEGACY_EXPLICIT_LIGHT_MODEL,
  MODEL_DEFAULT_THINKING_LEVELS,
  normalizeAgyHeliumModel,
  normalizeAgyVariantModel,
  normalizeLegacyModelId,
  normalizeModelAlias,
  normalizeModelId,
  normalizeModelThinkingKey,
  ORCHESTRATOR_MODEL_CHAIN,
  QUOTA_EXHAUSTED_COOLDOWN_MS,
  QUOTA_EXHAUSTED_HALT_MARKER,
  QUOTA_OR_BILLING_EXHAUSTED_PATTERNS,
  resolveAutoFallbackSuppressionOnError,
  resolveInPlaceRetryOnError,
  resolveModelDefaultThinkingLevel,
  resolveThinkingDowngradeOnError,
  type ActiveModelCooldown,
  type AutoFallbackSuppressionDecision,
  type ClassifiedError,
  type DefaultModelSelection,
  type DelegationModelStrategyOptions,
  type ErrorCategory,
  type InPlaceRetryDecision,
  type ModelCatalogEntry,
  type ModelCooldownEntry,
  type ModelCooldownStatus,
  type ModelPolicyConfig,
  type ModelPriorityContext,
  type ModelSelectionContext,
  type ModelStrategyProvider,
  type WorkerBindingModelLike,
  type WorkerThinkingLevel,
} from "./model-strategy.ts";
import {
  ANTI_PINGPONG_OBSERVATION_MS,
  DAEMON_MODEL_CHAIN,
  PROBE_BACK_COOLDOWN_MS,
  PROBE_BACK_REASON,
  type BridgeKernelEventLike,
} from "./model-strategy.ts";
import {
  DEFAULT_OVERRIDE_TTL_MS,
  GLOBAL_POLICY_OVERRIDES_FILE,
  LOCAL_POLICY_OVERRIDES_FILE,
  OVERRIDES_LOCK_STALE_MS,
  OVERRIDES_LOCK_TIMEOUT_MS,
  OVERRIDES_LOCK_RETRY_MS,
  isShippedPackageDir,
  registerDaemonToolsForPi,
  resolveDaemonStateDir,
  resolveGlobalDaemonDir,
  resolveMetaMemoryDir,
  resolveSafePersistentRoot,
  type DaemonMetaMemory,
  type PiToolHost,
} from "./daemon-tools.ts";
import {
  buildDaemonPulseSnapshot,
  callPolicyAction,
  projectDaemonPulseContext,
  type DaemonPulseActionRequest,
  type DaemonPulseListedWorker,
  type WorkerHealthActiveTool,
  type WorkerHealthSnapshot,
  type WorkerHistorySliceQuery,
  type WorkerOutputFrame,
  type WorkerProcessActivity,
} from "./daemon-pulse.ts";
import { wireDaemonRuntime, notifyDaemonSessionChanged, notifyDaemonPauseStateChanged, getDaemonRuntimeHandle, registerPolicyRefreshListener } from "./daemon-runtime.ts";
import type {
  ErrorRoutingContextLike,
  ErrorRoutingDecisionLike,
  ErrorRoutingEscalationLike,
} from "./model-strategy.ts";
import {
  DaemonPromptAssembler,
  STAGE2_MARKER,
  createAdvisorySteerGuard,
} from "./daemon-prompt.ts";
import {
  resolveDelegationSystemPrompt,
  type RuntimeConfigCardSnapshot,
} from "./prompt-composer.ts";
import {
  createAxiomSyncWatcher,
  createAxiomsCommandSpec,
  type AxiomsCommandSpec,
} from "./frontstage-axioms.ts";
import {
  MetaMemoryStore,
  type UiNotice,
  type UiNoticeResult,
} from "./meta-memory-store.ts";

export {
  AGY_LEAF_PREFERRED_MODEL,
  clampThinkingLevelForModel,
  DEFAULT_IN_PLACE_MAX_RETRIES,
  DEFAULT_IN_PLACE_RETRY_DELAYS_MS,
  DEFAULT_MODEL_COOLDOWN_MS,
  DEFAULT_THINKING_LEVEL,
  DELEGATION_PROFILE_CHAINS,
  DelegationModelStrategy,
  EXPLICIT_LIGHT_MODEL,
  extractGatewayHttpStatusCodes,
  extractSupportedThinkingLevels,
  formatShortModelLabel,
  FREE_QUOTA_IN_PLACE_MAX_RETRIES,
  FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS,
  FREE_QUOTA_PROTECTED_MODELS,
  isFreeQuotaProtectedModel,
  isPiRpcBackendId,
  isQuotaOrBillingExhaustedError,
  isTransientUpstreamStreamError,
  isThinkingUnsupportedHttp400,
  LEAF_BACKUP_MODELS,
  LEAF_FALLBACK_MODEL,
  LEAF_MODEL_CHAIN,
  LEAF_PRIMARY_MODELS,
  LEAF_PRIMARY_RATIO,
  LEAF_TOP_PRIORITY_MODELS,
  LEAF_TOP_PRIORITY_RATIO,
  LEGACY_EXPLICIT_LIGHT_MODEL,
  MODEL_DEFAULT_THINKING_LEVELS,
  normalizeAgyHeliumModel,
  normalizeAgyVariantModel,
  normalizeLegacyModelId,
  normalizeModelAlias,
  normalizeModelId,
  normalizeModelThinkingKey,
  ORCHESTRATOR_MODEL_CHAIN,
  QUOTA_EXHAUSTED_COOLDOWN_MS,
  QUOTA_EXHAUSTED_HALT_MARKER,
  QUOTA_OR_BILLING_EXHAUSTED_PATTERNS,
  resolveAutoFallbackSuppressionOnError,
  resolveInPlaceRetryOnError,
  resolveModelDefaultThinkingLevel,
  resolveThinkingDowngradeOnError,
  type ActiveModelCooldown,
  type AutoFallbackSuppressionDecision,
  type ClassifiedError,
  type DefaultModelSelection,
  type DelegationModelStrategyOptions,
  type ErrorCategory,
  type InPlaceRetryDecision,
  type ModelCatalogEntry,
  type ModelCooldownEntry,
  type ModelCooldownStatus,
  type ModelPolicyConfig,
  type ModelPriorityContext,
  type ModelSelectionContext,
  type ModelStrategyProvider,
  type WorkerBindingModelLike,
  type WorkerThinkingLevel,
};

/** Module identity exposed for suite build-target verification. */
export const MODULE_URL = import.meta.url;

export interface DelegationModeSkeleton {
  readonly name: string;
}

export function createDelegationModeSkeleton(): DelegationModeSkeleton {
  return { name: "delegation-mode" };
}
export {
  ANTI_PINGPONG_OBSERVATION_MS,
  DAEMON_MODEL_CHAIN,
  PROBE_BACK_COOLDOWN_MS,
  PROBE_BACK_REASON,
};
export {
  DAEMON_SELF_PROTECT_MODEL,
  DAEMON_SELF_PROTECT_THINKING,
  DEFAULT_DAEMON_SELF_SWITCH_THRESHOLD,
  evaluateDaemonSelfProtection,
  formatPatrolDigest,
} from "./daemon-runtime.ts";
export type {
  WorkerHealthActiveTool,
  WorkerHealthSnapshot,
  WorkerHistorySliceQuery,
  WorkerProcessActivity,
} from "./daemon-pulse.ts";

export {
  applyErrorRuleOverride,
  DEFAULT_ERROR_HANDLING_CONFIG,
  DEFAULT_ERROR_RULES,
  DEFAULT_PROGRESSIVE_HOLD_SEC,
  DEFAULT_STUDIO_HOLD_SEC,
  DEFAULT_WEB_TO_STUDIO_PAIRS,
  extractHttpStatusCodes,
  isImplicitDegeneration,
  mergeErrorHandlingLayers,
  resolveWebStudioPair,
  testErrorAgainstRules,
  validateSafeRegex,
  type ErrorHandlingConfig,
  type ErrorRule,
  type ErrorRuleMatch,
  type ErrorRuleOverride,
} from "./error-rules.ts";
export { ProxyWebStudioGuard, type ProxyWebStudioGuardOptions } from "./proxy-web-studio-guard.ts";
export { hasPairedStudioModel };

/** Context passed to `ModePolicy.isModelSelectable` for per-session model mixer filtering. */
export interface ModelSelectabilityContext {
  profile: string;
  backend: string;
  modelId: string;
}

const SELECTABILITY_THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/i;

function normalizeSelectabilityModelKey(
  modelId: string,
  normalizeId?: (model?: string) => string | undefined,
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(SELECTABILITY_THINKING_SUFFIX_RE, "").trim();
  const normalized = normalizeId?.(stripped)?.trim() || stripped;
  return normalized.toLowerCase();
}

/**
 * Build the config-driven `ModePolicy.isModelSelectable` predicate shared by
 * `buildDelegationModePolicy` and `applyOverridesToPolicy`. Zero private literals:
 * - `agy-cli` accepts only `agy/`-prefixed models; non-`agy-cli` rejects `agy/`-prefixed models.
 * - Optional `disabledModels` (dynamic blacklist overrides) match normalized ids case-insensitively.
 * - Leaf roles keep paired `*-web` models selectable as explicit manual emergency options in
 *   the `/delegation model` mixer; automatic leaf selection still normalizes them via
 *   `normalizeLeafWebModel` so only explicit user-driven switches can land on `*-web`.
 */
export function createModelSelectabilityPredicate(options: {
  topology: TopologyPolicySpec;
  getStrategy?: () => ModelStrategyProvider | undefined;
  fallbackPairs?: () => Readonly<Record<string, string>> | undefined;
  disabledModels?: readonly string[];
}): (ctx: ModelSelectabilityContext) => boolean {
  return (ctx) => {
    const rawModelId = typeof ctx?.modelId === "string" ? ctx.modelId.trim() : "";
    if (!rawModelId) return false;
    const backend = typeof ctx?.backend === "string" ? ctx.backend.trim().toLowerCase() : "";
    const isAgyModel = rawModelId.toLowerCase().startsWith("agy/");
    if (backend === "agy-cli") {
      return isAgyModel;
    }
    if (isAgyModel) {
      return false;
    }
    const strategy = options.getStrategy?.();
    const normalizer =
      typeof strategy?.normalizeModelId === "function"
        ? (m?: string) => strategy.normalizeModelId!(m)
        : normalizeLegacyModelId;
    if (options.disabledModels && options.disabledModels.length > 0) {
      const targetKey = normalizeSelectabilityModelKey(rawModelId, normalizer);
      const isDisabled = options.disabledModels.some((entry) => {
        if (typeof entry !== "string" || !entry.trim()) return false;
        return normalizeSelectabilityModelKey(entry, normalizer) === targetKey;
      });
      if (isDisabled) return false;
    }
    // Isolated pure-QA profiles allow unrestricted manual switching in `/delegation model`:
    // no leaf `*-web` prohibition and no automatic `-web -> -studio` normalization.
    const profileKey = typeof ctx?.profile === "string" ? ctx.profile.trim().toLowerCase() : "";
    if (profileKey && options.topology.profiles?.[profileKey]?.isolatedModelChain === true) {
      return true;
    }
    return true;
  };
}

export const BRIDGE_SPI_SYMBOL = Symbol.for("pi.intersession.bridge.v1");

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
  | "ui_notice"
  | "policy_action"
  | "context_guidance"
  | "session_report";

export interface ProfilePolicySpec {
  id: string;
  description?: string;
  enabled?: boolean;
  disabledReason?: string;
  promptFile?: string;
  tools: string[];
  readOnly?: boolean;
  canSpawnChildren?: boolean;
  controlPlane?: boolean;
  allowedParents?: string[];
  allowedChildProfiles?: string[];
  observationScope?: "subtree" | "all";
  allowedIpcActions?: IpcAction[];
  suppressPendingIdleNotice?: boolean;
  /** Resident profiles stay bound across turns instead of being torn down at settlement. */
  resident?: boolean;
  /** Default actor name used when a resident profile is bound without an explicit name. */
  residentDefaultName?: string;
  /** Resident lifecycle transitions (bind/settle/rebind) produce no frontstage chatter. */
  silentLifecycle?: boolean;
  /** Allow idle-state Direct-Steer from the TUI even when the actor has no active turn. */
  allowIdleDirectSteer?: boolean;
  /** Resident observers may advise the root actor through the advisory channel. */
  canAdviseRoot?: boolean;
  /** Verbatim marker prepended to advisory messages (must match the bridge contract). */
  advisoryHeader?: string;
  /** Allows the bridge host to deliver `emitUiNotice` UI notices for this profile. */
  allowUiNotice?: boolean;
  /** Pulse v3: allows the bridge to route `POST /ipc/policy-action` to `policy.onPolicyAction`. */
  allowPolicyAction?: boolean;
  /** M10.7 Track 2: enables lightweight branch-memory (controlled `memory_query` dereference, no handbook). */
  branchMemoryLight?: boolean;
  /** M10.7.1: enables full branch-memory (Handbook + Memory) for managed child sessions. */
  branchMemoryEnabled?: boolean;
  /** M10.7 Track 3: enables the three-phase state machine and `#1..#N` substitution main path. */
  contextPhaseControl?: boolean;
  /** Physical zero-tool mode: empty tool sets, skips governance tool merging, passes `--no-tools` to `pi-rpc`. */
  noTools?: boolean;
  /** Physical zero-extension mode: passes `--no-extensions` to `pi-rpc`, disables extension-backed governance env flags. */
  noExtensions?: boolean;
  /** Explicit `false` forces `PI_SELF_COMPACTION_DISABLED="1"` and sets `capabilityBook.selfCompaction = false`. */
  selfCompaction?: boolean;
  /** Isolated model chain: skips leaf `-web -> -studio` rewriting and refuses silent fallback on default-model failure. */
  isolatedModelChain?: boolean;
}

export interface TopologyPolicySpec {
  rootActor?: string;
  defaultRootChildProfile?: string;
  defaultSubtreeChildProfile?: string;
  maxTotalWorkers?: number;
  /** Pure complete-idle auto-suspend delay for all non-resident nodes (`resident: true` exempt; ms; default 180000 = 3m; /freeze logical-clock aware; <=0 or non-finite disables). */
  leafIdleSuspendMs?: number;
  maxDepth?: number;
  depthNoticeThreshold?: number;
  allowRootLeafWorkers?: boolean;
  profiles: Record<string, ProfilePolicySpec>;
}

export interface BackendModelCatalogItem {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface BackendPolicySpec {
  defaultModel?: string;
  defaultProvider?: string;
  defaultThinkingLevel?: WorkerThinkingLevel;
  defaultTimeout?: string;
  allowUnlistedBareModel?: boolean;
  firstTurnPromptFile?: string;
  builtinModels?: BackendModelCatalogItem[];
  normalizeModel?(rawModel?: string, thinkingLevel?: WorkerThinkingLevel): string | undefined;
  probeIntervalMs?: number;
  maxZeroActivityMs?: number;
}

export interface WorkerEnvContext {
  workerName: string;
  profile: string;
  rootSessionId?: string;
  sessionGroupDir?: string;
  persistentRoot: string;
  sessionsRoot?: string;
}

export interface SessionChangedInfo {
  rootSessionId?: string;
  rootSessionFile?: string;
  sessionGroupDir?: string;
  reason?: string;
  persistentRoot: string;
  sessionsRoot?: string;
  /** False when the local process is a read-only secondary lease holder; true for owner/takeover. */
  isOwner?: boolean;
}

export type { UiNotice, UiNoticeResult };

/**
 * M9.7 generic `(profile, backend)` System Prompt SPI (structurally aligned with the bridge).
 */
export interface SystemPromptResolveContext {
  profile: string;
  backend: string;
  workerName: string;
  profileDir: string;
  snapshotDir?: string;
  readOnly: boolean;
  tools: readonly string[];
}

export type ResolvedSystemPrompt = { filePath?: string; content?: string } | string;

/**
 * M9.8 STW (`/freeze`) pure-mechanism pause snapshot (aligned with the communication bridge).
 * Optional SPI: legacy hosts and policies that omit these methods remain 100% compatible.
 */
export interface PauseStateSnapshot {
  paused: boolean;
  epoch: number;
  pausedAt?: number;
  resumedAt?: number;
  /** 截至当前时刻的累计已冻结总毫秒数（若正在暂停，包含当前进行中的暂停段） */
  pausedOffsetMs: number;
  /** 解冻错峰间隔（ms，默认 2500） */
  staggerMs: number;
  /** 当前真正网络在途（未停在门闩前）的请求/回合数 */
  inFlightCount: number;
  /** 当前停在门闩前等待解冻或错峰倒计时的节点数 */
  frozenWaiterCount: number;
  /** 是否正处于解冻错峰排空期 */
  staggering: boolean;
  reason?: string;
}

export interface DaemonConfigSpec {
  selfProtectModel?: string;
  selfProtectThinking?: WorkerThinkingLevel;
  selfProtectThreshold?: number;
  selfHealFreeFallbackModel?: string;
  selfHealFreeCascadeMatch?: string;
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
   * M10.6 P1-1: runtime-safe sessions root guaranteed to live outside the shipped
   * policy package. Consumers writing session profiles / worker sessions / override
   * files must prefer this over `sessionsRoot` (which stays unchanged for legacy
   * contract compatibility).
   */
  readonly runtimeSessionsRoot?: string;
  /** Historical recoverable session roots protected from orphan sweep and GC. */
  legacySessionsDirs?: readonly string[];
  /** External directories mirrored into the frozen policy snapshot alongside prompts/. */
  extraSnapshotDirs?: readonly { sourceDir: string; targetSubdir: string }[];
  frontstagePromptFile?: string;
  fallbackFrontstageInstructions?: string;
  frontstageTools?: string[];
  topology: TopologyPolicySpec;
  backends?: Record<string, BackendPolicySpec>;
  defaultBackend?: string;
  modelStrategy?: ModelStrategyProvider;
  /** M10 3A: bridge-compatible error-handling configuration (neutral by default). */
  errorHandling?: ErrorHandlingConfig;
  /** Bridge SPI: live merged error-handling config (static base + global/local hot overlays). */
  getErrorHandlingConfig?(): ErrorHandlingConfig;
  /** Bridge SPI: persist a `set`/`reset` error-rule override at global or local daemon scope. */
  applyErrorRuleOverride?(op: PolicyErrorRuleOverrideOp): {
    ok: boolean;
    error?: string;
    config?: ErrorHandlingConfig;
  };
  /** M10.3.1: optional stateless semantic degeneration judge model (`provider/modelId`). */
  degenerationJudgeModel?: string;
  /** M10.3.1: hard timeout (ms) for each stateless degeneration judge call (default 8000). */
  degenerationJudgeTimeoutMs?: number;
  /** M10.3.1: max consecutive implicit-degeneration replays per task (default 2). */
  degenerationMaxReplays?: number;
  /** M10 3A: whether the bridge should disable its native auto-retry loop. */
  disablePiNativeAutoRetry?: boolean;
  /** M10 3A: synthetic daemon self-protection defaults (config-driven, no private literals). */
  daemonConfig?: DaemonConfigSpec;
  /** M10 3A: kernel SPI hook resolving next model / studio hold / quota halt for an error rule. */
  resolveModelOnErrorRule?(input: {
    rule?: { id?: string; match?: unknown; studioHoldSec?: number; onExhausted?: { action?: string; modelCooldownSec?: number } };
    model?: string;
    profile?: string;
    workerName?: string;
    backend?: string;
    action?: string;
  }): {
    nextModel?: string;
    halt?: boolean;
    marker?: string;
    studioHoldMs?: number;
    reason?: string;
  };
  /** Optional generic model selectability filter for the session model mixer. */
  isModelSelectable?(ctx: ModelSelectabilityContext): boolean;
  /**
   * M9.7: optional `(profile, backend)` System Prompt resolver. Returning `undefined`
   * falls back to the legacy profile/backend prompt file chain.
   */
  resolveSystemPrompt?(ctx: SystemPromptResolveContext): ResolvedSystemPrompt | undefined;
  /** Optional bridge-event observer hook (daemon L1 patrol attaches here). */
  onBridgeEvent?(event: BridgeKernelEventLike): void | Promise<void>;
  /**
   * M9.5 1A+2A: synchronous error routing hook invoked by the bridge before parent error
   * delivery (daemon resident takeover arbitration). Returns `defer_to_resident` to suppress
   * the parent notice while the resident self-heals, or `deliver` to fail-open.
   */
  evaluateErrorRouting?(ctx: ErrorRoutingContextLike): ErrorRoutingDecisionLike;
  /**
   * Optional worker-env injector (daemon Phase 2): exposes the persistent meta-memory dir and
   * the session-scoped daemon-state dir to worker subprocesses.
   */
  extraWorkerEnv?(ctx: WorkerEnvContext): Record<string, string> | undefined;
  /**
   * Optional session lifecycle hook (daemon Phase 2): lets the frontstage daemon runtime switch
   * its active stateDir to `<sessionGroupDir>/daemon-state/` on session start/switch/fork.
   */
  onSessionChanged?(info: SessionChangedInfo): void | Promise<void>;
  /**
   * Pulse v3 bridge SPI: true only when at least one output-stream watcher is active, so the
   * bridge kernel can short-circuit frame construction with zero allocation when idle.
   */
  hasActiveOutputWatchers?(): boolean;
  /** Pulse v3 bridge SPI: one worker output frame (`assistant` / `tool_call` / `tool_result` / `stderr`). */
  onWorkerOutputFrame?(frame: WorkerOutputFrame): void;
  /** Pulse v3 bridge SPI: daemon subprocess policy actions (`POST /ipc/policy-action`). */
  onPolicyAction?(request: DaemonPulseActionRequest): unknown | Promise<unknown>;
  /**
   * M9.6 3A: resident reset / recovery hooks (bridge SPI alignment).
   */
  onResidentReset?(event: {
    worker: string;
    mode: "manual_reset" | "corrupt_reinit";
    previousSessionFile?: string;
    nextSessionFile?: string;
  }): void | Promise<void>;
  onResidentRecovered?(event: {
    worker: string;
    mode: "initial" | "resumed" | "corrupt_reinit" | "manual_reset";
    downtimeMs: number;
  }): void | Promise<void>;
  /** Pulse v3 bridge SPI: release every runtime timer and in-memory state (zero timer leaks). */
  dispose?(): void;
  /** M9.8 STW: pause-state lifecycle notification from the bridge (`/freeze` / `/unfreeze`). */
  onPauseStateChanged?(snapshot: PauseStateSnapshot): void | Promise<void>;
}

export interface BridgeHost {
  mountPolicy(policy: ModePolicy): void;
  dispose(): void;
  /** M9.8 STW: true while the bridge-wide soft pause gate is closed. */
  isPaused?(): boolean;
  /** M9.8 STW: cumulative frozen milliseconds as of `now` (includes an ongoing pause segment). */
  getPausedOffsetMs?(now?: number): number;
  /** M9.8 STW: full pause snapshot (epoch, stagger, in-flight / frozen waiter counts). */
  getPauseState?(): PauseStateSnapshot;
  /** P1-C: generic advisory delivery hook; `caller` signs the resident sender identity. */
  deliverAdvisory?(
    target: string,
    message: string,
    options?: { urgent?: boolean; caller?: string },
  ): Promise<unknown>;
  /** Optional read-only UI notice sink (deduplicated by `dedupeKey` when provided). */
  emitUiNotice?(notice: UiNotice): UiNoticeResult | void;
  /** Pulse v3 optional host capability: idle JSONL session-shard rotation (daemon self-protection). */
  rotateWorkerSession?(
    target: string,
    options?: {
      maxArchiveShards?: number;
      minBytes?: number;
      minEntries?: number;
      reason?: string;
    },
  ): Promise<{
    rotated: boolean;
    reason?: string;
    worker: string;
    archiveFile?: string;
    nextSessionFile?: string;
    prunedArchives?: string[];
    bytesBefore?: number;
    entriesBefore?: number;
  }>;
  /** Pulse v3 optional host capability: live worker listing used by busy detection / agy-cli routing. */
  listWorkers?(): DaemonPulseListedWorker[];
  /** M9.4 optional host capability: zero-token read-only worker health snapshot (5s sampler). */
  getWorkersHealthSnapshot?(): WorkerHealthSnapshot[];
  /** M9.4 optional host capability: declarative model switch (agy-cli trust-exempt). */
  switchWorkerModel?(
    target: string,
    model?: string,
    options?: { thinkingLevel?: string; reason?: string; interrupt?: boolean; recover?: boolean },
  ): Promise<unknown>;
  /** M9.5 1A: one-shot diagnostic escalation to the parent when the resident cannot self-heal. */
  escalateWorkerError?(
    workerName: string,
    payload: ErrorRoutingEscalationLike,
  ): Promise<unknown> | unknown;
  /** M9.4 optional host capability: bounded worker history slice (prefetch_history action). */
  getWorkerHistorySlice?(target: string, query?: WorkerHistorySliceQuery): Promise<unknown>;
  /** M9.4 optional host capability: OS process-tree CPU/IO activity probe. */
  probeWorkerProcessActivity?(target: string): Promise<WorkerProcessActivity>;
  /** M9.6 1A+2A: resident operations and 0ms fail-open release of deferred errors. */
  restartResident?(name?: string): Promise<unknown> | unknown;
  resetResident?(name?: string): Promise<unknown> | unknown;
  getResidentStatus?(name?: string): unknown;
  flushDeferredErrors?(reason: string): Promise<number> | number;
}

export interface BridgeSpiRegistryLike {
  registerBridgeHost(host: BridgeHost): void;
  registerPolicy(policy: ModePolicy): void;
  getActiveHost(): BridgeHost | undefined;
  getLatestPolicy(): ModePolicy | undefined;
  dispose(): void;
}

interface RawPolicyConfigFile {
  id: string;
  commandName: string;
  shortcut?: string;
  stateEntryType?: string;
  profileDir?: string;
  sessionsDir?: string;
  legacySessionsDirs?: readonly string[];
  metaMemoryDir?: string;
  overlaysDir?: string;
  extraToolsByProfile?: Record<string, readonly string[]>;
  topologyOverrides?: Partial<TopologyPolicySpec>;
  backendOverrides?: Record<string, Partial<BackendPolicySpec>>;
  frontstagePromptFile?: string;
  fallbackFrontstageInstructions?: string;
  frontstageTools?: string[];
  defaultBackend?: string;
  inPlaceRetry?: {
    maxRetries?: number;
    retryDelaysMs?: readonly number[];
    freeQuotaMaxRetries?: number;
    freeQuotaRetryDelayMs?: number;
  };
  disablePiNativeAutoRetry?: boolean;
  errorHandling?: ErrorHandlingConfig;
  degenerationJudgeModel?: string;
  degenerationJudgeTimeoutMs?: number;
  degenerationMaxReplays?: number;
  daemonConfig?: DaemonConfigSpec;
  topology: TopologyPolicySpec;
  backends?: Record<string, BackendPolicySpec>;
  modelPolicy?: {
    modelDefaultThinkingLevels?: Record<string, import("./model-strategy.ts").WorkerThinkingLevel>;
    defaultThinkingByModel?: Record<string, import("./model-strategy.ts").WorkerThinkingLevel>;
    maxThinkingByModel?: Record<string, import("./model-strategy.ts").WorkerThinkingLevel>;
  } & import("./model-strategy.ts").ModelPolicyConfig;
}


export interface BuildDelegationPolicyOptions {
  profileDir?: string;
  policyConfigPath?: string;
  profileConfigPath?: string;
  config?: RawPolicyConfigFile;
  sessionsRoot?: string;
  modelStrategy?: ModelStrategyProvider;
  modelStrategyOptions?: DelegationModelStrategyOptions;
}

interface ResolvedProfilePointer {
  pointerPath: string;
  baseDir: string;
  mainConfigPath?: string;
  localProfilePath?: string;
}

const policyMetaMemoryDirs = new WeakMap<object, string>();
const policyPersistentRoots = new WeakMap<object, string>();

/** Bridge SPI signature for `/delegation errors set|reset` overrides. */
export interface PolicyErrorRuleOverrideOp {
  scope: "local" | "global";
  mode: "set" | "reset";
  ruleId?: string;
  patch?: Partial<ErrorRule> & {
    delaysSec?: number[];
    modelCooldownSec?: number;
    action?: ErrorRuleAction;
    enabled?: boolean;
  };
}

const VALID_POLICY_ERROR_RULE_ACTIONS = new Set<ErrorRuleAction>([
  "downgrade_thinking",
  "studio_hold_and_recover",
  "quota_fallback",
  "fallback_and_recover",
  "halt_and_escalate",
]);

/** Mirror bridge `validateErrorRulePatch` plus policy-side safe-regex budget (200 chars). */
function validatePolicyErrorRulePatch(
  patch: Partial<ErrorRule> & {
    delaysSec?: number[];
    modelCooldownSec?: number;
    action?: ErrorRuleAction;
    enabled?: boolean;
  },
): { ok: true } | { ok: false; error: string } {
  if (patch.delaysSec !== undefined) {
    if (!Array.isArray(patch.delaysSec) || patch.delaysSec.length > 12) {
      return { ok: false, error: "delaysSec must be an array of at most 12 non-negative numbers" };
    }
    if (patch.delaysSec.some((d) => typeof d !== "number" || !Number.isFinite(d) || d < 0 || d > 3600)) {
      return { ok: false, error: "delaysSec entries must be numbers between 0 and 3600" };
    }
  }
  if (patch.modelCooldownSec !== undefined &&
      (typeof patch.modelCooldownSec !== "number" || !Number.isFinite(patch.modelCooldownSec) || patch.modelCooldownSec < 0)) {
    return { ok: false, error: "modelCooldownSec must be a non-negative number" };
  }
  if (patch.action !== undefined && !VALID_POLICY_ERROR_RULE_ACTIONS.has(patch.action)) {
    return { ok: false, error: `Unknown action: ${String(patch.action)}` };
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return { ok: false, error: "enabled must be a boolean" };
  }
  const regexes = [
    ...(Array.isArray(patch.match?.messageRegex) ? patch.match.messageRegex : []),
    ...(Array.isArray(patch.messageRegex) ? patch.messageRegex : []),
  ].filter((r): r is string => typeof r === "string");
  for (const pattern of regexes) {
    const check = validateSafeRegex(pattern);
    if (!check.ok) return check;
  }
  return { ok: true };
}

/** Resolve global/local daemon override files (never `profileDir` or `dist/`). */
function resolveErrorHandlingOverridePaths(policy: ModePolicy): { globalPath: string; localPath: string } {
  const handle = getDaemonRuntimeHandle(policy);
  const persistentRoot = resolveSafePersistentRoot({
    persistentRoot:
      handle?.getPersistentRoot?.() ||
      policyPersistentRoots.get(policy as object) ||
      policy.profileDir,
  });
  return {
    globalPath: join(resolveGlobalDaemonDir({ persistentRoot }), GLOBAL_POLICY_OVERRIDES_FILE),
    localPath: join(resolveDaemonStateDir({ stateDir: handle?.getStateDir?.() }), LOCAL_POLICY_OVERRIDES_FILE),
  };
}

/** Immutable static base captured at policy construction (never includes hot overrides). */
function staticErrorHandlingBase(policy: ModePolicy): ErrorHandlingConfig {
  return policy.errorHandling ?? DEFAULT_ERROR_HANDLING_CONFIG;
}

interface PolicyOverridesFileLike {
  version: number;
  updatedAt: number;
  overrides: Array<{
    id: string;
    kind?: string;
    value?: Record<string, unknown>;
    createdAt?: number;
    expiresAt?: number;
    reason?: string;
  }>;
}

function readPolicyOverridesFile(filePath: string, now: number): PolicyOverridesFileLike {
  if (!existsSync(filePath)) return { version: 1, updatedAt: now, overrides: [] };
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PolicyOverridesFileLike>;
    const overrides = Array.isArray(raw?.overrides) ? raw.overrides : [];
    return {
      version: 1,
      updatedAt: now,
      overrides: overrides.filter((entry) =>
        Boolean(entry && typeof entry === "object" && typeof entry.id === "string" && isActivePolicyOverride(entry, now)),
      ),
    };
  } catch {
    return { version: 1, updatedAt: now, overrides: [] };
  }
}

/** Persist a `set`/`reset` error-rule override under `.lock` into exactly one daemon layer. */
function writePolicyErrorRuleOverride(
  filePath: string,
  base: ErrorHandlingConfig,
  op: PolicyErrorRuleOverrideOp,
): void {
  const now = Date.now();
  withFileLockSync(
    `${filePath}.lock`,
    () => {
      const data = readPolicyOverridesFile(filePath, now);
      const key = op.ruleId ? `error-rule:${op.ruleId}` : undefined;
      let next: PolicyOverridesFileLike["overrides"];
      if (op.mode === "set") {
        if (!op.ruleId) throw new Error("ruleId is required for set");
        if (!base.rules?.some((rule) => rule.id === op.ruleId)) {
          throw new Error(`Unknown rule id: ${op.ruleId}`);
        }
        const { modelCooldownSec, ...restPatch } = op.patch ?? {};
        const patchRule = {
          ...restPatch,
          id: op.ruleId,
          ...(modelCooldownSec !== undefined
            ? { onExhausted: { ...(restPatch.onExhausted ?? {}), modelCooldownSec } }
            : {}),
        } as ErrorRule;
        const merged = mergeErrorHandlingLayers(base, { rules: [patchRule] });
        const mergedRule = merged.rules?.find((rule) => rule.id === op.ruleId);
        if (!mergedRule) throw new Error(`Unknown rule id: ${op.ruleId}`);
        const regexes = [
          ...(mergedRule.messageRegex ?? []),
          ...(mergedRule.match?.messageRegex ?? []),
        ];
        for (const pattern of regexes) {
          const check = validateSafeRegex(pattern);
          if (!check.ok) throw new Error(check.error);
        }
        const prev = data.overrides.find((entry) => entry.id === key);
        const prevValue = prev?.value ?? {};
        const prevRules = Array.isArray(prevValue.rules) ? prevValue.rules : [];
        const entry = {
          id: key!,
          kind: "errorHandling",
          value: { ...prevValue, rules: [...prevRules.filter((r) => (r as { id?: unknown })?.id !== op.ruleId), mergedRule] },
          createdAt: now,
          expiresAt: now + DEFAULT_OVERRIDE_TTL_MS,
          reason: `error rule override: ${op.ruleId}`,
        };
        next = [...data.overrides.filter((o) => o.id !== key), entry];
      } else {
        next = op.ruleId
          ? data.overrides.filter((entry) => entry.id !== key)
          : data.overrides.filter((entry) => !entry.id.startsWith("error-rule:"));
      }
      atomicWriteFileSync(
        filePath,
        `${JSON.stringify({ ...data, updatedAt: now, overrides: next }, null, 2)}\n`,
      );
    },
    {
      staleMs: OVERRIDES_LOCK_STALE_MS,
      timeoutMs: OVERRIDES_LOCK_TIMEOUT_MS,
      retryMs: OVERRIDES_LOCK_RETRY_MS,
    },
  );
}

function resolveConfigRelativePath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

function normalizeLegacySessionsDirs(
  sources: ReadonlyArray<{ dirs?: readonly string[]; baseDir: string }>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    if (!Array.isArray(source.dirs)) continue;
    for (const raw of source.dirs) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const abs = resolveConfigRelativePath(trimmed, source.baseDir);
      const dedupeKey = process.platform === "win32" ? abs.toLowerCase() : abs;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(abs);
    }
  }
  return out;
}

/**
 * Locate `~/.pi/agent/delegation-profile.json`, preferring `PI_CODING_AGENT_DIR`,
 * then `HOME` / `USERPROFILE` / `os.homedir()`. Disabled when
 * `PI_DELEGATION_IGNORE_HOME_PROFILE === "1"`.
 */
export function resolveHomeDelegationProfilePointerPath(): string | undefined {
  if (process.env.PI_DELEGATION_IGNORE_HOME_PROFILE === "1") return undefined;
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR?.trim();
  if (agentDirEnv) {
    return join(resolve(agentDirEnv), "delegation-profile.json");
  }
  const home =
    process.env.HOME?.trim() ||
    process.env.USERPROFILE?.trim() ||
    homedir();
  if (!home || !home.trim()) return undefined;
  return join(resolve(home.trim()), ".pi", "agent", "delegation-profile.json");
}

function loadDelegationProfilePointer(
  pointerPath: string | undefined,
): ResolvedProfilePointer | undefined {
  if (!pointerPath || !existsSync(pointerPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pointerPath, "utf8"));
  } catch (error) {
    console.warn(
      `[delegation-mode] Invalid profile pointer JSON at ${pointerPath}; falling back to defaults: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.warn(
      `[delegation-mode] Profile pointer at ${pointerPath} must be a JSON object; falling back to defaults.`,
    );
    return undefined;
  }
  const rawProfilePath = (parsed as { profilePath?: unknown }).profilePath;
  if (typeof rawProfilePath !== "string" || !rawProfilePath.trim()) {
    console.warn(
      `[delegation-mode] Profile pointer at ${pointerPath} missing non-empty profilePath; falling back to defaults.`,
    );
    return undefined;
  }
  const targetPath = resolveConfigRelativePath(rawProfilePath, dirname(pointerPath));
  if (!existsSync(targetPath)) {
    // Legacy compatibility: if a pointer references a deprecated policy.config.json whose
    // parent directory still exists, fall back cleanly to that directory (+ profile.local.json).
    if (targetPath.toLowerCase().endsWith("policy.config.json")) {
      const fallbackDir = dirname(targetPath);
      if (existsSync(fallbackDir)) {
        try {
          if (statSync(fallbackDir).isDirectory()) {
            const localCandidate = join(fallbackDir, "profile.local.json");
            console.warn(
              `[delegation-mode] Profile pointer target ${targetPath} no longer exists; falling back to directory ${fallbackDir}.`,
            );
            return {
              pointerPath,
              baseDir: fallbackDir,
              ...(existsSync(localCandidate) ? { localProfilePath: localCandidate } : {}),
            };
          }
        } catch {
          // Fall through to missing-target warning below.
        }
      }
    }
    console.warn(
      `[delegation-mode] Profile pointer target ${targetPath} (from ${pointerPath}) does not exist; falling back to defaults.`,
    );
    return undefined;
  }
  let isDir = false;
  try {
    isDir = statSync(targetPath).isDirectory();
  } catch (error) {
    console.warn(
      `[delegation-mode] Failed to stat profile pointer target ${targetPath}; falling back to defaults: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
  if (isDir) {
    const mainCandidate = join(targetPath, "policy.config.json");
    const localCandidate = join(targetPath, "profile.local.json");
    return {
      pointerPath,
      baseDir: targetPath,
      ...(existsSync(mainCandidate) ? { mainConfigPath: mainCandidate } : {}),
      ...(existsSync(localCandidate) ? { localProfilePath: localCandidate } : {}),
    };
  }
  const baseDir = dirname(targetPath);
  const lowerBase = targetPath.toLowerCase();
  let looksLikeMain = lowerBase.endsWith("policy.config.json");
  if (!looksLikeMain) {
    try {
      const targetJson = JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
      if (targetJson && typeof targetJson === "object" && "topology" in targetJson) {
        looksLikeMain = true;
      }
    } catch (error) {
      console.warn(
        `[delegation-mode] Invalid JSON at profile pointer target ${targetPath}; falling back to defaults: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }
  const siblingMain = join(baseDir, "policy.config.json");
  const siblingLocal = join(baseDir, "profile.local.json");
  if (looksLikeMain) {
    return {
      pointerPath,
      baseDir,
      mainConfigPath: targetPath,
      ...(existsSync(siblingLocal) ? { localProfilePath: siblingLocal } : {}),
    };
  }
  return {
    pointerPath,
    baseDir,
    ...(existsSync(siblingMain) ? { mainConfigPath: siblingMain } : {}),
    localProfilePath: targetPath,
  };
}

function isBridgeSpiRegistryLike(candidate: unknown): candidate is BridgeSpiRegistryLike {
  if (typeof candidate !== "object" || candidate === null) return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.registerBridgeHost === "function" &&
    typeof obj.registerPolicy === "function" &&
    typeof obj.getActiveHost === "function" &&
    typeof obj.getLatestPolicy === "function" &&
    typeof obj.dispose === "function"
  );
}

/**
 * Return the global Bridge SPI registry anchored at `Symbol.for("pi.intersession.bridge.v1")`.
 * If the bridge has not loaded yet (`[policy, bridge]` reverse load order), initializes a
 * complete spec-compliant registry on `globalThis` so the policy can be registered immediately.
 */
export function getOrCreateBridgeSpiRegistry(): BridgeSpiRegistryLike {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[BRIDGE_SPI_SYMBOL];
  if (isBridgeSpiRegistryLike(existing)) {
    return existing;
  }

  let activeHost: BridgeHost | undefined;
  let latestPolicy: ModePolicy | undefined;

  const registry: BridgeSpiRegistryLike = {
    registerBridgeHost(host: BridgeHost): void {
      const previous = activeHost;
      if (previous && previous !== host) {
        try {
          previous.dispose();
        } catch {
          // Best-effort cleanup of replaced host on /reload.
        }
      }
      activeHost = host;
      if (latestPolicy) {
        host.mountPolicy(latestPolicy);
      }
    },
    registerPolicy(policy: ModePolicy): void {
      const previous = latestPolicy;
      if (previous && previous !== policy) {
        try {
          previous.dispose?.();
        } catch {
          // Best-effort teardown of the replaced policy (zero leaked timers on /reload).
        }
      }
      latestPolicy = policy;
      if (activeHost) {
        activeHost.mountPolicy(policy);
      }
    },
    getActiveHost(): BridgeHost | undefined {
      return activeHost;
    },
    getLatestPolicy(): ModePolicy | undefined {
      return latestPolicy;
    },
    dispose(): void {
      const host = activeHost;
      const policy = latestPolicy;
      activeHost = undefined;
      latestPolicy = undefined;
      if (policy) {
        try {
          policy.dispose?.();
        } catch {
          // Ignore teardown error on reset.
        }
      }
      if (host) {
        try {
          host.dispose();
        } catch {
          // Ignore teardown error on reset.
        }
      }
    },
  };

  g[BRIDGE_SPI_SYMBOL] = registry;
  return registry;
}

const DEFAULT_PROFILE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Load `policy.config.json` as the single source of truth and assemble the complete
 * `ModePolicy` bundle for Delegation Mode.
 */
const CONTROL_PLANE_DENIED_WRITE_TOOLS = new Set(["edit", "write"]);

function deepFreezeValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeValue(item);
    return Object.freeze(value);
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    deepFreezeValue(rec[key]);
  }
  return Object.freeze(value);
}

function buildConfigCardSnapshot(input: {
  defaultBackend: string;
  topology: TopologyPolicySpec;
  modelPolicy: ModelPolicyConfig;
  errorHandling: ErrorHandlingConfig;
  inPlaceRetry?: RawPolicyConfigFile["inPlaceRetry"];
  degenerationJudgeModel?: string;
  degenerationJudgeTimeoutMs: number;
  degenerationMaxReplays: number;
  daemonConfig?: DaemonConfigSpec;
  agyCli?: BackendPolicySpec;
  extraToolsByProfile?: Record<string, readonly string[]>;
}): RuntimeConfigCardSnapshot {
  const { modelPolicy, errorHandling } = input;
  const heavySlots: Array<{ model: string; maxConcurrent?: number; defaultThinkingLevel?: string }> = [];
  for (const slot of modelPolicy.heavySlots ?? []) {
    if (!slot?.model?.trim()) continue;
    if (heavySlots.some((s) => s.model === slot.model.trim())) continue;
    heavySlots.push({
      model: slot.model.trim(),
      ...(slot.maxConcurrent !== undefined ? { maxConcurrent: slot.maxConcurrent } : {}),
      ...(slot.defaultThinkingLevel ? { defaultThinkingLevel: slot.defaultThinkingLevel } : {}),
    });
  }
  if (modelPolicy.heavySlot?.model?.trim()) {
    const model = modelPolicy.heavySlot.model.trim();
    if (!heavySlots.some((s) => s.model === model)) {
      heavySlots.push({
        model,
        ...(modelPolicy.heavySlot.maxConcurrent !== undefined
          ? { maxConcurrent: modelPolicy.heavySlot.maxConcurrent }
          : {}),
        ...(modelPolicy.heavySlot.defaultThinkingLevel
          ? { defaultThinkingLevel: modelPolicy.heavySlot.defaultThinkingLevel }
          : {}),
      });
    }
  }
  const defaultThinkingMerged: Record<string, string> = {
    ...(modelPolicy.modelDefaultThinkingLevels ?? {}),
    ...(modelPolicy.defaultThinkingByModel ?? {}),
  };
  const errorRulesSummary = [...(errorHandling.rules ?? [])]
    .filter((r) => r && r.enabled !== false)
    .sort((a, b) => a.priority - b.priority)
    .map((r) => {
      const delays = r.delaysSec?.length ? `${r.delaysSec.join("/")}s` : "0s";
      return `${r.id}(${r.action}, delays=${delays}, cooldown=${r.onExhausted?.modelCooldownSec ?? 0}s)`;
    });
  const snapshot: RuntimeConfigCardSnapshot = {
    defaultBackend: input.defaultBackend,
    ...(input.topology.maxTotalWorkers !== undefined ? { maxTotalWorkers: input.topology.maxTotalWorkers } : {}),
    ...(input.topology.leafIdleSuspendMs !== undefined ? { leafIdleSuspendMs: input.topology.leafIdleSuspendMs } : {}),
    ...(modelPolicy.primaryModel ? { primaryModel: modelPolicy.primaryModel } : {}),
    ...(Object.keys(defaultThinkingMerged).length > 0 ? { modelDefaultThinkingLevels: defaultThinkingMerged } : {}),
    ...(modelPolicy.maxThinkingByModel && Object.keys(modelPolicy.maxThinkingByModel).length > 0
      ? { maxThinkingByModel: { ...modelPolicy.maxThinkingByModel } }
      : {}),
    ...(heavySlots.length > 0 ? { heavySlots } : {}),
    ...(modelPolicy.rotationPools?.length
      ? {
          rotationPools: modelPolicy.rotationPools.map((pool) => ({
            id: pool.id,
            models: [...pool.models],
            ...(pool.maxConcurrent !== undefined ? { maxConcurrent: pool.maxConcurrent } : {}),
          })),
        }
      : {}),
    ...(modelPolicy.overflow?.overflowModels?.length
      ? {
          overflow: {
            ...(modelPolicy.overflow.primaryOverflowThreshold !== undefined
              ? { primaryOverflowThreshold: modelPolicy.overflow.primaryOverflowThreshold }
              : {}),
            overflowModels: [...modelPolicy.overflow.overflowModels],
            ...(modelPolicy.overflow.recommendedBackends?.length
              ? { recommendedBackends: [...modelPolicy.overflow.recommendedBackends] }
              : {}),
          },
        }
      : {}),
    ...(modelPolicy.fallbackChain?.length ? { fallbackChain: [...modelPolicy.fallbackChain] } : {}),
    ...(modelPolicy.profileChains?.orchestrator?.length
      ? { orchestratorChain: [...modelPolicy.profileChains.orchestrator] }
      : {}),
    ...(modelPolicy.daemonChain?.length ? { daemonChain: [...modelPolicy.daemonChain] } : {}),
    ...(errorHandling.freeTierModels?.length ? { freeTierModels: [...errorHandling.freeTierModels] } : {}),
    ...(errorHandling.webToStudioPairs && Object.keys(errorHandling.webToStudioPairs).length > 0
      ? { webToStudioPairs: { ...errorHandling.webToStudioPairs } }
      : {}),
    ...(errorHandling.studioHoldSec !== undefined ? { studioHoldSec: errorHandling.studioHoldSec } : {}),
    ...(errorHandling.progressiveHoldSec?.length
      ? { progressiveHoldSec: [...errorHandling.progressiveHoldSec] }
      : {}),
    ...(input.inPlaceRetry
      ? {
          inPlaceRetry: {
            ...(input.inPlaceRetry.maxRetries !== undefined ? { maxRetries: input.inPlaceRetry.maxRetries } : {}),
            ...(input.inPlaceRetry.retryDelaysMs?.length
              ? { retryDelaysMs: [...input.inPlaceRetry.retryDelaysMs] }
              : {}),
            ...(input.inPlaceRetry.freeQuotaMaxRetries !== undefined
              ? { freeQuotaMaxRetries: input.inPlaceRetry.freeQuotaMaxRetries }
              : {}),
            ...(input.inPlaceRetry.freeQuotaRetryDelayMs !== undefined
              ? { freeQuotaRetryDelayMs: input.inPlaceRetry.freeQuotaRetryDelayMs }
              : {}),
          },
        }
      : {}),
    ...(errorRulesSummary.length > 0 ? { errorRulesSummary } : {}),
    ...(input.degenerationJudgeModel ? { degenerationJudgeModel: input.degenerationJudgeModel } : {}),
    degenerationJudgeTimeoutMs: input.degenerationJudgeTimeoutMs,
    degenerationMaxReplays: input.degenerationMaxReplays,
    ...(input.daemonConfig
      ? {
          daemonConfig: {
            ...(input.daemonConfig.selfProtectModel ? { selfProtectModel: input.daemonConfig.selfProtectModel } : {}),
            ...(input.daemonConfig.selfProtectThinking
              ? { selfProtectThinking: input.daemonConfig.selfProtectThinking }
              : {}),
            ...(input.daemonConfig.selfProtectThreshold !== undefined
              ? { selfProtectThreshold: input.daemonConfig.selfProtectThreshold }
              : {}),
            ...(input.daemonConfig.selfHealFreeFallbackModel
              ? { selfHealFreeFallbackModel: input.daemonConfig.selfHealFreeFallbackModel }
              : {}),
          },
        }
      : {}),
    ...(input.agyCli
      ? {
          agyCli: {
            ...(input.agyCli.defaultModel ? { defaultModel: input.agyCli.defaultModel } : {}),
            ...(input.agyCli.defaultThinkingLevel
              ? { defaultThinkingLevel: input.agyCli.defaultThinkingLevel }
              : {}),
            ...(input.agyCli.probeIntervalMs !== undefined
              ? { probeIntervalMs: input.agyCli.probeIntervalMs }
              : {}),
            ...(input.agyCli.maxZeroActivityMs !== undefined
              ? { maxZeroActivityMs: input.agyCli.maxZeroActivityMs }
              : {}),
          },
        }
      : {}),
    ...(input.extraToolsByProfile && Object.keys(input.extraToolsByProfile).length > 0
      ? {
          extraToolsByProfile: Object.fromEntries(
            Object.entries(input.extraToolsByProfile).map(([role, tools]) => [
              role,
              Array.isArray(tools) ? tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0) : [],
            ]),
          ),
        }
      : {}),
  };
  return deepFreezeValue(snapshot);
}

export function buildDelegationModePolicy(
  options: BuildDelegationPolicyOptions = {},
): ModePolicy {
  const hasExplicitProfileOrPolicy =
    Boolean(options.config) ||
    Boolean(options.policyConfigPath?.trim()) ||
    Boolean(options.profileDir?.trim()) ||
    Boolean(process.env.PI_DELEGATION_PROFILE_DIR?.trim());
  const explicitProfileConfigPath =
    options.profileConfigPath?.trim() ||
    process.env.PI_DELEGATION_PROFILE_CONFIG_PATH?.trim();
  const hasExplicitConfig = hasExplicitProfileOrPolicy || Boolean(explicitProfileConfigPath);
  const pointer =
    !hasExplicitConfig && process.env.PI_DELEGATION_IGNORE_HOME_PROFILE !== "1"
      ? loadDelegationProfilePointer(resolveHomeDelegationProfilePointerPath())
      : undefined;

  const profileDir =
    options.profileDir?.trim() ||
    process.env.PI_DELEGATION_PROFILE_DIR?.trim() ||
    (!hasExplicitProfileOrPolicy && pointer ? pointer.baseDir : undefined) ||
    (!hasExplicitProfileOrPolicy && explicitProfileConfigPath && existsSync(explicitProfileConfigPath)
      ? dirname(resolve(explicitProfileConfigPath))
      : undefined) ||
    DEFAULT_PROFILE_DIR;
  const siblingPolicyConfigPath = join(profileDir, "policy.config.json");
  const policyConfigPath =
    options.policyConfigPath?.trim() ||
    (!hasExplicitProfileOrPolicy && pointer?.mainConfigPath
      ? pointer.mainConfigPath
      : existsSync(siblingPolicyConfigPath)
        ? siblingPolicyConfigPath
        : join(DEFAULT_PROFILE_DIR, "policy.config.json"));

  const raw =
    options.config ?? (JSON.parse(readFileSync(policyConfigPath, "utf8")) as RawPolicyConfigFile);
  const mainConfigBaseDir = dirname(resolve(policyConfigPath));

  // Optional external profile.local.json overlay (explicit option/env, home pointer,
  // or sibling file inside an external profileDir without its own policy.config.json).
  const implicitLocalProfilePath =
    !explicitProfileConfigPath &&
    !pointer?.localProfilePath &&
    !options.config &&
    !options.policyConfigPath?.trim() &&
    resolve(profileDir) !== resolve(DEFAULT_PROFILE_DIR) &&
    existsSync(join(profileDir, "profile.local.json"))
      ? join(profileDir, "profile.local.json")
      : undefined;
  const profileConfigPath =
    explicitProfileConfigPath || pointer?.localProfilePath || implicitLocalProfilePath;
  let localProfile: Partial<RawPolicyConfigFile> | undefined;
  let localProfileDir: string | undefined;
  if (profileConfigPath && existsSync(profileConfigPath)) {
    const resolvedLocalPath = resolve(profileConfigPath);
    if (explicitProfileConfigPath) {
      localProfile = JSON.parse(readFileSync(resolvedLocalPath, "utf8")) as Partial<RawPolicyConfigFile>;
      localProfileDir = dirname(resolvedLocalPath);
    } else {
      try {
        localProfile = JSON.parse(readFileSync(resolvedLocalPath, "utf8")) as Partial<RawPolicyConfigFile>;
        localProfileDir = dirname(resolvedLocalPath);
      } catch (error) {
        console.warn(
          `[delegation-mode] Invalid profile overlay JSON at ${resolvedLocalPath}; falling back to defaults: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  const sessionsRoot =
    options.sessionsRoot?.trim() ||
    process.env.PI_DELEGATION_SESSIONS_DIR?.trim() ||
    (localProfile?.sessionsDir?.trim()
      ? resolveConfigRelativePath(localProfile.sessionsDir, localProfileDir ?? profileDir)
      : undefined) ||
    (raw.sessionsDir?.trim()
      ? resolveConfigRelativePath(raw.sessionsDir, mainConfigBaseDir)
      : undefined) ||
    join(profileDir, "sessions");

  const legacySessionsDirs = normalizeLegacySessionsDirs([
    { dirs: raw.legacySessionsDirs, baseDir: mainConfigBaseDir },
    { dirs: localProfile?.legacySessionsDirs, baseDir: localProfileDir ?? profileDir },
  ]);

  const rawOverlaysDir =
    localProfile?.overlaysDir?.trim()
      ? resolveConfigRelativePath(localProfile.overlaysDir, localProfileDir ?? profileDir)
      : localProfileDir && existsSync(join(localProfileDir, "overlays"))
        ? join(localProfileDir, "overlays")
        : pointer?.baseDir && existsSync(join(pointer.baseDir, "overlays"))
          ? join(pointer.baseDir, "overlays")
          : undefined;
  const overlaysDir = rawOverlaysDir && existsSync(rawOverlaysDir) ? rawOverlaysDir : undefined;

  const resolvedMetaMemoryDir = localProfile?.metaMemoryDir?.trim()
    ? resolveConfigRelativePath(localProfile.metaMemoryDir, localProfileDir ?? profileDir)
    : undefined;

  const clonedProfiles: Record<string, ProfilePolicySpec> = {};
  for (const [key, spec] of Object.entries(raw.topology.profiles)) {
    const extraTools = localProfile?.extraToolsByProfile?.[key];
    const mergedTools = Array.isArray(extraTools)
      ? [...new Set([...spec.tools, ...extraTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)])]
      : [...spec.tools];
    if (
      spec.controlPlane === true &&
      spec.canSpawnChildren === true &&
      mergedTools.includes("task_steer") &&
      !mergedTools.includes("context_guidance")
    ) {
      mergedTools.push("context_guidance");
    }
    // 1A control-plane hard strip: orchestrator / spawn-capable control-plane profiles
    // physically never receive edit/write tools, even if injected by config or profile.local.json.
    const isSpawnControlPlane =
      key === "orchestrator" || (spec.controlPlane === true && spec.canSpawnChildren === true);
    const effectiveTools = isSpawnControlPlane
      ? mergedTools.filter((tool) => !CONTROL_PLANE_DENIED_WRITE_TOOLS.has(tool))
      : mergedTools;
    clonedProfiles[key] = {
      ...spec,
      tools: effectiveTools,
      ...(spec.allowedParents ? { allowedParents: [...spec.allowedParents] } : {}),
      ...(spec.allowedChildProfiles
        ? { allowedChildProfiles: [...spec.allowedChildProfiles] }
        : {}),
      ...(spec.allowedIpcActions ? { allowedIpcActions: [...spec.allowedIpcActions] } : {}),
    };
  }

  const clonedBackends: Record<string, BackendPolicySpec> = {};
  if (raw.backends) {
    for (const [backendId, spec] of Object.entries(raw.backends)) {
      const override = localProfile?.backendOverrides?.[backendId];
      const mergedBuiltin = override?.builtinModels ?? spec.builtinModels;
      clonedBackends[backendId] = {
        ...spec,
        ...(override ?? {}),
        ...(mergedBuiltin
          ? { builtinModels: mergedBuiltin.map((item) => ({ ...item })) }
          : {}),
        ...(backendId === "agy-cli" ? { normalizeModel: normalizeAgyVariantModel } : {}),
      };
    }
  }
  const mergedTopology: TopologyPolicySpec = {
    ...raw.topology,
    ...(localProfile?.topologyOverrides ?? {}),
    profiles: clonedProfiles,
  };

  const effectiveErrorHandling = mergeErrorHandlingLayers(
    DEFAULT_ERROR_HANDLING_CONFIG,
    raw.errorHandling,
    localProfile?.errorHandling,
  );
  const disablePiNativeAutoRetry =
    localProfile?.disablePiNativeAutoRetry ??
    raw.disablePiNativeAutoRetry ??
    effectiveErrorHandling.disablePiNativeAutoRetry;
  const inPlaceRetry = { ...raw.inPlaceRetry, ...localProfile?.inPlaceRetry };
  const baseMp = raw.modelPolicy;
  const localMp = localProfile?.modelPolicy;
  const mergedModelPolicy: ModelPolicyConfig = {
    ...(baseMp ?? {}),
    ...(localMp ?? {}),
    ...(baseMp?.profileChains || localMp?.profileChains
      ? { profileChains: { ...(baseMp?.profileChains ?? {}), ...(localMp?.profileChains ?? {}) } }
      : {}),
    ...(baseMp?.modelDefaultThinkingLevels || localMp?.modelDefaultThinkingLevels
      ? {
          modelDefaultThinkingLevels: {
            ...(baseMp?.modelDefaultThinkingLevels ?? {}),
            ...(localMp?.modelDefaultThinkingLevels ?? {}),
          },
        }
      : {}),
    ...(baseMp?.defaultThinkingByModel || localMp?.defaultThinkingByModel
      ? {
          defaultThinkingByModel: {
            ...(baseMp?.defaultThinkingByModel ?? {}),
            ...(localMp?.defaultThinkingByModel ?? {}),
          },
        }
      : {}),
    ...(baseMp?.maxThinkingByModel || localMp?.maxThinkingByModel
      ? {
          maxThinkingByModel: {
            ...(baseMp?.maxThinkingByModel ?? {}),
            ...(localMp?.maxThinkingByModel ?? {}),
          },
        }
      : {}),
    ...(baseMp?.modelAliases || localMp?.modelAliases
      ? { modelAliases: { ...(baseMp?.modelAliases ?? {}), ...(localMp?.modelAliases ?? {}) } }
      : {}),
    ...(options.modelStrategyOptions?.modelPolicy ?? {}),
  };
  const isolatedModelChainProfiles = Array.from(
    new Set([
      ...Object.entries(mergedTopology.profiles ?? {})
        .filter(([, spec]) => spec?.isolatedModelChain === true)
        .map(([name]) => name),
      ...(mergedModelPolicy.isolatedModelChainProfiles ?? []),
      ...(options.modelStrategyOptions?.isolatedModelChainProfiles ?? []),
    ]),
  );
  const modelStrategyOptions: DelegationModelStrategyOptions = {
    errorHandling: effectiveErrorHandling,
    isolatedModelChainProfiles,
    ...(disablePiNativeAutoRetry !== undefined
      ? { disablePiNativeAutoRetry }
      : {}),
    ...(inPlaceRetry?.maxRetries !== undefined ? { maxRetries: inPlaceRetry.maxRetries } : {}),
    ...(inPlaceRetry?.retryDelaysMs !== undefined
      ? { inPlaceRetryDelaysMs: inPlaceRetry.retryDelaysMs }
      : {}),
    ...(inPlaceRetry?.freeQuotaMaxRetries !== undefined
      ? { freeQuotaMaxRetries: inPlaceRetry.freeQuotaMaxRetries }
      : {}),
    ...(inPlaceRetry?.freeQuotaRetryDelayMs !== undefined
      ? { freeQuotaRetryDelayMs: inPlaceRetry.freeQuotaRetryDelayMs }
      : {}),
    ...(mergedModelPolicy.defaultThinkingByModel || mergedModelPolicy.modelDefaultThinkingLevels
      ? {
          defaultThinkingByModel: {
            ...(mergedModelPolicy.modelDefaultThinkingLevels ?? {}),
            ...(mergedModelPolicy.defaultThinkingByModel ?? {}),
          },
        }
      : {}),
    ...(mergedModelPolicy.maxThinkingByModel
      ? { maxThinkingByModel: mergedModelPolicy.maxThinkingByModel }
      : {}),
    ...options.modelStrategyOptions,
    modelPolicy: mergedModelPolicy,
  };
  const modelStrategy =
    options.modelStrategy ?? new DelegationModelStrategy(modelStrategyOptions);

  const nonEmptyString = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
  };
  const positiveFiniteNumber = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  const positiveFiniteInt = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;

  const degenerationJudgeModel =
    nonEmptyString(localProfile?.degenerationJudgeModel) ??
    nonEmptyString(localProfile?.errorHandling?.degenerationJudgeModel) ??
    nonEmptyString(raw.degenerationJudgeModel) ??
    nonEmptyString(raw.errorHandling?.degenerationJudgeModel) ??
    nonEmptyString(effectiveErrorHandling.degenerationJudgeModel);
  const degenerationJudgeTimeoutMs =
    positiveFiniteNumber(localProfile?.degenerationJudgeTimeoutMs) ??
    positiveFiniteNumber(localProfile?.errorHandling?.degenerationJudgeTimeoutMs) ??
    positiveFiniteNumber(raw.degenerationJudgeTimeoutMs) ??
    positiveFiniteNumber(raw.errorHandling?.degenerationJudgeTimeoutMs) ??
    positiveFiniteNumber(effectiveErrorHandling.degenerationJudgeTimeoutMs) ??
    DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS;
  const degenerationMaxReplays =
    positiveFiniteInt(localProfile?.degenerationMaxReplays) ??
    positiveFiniteInt(localProfile?.errorHandling?.degenerationMaxReplays) ??
    positiveFiniteInt(raw.degenerationMaxReplays) ??
    positiveFiniteInt(raw.errorHandling?.degenerationMaxReplays) ??
    positiveFiniteInt(effectiveErrorHandling.degenerationMaxReplays) ??
    DEFAULT_DEGENERATION_MAX_REPLAYS;

  const extraSnapshotDirs: Array<{ sourceDir: string; targetSubdir: string }> = [];
  if (overlaysDir) {
    extraSnapshotDirs.push({ sourceDir: overlaysDir, targetSubdir: "overlays" });
  }
  // When running from an external profile directory without its own policy.config.json,
  // mirror package prompts/ and base root templates into the /reload snapshot so both
  // base prompts and overlays remain immutable across live disk edits.
  if (
    !options.config &&
    !existsSync(siblingPolicyConfigPath) &&
    resolve(profileDir) !== resolve(DEFAULT_PROFILE_DIR)
  ) {
    const pkgPromptsDir = join(DEFAULT_PROFILE_DIR, "prompts");
    if (!existsSync(join(profileDir, "prompts")) && existsSync(pkgPromptsDir)) {
      extraSnapshotDirs.push({ sourceDir: pkgPromptsDir, targetSubdir: "prompts" });
    }
    if (existsSync(DEFAULT_PROFILE_DIR)) {
      extraSnapshotDirs.push({ sourceDir: DEFAULT_PROFILE_DIR, targetSubdir: "base-templates" });
    }
  }

  const effectiveDefaultBackend = raw.defaultBackend || "pi-rpc";
  const effectiveDaemonConfig = (localProfile?.daemonConfig ?? raw.daemonConfig) as ModePolicy["daemonConfig"];
  const configCardSnapshot = buildConfigCardSnapshot({
    defaultBackend: effectiveDefaultBackend,
    topology: mergedTopology,
    modelPolicy: mergedModelPolicy,
    errorHandling: effectiveErrorHandling,
    inPlaceRetry,
    degenerationJudgeModel,
    degenerationJudgeTimeoutMs,
    degenerationMaxReplays,
    daemonConfig: effectiveDaemonConfig,
    agyCli: clonedBackends["agy-cli"],
    extraToolsByProfile: localProfile?.extraToolsByProfile,
  });

  const runtimeSessionsRoot =
    sessionsRoot && !isShippedPackageDir(sessionsRoot)
      ? sessionsRoot
      : join(resolveSafePersistentRoot({ persistentRoot: profileDir }), "sessions");

  const policy: ModePolicy = {
    id: raw.id || "delegation-mode",
    commandName: raw.commandName || "delegation",
    ...(raw.shortcut ? { shortcut: raw.shortcut } : {}),
    ...(raw.stateEntryType ? { stateEntryType: raw.stateEntryType } : {}),
    profileDir,
    policyConfigPath,
    sessionsRoot,
    runtimeSessionsRoot,
    ...(legacySessionsDirs.length > 0 ? { legacySessionsDirs } : {}),
    ...(extraSnapshotDirs.length > 0 ? { extraSnapshotDirs } : {}),
    ...(raw.frontstagePromptFile ? { frontstagePromptFile: raw.frontstagePromptFile } : {}),
    ...(raw.fallbackFrontstageInstructions
      ? { fallbackFrontstageInstructions: raw.fallbackFrontstageInstructions }
      : {}),
    ...(raw.frontstageTools
      ? {
          frontstageTools:
            raw.frontstageTools.includes("task_steer") &&
            !raw.frontstageTools.includes("context_guidance")
              ? [...raw.frontstageTools, "context_guidance"]
              : [...raw.frontstageTools],
        }
      : {}),
    defaultBackend: effectiveDefaultBackend,
    topology: mergedTopology,
    backends: clonedBackends,
    modelStrategy,
    isModelSelectable: createModelSelectabilityPredicate({
      topology: mergedTopology,
      getStrategy: () => policy.modelStrategy,
      fallbackPairs: () => policy.errorHandling?.webToStudioPairs,
    }),
    resolveSystemPrompt: (ctx) => {
      const spec = mergedTopology.profiles?.[ctx?.profile?.trim().toLowerCase() ?? ""];
      return resolveDelegationSystemPrompt(
        {
          ...ctx,
          ...(spec
            ? {
                ...(spec.noTools !== undefined ? { noTools: spec.noTools } : {}),
                ...(spec.noExtensions !== undefined ? { noExtensions: spec.noExtensions } : {}),
                ...(spec.isolatedModelChain !== undefined
                  ? { isolatedModelChain: spec.isolatedModelChain }
                  : {}),
              }
            : {}),
        },
        {
          ...(overlaysDir ? { overlaysDir } : {}),
          configCard: configCardSnapshot,
        },
      );
    },
    errorHandling: effectiveErrorHandling,
    getErrorHandlingConfig: () => {
      const strategy = policy.modelStrategy;
      if (strategy instanceof DelegationModelStrategy) return strategy.getErrorHandlingConfig();
      const paths = resolveErrorHandlingOverridePaths(policy);
      return loadErrorHandlingLayers({
        base: staticErrorHandlingBase(policy),
        globalPath: paths.globalPath,
        localPath: paths.localPath,
      }).config;
    },
    applyErrorRuleOverride: (op) => {
      const check = validatePolicyErrorRulePatch(op.patch ?? {});
      if (!check.ok) return { ok: false, error: check.error };
      if (op.mode !== "set" && op.mode !== "reset") {
        return { ok: false, error: `Unknown override mode: ${String(op.mode)}` };
      }
      if (op.scope !== "global" && op.scope !== "local") {
        return { ok: false, error: `Unknown override scope: ${String(op.scope)}` };
      }
      const base = staticErrorHandlingBase(policy);
      const paths = resolveErrorHandlingOverridePaths(policy);
      const targetPath = op.scope === "global" ? paths.globalPath : paths.localPath;
      try {
        writePolicyErrorRuleOverride(targetPath, base, op);
        const merged = loadErrorHandlingLayers({
          base,
          globalPath: paths.globalPath,
          localPath: paths.localPath,
        }).config;
        if (policy.modelStrategy instanceof DelegationModelStrategy) {
          policy.modelStrategy.updateErrorHandlingConfig(merged);
        }
        return { ok: true, config: merged };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    ...(degenerationJudgeModel ? { degenerationJudgeModel } : {}),
    degenerationJudgeTimeoutMs,
    degenerationMaxReplays,
    disablePiNativeAutoRetry,
    daemonConfig: effectiveDaemonConfig,
    resolveModelOnErrorRule: (input) => {
      const s = (policy.modelStrategy ?? modelStrategy) as DelegationModelStrategy;
      if (typeof s?.resolveFallbackForRuleAction !== "function") return {};
      const res = s.resolveFallbackForRuleAction({
        action: (input.rule?.id === "implicit-degeneration-http200" || Boolean((input.rule?.match as { degeneration?: unknown } | undefined)?.degeneration)) ? "studio_hold_and_recover" : (input.action ?? input.rule?.onExhausted?.action ?? "fallback_and_recover"),
        failedModel: input.model,
        profile: input.profile,
        workerName: input.workerName,
        backend: input.backend,
        modelCooldownSec: input.rule?.onExhausted?.modelCooldownSec,
        // Bridge SPI passes the full ErrorRule whose progressive hold lives under
        // match.degeneration.progressiveHoldSec[0]; honour it before the 300s default.
        studioHoldSec:
          input.rule?.studioHoldSec ??
          (input.rule?.match as { degeneration?: { progressiveHoldSec?: readonly number[] } } | undefined)
            ?.degeneration?.progressiveHoldSec?.[0],
      });
      return {
        ...(res.nextModel ? { nextModel: res.nextModel } : {}),
        ...(res.halt !== undefined ? { halt: res.halt } : {}),
        ...(res.marker ? { marker: res.marker } : {}),
        ...(res.studioHoldMs !== undefined ? { studioHoldMs: res.studioHoldMs } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
      };
    },
    extraWorkerEnv: (ctx) => buildDaemonWorkerEnv(profileDir, ctx, resolvedMetaMemoryDir),
    onSessionChanged: (info) => notifyDaemonSessionChanged(policy, info),
    onPauseStateChanged: (snapshot) => notifyDaemonPauseStateChanged(policy, snapshot),
  };
  if (resolvedMetaMemoryDir) {
    policyMetaMemoryDirs.set(policy as object, resolvedMetaMemoryDir);
  }
  const resolvedPersistentRoot =
    localProfileDir ??
    (resolve(profileDir) !== resolve(DEFAULT_PROFILE_DIR) ? resolve(profileDir) : undefined);
  if (resolvedPersistentRoot) {
    policyPersistentRoots.set(policy as object, resolvedPersistentRoot);
  }
  return policy;
}

/**
 * Worker env injected into every delegated worker (Phase 2): the persistent cross-process
 * meta-memory dir and the session-scoped daemon-state dir.
 */
export function buildDaemonWorkerEnv(
  profileDir: string,
  ctx: WorkerEnvContext,
  metaMemoryDirOverride?: string,
): Record<string, string> {
  const persistentRoot = ctx?.persistentRoot?.trim() || profileDir;
  const sessionGroupDir = ctx?.sessionGroupDir?.trim();
  return {
    PI_DELEGATION_META_MEMORY_DIR:
      metaMemoryDirOverride?.trim() || join(persistentRoot, "daemon", "meta-memory"),
    PI_DELEGATION_SESSION_STATE_DIR: sessionGroupDir
      ? join(sessionGroupDir, "daemon-state")
      : join(persistentRoot, "daemon", "state"),
    // 2A traceless projection replaces two-step self-compaction for the daemon profile:
    // the self-compaction extension must stay disabled inside the daemon worker subprocess.
    ...(ctx?.profile === "daemon" ? { PI_SELF_COMPACTION_DISABLED: "1" } : {}),
  };
}

/** Minimal structural shape of Pi's extension event/command host. */
interface PiExtensionHostLike {
  on?: (event: string, handler: (...args: unknown[]) => unknown) => void;
  setModel?: (model: unknown) => unknown;
  ui?: { notify?: (message: string, type?: string) => void };
  registerCommand?: (
    name: string,
    spec: {
      description?: string;
      getArgumentCompletions?: (argumentPrefix: string) => unknown[] | null;
      handler: (args: string, ctx?: unknown) => unknown;
    },
  ) => void;
}

/**
 * Daemon worker subprocess hooks: dynamic Stage 2/3 prompt injection (`before_agent_start`,
 * byte-identical cache keyed by revisions) + anti-out-of-context `[C<n>]` guard (`tool_call`).
 */
function registerDaemonWorkerHooks(
  pi: unknown,
  meta: DaemonMetaMemory | undefined,
): void {
  const host = pi as PiExtensionHostLike | undefined;
  if (!host || typeof host.on !== "function") return;
  const store = meta?.store ?? new MetaMemoryStore({ metaMemoryDir: resolveMetaMemoryDir() });
  const assembler = new DaemonPromptAssembler(store);
  const guard = createAdvisorySteerGuard(meta ?? store);
  host.on("before_agent_start", (event: unknown) => {
    const record =
      typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
    const base = typeof record.systemPrompt === "string" ? record.systemPrompt : "";
    if (base.includes(STAGE2_MARKER)) return undefined;
    const append = assembler.build();
    if (!append) return undefined;
    const trimmedBase = base.trimEnd();
    return { systemPrompt: trimmedBase ? `${trimmedBase}\n\n${append}` : append };
  });
  host.on("tool_call", async (event: unknown) => {
    const blocked = guard(event as never);
    if (blocked) return blocked;
    return checkAgyCliAdvisorySteerTarget(event);
  });
  // 2A reverse-default traceless projection: only active for the daemon profile (this hook is
  // only registered for `PI_DELEGATION_PROFILE === daemon`).
  host.on("context", (event: unknown) => {
    if (process.env.PI_DELEGATION_PROFILE !== "daemon") return undefined;
    const record =
      typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
    const messages = Array.isArray(record.messages) ? record.messages : undefined;
    if (!messages || messages.length === 0) return undefined;
    try {
      const stateDir = resolveDaemonStateDir();
      const snapshot = buildDaemonPulseSnapshot(stateDir, Date.now());
      const projected = projectDaemonPulseContext(messages as Array<Record<string, unknown>>, snapshot);
      return { messages: projected };
    } catch {
      // Never break the daemon's context assembly because of a pulse-state read failure.
      return undefined;
    }
  });
}

/**
 * 3A agy-cli boundary guard: an `advisory_steer` aimed at an agy-cli worker is soft-blocked and
 * redirected to its parent orchestrator. Resolution goes through the bridge IPC route
 * `POST /ipc/policy-action { action: "resolve_worker_meta" }`; old hosts without that route
 * (HTTP 404) or missing IPC env degrade to a no-op so the call proceeds as before.
 */
async function checkAgyCliAdvisorySteerTarget(
  event: unknown,
): Promise<{ block: true; reason: string } | undefined> {
  const record =
    typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
  if (record.toolName !== "advisory_steer") return undefined;
  const input =
    typeof record.input === "object" && record.input !== null
      ? (record.input as Record<string, unknown>)
      : {};
  const target = typeof input.worker === "string" ? input.worker.trim() : "";
  if (!target) return undefined;
  try {
    const ipc = await callPolicyAction(
      "resolve_worker_meta",
      { target },
      { timeoutMs: 5_000 },
    );
    if (!ipc.ok) return undefined;
    const meta =
      typeof ipc.result === "object" && ipc.result !== null
        ? (ipc.result as Record<string, unknown>)
        : {};
    const backend = typeof meta.backend === "string" ? meta.backend.trim().toLowerCase() : "";
    if (backend !== "agy-cli") return undefined;
    const parent =
      typeof meta.parent === "string" && meta.parent.trim() ? meta.parent.trim() : "unknown";
    return {
      block: true,
      reason:
        `3A agy-cli 边界软拦截：目标节点「${target}」是 agy-cli 信任豁免节点（backend=agy-cli, parent=${parent}），` +
        `严禁直发 advisory_steer。请改向其父级 orchestrator「${parent}」发送提醒（advisory_steer worker="${parent}"）。`,
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolve the frontstage meta-memory dir: explicit env wins, then persistent root, then the
 * policy's own profileDir (so isolated temp-profile tests watch their own core-axioms.json).
 */
function resolveFrontstageMetaMemoryDir(policy: ModePolicy): string {
  const envDir = process.env.PI_DELEGATION_META_MEMORY_DIR?.trim();
  if (envDir) return envDir;
  const overrideDir = policyMetaMemoryDirs.get(policy as object);
  if (overrideDir) return overrideDir;
  const persistentRoot = process.env.PI_DELEGATION_PERSISTENT_ROOT?.trim();
  if (persistentRoot) return join(persistentRoot, "daemon", "meta-memory");
  return join(policy.profileDir, "daemon", "meta-memory");
}

/**
 * Frontstage Phase 2 hooks: cross-window `[跨会话公理同步]` watcher (deduplicated UI notice via
 * BridgeHost.emitUiNotice) + the `/axioms` slash command (read-only TUI notices, 0 LLM tokens).
 */
function registerFrontstageAxiomsHooks(
  pi: unknown,
  policyRef: { current: ModePolicy },
): () => void {
  const host = pi as PiExtensionHostLike | undefined;
  const emit = (notice: UiNotice): UiNoticeResult | void => {
    const active = getOrCreateBridgeSpiRegistry().getActiveHost() as unknown as
      | { emitUiNotice?: (notice: UiNotice) => UiNoticeResult | void }
      | undefined;
    if (active && typeof active.emitUiNotice === "function") {
      try {
        return active.emitUiNotice(notice);
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  const metaMemoryDir = resolveFrontstageMetaMemoryDir(policyRef.current);
  const watcher = createAxiomSyncWatcher({ metaMemoryDir, emit });
  if (host && typeof host.on === "function") {
    host.on("session_start", () => {
      watcher.initialize();
    });
    host.on("before_agent_start", () => {
      watcher.check("before_agent_start");
      return undefined;
    });
  }
  const wrapOnSessionChanged = (targetPolicy: ModePolicy): void => {
    const previousOnSessionChanged = targetPolicy.onSessionChanged;
    targetPolicy.onSessionChanged = (info) => {
      watcher.check(info?.reason ?? "session_changed");
      return previousOnSessionChanged?.(info);
    };
  };
  wrapOnSessionChanged(policyRef.current);
  const unsubscribeRefresh = registerPolicyRefreshListener(policyRef.current, (nextPolicy) => {
    policyRef.current = nextPolicy;
    wrapOnSessionChanged(nextPolicy);
  });
  if (host && typeof host.registerCommand === "function") {
    const command: AxiomsCommandSpec = createAxiomsCommandSpec({ metaMemoryDir });
    host.registerCommand("axioms", {
      description: command.description,
      getArgumentCompletions: (prefix: string) => command.getArgumentCompletions(prefix),
      handler: (args: string, ctx?: unknown) =>
        command.handler(args, ctx as never),
    });
  }
  return unsubscribeRefresh;
}

/**
 * Pi policy extension entrypoint for Delegation Mode.
 * Never registers foreground policy inside worker/orchestrator child processes
 * (`PI_DELEGATION_ROLE === "worker"`).
 */
export default function delegationModePolicyExtension(pi?: unknown): void {
  // Daemon-only tools + Stage 2/3 prompt hooks register even in the daemon worker subprocess
  // (PI_DELEGATION_ROLE=worker), so this runs before the worker early-return. Registration is
  // gated by PI_DELEGATION_PROFILE === daemon and by the host exposing registerTool / on.
  if (process.env.PI_DELEGATION_PROFILE === "daemon" && pi) {
    const registration = registerDaemonToolsForPi(pi as PiToolHost);
    registerDaemonWorkerHooks(pi, registration?.daemon_meta_memory);
  }

  if (process.env.PI_DELEGATION_ROLE === "worker") {
    return;
  }

  const policy = buildDelegationModePolicy();
  const policyRef: { current: ModePolicy } = { current: policy };
  // Frontstage only: attach the daemon L0 settlement hook and L1 bridge observer. Both are
  // non-destructive and agy-cli stays trust-exempt. M10.6 P1: never pass a shipped-package
  // profileDir as an explicit persistentRoot; only forward an external non-package root
  // (explicit local profile or PI_DELEGATION_PERSISTENT_ROOT) and let wireDaemonRuntime
  // resolve the safe fallback otherwise.
  const externalPersistentRoot = [
    policyPersistentRoots.get(policy as object),
    process.env.PI_DELEGATION_PERSISTENT_ROOT,
  ].find((root) => root && !isShippedPackageDir(root));
  const metaMemoryDir = policyMetaMemoryDirs.get(policy as object);
  wireDaemonRuntime(policy, {
    ...(externalPersistentRoot ? { persistentRoot: externalPersistentRoot } : {}),
    ...(metaMemoryDir ? { metaMemoryDir } : {}),
  });
  const unsubs: Array<() => void> = [];
  unsubs.push(registerFrontstageAxiomsHooks(pi, policyRef));
  // Attach -web/-studio anti-degeneration guard + hot errorHandling overrides after
  // existing policy hooks so their registration order stays backward compatible.
  unsubs.push(mountFrontstageErrorHandlingGuard(pi, policyRef));
  registerDaemonShutdownHook(pi, policyRef, unsubs);
  getOrCreateBridgeSpiRegistry().registerPolicy(policy);
}

/** 1A+2A+3A: frontstage errorHandling hot override + ProxyWebStudioGuard mount. */
function mountFrontstageErrorHandlingGuard(
  pi: unknown,
  policyRef: { current: ModePolicy },
): () => void {
  const host = pi as PiExtensionHostLike | undefined;
  if (!host || typeof host.on !== "function") return () => {};
  const getStrategy = (): DelegationModelStrategy | undefined =>
    policyRef.current.modelStrategy instanceof DelegationModelStrategy
      ? policyRef.current.modelStrategy
      : undefined;
  const globalOverridesPath = () => {
    const current = policyRef.current;
    const handle = getDaemonRuntimeHandle(current);
    const persistentRoot = resolveSafePersistentRoot({
      persistentRoot:
        handle?.getPersistentRoot?.() ||
        policyPersistentRoots.get(current as object) ||
        current.profileDir,
    });
    return join(resolveGlobalDaemonDir({ persistentRoot }), GLOBAL_POLICY_OVERRIDES_FILE);
  };
  const localOverridesPath = () => {
    const handle = getDaemonRuntimeHandle(policyRef.current);
    return join(resolveDaemonStateDir({ stateDir: handle?.getStateDir?.() }), LOCAL_POLICY_OVERRIDES_FILE);
  };
  // Fixed immutable static base: never merge on top of the strategy's already-overridden
  // config (that would make overrides unrecoverable on reset/expiry).
  const baseConfig = staticErrorHandlingBase(policyRef.current);
  let lastSignature: string | undefined;
  let guard: ProxyWebStudioGuard | undefined;
  const attachHoldProvider = (): void => {
    if (!guard) return;
    getStrategy()?.setExternalStudioHoldProvider(() => guard?.getHoldStatus());
  };
  const refresh = (): void => {
    const strategy = getStrategy();
    attachHoldProvider();
    const snapshot = loadErrorHandlingLayers({
      base: baseConfig,
      globalPath: globalOverridesPath(),
      localPath: localOverridesPath(),
      lastSignature,
    });
    if (!snapshot.changed) return;
    lastSignature = snapshot.signature;
    // Only swap config; never reset in-memory cooldowns or in-flight strategy state.
    strategy?.updateErrorHandlingConfig(snapshot.config);
  };
  // Session switch moves the active daemon-state dir; refresh the watched paths right after
  // the wired runtime handle updates its stateDir so hot overrides stay in sync.
  const wrapOnSessionChanged = (targetPolicy: ModePolicy): void => {
    const previousOnSessionChanged = targetPolicy.onSessionChanged;
    targetPolicy.onSessionChanged = (info) => {
      const result = previousOnSessionChanged?.(info);
      if (result && typeof (result as Promise<void>).then === "function") {
        return (result as Promise<void>).then(() => {
          refresh();
        });
      }
      refresh();
      return result;
    };
  };
  wrapOnSessionChanged(policyRef.current);
  const unsubscribeRefresh = registerPolicyRefreshListener(policyRef.current, (nextPolicy) => {
    policyRef.current = nextPolicy;
    lastSignature = undefined;
    wrapOnSessionChanged(nextPolicy);
    refresh();
  });
  refresh();
  guard = new ProxyWebStudioGuard({
    pi: host,
    getConfig: () => getStrategy()?.getErrorHandlingConfig() ?? DEFAULT_ERROR_HANDLING_CONFIG,
    getPreferredWebModel: () => getStrategy()?.getPriorityChain("orchestrator")[0],
    notify: (message, type) => {
      const ui = host.ui;
      if (ui && typeof ui.notify === "function") ui.notify(message, type ?? "info");
    },
  });
  attachHoldProvider();
  guard.register();
  host.on("session_start", (_event: unknown, ctx: unknown) => {
    refresh();
    void guard?.alignPreferredWebOnSessionStart(ctx);
  });
  host.on("before_agent_start", () => {
    refresh();
  });
  return () => {
    unsubscribeRefresh();
    getStrategy()?.setExternalStudioHoldProvider(undefined);
    guard?.dispose();
  };
}

/** Host `session_shutdown`: safely dispose the latest wired daemon runtime handle (zero timer leaks). */
function registerDaemonShutdownHook(
  pi: unknown,
  policyRef: { current: ModePolicy },
  teardowns: Array<() => void>,
): void {
  const host = pi as PiExtensionHostLike | undefined;
  if (!host || typeof host.on !== "function") return;
  host.on("session_shutdown", () => {
    for (const cleanup of teardowns) {
      try {
        cleanup();
      } catch {
        // Best-effort listener teardown.
      }
    }
    try {
      policyRef.current.dispose?.();
    } catch {
      // Best-effort teardown on /reload / switchSession / shutdown.
    }
  });
}
