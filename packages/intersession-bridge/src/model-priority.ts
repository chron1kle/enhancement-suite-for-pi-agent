import type {
  ActiveModelCooldown,
  ClassifiedError,
  ModelCooldownEntry,
  ModelCooldownStatus,
  WorkerBinding,
  WorkerThinkingLevel,
} from "./types.ts";
import type {
  AutoFallbackSuppressionDecision,
  DefaultModelSelection,
  InPlaceErrorRetryDecision,
  ModelCatalogEntry,
  ModelPriorityContext,
  ModelStrategyProvider,
  TurnSettlementContext,
  TurnSettlementDecision,
} from "./spi.ts";

export type {
  AutoFallbackSuppressionDecision,
  DefaultModelSelection,
  InPlaceErrorRetryDecision,
  ModelCatalogEntry,
  ModelPriorityContext,
  ModelStrategyProvider,
  TurnSettlementContext,
  TurnSettlementDecision,
} from "./spi.ts";

/** Default cooldown duration: 8 minutes (within the 5-10 minute target window). */
export const DEFAULT_MODEL_COOLDOWN_MS = 8 * 60 * 1_000;

export const DEFAULT_THINKING_LEVEL: WorkerThinkingLevel = "xhigh";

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

export interface ModelPriorityOptions {
  /** 2-tier override. When supplied without profileChains, applies as defaultChain. */
  preferredModel?: string;
  fallbackModel?: string;
  /** Optional per-profile ordered priority chains (highest priority first). */
  profileChains?: Record<string, readonly string[]>;
  /** Fallback chain for profiles not explicitly listed in profileChains. */
  defaultChain?: readonly string[];
  /** Extra models that can still trigger cooldown fallback into the effective chain. */
  extraFallbackModels?: readonly string[] | Record<string, readonly string[]>;
  /** Optional normalizer supplied by the policy plugin (e.g., alias migration). */
  normalizeModelId?: (model?: string) => string | undefined;
  /** Optional short label formatter supplied by the policy plugin. */
  formatShortModelLabel?: (model: string) => string;
  /** Default thinking level when requested level is omitted or invalid. */
  defaultThinkingLevel?: WorkerThinkingLevel;
  /** Optional policy hook to downgrade thinking level on terminal error (e.g., HTTP 400). */
  resolveThinkingDowngradeOnError?: (
    errorMessage: string,
    currentLevel: WorkerThinkingLevel,
    model?: string,
    backend?: string,
  ) => WorkerThinkingLevel | undefined;
  /** Optional policy hook to retry in-place on the same model after a transient pi-rpc error. */
  resolveInPlaceRetryOnError?: (
    errorMessage: string,
    attempt: number,
    model: string | undefined,
    profile?: string,
    backend?: string,
  ) => InPlaceErrorRetryDecision | undefined;
  /** Optional policy hook to suppress automatic cooldown/fallback and preserve session in place. */
  shouldSuppressAutoFallbackOnError?: (
    errorMessage: string,
    model: string | undefined,
    classified: ClassifiedError,
    context?: ModelPriorityContext,
  ) => AutoFallbackSuppressionDecision | boolean | undefined;
  /** Optional policy hook to withhold a turn settlement and retry (optionally via detour model). */
  evaluateTurnSettlement?: (
    context: TurnSettlementContext,
  ) => TurnSettlementDecision;
  cooldownMs?: number;
  now?: () => number;
}

const COOLDOWN_ERROR_CATEGORIES = new Set([
  "RATE_LIMIT",
  "UPSTREAM_5XX",
  "TIMEOUT",
  "MODEL_NOT_FOUND",
  "AUTH",
]);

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

