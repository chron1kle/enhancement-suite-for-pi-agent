/**
 * M9.8 STW (`/freeze`) policy-side soft-pause gate & logical-clock freeze tests.
 *
 * Covers every B1~B7 risk anchor with strict isolation:
 * - SPI: `PauseStateSnapshot`, `BridgeHost.isPaused/getPausedOffsetMs/getPauseState`,
 *   `ModePolicy.onPauseStateChanged`, `logicalNow` local fallback + legacy backward compat.
 * - B1: 5s MetricWatch sampling / autoActions / requireZeroProcessActivity baseline / anti-spike
 *   one-full-cycle unfreeze delay / timestamp-derived dwell-silence logical clock.
 * - B2: 350ms coalescing inbox accumulation, memo ledger, single coalesced 350ms unfreeze flush.
 * - B3: user timers, triggers.json TTL, Pins, policy-overrides.json TTL shift with zero burst.
 * - B4: L0 settlement hold_and_retry suppression, 300s probeBack/observation/cooldown shift.
 * - B5: M9.5 evaluateErrorRouting stw_paused_hold with zero takeover/wakeup/escalation.
 * - B6: M9.6 Level 1 self-heal, recovery reconciliation pulse, hot-refresh deferral.
 * - B7: 350k onPatrol direct advisory, 220k self-protection, agy-cli 3-retry escalation.
 * - Anti-thundering-herd: every rearmed physical timer has a positive delay.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {applyPauseStateSnapshot, getPausedOffsetMs, getPauseStateSnapshot, isStwPaused, logicalNow, resetPauseClockForTests, setPauseHostProvider} from "../src/pause-clock.ts";
import {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, getOrCreateBridgeSpiRegistry, type PauseStateSnapshot} from "../src/index.ts";
import {refreshPolicyWithOverrides} from "../src/daemon-runtime.ts";
import {DaemonBridgeObserver, DaemonSettlementController, ERROR_ROUTING_DEFER_TIMEOUT_MS, ANTI_PINGPONG_OBSERVATION_MS, PROBE_BACK_MS, createDaemonErrorRoutingHook, createDaemonSelfHealHook, createDaemonSettlementHook, getDaemonRuntimeHandle, wireDaemonRuntime} from "../src/daemon-runtime.ts";
import {DAEMON_PULSE_DEBOUNCE_MS, DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS, DaemonPulseEngine, metricValueForWatch, readPulseMemoryFile, readTriggersFile, type DaemonPulseHostLike, type MetricWatch, type WorkerHealthSnapshot} from "../src/daemon-pulse.ts";
import {DelegationModelStrategy, type ClassifiedError} from "../src/model-strategy.ts";
import {DaemonL0Control} from "../src/daemon-tools.ts";

type AnyRecord = Record<string, any>;

// M9.8 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs).
const ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const savedHostEnv = new Map<string, string | undefined>();
for (const key of Object.keys(process.env)) {
  if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    savedHostEnv.set(key, process.env[key]);
    delete process.env[key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [key, value] of savedHostEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const STAGING_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const savedGlobals = new Map<symbol, unknown>();

afterEach(() => {
  resetPauseClockForTests();
  setPauseHostProvider(() => getOrCreateBridgeSpiRegistry().getActiveHost() as any);
  const g = globalThis as Record<symbol, unknown>;
  for (const [sym, value] of savedGlobals) {
    if (value === undefined) delete g[sym];
    else g[sym] = value;
  }
  savedGlobals.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
});

function isolateRegistry(): void {
  const g = globalThis as Record<symbol, unknown>;
  savedGlobals.set(BRIDGE_SPI_SYMBOL, g[BRIDGE_SPI_SYMBOL]);
  delete g[BRIDGE_SPI_SYMBOL];
}

function withEnv<T>(fn: (ctx: { root: string; stateDir: string }) => T): T {
  const root = mkdtempSync(join(tmpdir(), "m98-stw-freeze-"));
  tempDirs.push(root);
  const stateDir = join(root, "daemon-state");
  mkdirSync(stateDir, { recursive: true });
  process.env.PI_DELEGATION_META_MEMORY_DIR = join(root, "meta-memory");
  process.env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(root, "sessions");
  process.env.PI_DELEGATION_PERSISTENT_ROOT = root;
  const cleanup = (): void => {
    const idx = tempDirs.indexOf(root);
    if (idx >= 0) tempDirs.splice(idx, 1);
    rmSync(root, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
      if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
    }
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    resetPauseClockForTests();
  };
  const result = fn({ root, stateDir });
  if (result && typeof (result as unknown as Promise<unknown>).then === "function") {
    return Promise.resolve(result).finally(cleanup) as T;
  }
  cleanup();
  return result;
}

function pauseSnapshot(paused: boolean, overrides: Partial<PauseStateSnapshot> = {}): PauseStateSnapshot {
  return {
    paused,
    epoch: paused ? 1 : 2,
    pausedOffsetMs: 0,
    staggerMs: 2500,
    inFlightCount: paused ? 0 : 1,
    frozenWaiterCount: paused ? 3 : 0,
    staggering: false,
    ...overrides,
  };
}

interface FakeTimer {
  delayMs: number;
  onFire: () => void;
  cancelled: boolean;
  fired: boolean;
}

class FakeScheduler {
  timers: FakeTimer[] = [];
  schedule = (delayMs: number, onFire: () => void): FakeTimer => {
    const timer: FakeTimer = { delayMs, onFire, cancelled: false, fired: false };
    this.timers.push(timer);
    return timer;
  };
  cancel = (handle: unknown): void => {
    if (handle && typeof handle === "object") (handle as FakeTimer).cancelled = true;
  };
  pending(): FakeTimer[] {
    return this.timers.filter((t) => !t.cancelled && !t.fired);
  }
  pendingByDelay(delayMs: number): FakeTimer[] {
    return this.pending().filter((t) => t.delayMs === delayMs);
  }
  fireDelay(delayMs: number): boolean {
    const next = this.pending().find((t) => t.delayMs === delayMs);
    if (!next) return false;
    next.fired = true;
    next.onFire();
    return true;
  }
}

function makeWorker(overrides: Partial<WorkerHealthSnapshot> = {}): WorkerHealthSnapshot {
  return {
    name: "w1",
    profile: "worker",
    backend: "pi-rpc",
    status: "running_tool",
    lifecycle: "active",
    resident: false,
    activeToolCount: 1,
    errorStreak: 0,
    retryStreak: 0,
    contextTokens: 400_000,
    ...overrides,
  };
}

function makeMetricWatch(overrides: Partial<MetricWatch> = {}): MetricWatch {
  return {
    id: "mw-1",
    metric: "ctx_tokens",
    op: ">=",
    threshold: 350_000,
    targetWorker: "*",
    requireZeroProcessActivity: false,
    cooldownSec: 60,
    once: false,
    maxHits: 20,
    hits: 0,
    ttlMinutes: 60,
    createdAt: 1_000_000,
    expiresAt: 1_000_000 + 3_600_000,
    autoPauseWhenTreeIdle: true,
    wakeDaemon: "always",
    autoActions: [],
    ...overrides,
  };
}

function triggerPayload(action: string, overrides: AnyRecord = {}): any {
  return { worker: "daemon", profile: "daemon", action: "daemon_triggers", payload: { action, ...overrides } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

describe("M9.8 STW policy-side freeze", () => {
  it("M98-SPI-1: logicalNow freezes with local fallback and host SPI, legacy hosts stay compatible", () => {
    isolateRegistry();
    withEnv(() => {
      const base = 1_700_000_000_000;
      assert.equal(logicalNow(base), base);
      assert.equal(isStwPaused(), false);

      const paused = applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), base);
      assert.equal(paused.paused, true);
      assert.equal(paused.pauseDurationMs, 0);
      assert.equal(logicalNow(base + 10_000), base);
      assert.equal(getPausedOffsetMs(base + 10_000), 10_000);

      const resumed = applyPauseStateSnapshot(
        pauseSnapshot(false, { pausedOffsetMs: 10_000, resumedAt: base + 10_000 }),
        base + 10_000,
      );
      assert.equal(resumed.paused, false);
      assert.equal(resumed.pauseDurationMs, 10_000);
      assert.equal(logicalNow(base + 10_000), base);
      assert.equal(logicalNow(base + 20_000), base + 10_000);

      // A legacy host without any M9.8 SPI methods remains 100% backward compatible.
      let wall = base + 100_000;
      const legacyHost = { mountPolicy: () => {}, dispose: () => {} };
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy);
      assert.equal(typeof policy.onPauseStateChanged, "function");
      assert.equal(getDaemonRuntimeHandle(policy), handle);
      // Legacy host object is accepted by the registry with no pause methods required.
      getOrCreateBridgeSpiRegistry().registerBridgeHost(legacyHost as any);
      assert.equal(isStwPaused(), false);
      assert.equal(logicalNow(wall), wall - 10_000, "cumulative logical offset persists after unfreeze");
      handle.dispose();
      void wall;
    });
  });

  it("M98-B1-1: 5s MetricWatch frozen across pause with zero autoActions/wakeup; unfreeze waits >= 5s (+ stagger)", async () => {
    await withEnv(async ({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const calls: AnyRecord[] = [];
      const host: DaemonPulseHostLike = {
        getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 400_000 })],
        switchWorkerModel: async (target, model, options) => {
          calls.push({ kind: "switch_model", target, model, options });
          return true;
        },
        deliverAdvisory: (target, message) => {
          calls.push({ kind: "advisory_steer", target, message });
          return true;
        },
        emitUiNotice: (notice) => {
          calls.push({ kind: "ui_notice", notice });
        },
      };
      const engine = new DaemonPulseEngine({
        stateDir,
        now: () => wall,
        host: () => host,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
        deliver: (message) => {
          calls.push({ kind: "deliver", message });
          return true;
        },
      });
      const added = engine.onPolicyAction(
        triggerPayload("add_metric_watch", {
          id: "mw-b1",
          metric: "ctx_tokens",
          op: ">=",
          threshold: 350_000,
          cooldownSec: 10,
          autoActions: [
            { type: "switch_model", model: "example-provider/fast-free" },
            { type: "advisory_steer", message: "steer {worker}" },
            { type: "ui_notice", title: "t", message: "m" },
          ],
        }),
      ) as AnyRecord;
      assert.equal(added.ok, true);
      assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 1);

      // Freeze and advance 20s (4 full 5s cycles) — zero sampling, zero actions, zero flush.
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      assert.equal(scheduler.pending().length, 0, "no physical timer survives pause entry");
      wall += 20_000;
      void engine.sampleMetricWatches();
      assert.equal(scheduler.pending().length, 0, "no 5s sampler armed during pause");
      assert.equal(calls.length, 0, "zero switch_model / advisory_steer / ui_notice / wakeup");
      assert.equal((readTriggersFile(stateDir).metricWatches ?? [])[0]?.hits ?? 0, 0);
      assert.equal(engine.getStatusSnapshot().inbox, 0);

      // Unfreeze staggering: first sample must wait 5s + 2.5s stagger, never fire at delay=0.
      engine.onPauseStateChanged(
        pauseSnapshot(false, { pausedOffsetMs: 20_000, staggering: true, staggerMs: 2500 }),
      );
      const pending = scheduler.pending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.delayMs, DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS + 2500);
      assert.ok(pending[0]!.delayMs >= DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS);
      wall += pending[0]!.delayMs;
      assert.equal(scheduler.fireDelay(pending[0]!.delayMs), true);
      // T-5: after the deferred first tick, sampling actually resumes and fires exactly once.
      await sleep(20);
      assert.equal(calls.filter((c) => c.kind === "switch_model").length, 1);
      assert.equal(calls.filter((c) => c.kind === "advisory_steer").length, 1);
      assert.equal(calls.filter((c) => c.kind === "ui_notice").length, 1);
      assert.equal(calls.filter((c) => c.kind === "deliver").length, 0, "zero-token silent remediation");
      assert.equal((readTriggersFile(stateDir).metricWatches ?? [])[0]?.hits ?? 0, 1);
      assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 1, "regular 5s cycle resumes");
      engine.dispose();
    });
  });

  it("M98-B1-2: timestamp-derived dwell/silence excludes frozen pause duration; baseline resets", async () => {
    withEnv(({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const startedAt = wall - 1_000;
      const host: DaemonPulseHostLike = {
        getWorkersHealthSnapshot: () => [
          makeWorker({ status: "idle", activeToolCount: 0, lastDeltaAt: startedAt, statusEnteredAt: startedAt, lastLlmReplyAt: startedAt }),
        ],
      };
      const engine = new DaemonPulseEngine({
        stateDir,
        now: () => wall,
        host: () => host,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
      });
      const watch = makeMetricWatch({
        id: "mw-silence",
        metric: "stream_silence_sec",
        op: ">=",
        threshold: 5,
        cooldownSec: 0,
        autoActions: [],
      });
      engine.onPolicyAction(triggerPayload("add_metric_watch", {
        id: watch.id,
        metric: watch.metric,
        op: watch.op,
        threshold: watch.threshold,
        cooldownSec: 0,
      }));
      // Pause 20s; logical silence stays ~1s (never 21s).
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      wall += 20_000;
      const logical = logicalNow(wall);
      const value = metricValueForWatch(watch, makeWorker({ lastDeltaAt: startedAt }), logical);
      assert.equal(value, 1, "pause duration must not count into stream_silence_sec");
      engine.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 20_000 }));
      // Read fresh logical offset from the shared pause clock after resume as well.
      assert.equal(logicalNow(wall), 1_700_000_000_000);
      engine.dispose();
    });
  });

  it("M98-B2: coalescing inbox accumulates during pause; single 350ms flush on unfreeze", () => {
    withEnv(({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const delivered: string[] = [];
      const ledgerLines: string[] = [];
      const engine = new DaemonPulseEngine({
        stateDir,
        now: () => wall,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
        deliver: (message) => {
          delivered.push(message);
          return true;
        },
      });
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      wall += 8_000;
      engine.onBridgeEvent({
        type: "session_report",
        worker: "orch",
        profile: "orchestrator",
        reportMode: "memo",
        requestedMode: "memo",
        message: "quiet memo",
        at: wall,
      } as any);
      engine.onBridgeEvent({
        type: "session_report",
        worker: "orch",
        profile: "orchestrator",
        reportMode: "alert",
        requestedMode: "alert",
        message: "urgent alert",
        at: wall,
      } as any);
      engine.enqueuePatrolWakeup({ reason: "leaf_context_high_water:360000" });
      engine.enqueueErrorRoutingWakeup({ worker: "w1", reason: "error_routing_defer_to_resident" });
      engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: wall } as any);
      engine.onBridgeEvent({ type: "worker_error", worker: "daemon", profile: "daemon", errorMessage: "x" } as any);
      assert.equal(scheduler.pending().length, 0, "no 350ms debounce armed during pause");
      assert.equal(delivered.length, 0);
      assert.equal(engine.getStatusSnapshot().inbox, 3, "memo stays ledger-only; 3 wakeup entries queued");
      ledgerLines.push(...readPulseMemoryFile(stateDir).ledger);
      assert.ok(ledgerLines.some((line) => line.includes("mode=memo") && line.includes("quiet memo")));

      engine.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 8_000 }));
      const pending = scheduler.pending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.delayMs, DAEMON_PULSE_DEBOUNCE_MS);
      assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
      assert.equal(delivered.length, 1, "exactly one coalesced [Daemon Pulse Wakeup]");
      assert.ok(delivered[0]!.includes("[Daemon Pulse Wakeup]"));
      assert.equal(engine.getStatusSnapshot().inbox, 0);
      engine.dispose();
    });
  });

  it("M98-B3: user Timer / Pin / Override TTLs shift by exact pause duration with zero 0-delay burst", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy, {
        stateDir,
        rootDir: root,
        persistentRoot: root,
        now: () => wall,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
      });
      const engine = handle.getPulseEngine()!;
      const timerResult = engine.onPolicyAction(
        triggerPayload("add_timer", { action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "tick", id: "t-b3" }),
      ) as AnyRecord;
      assert.equal(timerResult.ok, true);
      const pinResult = engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_memory_pin",
        payload: { action: "pin", content: "remember", ttlMinutes: 60, id: "p-b3" },
      }) as AnyRecord;
      assert.equal(pinResult.ok, true);
      const l0 = new DaemonL0Control({ stateDir, persistentRoot: root, now: () => wall });
      const override = l0.setOverride({ id: "ov-b3", kind: "patrolStepMs", value: 50, ttlMs: 60_000 });

      const beforeTimer = readTriggersFile(stateDir).timers[0]!;
      const beforePin = readPulseMemoryFile(stateDir).pins[0]!;
      policy.onPauseStateChanged!(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      assert.equal(scheduler.pending().length, 0, "all user timers cancelled on pause");
      wall += 10_000;
      // Direct firing during pause must be a no-op (no runs / hits consumed).
      (engine as any).onTimerFire("t-b3");
      assert.equal(readTriggersFile(stateDir).timers[0]!.runs, 0);
      assert.equal(readTriggersFile(stateDir).timers[0]!.expiresAt, beforeTimer.expiresAt);
      assert.equal(readPulseMemoryFile(stateDir).pins[0]!.expiresAt, beforePin.expiresAt);
      assert.equal(l0.readOverrides("local").length, 1, "override not expired during pause");

      policy.onPauseStateChanged!(pauseSnapshot(false, { pausedOffsetMs: 10_000 }));
      const afterTimer = readTriggersFile(stateDir).timers[0]!;
      assert.equal(afterTimer.nextRunAt, beforeTimer.nextRunAt + 10_000);
      assert.equal(afterTimer.expiresAt, beforeTimer.expiresAt + 10_000);
      assert.equal(readPulseMemoryFile(stateDir).pins[0]!.expiresAt, beforePin.expiresAt + 10_000);
      const afterOverrides = new DaemonL0Control({ stateDir, persistentRoot: root, now: () => wall }).readOverrides("local");
      assert.equal(afterOverrides.length, 1);
      assert.equal(afterOverrides[0]!.expiresAt, override.expiresAt + 10_000);
      // Rescheduled physical timer keeps its logical remaining time and never delay=0.
      const pending = scheduler.pending().filter((t) => t.delayMs > 0);
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.delayMs, 5_000);
      assert.ok(pending[0]!.delayMs > 0, "no delay=0 thundering herd on unfreeze");
      engine.dispose();
      handle.dispose();
    });
  });

  it("M98-B4: L0 hold_and_retry blocked on pause; 300s probeBack / observation / cooldowns shifted", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      const wallBase = 1_700_000_000_000;
      let wall = wallBase;
      const strategy = createTestStrategy({ now: () => wall, cooldownMs: 480_000 });
      const policy = buildTestPolicy({ modelStrategy: strategy });
      const switches: AnyRecord[] = [];
      const advisories: string[] = [];
      const handle = wireDaemonRuntime(policy, {
        stateDir,
        rootDir: root,
        persistentRoot: root,
        now: () => wall,
        selectNextModel: () => "example-provider/paid-fallback",
        onAdvisory: (message) => {
          advisories.push(message);
          return true;
        },
        onDaemonModelSwitch: (decision) => {
          switches.push(decision);
        },
      });
      getOrCreateBridgeSpiRegistry().registerPolicy(policy);
      const controller = handle.getController()!;
      const settleHook = createDaemonSettlementHook(controller);
      const softReject: AnyRecord = {
        worker: "w-b4",
        attempt: 1,
        backend: "pi-rpc",
        profile: "orchestrator",
        retriesExhausted: true,
        thinkingDowngradeExhausted: true,
        errorMessage: "HTTP 502",
        toolCallCount: 2,
        turnOutputTokens: 100,
        now: wall,
      };
      // Establish activeBorrow + observation window before the pause.
      const first = settleHook(softReject as any) as AnyRecord;
      assert.equal(first.action, "hold_and_retry");
      const before = controller.getState();
      assert.ok(before.activeBorrow && before.activeBorrow.probeBackAt === wall + PROBE_BACK_MS);
      assert.equal(before.observationUntil, wall + ANTI_PINGPONG_OBSERVATION_MS);
      // Seed a real strategy cooldown before the pause.
      const classified: ClassifiedError = { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502" };
      const recorded = strategy.recordError("example-provider/paid-fallback", classified, { backend: "pi-rpc", profile: "worker" });
      assert.equal(recorded.triggered, true);
      const cooldownBefore = strategy.getActiveCooldowns("worker")[0]!.cooldownUntil;

      policy.onPauseStateChanged!(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      wall += 15_000;
      const duringPause = settleHook(softReject as any);
      assert.equal(duringPause, "deliver", "no hold_and_retry / switch_model detour while paused");
      assert.equal(controller.getState().activeBorrow?.probeBackAt, before.activeBorrow!.probeBackAt);
      assert.equal(strategy.recordError("example-provider/paid-fallback", classified, { backend: "pi-rpc", profile: "worker" }).triggered, false, "no cooldown write during pause");
      assert.equal(controller.isInObservation(wall), true, "observation clock frozen during pause");

      policy.onPauseStateChanged!(pauseSnapshot(false, { pausedOffsetMs: 15_000 }));
      assert.equal(controller.getState().activeBorrow?.probeBackAt, before.activeBorrow!.probeBackAt + 15_000);
      assert.equal(strategy.getActiveCooldowns("worker")[0]!.cooldownUntil, cooldownBefore + 15_000);
      assert.equal(switches.length, 0);
      assert.equal(advisories.length, 0);
      policy.dispose?.();
    });
  });

  it("M98-B5: evaluateErrorRouting stw_paused_hold with zero takeover count, wakeup, or escalation", () => {
    withEnv(() => {
      const events: AnyRecord[] = [];
      const hook = createDaemonErrorRoutingHook({
        now: () => 1_700_000_000_000,
        escalationSink: { available: () => true, send: () => { events.push({ kind: "escalation" }); return true; } },
        enqueueWakeup: (input) => events.push({ kind: "wakeup", input }),
        onTakeover: (info) => events.push({ kind: "takeover", info }),
        fallbackEscalate: () => events.push({ kind: "fallback" }),
        recordLedger: () => events.push({ kind: "ledger" }),
      });
      const ctx: AnyRecord = {
        worker: "w-b5",
        profile: "worker",
        backend: "pi-rpc",
        errorMessage: "HTTP 504 gateway timeout",
        taskId: "T-B5",
      };
      applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), 1_700_000_000_000);
      const held = hook.evaluate(ctx as any);
      assert.deepEqual(held, {
        action: "defer_to_resident",
        reason: "stw_paused_hold",
        timeoutMs: ERROR_ROUTING_DEFER_TIMEOUT_MS,
      });
      assert.deepEqual(hook.getTakeovers(), {}, "takeovers.count never incremented while paused");
      assert.equal(events.length, 0, "no wakeup / escalation / advisory / ledger while paused");

      applyPauseStateSnapshot(pauseSnapshot(false, { pausedOffsetMs: 5_000 }), 1_700_000_005_000);
      const after = hook.evaluate(ctx as any);
      assert.equal((after as AnyRecord).reason, "daemon_error_takeover");
      assert.equal(hook.getTakeovers()["w-b5:T-B5"]!.count, 1);
      assert.equal(events.some((e) => e.kind === "wakeup"), true);
    });
  });

  it("M98-B6: Level 1 self-heal / recovery pulse / hot refresh suppressed on pause", async () => {
    isolateRegistry();
    await withEnv(async ({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      const calls: AnyRecord[] = [];
      const selfHeal = createDaemonSelfHealHook({
        now: () => wall,
        strategy: createTestStrategy(),
        freeFallbackModel: "example-provider/paid-fallback",
        freeCascadeMatch: "fast-free",
        host: () => ({
          listWorkers: () => [{ name: "daemon", profile: "daemon", status: "active" }],
          switchWorkerModel: (target: string, model: string) => {
            calls.push({ kind: "switch", target, model });
            return true;
          },
          emitUiNotice: (notice: AnyRecord) => calls.push({ kind: "notice", notice }),
          flushDeferredErrors: (reason: string) => {
            calls.push({ kind: "flush", reason });
            return 0;
          },
        } as any),
      });
      const errEvent: AnyRecord = {
        type: "worker_error",
        worker: "daemon",
        profile: "daemon",
        backend: "pi-rpc",
        status: "error",
        errorMessage: "HTTP 502",
      };
      applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), wall);
      selfHeal(errEvent as any);
      assert.equal(selfHeal.getConsecutiveHeals?.(), 0);
      assert.equal(calls.length, 0, "no switch / notice / flushDeferredErrors while paused");

      applyPauseStateSnapshot(pauseSnapshot(false, { pausedOffsetMs: 4_000 }), wall + 4_000);
      selfHeal(errEvent as any);
      assert.equal(calls.some((c) => c.kind === "switch"), true, "self-heal resumes after unfreeze");
      selfHeal.resetConsecutiveHeals?.();

      // Recovery reconciliation pulse + hot-refresh via wired runtime.
      const delivered: string[] = [];
      const policy = buildTestPolicy();
      wireDaemonRuntime(policy, {
        stateDir,
        rootDir: root,
        persistentRoot: root,
        now: () => wall,
        onAdvisory: (message) => {
          delivered.push(message);
          return true;
        },
      });
      getOrCreateBridgeSpiRegistry().registerPolicy(policy);
      const overridesFile = join(stateDir, "policy-overrides.json");
      applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), wall);
      writeFileSync(overridesFile, JSON.stringify({
        version: 1,
        updatedAt: wall,
        overrides: [{ id: "hot", kind: "patrolStepMs", value: 50, createdAt: wall, expiresAt: wall + 600_000 }],
      }, null, 2));
      const pausingPolicy = getOrCreateBridgeSpiRegistry().getLatestPolicy()!;
      pausingPolicy.onBridgeEvent?.({ type: "turn_start", worker: "daemon", profile: "daemon" } as any);
      assert.equal(
        getOrCreateBridgeSpiRegistry().getLatestPolicy(),
        pausingPolicy,
        "hot refresh deferred while paused",
      );
      pausingPolicy.onResidentRecovered?.({ worker: "daemon", mode: "resumed", downtimeMs: 1_000 });
      assert.equal(delivered.length, 0, "no direct recovery reconciliation pulse while paused");
      assert.ok(
        readPulseMemoryFile(stateDir).ledger.some((line) => line.includes("[Daemon Recovery Reconciliation]")),
        "reconciliation ledger still recorded",
      );

      wall += 4_000;
      getDaemonRuntimeHandle(pausingPolicy)!.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 4_000 }));
      pausingPolicy.onBridgeEvent?.({ type: "turn_start", worker: "daemon", profile: "daemon" } as any);
      await sleep(30);
      assert.notEqual(
        getOrCreateBridgeSpiRegistry().getLatestPolicy(),
        pausingPolicy,
        "hot refresh fires after unfreeze",
      );
      getDaemonRuntimeHandle(getOrCreateBridgeSpiRegistry().getLatestPolicy()!)?.dispose();
    });
  });

  it("M98-B7: onPatrol 350k advisory, 220k self-protection, agy-cli 3-retry escalation suppressed", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      const calls: AnyRecord[] = [];
      const observer = new DaemonBridgeObserver({
        now: () => wall,
        selfProtectModel: "example-provider/fast-free",
        selfProtectThinking: "high",
        onPatrol: (stats) => calls.push({ kind: "patrol", stats }),
        onAdvisory: (message, target) => calls.push({ kind: "advisory", message, target }),
        onDaemonModelSwitch: (decision) => calls.push({ kind: "switch", decision }),
      });
      const scheduler = new FakeScheduler();
      const engine = new DaemonPulseEngine({
        stateDir,
        now: () => wall,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
        host: () => ({
          escalateWorkerError: () => {
            calls.push({ kind: "escalate_worker_error" });
            return true;
          },
        } as any),
        deliver: (message, target) => {
          calls.push({ kind: "deliver", message, target });
          return true;
        },
      });
      const policy = buildTestPolicy();
      wireDaemonRuntime(policy, {
        stateDir,
        rootDir: root,
        persistentRoot: root,
        now: () => wall,
        onAdvisory: (message, target) => {
          calls.push({ kind: "runtime_advisory", message, target });
          return true;
        },
        onDaemonModelSwitch: (decision) => calls.push({ kind: "runtime_switch", decision }),
      });
      getOrCreateBridgeSpiRegistry().registerPolicy(policy);
      const handle = getDaemonRuntimeHandle(policy)!;

      applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), wall);
      const highCtx = {
        type: "tool_result",
        worker: "daemon",
        profile: "daemon",
        backend: "pi-rpc",
        contextTokens: 360_000,
        degenerationDetected: true,
        toolCallCount: 10,
      } as any;
      assert.deepEqual(observer.onBridgeEvent(highCtx), { run: false, reason: "stw_paused" });
      policy.onBridgeEvent!(highCtx);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        engine.onBridgeEvent({
          type: "worker_error",
          worker: "agy-leaf",
          backend: "agy-cli",
          errorMessage: `[retries=${attempt}/3] upstream failed`,
        } as any);
      }
      assert.equal(calls.length, 0, "zero patrol advisory / self-switch / agy-cli escalation while paused");
      assert.equal(scheduler.pending().length, 0);

      applyPauseStateSnapshot(pauseSnapshot(false, { pausedOffsetMs: 3_000 }), wall + 3_000);
      assert.equal(observer.onBridgeEvent(highCtx).run, true, "patrol resumes after unfreeze");
      assert.ok(calls.some((c) => c.kind === "patrol"));
      assert.ok(calls.some((c) => c.kind === "advisory"));
      assert.ok(calls.some((c) => c.kind === "switch"));
      engine.dispose();
      handle.dispose();
    });
  });

  it("M98-RACE: every rearmed physical timer has a strictly positive delay (anti-thundering-herd)", () => {
    withEnv(({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const engine = new DaemonPulseEngine({
        stateDir,
        now: () => wall,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
      });
      engine.onPolicyAction(triggerPayload("add_timer", {
        action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "tick", id: "t-race",
      }));
      assert.equal(scheduler.pendingByDelay(5_000).length, 1);
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      // Wall clock advances well past the original fireAt while paused.
      wall += 30_000;
      engine.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 30_000 }));
      const pending = scheduler.pending();
      assert.equal(pending.length, 1);
      assert.ok(pending[0]!.delayMs > 0, `rearmed delay must be > 0, got ${pending[0]!.delayMs}`);
      assert.ok(pending[0]!.delayMs >= 5_000, "saved remainingMs preserved, never collapsed to 0");
      engine.dispose();
    });
  });

  it("T-1: 3 continuous freeze/unfreeze segments under both host notification orders", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      let flipped = false;
      let pausedAt = 0;
      let baseOffsetAtPause = 0;
      let cumulativeOffset = 0;
      const host: AnyRecord = {
        isPaused: () => flipped,
        getPausedOffsetMs: (now = wall) =>
          flipped ? baseOffsetAtPause + Math.max(0, now - pausedAt) : cumulativeOffset,
        getPauseState: () => ({
          paused: flipped,
          epoch: flipped ? 1 : 2,
          ...(flipped ? { pausedAt } : {}),
          pausedOffsetMs: host.getPausedOffsetMs(wall),
          staggerMs: 2500,
          inFlightCount: flipped ? 0 : 1,
          frozenWaiterCount: flipped ? 2 : 0,
          staggering: false,
        }),
      };
      setPauseHostProvider(() => host as any);

      const segments = [
        { delta: 10_000, order: "notify_first" },
        { delta: 20_000, order: "flip_first" },
        { delta: 30_000, order: "notify_first" },
      ];
      const scheduler = new FakeScheduler();
      const strategy = createTestStrategy({ now: () => wall, cooldownMs: 480_000 });
      const policy = buildTestPolicy({ modelStrategy: strategy });
      const handle = wireDaemonRuntime(policy, {
        stateDir,
        rootDir: root,
        persistentRoot: root,
        now: () => wall,
        scheduleTimer: scheduler.schedule,
        cancelTimer: scheduler.cancel,
        onAdvisory: () => true,
      });
      const engine = handle.getPulseEngine()!;
      engine.onPolicyAction(triggerPayload("add_timer", {
        action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "tick", id: "t-t1",
      }));
      const beforeTimer = readTriggersFile(stateDir).timers[0]!;
      const classified: ClassifiedError = { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502" };
      strategy.recordError("example-provider/paid-fallback", classified, { backend: "pi-rpc", profile: "worker" });
      const beforeCooldown = strategy.getActiveCooldowns("worker")[0]!.cooldownUntil;

      let expectedCumulative = 0;
      for (const seg of segments) {
        pausedAt = wall;
        baseOffsetAtPause = cumulativeOffset;
        if (seg.order === "flip_first") flipped = true;
        policy.onPauseStateChanged!(pauseSnapshot(true, { pausedOffsetMs: cumulativeOffset, pausedAt }));
        if (seg.order === "notify_first") flipped = true;
        assert.equal(scheduler.pending().length, 0, "physical timers frozen during pause");
        wall += seg.delta;
        cumulativeOffset += seg.delta;
        expectedCumulative += seg.delta;
        const frozenLogical = pausedAt - (cumulativeOffset - seg.delta);
        assert.equal(logicalNow(wall), frozenLogical, "logical clock frozen at segment entry");
        const resumeSnapshot = pauseSnapshot(false, { pausedOffsetMs: cumulativeOffset, resumedAt: wall });
        if (seg.order === "flip_first") flipped = false;
        policy.onPauseStateChanged!(resumeSnapshot);
        if (seg.order === "notify_first") flipped = false;
        assert.equal(readTriggersFile(stateDir).timers[0]!.nextRunAt, beforeTimer.nextRunAt + expectedCumulative);
        assert.equal(strategy.getActiveCooldowns("worker")[0]!.cooldownUntil, beforeCooldown + expectedCumulative);
        assert.equal(logicalNow(wall), frozenLogical, "logical clock resumes from frozen point");
      }
      assert.equal(readTriggersFile(stateDir).timers[0]!.expiresAt, beforeTimer.expiresAt + 60_000);
      assert.equal(logicalNow(wall + 5_000), 1_700_000_000_000 + 5_000);
      handle.dispose();
    });
  });

  it("T-2: pause longer than override TTL keeps local & global overrides with exact +delta shift", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      const l0 = new DaemonL0Control({ stateDir, persistentRoot: root, now: () => wall });
      const local = l0.setOverride({ id: "ov-local", kind: "patrolStepMs", value: 50, ttlMs: 60_000 }, "local");
      const global = l0.setOverride({ id: "ov-global", kind: "patrolStepMs", value: 60, ttlMs: 60_000 }, "global");
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy, {
        stateDir, rootDir: root, persistentRoot: root, now: () => wall,
      });
      policy.onPauseStateChanged!(pauseSnapshot(true, { pausedOffsetMs: 0 }));
      wall += 120_000; // 2x longer than the remaining 60s TTL
      assert.equal(l0.readOverrides("local").length, 1, "local override survives long pause");
      assert.equal(l0.readOverrides("global").length, 1, "global override survives long pause");
      policy.onPauseStateChanged!(pauseSnapshot(false, { pausedOffsetMs: 120_000 }));
      const afterLocal = l0.readOverrides("local");
      const afterGlobal = l0.readOverrides("global");
      assert.equal(afterLocal.length, 1);
      assert.equal(afterGlobal.length, 1);
      assert.equal(afterLocal[0]!.expiresAt, local.expiresAt + 120_000);
      assert.equal(afterGlobal[0]!.expiresAt, global.expiresAt + 120_000);
      handle.dispose();
    });
  });

  it("T-3: switchSession / refreshPolicyWithOverrides during pause preserve triggers, pins, borrow, zero timers", () => {
    isolateRegistry();
    withEnv(({ stateDir, root }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy, {
        stateDir, rootDir: root, persistentRoot: root, now: () => wall,
        scheduleTimer: scheduler.schedule, cancelTimer: scheduler.cancel,
        onAdvisory: () => true,
      });
      getOrCreateBridgeSpiRegistry().registerPolicy(policy);
      const engine = handle.getPulseEngine()!;
      engine.onPolicyAction(triggerPayload("add_timer", {
        action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "tick", id: "t-t3",
      }));
      engine.onPolicyAction({
        worker: "daemon", profile: "daemon", action: "daemon_memory_pin",
        payload: { action: "pin", content: "keep", ttlMinutes: 60, id: "p-t3" },
      });
      const controller = handle.getController()!;
      const softReject: AnyRecord = {
        worker: "w-t3", attempt: 1, backend: "pi-rpc", profile: "orchestrator",
        retriesExhausted: true, thinkingDowngradeExhausted: true, errorMessage: "HTTP 502",
        toolCallCount: 2, turnOutputTokens: 100, now: wall,
      };
      const settleHook = createDaemonSettlementHook(controller);
      assert.equal((settleHook(softReject as any) as AnyRecord).action, "hold_and_retry");
      const beforeBorrow = controller.getState();
      assert.ok(beforeBorrow.activeBorrow);
      const beforeTimer = readTriggersFile(stateDir).timers[0]!;
      const beforePin = readPulseMemoryFile(stateDir).pins[0]!;

      policy.onPauseStateChanged!(pauseSnapshot(true, { pausedOffsetMs: 0, pausedAt: wall }));
      assert.equal(scheduler.pending().length, 0);
      wall += 10_000;

      // Session switch copies daemon-state into a new group dir (same as a real session start).
      const groupDir = join(root, "group2");
      mkdirSync(join(groupDir, "daemon-state"), { recursive: true });
      for (const name of ["triggers.json", "pulse-memory.json", "runtime-state.json"]) {
        const src = join(stateDir, name);
        if (existsSync(src)) writeFileSync(join(groupDir, "daemon-state", name), readFileSync(src));
      }
      handle.switchSession({ rootSessionId: "s2", sessionGroupDir: groupDir, reason: "session_start" } as any);
      const switchedDir = join(groupDir, "daemon-state");
      assert.deepEqual(readTriggersFile(switchedDir).timers, [beforeTimer], "trigger not pruned");
      assert.deepEqual(readPulseMemoryFile(switchedDir).pins, [beforePin], "pin not pruned");
      assert.deepEqual(handle.getController()!.getState().activeBorrow, beforeBorrow.activeBorrow, "activeBorrow intact");
      assert.equal(scheduler.pending().length, 0, "switchSession during pause arms zero physical timers");
      assert.equal(isStwPaused(), true);

      // Hot override rebuild during pause also inherits the pause bookkeeping.
      const refreshed = refreshPolicyWithOverrides([]);
      const refreshedHandle = getDaemonRuntimeHandle(refreshed)!;
      assert.equal(isStwPaused(), true);
      assert.equal(scheduler.pending().length, 0, "refreshPolicyWithOverrides during pause arms zero timers");
      assert.deepEqual(readTriggersFile(refreshedHandle.getStateDir()).timers, [beforeTimer]);
      assert.deepEqual(readPulseMemoryFile(refreshedHandle.getStateDir()).pins, [beforePin]);
      const refreshedState = new DaemonL0Control({
        stateDir: refreshedHandle.getStateDir(),
        persistentRoot: root,
        now: () => wall,
      }).getRuntimeState();
      assert.deepEqual(refreshedState.activeBorrow, beforeBorrow.activeBorrow);

      // P1-A: after switchSession + refreshPolicyWithOverrides re-feed, the cumulative offset
      // must equal exactly this segment's duration with zero self-referential amplification.
      assert.equal(getPausedOffsetMs(wall), 10_000);
      assert.equal(logicalNow(wall), wall - 10_000);

      refreshedHandle.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 10_000 }));
      assert.ok(scheduler.pending().length >= 1, "timers rearmed on unfreeze");
      refreshedHandle.dispose();
    });
  });

  it("T-4: onWorkerOutputFrame during pause never consumes watch hits or prunes watches", () => {
    withEnv(({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const engine = new DaemonPulseEngine({
        stateDir, now: () => wall,
        scheduleTimer: scheduler.schedule, cancelTimer: scheduler.cancel,
      });
      engine.onPolicyAction(triggerPayload("add_watch", {
        id: "w-t4", regex: "ALERT", maxHits: 1, once: true, ttlMinutes: 1,
      }));
      const before = readTriggersFile(stateDir).watches[0]!;
      assert.equal(before.hits, 0);
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0, pausedAt: wall }));
      wall += 120_000; // past the 1-minute TTL
      engine.onWorkerOutputFrame({ worker: "w1", source: "assistant", text: "ALERT", at: wall });
      assert.equal(readTriggersFile(stateDir).watches.length, 1, "watch not pruned during pause");
      assert.equal(readTriggersFile(stateDir).watches[0]!.hits, 0, "hits not consumed during pause");
      engine.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 120_000 }));
      assert.equal(readTriggersFile(stateDir).watches[0]!.expiresAt, before.expiresAt + 120_000);
      engine.onWorkerOutputFrame({ worker: "w1", source: "assistant", text: "ALERT", at: wall });
      assert.equal(readTriggersFile(stateDir).watches.length, 0, "once watch fires normally after unfreeze");
      engine.dispose();
    });
  });

  it("T-7: multiple zero-remaining timers rearm with strictly increasing positive spread", () => {
    withEnv(({ stateDir }) => {
      let wall = 1_700_000_000_000;
      const scheduler = new FakeScheduler();
      const engine = new DaemonPulseEngine({
        stateDir, now: () => wall,
        scheduleTimer: scheduler.schedule, cancelTimer: scheduler.cancel,
      });
      for (let i = 1; i <= 4; i += 1) {
        engine.onPolicyAction(triggerPayload("add_timer", {
          action: "add_timer", kind: "one_shot", delaySec: 5, prompt: `tick-${i}`, id: `t-spread-${i}`,
        }));
      }
      assert.equal(scheduler.pendingByDelay(5_000).length, 4);
      // Advance past every fireAt so all saved remainingMs == 0.
      wall += 10_000;
      engine.onPauseStateChanged(pauseSnapshot(true, { pausedOffsetMs: 0, pausedAt: wall }));
      assert.equal(scheduler.pending().length, 0);
      engine.onPauseStateChanged(pauseSnapshot(false, { pausedOffsetMs: 0 }));
      const delays = scheduler.pending().map((t) => t.delayMs).sort((a, b) => a - b);
      assert.equal(delays.length, 4);
      assert.ok(delays.every((d) => d > 0), `all rearmed delays must be > 0: ${delays}`);
      for (let i = 1; i < delays.length; i += 1) {
        assert.ok(delays[i]! > delays[i - 1]!, `strictly increasing stagger: ${delays}`);
      }
      engine.dispose();
    });
  });

  it("P1-A-DELTA: host SPI with pausedAt < wall (Δ=5000) re-mount has zero +Δ over-shift", () => {
    withEnv(({ stateDir, root }) => {
      const t0 = 1_700_000_000_000;
      const delta = 5_000;
      const segment = 15_000;
      let wall = t0;
      let flipped = false;
      let resumedAt: number | undefined;
      const host: AnyRecord = {
        isPaused: () => flipped,
        getPausedOffsetMs: (now = wall) =>
          flipped
            ? Math.max(0, now - t0)
            : resumedAt !== undefined
              ? resumedAt - t0
              : 0,
        getPauseState: () => ({
          paused: flipped,
          epoch: flipped ? 1 : 2,
          ...(flipped ? { pausedAt: t0 } : {}),
          pausedOffsetMs: host.getPausedOffsetMs(wall),
          staggerMs: 2500,
          inFlightCount: flipped ? 0 : 1,
          frozenWaiterCount: flipped ? 2 : 0,
          staggering: false,
        }),
      };
      setPauseHostProvider(() => host as any);

      // Part 1: pure clock transition with delayed notification (Δ=5000).
      flipped = true;
      wall = t0 + delta;
      const tEnter = applyPauseStateSnapshot(
        pauseSnapshot(true, { pausedAt: t0, pausedOffsetMs: delta }),
        wall,
        host as any,
      );
      assert.equal(tEnter.pauseDurationMs, 0);
      assert.equal(getPausedOffsetMs(wall, host as any), delta);
      assert.equal(logicalNow(wall, host as any), t0);
      wall = t0 + segment;
      const tResume = applyPauseStateSnapshot(
        pauseSnapshot(false, { pausedOffsetMs: segment }),
        wall,
        host as any,
      );
      assert.equal(
        tResume.pauseDurationMs,
        segment,
        `expected exact segment ${segment}, got ${tResume.pauseDurationMs} (+Δ over-shift)`,
      );
      assert.equal(tResume.wasPaused, true);
      assert.equal(tResume.transitioned, true);

      // Part 2: full runtime re-mount mid-pause with injected clock + host SPI.
      resetPauseClockForTests();
      resumedAt = undefined;
      flipped = true;
      wall = t0 + delta;
      const scheduler = new FakeScheduler();
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy, {
        stateDir, rootDir: root, persistentRoot: root, now: () => wall,
        scheduleTimer: scheduler.schedule, cancelTimer: scheduler.cancel,
        onAdvisory: () => true,
      });
      const engine = handle.getPulseEngine()!;
      engine.onPolicyAction(triggerPayload("add_timer", {
        action: "add_timer", kind: "one_shot", delaySec: 30, prompt: "tick", id: "t-delta",
      }));
      const before = readTriggersFile(stateDir).timers[0]!;
      assert.equal(scheduler.pending().length, 0, "remount during pause arms zero timers");
      assert.equal(getPauseStateSnapshot(wall).pausedAt, t0);
      assert.equal(getPausedOffsetMs(wall), delta);

      wall = t0 + segment;
      resumedAt = wall;
      flipped = false;
      policy.onPauseStateChanged!(pauseSnapshot(false, { pausedOffsetMs: segment }));
      assert.equal(
        readTriggersFile(stateDir).timers[0]!.nextRunAt,
        before.nextRunAt + segment,
        "TTL shift equals exact segment duration, no +Δ over-shift",
      );
      assert.equal(logicalNow(wall), t0);
      handle.dispose();
    });
  });

  it("P1-A-REPEAT: 5 repeated pause snapshots never amplify offset or unfreeze shift", () => {
    withEnv(({ stateDir, root }) => {
      const t0 = 1_700_000_000_000;
      let wall = t0;
      let flipped = false;
      let resumedAt: number | undefined;
      const host: AnyRecord = {
        isPaused: () => flipped,
        getPausedOffsetMs: (now = wall) =>
          flipped
            ? Math.max(0, now - t0)
            : resumedAt !== undefined
              ? resumedAt - t0
              : 0,
        getPauseState: () => ({
          paused: flipped,
          epoch: flipped ? 1 : 2,
          ...(flipped ? { pausedAt: t0 } : {}),
          pausedOffsetMs: host.getPausedOffsetMs(wall),
          staggerMs: 2500,
          inFlightCount: flipped ? 0 : 1,
          frozenWaiterCount: flipped ? 2 : 0,
          staggering: false,
        }),
      };
      setPauseHostProvider(() => host as any);
      const scheduler = new FakeScheduler();
      const policy = buildTestPolicy();
      const handle = wireDaemonRuntime(policy, {
        stateDir, rootDir: root, persistentRoot: root, now: () => wall,
        scheduleTimer: scheduler.schedule, cancelTimer: scheduler.cancel,
        onAdvisory: () => true,
      });
      const engine = handle.getPulseEngine()!;
      engine.onPolicyAction(triggerPayload("add_timer", {
        action: "add_timer", kind: "one_shot", delaySec: 30, prompt: "tick", id: "t-repeat",
      }));
      const before = readTriggersFile(stateDir).timers[0]!;
      flipped = true;
      policy.onPauseStateChanged!(pauseSnapshot(true, { pausedAt: t0, pausedOffsetMs: 0 }));

      for (let i = 1; i <= 5; i += 1) {
        wall = t0 + i * 1_000;
        policy.onPauseStateChanged!(
          pauseSnapshot(true, { pausedAt: t0, pausedOffsetMs: wall - t0 }),
        );
        assert.equal(getPausedOffsetMs(wall), wall - t0, `push #${i} offset not amplified`);
        assert.equal(logicalNow(wall), t0, `push #${i} logical clock stays frozen`);
      }
      wall += 10_000;
      const segment = wall - t0;
      resumedAt = wall;
      flipped = false;
      policy.onPauseStateChanged!(pauseSnapshot(false, { pausedOffsetMs: segment }));
      assert.equal(
        readTriggersFile(stateDir).timers[0]!.nextRunAt,
        before.nextRunAt + segment,
        "unfreeze shift equals exact segment duration despite 5 repeated snapshots",
      );
      assert.equal(logicalNow(wall), t0);
      handle.dispose();
    });
  });
});
