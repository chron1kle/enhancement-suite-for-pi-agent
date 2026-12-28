/**
 * Daemon L0 (turn-settlement reflex) and L1 (periodic patrol) coordination.
 *
 * Design contract:
 * - `pi-rpc` business sessions only. `agy-cli` is trust-exempt: no settlement withholding,
 *   no borrow/switch-back, no liveness patrol, no advisory steer.
 * - HTTP 200 soft rejection (zero tool calls, <= token budget, nothing pending) withholds the
 *   settlement, borrows the next healthy model once per turn and arms a 300_000ms probe-back timer.
 * - Network/gateway errors only borrow after the regular 2 in-place retries and the HTTP 400
 *   thinking downgrade are exhausted; a 5-minute observation window prevents ping-pong and the
 *   last temporary model is excluded from the next borrow.
 * - Idle turns produce zero patrol work.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BRIDGE_SPI_SYMBOL,
  buildDelegationModePolicy,
  createModelSelectabilityPredicate,
  getOrCreateBridgeSpiRegistry,
  type DaemonConfigSpec,
  type ModePolicy,
  type PauseStateSnapshot,
  type SessionChangedInfo,
} from "./index.ts";
import {
  applyPauseStateSnapshot,
  getPausedOffsetMs,
  getPauseStateSnapshot,
  isStwPaused,
  logicalNow,
  setPauseHostProvider,
  type PauseClockHostLike,
  type PauseTransition,
} from "./pause-clock.ts";
export { logicalNow, isStwPaused, getPausedOffsetMs, getPauseStateSnapshot };
export type { PauseStateSnapshot };
import {
  DAEMON_ROOT,
  DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD,
  DaemonL0Control,
  isShippedPackageDir,
  readLayeredOverridesSignature,
  resolveDaemonStateDir,
  resolveDaemonPath,
  resolveMetaMemoryDir,
  resolveSafePersistentRoot,
  type PolicyOverride,
  type RuntimeBorrowState,
} from "./daemon-tools.ts";
import { atomicWriteFileSync } from "./atomic-fs.ts";
import { assertSafeRootDir } from "./daemon-path.ts";
import { MetaMemoryStore, type ObservationInput } from "./meta-memory-store.ts";
import {
  DaemonPulseEngine,
  detectActionResultFailure,
  type DaemonPulseActionRequest,
  type DaemonPulseHostLike,
} from "./daemon-pulse.ts";
import {
  DelegationModelStrategy,
  isFreeQuotaProtectedModel,
  isPiRpcBackendId,
  isQuotaOrBillingExhaustedError,
  QUOTA_EXHAUSTED_HALT_MARKER,
  type BridgeKernelEventLike,
  type ErrorRoutingContextLike,
  type ErrorRoutingDecisionLike,
  type ErrorRoutingEscalationLike,
  type ModelPolicyConfig,
  type ModelStrategyProvider,
  type TurnSettlementContextLike,
  type TurnSettlementDecisionLike,
} from "./model-strategy.ts";

export const PROBE_BACK_MS = 300_000;
export const ANTI_PINGPONG_OBSERVATION_MS = 300_000;
export const DEFAULT_PATROL_CYCLE = 50;
export const DEFAULT_PATROL_CALL_THRESHOLD = 100;
export const DEFAULT_PATROL_ERROR_SPIKE = 3;
export const DEFAULT_IDLE_MS = 180_000;
/** Leaf workers above this context size (300k~400k band) trigger a segmented self-compaction reminder. */
export const DEFAULT_CONTEXT_HIGH_WATER = 350_000;
/** Pulse v3: daemon-only hard line. At/above this context the daemon switches model in place to stay alive. */
export const DEFAULT_DAEMON_SELF_SWITCH_THRESHOLD = 220_000;
/** Option 3a: keep-alive model for an oversized / degenerating daemon (configure via `daemonConfig`). */
export const DAEMON_SELF_PROTECT_MODEL = "";
/** Option 3a: thinking level paired with the keep-alive model. */
export const DAEMON_SELF_PROTECT_THINKING = "high";
export { BRIDGE_SPI_SYMBOL, DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD };

/** Bind the pure logical clock to the active BridgeHost's optional M9.8 pause SPI. */
setPauseHostProvider(() => activeDaemonHost() as PauseClockHostLike | undefined);

export function isAgyCliBackend(backend?: string): boolean {
  return (backend ?? "").trim().toLowerCase() === "agy-cli";
}

export interface TurnSettlementInput {
  backend?: string;
  profile?: string;
  /** Current worker model (used by the production `selectNextModel` detour selector). */
  currentModel?: string;
  httpStatus?: number;
  errorMessage?: string;
  toolCallCount?: number;
  outputTokens?: number;
  pendingAsk?: boolean;
  pendingBackground?: boolean;
  pendingSubtree?: boolean;
  softRejectTokenThreshold?: number;
  borrowCountInTurn?: number;
  previousBorrowedModel?: string;
  retriesExhausted?: boolean;
  thinkingDowngradeExhausted?: boolean;
  quotaHalted?: boolean;
  degenerationDetected?: boolean;
  degenerationReason?: string;
  degenerationMaxReplays?: number;
  /** M10.4b: true when the worker carries an active `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean;
  now?: number;
}

export interface TurnSettlementDecision {
  action: "settle" | "withhold_and_borrow";
  reason: string;
  probeBackAt?: number;
  observationUntil?: number;
  excludedModel?: string;
  /** M9.5: concrete next model for `switch_model` rescue (when a selector is wired). */
  targetModel?: string;
}

/**
 * Pure L0 decision. Kept side-effect free so tests can pin every branch without timers.
 */
export function evaluateTurnSettlement(input: TurnSettlementInput): TurnSettlementDecision {
  if (input.stoppedWaiting === true) {
    return { action: "settle", reason: "stopped_waiting" };
  }
  if (isAgyCliBackend(input.backend)) {
    return { action: "settle", reason: "agy-cli_trust_exemption" };
  }
  const now = input.now ?? Date.now();
  const isDegeneration = input.degenerationDetected === true;
  const maxBorrowBudget = isDegeneration
    ? (typeof input.degenerationMaxReplays === "number" &&
        Number.isFinite(input.degenerationMaxReplays) &&
        input.degenerationMaxReplays >= 1
          ? Math.floor(input.degenerationMaxReplays)
          : 2)
    : 1;
  if ((input.borrowCountInTurn ?? 0) >= maxBorrowBudget) {
    return { action: "settle", reason: "per_turn_borrow_budget_exhausted" };
  }

  const threshold =
    typeof input.softRejectTokenThreshold === "number" &&
    Number.isFinite(input.softRejectTokenThreshold)
      ? input.softRejectTokenThreshold
      : DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD;
  const errorText = (input.errorMessage ?? "").trim();
  const httpStatus = input.httpStatus ?? 200;
  const hasPending =
    Boolean(input.pendingAsk) || Boolean(input.pendingBackground) || Boolean(input.pendingSubtree);
  const toolCalls = input.toolCallCount ?? 0;
  const outputTokens = input.outputTokens ?? 0;

  // Bridge P1-5 static_fallback degeneration recovery (empty reply / short greeting) shares
  // the canonical L0 `soft_reject_empty_turn` settlement reason; judge / explicit degeneration
  // reasons stay verbatim so their diagnostics survive into activeBorrow/metrics.
  if (
    isDegeneration &&
    errorText.length === 0 &&
    httpStatus === 200 &&
    !input.pendingAsk
  ) {
    const degenerationReason = input.degenerationReason?.trim();
    return {
      action: "withhold_and_borrow",
      reason:
        degenerationReason?.startsWith("static_fallback:")
          ? "soft_reject_empty_turn"
          : degenerationReason || "implicit_degeneration_detected",
      probeBackAt: now + PROBE_BACK_MS,
    };
  }

  if (
    errorText.length === 0 &&
    httpStatus === 200 &&
    !hasPending &&
    toolCalls === 0 &&
    outputTokens <= threshold
  ) {
    return {
      action: "withhold_and_borrow",
      reason: "soft_reject_empty_turn",
      probeBackAt: now + PROBE_BACK_MS,
    };
  }

  const quotaHalted = Boolean(input.quotaHalted);
  const businessQuotaHalt = quotaHalted && input.profile !== "daemon";
  if (
    errorText.length > 0 &&
    Boolean(input.retriesExhausted) &&
    Boolean(input.thinkingDowngradeExhausted) &&
    !businessQuotaHalt
  ) {
    return {
      action: "withhold_and_borrow",
      reason: "network_gateway_retry_exhausted",
      probeBackAt: now + PROBE_BACK_MS,
      observationUntil: now + ANTI_PINGPONG_OBSERVATION_MS,
      ...(input.previousBorrowedModel ? { excludedModel: input.previousBorrowedModel } : {}),
    };
  }

  return { action: "settle", reason: businessQuotaHalt ? "quota_exhausted_halt" : "normal" };
}

export interface DaemonRuntimeOptions {
  rootDir?: string;
  now?: () => number;
  scheduleTimer?: (delayMs: number, onFire: () => void) => unknown;
  cancelTimer?: (handle: unknown) => void;
  /** Select the next healthy model; receives the excluded model and the settlement context. */
  selectNextModel?: (
    excludedModel?: string,
    context?: { profile?: string; currentModel?: string },
  ) => string | undefined;
  /**
   * Advisory sink; the optional target defaults to the resident daemon worker.
   * Returning `false` (sync or via Promise), throwing or rejecting marks delivery as failed;
   * any other return value is treated as success.
   */
  onAdvisory?: (message: string, target?: string) => unknown;
  /** Pulse v3 daemon-only hard line (220k by default; business profiles ignore it). */
  daemonSelfSwitchThreshold?: number;
  /** M10.2: enable background 5s silent-deadlock watcher (default: true when scheduleTimer is real). */
  enableSilentDeadlockWatch?: boolean;
  /** M10.2: optional silent-deadlock threshold in logical ms (default 15_000). */
  deadlockThresholdMs?: number;
  /** M10.2: optional silent-deadlock alert cooldown in logical ms (default 60_000). */
  deadlockCooldownMs?: number;
  /** M10.6: enable built-in `/freeze`-aware `tool_dwell_sec` tiered watchdog (default: true in prod). */
  enableToolDwellWatch?: boolean;
  /** M10.6: logical-clock warning threshold before alerting parent (default 300_000ms). */
  toolDwellWarnMs?: number;
  /** M10.6: logical-clock escalation threshold before alerting parent + rootActor (default 900_000ms). */
  toolDwellEscalateMs?: number;
  /** M10.6: per-(worker, toolKey/stage) logical-clock cooldown (default 300_000ms). */
  toolDwellCooldownMs?: number;
  /** Worker name that carries the resident daemon; also matches `event.worker` for self-protection. */
  targetDaemonWorker?: string;
  /** Called when the daemon must switch model in place to stay alive. */
  onDaemonModelSwitch?: (
    decision: Extract<DaemonSelfProtectionDecision, { action: "switch_model" }>,
  ) => void;
  /** Session-scoped daemon state directory (preferred over rootDir / env fallback). */
  stateDir?: string;
  /** Persistent cross-process meta-memory directory override. */
  metaMemoryDir?: string;
  /** Optional daemon runtime configuration (self-protect model / free cascade / thresholds). */
  daemonConfig?: DaemonConfigSpec;
  /** Optional data-driven free-quota protection predicate (defaults to the neutral helper). */
  isFreeQuotaProtectedModel?: (model?: string) => boolean;
  /** Keep-alive model for daemon self-protection (overrides `daemonConfig.selfProtectModel`). */
  selfProtectModel?: string;
  /** Thinking level paired with the keep-alive model. */
  selfProtectThinking?: string;
}

interface MetricsWriterOptions {
  rootDir?: string;
  stateDir?: string;
  now?: () => number;
}

class MetricsWriter {
  private readonly stateDir: string;
  private readonly now: () => number;
  constructor(options: MetricsWriterOptions = {}) {
    this.stateDir = resolveDaemonStateDir(options);
    this.now = options.now ?? (() => Date.now());
  }

  private get metricsFile(): string {
    return resolveDaemonPath("metrics.jsonl", this.stateDir);
  }

  append(event: { type: string; backend?: string; profile?: string; [key: string]: unknown }): void {
    const file = this.metricsFile;
    if (!existsSync(this.stateDir)) {
      mkdirSync(this.stateDir, { recursive: true });
    }
    appendFileSync(file, `${JSON.stringify({ at: this.now(), ...event })}\n`, "utf8");
  }

  read(limit = 500): Array<Record<string, unknown>> {
    const file = this.metricsFile;
    if (!existsSync(file)) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore torn tail
      }
    }
    const cap = Math.max(0, Math.floor(limit));
    return cap === 0 ? [] : out.slice(-cap);
  }
}

/** L0 settlement controller: turns pure decisions into borrow state + probe timers. */
export class DaemonSettlementController {
  private readonly options: DaemonRuntimeOptions;
  private readonly metrics: MetricsWriter;
  private readonly stateDir: string;
  private borrowCountInTurn = 0;
  private state: RuntimeBorrowState;
  private pausedAtWall: number | undefined;

  constructor(options: DaemonRuntimeOptions = {}) {
    this.options = options;
    this.metrics = new MetricsWriter(options);
    this.stateDir = resolveDaemonStateDir(options);
    const stateFile = resolveDaemonPath("runtime-state.json", this.stateDir);
    this.state = this.readStateFile(stateFile);
    // Expired borrows must never leak across restarts or sessions: clear + persist atomically.
    // M9.8 STW P1-2: while paused, inherit the pause-entry wall clock instead of clearing an
    // active borrow whose 300s probeBack deadline has passed in wall time but is frozen logically.
    const now = this.options.now?.() ?? Date.now();
    if (isStwPaused()) {
      this.pausedAtWall = getPauseStateSnapshot(now).pausedAt ?? now;
    } else {
      const borrow = this.state.activeBorrow;
      if (borrow && typeof borrow.probeBackAt === "number" && borrow.probeBackAt <= now) {
        this.state = { ...this.state, activeBorrow: undefined };
        this.persist();
      }
    }
  }

  private readStateFile(stateFile: string): RuntimeBorrowState {
    if (!existsSync(stateFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as RuntimeBorrowState)
        : {};
    } catch {
      return {};
    }
  }