function bareModelId(fullOrBare: string): string {
  const idx = fullOrBare.indexOf("/");
  return idx >= 0 ? fullOrBare.slice(idx + 1) : fullOrBare;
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

export function modelsMatch(
  candidate: string | undefined,
  target: string | undefined,
  normalizer?: (model?: string) => string | undefined,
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

/** Find a catalog entry matching `target` (exact `provider/id` first, then bare id when target omits provider). */
export function findCatalogEntry(
  catalog: readonly ModelCatalogEntry[] | undefined,
  target: string | undefined,
  normalizer?: (model?: string) => string | undefined,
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
 * Extract explicitly declared supported thinking levels from model catalog metadata.
 * Returns `undefined` when metadata does not declare explicit level bounds (and reasoning !== false).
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
    // Align with @earendil-works/pi-ai getSupportedThinkingLevels sparse-override semantics:
    // base levels ["off","minimal","low","medium","high"] are enabled by default unless
    // explicitly mapped to null or empty string; "xhigh"/"max" are enabled only when mapped
    // to a non-null, non-empty value.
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
 * Clamp `requested` thinking level to the highest level supported by the model metadata
 * (or runtime `getAvailableThinkingLevels()` when metadata does not specify bounds).
 * Non-reasoning models (`reasoning === false`) are clamped to `"off"`.
 * Strictly scoped to `pi-rpc`; non-pi-rpc backends return `requested` untouched.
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
  // Pick the highest supported level <= desiredIdx.
  for (let i = supported.length - 1; i >= 0; i -= 1) {
    const candidate = supported[i]!;
    if (THINKING_LEVEL_ORDER.indexOf(candidate) <= desiredIdx) {
      return candidate;
    }
  }
  // If every supported level exceeds desired (e.g., desired="minimal" on ["low","medium"]),
  // pick the lowest supported level (or "off" if allowed and requested off).
  return supported[0]!;
}

/**
 * Decide whether a classified turn error indicates a model/HTTP/provider issue
 * that should put the failing model into cooldown.
 */
export function shouldTriggerModelCooldown(classified: ClassifiedError): boolean {
  if (COOLDOWN_ERROR_CATEGORIES.has(classified.category)) return true;
  if (classified.category === "CONTEXT_OVERFLOW") return false;
  return /\b(?:http|5\d\d|429|provider|model|upstream|api|network|fetch)\b/i.test(
    classified.message,
  );
}

/**
 * Manages profile-tiered model priority chains and per-model cascading cooldowns
 * for `pi-rpc` workers. Non-`pi-rpc` backends (such as `agy-cli`) are strictly isolated.
 */
export class ModelPriorityManager implements ModelStrategyProvider {
  readonly preferredModel: string;
  readonly fallbackModel: string;
  readonly cooldownMs: number;
  readonly normalizeModelId?: (model?: string) => string | undefined;
  readonly formatShortModelLabel?: (model: string) => string;
  private readonly now: () => number;
  private readonly hasLegacyOverride: boolean;
  private readonly defaultThinkingLevel: WorkerThinkingLevel;
  private readonly resolveThinkingDowngradeFn?: ModelPriorityOptions["resolveThinkingDowngradeOnError"];
  private readonly resolveInPlaceRetryFn?: ModelPriorityOptions["resolveInPlaceRetryOnError"];
  private readonly shouldSuppressAutoFallbackFn?: ModelPriorityOptions["shouldSuppressAutoFallbackOnError"];
  private readonly evaluateTurnSettlementFn?: ModelPriorityOptions["evaluateTurnSettlement"];
  private readonly extraFallbackModels?: readonly string[] | Record<string, readonly string[]>;
  private readonly profileChains = new Map<string, string[]>();
  private readonly baselineProfileChains = new Map<string, string[]>();
  private readonly workerFallbackOverrides = new Map<string, string[]>();
  private readonly profileFallbackOverrides = new Map<string, string[]>();
  private readonly defaultChain: string[];
  private readonly legacyFallbackChain: string[];
  private readonly cooldowns = new Map<string, ModelCooldownEntry>();
  private pauseGate?: () => boolean;

  /** Suppress cooldown writes while the soft pause gate is closed. */
  setPauseGate(gate?: () => boolean): void {
    this.pauseGate = gate;
  }

  /** Shift every active cooldown deadline by the elapsed pause duration. */
  shiftCooldowns(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
    for (const [key, entry] of this.cooldowns.entries()) {
      this.cooldowns.set(key, { ...entry, cooldownUntil: entry.cooldownUntil + deltaMs });
    }
  }

  setWorkerFallbackOverride(workerName: string, models?: readonly string[]): void {
    const key = workerName.trim().toLowerCase();
    if (!key) return;
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      this.workerFallbackOverrides.delete(key);
      return;
    }
    this.workerFallbackOverrides.set(key, cleaned);
  }

  getWorkerFallbackOverride(workerName: string): string[] | undefined {
    const key = workerName.trim().toLowerCase();
    if (!key) return undefined;
    const found = this.workerFallbackOverrides.get(key);
    return found ? [...found] : undefined;
  }

  clearWorkerFallbackOverride(workerName?: string): void {
    if (!workerName?.trim()) {
      this.workerFallbackOverrides.clear();
      return;
    }
    this.workerFallbackOverrides.delete(workerName.trim().toLowerCase());
  }

  setProfileFallbackChain(profile: string, models?: readonly string[]): void {
    const key = profile.trim().toLowerCase();
    if (!key) return;
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      this.profileFallbackOverrides.delete(key);
      // M10.15 U3-A P0-2: clearing an override restores the configured baseline chain.
      const baseline = this.baselineProfileChains.get(key);
      if (baseline) this.profileChains.set(key, [...baseline]);
      else this.profileChains.delete(key);
      return;
    }
    this.profileFallbackOverrides.set(key, cleaned);
    this.profileChains.set(key, cleaned);
  }

  clearProfileFallbackChains(): void {
    for (const key of [...this.profileChains.keys()]) {
      this.setProfileFallbackChain(key, undefined);
    }
    this.profileFallbackOverrides.clear();
  }

  getProfileFallbackChain(profile: string): string[] | undefined {
    const key = profile.trim().toLowerCase();
    if (!key) return undefined;
    const chain = this.profileChains.get(key);
    return chain ? [...chain] : undefined;
  }

  getEffectiveFallbackChain(profile?: string, workerName?: string): string[] {
    const workerKey = workerName?.trim().toLowerCase();
    if (workerKey) {
      const workerOverride = this.workerFallbackOverrides.get(workerKey);
      if (workerOverride && workerOverride.length > 0) return [...workerOverride];
    }
    return this.getPriorityChain(profile);
  }

  constructor(options: ModelPriorityOptions = {}) {
    this.normalizeModelId = options.normalizeModelId;
    this.formatShortModelLabel = options.formatShortModelLabel;
    this.defaultThinkingLevel = options.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL;
    this.resolveThinkingDowngradeFn = options.resolveThinkingDowngradeOnError;
    this.resolveInPlaceRetryFn = options.resolveInPlaceRetryOnError;
    this.shouldSuppressAutoFallbackFn = options.shouldSuppressAutoFallbackOnError;
    this.evaluateTurnSettlementFn = options.evaluateTurnSettlement;
    this.extraFallbackModels = options.extraFallbackModels;

    this.hasLegacyOverride =
      Boolean(options.preferredModel?.trim() || options.fallbackModel?.trim()) &&
      !options.profileChains;

    this.cooldownMs =
      options.cooldownMs !== undefined && options.cooldownMs > 0
        ? options.cooldownMs
        : resolveEnvCooldownMs();
    this.now = options.now ?? (() => Date.now());

    if (options.profileChains) {
      for (const [rawProfile, rawChain] of Object.entries(options.profileChains)) {
        const key = rawProfile.trim().toLowerCase();
        const cleaned = dedupeModels(rawChain, this.normalizeModelId);
        if (key && cleaned.length > 0) {
          this.profileChains.set(key, cleaned);
        }
      }
      const firstConfiguredChain = this.profileChains.values().next().value as string[] | undefined;
      for (const [key, chain] of this.profileChains.entries()) {
        this.baselineProfileChains.set(key, [...chain]);
      }
      this.defaultChain = options.defaultChain?.length
        ? dedupeModels(options.defaultChain, this.normalizeModelId)
        : firstConfiguredChain
          ? [...firstConfiguredChain]
          : [];

      const primaryChain = firstConfiguredChain ?? this.defaultChain;
      this.preferredModel =
        applyNormalizer(options.preferredModel, this.normalizeModelId) ??
        primaryChain[0] ??
        "";
      this.fallbackModel =
        applyNormalizer(options.fallbackModel, this.normalizeModelId) ??
        primaryChain[1] ??
        "";
    } else if (this.hasLegacyOverride) {
      this.preferredModel = applyNormalizer(options.preferredModel, this.normalizeModelId) ?? "";
      this.fallbackModel = applyNormalizer(options.fallbackModel, this.normalizeModelId) ?? "";
      const legacy = dedupeModels(
        [this.preferredModel, this.fallbackModel],
        this.normalizeModelId,
      );
      this.defaultChain = options.defaultChain?.length
        ? dedupeModels(options.defaultChain, this.normalizeModelId)
        : [...legacy];
    } else {
      this.defaultChain = options.defaultChain?.length
        ? dedupeModels(options.defaultChain, this.normalizeModelId)
        : [];
      this.preferredModel = this.defaultChain[0] ?? "";
      this.fallbackModel = this.defaultChain[1] ?? "";
    }

    this.legacyFallbackChain = dedupeModels(
      [this.preferredModel, this.fallbackModel],
      this.normalizeModelId,
    );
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
    if (!this.extraFallbackModels) return false;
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
    requested: WorkerThinkingLevel,
    modelMeta?: Partial<ModelCatalogEntry>,
    runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
    backend?: string,
  ): WorkerThinkingLevel {
    return clampThinkingLevelForModel(
      requested,
      modelMeta,
      runtimeAvailableLevels,
      backend,
      this.defaultThinkingLevel,
    );
  }

  resolveThinkingDowngradeOnError(
    errorMessage: string,
    currentLevel: WorkerThinkingLevel,
    model?: string,
    backend?: string,
  ): WorkerThinkingLevel | undefined {
    return this.resolveThinkingDowngradeFn?.(errorMessage, currentLevel, model, backend);
  }

  resolveInPlaceRetryOnError(
    errorMessage: string,
    attempt: number,
    model: string | undefined,
    profile?: string,
    backend?: string,
  ): InPlaceErrorRetryDecision | undefined {
    return this.resolveInPlaceRetryFn?.(errorMessage, attempt, model, profile, backend);
  }

  shouldSuppressAutoFallbackOnError(
    errorMessage: string,
    model: string | undefined,
    classified: ClassifiedError,
    context?: ModelPriorityContext,
  ): AutoFallbackSuppressionDecision | boolean | undefined {
    return this.shouldSuppressAutoFallbackFn?.(errorMessage, model, classified, context);
  }

  evaluateTurnSettlement(context: TurnSettlementContext): TurnSettlementDecision {
    return this.evaluateTurnSettlementFn?.(context);
  }

  private pruneExpiredCooldowns(now = this.now()): void {
    // P1-11: a freeze must not evict cooldowns whose wall-clock deadline passed.
    if (this.pauseGate?.()) return;
    for (const [key, entry] of this.cooldowns.entries()) {
      if (now >= entry.cooldownUntil) {
        this.cooldowns.delete(key);
      }
    }
  }

  private findCooldownEntry(model: string, now = this.now()): ModelCooldownEntry | undefined {
    this.pruneExpiredCooldowns(now);
    const direct = this.cooldowns.get(normalizeModelKey(model, this.normalizeModelId));
    if (direct) return direct;
    for (const entry of this.cooldowns.values()) {
      if (this.match(entry.model, model)) return entry;
    }
    return undefined;
  }

  private setCooldownEntry(entry: ModelCooldownEntry): void {
    const key = normalizeModelKey(entry.model, this.normalizeModelId);
    for (const [existingKey, existing] of this.cooldowns.entries()) {
      if (existingKey !== key && this.match(existing.model, entry.model)) {
        this.cooldowns.delete(existingKey);
      }
    }
    this.cooldowns.set(key, entry);
  }

  getPriorityChain(profile?: string): string[] {
    const key = profile?.trim().toLowerCase();
    if (key && this.profileChains.has(key)) {
      return [...this.profileChains.get(key)!];
    }
    return [...this.defaultChain];
  }

  getProfileChains(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [profile, chain] of this.profileChains.entries()) {
      out[profile] = [...chain];
    }
    return out;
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

  /**
   * Resolve the ordered chain that applies to `(profile, catalog, currentModel)`.
   * When a catalog lacks the profile's primary providers (e.g., offline/legacy test catalogs),
   * falls back gracefully to the configured 2-tier fallback chain if present in catalog.
   */
  private resolveEffectiveChain(
    profile?: string,
    catalog?: readonly ModelCatalogEntry[],
    currentModel?: string,
    workerName?: string,
  ): string[] {
    // M10.15 U3-A P2-3: a per-worker fallback override wins over the profile chain.
    const workerKey = workerName?.trim().toLowerCase();
    const workerOverride = workerKey ? this.workerFallbackOverrides.get(workerKey) : undefined;
    if (workerOverride && workerOverride.length > 0) {
      return this.resolveChainInCatalog(workerOverride, catalog);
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

  isModelInCooldown(model: string): boolean {
    return Boolean(this.findCooldownEntry(model, this.now()));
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
      return chain.some((model) => Boolean(this.findCooldownEntry(model, now)));
    }
    return Boolean(this.findCooldownEntry(modelOrProfile, now));
  }

  getActiveCooldowns(profile?: string): ActiveModelCooldown[] {
    const now = this.now();
    this.pruneExpiredCooldowns(now);
    const profileKey = profile?.trim().toLowerCase();
    const filterChain = profileKey && this.profileChains.has(profileKey)
      ? this.profileChains.get(profileKey)!
      : undefined;

    const active: ActiveModelCooldown[] = [];
    for (const entry of this.cooldowns.values()) {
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
      return;
    }
    for (const [key, entry] of this.cooldowns.entries()) {
      if (this.match(entry.model, model)) {
        this.cooldowns.delete(key);
      }
    }
  }

  /**
   * Record a turn error on `model`. Supports cascading multi-level cooldowns across
   * the profile's priority chain (strictly isolated to `pi-rpc`).
   */
  recordError(
    model: string | undefined,
    classified: ClassifiedError,
    context: ModelPriorityContext = {},
  ): { triggered: boolean; entry?: ModelCooldownEntry; fallbackModel?: string } {
    if (this.pauseGate?.()) return { triggered: false };
    if (!isPiRpcBackendId(context.backend)) {
      return { triggered: false };
    }
    if (!model?.trim()) {
      return { triggered: false };
    }
    if (!shouldTriggerModelCooldown(classified)) {
      return { triggered: false };
    }

    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const chain = this.resolveEffectiveChain(context.profile, context.catalog, model, context.workerName);
    const inChainIdx = chain.findIndex((m) => this.match(m, model));
    const isExtraFallback =
      !this.hasLegacyOverride && this.isExtraFallbackModel(model, context.profile);

    if (inChainIdx < 0 && !isExtraFallback) {
      return { triggered: false };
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

    const duration = Math.max(this.cooldownMs, classified.retryAfterMs ?? 0);
    // Pick the next healthy fallback: walk strictly lower tiers first (cascading downward),
    // then higher tiers if any higher-priority model's cooldown has already expired.
    let nextHealthy: string | undefined;
    if (inChainIdx >= 0) {
      for (let i = inChainIdx + 1; i < chain.length; i += 1) {
        const candidate = chain[i]!;
        if (!this.findCooldownEntry(candidate, now)) {
          nextHealthy = candidate;
          break;
        }
      }
      if (!nextHealthy) {
        for (let i = 0; i < inChainIdx; i += 1) {
          const candidate = chain[i]!;
          if (!this.findCooldownEntry(candidate, now)) {
            nextHealthy = candidate;
            break;
          }
        }
      }
    } else {
      // Explicit extra fallback model falls back to the highest healthy model in the profile chain.
      for (const candidate of chain) {
        if (!this.match(candidate, canonicalFailed) && !this.findCooldownEntry(candidate, now)) {
          nextHealthy = candidate;
          break;
        }
      }
    }

    const entry: ModelCooldownEntry = {
      model: canonicalFailed,
      fallbackModel: nextHealthy ?? "",
      ...(context.profile ? { profile: context.profile } : {}),
      reason: `${classified.category}: ${classified.message.slice(0, 160)}`,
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

  /**
   * Record a parent-initiated fallback from a higher-priority model to a lower-priority
   * model in the same chain.
   */
  recordManualFallback(
    fromModel: string | undefined,
    toModel: string | undefined,
    reason?: string,
    cooldownMinutes?: number,
    context: ModelPriorityContext = {},
  ): { triggered: boolean; entry?: ModelCooldownEntry } {
    if (this.pauseGate?.()) return { triggered: false };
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
      // Without an explicit profile, also check profile-specific & legacy chains so
      // preferredModel -> fallbackModel resolves properly.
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

  /**
   * Select the default model for a newly bound `pi-rpc` worker when the caller did not
   * explicitly specify a model. Non-`pi-rpc` backends return `{}` untouched.
   */
  selectDefaultModel(
    catalog?: readonly ModelCatalogEntry[],
    profile?: string,
    backend?: string,
    _context?: ModelPriorityContext,
  ): DefaultModelSelection {
    if (!isPiRpcBackendId(backend)) {
      return {};
    }
    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const chain = this.resolveEffectiveChain(profile, catalog);
    if (chain.length === 0) {
      return {};
    }

    const preferred = chain[0]!;
    for (let i = 0; i < chain.length; i += 1) {
      const candidate = chain[i]!;
      if (!this.findCooldownEntry(candidate, now)) {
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

    // All models in the available chain are currently in cooldown: pick the one whose
    // cooldown expires soonest (tie-break by highest priority) so binding degrades gracefully.
    let soonest = chain[0]!;
    let soonestUntil = this.findCooldownEntry(soonest, now)?.cooldownUntil ?? Infinity;
    for (let i = 1; i < chain.length; i += 1) {
      const candidate = chain[i]!;
      const until = this.findCooldownEntry(candidate, now)?.cooldownUntil ?? Infinity;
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

  /**
   * Return the highest-priority healthy model strictly above `binding.model` when this
   * `pi-rpc` worker is on a temporary cooldown fallback and was not explicitly pinned.
   */
  shouldRecoverToPreferred(
    binding: Pick<WorkerBinding, "model" | "preferredModel" | "fallbackFrom" | "pinnedModel"> &
      Partial<Pick<WorkerBinding, "profile" | "backend" | "name">>,
    catalog?: readonly ModelCatalogEntry[],
  ): string | undefined {
    if (!isPiRpcBackendId(binding.backend)) return undefined;
    if (binding.pinnedModel === true) return undefined;
    if (!binding.fallbackFrom) return undefined;

    const now = this.now();
    this.pruneExpiredCooldowns(now);

    const chain = this.resolveEffectiveChain(
      binding.profile,
      catalog,
      binding.model ?? binding.preferredModel ?? binding.fallbackFrom,
      binding.name,
    );

    // Handle temporary fallback from an explicit non-chain model.
    const originalPreferred = this.normalize(binding.preferredModel ?? binding.fallbackFrom);
    if (
      originalPreferred &&
      !chain.some((m) => this.match(m, originalPreferred)) &&
      !this.match(binding.model, originalPreferred) &&
      !this.findCooldownEntry(originalPreferred, now)
    ) {
      const found = this.findCatalog(catalog, originalPreferred);
      return found ? `${found.provider}/${found.id}` : originalPreferred;
    }

    if (chain.length > 0 && binding.model) {
      const currentIdx = chain.findIndex((m) => this.match(m, binding.model!));
      if (currentIdx > 0) {
        for (let i = 0; i < currentIdx; i += 1) {
          const candidate = chain[i]!;
          if (!this.findCooldownEntry(candidate, now)) {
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
      !this.findCooldownEntry(originalPreferred, now)
    ) {
      const found = this.findCatalog(catalog, originalPreferred);
      return found ? `${found.provider}/${found.id}` : originalPreferred;
    }

    return undefined;
  }
}

/**
 * Default pass-through model strategy mounted by the naked kernel when no policy
 * extension registers a ModelStrategyProvider.
 */
export class PassThroughModelStrategy implements ModelStrategyProvider {
  readonly cooldownMs = 0;
  readonly preferredModel = "";
  readonly fallbackModel = "";
  private readonly workerFallbackOverrides = new Map<string, string[]>();
  private readonly profileFallbackOverrides = new Map<string, string[]>();

  getPriorityChain(profile?: string): string[] {
    const key = profile?.trim().toLowerCase();
    if (!key) return [];
    return [...(this.profileFallbackOverrides.get(key) ?? [])];
  }

  setWorkerFallbackOverride(workerName: string, models?: readonly string[]): void {
    const key = workerName.trim().toLowerCase();
    if (!key) return;
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) this.workerFallbackOverrides.delete(key);
    else this.workerFallbackOverrides.set(key, cleaned);
  }

  getWorkerFallbackOverride(workerName: string): string[] | undefined {
    const found = this.workerFallbackOverrides.get(workerName.trim().toLowerCase());
    return found ? [...found] : undefined;
  }

  clearWorkerFallbackOverride(workerName?: string): void {
    if (!workerName?.trim()) this.workerFallbackOverrides.clear();
    else this.workerFallbackOverrides.delete(workerName.trim().toLowerCase());
  }

  setProfileFallbackChain(profile: string, models?: readonly string[]): void {
    const key = profile.trim().toLowerCase();
    if (!key) return;
    const cleaned = (models ?? []).map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) this.profileFallbackOverrides.delete(key);
    else this.profileFallbackOverrides.set(key, cleaned);
  }

  getProfileFallbackChain(profile: string): string[] | undefined {
    const found = this.profileFallbackOverrides.get(profile.trim().toLowerCase());
    return found ? [...found] : undefined;
  }

  clearProfileFallbackChains(): void {
    this.profileFallbackOverrides.clear();
  }

  getEffectiveFallbackChain(profile?: string, workerName?: string): string[] {
    const workerKey = workerName?.trim().toLowerCase();
    if (workerKey) {
      const workerOverride = this.workerFallbackOverrides.get(workerKey);
      if (workerOverride && workerOverride.length > 0) return [...workerOverride];
    }
    const profileKey = profile?.trim().toLowerCase();
    return profileKey ? [...(this.profileFallbackOverrides.get(profileKey) ?? [])] : [];
  }

  getProfileChains(): Record<string, string[]> {
    return {};
  }

  isPreferredModel(): boolean {
    return false;
  }

  isFallbackModel(): boolean {
    return false;
  }

  isModelInCooldown(): boolean {
    return false;
  }

  isInCooldown(): boolean {
    return false;
  }

  getActiveCooldowns(): ActiveModelCooldown[] {
    return [];
  }

  getCooldownStatus(): ModelCooldownStatus {
    return {
      active: false,
      model: "",
      fallbackModel: "",
      remainingMs: 0,
      activeCooldowns: [],
    };
  }

  clearCooldown(): void {}

  selectDefaultModel(
    _catalog?: readonly ModelCatalogEntry[],
    _profile?: string,
    _backend?: string,
    _context?: ModelPriorityContext,
  ): DefaultModelSelection {
    return {};
  }

  clampThinkingLevel(
    requested: WorkerThinkingLevel,
    modelMeta?: Partial<ModelCatalogEntry>,
    runtimeAvailableLevels?: readonly WorkerThinkingLevel[],
    backend?: string,
  ): WorkerThinkingLevel {
    return clampThinkingLevelForModel(requested, modelMeta, runtimeAvailableLevels, backend);
  }

  recordError(): { triggered: false } {
    return { triggered: false };
  }

  recordManualFallback(): { triggered: false } {
    return { triggered: false };
  }

  shouldRecoverToPreferred(): string | undefined {
    return undefined;
  }

  resolveInPlaceRetryOnError(
    _errorMessage: string,
    _attempt: number,
    _model: string | undefined,
    _profile?: string,
    _backend?: string,
  ): InPlaceErrorRetryDecision | undefined {
    return undefined;
  }

  shouldSuppressAutoFallbackOnError(
    _errorMessage: string,
    _model: string | undefined,
    _classified: ClassifiedError,
    _context?: ModelPriorityContext,
  ): AutoFallbackSuppressionDecision | boolean | undefined {
    return undefined;
  }
}

export function formatCooldownStatusLines(status: ModelCooldownStatus): string[] {
  if (!status.active) return [];
  const entries: ActiveModelCooldown[] =
    status.activeCooldowns && status.activeCooldowns.length > 0
      ? status.activeCooldowns
      : [
          {
            model: status.model,
            ...(status.fallbackModel ? { fallbackModel: status.fallbackModel } : {}),
            reason: status.reason ?? "",
            triggeredAt: status.triggeredAt ?? 0,
            cooldownUntil: status.cooldownUntil ?? 0,
            remainingMs: status.remainingMs,
          },
        ];

  return entries.map((entry) => {
    const remainingSec = Math.ceil(entry.remainingMs / 1_000);
    const untilIso = entry.cooldownUntil ? new Date(entry.cooldownUntil).toISOString() : "unknown";
    const target = entry.fallbackModel || "exhausted";
    return `model-cooldown: ${entry.model} -> ${target} (remaining=${remainingSec}s, until=${untilIso}${entry.reason ? `, reason=${entry.reason}` : ""})`;
  });
}

export function formatCooldownStatusLine(status: ModelCooldownStatus): string | undefined {
  const lines = formatCooldownStatusLines(status);
  return lines.length > 0 ? lines.join("\n") : undefined;
}
