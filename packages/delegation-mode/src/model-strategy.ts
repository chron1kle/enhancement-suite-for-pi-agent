import { isStwPaused } from "./pause-clock.ts";
import {
  applyErrorRuleOverride as applyErrorRuleOverrideInEngine,
  DEFAULT_ERROR_HANDLING_CONFIG,
  DEFAULT_PROGRESSIVE_HOLD_SEC,
  DEFAULT_STUDIO_HOLD_SEC,
  DEFAULT_WEB_TO_STUDIO_PAIRS,
  mergeErrorHandlingLayers,
  resolveWebStudioPair,
  testErrorAgainstRules,
  type ErrorHandlingConfig,
  type ErrorRuleOverride,
} from "./error-rules.ts";

export type WorkerThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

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
  /** Optional raw upstream text for quota/billing detection when `category` is unrecognized. */
  raw?: string;
  /** Optional short upstream summary for quota/billing detection. */
  summary?: string;
}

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
  /** Optional worker instance name for single-instance fallback order overrides. */
  workerName?: string;
  catalog?: readonly ModelCatalogEntry[];
  backend?: string;
  /** Optional free-quota protected model list (data-driven override). */
  freeQuotaProtectedModels?: readonly string[];
  /** Optional independent daemon chain (daemon-only quota cascade exception). */
  daemonChain?: readonly string[];
  /** Optional extra quota-exhaustion regex sources. */
  quotaExhaustedPatterns?: readonly string[];
  /** Healthy free-tier models available for `quota_fallback` mutual backup (injected by strategy). */
  healthyFreeModels?: readonly string[];
}

/** Optional concurrency context consumed by `selectDefaultModel`. */
export interface ModelSelectionContext {
  /** Optional worker instance name for single-instance fallback order overrides. */
  workerName?: string;
  activeCountsByModel?: Record<string, number>;
  activeTotalByProfile?: Record<string, number>;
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
  activeCooldowns?: ActiveModelCooldown[];
}

export interface WorkerBindingModelLike {
  model?: string;
  preferredModel?: string;
  fallbackFrom?: string;
  pinnedModel?: boolean;
  profile?: string;
  backend?: string;
}

export interface InPlaceRetryDecision {
  delayMs: number;
  maxRetries: number;
  reason?: string;
}

/**
 * Decision returned by `shouldSuppressAutoFallbackOnError` to tell the bridge whether automatic
 * model fallback must be suppressed for the current error (e.g. free-model quota exhaustion).
 */
export interface AutoFallbackSuppressionDecision {
  suppress: boolean;
  marker?: string;
  reason?: string;
  skipCooldown?: boolean;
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
  clearProfileFallbackChains?(): void;
  /** M10.15: resolve effective fallback chain (worker override > profile chain). */
  getEffectiveFallbackChain?(profile?: string, workerName?: string): string[];
  isPreferredModel(model?: string, profile?: string): boolean;
  isFallbackModel(model?: string, profile?: string): boolean;
  isModelInCooldown(model: string, profile?: string): boolean;
  isInCooldown(modelOrProfile?: string): boolean;
  getActiveCooldowns(profile?: string): ActiveModelCooldown[];
  getCooldownStatus(profile?: string): ModelCooldownStatus;
  clearCooldown(model?: string): void;
  /** M9.8 STW: shift all active cooldown / observation deadlines by the frozen milliseconds. */
  shiftCooldowns?(deltaMs: number): void;
  selectDefaultModel(
    catalog?: readonly ModelCatalogEntry[],
    profile?: string,
    backend?: string,
    context?: ModelSelectionContext,
  ): DefaultModelSelection;
  clampThinkingLevel(
    requested: WorkerThinkingLevel,
    modelMeta?: Partial<ModelCatalogEntry>,
    runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
    backend?: string,
  ): WorkerThinkingLevel;
  /**
   * Optional generic hook: default thinking level for a concrete model (policy-owned).
   * Called by the bridge when a worker has no caller-pinned thinking level.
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
  ): InPlaceRetryDecision | undefined;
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
    binding: WorkerBindingModelLike,
    catalog?: readonly ModelCatalogEntry[],
  ): string | undefined;
  /** Optional data-driven free-quota protection predicate. */
  isFreeQuotaProtectedModel?(model?: string): boolean;
  /**
   * Optional read-only hook returning per-model runtime status hints (e.g. temporary
   * `-web -> -studio` hold remaining ms and concise policy tags).
   */
  getModelStatusHints?(
    modelIds?: readonly string[],
    context?: ModelStatusHintsContextLike,
  ): Record<string, ModelStatusHintLike>;
  /**
   * Optional turn-settlement hook consumed by the communication bridge. The structural shape
   * mirrors the bridge SPI without importing the bridge package (policy stays self-contained).
   */
  evaluateTurnSettlement?(context: TurnSettlementContextLike): TurnSettlementDecisionLike;
  /** M9.5: synchronous error routing hook (daemon resident takeover arbitration). */
  evaluateErrorRouting?(context: ErrorRoutingContextLike): ErrorRoutingDecisionLike;
}

/** Bridge `ModelStatusHintsContext`, mirrored structurally so policy has zero bridge deps. */
export interface ModelStatusHintsContextLike {
  profile?: string;
  backend?: string;
}

/** Bridge `ModelStatusHint`, mirrored structurally so policy has zero bridge deps. */
export interface ModelStatusHintLike {
  studioHoldRemainingMs?: number;
  tags?: readonly string[];
}

/** Bridge `TurnSettlementContext`, mirrored structurally so the policy package has zero bridge deps. */
export interface TurnSettlementContextLike {
  worker: string;
  taskId?: string;
  profile?: string;
  backend?: string;
  model?: string;
  errorMessage?: string;
  classified?: { category?: string; retryable?: boolean; message?: string };
  turnOutputTokens?: number;
  turnOutputTokensEstimated?: boolean;
  attempt: number;
  excludedModels?: string[];
  observationActive?: boolean;
  /** M9.5 optional kernel facts: passed through so the L0 137-149 retry-exhausted branch is reachable. */
  httpStatus?: number;
  toolCallCount?: number;
  pendingAsk?: boolean;
  pendingBackground?: boolean;
  pendingSubtree?: boolean;
  retriesExhausted?: boolean;
  thinkingDowngradeExhausted?: boolean;
  quotaHalted?: boolean;
  degenerationDetected?: boolean;
  degenerationReason?: string;
  degenerationMaxReplays?: number;
}

/** Bridge `ErrorRoutingContext`, mirrored structurally (pure-mechanism error routing arbitration). */
export interface ErrorRoutingContextLike {
  worker: string;
  taskId?: string;
  errorMessage: string;
  classified?: { category?: string; retryable?: boolean; message?: string; raw?: string; summary?: string };
  model?: string;
  profile?: string;
  backend?: string;
  parent?: string;
  resident?: string;
  residentProfile?: string;
  attempt: number;
  at: number;
}

/** Bridge `ErrorRoutingDecision`, mirrored structurally. */
export type ErrorRoutingDecisionLike =
  | "deliver"
  | "hold_and_retry"
  | "defer_to_resident"
  | {
      action: "deliver" | "hold_and_retry" | "defer_to_resident";
      timeoutMs?: number;
      reason?: string;
      marker?: string;
      target?: string;
    };

/** Bridge `ErrorRoutingEscalation`, mirrored structurally (one-shot diagnostic escalation). */
export interface ErrorRoutingEscalationLike {
  worker: string;
  taskId?: string;
  errorMessage?: string;
  classifiedError?: { category?: string; retryable?: boolean; message?: string; raw?: string; summary?: string };
  reason?: string;
  summary?: string;
  diagnostic?: Record<string, unknown>;
  at?: number;
  /** M9.5: allow escalating workers that have no active deferred error record (e.g. agy-cli). */
  allowNonDeferred?: boolean;
}

export interface TurnSettlementHoldDecisionLike {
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

export type TurnSettlementDecisionLike = "deliver" | TurnSettlementHoldDecisionLike | undefined;

/** Bridge `BridgeEvent`, mirrored structurally for the policy-owned `onBridgeEvent` hook. */
export interface BridgeKernelEventLike {
  type: string;
  worker: string;
  at: number;
  taskId?: string;
  model?: string;
  fromModel?: string;
  toModel?: string;
  reason?: string;
  marker?: string;
  errorMessage?: string;
  /** Incremental tool-call count for the turn (bridge-side canonical name). */
  toolCallCount?: number;
  /** Optional tool names executed during the settled turn (for direct-inspect friction watch). */
  toolNames?: string[];
  /** Context-window usage reported by the bridge (daemon self-protection reads this). */
  contextTokens?: number;
  recentToolSummary?: string;
  /** Extension-side canonical name for the compact recent-error excerpt. */
  recentErrorPreview?: string;
  /** Compatibility alias for older callers (formatters prefer `recentErrorPreview`). */
  recentErrorSnippet?: string;
  degenerationDetected?: boolean;
  degenerationReason?: string;
  retryMode?: "same_model" | "switch_model";
  attempt?: number;
  turnOutputTokens?: number;
  turnOutputTokensEstimated?: boolean;
  taskStatus?: string;
  backend?: string;
  profile?: string;
  /** M9.4 Item 5 `session_report` bridge event contract. */
  target?: string;
  reportMode?: "memo" | "alert";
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
  /** Generic bridge-channel event kind (e.g. `error_escalation` / `error_routing_context`). */
  eventType?: string;
  /** Escalated error notifications are secondary snapshots; never double counted. */
  escalated?: boolean;
  [key: string]: unknown;
}

export const DEFAULT_MODEL_COOLDOWN_MS = 8 * 60 * 1_000;
/** Quota / free-tier exhaustion uses a 120-minute long cooldown (override: PI_DELEGATION_QUOTA_COOLDOWN_MINUTES). */
export const QUOTA_EXHAUSTED_COOLDOWN_MS = 120 * 60_000;
export const DEFAULT_THINKING_LEVEL: WorkerThinkingLevel = "xhigh";
export const DEFAULT_IN_PLACE_MAX_RETRIES = 3;
export const DEFAULT_IN_PLACE_RETRY_DELAYS_MS = [15_000, 30_000, 45_000] as const;

/** Temporary probe-back and anti-ping-pong observation window for the orchestrator head model. */
export const PROBE_BACK_COOLDOWN_MS = 5 * 60_000;
export const ANTI_PINGPONG_OBSERVATION_MS = 5 * 60_000;
export const PROBE_BACK_REASON = "orchestrator_probe_back_5m";
export const STUDIO_HOLD_MS = DEFAULT_STUDIO_HOLD_SEC * 1_000;
export const PROGRESSIVE_STUDIO_HOLD_MS = [...DEFAULT_PROGRESSIVE_HOLD_SEC].map((s) => s * 1_000);

export const FREE_QUOTA_IN_PLACE_MAX_RETRIES = 1;
export const FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS = 5_000;
export const QUOTA_EXHAUSTED_HALT_MARKER = "[QUOTA_EXHAUSTED_HALTED]";

/** Default short cooldown used by the multi-round transient retry cycle before paid fallback. */
export const DEFAULT_RETRY_CYCLE_COOLDOWN_MS = 60_000;
/** Default overflow threshold: primary active concurrency strictly greater spills over. */
export const DEFAULT_PRIMARY_OVERFLOW_THRESHOLD = 3;
/** Default per-slot concurrency cap (heavy slot / rotation pools). */
export const DEFAULT_SLOT_MAX_CONCURRENT = 1;

export const THINKING_LEVEL_ORDER: readonly WorkerThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const VALID_THINKING_LEVEL_SET = new Set<string>(THINKING_LEVEL_ORDER);

/**
 * Neutral compatibility defaults. Concrete chains, thinking levels and quota-protected models
 * are supplied by the JSON `modelPolicy` configuration; nothing private is hardcoded here.
 */
export const ORCHESTRATOR_MODEL_CHAIN: readonly string[] = [];
export const DAEMON_MODEL_CHAIN: readonly string[] = [];
export const LEAF_PRIMARY_MODELS: readonly string[] = [];
export const LEAF_BACKUP_MODELS: readonly string[] = [];
export const LEAF_MODEL_CHAIN: readonly string[] = [];
export const LEAF_FALLBACK_MODEL = "";
export const AGY_LEAF_PREFERRED_MODEL = "";
export const FREE_QUOTA_PROTECTED_MODELS: readonly string[] = [];
export const EXPLICIT_LIGHT_MODEL = "";
export const LEGACY_EXPLICIT_LIGHT_MODEL = "";
export const MODEL_DEFAULT_THINKING_LEVELS: Readonly<Record<string, WorkerThinkingLevel>> = {};
export const DELEGATION_PROFILE_CHAINS: Readonly<Record<string, readonly string[]>> = {};
export const LEAF_PRIMARY_RATIO = { primary: 1, secondary: 0 } as const;
export const LEAF_TOP_PRIORITY_MODELS: readonly string[] = LEAF_PRIMARY_MODELS;
export const LEAF_TOP_PRIORITY_RATIO = LEAF_PRIMARY_RATIO;

export interface ModelPolicyHeavySlot {
  model: string;
  maxConcurrent?: number;
  defaultThinkingLevel?: WorkerThinkingLevel;
}

export interface ModelPolicyRotationPool {
  id: string;
  models: readonly string[];
  maxConcurrent?: number;
}

export interface ModelPolicyOverflow {
  primaryOverflowThreshold?: number;
  overflowModels: readonly string[];
  recommendedBackends?: readonly string[];
}

export interface ModelPolicyProbeBack {
  profile?: string;
  model?: string;
  cooldownMs?: number;
  observationMs?: number;
  reason?: string;
}

export interface ModelPolicyAgyVariant {
  /** Canonical base model name (e.g. `example-cli`) that expands to `<base>-<variant>`. */
  baseModel?: string;
  /** Legacy base names accepted for backward compatibility and normalized forward. */
  legacyBases?: readonly string[];
}

/**
 * Pure JSON data-driven model scheduling policy. Every field is optional: with no configuration
 * the strategy degrades to a neutral pass-through with empty chains.
 */
export interface ModelPolicyConfig {
  maxInPlaceRetries?: number;
  retryDelaysMs?: readonly number[];
  /** Default leaf primary model. */
  primaryModel?: string;
  /** Per-model default thinking levels (case-insensitive, provider-optional, `:thinking` tolerant). */
  modelDefaultThinkingLevels?: Readonly<Record<string, WorkerThinkingLevel>>;
  /** Alias of `modelDefaultThinkingLevels` merged alongside it (config-friendly field name). */
  defaultThinkingByModel?: Readonly<Record<string, WorkerThinkingLevel>>;
  /** Per-model thinking ceiling + explicit support override (e.g. allow `max` above catalog metadata). */
  maxThinkingByModel?: Readonly<Record<string, WorkerThinkingLevel>>;
  /** Dedicated heavy-duty slot with concurrency cap + default thinking level. */
  heavySlot?: ModelPolicyHeavySlot;
  /** Additional (or multiple) heavy-duty slots, each with its own independent concurrency cap. */
  heavySlots?: readonly ModelPolicyHeavySlot[];
  /** Rotation pools: shared concurrency cap + round-robin cursor skipping cooling models. */
  rotationPools?: readonly ModelPolicyRotationPool[];
  /** Overflow policy when the primary model's active concurrency exceeds the threshold. */
  overflow?: ModelPolicyOverflow;
  /** Ordered leaf fallback chain (free/priority tier first, paid tail last). */
  fallbackChain?: readonly string[];
  /** Short cooldown probe-back/retry cycles before falling back to the paid tail (default 0). */
  cooldownRetryCyclesBeforeFallback?: number;
  /** Short cooldown duration for each transient retry cycle (default 60s). */
  retryCycleCooldownMs?: number;
  /** Models protected by the free-quota halt state machine. */
  freeQuotaProtectedModels?: readonly string[];
  /** Extra quota-exhaustion regex sources appended to the built-in patterns. */
  quotaExhaustedPatterns?: readonly string[];
  /** Independent daemon model chain (isolated cooldown pool + daemon-only quota cascade). */
  daemonChain?: readonly string[];
  /** Explicit per-profile priority chains (e.g. orchestrator). */
  profileChains?: Readonly<Record<string, readonly string[]>>;
  /** Profiles whose model selection is strictly confined to `profileChains[profile]` (no coding-pool fallback). */
  isolatedModelChainProfiles?: readonly string[];
  /** Extra fallback models that cascade into the profile chain. */
  extraFallbackModels?: readonly string[] | Readonly<Record<string, readonly string[]>>;
  /** Terminal leaf fallback model (paid tail). */
  leafFallbackModel?: string;
  /** Explicit light models that cascade precisely into the leaf fallback. */
  explicitLightModels?: readonly string[];
  /** Optional orchestrator-head probe-back configuration. */
  probeBack?: ModelPolicyProbeBack;
  /** Optional legacy model alias map (`old-id` -> `new-id`, case-insensitive). */
  modelAliases?: Readonly<Record<string, string>>;
  /** Optional short display labels (`bare-id` -> short label). */
  shortLabels?: Readonly<Record<string, string>>;
  /** Optional agy-cli variant normalization config. */
  agyVariant?: ModelPolicyAgyVariant;
  /** Optional error-rule / web-studio / free mutual-backup configuration for the strategy. */
  errorHandling?: ErrorHandlingConfig;
}

export const DEFAULT_MODEL_POLICY: ModelPolicyConfig = {};

/** Normalize a model spec into a lowercase lookup key (strips `:thinking` suffix). */
export function normalizeModelThinkingKey(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const colonIdx = lower.lastIndexOf(":");
  const body =
    colonIdx > 0 && VALID_THINKING_LEVEL_SET.has(lower.slice(colonIdx + 1))
      ? lower.slice(0, colonIdx)
      : lower;
  const normalized = normalizeLegacyModelId(body)?.toLowerCase() ?? body;
  return normalized || undefined;
}

function lookupThinkingLevel(
  model: string | undefined,
  levels: Readonly<Record<string, WorkerThinkingLevel>>,
): WorkerThinkingLevel | undefined {
  const key = normalizeModelThinkingKey(model);
  if (!key) return undefined;
  const hasProvider = key.includes("/");
  const bareKey = hasProvider ? key.slice(key.lastIndexOf("/") + 1) : key;
  for (const [pattern, level] of Object.entries(levels)) {
    const patternKey = normalizeModelThinkingKey(pattern);
    if (!patternKey) continue;
    if (patternKey === key) return level;
    if (!hasProvider && patternKey.slice(patternKey.lastIndexOf("/") + 1) === bareKey) {
      return level;
    }
  }
  return undefined;
}

/** Resolve the policy default thinking level for a model, falling back to `fallbackLevel`. */
export function resolveModelDefaultThinkingLevel(
  model?: string,
  fallbackLevel: WorkerThinkingLevel = DEFAULT_THINKING_LEVEL,
  levels: Readonly<Record<string, WorkerThinkingLevel>> = MODEL_DEFAULT_THINKING_LEVELS,
): WorkerThinkingLevel {
  return lookupThinkingLevel(model, levels) ?? fallbackLevel;
}

const COOLDOWN_ERROR_CATEGORIES = new Set<ErrorCategory>([
  "RATE_LIMIT",
  "UPSTREAM_5XX",
  "TIMEOUT",
  "MODEL_NOT_FOUND",
  "AUTH",
]);

const AGY_VARIANT_SET = new Set(["xhigh", "high", "medium", "low"]);

/** Return true only for Pi JSON-RPC backend ids (or when backend is omitted by legacy callers). */
export function isPiRpcBackendId(backend?: string): boolean {
  if (backend === undefined) return true;
  const normalized = backend.trim().toLowerCase();
  return normalized === "" || normalized === "pi-rpc" || normalized === "pi";
}

function resolveEnvCooldownMs(): number {
  const raw = process.env.PI_DELEGATION_MODEL_COOLDOWN_MINUTES?.trim();
  if (!raw) return DEFAULT_MODEL_COOLDOWN_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_MODEL_COOLDOWN_MS;
  return Math.round(minutes * 60_000);
}

function resolveEnvQuotaCooldownMs(): number {
  const raw = process.env.PI_DELEGATION_QUOTA_COOLDOWN_MINUTES?.trim();
  if (!raw) return QUOTA_EXHAUSTED_COOLDOWN_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return QUOTA_EXHAUSTED_COOLDOWN_MS;
  return Math.round(minutes * 60_000);
}

/**
 * Apply a configured alias map (`old-id` -> `new-id`, case-insensitive, provider-optional).
 * Returns the trimmed input unchanged when no alias matches.
 */
export function normalizeModelAlias(
  model?: string,
  aliases?: Readonly<Record<string, string>>,
): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (!aliases || Object.keys(aliases).length === 0) return trimmed;
  const colonIdx = trimmed.lastIndexOf(":");
  const suffix =
    colonIdx > 0 && VALID_THINKING_LEVEL_SET.has(trimmed.slice(colonIdx + 1).toLowerCase())
      ? trimmed.slice(colonIdx)
      : "";
  const body = suffix ? trimmed.slice(0, colonIdx) : trimmed;
  const lower = body.toLowerCase();
  const entries = Object.entries(aliases);
  // Exact (provider-qualified) aliases take precedence over bare-id aliases.
  const exact = entries.find(([from]) => from.trim().toLowerCase() === lower);
  if (exact && typeof exact[1] === "string" && exact[1].trim()) {
    return `${exact[1].trim()}${suffix}`;
  }
  for (const [from, to] of entries) {
    const fromLower = from.trim().toLowerCase();
    if (!fromLower || typeof to !== "string" || !to.trim()) continue;
    if (lower === fromLower) return `${to.trim()}${suffix}`;
    // Provider-qualified model: match the bare id portion as well.
    const slashIdx = lower.indexOf("/");
    const bare = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
    const fromSlash = fromLower.indexOf("/");
    const fromBare = fromSlash >= 0 ? fromLower.slice(fromSlash + 1) : fromLower;
    if (!fromLower.includes("/") && bare === fromBare) {
      const prefix = slashIdx >= 0 ? body.slice(0, slashIdx + 1) : "";
      return `${prefix}${to.trim()}${suffix}`;
    }
  }
  return trimmed;
}