  private persist(): void {
    if (!existsSync(this.stateDir)) mkdirSync(this.stateDir, { recursive: true });
    const file = resolveDaemonPath("runtime-state.json", this.stateDir);
    atomicWriteFileSync(file, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  getState(): RuntimeBorrowState {
    return this.state;
  }

  /** M9.8 STW: freeze the 300s probe-back clock and shift borrow/observation deadlines on resume. */
  onPauseStateChanged(
    snapshot: PauseStateSnapshot,
    wallNow = this.options.now?.() ?? Date.now(),
    transition = applyPauseStateSnapshot(snapshot, wallNow),
  ): PauseTransition {
    if (transition.paused) {
      if (this.pausedAtWall === undefined) {
        this.pausedAtWall = typeof snapshot?.pausedAt === "number" ? snapshot.pausedAt : wallNow;
      }
      return transition;
    }
    this.pausedAtWall = undefined;
    if (transition.pauseDurationMs > 0) this.shiftBorrowClocks(transition.pauseDurationMs);
    return transition;
  }

  private shiftBorrowClocks(deltaMs: number): void {
    const borrow = this.state.activeBorrow;
    const next: RuntimeBorrowState = { ...this.state };
    if (borrow) {
      next.activeBorrow = { ...borrow, probeBackAt: borrow.probeBackAt + deltaMs };
    }
    if (typeof next.observationUntil === "number") {
      next.observationUntil = next.observationUntil + deltaMs;
    }
    this.state = next;
    this.persist();
  }

  resetTurn(): void {
    this.borrowCountInTurn = 0;
  }

  settle(input: TurnSettlementInput): TurnSettlementDecision {
    if (input.stoppedWaiting === true) {
      return { action: "settle", reason: "stopped_waiting" };
    }
    if (isStwPaused()) return evaluateTurnSettlement(input);
    if (isAgyCliBackend(input.backend)) {
      return evaluateTurnSettlement(input); // trust exemption: no metrics, no state mutations
    }
    // M9.5 cross-repo fix: prefer the caller-provided per-turn borrow counter (the bridge settlement
    // hook derives it from the per-worker settlement-hold attempt) so one worker's borrow never
    // exhausts another worker's turn budget. Direct callers that omit the field keep using the
    // controller-wide counter, which mirrors the latest evaluated turn.
    const providedBorrowCount =
      typeof input.borrowCountInTurn === "number" && Number.isFinite(input.borrowCountInTurn)
        ? Math.max(0, Math.floor(input.borrowCountInTurn))
        : undefined;
    const effectiveBorrowCount = providedBorrowCount ?? this.borrowCountInTurn;
    const decision = evaluateTurnSettlement({
      ...input,
      borrowCountInTurn: effectiveBorrowCount,
      now: this.options.now?.() ?? input.now,
    });
    this.borrowCountInTurn = effectiveBorrowCount;
    this.metrics.append({
      type: "l0_settlement",
      backend: input.backend,
      profile: input.profile,
      action: decision.action,
      reason: decision.reason,
      toolCallCount: input.toolCallCount ?? 0,
      outputTokens: input.outputTokens ?? 0,
    });
    if (decision.action !== "withhold_and_borrow") {
      // Real non-error tool progress ends the borrowed segment and resets the controller-wide
      // counter when callers omit per-turn borrow counts (never resets on repeated empty/error turns).
      if (
        providedBorrowCount === undefined &&
        (input.toolCallCount ?? 0) > 0 &&
        !(input.errorMessage ?? "").trim()
      ) {
        this.borrowCountInTurn = 0;
      }
      return decision;
    }

    const nextModel = this.options.selectNextModel?.(decision.excludedModel, {
      profile: input.profile,
      currentModel: input.currentModel,
    });
    const now = this.options.now?.() ?? Date.now();
    this.state = {
      ...this.state,
      activeBorrow: {
        fromModel: decision.excludedModel ?? "",
        toModel: nextModel ?? "",
        reason: decision.reason,
        startedAt: now,
        probeBackAt: decision.probeBackAt ?? now + PROBE_BACK_MS,
      },
      ...(decision.observationUntil
        ? { observationUntil: decision.observationUntil }
        : {}),
      ...(nextModel ? { lastTemporaryModel: nextModel } : {}),
    };
    this.persist();
    this.borrowCountInTurn = effectiveBorrowCount + 1;

    const fire = this.options.scheduleTimer;
    if (fire) {
      fire(decision.probeBackAt ? Math.max(0, decision.probeBackAt - now) : PROBE_BACK_MS, () =>
        this.probeBack(),
      );
    }
    return nextModel ? { ...decision, targetModel: nextModel } : decision;
  }

  probeBack(): void {
    if (isStwPaused()) return;
    const previous = this.state.activeBorrow?.toModel;
    this.state = { ...this.state, activeBorrow: undefined };
    if (previous) this.state.lastTemporaryModel = previous;
    this.persist();
    this.metrics.append({ type: "l0_probe_back", profile: "daemon", model: previous ?? "" });
  }

  isInObservation(now = this.options.now?.() ?? Date.now()): boolean {
    const effectiveNow = this.pausedAtWall !== undefined ? Math.min(now, this.pausedAtWall) : now;
    return (
      typeof this.state.observationUntil === "number" &&
      effectiveNow < this.state.observationUntil
    );
  }

  /** Advisory steer is an independent-observer reminder, never a forced command. */
  advise(message: string, backend?: string): void {
    if (isAgyCliBackend(backend)) return;
    this.metrics.append({ type: "advisory_steer", backend, message });
    this.options.onAdvisory?.(`[Steer from Daemon] ${message}`);
  }
}

export interface BridgeEvent {
  type: string;
  backend?: string;
  profile?: string;
  worker?: string;
  model?: string;
  toolCallCount?: number;
  outputTokens?: number;
  /** Leaf worker context window usage; >= contextHighWater triggers a compaction reminder. */
  contextTokens?: number;
  error?: string;
  recentToolSummary?: string;
  /** M9.4 Item 5: mid-flight session report (`session_report` bridge signal). */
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
  /** Extension-side canonical name for the recent error excerpt. */
  recentErrorPreview?: string;
  /** Compatibility alias (formatter prefers `recentErrorPreview`). */
  recentErrorSnippet?: string;
  degenerationDetected?: boolean;
  degenerationReason?: string;
  /** Generic bridge-channel event kind (e.g. `error_escalation` / `error_routing_context`). */
  eventType?: string;
  /** Escalated error notifications are secondary snapshots; never double counted. */
  escalated?: boolean;
  at?: number;
  [key: string]: unknown;
}

export interface PatrolDecision {
  run: boolean;
  reason: string;
}

export interface PatrolTriggerOptions {
  cycle?: number;
  callThreshold?: number;
  errorSpike?: number;
  idleMs?: number;
  stepMs?: number;
  /** Configurable leaf context high-water; defaults to DEFAULT_CONTEXT_HIGH_WATER (350k). */
  contextHighWater?: number;
}

/** Pure trigger evaluation: idle turns never patrol. */
export function evaluatePatrolTrigger(
  stats: {
    events: number;
    toolCalls: number;
    errors: number;
    sinceActivityMs: number;
    contextTokens?: number;
  },
  options: PatrolTriggerOptions = {},
): PatrolDecision {
  const cycle = options.cycle ?? DEFAULT_PATROL_CYCLE;
  const calls = options.callThreshold ?? DEFAULT_PATROL_CALL_THRESHOLD;
  const spike = options.errorSpike ?? DEFAULT_PATROL_ERROR_SPIKE;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const highWater = options.contextHighWater ?? DEFAULT_CONTEXT_HIGH_WATER;
  if (stats.events <= 0) return { run: false, reason: "idle_zero_spin" };
  if (typeof stats.contextTokens === "number" && stats.contextTokens >= highWater) {
    return { run: true, reason: "context_high_water" };
  }
  if (stats.toolCalls === 0 && stats.errors === 0 && stats.sinceActivityMs >= idleMs) {
    return { run: false, reason: "idle_zero_spin" };
  }
  if (stats.errors >= spike) return { run: true, reason: "error_spike" };
  if (stats.toolCalls >= calls) return { run: true, reason: "call_threshold" };
  if (stats.events >= cycle) return { run: true, reason: "cycle" };
  if (stats.toolCalls > 0 && stats.sinceActivityMs <= 0) return { run: true, reason: "activity_delta" };
  return { run: false, reason: "below_threshold" };
}

// ---------------------------------------------------------------------------
// L1 incremental digest + daemon-only option-3a self-protection (pure decisions)
// ---------------------------------------------------------------------------

export interface PatrolStats {
  events: number;
  toolCalls: number;
  errors: number;
  contextTokens: number;
  reason: string;
  workers: string[];
  toolDeltas: Record<string, number>;
  peakByWorker: Record<string, number>;
  overLimitWorkers: string[];
  recentToolSummary?: string;
  recentErrorPreview?: string;
  digest: string;
  summary: string;
}

function clipText(value: string | undefined, maxChars: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxChars) return text;
  const budget = Math.max(2, maxChars - 1); // reserve one char for the ellipsis
  const head = Math.ceil(budget / 2);
  return `${text.slice(0, head)}…${text.slice(-(budget - head))}`;
}

/** Keep only the first and last lines of a new error excerpt, hard-capped to avoid log floods. */
export function formatErrorExcerpt(raw: string | undefined, maxChars = 120): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  if (lines.length === 1) return clipText(lines[0], maxChars);
  const budget = Math.max(20, maxChars);
  const head = clipText(lines[0], Math.ceil(budget / 2));
  const tail = clipText(lines[lines.length - 1], Math.floor(budget / 2));
  return `${head} …(共${lines.length}行)… ${tail}`;
}

/** Compact, high-signal incremental digest for L1 patrol wake-ups. */
export function formatPatrolDigest(stats: PatrolStats): string {
  const workers = stats.workers.length ? stats.workers.join(",") : "-";
  const deltas = stats.workers.length
    ? stats.workers.map((worker) => `${worker}+${stats.toolDeltas[worker] ?? 0}`).join(",")
    : "-";
  const over = stats.overLimitWorkers.length
    ? stats.overLimitWorkers.map((worker) => `${worker}=${stats.peakByWorker[worker] ?? 0}`).join(",")
    : "-";
  const parts = [
    `[L1增量摘要] 触发=${stats.reason || "unknown"}`,
    `事件=${stats.events}`,
    `工具增量=${stats.toolCalls}`,
    `错误=${stats.errors}`,
    `workers=${workers}`,
    `工具=${deltas}`,
    `ctx峰值=${stats.contextTokens}`,
    `越线=${over}`,
  ];
  if (stats.recentToolSummary) parts.push(`最近工具=${clipText(stats.recentToolSummary, 80)}`);
  if (stats.recentErrorPreview) parts.push(`新增异常=${formatErrorExcerpt(stats.recentErrorPreview, 120)}`);
  return parts.join(" | ");
}

export interface DaemonSelfProtectionInput {
  profile?: string;
  backend?: string;
  contextTokens?: number;
  degenerationDetected?: boolean;
  degenerationReason?: string;
  now?: number;
  switchThreshold?: number;
  /** Keep-alive model (defaults to the exported neutral constant; configure via `daemonConfig`). */
  selfProtectModel?: string;
  /** Thinking level paired with the keep-alive model. */
  selfProtectThinking?: string;
}

export type DaemonSelfProtectionDecision =
  | { action: "none"; reason: string }
  | {
      action: "switch_model";
      reason: string;
      contextTokens: number;
      model: string;
      thinkingLevel: string;
    };

const DEGENERATION_MARKER = /失忆|amnesia|空转|退化|degeneration|stuck|looping/i;

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Pure pulse-v3 daemon self-protection. The obsolete 160k `[SELF_COMPACT_REQUIRED]` branch is
 * gone: 2A traceless projection keeps the daemon's own context bounded without two-step
 * self-compaction. Only the 220k / degeneration hard line remains: switch in place to the
 * keep-alive model so the daemon can never go amnesic. Only `profile === "daemon"` and
 * non-agy-cli events are eligible; the leaf 350k high-water patrol and every business profile
 * stay untouched.
 */
export function evaluateDaemonSelfProtection(
  input: DaemonSelfProtectionInput,
): DaemonSelfProtectionDecision {
  if (isAgyCliBackend(input.backend)) return { action: "none", reason: "agy-cli_trust_exemption" };
  if ((input.profile ?? "").trim().toLowerCase() !== "daemon") {
    return { action: "none", reason: "profile_not_daemon" };
  }

  const switchLine = positiveOr(input.switchThreshold, DEFAULT_DAEMON_SELF_SWITCH_THRESHOLD);
  const ctx =
    typeof input.contextTokens === "number" && Number.isFinite(input.contextTokens)
      ? Math.max(0, Math.floor(input.contextTokens))
      : 0;

  const protectModel = input.selfProtectModel?.trim() || DAEMON_SELF_PROTECT_MODEL;
  if (!protectModel) return { action: "none", reason: "self_protect_model_unconfigured" };
  const protectThinking = input.selfProtectThinking?.trim() || DAEMON_SELF_PROTECT_THINKING;

  const degeneration =
    Boolean(input.degenerationDetected) || DEGENERATION_MARKER.test(input.degenerationReason ?? "");
  if (degeneration) {
    return {
      action: "switch_model",
      reason: input.degenerationDetected ? "degeneration_detected" : "degeneration_reason_marker",
      contextTokens: ctx,
      model: protectModel,
      thinkingLevel: protectThinking,
    };
  }
  if (ctx >= switchLine) {
    return {
      action: "switch_model",
      reason: "switch_threshold_exceeded",
      contextTokens: ctx,
      model: protectModel,
      thinkingLevel: protectThinking,
    };
  }
  return { action: "none", reason: "below_switch_threshold" };
}

export type DaemonBridgeObserverOptions = DaemonRuntimeOptions &
  PatrolTriggerOptions & {
    onPatrol?: (stats: PatrolStats) => void;
  };

/** L1 bridge observer: telemetry ingestion + periodic patrol + daemon-only 3a self-protection. */
export class DaemonBridgeObserver {
  private readonly metrics: MetricsWriter;
  private readonly now: () => number;
  private readonly observerOptions: DaemonBridgeObserverOptions;
  private readonly onPatrol?: (stats: PatrolStats) => void;
  private options: PatrolTriggerOptions;
  private events = 0;
  private toolCalls = 0;
  private errors = 0;
  private peakContextTokens = 0;
  private lastActivityAt: number;
  private readonly seenWorkers = new Set<string>();
  private readonly workerToolDeltas = new Map<string, number>();
  private readonly workerPeakContext = new Map<string, number>();
  private readonly overLimitWorkers = new Set<string>();
  private recentToolSummary = "";
  private recentErrorPreview = "";
  private selfProtectSwitched = false;

  constructor(options: DaemonBridgeObserverOptions = {}) {
    this.metrics = new MetricsWriter(options);
    this.now = options.now ?? (() => Date.now());
    this.observerOptions = options;
    this.onPatrol = options.onPatrol;
    this.options = options;
    this.lastActivityAt = this.now();
  }

  setOverrides(overrides: PolicyOverride[]): void {
    const step = overrides.find((entry) => entry.kind === "patrolStepMs");
    if (step && typeof step.value === "number") this.options = { ...this.options, stepMs: step.value };
  }

  private daemonTarget(): string {
    return this.observerOptions.targetDaemonWorker?.trim() || "daemon";
  }

  private isDaemonEvent(event: BridgeEvent): boolean {
    const target = this.daemonTarget();
    return (
      (event.profile ?? "").trim().toLowerCase() === "daemon" ||
      (Boolean(target) && event.worker === target)
    );
  }

  private applySelfProtection(event: BridgeEvent): void {
    if (isStwPaused()) return;
    const target = this.daemonTarget();
    const isDaemonEvent = this.isDaemonEvent(event);
    const decision = evaluateDaemonSelfProtection({
      profile: isDaemonEvent ? "daemon" : event.profile,
      backend: event.backend,
      contextTokens: event.contextTokens,
      degenerationDetected: event.degenerationDetected,
      degenerationReason: event.degenerationReason,
      switchThreshold: this.observerOptions.daemonSelfSwitchThreshold,
      selfProtectModel:
        this.observerOptions.selfProtectModel ?? this.observerOptions.daemonConfig?.selfProtectModel,
      selfProtectThinking:
        this.observerOptions.selfProtectThinking ?? this.observerOptions.daemonConfig?.selfProtectThinking,
    });
    if (decision.action !== "switch_model") return;
    if (this.selfProtectSwitched) return;
    this.selfProtectSwitched = true;
    const message =
      `[DAEMON_SELF_SWITCH] daemon 自身上下文 ${decision.contextTokens} tokens 触发 ${decision.reason}：` +
      `原地切换 ${decision.model}（thinkingLevel=${decision.thinkingLevel}）保活防失忆。`;
    this.metrics.append({
      type: "daemon_self_switch",
      reason: decision.reason,
      profile: "daemon",
      target,
      contextTokens: decision.contextTokens,
      model: decision.model,
      thinkingLevel: decision.thinkingLevel,
    });
    this.observerOptions.onDaemonModelSwitch?.(decision);
    this.observerOptions.onAdvisory?.(message, target);
  }

  onBridgeEvent(event: BridgeEvent): PatrolDecision {
    // M9.8 STW: freeze L1 patrol / 220k self-protection triggers while the pause gate is closed.
    if (isStwPaused()) return { run: false, reason: "stw_paused" };
    if (isAgyCliBackend(event.backend)) {
      return { run: false, reason: "agy-cli_trust_exemption" };
    }
    // M9.5 P1-2: escalated error notifications are secondary snapshots of an already-observed
    // error. Never double-count them in metrics / error-spike counters (or re-enter patrol).
    // Legacy bridge builds tunnel the same snapshots through generic `bridge_event` envelopes
    // (`error_escalation` / `error_routing_context`) — skip those channels too.
    const channelEventType =
      typeof event.eventType === "string" ? event.eventType.trim() : "";
    if (
      event.type === "worker_error_escalated" ||
      event.escalated === true ||
      (event.type === "bridge_event" &&
        (channelEventType === "error_escalation" ||
          channelEventType === "error_routing_context"))
    ) {
      return { run: false, reason: "worker_error_escalated" };
    }
    // `session_report` is a dedicated non-patrol signal (Option 1A): `memo` is a 0-token
    // ledger/metrics write and `alert` is coalesced by the pulse engine's wakeup inbox.
    // It must never inflate L1 patrol `events` / `toolCalls` thresholds.
    if (event.type === "session_report") {
      this.metrics.append({ ...event, type: "bridge_session_report" });
      return { run: false, reason: "session_report" };
    }
    // `worker_unbound` is a lifecycle signal (trigger cleanup is handled by the pulse engine);
    // it never counts as business activity and must not trigger an L1 patrol.
    if (event.type === "worker_unbound") {
      this.metrics.append({ ...event, type: "bridge_worker_unbound" });
      return { run: false, reason: "worker_unbound" };
    }
    this.metrics.append({ ...event, type: `bridge_${event.type}` });
    // M9.5 cross-version guard: old bridge processes may omit or mis-type `toolCallCount`.
    const calls =
      typeof event.toolCallCount === "number" && Number.isFinite(event.toolCallCount)
        ? Math.max(0, Math.floor(event.toolCallCount))
        : 0;
    const hasError = Boolean((event.error ?? "").trim());
    const worker = (event.worker ?? "").trim() || "unknown";
    this.events += 1;
    this.toolCalls += calls;
    if (hasError) this.errors += 1;
    this.seenWorkers.add(worker);
    if (calls > 0) this.workerToolDeltas.set(worker, (this.workerToolDeltas.get(worker) ?? 0) + calls);
    if (typeof event.contextTokens === "number" && Number.isFinite(event.contextTokens)) {
      const ctx = Math.floor(event.contextTokens);
      this.peakContextTokens = Math.max(this.peakContextTokens, ctx);
      this.workerPeakContext.set(worker, Math.max(this.workerPeakContext.get(worker) ?? 0, ctx));
      const highWater = this.options.contextHighWater ?? DEFAULT_CONTEXT_HIGH_WATER;
      if (ctx >= highWater) this.overLimitWorkers.add(worker);
    }
    if (event.recentToolSummary?.trim()) this.recentToolSummary = event.recentToolSummary.trim();
    // Canonical `recentErrorPreview` wins over the legacy `recentErrorSnippet` alias.
    const errorPreview =
      event.recentErrorPreview ?? event.recentErrorSnippet ?? (hasError ? event.error : undefined);
    if (errorPreview?.trim()) this.recentErrorPreview = errorPreview.trim();
    const hasOutputProgress =
      typeof event.outputTokens === "number" && Number.isFinite(event.outputTokens) && event.outputTokens > 0;
    if (
      calls > 0 ||
      hasError ||
      hasOutputProgress ||
      event.type === "tool_execution_end" ||
      Boolean(event.recentToolSummary?.trim())
    ) {
      this.lastActivityAt = this.now();
    }

    this.applySelfProtection(event);

    const decision = evaluatePatrolTrigger(
      {
        events: this.events,
        toolCalls: this.toolCalls,
        errors: this.errors,
        sinceActivityMs: this.now() - this.lastActivityAt,
        contextTokens: this.peakContextTokens,
      },
      this.options,
    );
    if (decision.run) {
      const stats: PatrolStats = {
        events: this.events,
        toolCalls: this.toolCalls,
        errors: this.errors,
        contextTokens: this.peakContextTokens,
        reason: decision.reason,
        workers: [...this.seenWorkers],
        toolDeltas: Object.fromEntries(this.workerToolDeltas),
        peakByWorker: Object.fromEntries(this.workerPeakContext),
        overLimitWorkers: [...this.overLimitWorkers],
        ...(this.recentToolSummary ? { recentToolSummary: this.recentToolSummary } : {}),
        ...(this.recentErrorPreview ? { recentErrorPreview: this.recentErrorPreview } : {}),
        digest: "",
        summary: "",
      };
      stats.digest = formatPatrolDigest(stats);
      stats.summary = `触发=${decision.reason} 工具增量=${this.toolCalls} 错误=${this.errors} 越线=${stats.overLimitWorkers.join(",") || "-"}`;
      this.onPatrol?.(stats);
      this.metrics.append({
        type: "l1_patrol",
        reason: decision.reason,
        profile: "daemon",
        contextTokens: this.peakContextTokens,
        digest: stats.digest,
        summary: stats.summary,
        workers: stats.workers,
        toolDeltas: stats.toolDeltas,
        overLimitWorkers: stats.overLimitWorkers,
      });
      this.events = 0;
      this.toolCalls = 0;
      this.errors = 0;
      this.peakContextTokens = 0;
      this.lastActivityAt = this.now();
      this.seenWorkers.clear();
      this.workerToolDeltas.clear();
      this.workerPeakContext.clear();
      this.overLimitWorkers.clear();
      this.recentToolSummary = "";
      this.recentErrorPreview = "";
    }
    return decision;
  }