/** Identity legacy normalizer retained for API compatibility (aliases are config-driven). */
export function normalizeLegacyModelId(model?: string): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  return trimmed || undefined;
}

export const normalizeModelId = normalizeLegacyModelId;

/**
 * Leaf nodes (`worker` / `read-only` / default) never run `*-web` models: normalize any explicit
 * `-web` model to its paired `-studio` (via `pairs` map or `-web` -> `-studio` suffix convention).
 */
export function normalizeLeafWebModel(
  model: string | undefined,
  profile?: string,
  pairs: Readonly<Record<string, string>> = DEFAULT_WEB_TO_STUDIO_PAIRS,
): string | undefined {
  const normalized = model?.trim();
  if (!normalized) return undefined;
  const isLeaf = !profile || profile === "worker" || profile === "read-only";
  if (!isLeaf) return normalized;
  if (normalized.endsWith("-web")) {
    const studio = resolveWebStudioPair(normalized, pairs, "toStudio");
    if (studio && studio.endsWith("-studio")) return studio;
  }
  return normalized;
}

/**
 * Return true when `model` (with optional `:thinking` suffix) represents a `*-web` model that
 * maps to a paired `*-studio` replacement under `pairs` or the one-way `*-web -> *-studio`
 * naming rule. Used by `ModePolicy.isModelSelectable` to hide web-channel models from leaf roles.
 */
export function hasPairedStudioModel(
  model: string | undefined,
  pairs: Readonly<Record<string, string>> = DEFAULT_WEB_TO_STUDIO_PAIRS,
): boolean {
  const trimmed = model?.trim();
  if (!trimmed) return false;
  const colonIdx = trimmed.lastIndexOf(":");
  const maybeSuffix = colonIdx > 0 ? trimmed.slice(colonIdx + 1).toLowerCase() : "";
  const base =
    maybeSuffix && VALID_THINKING_LEVEL_SET.has(maybeSuffix)
      ? trimmed.slice(0, colonIdx).trim()
      : trimmed;
  if (!base) return false;
  const baseLower = base.toLowerCase();
  for (const [webKey, studioVal] of Object.entries(pairs)) {
    if (webKey.trim().toLowerCase() === baseLower) {
      return typeof studioVal === "string" && studioVal.trim().toLowerCase().endsWith("-studio");
    }
  }
  if (baseLower.endsWith("-web")) {
    const studio = resolveWebStudioPair(baseLower, pairs, "toStudio");
    return Boolean(studio && studio.trim().toLowerCase().endsWith("-studio"));
  }
  return false;
}

/** Format compact display labels for control-plane snapshots. */
export function formatShortModelLabel(
  model: string,
  shortLabels?: Readonly<Record<string, string>>,
): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  const slashIdx = trimmed.indexOf("/");
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  if (shortLabels) {
    const direct = shortLabels[bare] ?? shortLabels[bare.toLowerCase()];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  return bare;
}

function mapThinkingToAgyVariant(level?: WorkerThinkingLevel): "xhigh" | "high" | "medium" | "low" {
  if (!level) return "xhigh";
  const lower = level.toLowerCase();
  if (lower === "max" || lower === "xhigh") return "xhigh";
  if (lower === "high") return "high";
  if (lower === "medium") return "medium";
  return "low";
}

/**
 * Normalize an agy-cli variant model name: strips the `agy/` prefix, parses an optional
 * `:thinking` suffix and expands a configured base model (`baseModel` / `legacyBases`) to
 * `<base>-<xhigh|high|medium|low>`. Unrelated model ids are returned unchanged.
 */
export const normalizeAgyHeliumModel = normalizeAgyVariantModel;

export function normalizeAgyVariantModel(
  rawModel?: string,
  thinkingLevel?: WorkerThinkingLevel,
  options?: ModelPolicyAgyVariant,
): string | undefined {
  if (rawModel === undefined) return undefined;
  const trimmed = rawModel.trim();
  if (!trimmed) return undefined;

  const withoutProvider = trimmed.replace(/^agy\//i, "").trim();
  if (!withoutProvider) return undefined;

  const colonIdx = withoutProvider.lastIndexOf(":");
  const maybeSuffix = colonIdx > 0 ? withoutProvider.slice(colonIdx + 1).trim().toLowerCase() : "";
  const hasThinkingSuffix = Boolean(maybeSuffix && VALID_THINKING_LEVEL_SET.has(maybeSuffix));
  const body = hasThinkingSuffix ? withoutProvider.slice(0, colonIdx).trim() : withoutProvider;
  const effectiveThinking = (hasThinkingSuffix ? maybeSuffix : thinkingLevel) as
    | WorkerThinkingLevel
    | undefined;
  const lowerBody = body.toLowerCase();

  const explicitVariant = lowerBody.match(/^(.*)-(xhigh|high|medium|low)$/);
  if (explicitVariant && AGY_VARIANT_SET.has(explicitVariant[2]!)) {
    const base = explicitVariant[1]!;
    return `${base}-${explicitVariant[2]}`;
  }

  const baseModel = options?.baseModel?.trim().toLowerCase();
  const legacyBases = (options?.legacyBases ?? []).map((entry) => entry.trim().toLowerCase());
  const matchedBase = baseModel && lowerBody === baseModel;
  const matchedLegacy = legacyBases.includes(lowerBody);
  if (matchedBase || matchedLegacy) {
    const canonicalBase = baseModel ?? lowerBody;
    return `${canonicalBase}-${mapThinkingToAgyVariant(effectiveThinking)}`;
  }
  return withoutProvider;
}

function bareModelId(fullOrBare: string): string {
  const idx = fullOrBare.indexOf("/");
  return idx >= 0 ? fullOrBare.slice(idx + 1) : fullOrBare;
}

/**
 * Pure predicate: true when `model` is one of the configured free quota-protected models.
 * Accepts full provider-qualified ids or bare ids (case-insensitive, optional `:thinking` suffix).
 */
export function isFreeQuotaProtectedModel(
  model?: string,
  protectedModels: readonly string[] = FREE_QUOTA_PROTECTED_MODELS,
): boolean {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  const bare = bareModelId(trimmed).toLowerCase().replace(/:[a-z0-9_-]+$/, "");
  if (!bare) return false;
  return protectedModels.some((entry) => bareModelId(entry).toLowerCase() === bare);
}

function applyNormalizer(
  model: string | undefined,
  normalizer?: (model?: string) => string | undefined,
): string | undefined {
  if (model === undefined) return undefined;
  const normalized = normalizer ? normalizer(model) : model;
  if (normalized === undefined) return undefined;
  const trimmed = normalized.trim();
  return trimmed || undefined;
}

function normalizeModelKey(
  model: string,
  normalizer?: (model?: string) => string | undefined,
): string {
  return (applyNormalizer(model, normalizer) ?? model.trim()).toLowerCase();
}

/**
 * Resident-daemon cooldowns live in a separate namespace. Business profiles must never see a
 * daemon-borrowed model as cooled down (and vice versa).
 */
function cooldownKeyFor(model: string, profile?: string): string {
  const base = normalizeModelKey(model);
  return profile?.trim().toLowerCase() === "daemon" ? `daemon\u0000${base}` : base;
}

export function modelsMatch(
  candidate: string | undefined,
  target: string | undefined,
  normalizer: (model?: string) => string | undefined = normalizeLegacyModelId,
): boolean {
  if (!candidate?.trim() || !target?.trim()) return false;
  const a = normalizeModelKey(candidate, normalizer);
  const b = normalizeModelKey(target, normalizer);
  if (a === b) return true;
  const aHasProvider = a.includes("/");
  const bHasProvider = b.includes("/");
  if (aHasProvider && bHasProvider) return false;
  return bareModelId(a) === bareModelId(b);
}

function dedupeModels(
  models: readonly string[],
  normalizer?: (model?: string) => string | undefined,
): string[] {
  const result: string[] = [];
  for (const raw of models) {
    const normalized = applyNormalizer(raw, normalizer);
    if (!normalized) continue;
    if (!result.some((existing) => modelsMatch(existing, normalized, normalizer))) {
      result.push(normalized);
    }
  }
  return result;
}

export function findCatalogEntry(
  catalog: readonly ModelCatalogEntry[] | undefined,
  target: string | undefined,
  normalizer: (model?: string) => string | undefined = normalizeLegacyModelId,
): ModelCatalogEntry | undefined {
  if (!catalog?.length || !target?.trim()) return undefined;
  const rawQuery = target.trim();
  const normalizedQuery = applyNormalizer(rawQuery, normalizer) ?? rawQuery;
  const search = (q: string): ModelCatalogEntry | undefined => {
    const lower = q.toLowerCase();
    const exactFull = catalog.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
    if (exactFull) return exactFull;
    if (!lower.includes("/")) {
      return catalog.find((m) => m.id.toLowerCase() === lower);
    }
    return undefined;
  };
  return search(normalizedQuery) ?? (normalizedQuery !== rawQuery ? search(rawQuery) : undefined);
}

function normalizeThinkingLevel(raw: unknown): WorkerThinkingLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_THINKING_LEVEL_SET.has(lower) ? (lower as WorkerThinkingLevel) : undefined;
}

function sortUniqueThinkingLevels(levels: Iterable<WorkerThinkingLevel>): WorkerThinkingLevel[] {
  const present = new Set(levels);
  return THINKING_LEVEL_ORDER.filter((level) => present.has(level));
}

/**
 * Extract supported thinking levels from model metadata, aligning with
 * `@earendil-works/pi-ai` sparse `thinkingLevelMap` override semantics.
 */
export function extractSupportedThinkingLevels(
  modelMeta?: Partial<ModelCatalogEntry>,
): { levels: WorkerThinkingLevel[]; allowOff: boolean } | undefined {
  if (!modelMeta) return undefined;
  if (modelMeta.reasoning === false) {
    return { levels: ["off"], allowOff: true };
  }

  const fromArray = (rawList: readonly string[]): { levels: WorkerThinkingLevel[]; allowOff: boolean } => {
    const parsed: WorkerThinkingLevel[] = [];
    for (const item of rawList) {
      const normalized = normalizeThinkingLevel(item);
      if (normalized) parsed.push(normalized);
    }
    const sorted = sortUniqueThinkingLevels(parsed);
    if (sorted.length === 0) return { levels: ["off"], allowOff: true };
    return { levels: sorted, allowOff: true };
  };

  if (Array.isArray(modelMeta.supportedThinkingLevels)) {
    return fromArray(modelMeta.supportedThinkingLevels);
  }
  if (Array.isArray(modelMeta.thinkingLevels)) {
    return fromArray(modelMeta.thinkingLevels);
  }
  if (modelMeta.thinkingLevelMap && typeof modelMeta.thinkingLevelMap === "object") {
    const normalizedMap = new Map<WorkerThinkingLevel, string | null | undefined>();
    for (const [key, value] of Object.entries(modelMeta.thinkingLevelMap)) {
      const level = normalizeThinkingLevel(key);
      if (level) normalizedMap.set(level, value);
    }

    const isDisabled = (value: string | null | undefined): boolean =>
      value === null || (typeof value === "string" && value.trim().length === 0);
    const isExplicitlyEnabled = (value: string | null | undefined): boolean =>
      value !== undefined && value !== null && (typeof value !== "string" || value.trim().length > 0);

    const parsed: WorkerThinkingLevel[] = [];
    for (const level of THINKING_LEVEL_ORDER) {
      const mapped = normalizedMap.get(level);
      if (level === "xhigh" || level === "max") {
        if (isExplicitlyEnabled(mapped)) parsed.push(level);
      } else if (!isDisabled(mapped)) {
        parsed.push(level);
      }
    }
    const offRemoved = isDisabled(normalizedMap.get("off"));
    if (parsed.length === 0) return { levels: ["off"], allowOff: true };
    return { levels: parsed, allowOff: !offRemoved };
  }
  return undefined;
}

/**
 * Clamp `requested` thinking level to the highest level supported by model metadata
 * or runtime available levels. Strictly scoped to `pi-rpc`.
 */
export function clampThinkingLevelForModel(
  requested: WorkerThinkingLevel,
  modelMeta?: Partial<ModelCatalogEntry>,
  runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
  backend?: string,
  defaultLevel: WorkerThinkingLevel = DEFAULT_THINKING_LEVEL,
): WorkerThinkingLevel {
  if (!isPiRpcBackendId(backend)) return requested;
  const desired = normalizeThinkingLevel(requested) ?? defaultLevel;

  const metaSpec = extractSupportedThinkingLevels(modelMeta);
  let supported: WorkerThinkingLevel[] | undefined;
  let allowOff = true;

  if (metaSpec) {
    supported = metaSpec.levels;
    allowOff = metaSpec.allowOff;
  } else if (runtimeAvailableLevels && runtimeAvailableLevels.length > 0) {
    const parsed: WorkerThinkingLevel[] = [];
    for (const item of runtimeAvailableLevels) {
      const normalized = normalizeThinkingLevel(item);
      if (normalized) parsed.push(normalized);
    }
    if (parsed.length > 0) {
      supported = sortUniqueThinkingLevels(parsed);
    }
  }

  if (!supported || supported.length === 0) {
    return desired;
  }
  if (desired === "off" && allowOff) {
    return "off";
  }
  if (supported.includes(desired)) {
    return desired;
  }

  const desiredIdx = THINKING_LEVEL_ORDER.indexOf(desired);
  for (let i = supported.length - 1; i >= 0; i -= 1) {
    const candidate = supported[i]!;
    if (THINKING_LEVEL_ORDER.indexOf(candidate) <= desiredIdx) {
      return candidate;
    }
  }
  return supported[0]!;
}