  readMetrics(limit = 500): Array<Record<string, unknown>> {
    return this.metrics.read(limit);
  }
}

// ---------------------------------------------------------------------------
// P1-C: real-topology high-water patrol routing (never blind proxy)
// ---------------------------------------------------------------------------

/** Default root actor target when neither policy.topology nor options specify one. */
export const PATROL_ROOT_TARGET = "proxy";

/** Resolve the dynamic root actor from options / policy topology, defaulting to "proxy". */
export function resolvePatrolRootActor(
  policy?: { topology?: { rootActor?: string } },
  options?: { rootActor?: string },
): string {
  return (
    options?.rootActor?.trim() ||
    policy?.topology?.rootActor?.trim() ||
    PATROL_ROOT_TARGET
  );
}

export interface PatrolTopologyWorkerLike {
  name?: string;
  backend?: string;
  parent?: string;
  status?: string;
  lifecycle?: string;
  profile?: string;
  capabilityBook?: { selfCompaction?: boolean };
  selfCompaction?: boolean;
  contextTokens?: number;
}

export interface PatrolTopologyHostLike {
  listWorkers?: () => readonly PatrolTopologyWorkerLike[];
  getWorkersHealthSnapshot?: () => readonly PatrolTopologyWorkerLike[];
}

export interface PatrolHighWaterTarget {
  /** Concrete delivery target: the over-limit worker itself, a parent orchestrator, or rootActor. */
  target: string;
  /** Advisory is addressed only to over-limit workers that are the target itself. */
  direct: boolean;
  /** True when the target itself appears in `overLimitWorkers`. */
  selfOverLimit: boolean;
  /** Over-limit descendant workers routed up to this target. */
  childWorkers: string[];
  /** Advisory is routed up to a non-agy-cli, non-root parent orchestrator. */
  routedToParent: boolean;
  /** No usable parent existed; rootActor received the coordination request. */
  degradedToRoot: boolean;
  /** Over-limit worker names deduplicated and aggregated for this delivery. */
  overLimitWorkers: string[];
  /** Peak reported token count among the aggregated over-limit workers. */
  contextTokens: number;
  message: string;
}

function isPatrolRootTarget(name: string, rootActor = PATROL_ROOT_TARGET): boolean {
  const trimmed = name.trim().toLowerCase();
  const root = rootActor.trim().toLowerCase() || PATROL_ROOT_TARGET;
  return trimmed === root || trimmed === "root" || trimmed === PATROL_ROOT_TARGET;
}

function isPatrolOfflineWorker(worker?: PatrolTopologyWorkerLike): boolean {
  const status = (worker?.status ?? "").trim().toLowerCase();
  const lifecycle = (worker?.lifecycle ?? "").trim().toLowerCase();
  return (
    status === "offline" ||
    status === "stopped" ||
    status === "dead" ||
    status === "terminated" ||
    lifecycle === "offline" ||
    lifecycle === "stopped" ||
    lifecycle === "dead" ||
    lifecycle === "terminated" ||
    ["discarded", "suspended", "retired"].some((marker) => lifecycle.includes(marker))
  );
}

function supportsPatrolSelfCompaction(worker?: PatrolTopologyWorkerLike): boolean {
  const capability = worker?.capabilityBook?.selfCompaction ?? worker?.selfCompaction;
  return capability !== false;
}

function collectPatrolTopology(
  host?: PatrolTopologyHostLike,
): Map<string, PatrolTopologyWorkerLike> {
  const byName = new Map<string, PatrolTopologyWorkerLike>();
  const ingest = (rows: readonly PatrolTopologyWorkerLike[] | undefined): void => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const name = typeof row?.name === "string" ? row.name.trim() : "";
      if (!name) continue;
      const previous = byName.get(name);
      byName.set(
        name,
        previous
          ? {
              ...previous,
              ...row,
              capabilityBook: row.capabilityBook ?? previous.capabilityBook,
              selfCompaction: row.selfCompaction ?? previous.selfCompaction,
              contextTokens: row.contextTokens ?? previous.contextTokens,
            }
          : { ...row },
      );
    }
  };
  if (host) {
    try {
      ingest(host.listWorkers?.());
    } catch {
      // Live topology is best-effort; never break patrol on a host failure.
    }
    try {
      ingest(host.getWorkersHealthSnapshot?.());
    } catch {
      // Same for the health snapshot channel.
    }
  }
  return byName;
}

/** Walk the parent chain with cycle protection, skipping agy-cli / root / offline ancestors. */
function resolvePatrolParentOrchestrator(
  workerName: string,
  byName: Map<string, PatrolTopologyWorkerLike>,
  rootActor = PATROL_ROOT_TARGET,
): string | undefined {
  const seen = new Set<string>([workerName]);
  let cursor = (byName.get(workerName)?.parent ?? "").trim();
  while (cursor && !isPatrolRootTarget(cursor, rootActor) && !seen.has(cursor)) {
    seen.add(cursor);
    const info = byName.get(cursor);
    // P2: never steer an absent (GC'd) parent name; terminate and fall back to rootActor.
    if (info && !isAgyCliBackend(info.backend) && !isPatrolOfflineWorker(info)) return cursor;
    cursor = (info?.parent ?? "").trim();
  }
  return undefined;
}

function formatPatrolHighWaterMessage(
  input: {
    target: string;
    selfOverLimit: boolean;
    childWorkers: string[];
    degradedToRoot: boolean;
    overLimitWorkers: Array<{ name: string; tokens: number }>;
    contextTokens: number;
  },
  digest?: string,
): string {
  const names = input.overLimitWorkers.map((w) => w.name).join(", ");
  const children = input.childWorkers.join(", ");
  const detail = input.overLimitWorkers.map((w) => `${w.name}=${w.tokens}`).join(", ");
  const suffix = digest ? `\n${digest}` : "";
  if (input.selfOverLimit && input.childWorkers.length > 0) {
    // P2: receiver is ALSO over-limit; never claim "非接收者自身高水位".
    return (
      `你自身及下属节点 \`${children}\` 上下文已达高水位（峰值 ${input.contextTokens} tokens，明细：${detail}）。` +
      `请对下属节点先判断必要性、按需调用 worker_history(skeleton=true)（<=1600 字符零正文）查看阶段边界，` +
      `确有必要时通过 context_guidance（或 delegate_task.contextGuidance）发送非强制柔性建议，由子节点现场自主裁决；自身按需整理上下文。${suffix}`
    );
  }
  if (input.selfOverLimit) {
    return (
      `[${names}] 自身上下文已达 ${input.contextTokens} tokens（300k~400k 高水位），` +
      `请结合当前任务阶段自主评估是否整理（compact_prepare → compact_commit 多段不连续折叠，保活跃任务尾 K=6 思考链与关键锚点）。${suffix}`
    );
  }
  const reason = input.degradedToRoot
    ? "（无可用的非 agy-cli 非 root 父级 orchestrator，降级通知 root）"
    : "";
  return (
    `下属越限节点 \`${names}\` 上下文已达 ${input.contextTokens} tokens（非接收者自身高水位）。` +
    `请先判断是否有必要整理，按需调用 worker_history(skeleton=true)（<=1600 字符零正文）查看阶段边界，` +
    `确有必要时通过 context_guidance（或 delegate_task.contextGuidance）发送非强制柔性建议，由子节点现场自主裁决（勿直接催压）。` +
    `${reason}明细：${detail}。${suffix}`
  );
}

/**
 * Pure topology router for 350k high-water patrols (M10.2 P1-C parent-only upgrade).
 *
 * - Never steers leaf/non-root workers directly, even when `selfCompaction !== false`.
 * - Every non-root over-limit worker routes up to its nearest non-`agy-cli`, non-root,
 *   non-offline parent orchestrator present in the live topology, else dynamic `rootActor`
 *   (default `"proxy"`), so the parent decides whether to inspect `worker_history(skeleton=true)`
 *   and send an optional `context_guidance` advisory.
 * - Root actor over-limit notifies `rootActor` itself (`selfOverLimit: true`).
 * - Empty `overLimitWorkers` → return no routes (daemon has self-compaction disabled).
 */
export function resolvePatrolHighWaterTargets(
  stats: Pick<PatrolStats, "contextTokens" | "overLimitWorkers"> &
    Partial<Pick<PatrolStats, "peakByWorker" | "digest">>,
  host?: PatrolTopologyHostLike,
  defaultTarget = "daemon",
  rootActor = PATROL_ROOT_TARGET,
): PatrolHighWaterTarget[] {
  const rootTarget = rootActor.trim() || PATROL_ROOT_TARGET;
  const byName = collectPatrolTopology(host);
  const peakTokens = Math.max(0, Math.floor(stats.contextTokens ?? 0));
  const overLimit = [
    ...new Set(
      (stats.overLimitWorkers ?? [])
        .map((name) => (typeof name === "string" ? name.trim() : ""))
        .filter(Boolean),
    ),
  ];
  // P2: daemon self-compaction is disabled; never send compact_prepare without concrete
  // over-limit worker names. The caller still logs metrics and enqueues the patrol wakeup.
  if (overLimit.length === 0) return [];

  const grouped = new Map<
    string,
    {
      target: string;
      selfOverLimit: boolean;
      childWorkers: Set<string>;
      routedToParent: boolean;
      degradedToRoot: boolean;
      workers: Map<string, number>;
    }
  >();
  for (const name of overLimit) {
    const info = byName.get(name);
    const peak = stats.peakByWorker?.[name];
    const tokens =
      typeof peak === "number" && Number.isFinite(peak)
        ? Math.max(0, Math.floor(peak))
        : typeof info?.contextTokens === "number" && Number.isFinite(info.contextTokens)
          ? Math.max(0, Math.floor(info.contextTokens))
          : peakTokens;
    let target = rootTarget;
    let direct = false;
    let routedToParent = false;
    let degradedToRoot = false;
    if (isPatrolRootTarget(name, rootTarget)) {
      target = rootTarget;
      direct = true;
    } else {
      // M10.2 P1-C: strictly route every non-root over-limit worker to its parent
      // (nearest non-agy-cli, non-root, non-offline orchestrator, else dynamic rootActor).
      // Never bypass the parent to pressure leaf workers directly.
      const parent = resolvePatrolParentOrchestrator(name, byName, rootTarget);
      if (parent) {
        target = parent;
        routedToParent = true;
      } else {
        target = rootTarget;
        degradedToRoot = true;
      }
    }
    const existing = grouped.get(target);
    if (!existing) {
      grouped.set(target, {
        target,
        selfOverLimit: direct,
        childWorkers: new Set(direct ? [] : [name]),
        routedToParent,
        degradedToRoot,
        workers: new Map([[name, tokens]]),
      });
      continue;
    }
    existing.workers.set(name, Math.max(existing.workers.get(name) ?? 0, tokens));
    existing.selfOverLimit = existing.selfOverLimit || direct;
    if (!direct) existing.childWorkers.add(name);
    existing.routedToParent = existing.routedToParent || routedToParent;
    existing.degradedToRoot = existing.degradedToRoot || degradedToRoot;
  }

  return [...grouped.values()].map((group) => {
    const workers = [...group.workers.entries()].map(([name, tokens]) => ({ name, tokens }));
    const contextTokens = Math.max(...workers.map((w) => w.tokens));
    const childWorkers = [...group.childWorkers];
    return {
      target: group.target,
      direct: group.selfOverLimit && childWorkers.length === 0,
      selfOverLimit: group.selfOverLimit,
      childWorkers,
      routedToParent: group.routedToParent,
      degradedToRoot: group.degradedToRoot,
      overLimitWorkers: workers.map((w) => w.name),
      contextTokens,
      message: formatPatrolHighWaterMessage(
        {
          target: group.target,
          selfOverLimit: group.selfOverLimit,
          childWorkers,
          degradedToRoot: group.degradedToRoot && !group.selfOverLimit,
          overLimitWorkers: workers,
          contextTokens,
        },
        stats.digest,
      ),
    };
  });
}

export interface DaemonPolicyExtensions {
  daemonRuntime?: {
    softRejectTokenThreshold: number;
    patrolStepMs: number;
    activeOverrides: PolicyOverride[];
    probeBackMs: number;
    observationMs: number;
  };
}
export type DaemonAwarePolicy = ModePolicy & DaemonPolicyExtensions;

// ---------------------------------------------------------------------------
// M9.5 1A+2A: daemon full-tree error routing (evaluateErrorRouting)
// ---------------------------------------------------------------------------

/** Deadlock fallback timeout for a deferred error (matches the bridge default). */
export const ERROR_ROUTING_DEFER_TIMEOUT_MS = 180_000;
/** Maximum consecutive resident takeovers for one task before escalating to the parent. */
export const ERROR_ROUTING_MAX_TAKEOVERS = 2;

export interface ErrorRoutingTakeoverRecord {
  count: number;
  lastAt: number;
  escalated: boolean;
}

export interface ErrorRoutingWakeupInput {
  worker: string;
  taskId?: string;
  profile?: string;
  backend?: string;
  parent?: string;
  model?: string;
  reason?: string;
  summary?: string;
}

export interface ErrorEscalationSink {
  available(): boolean;
  /** Returns `true` on delivery, `false` (sync or via Promise) when escalation failed. */
  send(worker: string, payload: ErrorRoutingEscalationLike): boolean | Promise<boolean>;
}

export interface DaemonErrorRoutingHookOptions {
  strategy?: ModelStrategyProvider;
  now?: () => number;
  maxTakeovers?: number;
  timeoutMs?: number;
  enqueueWakeup?: (input: ErrorRoutingWakeupInput) => void;
  recordLedger?: (line: string) => void;
  escalationSink?: ErrorEscalationSink;
  onTakeover?: (info: { worker: string; taskId?: string; count: number }) => void;
  /** M9.5 P2-8: immediate fallback when the async escalation send returns false / rejects. */
  fallbackEscalate?: (info: {
    worker: string;
    payload: ErrorRoutingEscalationLike;
    failure: string;
  }) => void;
}

export interface DaemonErrorRoutingHook {
  evaluate(context: ErrorRoutingContextLike): ErrorRoutingDecisionLike;
  getTakeovers(): Record<string, ErrorRoutingTakeoverRecord>;
  /** M9.5 P2-2: restore takeover counters across a hot policy refresh (cap 2 not reset). */
  importTakeovers(records: Record<string, ErrorRoutingTakeoverRecord>): void;
  resetTakeovers(worker?: string): void;
}

/** Eligible pi-rpc business profiles: worker, read-only and every orchestrator level. */
export function isErrorRoutingEligibleProfile(profile?: string): boolean {
  const normalized = (profile ?? "").trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === "worker" || normalized === "read-only") return true;
  return normalized === "orchestrator" || normalized.startsWith("orchestrator-");
}

function errorRoutingExcerpt(text: string | undefined, maxChars = 180): string {
  return clipText(text, maxChars);
}

function isWholeChainInCooldown(
  strategy: ModelStrategyProvider | undefined,
  profile?: string,
): boolean {
  if (!strategy || typeof strategy.getPriorityChain !== "function") return false;
  const chain = strategy.getPriorityChain(profile);
  if (!Array.isArray(chain) || chain.length === 0) return false;
  return chain.every((model) => {
    try {
      return typeof strategy.isModelInCooldown === "function"
        ? strategy.isModelInCooldown(model, profile)
        : false;
    } catch {
      return false;
    }
  });
}

/**
 * M9.5 1A+2A pure-mechanism error routing hook. Synchronous arbitration invoked by the bridge
 * before parent error delivery:
 * - `*-free` QUOTA_EXHAUSTED_HALTED -> `deliver` (human pass-through) + silent pulse ledger;
 * - eligible pi-rpc technical errors -> `defer_to_resident` (daemon self-heal wakeup), max 2
 *   consecutive takeovers per task;
 * - over cap / whole-chain cooldown unrecoverable -> one-shot diagnostic escalation to parent
 *   (returns defer only when the escalation sink is available, otherwise fail-open deliver);
 * - agy-cli / non-eligible profiles / missing error -> `deliver`.
 */
export function createDaemonErrorRoutingHook(
  options: DaemonErrorRoutingHookOptions = {},
): DaemonErrorRoutingHook {
  const takeovers = new Map<string, ErrorRoutingTakeoverRecord>();
  const now = options.now ?? (() => Date.now());
  const maxTakeovers = Math.max(1, options.maxTakeovers ?? ERROR_ROUTING_MAX_TAKEOVERS);
  const timeoutMs = options.timeoutMs ?? ERROR_ROUTING_DEFER_TIMEOUT_MS;

  const evaluate = (context: ErrorRoutingContextLike): ErrorRoutingDecisionLike => {
    const at = now();
    const worker = (context?.worker ?? "").trim() || "unknown";
    const profile = (context?.profile ?? "").trim().toLowerCase();
    const backend = context?.backend;
    const errorMessage = (context?.errorMessage ?? "").trim();
    const taskId = context?.taskId?.trim() || undefined;
    const key = `${worker}:${taskId ?? "none"}`;

    // Fail-open: daemon/resident nodes, agy-cli (trust exempt), non-pi-rpc backends,
    // non-eligible profiles and empty error text always report directly.
    if (profile === "daemon" || context?.resident === worker) return "deliver";
    if (isAgyCliBackend(backend)) return "deliver";
    if (!isPiRpcBackendId(backend)) return "deliver";
    if (!isErrorRoutingEligibleProfile(profile)) return "deliver";
    if (!errorMessage) return "deliver";

    // M9.8 STW: hold eligible pi-rpc errors at the pause gate so the parent never sees a
    // cutover error, but never increment takeovers.count, enqueue a wakeup, or escalate.
    if (isStwPaused()) {
      return {
        action: "defer_to_resident",
        reason: "stw_paused_hold",
        timeoutMs: ERROR_ROUTING_DEFER_TIMEOUT_MS,
      };
    }

    // M9.5: two *-free models QUOTA_EXHAUSTED_HALTED stay a human decision: never swallow,
    // never auto-switch fallback; only leave a silent pulse ledger record.
    const isProtectedModel =
      typeof options.strategy?.isFreeQuotaProtectedModel === "function"
        ? options.strategy.isFreeQuotaProtectedModel(context.model)
        : isFreeQuotaProtectedModel(context.model);
    if (
      isProtectedModel &&
      (errorMessage.includes(QUOTA_EXHAUSTED_HALT_MARKER) ||
        isQuotaOrBillingExhaustedError(errorMessage))
    ) {
      try {
        options.recordLedger?.(
          `[${new Date(at).toISOString()}] event=quota_exhausted_halt worker=${worker}` +
            `${taskId ? ` task=${taskId}` : ""} model=${context.model ?? "-"} mode=human_pass_through source=error_routing`,
        );
      } catch {
        // Ledger failures never affect routing.
      }
      return "deliver";
    }

    const record = takeovers.get(key) ?? { count: 0, lastAt: at, escalated: false };
    const overCap = record.count >= maxTakeovers;
    const chainUnrecoverable = isWholeChainInCooldown(options.strategy, profile);
    if (overCap || chainUnrecoverable) {
      const reason = overCap ? "takeover_cap_exceeded" : "chain_cooldown_unrecoverable";
      const summary =
        `[daemon 升级] worker=${worker}${taskId ? ` task=${taskId}` : ""} profile=${profile || "-"} ` +
        `model=${context.model ?? "-"} attempt=${context.attempt ?? 0} takeovers=${record.count}/${maxTakeovers} ` +
        `reason=${reason}; error=${errorRoutingExcerpt(errorMessage, 160) || "-"}`;
      const payload: ErrorRoutingEscalationLike = {
        worker,
        ...(taskId ? { taskId } : {}),
        errorMessage,
        ...(context.classified ? { classifiedError: context.classified } : {}),
        reason,
        summary,
        diagnostic: {
          profile,
          backend: backend ?? "pi-rpc",
          model: context.model,
          parent: context.parent,
          resident: context.resident,
          attempt: context.attempt,
          takeovers: record.count,
          maxTakeovers,
          chainUnrecoverable,
          at,
        },
        at,
      };
      record.lastAt = at;
      const sink = options.escalationSink;
      if (!record.escalated && sink && sink.available()) {
        record.escalated = true;
        takeovers.set(key, record);
        // Async so the bridge's deferred record exists before the escalation clears it: the
        // parent then receives exactly ONE escalated notice with the diagnostic summary.
        const schedule = typeof queueMicrotask === "function"
          ? queueMicrotask
          : (fn: () => void) => setTimeout(fn, 0);
        schedule(() => {
          const handleFailure = (failure: string): void => {
            // P2-8: escalation delivery failed asynchronously -> reset the one-shot guard and
            // run the immediate fallback escalation instead of waiting for the 180s fail-open.
            record.escalated = false;
            record.lastAt = now();
            takeovers.set(key, record);
            try {
              options.fallbackEscalate?.({ worker, payload, failure });
            } catch {
              // Fallback escalation must never escape into the event loop.
            }
          };
          try {
            const result = sink.send(worker, payload);
            if (result && typeof (result as Promise<boolean>).then === "function") {
              void Promise.resolve(result).then(
                (ok) => {
                  if (ok === false) handleFailure("send_returned_false");
                },
                (error) =>
                  handleFailure(error instanceof Error ? error.message : "send_rejected"),
              );
            } else if (result === false) {
              handleFailure("send_returned_false");
            }
          } catch (error) {
            handleFailure(error instanceof Error ? error.message : "send_threw");
          }
        });
        return {
          action: "defer_to_resident",
          reason: `${reason}_escalated`,
          timeoutMs,
        };
      }
      takeovers.set(key, record);
      return "deliver";
    }

    record.count += 1;
    record.lastAt = at;
    takeovers.set(key, record);
    try {
      options.onTakeover?.({ worker, ...(taskId ? { taskId } : {}), count: record.count });
      options.enqueueWakeup?.({
        worker,
        ...(taskId ? { taskId } : {}),
        ...(context.profile ? { profile: context.profile } : {}),
        ...(backend ? { backend } : {}),
        ...(context.parent ? { parent: context.parent } : {}),
        ...(context.model ? { model: context.model } : {}),
        reason: "error_routing_defer_to_resident",
        summary: errorRoutingExcerpt(errorMessage, 180),
      });
    } catch {
      // Pulse wakeup failures never affect routing.
    }
    return {
      action: "defer_to_resident",
      reason: "daemon_error_takeover",
      timeoutMs,
    };
  };

  return {
    evaluate,
    getTakeovers(): Record<string, ErrorRoutingTakeoverRecord> {
      return Object.fromEntries(
        [...takeovers.entries()].map(([key, record]) => [key, { ...record }]),
      );
    },
    importTakeovers(records: Record<string, ErrorRoutingTakeoverRecord>): void {
      for (const [key, record] of Object.entries(records ?? {})) {
        if (!record || typeof record !== "object") continue;
        takeovers.set(key, {
          count:
            typeof record.count === "number" && Number.isFinite(record.count)
              ? Math.max(0, Math.floor(record.count))
              : 0,
          lastAt: typeof record.lastAt === "number" ? record.lastAt : now(),
          escalated: record.escalated === true,
        });
      }
    },
    resetTakeovers(worker?: string): void {
      if (!worker) {
        takeovers.clear();
        return;
      }
      const prefix = `${worker}:`;
      for (const key of [...takeovers.keys()]) {
        if (key.startsWith(prefix)) takeovers.delete(key);
      }
    },
  };
}

/** Maximum consecutive in-turn daemon self-heal attempts before fail-open release. */
export const DAEMON_SELF_HEAL_MAX_CONSECUTIVE = 2;
export const DAEMON_SELF_HEAL_NOTICE_DEDUPE_KEY = "daemon-self-heal-exhausted";
/** Neutral default; configure via `daemonConfig.selfHealFreeFallbackModel`. */
export const DAEMON_SELF_HEAL_FREE_FALLBACK_MODEL = "";

export interface DaemonSelfHealHookOptions {
  strategy?: ModelStrategyProvider;
  daemonWorker?: string;
  /** Daemon-only free-quota cascade fallback model (from `daemonConfig`). */
  freeFallbackModel?: string;
  /** Model substring/pattern that triggers the daemon-only free-quota cascade. */
  freeCascadeMatch?: string;
  host?: () =>
    | (DaemonPulseHostLike & {
        emitUiNotice?: (notice: {
          title?: string;
          message: string;
          level?: string;
          dedupeKey?: string;
        }) => unknown;
        flushDeferredErrors?: (reason: string) => unknown;
      })
    | undefined;
  emitUiNotice?: (notice: {
    title?: string;
    message: string;
    level?: string;
    dedupeKey?: string;
  }) => unknown;
  now?: () => number;
  modelChain?: readonly string[];
}

export interface DaemonSelfHealHook {
  (event: BridgeKernelEventLike): void;
  getConsecutiveHeals(): number;
  resetConsecutiveHeals(): void;
}

/**
 * M9.6 Level 1: in-turn daemon model/stream error self-healing.
 * When the daemon process is alive but its turn falls into `status=error` (model 5xx,
 * Region not supported, broken stream, ...; manual abort and quota-halted human arbitration
 * are excluded), immediately switch along the daemon's independent model chain with
 * `interrupt: true, recover: true`. Chain exhaustion or 2 consecutive failed self-heals
 * emit one deduplicated red `ui_notice` and release all deferred errors at 0ms.
 */