const HTTP_CODE_PATTERNS: readonly RegExp[] = [
  /\bhttp(?:\/[\d.]+)?\s*[:=]?\s*([45]\d{2})(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)\b/gi,
  /\bstatus(?:[\s_]+code|code)?\s*[:=]\s*([45]\d{2})(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)\b/gi,
  /\bstatus(?:[\s_]+code|code)?\s+([45]\d{2})(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)\b/gi,
  /"status(?:_?code)?"\s*:\s*([45]\d{2})\b/gi,
  /(?:"(?:error_?)?code"|\b(?:error_?)?code)\s*[:=]\s*([45]\d{2})(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)\b/gi,
  /(?:返回|状态码|错误码|returned|status\s+code|error\s+code)\s*[:：=]?\s*([45]\d{2})\b/gi,
  /(?:\bapi\s*error|\bgateway(?:\s*error)?|\bupstream(?:\s*error)?)\s*[:(\s]\s*([45]\d{2})\b/gi,
  /\b(400|401|402|403|404|408|409|413|422|425|429|500|502|503|504|507|508|52[0-9])\b(?=\s+(?:bad\s+request|unauthorized|payment\s+required|forbidden|not\s+found|request\s+timeout|timeout|conflict|payload\s+too\s+large|unprocessable|too\s+early|too\s+many\s+requests|rate\s+limit|internal\s+server|bad\s+gateway|service\s+unavailable|gateway\s+timeout|origin|cloudflare|web\s+server|connection\s+timed\s+out|a\s+timeout\s+occurred|ssl|site|error|failed))/gi,
  // Bare status code followed by a colon + JSON/text payload, e.g. `502: {"message":"..."}`.
  /(?:^|[\s"'(\[])([45]\d{2})\s*:\s*(?:\{|"|bad\s+gateway|internal\s+server|service\s+unavailable|gateway\s+timeout)/gim,
  // Retry exhaustion summaries, e.g. `Retry failed after 3 attempts: 502 ...`.
  /\bretry\s+failed\s+after\s+\d+\s+attempts?\s*:\s*([45]\d{2})\b/gi,
];

/** Extract explicit gateway / HTTP 4xx/5xx status codes from an error message. */
export function extractGatewayHttpStatusCodes(errorMessage: string): number[] {
  const text = errorMessage.trim();
  if (!text) return [];
  const found: number[] = [];
  const seen = new Set<number>();
  for (const pattern of HTTP_CODE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const code = Number(match[1]);
      if (Number.isInteger(code) && code >= 400 && code <= 599 && !seen.has(code)) {
        seen.add(code);
        found.push(code);
      }
    }
  }
  return found;
}

const THINKING_UNSUPPORTED_DETAIL_PATTERNS: readonly RegExp[] = [
  /\bthinking[\s_-]*(?:level|budget|mode|effort)\b/i,
  /\breasoning[\s_-]*(?:effort|level|budget|mode)\b/i,
  /\bunsupported\s+thinking\b/i,
  /\bthinking\b.{0,48}\b(?:not\s+supported|unsupported|not\s+allowed|invalid|disallowed|does\s+not\s+support|unknown|unrecognized)\b/i,
  /\b(?:not\s+supported|unsupported|invalid|disallowed|does\s+not\s+support|unknown|unrecognized)\b.{0,48}\bthinking\b/i,
  /\breasoning\b.{0,48}\b(?:not\s+supported|unsupported|not\s+allowed|invalid|disallowed|does\s+not\s+support)\b/i,
  /\blevel\s+["']?(?:off|minimal|low|medium|high|xhigh|max)["']?\s+(?:is\s+)?(?:not\s+supported|unsupported|not\s+allowed|invalid)\b/i,
  // Measured upstream shape: level "xhigh" not supported, valid levels: high
  /\blevel\s+["']?[\w.-]+["']?\s+(?:is\s+)?(?:not\s+supported|unsupported|invalid)\b/i,
  /\bvalid\s+levels?\s*:/i,
];

/** Return true when `errorMessage` is an HTTP 400 specifically rejecting thinking level / budget / reasoning effort. */
const TRANSIENT_UPSTREAM_STREAM_PATTERNS: readonly RegExp[] = [
  /\bread\s+upstream\s+stream\s*[:：]\s*unexpected\s+EOF\b/i,
  /\bBad\s+Gateway\b/i,
  /\bInternal\s+server\s+error\s*[:：]\s*EOF\b/i,
  /\bhost_call_failed\b[^\n]{0,160}\bEOF\b/i,
  /\bProtected\s+request\s+network\s+error\b/i,
  /\bunexpected\s+EOF\b/i,
  /\bHTTP\s+50[234]\b/i,
];

const LOCAL_TRANSPORT_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\bfetch\s+failed\b/i,
  /\bECONNRESET\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\bEPIPE\b/i,
  /\bUND_ERR_[A-Z_]+\b/i,
  /\bsocket\s+hang\s+up\b/i,
  /\bterminated\b/i,
  /\bstream\s+disconnected\s+before\s+completion\b/i,
  /\bended\s+without\b/i,
  /\bThe\s+operation\s+was\s+aborted\b/i,
];

export function isTransientUpstreamStreamError(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  if (LOCAL_TRANSPORT_EXCLUSION_PATTERNS.some((p) => p.test(text))) return false;
  return TRANSIENT_UPSTREAM_STREAM_PATTERNS.some((p) => p.test(text));
}

export function isThinkingUnsupportedHttp400(errorMessage: string): boolean {
  const text = errorMessage.trim();
  if (!text) return false;
  const codes = extractGatewayHttpStatusCodes(text);
  const has400 =
    codes.includes(400) ||
    /\b400\b(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)/.test(text);
  if (!has400) return false;
  return THINKING_UNSUPPORTED_DETAIL_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * When `pi-rpc` returns HTTP 400 explicitly stating thinking level / budget / reasoning effort
 * is unsupported, step down one level along `max -> xhigh -> high -> medium -> low -> minimal -> off`.
 */
export function resolveThinkingDowngradeOnError(
  errorMessage: string,
  currentLevel: WorkerThinkingLevel | undefined,
  _model?: string,
  backend?: string,
): WorkerThinkingLevel | undefined {
  if (!isPiRpcBackendId(backend)) return undefined;
  const normalizedCurrent = normalizeThinkingLevel(currentLevel);
  if (!normalizedCurrent) return undefined;
  const idx = THINKING_LEVEL_ORDER.indexOf(normalizedCurrent);
  if (idx <= 0) return undefined;
  if (!isThinkingUnsupportedHttp400(errorMessage)) return undefined;
  return THINKING_LEVEL_ORDER[idx - 1];
}

export const QUOTA_OR_BILLING_EXHAUSTED_PATTERNS: readonly RegExp[] = [
  // --- HTTP 402 / payment required (strict status-code context only; a bare 402 number is not enough) ---
  /\b(?:http(?:\/[\d.]+)?|status(?:[\s_]+code|code)?|(?:error_?)?code)\s*[:\/=]?\s*402\b(?!\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\b)/i,
  /(?:返回|状态码|错误码|returned|status\s+code|error\s+code)\s*[:：=]?\s*402\b/i,
  /\bpayment\s+required\b/i,
  // --- quota exhaustion (status verb required; a bare "quota" word is not enough) ---
  /\bquota[\s_-]*(?:exceeded|exhausted|depleted|reached|limit|insufficient)\b/i,
  /\bexceeded\s+(?:your\s+)?(?:current\s+)?quota\b/i,
  /\binsufficient[\s_-]*quota\b/i,
  /\bout\s+of\s+quota\b/i,
  /\bno\s+(?:remaining\s+)?quota\b/i,
  /\bresource[\s_-]*exhausted\b/i,
  /\bdaily[\s_-]*limit\b/i,
  // --- rate limit (status verb required) ---
  /\brate[\s_-]*limit[\s_-]*(?:exceeded|reached|exhausted)\b/i,
  /\b(?:exceeded|hit|reached)\s+(?:the\s+|your\s+)?rate[\s_-]*limit\b/i,
  // --- free tier/quota (status verb required) ---
  /\bfree[\s_-]*(?:tier|quota)[\s_-]*(?:exceeded|exhausted|depleted|limit|reached|ended|expired|used\s+up)\b/i,
  /\b(?:exceeded|exhausted|reached)\s+(?:your\s+)?free[\s_-]*(?:tier|quota)\b/i,
  // --- billing / budget / balance ---
  /\bout\s+of\s+budget\b/i,
  /\bmonthly[\s_-]*(?:usage[\s_-]*)?limit\b/i,
  /\bbilling[\s_-]*(?:hard[\s_-]*)?limit\b/i,
  /\bcredit\s+balance\s+(?:is\s+)?(?:too\s+low|exhausted|depleted|insufficient|zero|empty)\b/i,
  /\binsufficient[\s_-]*(?:balance|credits?|funds?)\b/i,
  /\bbalance[\s_-]*(?:exhausted|depleted|insufficient|exceeded)\b/i,
  /\bout\s+of\s+(?:balance|credits?)\b/i,
  /\bcredits?\s+(?:exhausted|depleted|used\s+up)\b/i,
  /\b(?:usage|quota)\s+(?:limit\s+)?(?:reached|exhausted)\b/i,
  // --- Bilingual (Chinese + English) exhaustion phrases (no bare 额度|配额|quota) ---
  /(?:免费)?(?:额度|配额|次数).{0,10}(?:用尽|耗尽|用完|已用完|不足|超限|达到上限|上限|已满|不够|为\s*0|归零)/,
  /(?:用尽|耗尽|用完|不足|超限|无剩余).{0,6}(?:免费)?(?:额度|配额|次数)/,
  /余额不足/,
  /(?:free\s+)?(?:allowance|requests?|tokens?|limit).{0,12}(?:exhausted|depleted|used\s+up|exceeded|reached|zero)/i,
  /(?:insufficient|no\s+remaining)\s+(?:free\s+)?(?:allowance|balance|credits?|funds?|quota)/i,
];

/** Compile extra quota-exhaustion regex sources safely (invalid or oversized patterns ignored). */
export function compileQuotaExhaustedPatterns(sources?: readonly string[]): RegExp[] {
  if (!sources?.length) return [];
  const compiled: RegExp[] = [];
  for (const source of sources) {
    if (typeof source !== "string") continue;
    const trimmed = source.trim();
    if (!trimmed || trimmed.length > 240) continue;
    try {
      compiled.push(new RegExp(trimmed, "i"));
    } catch {
      // Ignore invalid regex sources rather than breaking quota protection.
    }
  }
  return compiled;
}

/** Pure predicate: true when the error text reports quota / free-tier / billing exhaustion. */
export function isQuotaOrBillingExhaustedError(
  errorMessage: string,
  extraPatterns?: readonly RegExp[],
): boolean {
  if (typeof errorMessage !== "string") return false;
  const text = errorMessage.trim();
  if (!text) return false;
  const patterns = extraPatterns?.length
    ? [...QUOTA_OR_BILLING_EXHAUSTED_PATTERNS, ...extraPatterns]
    : QUOTA_OR_BILLING_EXHAUSTED_PATTERNS;
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

const AUTH_OR_BAN_PATTERNS: readonly RegExp[] = [
  /\bunauthorized\b/i,
  /\bforbidden\b/i,
  /\bunauthenticated\b/i,
  /\binvalid[\s_-]*api[\s_-]*key\b/i,
  /\baccount[\s_-]*(?:is\s+|has\s+been\s+)?suspended\b/i,
  /\bbanned\b/i,
  /\btoken[\s_-]*expired\b/i,
  /\bexpired[\s_-]*token\b/i,
  /\binvalid[\s_-]*credentials?\b/i,
  /\bauthentication\s+failed\b/i,
];

const MODEL_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /\bmodel[\s_-]*not[\s_-]*found\b/i,
  /\bdoes\s+not\s+exist\b/i,
  /\bunknown[\s_-]*model\b/i,
  /\bno\s+such\s+model\b/i,
];

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bcontext[\s_-]*length(?:[\s_-]*exceeded)?\b/i,
  /\bmaximum[\s_-]*context\b/i,
  /\bcontext[\s_-]*window\b/i,
  /\bprompt\s+is\s+too\s+long\b/i,
  /\btoo\s+many\s+tokens\b/i,
  /\bexceeds\s+(?:the\s+)?maximum\s+(?:number\s+of\s+)?tokens\b/i,
  /\brequest\s+too\s+large\b/i,
];

/**
 * Decide whether a `pi-rpc` gateway/HTTP error should retry in-place on the current model
 * before counting toward model cooldown or falling back.
 *
 * Free-model quota protection (checked first): when `model` is a free quota-protected model
 * and the error reports quota/billing exhaustion (no HTTP status code required), retry in place
 * once after `FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS` (5000ms by default); once that budget is spent
 * return `undefined` so the bridge can halt & suspend via `shouldSuppressAutoFallbackOnError`.
 *
 * Otherwise strictly skips:
 * - non-`pi-rpc` backends
 * - quota/billing exhaustion, auth/ban (401/403), model not found (404), context overflow, thinking-level 400
 * - local transport / stream-guard network errors lacking an explicit HTTP status code
 */
export function resolveInPlaceRetryOnError(
  errorMessage: string,
  attempt: number,
  model: string | undefined,
  _profile?: string,
  backend?: string,
  options?: {
    maxRetries?: number;
    retryDelaysMs?: readonly number[];
    freeQuotaMaxRetries?: number;
    freeQuotaRetryDelayMs?: number;
    freeQuotaProtectedModels?: readonly string[];
    quotaExhaustedPatterns?: readonly RegExp[];
    errorHandling?: ErrorHandlingConfig;
  },
): InPlaceRetryDecision | undefined {
  if (!isPiRpcBackendId(backend)) return undefined;
  if (!Number.isFinite(attempt) || attempt < 0) return undefined;

  const text = errorMessage.trim();
  if (!text) return undefined;

  const protectedList = options?.freeQuotaProtectedModels;
  const quotaPatterns = options?.quotaExhaustedPatterns;
  // Step 1a: free-model quota exhaustion dedicated state machine (only for status-less quota text
  // when not matched by the explicit HTTP 429/402 rule path).
  const earlyCodes = extractGatewayHttpStatusCodes(text);
  // Explicit HTTP status codes (e.g. 502 with rate-limit JSON, 429/402) go through HTTP/rule retries;
  // Step 1a 5s x 1 only applies to status-less quota exhaustion text.
  const explicit429Or402 = earlyCodes.includes(429) || earlyCodes.includes(402);
  const early5xx = earlyCodes.some((c) => c >= 500 && c <= 599);
  if (
    !explicit429Or402 &&
    !early5xx &&
    isFreeQuotaProtectedModel(model, protectedList) &&
    isQuotaOrBillingExhaustedError(text, quotaPatterns)
  ) {
    const freeMaxRetries =
      typeof options?.freeQuotaMaxRetries === "number" && Number.isFinite(options.freeQuotaMaxRetries)
        ? Math.max(0, Math.floor(options.freeQuotaMaxRetries))
        : FREE_QUOTA_IN_PLACE_MAX_RETRIES;
    if (freeMaxRetries <= 0) return undefined;
    const freeRetryDelayMs =
      typeof options?.freeQuotaRetryDelayMs === "number" &&
      Number.isFinite(options.freeQuotaRetryDelayMs) &&
      options.freeQuotaRetryDelayMs >= 0
        ? Math.round(options.freeQuotaRetryDelayMs)
        : FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS;
    if (attempt >= 1 && attempt <= freeMaxRetries) {
      return {
        delayMs: freeRetryDelayMs,
        maxRetries: freeMaxRetries,
        reason: "free_model_quota_retry",
      };
    }
    return undefined;
  }

  const ruleForBudget = testErrorAgainstRules(
    text,
    options?.errorHandling ?? DEFAULT_ERROR_HANDLING_CONFIG,
    { model, profile: _profile },
  );
  const quotaRulePath =
    isFreeQuotaProtectedModel(model, protectedList) &&
    ruleForBudget?.rule.id === "rate-limit-or-quota-429";
  const configuredMax =
    typeof options?.maxRetries === "number" && Number.isFinite(options.maxRetries)
      ? Math.max(0, Math.floor(options.maxRetries))
      : undefined;
  const maxRetries = quotaRulePath
    ? (ruleForBudget?.delaysSec.length ?? configuredMax ?? DEFAULT_IN_PLACE_MAX_RETRIES)
    : (configuredMax ??
        (ruleForBudget && ruleForBudget.delaysSec.length > 0
          ? ruleForBudget.delaysSec.length
          : DEFAULT_IN_PLACE_MAX_RETRIES));
  if (maxRetries <= 0) return undefined;
  if (attempt > maxRetries) {
    return undefined;
  }

  const statusCodes = earlyCodes;
  const transientStream = isTransientUpstreamStreamError(text);
  const ruleMatch = ruleForBudget;
  // Exclusion 0: quota / billing exhaustion (except explicit 429/402 rule path or 5xx gateway error wrapping rate-limit text).
  const has5xx = statusCodes.some((c) => c >= 500 && c <= 599);
  if (!quotaRulePath && !has5xx && isQuotaOrBillingExhaustedError(text, quotaPatterns)) {
    return undefined;
  }
  if (statusCodes.length === 0 && !transientStream && !quotaRulePath) {
    return undefined;
  }

  // Exclusion 5: thinking-level unsupported 400 belongs to resolveThinkingDowngradeOnError.
  if (isThinkingUnsupportedHttp400(text) || ruleMatch?.rule.action === "downgrade_thinking") {
    return undefined;
  }
  // Exclusion 1: explicit HTTP 402 outside the quota rule path.
  if (!quotaRulePath && statusCodes.includes(402)) {
    return undefined;
  }
  // Exclusion 2: account ban / auth failure (401, 403).
  if (
    statusCodes.includes(401) ||
    statusCodes.includes(403) ||
    AUTH_OR_BAN_PATTERNS.some((p) => p.test(text))
  ) {
    return undefined;
  }
  // Exclusion 3: model not found (404).
  if (statusCodes.includes(404) || MODEL_NOT_FOUND_PATTERNS.some((p) => p.test(text))) {
    return undefined;
  }
  // Exclusion 4: context length overflow.
  if (CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(text))) {
    return undefined;
  }

  const ruleDelays = ruleMatch?.delaysSec.map((sec) => Math.max(0, Math.round(sec * 1000))) ?? [];
  const sanitizedDelays = options?.retryDelaysMs
    ? options.retryDelaysMs
        .filter((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)
        .map((d) => Math.round(d))
    : [];
  const delays = quotaRulePath && ruleDelays.length > 0
    ? ruleDelays
    : options?.retryDelaysMs !== undefined && sanitizedDelays.length > 0
      ? sanitizedDelays
      : ruleDelays.length > 0
        ? ruleDelays
        : [...DEFAULT_IN_PLACE_RETRY_DELAYS_MS];

  const idx = Math.max(0, Math.floor(attempt) - 1);
  let delayMs: number;
  if (idx < delays.length) {
    delayMs = delays[idx]!;
  } else {
    const last = delays[delays.length - 1] ?? 0;
    const overflow = idx - (delays.length - 1);
    delayMs = Math.min(Math.max(0, Math.round(last * Math.pow(2, overflow))), 3_600_000);
  }

  return {
    delayMs,
    maxRetries,
    reason: quotaRulePath
      ? "rate_limit_or_quota_429"
      : statusCodes.length > 0
        ? `gateway_http_${statusCodes[0]}`
        : "transient_upstream_stream",
  };
}

/**
 * Pure predicate: decide whether automatic model fallback must be suppressed for `model` on the
 * given error. Only configured free quota-protected models with quota/billing exhaustion are
 * suppressed; the daemon profile keeps an independent chain exception where a protected model
 * inside `daemonChain` may cascade to the next daemon-chain model instead of halting.
 */
export function resolveAutoFallbackSuppressionOnError(
  errorMessage: string,
  model: string | undefined,
  classified: ClassifiedError,
  context: ModelPriorityContext = {},
): AutoFallbackSuppressionDecision | undefined {
  if (!isPiRpcBackendId(context.backend)) return undefined;
  if (!isFreeQuotaProtectedModel(model, context.freeQuotaProtectedModels)) return undefined;
  const extraPatterns = compileQuotaExhaustedPatterns(context.quotaExhaustedPatterns);
  // Daemon-only cascade: after the 5s in-place retry, a free-quota protected model that is part
  // of the daemon chain is allowed to fall through to the next daemon-chain model.
  if (
    context.profile?.trim().toLowerCase() === "daemon" &&
    (context.daemonChain ?? []).some((entry) => modelsMatch(model, entry))
  ) {
    return undefined;
  }
  const combinedText = [
    errorMessage,
    classified?.message,
    classified?.raw,
    classified?.summary,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n");
  if (!isQuotaOrBillingExhaustedError(combinedText, extraPatterns)) return undefined;
  // `quota_fallback` free mutual backup: while another healthy free model is available,
  // do not halt — let normal fallback switch onto that free model. Halt only when the
  // free pool is exhausted (i.e. about to cross into the paid fallback model).
  const otherHealthyFree = (context.healthyFreeModels ?? []).find(
    (free) => !modelsMatch(free, model),
  );
  if (otherHealthyFree) return undefined;
  const reasonSource = (classified?.message ?? errorMessage ?? "").trim();
  return {
    suppress: true,
    marker: QUOTA_EXHAUSTED_HALT_MARKER,
    reason: `free_model_quota_exhausted: ${reasonSource.slice(0, 160)}`,
    skipCooldown: true,
  };
}

export function shouldTriggerModelCooldown(classified: ClassifiedError): boolean {
  if (COOLDOWN_ERROR_CATEGORIES.has(classified.category)) return true;
  if (classified.category === "CONTEXT_OVERFLOW") return false;
  return /\b(?:http|5\d\d|429|provider|model|upstream|api|network|fetch)\b/i.test(
    classified.message,
  );
}

export interface DelegationModelStrategyOptions {
  /** Pure JSON data-driven scheduling policy. */
  modelPolicy?: ModelPolicyConfig;
  preferredModel?: string;
  fallbackModel?: string;
  profileChains?: Record<string, readonly string[]>;
  isolatedModelChainProfiles?: readonly string[];
  defaultChain?: readonly string[];
  extraFallbackModels?: readonly string[] | Record<string, readonly string[]>;
  defaultThinkingLevel?: WorkerThinkingLevel;
  cooldownMs?: number;
  now?: () => number;
  maxRetries?: number;
  maxInPlaceRetries?: number;
  retryDelaysMs?: readonly number[];
  inPlaceRetryDelaysMs?: readonly number[];
  freeQuotaMaxRetries?: number;
  freeQuotaRetryDelayMs?: number;
  freeQuotaProtectedModels?: readonly string[];
  quotaExhaustedPatterns?: readonly string[];
  modelDefaultThinkingLevels?: Readonly<Record<string, WorkerThinkingLevel>>;
  defaultThinkingByModel?: Readonly<Record<string, WorkerThinkingLevel>>;
  maxThinkingByModel?: Readonly<Record<string, WorkerThinkingLevel>>;
  heavySlots?: readonly ModelPolicyHeavySlot[];
  errorHandling?: ErrorHandlingConfig;
  cooldownRetryCyclesBeforeFallback?: number;
  retryCycleCooldownMs?: number;
  leafFallbackModel?: string;
  daemonChain?: readonly string[];
  probeBack?: ModelPolicyProbeBack;
}

/**
 * Policy-owned model strategy implementing Delegation Mode's data-driven scheduling:
 * primary/heavy-slot/rotation-pool/overflow selection, tiered priority chains, independent
 * cascading cooldown & auto-recovery, thinking clamping/400 downgrade, gateway-HTTP in-place
 * retry gating, multi-round transient retry cycles and free-quota halt protection.
 */
export class DelegationModelStrategy implements ModelStrategyProvider {
  evaluateTurnSettlement?: (context: TurnSettlementContextLike) => TurnSettlementDecisionLike;
  evaluateErrorRouting?: (context: ErrorRoutingContextLike) => ErrorRoutingDecisionLike;
  readonly preferredModel: string;
  readonly fallbackModel: string;
  readonly cooldownMs: number;
  readonly quotaCooldownMs: number;
  readonly normalizeModelId: (model?: string) => string | undefined;
  readonly formatShortModelLabel: (model: string) => string;

  private readonly now: () => number;
  private readonly hasLegacyOverride: boolean;
  private readonly defaultThinkingLevel: WorkerThinkingLevel;
  private readonly maxInPlaceRetries: number;
  private readonly hasExplicitMaxInPlaceRetries: boolean;
  private readonly inPlaceRetryDelaysMs: readonly number[];
  private readonly hasExplicitInPlaceRetryDelays: boolean;
  private readonly freeQuotaMaxRetries: number;
  private readonly freeQuotaRetryDelayMs: number;
  private readonly modelPolicy: ModelPolicyConfig;
  private readonly modelDefaultThinkingLevels: Readonly<Record<string, WorkerThinkingLevel>>;
  private readonly maxThinkingByModel: Readonly<Record<string, WorkerThinkingLevel>>;
  private readonly freeQuotaProtectedModels: readonly string[];
  private errorHandling: ErrorHandlingConfig;
  private readonly quotaExhaustedPatterns: readonly RegExp[];
  private readonly quotaExhaustedPatternSources: readonly string[];
  private readonly extraFallbackModels: readonly string[] | Record<string, readonly string[]>;
  private readonly profileChains = new Map<string, string[]>();
  private readonly baselineProfileChains = new Map<string, string[]>();
  private readonly workerFallbackOverrides = new Map<string, string[]>();
  private readonly profileFallbackOverrides = new Set<string>();
  private readonly defaultChain: string[];
  private readonly legacyFallbackChain: string[];
  private readonly daemonChain: string[];
  private readonly leafFallbackModel: string;
  private readonly primaryModel: string;
  private fallbackChain: string[];
  private readonly baselineFallbackChain: string[];
  private readonly heavySlot?: {
    model: string;
    maxConcurrent: number;
    defaultThinkingLevel: WorkerThinkingLevel;
  };
  private readonly heavySlots: Array<{
    model: string;
    maxConcurrent: number;
    defaultThinkingLevel: WorkerThinkingLevel;
  }>;
  private readonly rotationPools: Array<{
    id: string;
    models: string[];
    maxConcurrent: number;
  }>;
  private readonly overflow?: {
    primaryOverflowThreshold: number;
    overflowModels: string[];
    recommendedBackends: string[];
  };
  private readonly probeBack?: {
    profile: string;
    model: string;
    cooldownMs: number;
    observationMs: number;
    reason: string;
  };
  private readonly cooldownRetryCyclesBeforeFallback: number;
  private readonly retryCycleCooldownMs: number;
  private readonly isolatedModelChainProfiles: Set<string>;
  private readonly rotationCursors = new Map<string, number>();
  private readonly retryCycles = new Map<string, number>();
  private readonly activeCountsByModel = new Map<string, number>();
  private readonly activeTotalByProfile = new Map<string, number>();
  private readonly cooldowns = new Map<string, ModelCooldownEntry>();
  private readonly observationWindows = new Map<string, number>();
  private readonly activeStudioHoldModels = new Map<string, string>();
  private externalStudioHoldProvider?: () =>
    | {
        active?: boolean;
        remainingMs: number;
        studioModel?: string;
        preferredWebModel?: string;
      }
    | undefined;
  private readonly lastTemporaryModels = new Map<string, string>();
  private localPaused = false;

  constructor(options: DelegationModelStrategyOptions = {}) {
    const policy: ModelPolicyConfig = { ...(options.modelPolicy ?? {}) };
    if (options.freeQuotaProtectedModels) policy.freeQuotaProtectedModels = options.freeQuotaProtectedModels;
    if (options.quotaExhaustedPatterns) policy.quotaExhaustedPatterns = options.quotaExhaustedPatterns;
    policy.modelDefaultThinkingLevels = {
      ...(policy.modelDefaultThinkingLevels ?? {}),
      ...(policy.defaultThinkingByModel ?? {}),
      ...(options.defaultThinkingByModel ?? {}),
      ...(options.modelDefaultThinkingLevels ?? {}),
    };
    policy.maxThinkingByModel = {
      ...(policy.maxThinkingByModel ?? {}),
      ...(options.maxThinkingByModel ?? {}),
    };
    if (options.heavySlots) policy.heavySlots = options.heavySlots;
    if (options.cooldownRetryCyclesBeforeFallback !== undefined) {
      policy.cooldownRetryCyclesBeforeFallback = options.cooldownRetryCyclesBeforeFallback;
    }
    if (options.retryCycleCooldownMs !== undefined) policy.retryCycleCooldownMs = options.retryCycleCooldownMs;
    if (options.leafFallbackModel !== undefined) policy.leafFallbackModel = options.leafFallbackModel;
    if (options.daemonChain !== undefined) policy.daemonChain = options.daemonChain;
    if (options.probeBack !== undefined) policy.probeBack = options.probeBack;
    this.modelPolicy = policy;

    this.defaultThinkingLevel = options.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL;
    const rawMaxRetries = options.maxRetries ?? options.maxInPlaceRetries ?? policy.maxInPlaceRetries;
    this.hasExplicitMaxInPlaceRetries = typeof rawMaxRetries === "number" && Number.isFinite(rawMaxRetries);
    this.maxInPlaceRetries =
      this.hasExplicitMaxInPlaceRetries
        ? Math.max(0, Math.floor(rawMaxRetries!))
        : DEFAULT_IN_PLACE_MAX_RETRIES;

    const rawDelays = options.retryDelaysMs ?? options.inPlaceRetryDelaysMs ?? policy.retryDelaysMs;
    const sanitizedDelays = rawDelays
      ? rawDelays
          .filter((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)
          .map((d) => Math.round(d))
      : [];
    this.hasExplicitInPlaceRetryDelays = rawDelays !== undefined && sanitizedDelays.length > 0;
    this.inPlaceRetryDelaysMs =
      this.hasExplicitInPlaceRetryDelays
        ? sanitizedDelays
        : [...DEFAULT_IN_PLACE_RETRY_DELAYS_MS];

    const rawFreeQuotaRetries = options.freeQuotaMaxRetries;
    this.freeQuotaMaxRetries =
      typeof rawFreeQuotaRetries === "number" && Number.isFinite(rawFreeQuotaRetries)
        ? Math.max(0, Math.floor(rawFreeQuotaRetries))
        : FREE_QUOTA_IN_PLACE_MAX_RETRIES;
    const rawFreeQuotaDelay = options.freeQuotaRetryDelayMs;
    this.freeQuotaRetryDelayMs =
      typeof rawFreeQuotaDelay === "number" &&
      Number.isFinite(rawFreeQuotaDelay) &&
      rawFreeQuotaDelay >= 0
        ? Math.round(rawFreeQuotaDelay)
        : FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS;

    this.cooldownMs =
      options.cooldownMs !== undefined && options.cooldownMs > 0
        ? options.cooldownMs
        : resolveEnvCooldownMs();
    this.quotaCooldownMs = resolveEnvQuotaCooldownMs();
    this.now = options.now ?? (() => Date.now());

    const aliases = policy.modelAliases;
    this.normalizeModelId = (model?: string) => normalizeModelAlias(model, aliases);
    const shortLabels = policy.shortLabels;
    this.formatShortModelLabel = (model: string) => formatShortModelLabel(model, shortLabels);

    this.modelDefaultThinkingLevels = policy.modelDefaultThinkingLevels ?? {};
    this.maxThinkingByModel = policy.maxThinkingByModel ?? {};
    this.freeQuotaProtectedModels =
      policy.freeQuotaProtectedModels ?? options.errorHandling?.freeTierModels ?? [];
    this.errorHandling = mergeErrorHandlingLayers(
      DEFAULT_ERROR_HANDLING_CONFIG,
      policy.errorHandling,
      options.errorHandling,
    );
    this.quotaExhaustedPatternSources = [...(policy.quotaExhaustedPatterns ?? [])];
    this.quotaExhaustedPatterns = compileQuotaExhaustedPatterns(this.quotaExhaustedPatternSources);

    this.hasLegacyOverride =
      Boolean(options.preferredModel?.trim() || options.fallbackModel?.trim()) &&
      !options.profileChains &&
      !policy.profileChains;

    const configuredProfileChains = this.hasLegacyOverride
      ? undefined
      : (options.profileChains ?? policy.profileChains);

    if (configuredProfileChains) {
      for (const [rawProfile, rawChain] of Object.entries(configuredProfileChains)) {
        const key = rawProfile.trim().toLowerCase();
        const cleaned = dedupeModels(rawChain, this.normalizeModelId);
        if (key && cleaned.length > 0) {
          this.profileChains.set(key, cleaned);
        }
      }
    }

    this.isolatedModelChainProfiles = new Set(
      (options.isolatedModelChainProfiles ?? policy.isolatedModelChainProfiles ?? [])
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    );
    // Register an explicit (possibly empty) chain so isolated profiles never inherit defaultChain.
    for (const key of this.isolatedModelChainProfiles) {
      if (!this.profileChains.has(key)) this.profileChains.set(key, []);
    }

    this.daemonChain = dedupeModels(
      policy.daemonChain ?? options.profileChains?.daemon ?? policy.profileChains?.daemon ?? [],
      this.normalizeModelId,
    );
    if (this.daemonChain.length > 0 && !this.profileChains.has("daemon")) {
      this.profileChains.set("daemon", [...this.daemonChain]);
    }

    this.primaryModel = applyNormalizer(policy.primaryModel, this.normalizeModelId) ?? "";
    this.fallbackChain = dedupeModels(policy.fallbackChain ?? [], this.normalizeModelId);

    // Derive the leaf chain when no explicit worker/read-only chain was configured.
    if (!this.hasLegacyOverride) {
      const leafChain = dedupeModels(
        [...(this.primaryModel ? [this.primaryModel] : []), ...this.fallbackChain],
        this.normalizeModelId,
      );
      if (leafChain.length > 0) {
        for (const leafProfile of ["worker", "read-only"]) {
          if (!this.profileChains.has(leafProfile)) {
            this.profileChains.set(leafProfile, [...leafChain]);
          }
        }
      }
    }

    if (this.hasLegacyOverride) {
      this.preferredModel = applyNormalizer(options.preferredModel, this.normalizeModelId) ?? "";
      this.fallbackModel = applyNormalizer(options.fallbackModel, this.normalizeModelId) ?? "";
      const legacy = dedupeModels([this.preferredModel, this.fallbackModel], this.normalizeModelId);
      this.defaultChain = options.defaultChain?.length
        ? dedupeModels(options.defaultChain, this.normalizeModelId)
        : [...legacy];
      this.legacyFallbackChain = [...legacy];
    } else {
      const firstConfiguredChain = this.profileChains.values().next().value as string[] | undefined;
      this.defaultChain = options.defaultChain?.length
        ? dedupeModels(options.defaultChain, this.normalizeModelId)
        : firstConfiguredChain
          ? [...firstConfiguredChain]
          : [...this.fallbackChain];
      const primaryChain = firstConfiguredChain ?? this.defaultChain;
      this.preferredModel =
        applyNormalizer(options.preferredModel, this.normalizeModelId) ??
        (this.primaryModel || primaryChain[0] || "");
      this.fallbackModel =
        applyNormalizer(options.fallbackModel, this.normalizeModelId) ??
        (this.fallbackChain[1] || primaryChain[1] || "");
      this.legacyFallbackChain = dedupeModels(
        [this.preferredModel, this.fallbackModel],
        this.normalizeModelId,
      );
    }

    const derivedExtraFallback = dedupeModels(
      [
        ...[...this.profileChains.values()].flatMap((chain) => chain),
        ...this.daemonChain,
        ...(policy.heavySlot?.model ? [policy.heavySlot.model] : []),
        ...(policy.heavySlots ?? []).map((slot) => slot.model),
        ...(policy.rotationPools ?? []).flatMap((pool) => pool.models ?? []),
        ...(policy.overflow?.overflowModels ?? []),
        ...(policy.explicitLightModels ?? []),
        ...(policy.leafFallbackModel ? [policy.leafFallbackModel] : []),
      ],
      this.normalizeModelId,
    );
    this.extraFallbackModels =
      options.extraFallbackModels ?? policy.extraFallbackModels ?? derivedExtraFallback;

    this.heavySlot = policy.heavySlot?.model?.trim()
      ? {
          model:
            applyNormalizer(policy.heavySlot.model, this.normalizeModelId) ??
            policy.heavySlot.model.trim(),
          maxConcurrent:
            typeof policy.heavySlot.maxConcurrent === "number" &&
            Number.isFinite(policy.heavySlot.maxConcurrent) &&
            policy.heavySlot.maxConcurrent >= 1
              ? Math.floor(policy.heavySlot.maxConcurrent)
              : DEFAULT_SLOT_MAX_CONCURRENT,
          defaultThinkingLevel: policy.heavySlot.defaultThinkingLevel ?? "max",
        }
      : undefined;

    const slotNorm = (slot: ModelPolicyHeavySlot) => ({
      model:
        applyNormalizer(slot.model, this.normalizeModelId) ??
        slot.model.trim(),
      maxConcurrent:
        typeof slot.maxConcurrent === "number" &&
        Number.isFinite(slot.maxConcurrent) &&
        slot.maxConcurrent >= 1
          ? Math.floor(slot.maxConcurrent)
          : DEFAULT_SLOT_MAX_CONCURRENT,
      defaultThinkingLevel: slot.defaultThinkingLevel ?? "max",
    });
    const rawHeavySlots: ModelPolicyHeavySlot[] = [];
    if (this.heavySlot) rawHeavySlots.push(this.heavySlot);
    for (const slot of policy.heavySlots ?? []) {
      if (!slot?.model?.trim()) continue;
      if (rawHeavySlots.some((existing) => this.match(existing.model, slot.model))) continue;
      rawHeavySlots.push(slot);
    }
    this.heavySlots = rawHeavySlots.map(slotNorm).filter((slot) => Boolean(slot.model));

    this.rotationPools = (policy.rotationPools ?? [])
      .map((pool) => ({
        id: (pool.id ?? "").trim() || `pool-${(pool.models ?? []).join("-")}`,
        models: dedupeModels(pool.models ?? [], this.normalizeModelId),
        maxConcurrent:
          typeof pool.maxConcurrent === "number" &&
          Number.isFinite(pool.maxConcurrent) &&
          pool.maxConcurrent >= 1
            ? Math.floor(pool.maxConcurrent)
            : DEFAULT_SLOT_MAX_CONCURRENT,
      }))
      .filter((pool) => pool.models.length > 0);

    this.overflow = policy.overflow?.overflowModels?.length
      ? {
          primaryOverflowThreshold:
            typeof policy.overflow.primaryOverflowThreshold === "number" &&
            Number.isFinite(policy.overflow.primaryOverflowThreshold) &&
            policy.overflow.primaryOverflowThreshold >= 0
              ? Math.floor(policy.overflow.primaryOverflowThreshold)
              : DEFAULT_PRIMARY_OVERFLOW_THRESHOLD,
          overflowModels: dedupeModels(policy.overflow.overflowModels, this.normalizeModelId),
          recommendedBackends: (policy.overflow.recommendedBackends ?? [])
            .map((backend) => backend.trim())
            .filter(Boolean),
        }
      : undefined;

    const orchestratorHead = this.profileChains.get("orchestrator")?.[0];
    const probeBackConfig = policy.probeBack;
    const probeBackModel =
      applyNormalizer(probeBackConfig?.model, this.normalizeModelId) ?? orchestratorHead ?? "";
    if (probeBackModel && (probeBackConfig || orchestratorHead)) {
      this.probeBack = {
        profile: (probeBackConfig?.profile ?? "orchestrator").trim().toLowerCase() || "orchestrator",
        model: probeBackModel,
        cooldownMs:
          typeof probeBackConfig?.cooldownMs === "number" &&
          Number.isFinite(probeBackConfig.cooldownMs) &&
          probeBackConfig.cooldownMs > 0
            ? probeBackConfig.cooldownMs
            : PROBE_BACK_COOLDOWN_MS,
        observationMs:
          typeof probeBackConfig?.observationMs === "number" &&
          Number.isFinite(probeBackConfig.observationMs) &&
          probeBackConfig.observationMs >= 0
            ? probeBackConfig.observationMs
            : ANTI_PINGPONG_OBSERVATION_MS,
        reason: probeBackConfig?.reason?.trim() || PROBE_BACK_REASON,
      };
    }

    const leafChain = this.getPriorityChain("worker");
    this.leafFallbackModel =
      applyNormalizer(policy.leafFallbackModel, this.normalizeModelId) ??
      this.fallbackChain[this.fallbackChain.length - 1] ??
      leafChain[leafChain.length - 1] ??
      "";

    const rawRetryCycles =
      options.cooldownRetryCyclesBeforeFallback ?? policy.cooldownRetryCyclesBeforeFallback;
    this.cooldownRetryCyclesBeforeFallback =
      typeof rawRetryCycles === "number" && Number.isFinite(rawRetryCycles) && rawRetryCycles > 0
        ? Math.floor(rawRetryCycles)
        : 0;
    const rawRetryCooldown = options.retryCycleCooldownMs ?? policy.retryCycleCooldownMs;
    this.retryCycleCooldownMs =
      typeof rawRetryCooldown === "number" && Number.isFinite(rawRetryCooldown) && rawRetryCooldown > 0
        ? Math.round(rawRetryCooldown)
        : DEFAULT_RETRY_CYCLE_COOLDOWN_MS;

    this.baselineFallbackChain = [...this.fallbackChain];
    for (const [key, chain] of this.profileChains.entries()) {
      this.baselineProfileChains.set(key, [...chain]);
    }
  }

  private normalize(model: string | undefined): string | undefined {
    return applyNormalizer(model, this.normalizeModelId);
  }

  private match(a: string | undefined, b: string | undefined): boolean {
    return modelsMatch(a, b, this.normalizeModelId);
  }

  private findCatalog(
    catalog: readonly ModelCatalogEntry[] | undefined,
    target: string | undefined,
  ): ModelCatalogEntry | undefined {
    return findCatalogEntry(catalog, target, this.normalizeModelId);
  }

  private isExtraFallbackModel(model: string, profile?: string): boolean {
    if (Array.isArray(this.extraFallbackModels)) {
      return this.extraFallbackModels.some((entry) => this.match(model, entry));
    }
    const key = profile?.trim().toLowerCase();
    const record = this.extraFallbackModels as Record<string, readonly string[]>;
    if (key) {
      const scoped = record[key] ?? record["*"];
      return scoped ? scoped.some((entry) => this.match(model, entry)) : false;
    }
    return Object.values(record).some((list) =>
      list.some((entry) => this.match(model, entry)),
    );
  }

  clampThinkingLevel(
    requested: WorkerThinkingLevel | undefined,
    modelMeta?: Partial<ModelCatalogEntry>,
    runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
    backend?: string,
    modelId?: string,
  ): WorkerThinkingLevel {
    const metaModelId =
      modelId ??
      (modelMeta?.provider && modelMeta?.id
        ? `${modelMeta.provider}/${modelMeta.id}`
        : modelMeta?.id);
    const resolvedRequested =
      normalizeThinkingLevel(requested) ??
      this.resolveDefaultThinkingLevel(metaModelId, undefined, backend) ??
      this.defaultThinkingLevel;
    const baseClamped = clampThinkingLevelForModel(
      resolvedRequested,
      modelMeta,
      runtimeAvailableLevels,
      backend,
      this.defaultThinkingLevel,
    );
    if (isPiRpcBackendId(backend) && metaModelId) {
      const cap = lookupThinkingLevel(metaModelId, this.maxThinkingByModel);
      if (cap && THINKING_LEVEL_ORDER.indexOf(baseClamped) > THINKING_LEVEL_ORDER.indexOf(cap)) {
        return cap;
      }
    }
    return baseClamped;
  }

  resolveDefaultThinkingLevel(
    model?: string,
    _profile?: string,
    backend?: string,
  ): WorkerThinkingLevel | undefined {
    if (!isPiRpcBackendId(backend)) return undefined;
    const configured = lookupThinkingLevel(model, this.modelDefaultThinkingLevels);
    let resolved: WorkerThinkingLevel | undefined;
    if (configured) {
      resolved = configured;
    } else {
      const heavy = this.heavySlots.find((slot) => this.match(model, slot.model));
      if (heavy) resolved = heavy.defaultThinkingLevel;
    }
    if (!resolved) {
      resolved = resolveModelDefaultThinkingLevel(model, this.defaultThinkingLevel, this.modelDefaultThinkingLevels);
    }
    const cap = lookupThinkingLevel(model, this.maxThinkingByModel);
    if (cap && THINKING_LEVEL_ORDER.indexOf(resolved) > THINKING_LEVEL_ORDER.indexOf(cap)) {
      return cap;
    }
    return resolved;
  }

  resolveThinkingDowngradeOnError(
    errorMessage: string,
    currentLevel: WorkerThinkingLevel | undefined,
    model?: string,
    backend?: string,
  ): WorkerThinkingLevel | undefined {
    return resolveThinkingDowngradeOnError(errorMessage, currentLevel, model, backend);
  }

  resolveInPlaceRetryOnError(
    errorMessage: string,
    attempt: number,
    model: string | undefined,
    profile?: string,
    backend?: string,
  ): InPlaceRetryDecision | undefined {
    return resolveInPlaceRetryOnError(errorMessage, attempt, model, profile, backend, {
      ...(this.hasExplicitMaxInPlaceRetries ? { maxRetries: this.maxInPlaceRetries } : {}),
      ...(this.hasExplicitInPlaceRetryDelays ? { retryDelaysMs: this.inPlaceRetryDelaysMs } : {}),
      freeQuotaMaxRetries: this.freeQuotaMaxRetries,
      freeQuotaRetryDelayMs: this.freeQuotaRetryDelayMs,
      freeQuotaProtectedModels: this.freeQuotaProtectedModels,
      quotaExhaustedPatterns: this.quotaExhaustedPatterns,
      errorHandling: this.errorHandling,
    });
  }

  shouldSuppressAutoFallbackOnError(
    errorMessage: string,
    model: string | undefined,
    classified: ClassifiedError,
    context: ModelPriorityContext = {},
  ): AutoFallbackSuppressionDecision | undefined {
    const now = this.now();
    const isolated = this.isIsolatedModelChainProfile(context.profile);
    const isolatedChain = isolated
      ? this.resolveEffectiveChain(context.profile, context.catalog, model, context.workerName)
      : [];
    const freeTier = this.errorHandling.freeTierModels ?? [];
    const healthyFreeModels = freeTier.length
      ? freeTier.filter(
          (free) =>
            !this.match(free, model) &&
            !this.findCooldownEntry(free, now, context.profile) &&
            (!isolated || isolatedChain.some((entry) => this.match(entry, free))),
        )
      : undefined;
    const decision = resolveAutoFallbackSuppressionOnError(errorMessage, model, classified, {
      ...context,
      freeQuotaProtectedModels: context.freeQuotaProtectedModels ?? this.freeQuotaProtectedModels,
      daemonChain: this.daemonChain,
      quotaExhaustedPatterns: this.quotaExhaustedPatternSources,
      ...(healthyFreeModels ? { healthyFreeModels } : {}),
    });
    if (isolated && decision?.suppress) {
      return {
        ...decision,
        reason: `isolated_model_chain_quota_halt: ${decision.reason ?? ""}`.trim(),
      };
    }
    return decision;
  }

  /** Data-driven free-quota protection predicate bound to this strategy's configured list. */
  isFreeQuotaProtectedModel(model?: string): boolean {
    return isFreeQuotaProtectedModel(model, this.freeQuotaProtectedModels);
  }

  /**
   * Attach an optional read-only frontstage `-web -> -studio` hold status provider
   * (e.g. `ProxyWebStudioGuard.getHoldStatus`). Pass `undefined` on teardown.
   */
  setExternalStudioHoldProvider(
    provider?: () =>
      | {
          active?: boolean;
          remainingMs: number;
          studioModel?: string;
          preferredWebModel?: string;
        }
      | undefined,
  ): void {
    this.externalStudioHoldProvider = provider;
  }

  /**
   * Read-only model status hints derived strictly from runtime policy configuration
   * and active `-web -> -studio` hold state (no hardcoded private model/provider names).
   */
  getModelStatusHints(
    modelIds?: readonly string[],
    context?: ModelStatusHintsContextLike,
  ): Record<string, ModelStatusHintLike> {
    const now = this.now();
    const profileKey = context?.profile?.trim().toLowerCase();
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (model?: string): void => {
      if (typeof model !== "string") return;
      const trimmed = model.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(trimmed);
    };

    if (modelIds && modelIds.length > 0) {
      for (const id of modelIds) addCandidate(id);
    } else {
      addCandidate(this.primaryModel);
      for (const id of this.defaultChain) addCandidate(id);
      for (const chain of this.profileChains.values()) {
        for (const id of chain) addCandidate(id);
      }
      for (const id of this.daemonChain) addCandidate(id);
      for (const slot of this.heavySlots) addCandidate(slot.model);
      for (const pool of this.rotationPools) {
        for (const id of pool.models) addCandidate(id);
      }
      for (const id of this.freeQuotaProtectedModels) addCandidate(id);
      for (const id of this.errorHandling.freeTierModels ?? []) addCandidate(id);
      addCandidate(this.leafFallbackModel);
      for (const [web, studio] of Object.entries(this.errorHandling.webToStudioPairs ?? {})) {
        addCandidate(web);
        addCandidate(studio);
      }
      for (const studio of this.activeStudioHoldModels.values()) addCandidate(studio);
    }

    const activeHolds: Array<{ studioModel: string; remainingMs: number }> = [];
    const extHold = (() => {
      try {
        return this.externalStudioHoldProvider?.();
      } catch {
        return undefined;
      }
    })();
    if (
      extHold &&
      extHold.studioModel &&
      typeof extHold.remainingMs === "number" &&
      Number.isFinite(extHold.remainingMs) &&
      extHold.remainingMs > 0
    ) {
      activeHolds.push({
        studioModel: extHold.studioModel,
        remainingMs: Math.round(extHold.remainingMs),
      });
    }

    const pairs = this.errorHandling.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS;
    for (const [key, until] of this.observationWindows.entries()) {
      if (!key.startsWith("studio_hold_until:")) continue;
      if (!Number.isFinite(until) || until <= now) continue;
      const holdProfile = key.slice("studio_hold_until:".length);
      if (profileKey && holdProfile !== profileKey) continue;
      const remainingMs = Math.max(0, Math.round(until - now));
      if (remainingMs <= 0) continue;
      let studioModel = this.activeStudioHoldModels.get(holdProfile);
      if (!studioModel) {
        const head = this.getPriorityChain(holdProfile)[0];
        studioModel = head ? resolveWebStudioPair(head, pairs, "toStudio") : undefined;
      }
      if (studioModel) {
        activeHolds.push({ studioModel, remainingMs });
      }
    }

    const freeTierList = this.errorHandling.freeTierModels ?? [];
    const primaryTarget =
      profileKey && this.profileChains.has(profileKey)
        ? this.getPriorityChain(profileKey)[0]
        : this.primaryModel || this.defaultChain[0];

    const out: Record<string, ModelStatusHintLike> = {};
    for (const model of candidates) {
      const tags: string[] = [];
      if (primaryTarget && this.match(model, primaryTarget)) {
        tags.push("primary");
      }
      if (
        this.isFreeQuotaProtectedModel(model) ||
        freeTierList.some((entry) => this.match(model, entry))
      ) {
        tags.push("free");
      }
      if (this.heavySlots.some((slot) => this.match(model, slot.model))) {
        tags.push("heavy");
      }
      if (
        this.rotationPools.some((pool) => pool.models.some((entry) => this.match(model, entry)))
      ) {
        tags.push("pool");
      }

      let studioHoldRemainingMs = 0;
      for (const hold of activeHolds) {
        if (this.match(model, hold.studioModel) && hold.remainingMs > studioHoldRemainingMs) {
          studioHoldRemainingMs = hold.remainingMs;
        }
      }

      if (studioHoldRemainingMs > 0 || tags.length > 0) {
        out[model] = {
          ...(studioHoldRemainingMs > 0 ? { studioHoldRemainingMs } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        };
      }
    }
    return out;
  }

  /** Live merged `errorHandling` configuration (frontstage hot overrides never reset cooldowns). */
  getErrorHandlingConfig(): ErrorHandlingConfig {
    return this.errorHandling;
  }

  /** Hot-apply a single rule override in memory while preserving all cooldown state. */
  applyErrorRuleOverride(override: ErrorRuleOverride): ErrorHandlingConfig {
    this.errorHandling = applyErrorRuleOverrideInEngine(this.errorHandling, override);
    return this.errorHandling;
  }

  /** Replace the merged errorHandling layer on hot refresh without touching cooldowns. */
  updateErrorHandlingConfig(config: ErrorHandlingConfig): void {
    this.errorHandling = mergeErrorHandlingLayers(DEFAULT_ERROR_HANDLING_CONFIG, config);
  }

  /** Free-tier mutual-backup pool (explicit `errorHandling.freeTierModels` wins). */
  private freeMutualBackupPool(): readonly string[] {
    const freeTier = this.errorHandling.freeTierModels ?? [];
    return freeTier.length > 0 ? freeTier : [];
  }

  private nextProgressiveStudioHoldMs(profileKey: string, now: number): number {
    const schedule = this.errorHandling.progressiveHoldSec ?? DEFAULT_PROGRESSIVE_HOLD_SEC;
    const recurrence = this.observationWindows.get(`studio_recurrence:${profileKey}`) ?? 0;
    const holdMs =
      (schedule[Math.min(recurrence, schedule.length - 1)] ?? DEFAULT_STUDIO_HOLD_SEC) * 1_000;
    this.observationWindows.set(
      `studio_recurrence:${profileKey}`,
      Math.min(recurrence + 1, schedule.length - 1),
    );
    this.observationWindows.set(`studio_hold_until:${profileKey}`, now + holdMs);
    return holdMs;
  }

  /**
   * Resolve the target model / halt decision for a rule action (`studio_hold_and_recover`,
   * `quota_fallback` with free mutual backup before paid halt, `fallback_and_recover`,
   * `halt_and_escalate`). Never auto-selects a paid model from a `quota_fallback` action.
   */
  resolveFallbackForRuleAction(input: {
    action: string;
    failedModel?: string;
    profile?: string;
    workerName?: string;
    backend?: string;
    catalog?: readonly ModelCatalogEntry[];
    modelCooldownSec?: number;
    studioHoldSec?: number;
  }): {
    model?: string;
    nextModel?: string;
    halt?: boolean;
    marker?: string;
    reason?: string;
    action: string;
    modelCooldownSec: number;
    cooldownMs: number;
    studioHoldMs?: number;
  } {
    const action = input.action || "fallback_and_recover";
    const modelCooldownSec = input.modelCooldownSec ?? 480;
    const now = this.now();
    const context: ModelPriorityContext = {
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.backend ? { backend: input.backend } : {}),
      ...(input.catalog ? { catalog: input.catalog } : {}),
    };

    const isolated = this.isIsolatedModelChainProfile(input.profile);

    if (action === "studio_hold_and_recover") {
      const studio = resolveWebStudioPair(
        input.failedModel,
        this.errorHandling.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS,
        "toStudio",
      );
      const studioHoldMs = (input.studioHoldSec ?? DEFAULT_STUDIO_HOLD_SEC) * 1_000;
      const isolatedChain = isolated
        ? this.resolveEffectiveChain(input.profile, input.catalog, input.failedModel, input.workerName)
        : [];
      if (isolated && (!studio || !isolatedChain.some((entry) => this.match(entry, studio)))) {
        return {
          halt: true,
          action,
          modelCooldownSec,
          cooldownMs: studioHoldMs,
          studioHoldMs,
          reason: "isolated_model_chain_no_studio_pair",
        };
      }
      return {
        ...(studio ? { model: studio, nextModel: studio } : {}),
        action,
        modelCooldownSec,
        cooldownMs: studioHoldMs,
        studioHoldMs,
        reason: studio ? "studio_hold" : "studio_pair_missing",
      };
    }

    if (action === "halt_and_escalate") {
      return {
        halt: true,
        action,
        modelCooldownSec,
        cooldownMs: modelCooldownSec * 1_000,
        reason: "rule_halt_and_escalate",
      };
    }

    if (action === "quota_fallback") {
      if (isolated) {
        const chain = this.resolveEffectiveChain(input.profile, input.catalog, input.failedModel, input.workerName);
        const healthyInChain = chain.find(
          (entry) =>
            !this.match(entry, input.failedModel) &&
            !this.findCooldownEntry(entry, now, input.profile),
        );
        return healthyInChain
          ? {
              model: healthyInChain,
              nextModel: healthyInChain,
              action,
              modelCooldownSec,
              cooldownMs: modelCooldownSec * 1_000,
              reason: "isolated_chain_healthy_fallback",
            }
          : {
              halt: true,
              marker: QUOTA_EXHAUSTED_HALT_MARKER,
              action,
              modelCooldownSec,
              cooldownMs: modelCooldownSec * 1_000,
              reason: "isolated_model_chain_quota_exhausted_halt",
            };
      }
      const pool = this.freeMutualBackupPool().length
        ? this.freeMutualBackupPool()
        : this.freeQuotaProtectedModels;
      const effectiveOrder = this.getEffectiveFallbackChain(input.profile, input.workerName);
      const isHealthyFree = (free: string): boolean =>
        !this.match(free, input.failedModel) &&
        !this.findCooldownEntry(free, now, input.profile);
      // Respect custom per-worker / profile ordering among free peers, while strictly
      // refusing to pick any non-free (paid) model on the quota_fallback path.
      const preferredFreeFromChain = effectiveOrder.find(
        (candidate) =>
          pool.some((free) => this.match(free, candidate)) && isHealthyFree(candidate),
      );
      const healthyFree = preferredFreeFromChain ?? pool.find(isHealthyFree);
      if (healthyFree) {
        const model = this.normalizeLeafWebModelForProfile(healthyFree, input.profile);
        return {
          model,
          nextModel: model,
          action: "free_tier_mutual_backup",
          modelCooldownSec,
          cooldownMs: modelCooldownSec * 1_000,
          reason: "free_tier_mutual_backup",
        };
      }
      return {
        halt: true,
        marker: QUOTA_EXHAUSTED_HALT_MARKER,
        action,
        modelCooldownSec,
        cooldownMs: modelCooldownSec * 1_000,
        reason: "free_pool_exhausted_halt_before_paid",
      };
    }

    // fallback_and_recover: first healthy model in the effective chain, never the failed model.
    const chain = this.resolveEffectiveChain(input.profile, input.catalog, input.failedModel, input.workerName);
    const candidate = chain.find(
      (m) => !this.match(m, input.failedModel) && !this.findCooldownEntry(m, now, input.profile),
    );
    return {
      ...(candidate
        ? {
            model: this.normalizeLeafWebModelForProfile(candidate, input.profile),
            nextModel: this.normalizeLeafWebModelForProfile(candidate, input.profile),
          }
        : {}),
      action,
      modelCooldownSec,
      cooldownMs: modelCooldownSec * 1_000,
      reason: candidate ? "chain_first_healthy_fallback" : "chain_no_healthy_model",
    };
  }

  /** Live-style rule evaluator returning `{ model, action, modelCooldownSec, studioHoldMs? }`. */
  resolveModelOnErrorRule(
    failedModel: string | undefined,
    errorText: string,
    context: ModelPriorityContext = {},
  ): { model?: string; action: string; modelCooldownSec: number; studioHoldMs?: number } {
    const match = testErrorAgainstRules(errorText, this.errorHandling, {
      model: failedModel,
      profile: context.profile,
    });
    const res = this.resolveFallbackForRuleAction({
      action: match?.rule.onExhausted.action ?? "fallback_and_recover",
      failedModel,
      profile: context.profile,
      workerName: context.workerName,
      backend: context.backend,
      catalog: context.catalog,
      modelCooldownSec: match?.rule.onExhausted.modelCooldownSec,
      studioHoldSec: match?.studioHoldSec ?? match?.rule.studioHoldSec,
    });
    return {
      ...(res.model ? { model: res.model } : {}),
      action: res.action,
      modelCooldownSec: res.modelCooldownSec,
      ...(res.studioHoldMs !== undefined ? { studioHoldMs: res.studioHoldMs } : {}),
    };
  }

  private normalizeLeafWebModelForProfile(model: string, profile?: string): string {
    if (this.isIsolatedModelChainProfile(profile)) return model;
    return (
      normalizeLeafWebModel(
        model,
        profile,
        this.errorHandling.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS,
      ) ?? model
    );
  }

  /** M9.8 STW: explicit local pause flag (in addition to the shared host/local pause clock). */
  setPaused(paused: boolean): void {
    this.localPaused = Boolean(paused);
  }

  /** M9.8 STW: freeze cooldown consumption and forbid new cooldown writes while paused. */
  private isPauseFrozen(): boolean {
    return this.localPaused || isStwPaused();
  }

  /**
   * M9.8 STW: extend every active cooldown and anti-ping-pong observation window by the exact
   * frozen duration of this pause segment. Wall-clock timestamps remain persisted verbatim.
   */
  shiftCooldowns(deltaMs: number): void {
    const delta = Math.max(0, Math.floor(deltaMs));
    if (delta <= 0) return;
    for (const [key, entry] of this.cooldowns.entries()) {
      this.cooldowns.set(key, {
        ...entry,
        triggeredAt: entry.triggeredAt + delta,
        cooldownUntil: entry.cooldownUntil + delta,
      });
    }
    for (const [key, until] of this.observationWindows.entries()) {
      // `studio_recurrence:*` stores an integer counter (not a wall-clock timestamp).
      if (key.startsWith("studio_recurrence:")) continue;
      this.observationWindows.set(key, until + delta);
    }
  }

  private pruneExpiredCooldowns(now = this.now()): void {
    if (this.isPauseFrozen()) return;
    for (const [key, entry] of this.cooldowns.entries()) {
      if (now >= entry.cooldownUntil) {
        this.cooldowns.delete(key);
      }
    }
  }

  private findCooldownEntry(
    model: string,
    now = this.now(),
    profile?: string,
  ): ModelCooldownEntry | undefined {
    this.pruneExpiredCooldowns(now);
    const isDaemon = profile?.trim().toLowerCase() === "daemon";
    if (isDaemon) {
      const direct = this.cooldowns.get(cooldownKeyFor(model, "daemon"));
      if (direct) return direct;
    }
    if (!isDaemon) {
      const direct = this.cooldowns.get(normalizeModelKey(model, this.normalizeModelId));
      if (direct) return direct;
    }
    for (const entry of this.cooldowns.values()) {
      const entryIsDaemon = entry.profile?.trim().toLowerCase() === "daemon";
      if (entryIsDaemon !== isDaemon) continue;
      if (this.match(entry.model, model)) return entry;
    }
    return undefined;
  }

  private setCooldownEntry(entry: ModelCooldownEntry): void {
    const key = cooldownKeyFor(entry.model, entry.profile);
    for (const [existingKey, existing] of this.cooldowns.entries()) {
      const samePool =
        (existingKey.startsWith("daemon\u0000") ? "daemon" : undefined) ===
        (entry.profile?.trim().toLowerCase() === "daemon" ? "daemon" : undefined);
      if (samePool && existingKey !== key && this.match(existing.model, entry.model)) {
        this.cooldowns.delete(existingKey);
      }
    }
    this.cooldowns.set(key, entry);
  }

  /** 5m anti-ping-pong observation for the orchestrator head probe-back. */
  isInPingPongObservation(profile = "orchestrator", now = this.now()): boolean {
    const until = this.observationWindows.get(profile.trim().toLowerCase());
    return typeof until === "number" && now < until;
  }

  getObservationUntil(profile = "orchestrator"): number | undefined {
    return this.observationWindows.get(profile.trim().toLowerCase());
  }

  // -------------------------------------------------------------------------
  // Concurrency accounting (data-driven heavy slot / rotation pool / overflow)
  // -------------------------------------------------------------------------

  private countKey(model: string): string {
    return (this.normalize(model) ?? model.trim()).toLowerCase();
  }

  /**
   * Register an active model binding (concurrency tracking fallback when the host does not pass
   * `context.activeCountsByModel`). Negative `delta` releases a binding.
   */
  registerActiveBinding(model?: string, profile?: string, delta = 1): void {
    const d = Number.isFinite(delta) ? Math.trunc(delta) : 0;
    if (!d) return;
    if (model?.trim()) {
      const key = this.countKey(model);
      const next = Math.max(0, (this.activeCountsByModel.get(key) ?? 0) + d);
      if (next === 0) this.activeCountsByModel.delete(key);
      else this.activeCountsByModel.set(key, next);
    }
    if (profile?.trim()) {
      const key = profile.trim().toLowerCase();
      const next = Math.max(0, (this.activeTotalByProfile.get(key) ?? 0) + d);
      if (next === 0) this.activeTotalByProfile.delete(key);
      else this.activeTotalByProfile.set(key, next);
    }
  }

  /** Replace the internal concurrency counts (pure strategy unit-test injection). */
  setActiveCounts(counts: ModelSelectionContext = {}): void {
    this.activeCountsByModel.clear();
    this.activeTotalByProfile.clear();
    for (const [model, value] of Object.entries(counts.activeCountsByModel ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        this.activeCountsByModel.set(this.countKey(model), Math.floor(value));
      }
    }
    for (const [profile, value] of Object.entries(counts.activeTotalByProfile ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        this.activeTotalByProfile.set(profile.trim().toLowerCase(), Math.floor(value));
      }
    }
  }

  clearActiveCounts(): void {
    this.activeCountsByModel.clear();
    this.activeTotalByProfile.clear();
  }

  private effectiveCounts(context?: ModelSelectionContext): {
    byModel: Map<string, number>;
    byProfile: Map<string, number>;
  } {
    const byModel = new Map(this.activeCountsByModel);
    const byProfile = new Map(this.activeTotalByProfile);
    for (const [model, value] of Object.entries(context?.activeCountsByModel ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        byModel.set(this.countKey(model), Math.floor(value));
      }
    }
    for (const [profile, value] of Object.entries(context?.activeTotalByProfile ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        byProfile.set(profile.trim().toLowerCase(), Math.floor(value));
      }
    }
    return { byModel, byProfile };
  }

  private countForModel(
    counts: { byModel: Map<string, number>; byProfile: Map<string, number> },
    model: string | undefined,
  ): number {
    if (!model?.trim()) return 0;
    return counts.byModel.get(this.countKey(model)) ?? 0;
  }

  private pickHealthyModel(
    candidates: readonly string[],
    catalog: readonly ModelCatalogEntry[] | undefined,
    now: number,
    profile: string | undefined,
  ): string | undefined {
    for (const raw of candidates) {
      const found = this.findCatalog(catalog, raw);
      const candidateRaw = found ? `${found.provider}/${found.id}` : (this.normalize(raw) ?? raw.trim());
      const candidate = this.normalizeLeafWebModelForProfile(candidateRaw, profile);
      if (!candidate) continue;
      if (!this.findCooldownEntry(candidate, now, profile)) return candidate;
    }
    return undefined;
  }

  private pickFromRotationPool(
    pool: { id: string; models: string[]; maxConcurrent: number },
    catalog: readonly ModelCatalogEntry[] | undefined,
    now: number,
    profile: string | undefined,
  ): string | undefined {
    const length = pool.models.length;
    if (length === 0) return undefined;
    const cursor = this.rotationCursors.get(pool.id) ?? 0;
    for (let offset = 0; offset < length; offset += 1) {
      const index = (((cursor + offset) % length) + length) % length;
      const raw = pool.models[index]!;
      const found = this.findCatalog(catalog, raw);
      const candidateRaw = found ? `${found.provider}/${found.id}` : (this.normalize(raw) ?? raw);
      const candidate = this.normalizeLeafWebModelForProfile(candidateRaw, profile);
      if (!candidate) continue;
      if (this.findCooldownEntry(candidate, now, profile)) continue;
      this.rotationCursors.set(pool.id, (index + 1) % length);
      return candidate;
    }
    return undefined;
  }

  private selectLeafModel(
    catalog: readonly ModelCatalogEntry[] | undefined,
    profile: string | undefined,
    counts: { byModel: Map<string, number>; byProfile: Map<string, number> },
    now: number,
  ): DefaultModelSelection {
    const profileKey = profile?.trim().toLowerCase();
    const primaryRaw = this.primaryModel || this.getPriorityChain(profile)[0] || "";
    const foundPrimary = this.findCatalog(catalog, primaryRaw);
    const primaryNorm = foundPrimary
      ? `${foundPrimary.provider}/${foundPrimary.id}`
      : (this.normalize(primaryRaw) ?? primaryRaw);
    const primary = this.normalizeLeafWebModelForProfile(primaryNorm, profile);
    if (!primary) return {};

    const primaryActive =
      counts.byModel.get(this.countKey(primary)) ??
      (profileKey ? counts.byProfile.get(profileKey) ?? 0 : 0);
    if (this.overflow && primaryActive > this.overflow.primaryOverflowThreshold) {
      const overflowModel = this.pickHealthyModel(this.overflow.overflowModels, catalog, now, profile);
      if (overflowModel) {
        const backends = this.overflow.recommendedBackends;
        return {
          model: overflowModel,
          preferredModel: primary,
          fallbackFrom: primary,
          reason:
            `primary_overflow: active=${primaryActive} > threshold=${this.overflow.primaryOverflowThreshold}` +
            (backends.length > 0 ? `; recommended_backends=${backends.join(",")}` : ""),
        };
      }
    }

    if (!this.findCooldownEntry(primary, now, profile)) {
      return { model: primary, preferredModel: primary };
    }

    for (const slot of this.heavySlots) {
      const foundHeavy = this.findCatalog(catalog, slot.model);
      const heavyRaw = foundHeavy
        ? `${foundHeavy.provider}/${foundHeavy.id}`
        : (this.normalize(slot.model) ?? slot.model);
      const heavy = this.normalizeLeafWebModelForProfile(heavyRaw, profile);
      if (
        heavy &&
        !this.findCooldownEntry(heavy, now, profile) &&
        this.countForModel(counts, heavy) < slot.maxConcurrent
      ) {
        return {
          model: heavy,
          preferredModel: primary,
          fallbackFrom: primary,
          reason: "preferred_model_in_cooldown:heavy_slot",
        };
      }
    }

    for (const pool of this.rotationPools) {
      const modelActive = pool.models.reduce(
        (sum, model) => sum + this.countForModel(counts, model),
        0,
      );
      const poolActive = Math.max(
        modelActive,
        counts.byProfile.get(pool.id.toLowerCase()) ?? 0,
      );
      if (poolActive >= pool.maxConcurrent) continue;
      const picked = this.pickFromRotationPool(pool, catalog, now, profile);
      if (picked) {
        return {
          model: picked,
          preferredModel: primary,
          fallbackFrom: primary,
          reason: `preferred_model_in_cooldown:rotation_pool:${pool.id}`,
        };
      }
    }

    const fallbackCandidates = dedupeModels(
      [...this.fallbackChain, ...(this.overflow?.overflowModels ?? []), ...this.getPriorityChain(profile)],
      this.normalizeModelId,
    );
    for (const raw of fallbackCandidates) {
      const found = this.findCatalog(catalog, raw);
      const candidateRaw = found ? `${found.provider}/${found.id}` : (this.normalize(raw) ?? raw);
      const candidate = this.normalizeLeafWebModelForProfile(candidateRaw, profile);
      if (!candidate || this.match(candidate, primary)) continue;
      if (
        this.heavySlots.some(
          (slot) =>
            this.match(candidate, slot.model) &&
            this.countForModel(counts, candidate) >= slot.maxConcurrent,
        )
      ) {
        continue;
      }
      if (!this.findCooldownEntry(candidate, now, profile)) {
        return {
          model: candidate,
          preferredModel: primary,
          fallbackFrom: primary,
          reason: "preferred_model_in_cooldown",
        };
      }
    }

    const allCandidates = dedupeModels(
      [
        primary,
        ...this.heavySlots.map((slot) => slot.model),
        ...this.rotationPools.flatMap((pool) => pool.models),
        ...fallbackCandidates,
      ],
      this.normalizeModelId,
    );
    let soonest = primary;
    let soonestUntil = this.findCooldownEntry(primary, now, profile)?.cooldownUntil ?? Infinity;
    for (const candidate of allCandidates) {
      const until = this.findCooldownEntry(candidate, now, profile)?.cooldownUntil ?? Infinity;
      if (until < soonestUntil) {
        soonest = candidate;
        soonestUntil = until;
      }
    }
    return {
      model: soonest,
      preferredModel: primary,
      ...(this.match(soonest, primary) ? {} : { fallbackFrom: primary }),
      reason: "all_models_in_cooldown",
    };
  }

  /**
   * M9.5: snapshot the in-memory runtime state so a hot-rebuilt strategy (policy overrides /
   * /reload) never drops active cooldowns, anti-ping-pong observation windows, temporary
   * model borrows, retry cycles or rotation cursors.
   */
  exportRuntimeState(): {
    cooldowns: Array<[string, ModelCooldownEntry]>;
    observationWindows: Array<[string, number]>;
    activeStudioHoldModels: Array<[string, string]>;
    lastTemporaryModels: Array<[string, string]>;
    retryCycles: Array<[string, number]>;
    rotationCursors: Array<[string, number]>;
    workerFallbackOverrides: Array<[string, string[]]>;
    profileFallbackOverrides: string[];
  } {
    return {
      cooldowns: [...this.cooldowns.entries()].map(([key, entry]) => [key, { ...entry }]),
      observationWindows: [...this.observationWindows.entries()],
      activeStudioHoldModels: [...this.activeStudioHoldModels.entries()],
      lastTemporaryModels: [...this.lastTemporaryModels.entries()],
      retryCycles: [...this.retryCycles.entries()],
      rotationCursors: [...this.rotationCursors.entries()],
      workerFallbackOverrides: [...this.workerFallbackOverrides.entries()].map(([key, list]) => [
        key,
        [...list],
      ]),
      profileFallbackOverrides: [...this.profileFallbackOverrides],
    };
  }

  /**
   * M9.5: inherit runtime state from a previous strategy instance. Existing local entries win
   * only when the incoming snapshot is empty, so a freshly rebuilt strategy keeps every active
   * cooldown / observation window / temporary model / fallback override instead of silently resetting them.
   */
  inheritRuntimeState(
    previous:
      | DelegationModelStrategy
      | {
          exportRuntimeState?: () => {
            cooldowns?: Array<[string, ModelCooldownEntry]>;
            observationWindows?: Array<[string, number]>;
            activeStudioHoldModels?: Array<[string, string]>;
            lastTemporaryModels?: Array<[string, string]>;
            retryCycles?: Array<[string, number]>;
            rotationCursors?: Array<[string, number]>;
            workerFallbackOverrides?: Array<[string, string[]]>;
            profileFallbackOverrides?: string[];
          };
        }
      | undefined,
  ): void {
    if (!previous) return;
    const snapshot =
      typeof (previous as { exportRuntimeState?: unknown }).exportRuntimeState === "function"
        ? (previous as { exportRuntimeState: () => ReturnType<DelegationModelStrategy["exportRuntimeState"]> }).exportRuntimeState()
        : undefined;
    if (!snapshot) return;
    for (const [key, entry] of snapshot.cooldowns ?? []) {
      if (!this.cooldowns.has(key)) this.cooldowns.set(key, { ...entry });
    }
    for (const [key, until] of snapshot.observationWindows ?? []) {
      if (!this.observationWindows.has(key)) this.observationWindows.set(key, until);
    }
    for (const [key, model] of snapshot.activeStudioHoldModels ?? []) {
      if (!this.activeStudioHoldModels.has(key)) this.activeStudioHoldModels.set(key, model);
    }
    for (const [key, model] of snapshot.lastTemporaryModels ?? []) {
      if (!this.lastTemporaryModels.has(key)) this.lastTemporaryModels.set(key, model);
    }
    for (const [key, count] of snapshot.retryCycles ?? []) {
      if (!this.retryCycles.has(key)) this.retryCycles.set(key, count);
    }
    for (const [key, cursor] of snapshot.rotationCursors ?? []) {
      if (!this.rotationCursors.has(key)) this.rotationCursors.set(key, cursor);
    }
    for (const [key, list] of snapshot.workerFallbackOverrides ?? []) {
      if (!this.workerFallbackOverrides.has(key) && Array.isArray(list) && list.length > 0) {
        this.workerFallbackOverrides.set(key, [...list]);
      }
    }
    for (const key of snapshot.profileFallbackOverrides ?? []) {
      if (typeof key === "string" && key.trim()) {
        this.profileFallbackOverrides.add(key.trim().toLowerCase());
      }
    }
  }

  /**
   * M9.5: snapshot the constructor options that are not derived from profile chains / overrides
   * (retry budgets, cooldown window, injected clock, model policy, ...) so hot rebuilds keep
   * identical behavior.
   */
  exportConstructorOptions(): DelegationModelStrategyOptions {
    return {
      defaultThinkingLevel: this.defaultThinkingLevel,
      cooldownMs: this.cooldownMs,
      now: this.now,
      maxRetries: this.maxInPlaceRetries,
      retryDelaysMs: [...this.inPlaceRetryDelaysMs],
      freeQuotaMaxRetries: this.freeQuotaMaxRetries,
      freeQuotaRetryDelayMs: this.freeQuotaRetryDelayMs,
      errorHandling: { ...this.errorHandling },
      modelPolicy: {
        ...this.modelPolicy,
        maxThinkingByModel: { ...this.maxThinkingByModel },
        heavySlots: this.heavySlots.map((s) => ({ ...s })),
        primaryModel: this.primaryModel || this.modelPolicy.primaryModel,
        fallbackChain: [...this.fallbackChain],
        daemonChain: [...this.daemonChain],
        freeQuotaProtectedModels: [...this.freeQuotaProtectedModels],
        quotaExhaustedPatterns: [...this.quotaExhaustedPatternSources],
        modelDefaultThinkingLevels: { ...this.modelDefaultThinkingLevels },
        leafFallbackModel: this.leafFallbackModel || this.modelPolicy.leafFallbackModel,
        extraFallbackModels: Array.isArray(this.extraFallbackModels)
          ? [...this.extraFallbackModels]
          : this.extraFallbackModels,
        profileChains: Object.fromEntries(
          [...this.profileChains.entries()].map(([key, chain]) => [key, [...chain]]),
        ),
      },
    };
  }

  /** True only when every model in the profile's priority chain is currently in cooldown. */
  isWholeChainInCooldown(profile?: string): boolean {
    const chain = this.getPriorityChain(profile);
    if (chain.length === 0) return false;
    return chain.every((model) => this.isModelInCooldown(model, profile));
  }

  isIsolatedModelChainProfile(profile?: string): boolean {
    const key = profile?.trim().toLowerCase();
    return Boolean(key && this.isolatedModelChainProfiles.has(key));
  }

  getPriorityChain(profile?: string): string[] {
    const key = profile?.trim().toLowerCase();
    if (key && this.isolatedModelChainProfiles.has(key)) {
      return [...(this.profileChains.get(key) ?? [])];
    }
    const raw =
      key && this.profileChains.has(key) ? this.profileChains.get(key)! : this.defaultChain;
    if (key === "worker" || key === "read-only") {
      return raw.map((m) => this.normalizeLeafWebModelForProfile(m, key));
    }
    return [...raw];
  }

  getProfileChains(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [profile, chain] of this.profileChains.entries()) {
      out[profile] = [...chain];
    }
    return out;
  }

  private normalizeWorkerKey(workerName?: string): string | undefined {
    const trimmed = workerName?.trim().toLowerCase();
    return trimmed || undefined;
  }

  /**
   * M10.15: set or clear a single-instance (per-worker) fallback order override.
   * Empty/omitted `models` clears the override and restores the profile chain.
   * Never mutates the shared profile chain or affects sibling workers.
   */
  setWorkerFallbackOverride(workerName: string, models?: readonly string[]): void {
    const key = this.normalizeWorkerKey(workerName);
    if (!key) return;
    if (!models || models.length === 0) {
      this.workerFallbackOverrides.delete(key);
      return;
    }
    const cleaned = dedupeModels(models, this.normalizeModelId);
    if (cleaned.length === 0) {
      this.workerFallbackOverrides.delete(key);
      return;
    }
    this.workerFallbackOverrides.set(key, cleaned);
  }

  getWorkerFallbackOverride(workerName: string): string[] | undefined {
    const key = this.normalizeWorkerKey(workerName);
    if (!key) return undefined;
    const found = this.workerFallbackOverrides.get(key);
    return found ? [...found] : undefined;
  }

  clearWorkerFallbackOverride(workerName?: string): void {
    if (!workerName?.trim()) {
      this.workerFallbackOverrides.clear();
      return;
    }
    const key = this.normalizeWorkerKey(workerName);
    if (key) this.workerFallbackOverrides.delete(key);
  }

  /**
   * M10.15: override a profile's fallback chain (updates `profileChains`, and syncs the
   * leaf `fallbackChain` view when targeting `worker` or `read-only`).
   * Empty/omitted `models` restores the initial baseline chain.
   */
  setProfileFallbackChain(profile: string, models?: readonly string[]): void {
    const key = profile?.trim().toLowerCase();
    if (!key) return;
    const cleaned = models && models.length > 0 ? dedupeModels(models, this.normalizeModelId) : [];
    if (cleaned.length === 0) {
      this.profileFallbackOverrides.delete(key);
      const baseline = this.baselineProfileChains.get(key);
      if (baseline) {
        this.profileChains.set(key, [...baseline]);
      } else {
        this.profileChains.delete(key);
      }
      if (key === "worker" || key === "read-only") {
        this.fallbackChain = [...this.baselineFallbackChain];
      }
      return;
    }
    this.profileFallbackOverrides.add(key);
    this.profileChains.set(key, cleaned);
    if (key === "worker" || key === "read-only") {
      this.fallbackChain = [...cleaned];
    }
  }

  getProfileFallbackChain(profile: string): string[] | undefined {
    const key = profile?.trim().toLowerCase();
    if (!key) return undefined;
    const chain = this.profileChains.get(key);
    if (!chain) return undefined;
    if (key === "worker" || key === "read-only") {
      return chain.map((m) => this.normalizeLeafWebModelForProfile(m, key));
    }
    return [...chain];
  }

  /**
   * M10.15: clear all profile-level fallback chain overrides and restore every profile
   * chain plus the leaf `fallbackChain` view to the initial constructor baseline.
   */
  clearProfileFallbackChains(): void {
    this.profileFallbackOverrides.clear();
    this.profileChains.clear();
    for (const [key, chain] of this.baselineProfileChains.entries()) {
      this.profileChains.set(key, [...chain]);
    }
    this.fallbackChain = [...this.baselineFallbackChain];
  }

  /**
   * M10.15: resolve the effective fallback chain with per-worker override precedence
   * (`workerOverride` > `profileChain`).
   */
  getEffectiveFallbackChain(profile?: string, workerName?: string): string[] {
    const profileKey = profile?.trim().toLowerCase();
    const workerKey = this.normalizeWorkerKey(workerName);
    const workerOverride = workerKey ? this.workerFallbackOverrides.get(workerKey) : undefined;
    if (workerOverride && workerOverride.length > 0) {
      if (profileKey === "worker" || profileKey === "read-only") {
        return workerOverride.map((m) => this.normalizeLeafWebModelForProfile(m, profileKey));
      }
      return [...workerOverride];
    }
    return this.getPriorityChain(profile);
  }

  private resolveChainInCatalog(
    chain: readonly string[],
    catalog?: readonly ModelCatalogEntry[],
  ): string[] {
    if (!catalog) return [...chain];
    const resolved: string[] = [];
    for (const target of chain) {
      const match = this.findCatalog(catalog, target);
      if (match) {
        const full = `${match.provider}/${match.id}`;
        if (!resolved.some((existing) => this.match(existing, full))) {
          resolved.push(full);
        }
      }
    }
    return resolved;
  }

  private resolveEffectiveChain(
    profile?: string,
    catalog?: readonly ModelCatalogEntry[],
    currentModel?: string,
    workerName?: string,
  ): string[] {
    const workerOverride = workerName ? this.getWorkerFallbackOverride(workerName) : undefined;
    if (workerOverride && workerOverride.length > 0) {
      const effectiveWorkerChain = this.getEffectiveFallbackChain(profile, workerName);
      const inCatalog = this.resolveChainInCatalog(effectiveWorkerChain, catalog);
      return inCatalog.length > 0 || !catalog ? inCatalog : [...effectiveWorkerChain];
    }
    if (this.isIsolatedModelChainProfile(profile)) {
      const ownChain = this.getPriorityChain(profile);
      const inCatalog = this.resolveChainInCatalog(ownChain, catalog);
      return inCatalog.length > 0 || !catalog ? inCatalog : [...ownChain];
    }
    const profileChain = this.getPriorityChain(profile);
    const inProfile = this.resolveChainInCatalog(profileChain, catalog);

    const profileKey = profile?.trim().toLowerCase();
    const hasExplicitProfileChain = Boolean(profileKey && this.profileChains.has(profileKey));

    if (currentModel?.trim()) {
      if (inProfile.some((m) => this.match(m, currentModel))) {
        return inProfile;
      }
      if (!catalog && profileChain.some((m) => this.match(m, currentModel))) {
        return profileChain;
      }
      if (!hasExplicitProfileChain && this.legacyFallbackChain.some((m) => this.match(m, currentModel))) {
        const inLegacy = this.resolveChainInCatalog(this.legacyFallbackChain, catalog);
        return inLegacy.length > 0 ? inLegacy : [...this.legacyFallbackChain];
      }
      if (!hasExplicitProfileChain) {
        for (const otherChain of this.profileChains.values()) {
          if (otherChain.some((m) => this.match(m, currentModel))) {
            const inOther = this.resolveChainInCatalog(otherChain, catalog);
            return inOther.length > 0 ? inOther : [...otherChain];
          }
        }
      }
    }

    if (inProfile.length > 0) return inProfile;
    if (catalog && !this.hasLegacyOverride && !hasExplicitProfileChain && this.legacyFallbackChain.length > 0) {
      const inLegacy = this.resolveChainInCatalog(this.legacyFallbackChain, catalog);
      if (inLegacy.length > 0) return inLegacy;
    }
    return [];
  }

  isPreferredModel(model?: string, profile?: string): boolean {
    if (!model?.trim()) return false;
    if (profile) {
      const chain = this.getPriorityChain(profile);
      if (chain[0] && this.match(model, chain[0])) return true;
      const key = profile.trim().toLowerCase();
      if (this.profileChains.has(key)) return false;
      return !this.hasLegacyOverride && Boolean(this.preferredModel) && this.match(model, this.preferredModel);
    }
    if (this.preferredModel && this.match(model, this.preferredModel)) return true;
    for (const chain of this.profileChains.values()) {
      if (chain[0] && this.match(model, chain[0])) return true;
    }
    return false;
  }

  isFallbackModel(model?: string, profile?: string): boolean {
    if (!model?.trim()) return false;
    if (profile) {
      const chain = this.getPriorityChain(profile);
      if (chain.slice(1).some((entry) => this.match(model, entry))) return true;
      const key = profile.trim().toLowerCase();
      if (this.profileChains.has(key)) return false;
      return !this.hasLegacyOverride && Boolean(this.fallbackModel) && this.match(model, this.fallbackModel);
    }
    if (this.fallbackModel && this.match(model, this.fallbackModel)) return true;
    for (const chain of this.profileChains.values()) {
      if (chain.slice(1).some((entry) => this.match(model, entry))) return true;
    }
    return false;
  }

  isModelInCooldown(model: string, profile?: string): boolean {
    return Boolean(this.findCooldownEntry(model, this.now(), profile));
  }

  isInCooldown(modelOrProfile?: string): boolean {
    const now = this.now();
    this.pruneExpiredCooldowns(now);
    if (!modelOrProfile?.trim()) {
      return this.cooldowns.size > 0;
    }
    const key = modelOrProfile.trim().toLowerCase();
    if (this.profileChains.has(key)) {
      const chain = this.profileChains.get(key)!;
      return chain.some((model) => Boolean(this.findCooldownEntry(model, now, key)));
    }
    return Boolean(this.findCooldownEntry(modelOrProfile, now));
  }

  getActiveCooldowns(profile?: string): ActiveModelCooldown[] {
    const now = this.now();
    this.pruneExpiredCooldowns(now);
    const profileKey = profile?.trim().toLowerCase();
    const filterChain =
      profileKey && this.profileChains.has(profileKey)
        ? this.profileChains.get(profileKey)!
        : undefined;

    const active: ActiveModelCooldown[] = [];
    for (const entry of this.cooldowns.values()) {
      const entryIsDaemon = entry.profile?.trim().toLowerCase() === "daemon";
      if (profileKey === "daemon" && !entryIsDaemon) continue;
      if (profileKey && profileKey !== "daemon" && entryIsDaemon) continue;
      if (
        filterChain &&
        !filterChain.some((m) => this.match(m, entry.model)) &&
        entry.profile?.toLowerCase() !== profileKey
      ) {
        continue;
      }
      active.push({
        model: entry.model,
        ...(entry.fallbackModel ? { fallbackModel: entry.fallbackModel } : {}),
        ...(entry.profile ? { profile: entry.profile } : {}),
        reason: entry.reason,
        triggeredAt: entry.triggeredAt,
        cooldownUntil: entry.cooldownUntil,
        remainingMs: Math.max(0, entry.cooldownUntil - now),
      });
    }
    active.sort((a, b) => a.triggeredAt - b.triggeredAt || a.model.localeCompare(b.model));
    return active;
  }

  getCooldownStatus(profile?: string): ModelCooldownStatus {
    const activeCooldowns = this.getActiveCooldowns(profile);
    if (activeCooldowns.length === 0) {
      const chain = profile ? this.getPriorityChain(profile) : this.legacyFallbackChain;
      return {
        active: false,
        model: chain[0] ?? this.preferredModel,
        fallbackModel: chain[1] ?? this.fallbackModel,
        remainingMs: 0,
        activeCooldowns: [],
      };
    }
    const first = activeCooldowns[0]!;
    return {
      active: true,
      model: first.model,
      fallbackModel: first.fallbackModel ?? "",
      reason: first.reason,
      triggeredAt: first.triggeredAt,
      cooldownUntil: first.cooldownUntil,
      remainingMs: first.remainingMs,
      activeCooldowns,
    };
  }

  clearCooldown(model?: string): void {
    if (!model?.trim()) {
      this.cooldowns.clear();
      this.observationWindows.clear();
      this.activeStudioHoldModels.clear();
      this.lastTemporaryModels.clear();
      this.retryCycles.clear();
      this.rotationCursors.clear();
      return;
    }
    for (const [key, entry] of this.cooldowns.entries()) {
      if (this.match(entry.model, model)) {
        this.cooldowns.delete(key);
      }
    }
    for (const key of [...this.retryCycles.keys()]) {
      const modelPart = key.slice(key.indexOf(":") + 1);
      if (this.match(modelPart, model)) this.retryCycles.delete(key);
    }
  }

  private isRetryCycleCandidate(model: string, profile?: string): boolean {
    const profileKey = profile?.trim().toLowerCase();
    if (profileKey && profileKey !== "worker" && profileKey !== "read-only") return false;
    if (this.fallbackChain.length <= 1) return false;
    if (!this.fallbackChain.some((entry) => this.match(entry, model))) return false;
    const tail = this.leafFallbackModel || this.fallbackChain[this.fallbackChain.length - 1]!;
    return !this.match(model, tail);
  }

  recordError(
    model: string | undefined,
    classified: ClassifiedError,
    context: ModelPriorityContext = {},
  ): { triggered: boolean; entry?: ModelCooldownEntry; fallbackModel?: string } {
    // M9.8 STW: never consume or write cooldowns while the network is frozen.
    if (this.isPauseFrozen()) return { triggered: false };
    if (!isPiRpcBackendId(context.backend)) {
      return { triggered: false };
    }
    if (!model?.trim()) {
      return { triggered: false };
    }
    const extraPatterns = this.quotaExhaustedPatterns;
    const errorText = [classified.message, classified.raw, classified.summary]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .join("\n");
    const quotaExhausted = isQuotaOrBillingExhaustedError(errorText, extraPatterns);
    // Quota exhaustion must cool down even when the upstream language leaves the category UNKNOWN.
    if (!quotaExhausted && !shouldTriggerModelCooldown(classified)) {
      return { triggered: false };
    }

    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const profileKey = context.profile?.trim().toLowerCase();
    const isolated = this.isIsolatedModelChainProfile(context.profile);
    const isLeafProfile = profileKey === "worker" || profileKey === "read-only";
    const pairs = this.errorHandling.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS;
    const studioPair = resolveWebStudioPair(model, pairs, "toStudio");
    const errCodes = extractGatewayHttpStatusCodes(errorText);
    // Only HTTP-200 / non-HTTP implicit degeneration borrows paired `-studio` self-heal.
    // Hard gateway errors (5xx/429/401, EOF, Bad Gateway) follow normal chain fallback.
    // Applies to any profile (including a leaf explicitly switched to a paired `*-web` model).
    const webDegeneration = Boolean(
      !isolated &&
        studioPair &&
        !quotaExhausted &&
        classified.category !== "RATE_LIMIT" &&
        errCodes.length === 0 &&
        !/\b429\b/.test(errorText) &&
        !/bad\s*gateway|internal\s*server|unexpected\s+eof|stream\s+reading|host_call_failed|protected\s+request\s+network|timed\s*out|timeout|fetch\s+failed/i.test(errorText),
    );

    const hasWorkerOverride = Boolean(
      context.workerName && this.getWorkerFallbackOverride(context.workerName)?.length,
    );
    const hasProfileOverride = Boolean(profileKey && this.profileFallbackOverrides.has(profileKey));
    let chain = this.resolveEffectiveChain(context.profile, context.catalog, model, context.workerName);
    let inChainIdx = chain.findIndex((m) => this.match(m, model));
    const isExtraFallback =
      !isolated && !this.hasLegacyOverride && this.isExtraFallbackModel(model, context.profile);

    // A paired `*-web` manually selected on a leaf can sit outside the automatic leaf chain;
    // implicit degeneration must still borrow its paired `-studio` self-heal.
    // Isolated profiles stay inside their own chain: off-chain manual models still get cooled
    // down, but never borrow a pairing or another pool as fallback.
    if (!isolated && inChainIdx < 0 && !isExtraFallback && !(webDegeneration && studioPair) && !hasWorkerOverride) {
      return { triggered: false };
    }
    // An explicitly requested model outside the leaf chain still cascades into the leaf chain
    // when the caller omits `profile` (leaf-default call sites) or is an explicit leaf profile.
    // Never borrow the leaf chain for an explicit non-leaf profile such as `orchestrator`,
    // or when the worker has an explicit per-worker fallback override.
    if (!hasWorkerOverride && isExtraFallback && (inChainIdx < 0 || !profileKey) && (!profileKey || isLeafProfile)) {
      const leafChain = this.profileChains.get("worker");
      if (leafChain?.length) {
        const resolvedLeaf = this.resolveChainInCatalog(leafChain, context.catalog);
        chain = resolvedLeaf.length > 0 ? resolvedLeaf : [...leafChain];
        inChainIdx = chain.findIndex((m) => this.match(m, model));
      }
    }

    const canonicalFailed =
      inChainIdx >= 0
        ? chain[inChainIdx]!
        : (() => {
            const found = this.findCatalog(context.catalog, model);
            return found
              ? `${found.provider}/${found.id}`
              : (this.normalize(model) ?? model.trim());
          })();

    // Multi-round transient retry cycle: before falling back to the paid tail, keep probing the
    // free/priority tier with a short cooldown for `cooldownRetryCyclesBeforeFallback` rounds.
    if (
      !quotaExhausted &&
      !webDegeneration &&
      this.cooldownRetryCyclesBeforeFallback > 0 &&
      this.isRetryCycleCandidate(model, context.profile)
    ) {
      const cycleKey = `${profileKey ?? "*"}:${this.countKey(model)}`;
      const cycles = this.retryCycles.get(cycleKey) ?? 0;
      if (cycles < this.cooldownRetryCyclesBeforeFallback) {
        this.retryCycles.set(cycleKey, cycles + 1);
        const entry: ModelCooldownEntry = {
          model: canonicalFailed,
          fallbackModel: "",
          ...(context.profile ? { profile: context.profile } : {}),
          reason: `TRANSIENT_RETRY_CYCLE:${cycles + 1}/${this.cooldownRetryCyclesBeforeFallback}: ${classified.message.slice(0, 140)}`,
          triggeredAt: now,
          cooldownUntil: now + this.retryCycleCooldownMs,
        };
        this.setCooldownEntry(entry);
        // Retry cycles stay on the same model: no fallback until the cycle budget is exhausted.
        return { triggered: true, entry };
      }
      this.retryCycles.delete(cycleKey);
    }

    // Configured orchestrator-head probe-back (short cooldown + observation window).
    const probeBackProfile = this.probeBack?.profile ?? "orchestrator";
    const isProbeBackHead =
      !isolated &&
      Boolean(this.probeBack) &&
      profileKey === probeBackProfile &&
      this.match(model, this.probeBack!.model);
    const baseDuration = quotaExhausted
      ? Math.max(this.quotaCooldownMs, this.cooldownMs, classified.retryAfterMs ?? 0)
      : Math.max(this.cooldownMs, classified.retryAfterMs ?? 0);
    const studioHoldMs = webDegeneration
      ? this.nextProgressiveStudioHoldMs(profileKey ?? "orchestrator", now)
      : STUDIO_HOLD_MS;
    if (webDegeneration && studioPair) {
      this.activeStudioHoldModels.set(profileKey ?? "orchestrator", studioPair);
    }
    const duration = webDegeneration
      ? studioHoldMs
      : isProbeBackHead && !quotaExhausted
        ? this.probeBack!.cooldownMs
        : baseDuration;
    if (isProbeBackHead && !quotaExhausted) {
      this.observationWindows.set(probeBackProfile, now + this.probeBack!.observationMs);
    }
    const inObservation =
      profileKey === probeBackProfile &&
      this.isInPingPongObservation(probeBackProfile, now) &&
      !isProbeBackHead;
    const excludedTemporary = inObservation
      ? this.lastTemporaryModels.get(probeBackProfile)
      : undefined;

    // Leaf extra-fallback models (explicit light models, rotation/overflow picks, ...) always
    // land on the configured leaf fallback model first, never on a primary chain head.
    const preferLeafSecondary =
      inChainIdx < 0 && isExtraFallback && (!profileKey || isLeafProfile);
    // Explicit off-chain model on the orchestrator prefers the chain terminal, never the head.
    const preferOrchestratorTerminal =
      inChainIdx < 0 && isExtraFallback && profileKey === "orchestrator";
    const isHealthy = (candidate: string): boolean =>
      !this.findCooldownEntry(candidate, now, context.profile) &&
      !(inObservation && this.match(candidate, excludedTemporary));
    let nextHealthy: string | undefined;
    if (isolated) {
      nextHealthy = chain.find(
        (candidate) => !this.match(candidate, canonicalFailed) && isHealthy(candidate),
      );
    } else if (webDegeneration && studioPair) {
      nextHealthy = studioPair;
    } else if (quotaExhausted && this.isFreeQuotaProtectedModel(model) && profileKey !== "daemon" && this.freeMutualBackupPool().length) {
      const pool = this.freeMutualBackupPool();
      const preferredFree = chain.find(
        (candidate) =>
          !this.match(candidate, model) &&
          pool.some((free) => this.match(free, candidate)) &&
          isHealthy(candidate),
      );
      nextHealthy =
        preferredFree ??
        pool.find((free) => !this.match(free, model) && isHealthy(free));
    } else if (inChainIdx >= 0) {
      // When a free-pool model hits a non-quota error and a free mutual-backup peer exists in
      // this chain (e.g. heavy-free on orchestrator -> k-free), prefer the healthy free peer
      // unless an explicit per-worker or profile-level fallback order override is active.
      if (
        !hasWorkerOverride &&
        !hasProfileOverride &&
        !quotaExhausted &&
        profileKey !== "daemon" &&
        this.freeMutualBackupPool().some((free) => this.match(free, model))
      ) {
        nextHealthy = this.freeMutualBackupPool().find(
          (free) =>
            !this.match(free, model) &&
            chain.some((c) => this.match(c, free)) &&
            isHealthy(free),
        );
      }
      if (!nextHealthy) {
        for (let i = inChainIdx + 1; i < chain.length; i += 1) {
          const candidate = chain[i]!;
          if (isHealthy(candidate)) {
            nextHealthy = candidate;
            break;
          }
        }
      }
      if (!nextHealthy) {
        for (let i = 0; i < inChainIdx; i += 1) {
          const candidate = chain[i]!;
          if (isHealthy(candidate)) {
            nextHealthy = candidate;
            break;
          }
        }
      }
    } else {
      // Wave 2.5 free-first: leaf off-chain/extra-fallback models cascade into the free-first
      // leaf chain before falling back to the paid tail.
      const orderedChain = preferLeafSecondary
        ? [
            ...chain.filter((candidate) => !this.match(candidate, this.leafFallbackModel)),
            ...chain.filter((candidate) => this.match(candidate, this.leafFallbackModel)),
          ]
        : preferOrchestratorTerminal
          ? [...chain].reverse()
          : chain;
      for (const candidate of orderedChain) {
        if (!this.match(candidate, canonicalFailed) && isHealthy(candidate)) {
          nextHealthy = candidate;
          break;
        }
      }
    }
    if (isProbeBackHead && nextHealthy) {
      this.lastTemporaryModels.set(probeBackProfile, nextHealthy);
    }

    const reason = webDegeneration
      ? `studio_hold_${Math.round(studioHoldMs / 1000)}s: ${classified.message.slice(0, 120)}`
      : isProbeBackHead && !quotaExhausted
        ? `${this.probeBack!.reason}: ${classified.message.slice(0, 120)}`
        : `${quotaExhausted ? "QUOTA_EXHAUSTED" : classified.category}: ${classified.message.slice(0, 160)}`;
    const entry: ModelCooldownEntry = {
      model: canonicalFailed,
      fallbackModel: nextHealthy ?? "",
      ...(context.profile ? { profile: context.profile } : {}),
      reason,
      triggeredAt: now,
      cooldownUntil: now + duration,
    };
    this.setCooldownEntry(entry);
    return {
      triggered: true,
      entry,
      ...(nextHealthy ? { fallbackModel: nextHealthy } : {}),
    };
  }

  recordManualFallback(
    fromModel: string | undefined,
    toModel: string | undefined,
    reason?: string,
    cooldownMinutes?: number,
    context: ModelPriorityContext = {},
  ): { triggered: boolean; entry?: ModelCooldownEntry } {
    // M9.8 STW P2-2: never write a manual-fallback cooldown while paused.
    if (this.isPauseFrozen()) return { triggered: false };
    if (!isPiRpcBackendId(context.backend)) {
      return { triggered: false };
    }
    if (!fromModel?.trim() || !toModel?.trim()) {
      return { triggered: false };
    }
    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const candidateChains: string[][] = [
      this.resolveEffectiveChain(context.profile, context.catalog, fromModel, context.workerName),
    ];
    if (!context.profile?.trim()) {
      for (const otherChain of this.profileChains.values()) {
        const resolved = this.resolveChainInCatalog(otherChain, context.catalog);
        candidateChains.push(resolved.length > 0 ? resolved : [...otherChain]);
      }
      if (this.legacyFallbackChain.length > 0) {
        const resolvedLegacy = this.resolveChainInCatalog(this.legacyFallbackChain, context.catalog);
        candidateChains.push(
          resolvedLegacy.length > 0 ? resolvedLegacy : [...this.legacyFallbackChain],
        );
      }
    }

    let matchedChain: string[] | undefined;
    let fromIdx = -1;
    let toIdx = -1;
    for (const chain of candidateChains) {
      const fIdx = chain.findIndex((m) => this.match(m, fromModel));
      const tIdx = chain.findIndex((m) => this.match(m, toModel));
      if (fIdx >= 0 && tIdx > fIdx) {
        matchedChain = chain;
        fromIdx = fIdx;
        toIdx = tIdx;
        break;
      }
    }
    if (!matchedChain || fromIdx < 0 || toIdx <= fromIdx) {
      return { triggered: false };
    }

    const duration =
      typeof cooldownMinutes === "number" && Number.isFinite(cooldownMinutes) && cooldownMinutes > 0
        ? Math.round(cooldownMinutes * 60_000)
        : this.cooldownMs;
    const entry: ModelCooldownEntry = {
      model: matchedChain[fromIdx]!,
      fallbackModel: matchedChain[toIdx]!,
      ...(context.profile ? { profile: context.profile } : {}),
      reason: reason?.trim() || "manual fallback from higher-priority model",
      triggeredAt: now,
      cooldownUntil: now + duration,
    };
    this.setCooldownEntry(entry);
    return { triggered: true, entry };
  }

  selectDefaultModel(
    catalog?: readonly ModelCatalogEntry[],
    profile?: string,
    backend?: string,
    context?: ModelSelectionContext,
  ): DefaultModelSelection {
    if (!isPiRpcBackendId(backend)) {
      return {};
    }
    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const hasWorkerOverride = Boolean(
      context?.workerName && this.getWorkerFallbackOverride(context.workerName)?.length,
    );
    if (this.isIsolatedModelChainProfile(profile)) {
      const ownChain = this.resolveEffectiveChain(profile, catalog, undefined, context?.workerName);
      const head = ownChain[0];
      const healthy = ownChain.find(
        (candidate) => !this.findCooldownEntry(candidate, now, profile),
      );
      if (!healthy) {
        return {
          ...(head ? { preferredModel: head } : {}),
          reason: ownChain.length === 0 ? "isolated_model_chain_empty" : "all_models_in_cooldown",
        };
      }
      return {
        model: healthy,
        ...(head ? { preferredModel: head } : {}),
        ...(healthy === head || !head ? {} : { fallbackFrom: head, reason: "preferred_model_in_cooldown" }),
      };
    }

    const profileKey = profile?.trim().toLowerCase();
    const hasExplicitProfileChain = Boolean(profileKey && this.profileChains.has(profileKey));
    const hasLeafPolicy =
      Boolean(this.primaryModel) ||
      this.fallbackChain.length > 0 ||
      Boolean(this.heavySlot) ||
      this.rotationPools.length > 0 ||
      Boolean(this.overflow);
    const isLeafProfile = !profileKey || profileKey === "worker" || profileKey === "read-only";
    // Leaf scheduling only applies when no explicit chain was configured for this profile.
    const hasProfileOverride = Boolean(profileKey && this.profileFallbackOverrides.has(profileKey));
    const explicitLeafChain =
      profileKey === "worker" || profileKey === "read-only"
        ? hasProfileOverride ||
          Boolean(this.modelPolicy.profileChains?.[profileKey]) ||
          Boolean(
            this.modelPolicy.fallbackChain?.length &&
              (this.modelPolicy.profileChains?.[profileKey]?.length ?? 0) > 0,
          )
        : false;
    if (!hasWorkerOverride && isLeafProfile && hasLeafPolicy && !explicitLeafChain) {
      return this.selectLeafModel(catalog, profile, this.effectiveCounts(context), now);
    }

    const chain = this.resolveEffectiveChain(profile, catalog, undefined, context?.workerName);
    if (chain.length === 0) {
      return {};
    }

    const preferred = chain[0]!;
    // A `studio_hold_` cooldown on the preferred model is only created by an explicit
    // manual `*-web` switch followed by implicit degeneration; honoring it for any profile
    // never auto-selects `*-web` (the hold target is always the paired `-studio` model).
    const holdEntry = this.findCooldownEntry(preferred, now, profile);
    if (holdEntry && /studio_hold_/.test(holdEntry.reason)) {
      const studio = resolveWebStudioPair(
        preferred,
        this.errorHandling.webToStudioPairs ?? DEFAULT_WEB_TO_STUDIO_PAIRS,
        "toStudio",
      );
      if (studio && !this.findCooldownEntry(studio, now, profile)) {
        return { model: studio, preferredModel: preferred, reason: "studio_hold" };
      }
    }
    for (let i = 0; i < chain.length; i += 1) {
      const candidate = this.normalizeLeafWebModelForProfile(chain[i]!, profile);
      if (!this.findCooldownEntry(candidate, now, profile)) {
        if (i === 0) {
          return {
            model: candidate,
            preferredModel: preferred,
          };
        }
        return {
          model: candidate,
          preferredModel: preferred,
          fallbackFrom: preferred,
          reason: "preferred_model_in_cooldown",
        };
      }
    }

    let soonest = chain[0]!;
    let soonestUntil = this.findCooldownEntry(soonest, now, profile)?.cooldownUntil ?? Infinity;
    for (let i = 1; i < chain.length; i += 1) {
      const candidate = chain[i]!;
      const until = this.findCooldownEntry(candidate, now, profile)?.cooldownUntil ?? Infinity;
      if (until < soonestUntil) {
        soonest = candidate;
        soonestUntil = until;
      }
    }
    return {
      model: soonest,
      preferredModel: preferred,
      ...(this.match(soonest, preferred) ? {} : { fallbackFrom: preferred }),
      reason: "all_models_in_cooldown",
    };
  }

  shouldRecoverToPreferred(
    binding: WorkerBindingModelLike,
    catalog?: readonly ModelCatalogEntry[],
  ): string | undefined {
    if (!isPiRpcBackendId(backendOrUndefined(binding))) return undefined;
    if (binding.pinnedModel === true) return undefined;
    if (!binding.fallbackFrom) return undefined;

    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const chain = this.resolveEffectiveChain(
      binding.profile,
      catalog,
      binding.model ?? binding.preferredModel ?? binding.fallbackFrom,
    );

    const originalPreferred = this.normalize(binding.preferredModel ?? binding.fallbackFrom);
    if (this.isIsolatedModelChainProfile(binding.profile) && originalPreferred && !chain.some((m) => this.match(m, originalPreferred))) {
      return undefined;
    }
    if (
      originalPreferred &&
      !chain.some((m) => this.match(m, originalPreferred)) &&
      !this.match(binding.model, originalPreferred)
    ) {
      // Off-chain explicit preferred: recover to it once its cooldown is over; while it is still
      // cooling down do NOT fall through into the chain loop and silently switch the node to
      // some other chain head.
      if (this.findCooldownEntry(originalPreferred, now, binding.profile)) {
        return undefined;
      }
      const found = this.findCatalog(catalog, originalPreferred);
      return found ? `${found.provider}/${found.id}` : originalPreferred;
    }

    if (chain.length > 0 && binding.model) {
      const currentIdx = chain.findIndex((m) => this.match(m, binding.model!));
      if (currentIdx > 0) {
        for (let i = 0; i < currentIdx; i += 1) {
          const candidate = chain[i]!;
          if (!this.findCooldownEntry(candidate, now, binding.profile)) {
            return candidate;
          }
        }
        return undefined;
      }
      if (currentIdx === 0) {
        return undefined;
      }
    }

    if (
      originalPreferred &&
      !this.match(binding.model, originalPreferred) &&
      !this.findCooldownEntry(originalPreferred, now, binding.profile)
    ) {
      const found = this.findCatalog(catalog, originalPreferred);
      return found ? `${found.provider}/${found.id}` : originalPreferred;
    }

    return undefined;
  }
}

function backendOrUndefined(binding: WorkerBindingModelLike): string | undefined {
  return binding.backend;
}