export function createDaemonSelfHealHook(
  options: DaemonSelfHealHookOptions = {},
): DaemonSelfHealHook {
  const daemonName = options.daemonWorker?.trim() || "daemon";
  const strategy = options.strategy;
  const chain = (): readonly string[] => {
    const fromStrategy =
      typeof strategy?.getPriorityChain === "function" ? strategy.getPriorityChain("daemon") : [];
    return options.modelChain?.length ? options.modelChain : fromStrategy;
  };
  let consecutiveHeals = 0;
  let noticeEmitted = false;
  const resolveHost = (): ReturnType<NonNullable<DaemonSelfHealHookOptions["host"]>> =>
    options.host?.() ?? (activeDaemonHost() as ReturnType<NonNullable<DaemonSelfHealHookOptions["host"]>>);

  const emitExhausted = (reason: string, detail: string): void => {
    if (noticeEmitted) return;
    noticeEmitted = true;
    const notice = {
      title: "Daemon 自愈告警",
      message:
        `[DAEMON_SELF_HEAL_EXHAUSTED] ${reason}：${detail}；` +
        `已 0ms 泄压全部挂起中的业务错误扣留单，请人工核查 daemon 模型链与配额状态。`,
      level: "error",
      dedupeKey: DAEMON_SELF_HEAL_NOTICE_DEDUPE_KEY,
    };
    try {
      if (typeof options.emitUiNotice === "function") options.emitUiNotice(notice);
      else resolveHost()?.emitUiNotice?.(notice);
    } catch {
      // Notice delivery must never block fail-open release.
    }
    try {
      resolveHost()?.flushDeferredErrors?.(`daemon_self_heal_exhausted:${reason}`);
    } catch {
      // Fail-open release is best-effort when the host is absent.
    }
  };

  const nextModel = (currentModel?: string): string | undefined => {
    const normalizedCurrent = currentModel?.trim().toLowerCase();
    const isCooldown = (candidate: string): boolean => {
      try {
        return typeof strategy?.isModelInCooldown === "function"
          ? strategy.isModelInCooldown(candidate, "daemon")
          : false;
      } catch {
        return false;
      }
    };
    // Dedicated fallback for the daemon-only free-quota cascade (configured via daemonConfig).
    const freeFallback = options.freeFallbackModel?.trim() ?? "";
    const cascadeMatch = options.freeCascadeMatch?.trim().toLowerCase() ?? "";
    if (
      normalizedCurrent &&
      freeFallback &&
      cascadeMatch &&
      normalizedCurrent.includes(cascadeMatch) &&
      !isCooldown(freeFallback)
    ) {
      return freeFallback;
    }
    for (const candidate of chain()) {
      const key = candidate.trim().toLowerCase();
      if (!key || key === normalizedCurrent) continue;
      const normalized = typeof strategy?.normalizeModelId === "function"
        ? strategy.normalizeModelId(candidate)?.toLowerCase()
        : undefined;
      if (normalized && normalizedCurrent && normalized === normalizedCurrent) continue;
      if (isCooldown(candidate)) continue;
      return candidate;
    }
    return undefined;
  };

  const hook: DaemonSelfHealHook = (event) => {
    // M9.8 STW: no model switch, no consecutive-heal counter, no red alert, no fail-open flush.
    if (isStwPaused()) return;
    if (!event) return;
    const record = event as Record<string, unknown>;
    const type = String(event.type ?? "").trim();
    const status = String(record.status ?? "").trim().toLowerCase();
    const errorMessage = String(event.errorMessage ?? record.error ?? "").trim();
    const worker = String(event.worker ?? "").trim();
    const profile = String(event.profile ?? "").trim().toLowerCase();
    const isDaemonEvent = profile === "daemon" || worker === daemonName;
    if (!isDaemonEvent) return;

    // A clean SETTLED turn clears the consecutive self-heal counter and dedupe guard.
    if (type === "turn_settled" && !status.includes("error") && !errorMessage) {
      consecutiveHeals = 0;
      noticeEmitted = false;
      return;
    }
    const isErrorTurn =
      status === "error" ||
      type === "worker_error" ||
      (type === "turn_settled" && Boolean(errorMessage)) ||
      status.includes("error");
    if (!isErrorTurn) return;
    if (record.escalated === true || type === "worker_error_escalated") return;
    if (isAgyCliBackend(event.backend)) return;
    if (event.backend && !isPiRpcBackendId(event.backend)) return;
    if (
      record.aborted === true ||
      record.manualAbort === true ||
      status.includes("abort") ||
      /manual[_ ]?abort|user[_ ]?abort|aborted[_ ]?by[_ ]?user/i.test(errorMessage)
    ) {
      return;
    }
    if (
      record.quotaHalted === true ||
      errorMessage.includes(QUOTA_EXHAUSTED_HALT_MARKER) ||
      isQuotaOrBillingExhaustedError(errorMessage)
    ) {
      return;
    }
    const host = resolveHost();
    // Only self-heal in place while the daemon process is alive.
    if (host && typeof host.listWorkers === "function") {
      try {
        const self = (host.listWorkers() ?? []).find((entry) => entry?.name === daemonName);
        if (!self || String(self.status ?? "").trim().toLowerCase().startsWith("offline")) return;
      } catch {
        return;
      }
    }
    if (!host || typeof host.switchWorkerModel !== "function") {
      emitExhausted("switch_unavailable", `daemon=${daemonName}`);
      return;
    }
    consecutiveHeals += 1;
    const target = nextModel(event.model);
    if (!target) {
      emitExhausted(
        "chain_cooldown_exhausted",
        `model=${event.model ?? "-"} heals=${consecutiveHeals}`,
      );
      return;
    }
    if (consecutiveHeals > DAEMON_SELF_HEAL_MAX_CONSECUTIVE) {
      emitExhausted(
        "consecutive_self_heal_cap",
        `model=${event.model ?? "-"} -> ${target} heals=${consecutiveHeals}`,
      );
      return;
    }
    const handleSwitchFailure = (reason: string, detail: string): void => {
      consecutiveHeals += 1;
      emitExhausted(reason, detail);
    };
    try {
      const result: unknown = host.switchWorkerModel(daemonName, target, {
        interrupt: true,
        recover: true,
        reason: "daemon_turn_error_self_heal",
      });
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result).then(
          (resolved) => {
            const failure = detectActionResultFailure(resolved);
            if (failure) {
              handleSwitchFailure("model_switch_rejected", `model=${target} reason=${failure}`);
            }
          },
          (error) => {
            handleSwitchFailure(
              "model_switch_failed",
              `model=${target} error=${error instanceof Error ? error.message : String(error)}`,
            );
          },
        );
      } else {
        const failure = detectActionResultFailure(result);
        if (failure) {
          handleSwitchFailure("model_switch_rejected", `model=${target} reason=${failure}`);
        }
      }
    } catch (error) {
      handleSwitchFailure(
        "model_switch_threw",
        `model=${target} error=${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  hook.getConsecutiveHeals = () => consecutiveHeals;
  hook.resetConsecutiveHeals = () => {
    consecutiveHeals = 0;
    noticeEmitted = false;
  };
  return hook;
}

/** Apply TTL-bound overrides to a freshly built policy without mutating the source config. */
export function applyOverridesToPolicy(
  policy: ModePolicy,
  overrides: PolicyOverride[],
  baseStrategy?: ModelStrategyProvider,
): DaemonAwarePolicy {
  const profiles = { ...policy.topology.profiles };
  for (const [id, spec] of Object.entries(profiles)) {
    profiles[id] = { ...spec, tools: [...spec.tools] };
  }
  const blacklist = overrides
    .filter((entry) => entry.kind === "blacklist" && typeof entry.value === "string")
    .map((entry) => (entry.value as string).trim())
    .filter(Boolean);
  const blacklistLower = new Set(blacklist.map((m) => m.toLowerCase()));
  const isBlacklisted = (model: string): boolean => {
    const normalized = model.trim().toLowerCase();
    if (blacklistLower.has(normalized)) return true;
    const colonIdx = normalized.lastIndexOf(":");
    if (colonIdx > 0 && blacklistLower.has(normalized.slice(0, colonIdx))) return true;
    return false;
  };
  const chainOverrides = new Map<string, readonly string[]>();
  const preferredOverrides = new Map<string, string>();
  for (const entry of overrides) {
    if (
      (entry.kind === "priority" || entry.kind === "preferredModel") &&
      typeof entry.value === "object" &&
      entry.value !== null &&
      !Array.isArray(entry.value)
    ) {
      const record = entry.value as Record<string, unknown>;
      const key = String(record.profile ?? "orchestrator").trim().toLowerCase();
      if (entry.kind === "priority" && Array.isArray(record.chain)) {
        chainOverrides.set(
          key,
          record.chain.filter((v): v is string => typeof v === "string"),
        );
      } else if (entry.kind === "preferredModel" && typeof record.model === "string" && record.model.trim()) {
        preferredOverrides.set(key, record.model.trim());
      }
    }
  }
  const strategyBase = baseStrategy ?? policy.modelStrategy;
  // M9.5 P2-2: keep the original strategy constructor options (maxRetries, retry delays,
  // free-quota budgets, cooldown window, injected clock, model policy, ...) across a hot rebuild.
  const baseOptions =
    strategyBase instanceof DelegationModelStrategy
      ? strategyBase.exportConstructorOptions()
      : policy.modelStrategy instanceof DelegationModelStrategy
        ? policy.modelStrategy.exportConstructorOptions()
        : {};
  const basePolicy: ModelPolicyConfig = baseOptions.modelPolicy ?? {};
  const baseChains: Record<string, readonly string[]> =
    typeof strategyBase?.getProfileChains === "function"
      ? strategyBase.getProfileChains()
      : typeof policy.modelStrategy?.getProfileChains === "function"
        ? policy.modelStrategy.getProfileChains()
        : (basePolicy.profileChains ?? {});
  const chainKeys = new Set<string>([
    ...Object.keys(baseChains),
    ...chainOverrides.keys(),
    ...preferredOverrides.keys(),
  ]);
  const profileChains: Record<string, readonly string[]> = {};
  for (const key of chainKeys) {
    let next = [...(chainOverrides.get(key) ?? baseChains[key] ?? [])];
    const preferred = preferredOverrides.get(key);
    if (preferred) {
      // Preferred primary model is prepended (deduped case-insensitively by model id).
      const lowerPreferred = preferred.toLowerCase();
      next = [preferred, ...next.filter((m) => m.trim().toLowerCase() !== lowerPreferred)];
    }
    profileChains[key] = next.filter((m) => !isBlacklisted(m));
  }
  const baseExtraFallback = Array.isArray(basePolicy.extraFallbackModels)
    ? basePolicy.extraFallbackModels
    : Object.values(basePolicy.extraFallbackModels ?? {}).flatMap((list) => list ?? []);
  const extraFallbackModels = [...baseExtraFallback].filter((model) => !isBlacklisted(model));
  const modelStrategy: ModelStrategyProvider = new DelegationModelStrategy({
    ...baseOptions,
    modelPolicy: {
      ...basePolicy,
      profileChains,
      ...(extraFallbackModels.length > 0 ? { extraFallbackModels } : {}),
    },
  });
  // M9.5: hot-rebuilt strategy must inherit in-memory runtime state (cooldowns, observation
  // windows, last temporary models) instead of silently resetting it.
  if (modelStrategy instanceof DelegationModelStrategy) {
    modelStrategy.inheritRuntimeState(
      strategyBase instanceof DelegationModelStrategy
        ? strategyBase
        : (strategyBase as { exportRuntimeState?: () => never } | undefined),
    );
  }
  // Preserve policy-owned hooks across hot refresh: a daemon override must not drop L0 wiring.
  if (typeof strategyBase?.evaluateTurnSettlement === "function") {
    modelStrategy.evaluateTurnSettlement = strategyBase.evaluateTurnSettlement.bind(
      strategyBase,
    );
  } else if (typeof policy.modelStrategy?.evaluateTurnSettlement === "function") {
    modelStrategy.evaluateTurnSettlement = policy.modelStrategy.evaluateTurnSettlement.bind(
      policy.modelStrategy,
    );
  }
  if (typeof strategyBase?.evaluateErrorRouting === "function") {
    modelStrategy.evaluateErrorRouting = strategyBase.evaluateErrorRouting.bind(strategyBase);
  } else if (typeof policy.modelStrategy?.evaluateErrorRouting === "function") {
    modelStrategy.evaluateErrorRouting = policy.modelStrategy.evaluateErrorRouting.bind(
      policy.modelStrategy,
    );
  }

  const softReject = overrides.find((entry) => entry.kind === "softRejectTokenThreshold");
  const patrolStep = overrides.find((entry) => entry.kind === "patrolStepMs");
  const maxWorkers = overrides.find((entry) => entry.kind === "maxTotalWorkers");

  // M9.5: every ModePolicy SPI hook survives a hot override rebuild.
  const preservedHooks: Partial<ModePolicy> = {};
  if (typeof policy.onBridgeEvent === "function") {
    preservedHooks.onBridgeEvent = policy.onBridgeEvent.bind(policy);
  }
  if (typeof policy.hasActiveOutputWatchers === "function") {
    preservedHooks.hasActiveOutputWatchers = policy.hasActiveOutputWatchers.bind(policy);
  }
  if (typeof policy.onWorkerOutputFrame === "function") {
    preservedHooks.onWorkerOutputFrame = policy.onWorkerOutputFrame.bind(policy);
  }
  if (typeof policy.onPolicyAction === "function") {
    preservedHooks.onPolicyAction = policy.onPolicyAction.bind(policy);
  }
  if (typeof policy.evaluateErrorRouting === "function") {
    preservedHooks.evaluateErrorRouting = policy.evaluateErrorRouting.bind(policy);
  }
  if (typeof policy.onSessionChanged === "function") {
    preservedHooks.onSessionChanged = policy.onSessionChanged.bind(policy);
  }
  if (typeof policy.dispose === "function") {
    preservedHooks.dispose = policy.dispose.bind(policy);
  }
  if (typeof policy.onResidentReset === "function") {
    preservedHooks.onResidentReset = policy.onResidentReset.bind(policy);
  }
  if (typeof policy.onResidentRecovered === "function") {
    preservedHooks.onResidentRecovered = policy.onResidentRecovered.bind(policy);
  }
  if (typeof policy.onPauseStateChanged === "function") {
    preservedHooks.onPauseStateChanged = policy.onPauseStateChanged.bind(policy);
  }

  const nextTopology = {
    ...policy.topology,
    ...(maxWorkers && typeof maxWorkers.value === "number"
      ? { maxTotalWorkers: Math.max(1, Math.round(maxWorkers.value)) }
      : {}),
    profiles,
  };
  return {
    ...policy,
    ...preservedHooks,
    topology: nextTopology,
    modelStrategy,
    isModelSelectable: createModelSelectabilityPredicate({
      topology: nextTopology,
      getStrategy: () => modelStrategy,
      fallbackPairs: () => policy.errorHandling?.webToStudioPairs,
      disabledModels: blacklist,
    }),
    daemonRuntime: {
      softRejectTokenThreshold:
        typeof softReject?.value === "number"
          ? softReject.value
          : DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD,
      patrolStepMs: typeof patrolStep?.value === "number" ? patrolStep.value : 60_000,
      activeOverrides: overrides,
      probeBackMs: PROBE_BACK_MS,
      observationMs: ANTI_PINGPONG_OBSERVATION_MS,
    },
  };
}

/** Rebuild + re-register the policy with current overrides: the hot-refresh entry point. */
export function refreshPolicyWithOverrides(overrides: PolicyOverride[]): DaemonAwarePolicy {
  const registry = getOrCreateBridgeSpiRegistry();
  const previous = registry.getLatestPolicy();
  const previousHandle = previous
    ? daemonRuntimeHandles.get(previous as object)
    : undefined;
  const previousWired = Boolean(previousHandle);
  const wiringOptions = previousWired
    ? daemonRuntimeWiringOptions.get(previous as object)
    : undefined;
  // P2-1 (Round 2): `switchSession` may have moved the live handle into another session group
  // dir; read the active stateDir BEFORE the old handle is disposed and keep it on re-wire so a
  // hot refresh never falls back to the startup state directory.
  const activeStateDir = previousHandle?.getStateDir();
  const activePersistentRoot = previousHandle?.getPersistentRoot?.();
  const previousTakeovers = previousHandle?.getErrorRouting()?.getTakeovers();
  // M9.5 P2-2: rebuild from the previous strategy so constructor options (retry budgets, clock,
  // cooldown window) and in-memory state survive the hot refresh.
  const policy = applyOverridesToPolicy(
    buildDelegationModePolicy(),
    overrides,
    previous?.modelStrategy,
  );
  // M9.5: inherit in-memory cooldowns / observation windows / last temporary models from the
  // previous strategy so a hot override or `/reload` never loses active cooldown state.
  if (policy.modelStrategy instanceof DelegationModelStrategy) {
    const previousStrategy = previous?.modelStrategy;
    if (previousStrategy instanceof DelegationModelStrategy) {
      policy.modelStrategy.inheritRuntimeState(previousStrategy);
    }
  }
  if (previousWired && wiringOptions) {
    // P2-7 / M10.6 P0: a hot refresh must re-wire fresh L0/L1/error-routing delegates instead of
    // leaving `evaluateTurnSettlement` bound to the old disposed controller.
    const refreshedHandle = wireDaemonRuntime(policy, {
      ...wiringOptions,
      ...(activeStateDir ? { stateDir: activeStateDir } : {}),
      ...(activePersistentRoot ? { persistentRoot: activePersistentRoot } : {}),
      forceRewire: true,
    } as WireDaemonRuntimeOptions);
    // M9.5 P2-2: hot refresh must not reset the per-task 2-takeover cap / escalated state.
    if (previousTakeovers && Object.keys(previousTakeovers).length > 0) {
      refreshedHandle.getErrorRouting()?.importTakeovers(previousTakeovers);
    }
    // M9.5: `buildDelegationModePolicy` installs an `onSessionChanged` closure over the original
    // policy object; `applyOverridesToPolicy` returns a spread copy, so the preserved closure would
    // look up the WeakMap handle for the stale object and silently no-op (breaking `/fork` wipes).
    // Rebind the session dispatcher to the refreshed handle explicitly.
    policy.onSessionChanged = (info) => refreshedHandle.switchSession(info);
    // M9.8 STW: rebind the pause dispatcher to the refreshed handle as well.
    policy.onPauseStateChanged = (snapshot) => refreshedHandle.onPauseStateChanged(snapshot);
  }
  registry.registerPolicy(policy);
  if (previous) {
    notifyPolicyRefreshListeners(previous, policy);
  }
  // M9.8 STW P1-2: explicitly synchronize the freshly rebuilt runtime with the active pause.
  if (isStwPaused()) {
    try {
      getDaemonRuntimeHandle(policy)?.onPauseStateChanged(
        getPauseStateSnapshot(wiringOptions?.now?.() ?? Date.now()),
      );
    } catch {
      // Best-effort pause sync; never break hot refresh.
    }
  }
  return policy;
}

// ---------------------------------------------------------------------------
// Frontstage wiring adapters (bridge SPI <-> daemon L0/L1 runtime)
// ---------------------------------------------------------------------------

/**
 * Build the bridge-facing `evaluateTurnSettlement` hook backed by a daemon settlement controller.
 * agy-cli is fully exempt (never withheld). M9.5: kernel facts (retriesExhausted,
 * thinkingDowngradeExhausted, quotaHalted, real toolCallCount, pending flags) are passed
 * through so the L0 retry-exhausted branch (network_gateway_retry_exhausted) is reachable, and
 * `withhold_and_borrow` maps to a `switch_model` rescue with the selected target model.
 */
export function createDaemonSettlementHook(
  controller: DaemonSettlementController,
  options: { degenerationMaxReplays?: number } = {},
): (context: TurnSettlementContextLike) => TurnSettlementDecisionLike {
  const defaultDegenMaxReplays =
    typeof options.degenerationMaxReplays === "number" &&
    Number.isFinite(options.degenerationMaxReplays) &&
    options.degenerationMaxReplays >= 1
      ? Math.floor(options.degenerationMaxReplays)
      : 2;
  return (context) => {
    // M10.4b: stoppedWaiting nodes settle quietly without soft-reject or detour replay.
    if ((context as { stoppedWaiting?: boolean }).stoppedWaiting === true) return "deliver";
    // M9.8 STW: pure accept — no hold_and_retry / switch_model detour, no 300s probe timer.
    if (isStwPaused()) return "deliver";
    if (isAgyCliBackend(context.backend)) return "deliver";
    const now = Date.now();
    const errorMessage = context.errorMessage;
    const hasError = Boolean((errorMessage ?? "").trim());
    const isDegeneration = context.degenerationDetected === true;
    const effectiveDegenMaxReplays =
      typeof context.degenerationMaxReplays === "number" &&
      Number.isFinite(context.degenerationMaxReplays) &&
      context.degenerationMaxReplays >= 1
        ? Math.floor(context.degenerationMaxReplays)
        : defaultDegenMaxReplays;
    const rawToolCallCount =
      typeof context.toolCallCount === "number" && Number.isFinite(context.toolCallCount)
        ? Math.max(0, Math.floor(context.toolCallCount))
        : undefined;
    // M9.5 P0-2: prefer the real kernel `toolCallCount`; when an older kernel omits it never
    // misjudge a clean turn as a 0-tool soft reject (safe semantics: unknown != empty).
    const toolCallCount = rawToolCallCount ?? 1;
    // M9.5 P0-2: strictly consume the kernel's explicit flags. Never infer
    // `retriesExhausted` / `thinkingDowngradeExhausted` from `hasError`, otherwise 401/403 or
    // context-overflow errors would be misrouted into network_gateway_retry_exhausted.
    const retriesExhausted = context.retriesExhausted === true;
    const thinkingDowngradeExhausted = context.thinkingDowngradeExhausted === true;
    const quotaHalted = context.quotaHalted === true;
    const decision = controller.settle({
      backend: context.backend,
      profile: context.profile,
      ...(context.model ? { currentModel: context.model } : {}),
      errorMessage,
      ...(typeof context.httpStatus === "number" ? { httpStatus: context.httpStatus } : {}),
      toolCallCount,
      outputTokens: context.turnOutputTokens,
      pendingAsk: context.pendingAsk === true,
      pendingBackground: context.pendingBackground === true,
      pendingSubtree: context.pendingSubtree === true,
      retriesExhausted,
      thinkingDowngradeExhausted,
      quotaHalted,
      ...(isDegeneration
        ? {
            degenerationDetected: true,
            ...(context.degenerationReason ? { degenerationReason: context.degenerationReason } : {}),
            degenerationMaxReplays: effectiveDegenMaxReplays,
          }
        : {}),
      // M9.5: error settlements and M10.3.1 degeneration replays get a true per-turn borrow
      // counter derived from the bridge's per-worker settlement-hold attempt, so one worker's
      // borrow never disables the hold for other workers/turns. Clean (soft-reject) settlements
      // keep the controller-level counter for legacy single-turn semantics.
      ...(hasError || isDegeneration
        ? { borrowCountInTurn: Math.max(0, (context.attempt ?? 1) - 1) }
        : {}),
      previousBorrowedModel: context.excludedModels?.[0],
      now,
    });
    if (decision.action === "settle") return "deliver";
    const targetModel = decision.targetModel;
    return {
      action: "hold_and_retry",
      retryMode: "switch_model",
      ...(targetModel ? { targetModel } : {}),
      reason: decision.reason,
      maxAttempts: isDegeneration ? effectiveDegenMaxReplays : 1,
      ...(decision.probeBackAt
        ? { probeBackAfterMs: Math.max(1, decision.probeBackAt - now) }
        : {}),
    };
  };
}

/**
 * Build the bridge-facing `onBridgeEvent` observer backed by a daemon L1 patrol observer.
 * Forwards the real incremental counters/delta summaries so call-threshold patrols and the
 * daemon-only 3a self-protection line can actually fire. agy-cli stays exempt via the observer.
 */
export function createDaemonBridgeHook(
  observer: DaemonBridgeObserver,
): (event: BridgeKernelEventLike) => void {
  return (event) => {
    const toolCallCount =
      typeof event.toolCallCount === "number" &&
      Number.isFinite(event.toolCallCount) &&
      event.toolCallCount >= 0
        ? Math.floor(event.toolCallCount)
        : 0;
    // Cross-repo canonical name is `recentErrorPreview`; keep the legacy alias working too.
    const errorPreview = event.recentErrorPreview ?? event.recentErrorSnippet;
    observer.onBridgeEvent({
      type: event.type,
      // M9.5 P1-A: `eventType` / `escalated` must survive the hook boundary so the observer can
      // recognize escalated snapshots and generic `bridge_event` error-routing channels.
      ...(typeof event.eventType === "string" ? { eventType: event.eventType } : {}),
      ...(typeof event.escalated === "boolean" ? { escalated: event.escalated } : {}),
      backend: event.backend,
      profile: event.profile,
      worker: event.worker,
      model: event.model,
      toolCallCount,
      outputTokens: event.turnOutputTokens,
      ...(typeof event.contextTokens === "number" ? { contextTokens: event.contextTokens } : {}),
      ...(event.errorMessage ? { error: event.errorMessage } : {}),
      ...(event.recentToolSummary ? { recentToolSummary: event.recentToolSummary } : {}),
      ...(errorPreview ? { recentErrorPreview: errorPreview } : {}),
      ...(typeof event.degenerationDetected === "boolean"
        ? { degenerationDetected: event.degenerationDetected }
        : {}),
      ...(event.degenerationReason ? { degenerationReason: event.degenerationReason } : {}),
      at: event.at,
    });
  };
}

interface DaemonBridgeHostLike extends DaemonPulseHostLike {
  deliverAdvisory?: (
    target: string,
    message: string,
    options?: { urgent?: boolean; caller?: string },
  ) => unknown;
  switchModel?: (model: string, options?: { thinkingLevel?: string; reason?: string }) => unknown;
  setWorkerModel?: (target: string, options: { model: string; thinkingLevel?: string }) => unknown;
  escalateWorkerError?: (worker: string, payload: ErrorRoutingEscalationLike) => unknown;
  emitUiNotice?: (notice: {
    title?: string;
    message: string;
    level?: string;
    dedupeKey?: string;
  }) => unknown;
  flushDeferredErrors?: (reason: string) => unknown;
}

/** M9.5 1A: resolve the one-shot diagnostic escalation sink (explicit option > BridgeHost). */
function resolveErrorEscalationSink(
  options: WireDaemonRuntimeOptions,
  metrics: MetricsWriter,
): ErrorEscalationSink {
  const recordEscalated = (worker: string, payload: ErrorRoutingEscalationLike): void => {
    metrics.append({
      type: "error_routing_escalated",
      worker,
      reason: payload.reason,
      summary: payload.summary,
    });
  };
  const isRejected = (value: unknown): boolean => {
    if (value === false) return true;
    if (value && typeof value === "object") {
      const record = value as { ok?: unknown; delivered?: unknown };
      if (record.ok === false || record.delivered === false) return true;
    }
    return false;
  };
  const settleResult = (
    result: unknown,
    worker: string,
    payload: ErrorRoutingEscalationLike,
  ): boolean | Promise<boolean> => {
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return Promise.resolve(result).then(
        (resolved) => {
          if (isRejected(resolved)) return false;
          recordEscalated(worker, payload);
          return true;
        },
        () => false,
      );
    }
    if (isRejected(result)) return false;
    recordEscalated(worker, payload);
    return true;
  };
  if (typeof options.escalateError === "function") {
    const injected = options.escalateError;
    return {
      available: () => true,
      send: (worker, payload) => {
        try {
          return settleResult(injected(worker, payload), worker, payload);
        } catch {
          return false;
        }
      },
    };
  }
  return {
    available: () => {
      const host = activeDaemonHost();
      return Boolean(host && typeof host.escalateWorkerError === "function");
    },
    send: (worker, payload) => {
      const host = activeDaemonHost();
      if (!host || typeof host.escalateWorkerError !== "function") return false;
      try {
        return settleResult(host.escalateWorkerError(worker, payload), worker, payload);
      } catch {
        return false;
      }
    },
  };
}

export interface WireDaemonRuntimeOptions extends DaemonRuntimeOptions {
  contextHighWater?: number;
  /** P2: dynamic root actor override for patrol fallback routing (defaults to policy.topology.rootActor / "proxy"). */
  rootActor?: string;
  /** M9.5 3A: persistent root for the global override layer (`<persistentRoot>/daemon/`). */
  persistentRoot?: string;
  /** M9.5: explicit diagnostic escalation sink (defaults to BridgeHost.escalateWorkerError). */
  escalateError?: (worker: string, payload: ErrorRoutingEscalationLike) => unknown;
}

/** Resolve the active host lazily so both `[bridge, policy]` and `[policy, bridge]` load orders work. */
function activeDaemonHost(): DaemonBridgeHostLike | undefined {
  return getOrCreateBridgeSpiRegistry().getActiveHost() as unknown as
    | DaemonBridgeHostLike
    | undefined;
}

function isUrgentAdvisory(message: string): boolean {
  return /DAEMON_SELF_SWITCH|SELF_SWITCH|退化|失忆|switch_threshold|degeneration/i.test(message);
}

interface HostSemanticFailure {
  reason: string;
  payload?: unknown;
}

/**
 * BridgeHost helpers resolve (never reject) on rejection/offline: `{ ok: false }`,
 * `{ delivered: false }` or `{ ok: true, result: { delivered: false } }`. Detect these
 * semantic failures so the caller can drop a fallback metric instead of silently winning.
 */
function detectHostSemanticFailure(result: unknown): HostSemanticFailure | undefined {
  if (!result || typeof result !== "object") return undefined;
  const object = result as Record<string, unknown>;
  const nested =
    object.result && typeof object.result === "object"
      ? (object.result as Record<string, unknown>)
      : undefined;
  if (object.ok === false || object.delivered === false || nested?.delivered === false) {
    const explicitReason = object.reason ?? nested?.reason;
    return {
      reason:
        typeof explicitReason === "string" && explicitReason.trim()
          ? explicitReason
          : object.ok === false
            ? "host_ok_false"
            : object.delivered === false
              ? "host_delivered_false"
              : "host_result_delivered_false",
      payload: nested ?? object,
    };
  }
  return undefined;
}

type HostFallback = (failure: HostSemanticFailure) => void;

/**
 * Invoke a host callback without ever throwing; report thrown/rejected/semantic failures via
 * fallback. Returns `true` on success and `false` (sync or via Promise) when the host threw,
 * rejected, returned literal `false`, or semantically failed (`{ ok: false }` / `{ delivered: false }`).
 */
function safeHostCall(invoke: () => unknown, fallback: HostFallback): boolean | Promise<boolean> {
  const safeFallback = (failure: HostSemanticFailure): void => {
    try {
      fallback(failure);
    } catch {
      // A metrics path must never let a host failure escape into the daemon event loop.
    }
  };
  try {
    const result = invoke();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return Promise.resolve(result).then(
        (resolved) => {
          if (resolved === false) {
            safeFallback({ reason: "host_returned_false" });
            return false;
          }
          const failure = detectHostSemanticFailure(resolved);
          if (failure) {
            safeFallback(failure);
            return false;
          }
          return true;
        },
        () => {
          safeFallback({ reason: "host_promise_rejected" });
          return false;
        },
      );
    }
    if (result === false) {
      safeFallback({ reason: "host_returned_false" });
      return false;
    }
    const failure = detectHostSemanticFailure(result);
    if (failure) {
      safeFallback(failure);
      return false;
    }
    return true;
  } catch (error) {
    safeFallback({
      reason: "host_call_threw",
      payload: error instanceof Error ? error.message : undefined,
    });
    return false;
  }
}

/**
 * Prefer explicit injection, then the generic BridgeHost duck signatures, then metrics-only.
 * Returns `true` when delivered, `false` (sync or via Promise) on any delivery failure so the
 * pulse engine can reset `daemonInFlight` instead of deadlocking (P1-2).
 */
function resolveAdvisorySink(
  options: WireDaemonRuntimeOptions,
  metrics: MetricsWriter,
): (message: string, target?: string) => boolean | Promise<boolean> {
  const defaultTarget = options.targetDaemonWorker?.trim() || "daemon";
  // P1-C: sign advisory_steer with the resident daemon identity instead of letting the
  // bridge hardcode `manager.getRootActor()` (which mislabeled `[Steer from Daemon]` as proxy).
  const caller = options.targetDaemonWorker?.trim() || "daemon";
  const metricsOnly = (message: string, target?: string): void => {
    metrics.append({
      type: "advisory_steer",
      profile: "daemon",
      target: target ?? defaultTarget,
      message,
    });
  };
  const fallback = (
    message: string,
    target: string | undefined,
    failure: HostSemanticFailure,
  ): void => {
    metrics.append({
      type: "advisory_steer_fallback",
      profile: "daemon",
      target: target ?? defaultTarget,
      message,
      reason: failure.reason,
      ...(failure.payload !== undefined ? { payload: failure.payload } : {}),
    });
  };
  if (typeof options.onAdvisory === "function") {
    return (message, target) => {
      if (isStwPaused()) return false;
      const onAdvisory = options.onAdvisory!;
      return safeHostCall(
        () => onAdvisory(message, target ?? defaultTarget),
        (failure) => fallback(message, target, failure),
      );
    };
  }
  return (message, target) => {
    if (isStwPaused()) return false;
    const host = activeDaemonHost();
    if (host && typeof host.deliverAdvisory === "function") {
      return safeHostCall(
        () =>
          host.deliverAdvisory!(target ?? defaultTarget, message, {
            urgent: isUrgentAdvisory(message),
            caller,
          }),
        (failure) => fallback(message, target, failure),
      );
    }
    if (host && typeof host.sendAdvisory === "function") {
      return safeHostCall(
        () => host.sendAdvisory!(message, target ?? defaultTarget),
        (failure) => fallback(message, target, failure),
      );
    }
    if (host && typeof host.advisorySteer === "function") {
      return safeHostCall(
        () => host.advisorySteer!(message, target ?? defaultTarget),
        (failure) => fallback(message, target, failure),
      );
    }
    // No host mounted (unit tests / standalone policy): never throw, keep the trail in metrics.
    // Report `false`: nothing was actually delivered, so the engine must not stay "in flight".
    metricsOnly(message, target);
    return false;
  };
}

type DaemonSwitchDecision = Extract<DaemonSelfProtectionDecision, { action: "switch_model" }>;

function resolveDaemonSwitchSink(
  options: WireDaemonRuntimeOptions,
  metrics: MetricsWriter,
): (decision: DaemonSwitchDecision) => void {
  const target = options.targetDaemonWorker?.trim() || "daemon";
  const metricsOnly = (decision: DaemonSwitchDecision): void => {
    metrics.append({
      type: "daemon_self_switch_fallback",
      profile: "daemon",
      target,
      model: decision.model,
      thinkingLevel: decision.thinkingLevel,
      reason: decision.reason,
    });
  };
  const fallback = (decision: DaemonSwitchDecision, failure: HostSemanticFailure): void => {
    metrics.append({
      type: "daemon_self_switch_fallback",
      profile: "daemon",
      target,
      model: decision.model,
      thinkingLevel: decision.thinkingLevel,
      reason: failure.reason,
      decisionReason: decision.reason,
      ...(failure.payload !== undefined ? { payload: failure.payload } : {}),
    });
  };
  if (typeof options.onDaemonModelSwitch === "function") {
    return (decision) => {
      if (isStwPaused()) return;
      safeHostCall(
        () => options.onDaemonModelSwitch!(decision),
        (failure) => fallback(decision, failure),
      );
    };
  }
  return (decision) => {
    if (isStwPaused()) return;
    const host = activeDaemonHost();
    if (host && typeof host.switchWorkerModel === "function") {
      safeHostCall(
        () =>
          host.switchWorkerModel!(target, decision.model, {
            thinkingLevel: decision.thinkingLevel,
            reason: decision.reason,
          }),
        (failure) => fallback(decision, failure),
      );
      return;
    }
    if (host && typeof host.switchModel === "function") {
      safeHostCall(
        () =>
          host.switchModel!(decision.model, {
            thinkingLevel: decision.thinkingLevel,
            reason: decision.reason,
          }),
        (failure) => fallback(decision, failure),
      );
      return;
    }
    if (host && typeof host.setWorkerModel === "function") {
      safeHostCall(
        () =>
          host.setWorkerModel!(target, {
            model: decision.model,
            thinkingLevel: decision.thinkingLevel,
          }),
        (failure) => fallback(decision, failure),
      );
      return;
    }
    metricsOnly(decision);
  };
}

/** Minimum positive delay when rearming a timer whose remaining time elapsed during a pause. */
const MIN_RESUME_REARM_MS = 100;
/** Tiny per-timer spread so zero-remaining timers never detonate in one synchronous burst. */
const RESUME_REARM_STAGGER_MS = 10;

/** Tracks every timer scheduled by the daemon runtime so `dispose()` leaves zero handles behind. */
class RuntimeTimerBag {
  private readonly handles = new Set<unknown>();
  private readonly active = new Map<
    unknown,
    { onFire: () => void; remainingMs: number; fireAt: number }
  >();
  private frozen: Array<{ onFire: () => void; remainingMs: number }> = [];
  private disposed = false;
  private paused: boolean;

  constructor(
    private readonly backendSchedule: (delayMs: number, onFire: () => void) => unknown = (
      delayMs,
      onFire,
    ) => {
      const handle = setTimeout(onFire, Math.max(0, delayMs));
      (handle as { unref?: () => void }).unref?.();
      return handle;
    },
    private readonly backendCancel: (handle: unknown) => void = (handle) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>),
    initialPaused = isStwPaused(),
  ) {
    // M9.8 STW P1-2: a bag rebuilt during a pause must never arm a physical timer.
    this.paused = initialPaused;
  }

  schedule(delayMs: number, onFire: () => void): { cancel(): void } {
    if (this.disposed) return { cancel: () => {} };
    const remainingMs = Math.max(0, delayMs);
    const fireAt = Date.now() + remainingMs;
    if (this.paused) {
      // Never arm a physical timer while STW paused; remember its logical remaining time
      // and return a real canceller so disposed/superseded entries never leak on resume.
      const frozenEntry = { onFire, remainingMs };
      this.frozen.push(frozenEntry);
      return {
        cancel: () => {
          const idx = this.frozen.indexOf(frozenEntry);
          if (idx >= 0) this.frozen.splice(idx, 1);
        },
      };
    }
    const handle = this.backendSchedule(remainingMs, () => {
      this.handles.delete(handle);
      this.active.delete(handle);
      if (this.disposed || this.paused) return;
      try {
        onFire();
      } catch {
        // Timer callbacks never escape into the host event loop.
      }
    });
    this.handles.add(handle);
    this.active.set(handle, { onFire, remainingMs, fireAt });
    return {
      cancel: () => {
        this.handles.delete(handle);
        this.active.delete(handle);
        this.backendCancel(handle);
      },
    };
  }

  /** M9.8 STW: clear every physical timer and snapshot each timer's remaining milliseconds. */
  pauseAll(): void {
    if (this.paused) return;
    this.paused = true;
    const wallNow = Date.now();
    for (const [handle, entry] of this.active) {
      this.backendCancel(handle);
      this.frozen.push({
        onFire: entry.onFire,
        remainingMs: Math.max(0, entry.fireAt - wallNow),
      });
    }
    this.handles.clear();
    this.active.clear();
  }

  /** M9.8 STW: resume every frozen timer by its saved remaining time, never with delay=0. */
  resumeAll(): void {
    if (this.disposed || !this.paused) return;
    this.paused = false;
    const entries = this.frozen;
    this.frozen = [];
    let spreadIndex = 0;
    for (const entry of entries) {
      // Avoid a zero-delay thundering herd on unfreeze.
      const delay =
        Math.max(entry.remainingMs, MIN_RESUME_REARM_MS) + spreadIndex * RESUME_REARM_STAGGER_MS;
      spreadIndex += 1;
      this.schedule(delay, entry.onFire);
    }
  }

  clearAll(): void {
    for (const handle of this.handles) this.backendCancel(handle);
    this.handles.clear();
    this.active.clear();
    this.frozen = [];
  }

  dispose(): void {
    this.disposed = true;
    this.paused = false;
    this.clearAll();
  }
}

/** Mutable session-scoped runtime handle returned by `wireDaemonRuntime`. */
export interface DaemonRuntimeHandle {
  /** Current active session-scoped state directory. */
  getStateDir(): string;
  /** M9.5 P0-3: active persistent root shared with daemon subprocesses (global override layer). */
  getPersistentRoot(): string;
  /** Switch to another session group dir; `reason === "fork"` wipes inherited state first. */
  switchSession(info: SessionChangedInfo): void;
  getController(): DaemonSettlementController | undefined;
  getObserver(): DaemonBridgeObserver | undefined;
  getPulseEngine(): DaemonPulseEngine | undefined;
  /** M9.5: inspect the live error-routing takeover state (cap 2 per task). */
  getErrorRouting(): DaemonErrorRoutingHook | undefined;
  /** Clear L0 probe-back timers, inbox debounce timers and every pulse user timer (zero leaks). */
  dispose(): void;
  /** M9.8 STW: freeze all physical timers & logical clocks on pause, shift TTLs on resume. */
  onPauseStateChanged(snapshot: PauseStateSnapshot): void;
}

const daemonRuntimeHandles = new WeakMap<object, DaemonRuntimeHandle>();
/** P2-7: remember the wiring options per policy so `refreshPolicyWithOverrides` can re-wire. */
const daemonRuntimeWiringOptions = new WeakMap<object, WireDaemonRuntimeOptions>();
/** M10.6 P0: track runtime-installed wrapper hooks so hot refresh never binds to a disposed controller. */
const runtimeInstalledSettlementHooks = new WeakSet<Function>();
const runtimeInstalledBridgeHooks = new WeakSet<Function>();
const runtimeInstalledErrorRoutingHooks = new WeakSet<Function>();
type PolicyRefreshListener = (nextPolicy: ModePolicy, previousPolicy: ModePolicy) => void;
const policyRefreshListeners = new WeakMap<object, Set<PolicyRefreshListener>>();

/** Register a listener invoked whenever `refreshPolicyWithOverrides` replaces `policy`. */
export function registerPolicyRefreshListener(
  policy: ModePolicy,
  listener: PolicyRefreshListener,
): () => void {
  const key = policy as object;
  let listeners = policyRefreshListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    policyRefreshListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

function notifyPolicyRefreshListeners(previous: ModePolicy, next: ModePolicy): void {
  const listeners = policyRefreshListeners.get(previous as object);
  if (!listeners || listeners.size === 0) return;
  const carried = new Set(listeners);
  policyRefreshListeners.set(next as object, carried);
  for (const listener of carried) {
    try {
      listener(next, previous);
    } catch {
      // Refresh listeners must never break hot-override registration.
    }
  }
}

/** M9.5: read the wired runtime handle for a policy (used by hot-refresh + diagnostics/tests). */
export function getDaemonRuntimeHandle(policy: ModePolicy): DaemonRuntimeHandle | undefined {
  return daemonRuntimeHandles.get(policy as object);
}

/**
 * Dispatch a session change to the wired runtime handle for `policy` (no-op when unwired).
 * `buildDelegationModePolicy` installs `policy.onSessionChanged` with this dispatcher so a
 * policy that is later wired by `wireDaemonRuntime` automatically switches its stateDir.
 */
export function notifyDaemonSessionChanged(
  policy: ModePolicy,
  info: SessionChangedInfo,
): void | Promise<void> {
  const handle = daemonRuntimeHandles.get(policy as object);
  if (!handle) return;
  handle.switchSession(info);
}

/** M9.8 STW: dispatch a pause-state notification to the wired runtime handle for `policy`. */
export function notifyDaemonPauseStateChanged(
  policy: ModePolicy,
  snapshot: PauseStateSnapshot,
): void | Promise<void> {
  const handle = daemonRuntimeHandles.get(policy as object);
  if (!handle) return;
  handle.onPauseStateChanged(snapshot);
}

/**
 * Attach daemon L0/L1 wiring to a frontstage policy. Non-destructive: an existing
 * `evaluateTurnSettlement` / `onBridgeEvent` is left unchanged. Every call builds fresh
 * controller/observer state so no runtime handle leaks across policies or tests. agy-cli stays exempt.
 *
 * The returned handle is session-scoped: `onSessionChanged` dynamically switches the active
 * `stateDir` to `<sessionGroupDir>/daemon-state/` with a fresh controller & observer, and a
 * `reason === "fork"` wipes any inherited `daemon-state/` (zero inherited borrow state/counters).
 */
export function wireDaemonRuntime(
  policy: ModePolicy,
  options: WireDaemonRuntimeOptions = {},
): DaemonRuntimeHandle {
  const strategy = policy.modelStrategy;
  const forceRewire = Boolean((options as { forceRewire?: boolean }).forceRewire);
  const existingSettlement = strategy?.evaluateTurnSettlement;
  const wireSettlement = Boolean(
    strategy &&
      (typeof existingSettlement !== "function" ||
        forceRewire ||
        runtimeInstalledSettlementHooks.has(existingSettlement)),
  );
  const wireBridge =
    typeof policy.onBridgeEvent !== "function" ||
    forceRewire ||
    runtimeInstalledBridgeHooks.has(policy.onBridgeEvent);
  const wireErrorRouting =
    typeof policy.evaluateErrorRouting !== "function" ||
    forceRewire ||
    runtimeInstalledErrorRoutingHooks.has(policy.evaluateErrorRouting);
  // M10.5a: resolve activePersistentRoot FIRST, then derive activeStateDir so an explicit
  // persistentRoot (or env) never falls back into `<DAEMON_ROOT>/state` (`dist/daemon/state`).
  // Explicit `options.stateDir` / `options.persistentRoot` stay pinned across session switches
  // when lower-precedence info or missing `sessionGroupDir` arrives.
  const explicitPersistentRoot = options.persistentRoot?.trim();
  const envPersistentRoot = (process.env.PI_DELEGATION_PERSISTENT_ROOT ?? "").trim();
  const persistentRootPinned = Boolean(explicitPersistentRoot);
  const explicitRootDir = options.rootDir?.trim();
  const pinnedStateDir = options.stateDir?.trim()
    ? resolveDaemonStateDir({ stateDir: options.stateDir, rootDir: options.rootDir })
    : undefined;
  const stateDirPinned = Boolean(pinnedStateDir);
  const envStateDir = (process.env.PI_DELEGATION_SESSION_STATE_DIR ?? "").trim();
  let activePersistentRoot =
    explicitPersistentRoot ||
    envPersistentRoot ||
    (policy.profileDir ?? "").trim() ||
    explicitRootDir ||
    DAEMON_ROOT;
  // M10.6 P1: unconditional shipped-package rejection (no `!explicitPersistentRoot` guard).
  if (isShippedPackageDir(activePersistentRoot)) {
    activePersistentRoot = resolveSafePersistentRoot({ persistentRoot: explicitPersistentRoot });
  }
  const safeEnvStateDir = envStateDir && !isShippedPackageDir(envStateDir) ? envStateDir : "";
  const safeExplicitRootDir =
    explicitRootDir && !isShippedPackageDir(join(explicitRootDir, "state")) ? explicitRootDir : "";
  const resolveInitialStateDir = (persistentRoot: string): string =>
    isShippedPackageDir(persistentRoot)
      ? resolveDaemonStateDir()
      : !explicitPersistentRoot && !envPersistentRoot && safeExplicitRootDir
        ? assertSafeRootDir(join(safeExplicitRootDir, "state"), "rootDir stateDir")
        : assertSafeRootDir(join(persistentRoot, "daemon", "state"), "persistent stateDir");
  const resolveFallbackStateDir = (persistentRoot: string): string =>
    isShippedPackageDir(persistentRoot)
      ? resolveDaemonStateDir()
      : assertSafeRootDir(join(persistentRoot, "daemon", "state"), "persistent stateDir");
  let activeStateDir = pinnedStateDir
    ? pinnedStateDir
    : safeEnvStateDir
      ? assertSafeRootDir(safeEnvStateDir, "PI_DELEGATION_SESSION_STATE_DIR")
      : resolveInitialStateDir(activePersistentRoot);
  let activeRootSessionId: string | undefined;
  let controller: DaemonSettlementController | undefined;
  let observer: DaemonBridgeObserver | undefined;
  let pulseEngine: DaemonPulseEngine | undefined;
  let errorRoutingHook: DaemonErrorRoutingHook | undefined;
  let currentSettlementHook:
    | ((context: TurnSettlementContextLike) => TurnSettlementDecisionLike)
    | undefined;
  let currentBridgeHook: ((event: BridgeKernelEventLike) => void) | undefined;
  let currentSelfHealHook: ((event: BridgeKernelEventLike) => void) | undefined;
  let currentCheckHotOverrides: (() => void) | undefined;
  let installedSettlementHook:
    | ((context: TurnSettlementContextLike) => TurnSettlementDecisionLike)
    | undefined;
  let disposed = false;
  let onResumeHotRefresh: (() => void) | undefined;
  const timerBag = new RuntimeTimerBag(options.scheduleTimer, options.cancelTimer);
  const trackedScheduleTimer = (delayMs: number, onFire: () => void): unknown =>
    timerBag.schedule(delayMs, onFire);
  // Capture pre-existing resident hooks ONCE so switchSession never chains duplicate wrappers.
  const originalOnResidentReset = policy.onResidentReset;
  const originalOnResidentRecovered = policy.onResidentRecovered;
  const resolveActiveMetaMemoryDir = (): string => {
    if (options.metaMemoryDir?.trim()) {
      return resolveMetaMemoryDir({ metaMemoryDir: options.metaMemoryDir });
    }
    const envMeta = (process.env.PI_DELEGATION_META_MEMORY_DIR ?? "").trim();
    if (envMeta) {
      return resolveMetaMemoryDir({ metaMemoryDir: envMeta });
    }
    if (activePersistentRoot?.trim()) {
      return assertSafeRootDir(
        join(activePersistentRoot, "daemon", "meta-memory"),
        "persistent metaMemoryDir",
      );
    }
    return resolveMetaMemoryDir({ ...(options.rootDir ? { rootDir: options.rootDir } : {}) });
  };
  const canSpawnChildrenProfile = (profile?: string): boolean => {
    const key = (profile ?? "").trim();
    if (!key) return false;
    const spec = policy.topology?.profiles?.[key];
    return Boolean(spec?.canSpawnChildren === true && !spec?.resident);
  };

  // M9.5 P0-2: production default detour selector (used when the caller did not inject one).
  // Reads the live policy strategy so a hot refresh binds the latest priority chains/cooldowns.
  const defaultSelectNextModel = (
    excludedModel?: string,
    context?: { profile?: string; currentModel?: string },
  ): string | undefined => {
    const activeStrategy = policy.modelStrategy ?? strategy;
    if (!activeStrategy || typeof activeStrategy.getPriorityChain !== "function") return undefined;
    const excluded = new Set<string>();
    const addExcluded = (value?: string): void => {
      const trimmed = value?.trim();
      if (!trimmed) return;
      excluded.add(trimmed.toLowerCase());
      const normalized = activeStrategy.normalizeModelId?.(trimmed);
      if (normalized) excluded.add(normalized.toLowerCase());
    };
    addExcluded(excludedModel);
    addExcluded(context?.currentModel);
    const profile = context?.profile;
    const chain = activeStrategy.getPriorityChain(profile);
    for (const candidate of chain) {
      const key = candidate.trim().toLowerCase();
      if (!key || excluded.has(key)) continue;
      const normalized = activeStrategy.normalizeModelId?.(candidate);
      if (normalized && excluded.has(normalized.toLowerCase())) continue;
      let inCooldown = false;
      try {
        inCooldown = activeStrategy.isModelInCooldown(candidate, profile);
      } catch {
        inCooldown = false;
      }
      if (inCooldown) continue;
      return candidate;
    }
    return undefined;
  };

  const handleEscalateErrorAction = async (
    request: DaemonPulseActionRequest,
  ): Promise<Record<string, unknown>> => {
    const profile = (request?.profile ?? "").trim().toLowerCase();
    if (profile && profile !== "daemon") {
      return { ok: false, error: `policy_action_not_allowed_for_profile:${profile}` };
    }
    const payloadRecord =
      request?.payload && typeof request.payload === "object" && !Array.isArray(request.payload)
        ? (request.payload as Record<string, unknown>)
        : {};
    const worker = String(payloadRecord.worker ?? request?.worker ?? "").trim();
    if (!worker) return { ok: false, error: "missing_worker" };
    const taskId =
      typeof payloadRecord.taskId === "string" && payloadRecord.taskId.trim()
        ? payloadRecord.taskId.trim()
        : undefined;
    const errorMessage =
      typeof payloadRecord.value === "string" && payloadRecord.value.trim()
        ? payloadRecord.value
        : typeof payloadRecord.errorMessage === "string" && payloadRecord.errorMessage.trim()
          ? payloadRecord.errorMessage
          : undefined;
    const reason =
      typeof payloadRecord.reason === "string" && payloadRecord.reason.trim()
        ? payloadRecord.reason.trim()
        : "manual_escalation";
    const summary =
      typeof payloadRecord.summary === "string" && payloadRecord.summary.trim()
        ? payloadRecord.summary
        : undefined;
    const diagnostic =
      payloadRecord.diagnostic &&
      typeof payloadRecord.diagnostic === "object" &&
      !Array.isArray(payloadRecord.diagnostic)
        ? (payloadRecord.diagnostic as Record<string, unknown>)
        : undefined;
    const host = activeDaemonHost();
    if (!host || typeof host.escalateWorkerError !== "function") {
      return { ok: false, error: "escalate_unavailable", worker };
    }
    try {
      const result = await host.escalateWorkerError(worker, {
        worker,
        ...(taskId ? { taskId } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        reason,
        ...(summary ? { summary } : {}),
        ...(diagnostic ? { diagnostic } : {}),
        at: options.now?.() ?? Date.now(),
      });
      if (
        result === false ||
        (result &&
          typeof result === "object" &&
          (result as { ok?: unknown }).ok === false)
      ) {
        return {
          ok: false,
          error: "escalate_rejected_or_not_deferred",
          worker,
          ...(taskId ? { taskId } : {}),
          result,
        };
      }
      return {
        ok: true,
        escalated: true,
        worker,
        ...(taskId ? { taskId } : {}),
        result,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        worker,
      };
    }
  };

  // M10.5a: mount every policy/strategy delegate shell ONCE and swap inner slots on rebuild.
  if (wireSettlement && strategy) {
    installedSettlementHook = (context) => {
      if (disposed || !currentSettlementHook) return "deliver";
      return currentSettlementHook(context);
    };
    runtimeInstalledSettlementHooks.add(installedSettlementHook);
    strategy.evaluateTurnSettlement = installedSettlementHook;
  }
  if (wireErrorRouting) {
    const installedErrorRouting = (context: Parameters<NonNullable<ModePolicy["evaluateErrorRouting"]>>[0]) => {
      if (disposed || !errorRoutingHook) return "deliver";
      return errorRoutingHook.evaluate(context);
    };
    runtimeInstalledErrorRoutingHooks.add(installedErrorRouting);
    policy.evaluateErrorRouting = installedErrorRouting;
  }
  if (wireBridge) {
    const installedBridgeHook = (event: BridgeKernelEventLike) => {
      if (disposed) return;
      try {
        currentCheckHotOverrides?.();
      } catch {
        // ignore
      }
      try {
        pulseEngine?.onBridgeEvent(event);
      } catch {
        // Pulse engine failures never break L1 observation.
      }
      try {
        currentSelfHealHook?.(event as BridgeKernelEventLike);
      } catch {
        // Level 1 self-heal must never break bridge event delivery.
      }
      currentBridgeHook?.(event);
    };
    runtimeInstalledBridgeHooks.add(installedBridgeHook);
    policy.onBridgeEvent = installedBridgeHook;
    // M9.6 3A: resident recovery hooks reconcile triggers/pins/inbox and decide
    // idle 0-token readiness vs one coalesced `[Daemon Recovery Reconciliation]` pulse.
    policy.onResidentReset = (event) => {
      if (disposed) return;
      try {
        if (event?.mode === "manual_reset") {
          pulseEngine?.clearDynamicStateForManualReset({
            worker: event.worker,
            mode: "manual_reset",
          });
        }
      } catch {
        // Reset reconciliation must never break the bridge's resident reset.
      }
      return originalOnResidentReset?.(event);
    };
    policy.onResidentRecovered = (event) => {
      if (disposed) return;
      const activePulse = pulseEngine;
      try {
        if (!event || !activePulse) return originalOnResidentRecovered?.(event);
        const passiveMode =
          event.mode === "corrupt_reinit" ||
          event.mode === "resumed" ||
          event.mode === "initial"
            ? event.mode
            : undefined;
        const reconciliation = passiveMode
          ? activePulse.reconcileAfterResidentRecovery({
              mode: passiveMode,
              worker: event.worker,
              downtimeMs: event.downtimeMs,
            })
          : undefined;
        const work = activePulse.snapshotRecoveryWork();
        // M9.8 STW B6: reconcile on pause but never deliver a live recovery pulse.
        if (
          !isStwPaused() &&
          (work.activeWorkers.length > 0 || work.errorWorkers.length > 0 || work.inboxCount > 0)
        ) {
          activePulse.deliverRecoveryReconciliationPulse({
            mode: event.mode,
            worker: event.worker,
            activeWorkers: work.activeWorkers,
            errorWorkers: work.errorWorkers,
            inboxCount: work.inboxCount,
            rearmed:
              `timers:${work.timers},watches:${work.watches},metricWatches:${work.metricWatches}` +
              (reconciliation && reconciliation.prunedWorkers.length > 0
                ? `,pruned:${reconciliation.prunedWorkers.join("|")}`
                : ""),
            pins: work.pins,
          });
        }
      } catch {
        // Recovery reconciliation must never break resident startup.
      }
      return originalOnResidentRecovered?.(event);
    };
    policy.hasActiveOutputWatchers = () => (disposed ? false : Boolean(pulseEngine?.hasActiveOutputWatchers()));
    policy.onWorkerOutputFrame = (frame) => {
      if (disposed) return;
      pulseEngine?.onWorkerOutputFrame(frame);
    };
    policy.onPolicyAction = (request) => {
      if (disposed) return { ok: false, error: "daemon_disposed" };
      // M9.5 P0-1: foreground handler for `POST /ipc/policy-action` action `escalate_error`.
      if (request?.action === "escalate_error") return handleEscalateErrorAction(request);
      if (!pulseEngine) return { ok: false, error: "daemon_disposed" };
      return pulseEngine.onPolicyAction(request);
    };
  }

  const buildForStateDir = (stateDir: string, buildOpts: { preserveTakeovers?: boolean } = {}): void => {
    const previousTakeovers =
      buildOpts.preserveTakeovers ? errorRoutingHook?.getTakeovers() : undefined;
    // Rebuilding (session switch / fork / reload) always tears down the previous pulse engine
    // first so no user timer or inbox debounce timer can leak across state dirs.
    if (pulseEngine) {
      try {
        pulseEngine.dispose();
      } catch {
        // ignore
      }
      pulseEngine = undefined;
    }
    timerBag.clearAll();
    const dc = policy.daemonConfig;
    const scoped: WireDaemonRuntimeOptions = {
      ...options,
      ...(dc?.selfProtectModel && !options.selfProtectModel ? { selfProtectModel: dc.selfProtectModel } : {}),
      ...(dc?.selfProtectThinking && !options.selfProtectThinking ? { selfProtectThinking: dc.selfProtectThinking } : {}),
      ...(dc?.selfHealFreeFallbackModel ? { freeFallbackModel: dc.selfHealFreeFallbackModel } : {}),
      ...(dc?.selfHealFreeCascadeMatch ? { freeCascadeMatch: dc.selfHealFreeCascadeMatch } : {}),
      stateDir,
      scheduleTimer: trackedScheduleTimer,
      selectNextModel: options.selectNextModel ?? defaultSelectNextModel,
    };
    if (wireSettlement && strategy) {
      controller = new DaemonSettlementController(scoped);
      currentSettlementHook = createDaemonSettlementHook(controller, {
        degenerationMaxReplays: policy.degenerationMaxReplays,
      });
    }
    if (wireErrorRouting) {
      const routingMetrics = new MetricsWriter(scoped);
      const escalationSink = resolveErrorEscalationSink(scoped, routingMetrics);
      const routingAdvisorySink = resolveAdvisorySink(scoped, routingMetrics);
      const nextRouting = createDaemonErrorRoutingHook({
        ...(strategy ? { strategy } : {}),
        ...(options.now ? { now: options.now } : {}),
        escalationSink,
        enqueueWakeup: (input) => {
          try {
            pulseEngine?.enqueueErrorRoutingWakeup(input);
          } catch {
            // Pulse queueing failures never affect routing.
          }
        },
        recordLedger: (line) => {
          try {
            pulseEngine?.recordSilentLedger(line);
          } catch {
            // Ledger failures never affect routing.
          }
        },
        onTakeover: (info) => {
          routingMetrics.append({
            type: "error_routing_defer_to_resident",
            worker: info.worker,
            ...(info.taskId ? { taskId: info.taskId } : {}),
            takeovers: info.count,
          });
        },
        // M9.5 P2-8: immediate fallback escalation when the async send returns false/rejects
        // (never wait 180s silently for the bridge fail-open timer).
        fallbackEscalate: ({ worker, payload, failure }) => {
          routingMetrics.append({
            type: "error_routing_escalate_fallback",
            worker,
            reason: payload.reason,
            failure,
          });
          const parent =
            typeof payload.diagnostic?.parent === "string" && payload.diagnostic.parent.trim()
              ? payload.diagnostic.parent.trim()
              : "proxy";
          const message =
            `${payload.summary ?? `[daemon 升级] worker=${worker}`}\n` +
            `[daemon escalation fallback] reason=${payload.reason ?? "unknown"} worker=${worker} cause=${failure}`;
          routingAdvisorySink(message, parent);
        },
      });
      if (previousTakeovers && Object.keys(previousTakeovers).length > 0) {
        nextRouting.importTakeovers(previousTakeovers);
      }
      errorRoutingHook = nextRouting;
    }
    if (wireBridge) {
      const metrics = new MetricsWriter(scoped);
      const advisorySink = resolveAdvisorySink(scoped, metrics);
      const switchSink = resolveDaemonSwitchSink(scoped, metrics);
      const rootActor = resolvePatrolRootActor(policy as { topology?: { rootActor?: string } }, scoped);
      const nextPulse = new DaemonPulseEngine({
        stateDir,
        isFreeQuotaProtectedModel,
        rootActor,
        canSpawnChildren: canSpawnChildrenProfile,
        enableSilentDeadlockWatch:
          options.enableSilentDeadlockWatch ?? options.scheduleTimer === undefined,
        enableToolDwellWatch:
          options.enableToolDwellWatch ??
          (options.enableSilentDeadlockWatch ?? options.scheduleTimer === undefined),
        ...(options.toolDwellWarnMs !== undefined
          ? { toolDwellWarnMs: options.toolDwellWarnMs }
          : {}),
        ...(options.toolDwellEscalateMs !== undefined
          ? { toolDwellEscalateMs: options.toolDwellEscalateMs }
          : {}),
        ...(options.toolDwellCooldownMs !== undefined
          ? { toolDwellCooldownMs: options.toolDwellCooldownMs }
          : {}),
        ...(options.deadlockThresholdMs !== undefined
          ? { deadlockThresholdMs: options.deadlockThresholdMs }
          : {}),
        ...(options.deadlockCooldownMs !== undefined
          ? { deadlockCooldownMs: options.deadlockCooldownMs }
          : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.targetDaemonWorker ? { daemonWorker: options.targetDaemonWorker } : {}),
        ...(options.scheduleTimer ? { scheduleTimer: options.scheduleTimer } : {}),
        ...(options.cancelTimer ? { cancelTimer: options.cancelTimer } : {}),
        host: () => activeDaemonHost() as unknown as DaemonPulseHostLike | undefined,
        deliver: (message, target) => advisorySink(message, target),
        metrics: (event) => metrics.append(event as { type: string; [key: string]: unknown }),
        // M9.4 `record_observation` autoAction: persist Tier-3 observations via the meta-memory store.
        recordObservation: (input) => {
          const store = new MetaMemoryStore({
            metaMemoryDir: resolveActiveMetaMemoryDir(),
            ...(options.now ? { now: options.now } : {}),
          });
          store.recordObservation(input as ObservationInput);
        },
      });
      pulseEngine = nextPulse;
      const nextObserver = new DaemonBridgeObserver({
        ...scoped,
        onAdvisory: advisorySink,
        onDaemonModelSwitch: switchSink,
        onPatrol: (stats) => {
          // M9.8 STW B7: suppress 350k patrol advisory + wakeup while paused.
          if (isStwPaused()) return;
          if (stats.contextTokens < (options.contextHighWater ?? DEFAULT_CONTEXT_HIGH_WATER)) return;
          // P1-C: route each over-limit worker using live topology instead of blasting proxy.
          const rootActor = resolvePatrolRootActor(policy as { topology?: { rootActor?: string } }, scoped);
          const routes = resolvePatrolHighWaterTargets(
            stats,
            activeDaemonHost(),
            scoped.targetDaemonWorker?.trim() || "daemon",
            rootActor,
          );
          const targets = routes.map((route) => route.target);
          if (routes.length === 0) {
            // P2: daemon self-compaction is disabled; never send compact_prepare to daemon/proxy.
            metrics.append({
              type: "advisory_steer_skipped",
              profile: "daemon",
              reason: "no_over_limit_workers",
              targets,
              overLimitWorkers: stats.overLimitWorkers,
              contextTokens: stats.contextTokens,
              digest: stats.digest,
            });
          } else {
            for (const route of routes) {
              metrics.append({
                type: "advisory_steer",
                profile: "daemon",
                target: route.target,
                targets,
                overLimitWorkers: stats.overLimitWorkers,
                routedWorkers: route.overLimitWorkers,
                selfOverLimit: route.selfOverLimit,
                childWorkers: route.childWorkers,
                routedToParent: route.routedToParent,
                degradedToRoot: route.degradedToRoot,
                message: route.message,
                digest: stats.digest,
              });
              advisorySink(route.message, route.target);
            }
          }
          // High-priority L1 patrol wakeups flow through the same coalescing wakeup inbox.
          try {
            nextPulse.enqueuePatrolWakeup({
              reason: `leaf_context_high_water:${stats.contextTokens}`,
              summary: `leaf high-water ${stats.contextTokens} tokens: ${stats.overLimitWorkers.join(",") || "-"}`,
            });
          } catch {
            // Never let pulse queueing break L1 patrol.
          }
        },
      });
      observer = nextObserver;
      currentBridgeHook = createDaemonBridgeHook(nextObserver);
      currentSelfHealHook = createDaemonSelfHealHook({
        ...(strategy ? { strategy } : {}),
        ...(options.targetDaemonWorker ? { daemonWorker: options.targetDaemonWorker } : {}),
      });
      // M9.5 3A: `statSync` mtime/size hot awareness for both override layers. When either
      // file changed externally (another process / daemon tool), rebuild + re-register with
      // the three-layer merged overrides without restarting the frontstage.
      const overridesLocation = (): {
        stateDir: string;
        rootDir?: string;
        persistentRoot?: string;
      } => ({
        stateDir: activeStateDir,
        ...(options.rootDir ? { rootDir: options.rootDir } : {}),
        ...(activePersistentRoot ? { persistentRoot: activePersistentRoot } : {}),
      });
      let lastOverridesSignature = readLayeredOverridesSignature(overridesLocation());
      const checkHotOverrides = (): void => {
        // M9.8 STW: defer hot refresh until the pause gate reopens.
        if (isStwPaused()) return;
        const signature = readLayeredOverridesSignature(overridesLocation());
        if (signature === lastOverridesSignature) return;
        lastOverridesSignature = signature;
        try {
          const l0 = new DaemonL0Control({
            ...overridesLocation(),
            ...(options.now ? { now: options.now } : {}),
          });
          const effective = l0.readEffectiveOverrides();
          // Defer past the current event so the bridge/observer dispatch completes first.
          // P2-7: schedule through the timer bag so dispose() leaves zero pending timers.
          timerBag.schedule(0, () => {
            try {
              if (!disposed) refreshPolicyWithOverrides(effective);
            } catch {
              // A hot refresh failure must never break bridge event delivery.
            }
          });
        } catch {
          // Ignore stat/read failures: the next event retries.
        }
      };
      currentCheckHotOverrides = checkHotOverrides;
      onResumeHotRefresh = checkHotOverrides;
    }
    // M9.8 STW P1-2: newly constructed controller / pulse engine / timer bags must inherit
    // the active pause bookkeeping before any caller can observe them.
    if (isStwPaused()) {
      const wallNow = options.now?.() ?? Date.now();
      const current = getPauseStateSnapshot(wallNow);
      controller?.onPauseStateChanged(current, wallNow);
      pulseEngine?.onPauseStateChanged(current);
    }
  };

  buildForStateDir(activeStateDir);

  const handle: DaemonRuntimeHandle = {
    getStateDir: () => activeStateDir,
    getPersistentRoot: () => activePersistentRoot,
    getController: () => controller,
    getObserver: () => observer,
    getPulseEngine: () => pulseEngine,
    getErrorRouting: () => errorRoutingHook,
    switchSession(info: SessionChangedInfo): void {
      if (disposed) return;
      // `session_before_fork` fires while the source session is still live: never wipe or
      // rebuild controller/observer for it. The fork itself is signalled later by
      // `session_start(reason: "fork")` with the new session id.
      if (info?.reason === "before_fork") return;
      // M10.4a 4-C: when lease ownership is lost or this process is a read-only secondary
      // observer, thoroughly stop and dispose the local daemon runtime without rebuilding.
      if (info?.reason === "lease_lost" || info?.isOwner === false) {
        handle.dispose();
        return;
      }
      // M9.5 P0-3 / M10.5a: keep activePersistentRoot aligned with priority:
      // explicit options.persistentRoot > info.persistentRoot > env > policy.profileDir.
      if (!persistentRootPinned) {
        const infoPersistentRoot = info?.persistentRoot?.trim();
        const envRoot = (process.env.PI_DELEGATION_PERSISTENT_ROOT ?? "").trim();
        if (infoPersistentRoot) activePersistentRoot = infoPersistentRoot;
        else if (envRoot) activePersistentRoot = envRoot;
        else if (policy.profileDir?.trim()) activePersistentRoot = policy.profileDir.trim();
      }
      if (isShippedPackageDir(activePersistentRoot)) {
        activePersistentRoot = resolveSafePersistentRoot({ persistentRoot: explicitPersistentRoot });
      }
      const persistentRoot = activePersistentRoot;
      const rawGroupDir = info?.sessionGroupDir?.trim();
      // M10.6 P1 (round 3): a shipped-package `sessionGroupDir` (e.g. `<pkg>/dist/sessions/<sid>`
      // derived from the default sessionsRoot) must never become the daemon state dir, nor
      // trigger a fork rmSync inside the package tree. Drop it and use the safe fallback.
      const safeGroupDir =
        rawGroupDir && !isShippedPackageDir(rawGroupDir) && !isShippedPackageDir(join(rawGroupDir, "daemon-state"))
          ? rawGroupDir
          : undefined;
      let nextStateDir = safeGroupDir
        ? join(safeGroupDir, "daemon-state")
        : stateDirPinned && !isShippedPackageDir(activeStateDir)
          ? activeStateDir
          : resolveFallbackStateDir(persistentRoot);
      if (isShippedPackageDir(nextStateDir)) {
        // Hard failsafe: never hand a package-internal path to buildForStateDir / DaemonPulseEngine.
        nextStateDir = resolveDaemonStateDir();
      }
      // Same-session defensive guard: even if a host reports reason "fork" for the SAME
      // session id and the SAME state dir, the source session is still live — never wipe it.
      const sameLiveSession =
        Boolean(activeRootSessionId) &&
        info?.rootSessionId === activeRootSessionId &&
        resolve(nextStateDir) === resolve(activeStateDir);
      // M10.5a: only wipe on fork when the target is an isolated per-session directory
      // (`<groupDir>/daemon-state`, even when it matches an explicit harness `options.stateDir`),
      // never a cross-session shared fallback directory (`<persistentRoot>/daemon/state`) or a
      // pinned directory without `sessionGroupDir`. Hard guard: NEVER rmSync inside the package.
      const isSharedFallbackDir =
        resolve(nextStateDir) === resolve(join(persistentRoot, "daemon", "state")) ||
        resolve(nextStateDir) === resolve(persistentRoot) ||
        resolve(nextStateDir) === resolve(join(DAEMON_ROOT, "state")) ||
        resolve(nextStateDir) === resolve(DAEMON_ROOT);
      const isIsolatedSessionDir = Boolean(safeGroupDir) && !isSharedFallbackDir && !isShippedPackageDir(nextStateDir);
      // A forked session copies the group dir including daemon-state: dispose the old pulse
      // engine first (zero leaked timers), then wipe so the fork starts with brand-new state.
      if (info?.reason === "fork" && !sameLiveSession) {
        try {
          pulseEngine?.dispose();
        } catch {
          // ignore
        }
        pulseEngine = undefined;
        if (isIsolatedSessionDir) {
          try {
            rmSync(nextStateDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup; the fresh engine below still starts clean when possible.
          }
        }
      }
      activeStateDir = nextStateDir;
      activeRootSessionId = info?.rootSessionId;
      buildForStateDir(nextStateDir, {
        preserveTakeovers: info?.reason !== "fork" || sameLiveSession,
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        pulseEngine?.dispose();
      } catch {
        // ignore
      }
      pulseEngine = undefined;
      timerBag.dispose();
      controller = undefined;
      observer = undefined;
      errorRoutingHook = undefined;
      currentSettlementHook = undefined;
      currentBridgeHook = undefined;
      currentSelfHealHook = undefined;
      currentCheckHotOverrides = undefined;
      onResumeHotRefresh = undefined;
      if (wireSettlement && strategy && strategy.evaluateTurnSettlement === installedSettlementHook) {
        strategy.evaluateTurnSettlement = () => "deliver";
      }
      installedSettlementHook = undefined;
    },
    onPauseStateChanged(snapshot: PauseStateSnapshot): void {
      if (disposed) return;
      const wallNow = options.now?.() ?? Date.now();
      const transition = applyPauseStateSnapshot(snapshot, wallNow);
      if (transition.paused) {
        timerBag.pauseAll();
        controller?.onPauseStateChanged(snapshot, wallNow, transition);
        pulseEngine?.onPauseStateChanged(snapshot, transition);
        return;
      }
      timerBag.resumeAll();
      controller?.onPauseStateChanged(snapshot, wallNow, transition);
      pulseEngine?.onPauseStateChanged(snapshot, transition);
      if (transition.pauseDurationMs > 0) {
        // B3: shift persisted policy-overrides.json TTLs by the exact frozen duration.
        try {
          const l0 = new DaemonL0Control({
            stateDir: activeStateDir,
            ...(options.rootDir ? { rootDir: options.rootDir } : {}),
            ...(activePersistentRoot ? { persistentRoot: activePersistentRoot } : {}),
            ...(options.now ? { now: options.now } : {}),
          });
          l0.shiftOverridesTtl(transition.pauseDurationMs);
        } catch {
          // Best-effort TTL shift; never break pause release.
        }
        // B4: shift strategy cooldowns / anti-ping-pong observation windows.
        (policy.modelStrategy ?? strategy)?.shiftCooldowns?.(transition.pauseDurationMs);
      }
      // Info-1: use transition.wasPaused (captured before any host flip) so hot refresh still
      // fires when the host set isPaused()=false before notifying the policy.
      if (transition.wasPaused) {
        try {
          onResumeHotRefresh?.();
        } catch {
          // Hot refresh is best-effort on unfreeze.
        }
      }
    },
  };
  daemonRuntimeHandles.set(policy as object, handle);
  daemonRuntimeWiringOptions.set(policy as object, options);
  if (typeof policy.onSessionChanged !== "function") {
    policy.onSessionChanged = (info) => handle.switchSession(info);
  }
  // M9.8 STW: bind the host-facing pause callback directly to this wired handle.
  policy.onPauseStateChanged = (snapshot) => handle.onPauseStateChanged(snapshot);
  policy.dispose = () => handle.dispose();
  return handle;
}
