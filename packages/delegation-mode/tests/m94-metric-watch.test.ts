/**
 * M9.4 Daemon metric-watch triggers & zero-token declarative autoActions pipeline tests.
 *
 * Covers:
 * - `daemon_triggers(action="add_metric_watch")` schema validation, defaults, clamps, 32-watch cap,
 *   remove / list / clear(kind="metric_watches") and `<stateDir>/triggers.json` persistence.
 * - All 8 metrics (`ctx_tokens`, `ctx_pct`, `status_dwell_sec`, `tool_dwell_sec`,
 *   `stream_silence_sec`, `reply_delta_sec`, `error_streak`, `retry_streak`) incl. derived fields.
 * - 5s zero-token host sampler (scheduled only with active metric watches, rescheduled in finally,
 *   cancelled by dispose), cooldown / once / maxHits / expiresAt / autoPauseWhenTreeIdle.
 * - `requireZeroProcessActivity`: baseline → active CPU/IO/pid suppression → zero-delta firing,
 *   dead process while running fires, probe throw suppresses, missing probe degrades to fire.
 * - All 5 declarative `autoActions`: `switch_model` (agy-cli trust exemption, *-free quota halt
 *   safety, interrupt/recover defaults), `advisory_steer` (template interpolation, agy-cli parent
 *   routing), `prefetch_history`, `ui_notice` (dedupe tolerance), `record_observation`.
 * - `wakeDaemon` modes (`always` / `on_action_error` / `never`): zero-token silent remediation
 *   when all actions succeed, high-signal `[Daemon Pulse Wakeup]` on action error.
 * - `[Auto-Metric]` pulse ledger, `metric_watch_triggered` metrics events + metrics.jsonl sink,
 *   `[Daemon Working Set]` MetricWatches section, dispose() zero timer leaks, strict 8-tool total.
 */
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {DAEMON_PULSE_DEBOUNCE_MS, DAEMON_PULSE_DEFAULT_METRIC_COOLDOWN_SEC, DAEMON_PULSE_DEFAULT_METRIC_MAX_HITS, DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES, DAEMON_PULSE_HARD_MAX_METRIC_HITS, DAEMON_PULSE_MAX_AUTO_ACTIONS, DAEMON_PULSE_MAX_METRIC_COOLDOWN_SEC, DAEMON_PULSE_MAX_METRIC_WATCHES, DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS, DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC, DaemonPulseEngine, applyTriggerAction, compareMetricValue, formatAutoMetricLedgerLine, formatDaemonWorkingSetBlock, formatMetricValue, formatPulseWakeupMessage, hasActiveMetricTree, metricValueForWatch, metricWatchMatchesWorker, pulseMemoryFilePath, readPulseMemoryFile, readTriggersFile, triggersFilePath, writeTriggersFile, type DaemonPulseHostLike, type DaemonPulseSnapshot, type DaemonPulseWakeupEntry, type MetricWatch, type WorkerHealthSnapshot, type WorkerProcessActivity} from "../src/daemon-pulse.ts";
import {DaemonL0Control, DaemonMetaMemory, daemonToolDefinitions, type DaemonToolRegistration} from "../src/daemon-tools.ts";

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const T = 1_700_900_000_000;

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function tempRoot(prefix = "m94-metric-watch-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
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

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeWorker(overrides: Partial<WorkerHealthSnapshot> = {}): WorkerHealthSnapshot {
  return {
    name: "w1",
    profile: "worker",
    backend: "pi",
    status: "running_tool",
    lifecycle: "active",
    resident: false,
    activeToolCount: 0,
    errorStreak: 0,
    retryStreak: 0,
    ...overrides,
  };
}

function makeMetricWatch(overrides: Partial<MetricWatch> = {}): MetricWatch {
  return {
    id: "mw-1",
    metric: "ctx_tokens",
    op: ">=",
    threshold: 1,
    targetWorker: "*",
    requireZeroProcessActivity: false,
    cooldownSec: 60,
    once: false,
    maxHits: 20,
    hits: 0,
    ttlMinutes: 60,
    createdAt: T,
    expiresAt: T + 3_600_000,
    autoPauseWhenTreeIdle: true,
    wakeDaemon: "always",
    autoActions: [],
    ...overrides,
  };
}

function baseWatchParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "add_metric_watch",
    metric: "ctx_tokens",
    op: ">=",
    threshold: 350_000,
    id: "mw-test",
    cooldownSec: 10,
    ...overrides,
  };
}

interface EngineHarnessOptions {
  now?: () => number;
  host?: () => DaemonPulseHostLike | undefined;
  deliver?: (message: string, target?: string) => unknown;
  metrics?: (event: Record<string, unknown>) => void;
  recordObservation?: (input: Record<string, unknown>) => unknown;
}

function newEngine(
  stateDir: string,
  scheduler: FakeScheduler,
  options: EngineHarnessOptions = {},
): DaemonPulseEngine {
  return new DaemonPulseEngine({
    stateDir,
    isFreeQuotaProtectedModel: (model?: string) =>
      testIsFreeQuotaProtectedModel(model),
    now: options.now ?? (() => T),
    host: options.host,
    deliver: options.deliver,
    metrics: options.metrics,
    recordObservation: options.recordObservation,
    scheduleTimer: scheduler.schedule,
    cancelTimer: scheduler.cancel,
  });
}

function addMetricWatch(
  engine: DaemonPulseEngine,
  params: Record<string, unknown>,
): Record<string, unknown> {
  return engine.onPolicyAction({
    worker: "daemon",
    profile: "daemon",
    action: "daemon_triggers",
    payload: baseWatchParams(params),
  }) as Record<string, unknown>;
}

function makeRegistration(root: string): DaemonToolRegistration {
  const stateDir = join(root, "state");
  return {
    daemon_l0_control: new DaemonL0Control({ stateDir, now: () => T }),
    daemon_meta_memory: new DaemonMetaMemory({
      stateDir,
      metaMemoryDir: join(root, "meta"),
      now: () => T,
    }),
    pulse: { stateDir, now: () => T },
  };
}

// ---------------------------------------------------------------------------
// 1. Schema, validation, defaults, persistence
// ---------------------------------------------------------------------------

test("M9.4 add_metric_watch: defaults, triggers.json persistence, list/remove/clear kinds", () => {
  const root = tempRoot();
  try {
    const result = applyTriggerAction(
      root,
      baseWatchParams({ id: undefined, cooldownSec: undefined, maxHits: undefined, ttlMinutes: undefined }),
      T,
    ) as Record<string, unknown>;
    assert.equal(result.ok, true, JSON.stringify(result));
    const watch = result.metricWatch as MetricWatch;
    assert.match(watch.id, /^mw/);
    assert.equal(watch.metric, "ctx_tokens");
    assert.equal(watch.op, ">=");
    assert.equal(watch.threshold, 350_000);
    assert.equal(watch.targetWorker, "*");
    assert.equal(watch.requireZeroProcessActivity, false);
    assert.equal(watch.cooldownSec, DAEMON_PULSE_DEFAULT_METRIC_COOLDOWN_SEC);
    assert.equal(watch.maxHits, DAEMON_PULSE_DEFAULT_METRIC_MAX_HITS);
    assert.equal(watch.ttlMinutes, DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES);
    assert.equal(watch.expiresAt, T + DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES * 60_000);
    assert.equal(watch.autoPauseWhenTreeIdle, true);
    assert.equal(watch.wakeDaemon, "always");
    assert.deepEqual(watch.autoActions, []);
    assert.equal(watch.once, false);
    assert.equal(watch.hits, 0);
    assert.equal(watch.createdAt, T);

    assert.equal(existsSync(triggersFilePath(root)), true);
    const file = readTriggersFile(root);
    assert.equal(file.metricWatches?.length, 1);
    assert.equal(file.metricWatches?.[0]?.id, watch.id);

    const listed = applyTriggerAction(root, { action: "list" }, T) as Record<string, unknown>;
    assert.equal(listed.ok, true);
    assert.equal((listed.metricWatches as MetricWatch[]).length, 1);

    // add a timer + stream watcher, then clear metric_watches only
    assert.equal(
      applyTriggerAction(root, { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "p" }, T).ok,
      true,
    );
    assert.equal(
      applyTriggerAction(root, { action: "add_watch", keywords: ["boom"], targetWorker: "w1" }, T).ok,
      true,
    );
    const cleared = applyTriggerAction(root, { action: "clear", kind: "metric_watches" }, T) as Record<
      string,
      unknown
    >;
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removedMetricWatches, 1);
    assert.equal(cleared.removedTimers, 0);
    assert.equal(cleared.removedWatches, 0);
    const after = readTriggersFile(root);
    assert.equal(after.timers.length, 1);
    assert.equal(after.watches.length, 1);
    assert.equal(after.metricWatches?.length, 0);

    // remove metric watch by id
    assert.equal(applyTriggerAction(root, baseWatchParams({ id: "mw-remove" }), T).ok, true);
    const removed = applyTriggerAction(root, { action: "remove", id: "mw-remove" }, T) as Record<
      string,
      unknown
    >;
    assert.equal(removed.ok, true);
    assert.equal(removed.kind, "metric_watch");
    const missing = applyTriggerAction(root, { action: "remove", id: "nope" }, T) as Record<
      string,
      unknown
    >;
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "trigger_not_found");

    // clear all removes everything
    const clearedAll = applyTriggerAction(root, { action: "clear", kind: "all" }, T) as Record<
      string,
      unknown
    >;
    assert.equal(clearedAll.ok, true);
    assert.equal(clearedAll.removedTimers, 1);
    assert.equal(clearedAll.removedWatches, 1);
    assert.equal(readTriggersFile(root).timers.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 add_metric_watch: schema validation rejects bad metric/op/threshold/actions/wakeDaemon", () => {
  const root = tempRoot();
  try {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ metric: "nope" }, "invalid_metric"],
      [{ metric: undefined }, "invalid_metric"],
      [{ op: "!=" }, "invalid_metric_op"],
      [{ threshold: "350000" }, "threshold_must_be_finite_number"],
      [{ threshold: Number.NaN }, "threshold_must_be_finite_number"],
      [{ threshold: Number.POSITIVE_INFINITY }, "threshold_must_be_finite_number"],
      [{ targetStatus: 42 }, "invalid_target_status"],
      [{ targetStatus: ["ok", 3] }, "invalid_target_status"],
      [{ autoActions: "switch_model" }, "autoActions_must_be_array"],
      [{ wakeDaemon: "sometimes" }, "invalid_wakeDaemon"],
      [{ autoActions: ["switch_model"] }, "auto_action_must_be_object"],
      [{ autoActions: [{ type: "explode" }] }, "invalid_auto_action_type:explode"],
      [{ autoActions: [{}] }, "invalid_auto_action_type:missing"],
      [{ autoActions: [{ type: "switch_model", model: 5 }] }, "switch_model_model_invalid"],
      [{ autoActions: [{ type: "switch_model", thinkingLevel: 5 }] }, "switch_model_thinkingLevel_invalid"],
      [{ autoActions: [{ type: "advisory_steer" }] }, "advisory_steer_message_required"],
      [{ autoActions: [{ type: "advisory_steer", message: "   " }] }, "advisory_steer_message_required"],
      [{ autoActions: [{ type: "prefetch_history", limit: 0 }] }, "prefetch_history_limit_invalid"],
      [{ autoActions: [{ type: "prefetch_history", grep: 7 }] }, "prefetch_history_grep_invalid"],
      [{ autoActions: [{ type: "ui_notice" }] }, "ui_notice_message_required"],
      [{ autoActions: [{ type: "ui_notice", message: "x", level: "fatal" }] }, "ui_notice_level_invalid"],
      [{ autoActions: [{ type: "record_observation" }] }, "record_observation_summary_required"],
      [
        {
          autoActions: Array.from({ length: DAEMON_PULSE_MAX_AUTO_ACTIONS + 1 }, () => ({
            type: "record_observation",
            summary: "s",
          })),
        },
        "too_many_auto_actions",
      ],
    ];
    for (const [overrides, expected] of cases) {
      const result = applyTriggerAction(root, baseWatchParams(overrides), T) as Record<string, unknown>;
      assert.equal(result.ok, false, `expected failure for ${JSON.stringify(overrides)}`);
      assert.equal(result.error, expected, `error code for ${JSON.stringify(overrides)}`);
    }
    assert.equal(readTriggersFile(root).metricWatches?.length ?? 0, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 add_metric_watch: clamps, wakeDaemon defaults, filters, and 32-watch cap", () => {
  const root = tempRoot();
  try {
    const low = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-low", cooldownSec: 1, maxHits: 0, ttlMinutes: 0 }),
      T,
    ) as Record<string, unknown>;
    assert.equal(low.ok, true);
    const lowWatch = low.metricWatch as MetricWatch;
    assert.equal(lowWatch.cooldownSec, DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC);
    assert.equal(lowWatch.maxHits, 1);
    assert.equal(lowWatch.ttlMinutes, 1);

    const high = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-high", cooldownSec: 99_999, maxHits: 999, ttlMinutes: 99_999 }),
      T,
    ) as Record<string, unknown>;
    assert.equal(high.ok, true);
    const highWatch = high.metricWatch as MetricWatch;
    assert.equal(highWatch.cooldownSec, 3600);
    assert.equal(highWatch.maxHits, DAEMON_PULSE_HARD_MAX_METRIC_HITS);
    assert.equal(highWatch.ttlMinutes, 1440);

    // wakeDaemon default: switch_model / advisory_steer -> on_action_error; otherwise always
    const withSwitch = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-sw", autoActions: [{ type: "switch_model", model: "x/y" }] }),
      T,
    ).metricWatch as MetricWatch;
    assert.equal(withSwitch.wakeDaemon, "on_action_error");
    const withSteer = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-steer", autoActions: [{ type: "advisory_steer", message: "hi {worker}" }] }),
      T,
    ).metricWatch as MetricWatch;
    assert.equal(withSteer.wakeDaemon, "on_action_error");
    const withNotice = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-notice", autoActions: [{ type: "ui_notice", message: "hi" }] }),
      T,
    ).metricWatch as MetricWatch;
    assert.equal(withNotice.wakeDaemon, "always");
    const withHistory = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-hist", autoActions: [{ type: "prefetch_history", limit: 5 }] }),
      T,
    ).metricWatch as MetricWatch;
    assert.equal(withHistory.wakeDaemon, "always");
    const explicitNever = applyTriggerAction(
      root,
      baseWatchParams({
        id: "mw-never",
        wakeDaemon: "never",
        autoActions: [{ type: "switch_model" }],
      }),
      T,
    ).metricWatch as MetricWatch;
    assert.equal(explicitNever.wakeDaemon, "never");

    // targetStatus string normalized to array; toolName + requireZeroProcessActivity preserved
    const filtered = applyTriggerAction(
      root,
      baseWatchParams({
        id: "mw-filter",
        metric: "tool_dwell_sec",
        op: ">",
        threshold: 60,
        targetStatus: "running_tool",
        toolName: "bash",
        requireZeroProcessActivity: true,
        targetWorker: "w1",
        targetProfile: "worker",
        once: true,
        label: "stuck tool",
        prompt: "check the build",
      }),
      T,
    ).metricWatch as MetricWatch;
    assert.deepEqual(filtered.targetStatus, ["running_tool"]);
    assert.equal(filtered.toolName, "bash");
    assert.equal(filtered.requireZeroProcessActivity, true);
    assert.equal(filtered.once, true);
    assert.equal(filtered.label, "stuck tool");
    assert.equal(filtered.prompt, "check the build");
    assert.equal(filtered.targetWorker, "w1");
    assert.equal(filtered.targetProfile, "worker");
    const arrayStatus = applyTriggerAction(
      root,
      baseWatchParams({ id: "mw-filter2", targetStatus: ["waiting_llm", "running_tool", "waiting_llm"] }),
      T,
    ).metricWatch as MetricWatch;
    assert.deepEqual(arrayStatus.targetStatus, ["waiting_llm", "running_tool"]);

    // fill to 32 and reject the 33rd
    let count = (readTriggersFile(root).metricWatches ?? []).length;
    while (count < DAEMON_PULSE_MAX_METRIC_WATCHES) {
      const res = applyTriggerAction(root, baseWatchParams({ id: `mw-fill-${count}` }), T) as Record<
        string,
        unknown
      >;
      assert.equal(res.ok, true, `fill ${count}: ${JSON.stringify(res)}`);
      count += 1;
    }
    assert.equal(readTriggersFile(root).metricWatches?.length, DAEMON_PULSE_MAX_METRIC_WATCHES);
    const over = applyTriggerAction(root, baseWatchParams({ id: "mw-over" }), T) as Record<
      string,
      unknown
    >;
    assert.equal(over.ok, false);
    assert.equal(over.error, "metric_watch_limit_reached");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Pure metric helpers
// ---------------------------------------------------------------------------

test("M9.4 metricValueForWatch + compareMetricValue: all 8 metrics incl. derived fallbacks", () => {
  const watchFor = (metric: string, extra: Partial<MetricWatch> = {}): MetricWatch =>
    makeMetricWatch({ metric: metric as MetricWatch["metric"], ...extra });

  const full = makeWorker({
    contextTokens: 360_000,
    contextWindow: 400_000,
    contextPct: 90,
    statusDwellMs: 45_000,
    oldestActiveTool: { toolCallId: "tc-1", toolName: "bash", startedAt: T - 90_000, dwellMs: 90_000 },
    activeToolCount: 1,
    streamSilenceMs: 12_500,
    replyDeltaMs: 7_500,
    errorStreak: 3,
    retryStreak: 2,
  });
  assert.equal(metricValueForWatch(watchFor("ctx_tokens"), full, T), 360_000);
  assert.equal(metricValueForWatch(watchFor("ctx_pct"), full, T), 90);
  assert.equal(metricValueForWatch(watchFor("status_dwell_sec"), full, T), 45);
  assert.equal(metricValueForWatch(watchFor("tool_dwell_sec"), full, T), 90);
  assert.equal(metricValueForWatch(watchFor("tool_dwell_sec", { toolName: "bash" }), full, T), 90);
  assert.equal(
    metricValueForWatch(watchFor("tool_dwell_sec", { toolName: "grep" }), full, T),
    undefined,
    "toolName filter mismatch yields undefined",
  );
  assert.equal(metricValueForWatch(watchFor("stream_silence_sec"), full, T), 12.5);
  assert.equal(metricValueForWatch(watchFor("reply_delta_sec"), full, T), 7.5);
  assert.equal(metricValueForWatch(watchFor("error_streak"), full, T), 3);
  assert.equal(metricValueForWatch(watchFor("retry_streak"), full, T), 2);

  // derived fallbacks (no *Ms / *Pct fields)
  const derived = makeWorker({
    contextTokens: 200_000,
    contextWindow: 400_000,
    statusEnteredAt: T - 30_000,
    oldestActiveTool: {
      toolCallId: "tc-2",
      toolName: "bash",
      startedAt: T - 15_000,
      dwellMs: Number.NaN,
    },
    activeToolCount: 1,
    lastDeltaAt: T - 8_000,
    lastLlmReplyAt: T - 4_000,
  });
  assert.equal(metricValueForWatch(watchFor("ctx_pct"), derived, T), 50);
  assert.equal(metricValueForWatch(watchFor("status_dwell_sec"), derived, T), 30);
  assert.equal(metricValueForWatch(watchFor("tool_dwell_sec"), derived, T), 15);
  assert.equal(metricValueForWatch(watchFor("stream_silence_sec"), derived, T), 8);
  assert.equal(metricValueForWatch(watchFor("reply_delta_sec"), derived, T), 4);

  // missing data returns undefined except the streak metrics
  const bare = makeWorker({});
  assert.equal(metricValueForWatch(watchFor("ctx_tokens"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("ctx_pct"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("status_dwell_sec"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("tool_dwell_sec"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("stream_silence_sec"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("reply_delta_sec"), bare, T), undefined);
  assert.equal(metricValueForWatch(watchFor("error_streak"), bare, T), 0);
  assert.equal(metricValueForWatch(watchFor("retry_streak"), bare, T), 0);

  // compare ops
  assert.equal(compareMetricValue(10, ">=", 10), true);
  assert.equal(compareMetricValue(10, ">", 10), false);
  assert.equal(compareMetricValue(10, ">", 9.5), true);
  assert.equal(compareMetricValue(10, "<=", 10), true);
  assert.equal(compareMetricValue(10, "<", 10), false);
  assert.equal(compareMetricValue(10, "==", 10), true);
  assert.equal(compareMetricValue(10, "==", 11), false);

  assert.equal(formatMetricValue(360_000), "360000");
  assert.equal(formatMetricValue(12.3456), "12.35");
});

test("M9.4 metricWatchMatchesWorker filters + hasActiveMetricTree", () => {
  const worker = makeWorker({
    name: "w1",
    profile: "worker",
    status: "running_tool",
    oldestActiveTool: { toolCallId: "tc", toolName: "bash", startedAt: T - 1000, dwellMs: 1000 },
    activeToolCount: 1,
  });
  assert.equal(metricWatchMatchesWorker(makeMetricWatch(), worker), true);
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ targetWorker: "w2" }), worker), false);
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ targetWorker: "w1" }), worker), true);
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ targetProfile: "orchestrator" }), worker), false);
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ targetProfile: "worker" }), worker), true);
  assert.equal(
    metricWatchMatchesWorker(makeMetricWatch({ targetStatus: ["waiting_llm", "running_tool"] }), worker),
    true,
  );
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ targetStatus: ["idle"] }), worker), false);
  assert.equal(metricWatchMatchesWorker(makeMetricWatch({ metric: "tool_dwell_sec" }), worker), true);
  assert.equal(
    metricWatchMatchesWorker(makeMetricWatch({ metric: "tool_dwell_sec", toolName: "bash" }), worker),
    true,
  );
  assert.equal(
    metricWatchMatchesWorker(makeMetricWatch({ metric: "tool_dwell_sec", toolName: "grep" }), worker),
    false,
  );
  assert.equal(
    metricWatchMatchesWorker(makeMetricWatch({ metric: "tool_dwell_sec" }), makeWorker({ name: "w2" })),
    false,
    "tool_dwell_sec requires an active tool",
  );
  assert.equal(metricWatchMatchesWorker(makeMetricWatch(), { ...worker, name: "" }), false);

  assert.equal(hasActiveMetricTree([makeWorker({ status: "running_tool" })]), true);
  assert.equal(hasActiveMetricTree([makeWorker({ status: "pending_idle" })]), true);
  assert.equal(hasActiveMetricTree([makeWorker({ status: "waiting_ask_tool" })]), true);
  assert.equal(hasActiveMetricTree([makeWorker({ status: "idle" })]), false);
  assert.equal(
    hasActiveMetricTree([makeWorker({ status: "running_tool", resident: true })]),
    false,
    "resident daemon is not counted as active tree",
  );
  assert.equal(
    hasActiveMetricTree([makeWorker({ status: "running_tool", lifecycle: "discarded" })]),
    false,
  );
  assert.equal(
    hasActiveMetricTree([makeWorker({ status: "running_tool", lifecycle: "suspended" })]),
    false,
  );
  assert.equal(hasActiveMetricTree([]), false);
});

test("M9.4 formatAutoMetricLedgerLine + [Daemon Working Set] MetricWatches section", () => {
  const line = formatAutoMetricLedgerLine({
    at: T,
    watchId: "mw-1",
    worker: "w1",
    metric: "ctx_tokens",
    op: ">=",
    threshold: 350_000,
    value: 360_000,
    actions: ["switch_model:ok", "ui_notice:err:ui_notice_unavailable"],
    actionErrors: ["ui_notice:err:ui_notice_unavailable"],
    wakeDaemon: "on_action_error",
    label: "ctx guard",
    prompt: "check ctx",
  });
  assert.match(line, /^\[.*\] \[Auto-Metric\] id=mw-1 worker=w1 metric=ctx_tokens op=>= threshold=350000 value=360000/);
  assert.ok(line.includes("actions=switch_model:ok,ui_notice:err:ui_notice_unavailable"));
  assert.ok(line.includes("errors=ui_notice:err:ui_notice_unavailable"));
  assert.ok(line.includes("wake=on_action_error"));
  assert.ok(line.includes("label=ctx guard"));
  assert.ok(line.includes("note=check ctx"));
  assert.equal(line.includes("\n"), false, "ledger entry must be single-line");
  assert.ok(line.length <= 400);

  const snapshot: DaemonPulseSnapshot = {
    timers: [],
    watches: [],
    pins: [],
    ledger: [],
    metricWatches: [
      makeMetricWatch({
        id: "mw-1",
        targetWorker: "w1",
        targetProfile: "worker",
        targetStatus: ["running_tool"],
        toolName: "bash",
        metric: "tool_dwell_sec",
        op: ">",
        threshold: 60,
        requireZeroProcessActivity: true,
        once: true,
        wakeDaemon: "on_action_error",
        autoActions: [
          { type: "switch_model", model: "x/y" },
          { type: "advisory_steer", message: "hi" },
        ],
        label: "stuck tool",
      }),
    ],
    generatedAt: T,
  };
  const block = formatDaemonWorkingSetBlock(snapshot);
  assert.ok(block.includes("MetricWatches (1):"));
  assert.ok(
    block.includes(
      "- [mw-1] tool_dwell_sec > 60 target=w1 profile=worker status=running_tool tool=bash hits=0/20 cooldown=60s once zeroProc=true wake=on_action_error actions=switch_model,advisory_steer label=stuck tool",
    ),
    block,
  );
  const emptyBlock = formatDaemonWorkingSetBlock({
    timers: [],
    watches: [],
    pins: [],
    ledger: [],
    metricWatches: [],
    generatedAt: T,
  });
  assert.ok(emptyBlock.includes("MetricWatches: none"));
});

// ---------------------------------------------------------------------------
// 3. 5s sampler lifecycle & gating
// ---------------------------------------------------------------------------

test("M9.4 engine: 5s sampler armed only with metricWatches, reschedules, dispose clears all timers", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, {
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 10 })] }),
    });
    assert.equal(scheduler.pending().length, 0, "no sampler without metric watches");
    assert.equal(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS, 5000);

    addMetricWatch(engine, { id: "mw-1", threshold: 100, cooldownSec: 10 });
    assert.equal(scheduler.pendingByDelay(5000).length, 1, "sampler armed at 5000ms");

    // firing the sampler samples + reschedules itself in finally
    assert.equal(scheduler.fireDelay(5000), true);
    await wait(10);
    assert.equal(scheduler.pendingByDelay(5000).length, 1, "sampler reschedules after each tick");

    // removing the last metric watch cancels the sampler
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "remove", id: "mw-1" },
    });
    assert.equal(scheduler.pendingByDelay(5000).length, 0, "sampler stops when no metric watches remain");

    // re-add + queue a debounce wakeup, then dispose -> zero pending timers
    addMetricWatch(engine, { id: "mw-2", threshold: 5 });
    assert.equal(scheduler.pendingByDelay(5000).length, 1);
    engine.enqueuePatrolWakeup({ reason: "test_patrol", summary: "x" });
    assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_DEBOUNCE_MS).length, 1);
    engine.dispose();
    assert.equal(engine.isDisposed(), true);
    assert.equal(scheduler.pending().length, 0, "dispose cancels sampler + debounce + all handles");
    assert.deepEqual(engine.getStatusSnapshot(), {
      timers: [],
      watches: [],
      pins: [],
      ledger: [],
      inbox: 0,
      daemonInFlight: false,
      metricWatches: [],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 sampler: metrics.jsonl sink records metric_watch_triggered + sampler skips when host lacks snapshot", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    mkdirSync(stateDir, { recursive: true });
    const scheduler = new FakeScheduler();
    const metricsFile = join(stateDir, "metrics.jsonl");
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 400_000 })] }),
      metrics: (event) => appendFileSync(metricsFile, `${JSON.stringify(event)}\n`, "utf8"),
    });
    addMetricWatch(engine, {
      id: "mw-jsonl",
      threshold: 350_000,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "ctx={value}" }],
    });
    const summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    const lines = readFileSync(metricsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const triggered = lines.find((entry) => entry.type === "metric_watch_triggered");
    assert.ok(triggered, "metrics.jsonl carries metric_watch_triggered");
    assert.equal(triggered!.id, "mw-jsonl");
    assert.equal(triggered!.worker, "w1");
    assert.equal(triggered!.metric, "ctx_tokens");
    assert.equal(triggered!.threshold, 350_000);
    assert.equal(triggered!.value, 400_000);
    assert.equal(triggered!.wokeDaemon, false);
    assert.ok(lines.some((entry) => entry.type === "metric_watch_observation"));
    engine.dispose();

    // host without getWorkersHealthSnapshot -> sampler is a no-op
    const scheduler2 = new FakeScheduler();
    const engine2 = newEngine(join(root, "state2"), scheduler2, { host: () => ({}) });
    addMetricWatch(engine2, { id: "mw-nohost", threshold: 1 });
    assert.deepEqual(await engine2.sampleMetricWatches(), { sampled: 0, triggered: 0, suppressed: 0 });
    engine2.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. All 8 metrics end-to-end
// ---------------------------------------------------------------------------

const METRIC_CASES: Array<{
  metric: string;
  op: string;
  threshold: number;
  worker: Partial<WorkerHealthSnapshot>;
  expectedValue: number;
}> = [
  { metric: "ctx_tokens", op: ">=", threshold: 350_000, worker: { contextTokens: 360_000 }, expectedValue: 360_000 },
  { metric: "ctx_pct", op: ">", threshold: 80, worker: { contextPct: 91.5 }, expectedValue: 91.5 },
  { metric: "status_dwell_sec", op: ">=", threshold: 300, worker: { statusDwellMs: 420_000 }, expectedValue: 420 },
  {
    metric: "tool_dwell_sec",
    op: ">",
    threshold: 60,
    worker: {
      activeToolCount: 1,
      oldestActiveTool: { toolCallId: "tc-1", toolName: "bash", startedAt: T - 120_000, dwellMs: 120_000 },
    },
    expectedValue: 120,
  },
  { metric: "stream_silence_sec", op: ">=", threshold: 90, worker: { streamSilenceMs: 95_000 }, expectedValue: 95 },
  { metric: "reply_delta_sec", op: ">", threshold: 120, worker: { replyDeltaMs: 150_000 }, expectedValue: 150 },
  { metric: "error_streak", op: ">=", threshold: 2, worker: { errorStreak: 3 }, expectedValue: 3 },
  { metric: "retry_streak", op: "==", threshold: 2, worker: { retryStreak: 2 }, expectedValue: 2 },
];

for (const c of METRIC_CASES) {
  test(`M9.4 metric ${c.metric}: breach triggers zero-token remediation, ledger, metrics + wakeup`, async () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    try {
      const scheduler = new FakeScheduler();
      const delivered: Array<{ message: string; target?: string }> = [];
      const metrics: Array<Record<string, unknown>> = [];
      const observations: Array<Record<string, unknown>> = [];
      const worker = makeWorker({ ...c.worker, model: "example-provider/synth-fast" });
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [worker] }),
        deliver: (message, target) => delivered.push({ message, target }),
        metrics: (event) => metrics.push(event),
        recordObservation: (input) => observations.push(input),
      });
      const added = addMetricWatch(engine, {
        id: `mw-${c.metric}`,
        metric: c.metric,
        op: c.op,
        threshold: c.threshold,
        targetWorker: "w1",
        autoActions: [
          {
            type: "record_observation",
            category: "m94",
            summary: "{worker} {metric}={value} threshold={threshold} tool={toolName} model={model}",
          },
        ],
      });
      assert.equal(added.ok, true, JSON.stringify(added));

      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.sampled, 1);
      assert.equal(summary.triggered, 1);
      assert.equal(summary.suppressed, 0);

      // [Auto-Metric] ledger line persisted in pulse-memory.json
      assert.equal(existsSync(pulseMemoryFilePath(stateDir)), true);
      const memory = readPulseMemoryFile(stateDir);
      assert.equal(memory.ledger.length, 1);
      const ledgerLine = memory.ledger[0]!;
      assert.ok(ledgerLine.includes("[Auto-Metric]"), ledgerLine);
      assert.ok(ledgerLine.includes(`id=mw-${c.metric}`), ledgerLine);
      assert.ok(ledgerLine.includes("worker=w1"), ledgerLine);
      assert.ok(ledgerLine.includes(`metric=${c.metric}`), ledgerLine);
      assert.ok(ledgerLine.includes(`op=${c.op}`), ledgerLine);
      assert.ok(ledgerLine.includes(`threshold=${formatMetricValue(c.threshold)}`), ledgerLine);
      assert.ok(ledgerLine.includes(`value=${formatMetricValue(c.expectedValue)}`), ledgerLine);
      assert.ok(ledgerLine.includes("actions=record_observation:ok"), ledgerLine);
      assert.ok(ledgerLine.includes("wake=always"), ledgerLine);

      // structured observation sink + template interpolation
      assert.equal(observations.length, 1);
      const obs = observations[0]!;
      assert.equal(obs.type, "metric_watch");
      assert.equal(obs.category, "m94");
      assert.equal(obs.worker, "w1");
      assert.equal(obs.metric, c.metric);
      assert.equal(obs.value, c.expectedValue);
      assert.equal(obs.watchId, `mw-${c.metric}`);
      const obsSummary = String(obs.summary);
      assert.equal(obsSummary.includes("{metric}"), false, "template must be interpolated");
      assert.ok(obsSummary.includes(`${c.metric}=${formatMetricValue(c.expectedValue)}`), obsSummary);
      assert.ok(obsSummary.includes("model=example-provider/synth-fast"), obsSummary);

      // metrics event
      const triggered = metrics.find((e) => e.type === "metric_watch_triggered");
      assert.ok(triggered, "metric_watch_triggered emitted");
      assert.equal(triggered!.id, `mw-${c.metric}`);
      assert.equal(triggered!.worker, "w1");
      assert.equal(triggered!.metric, c.metric);
      assert.equal(triggered!.op, c.op);
      assert.equal(triggered!.threshold, c.threshold);
      assert.equal(triggered!.value, c.expectedValue);
      assert.equal(triggered!.wakeDaemon, "always");
      assert.equal(triggered!.wokeDaemon, true);
      assert.deepEqual(triggered!.actionErrors, []);
      assert.deepEqual(
        (triggered!.actions as Array<{ type: string; ok: boolean }>).map((a) => [a.type, a.ok]),
        [["record_observation", true]],
      );
      assert.ok(metrics.some((e) => e.type === "metric_watch_observation" && e.metric === c.metric));

      // wakeup delivered through the 350ms debounce
      assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
      assert.equal(delivered.length, 1);
      const msg = delivered[0]!.message;
      assert.ok(msg.startsWith("[Daemon Pulse Wakeup]"), msg);
      assert.ok(msg.includes(`[metric] id=mw-${c.metric}`), msg);
      assert.ok(msg.includes("worker=w1"), msg);
      assert.ok(msg.includes(`metric=${c.metric}`), msg);
      assert.ok(msg.includes(`op=${c.op}`), msg);
      assert.ok(msg.includes(`threshold=${formatMetricValue(c.threshold)}`), msg);
      assert.ok(msg.includes(`value=${formatMetricValue(c.expectedValue)}`), msg);
      assert.ok(msg.includes("actions=record_observation:ok"), msg);
      assert.equal(delivered[0]!.target, "daemon");
      engine.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("M9.4 sampling: below-threshold and non-matching workers never trigger", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    let workers: WorkerHealthSnapshot[] = [makeWorker({ name: "w1", contextTokens: 100 })];
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => workers }),
    });
    addMetricWatch(engine, { id: "mw-ctx", metric: "ctx_tokens", op: ">=", threshold: 350_000, targetWorker: "w1" });

    let summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 0 }, "below threshold");

    workers = [makeWorker({ name: "w2", contextTokens: 400_000 })];
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 0, "targetWorker mismatch");

    workers = [makeWorker({ name: "w1", contextTokens: 400_000, profile: "orchestrator" })];
    addMetricWatch(engine, {
      id: "mw-prof",
      threshold: 100,
      targetWorker: "w1",
      targetProfile: "worker",
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "prof" }],
    });
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1, "profile mismatch skips mw-prof, mw-ctx fires");

    // targetStatus filter mismatch
    const root2 = join(root, "b");
    const scheduler2 = new FakeScheduler();
    const engine2 = newEngine(root2, scheduler2, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", status: "idle", contextTokens: 400_000 })] }),
    });
    addMetricWatch(engine2, { id: "mw-status", threshold: 100, targetStatus: ["running_tool"], autoPauseWhenTreeIdle: false, wakeDaemon: "never", autoActions: [{ type: "record_observation", summary: "s" }] });
    summary = await engine2.sampleMetricWatches();
    assert.equal(summary.triggered, 0, "targetStatus mismatch");
    engine.dispose();
    engine2.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 sampling: autoPauseWhenTreeIdle skips idle tree unless disabled", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    let workers: WorkerHealthSnapshot[] = [
      makeWorker({ name: "daemon", profile: "daemon", resident: true, status: "running_tool", contextTokens: 400_000 }),
      makeWorker({ name: "w1", status: "idle", contextTokens: 0 }),
    ];
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => workers }),
    });
    addMetricWatch(engine, {
      id: "mw-pause",
      threshold: 100,
      targetWorker: "daemon",
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "pause" }],
    });
    addMetricWatch(engine, {
      id: "mw-nopause",
      threshold: 100,
      targetWorker: "daemon",
      autoPauseWhenTreeIdle: false,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "nopause" }],
    });

    // idle tree (only resident daemon + idle leaf): mw-pause skipped, mw-nopause fires
    let summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1, "only the non-pausing watch fires on idle tree");
    const hits1 = readTriggersFile(stateDir).metricWatches ?? [];
    assert.equal(hits1.find((w) => w.id === "mw-pause")?.hits, 0);
    assert.equal(hits1.find((w) => w.id === "mw-nopause")?.hits, 1);

    // active tree: mw-pause fires too
    workers = [
      ...workers,
      makeWorker({ name: "w2", status: "waiting_llm", contextTokens: 10 }),
    ];
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1, "mw-pause fires once tree is active (mw-nopause in cooldown)");
    const hits2 = readTriggersFile(stateDir).metricWatches ?? [];
    assert.equal(hits2.find((w) => w.id === "mw-pause")?.hits, 1);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 sampling: cooldownSec, once, maxHits and expiresAt limit triggers", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
    });

    addMetricWatch(engine, {
      id: "mw-cd",
      threshold: 350_000,
      cooldownSec: 10,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "cd" }],
    });
    let summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(readTriggersFile(stateDir).metricWatches?.find((w) => w.id === "mw-cd")?.hits, 1);

    clock = T + 5_000;
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 0, "within cooldownSec suppressed");

    clock = T + 10_000;
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1, "after cooldown fires again");
    assert.equal(readTriggersFile(stateDir).metricWatches?.find((w) => w.id === "mw-cd")?.hits, 2);
    assert.equal(
      readTriggersFile(stateDir).metricWatches?.find((w) => w.id === "mw-cd")?.lastTriggeredAt,
      T + 10_000,
    );

    // once: removed from triggers.json after the first trigger
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "remove", id: "mw-cd" },
    });
    addMetricWatch(engine, {
      id: "mw-once",
      threshold: 350_000,
      once: true,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "once" }],
    });
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(
      readTriggersFile(stateDir).metricWatches?.some((w) => w.id === "mw-once"),
      false,
      "once watch removed after trigger",
    );
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 0);

    // maxHits: 2 -> removed after the second hit
    clock = T + 100_000;
    addMetricWatch(engine, {
      id: "mw-max",
      threshold: 350_000,
      maxHits: 2,
      cooldownSec: 10,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "max" }],
    });
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(readTriggersFile(stateDir).metricWatches?.find((w) => w.id === "mw-max")?.hits, 1);
    clock = T + 111_000;
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(
      readTriggersFile(stateDir).metricWatches?.some((w) => w.id === "mw-max"),
      false,
      "maxHits reached removes watch",
    );

    // expiresAt: ttlMinutes 1 -> expired after 60s; next policy action prunes disk
    clock = T + 200_000;
    addMetricWatch(engine, {
      id: "mw-ttl",
      threshold: 350_000,
      ttlMinutes: 1,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "ttl" }],
    });
    clock = T + 260_001;
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 0, "expired watch skipped");
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "list" },
    });
    assert.equal(
      readTriggersFile(stateDir).metricWatches?.some((w) => w.id === "mw-ttl"),
      false,
      "expired watch pruned from triggers.json",
    );
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. requireZeroProcessActivity
// ---------------------------------------------------------------------------

test("M9.4 requireZeroProcessActivity: baseline → active CPU/IO suppression → zero-delta firing", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const metrics: Array<Record<string, unknown>> = [];
    let probe: WorkerProcessActivity = {
      worker: "w1",
      backend: "pi",
      pid: 1001,
      alive: true,
      childPids: [],
      cpuTimeMs: 1000,
      ioBytes: 5000,
    };
    let probeCalls = 0;
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        getWorkersHealthSnapshot: () => [
          makeWorker({
            name: "w1",
            status: "running_tool",
            activeToolCount: 1,
            oldestActiveTool: { toolCallId: "tc", toolName: "bash", startedAt: T - 200_000, dwellMs: 200_000 },
          }),
        ],
        probeWorkerProcessActivity: async (target) => {
          probeCalls += 1;
          assert.equal(target, "w1");
          return probe;
        },
      }),
      metrics: (event) => metrics.push(event),
    });
    addMetricWatch(engine, {
      id: "mw-zero",
      metric: "tool_dwell_sec",
      op: ">",
      threshold: 60,
      toolName: "bash",
      requireZeroProcessActivity: true,
      cooldownSec: 10,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "stalled tool" }],
    });

    // first breach: baseline recorded, suppressed
    let summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 1 });
    assert.equal(probeCalls, 1);
    assert.ok(
      metrics.some(
        (e) => e.type === "metric_watch_process_baseline" && e.id === "mw-zero" && e.pid === 1001,
      ),
    );

    // active CPU growth (build/test running) -> suppressed, baseline updated
    clock += 5000;
    probe = { ...probe, childPids: [1002], cpuTimeMs: 4000 };
    summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 1 });
    assert.ok(
      metrics.some(
        (e) => e.type === "metric_watch_process_active" && e.id === "mw-zero" && e.deltaCpuMs === 3000,
      ),
    );

    // active IO growth -> suppressed
    clock += 5000;
    probe = { ...probe, cpuTimeMs: 4000, ioBytes: 9000 };
    summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 1 });

    // zero CPU/IO delta -> fires
    clock += 5000;
    summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 1, triggered: 1, suppressed: 0 });
    assert.equal(readPulseMemoryFile(stateDir).ledger.length, 1);
    assert.ok(readPulseMemoryFile(stateDir).ledger[0]!.includes("[Auto-Metric]"));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 requireZeroProcessActivity edge cases: pid change, dead process, probe throw, missing probe", async () => {
  const root = tempRoot();
  try {
    // A: pid change counts as activity; dead process while status running fires
    {
      const stateDir = join(root, "a");
      let clock = T;
      const scheduler = new FakeScheduler();
      let probe: WorkerProcessActivity = {
        worker: "w1",
        pid: 1001,
        alive: true,
        childPids: [],
        cpuTimeMs: 500,
        ioBytes: 100,
      };
      const engine = newEngine(stateDir, scheduler, {
        now: () => clock,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          probeWorkerProcessActivity: async () => probe,
        }),
      });
      addMetricWatch(engine, {
        id: "mw-a",
        threshold: 100,
        requireZeroProcessActivity: true,
        cooldownSec: 10,
        wakeDaemon: "never",
        autoActions: [{ type: "record_observation", summary: "a" }],
      });
      let summary = await engine.sampleMetricWatches();
      assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 1 });
      clock += 5000;
      probe = { ...probe, pid: 2002 };
      summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 0, "pid change treated as active");
      assert.equal(summary.suppressed, 1);
      clock += 5000;
      probe = { ...probe, alive: false };
      summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1, "dead process while status is running fires");
      engine.dispose();
    }

    // B: probe throw suppresses; missing probe degrades to firing
    {
      const stateDir = join(root, "b");
      const scheduler = new FakeScheduler();
      let mode: "throw" | "missing" = "throw";
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          ...(mode === "throw"
            ? {
                probeWorkerProcessActivity: async (): Promise<WorkerProcessActivity> => {
                  throw new Error("probe_failed");
                },
              }
            : {}),
        }),
      });
      addMetricWatch(engine, {
        id: "mw-b",
        threshold: 100,
        requireZeroProcessActivity: true,
        cooldownSec: 10,
        wakeDaemon: "never",
        autoActions: [{ type: "record_observation", summary: "b" }],
      });
      let summary = await engine.sampleMetricWatches();
      assert.deepEqual(summary, { sampled: 1, triggered: 0, suppressed: 1 }, "probe throw suppresses");
      mode = "missing";
      summary = await engine.sampleMetricWatches();
      assert.deepEqual(
        summary,
        { sampled: 1, triggered: 1, suppressed: 0 },
        "missing probe method degrades to firing",
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. autoActions: switch_model
// ---------------------------------------------------------------------------

test("M9.4 autoAction switch_model: host call options, silent remediation (no daemon wake)", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    const calls: Array<{ target: string; model?: string; options?: Record<string, unknown> }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({
        getWorkersHealthSnapshot: () => [
          makeWorker({ name: "w1", model: "example-provider/paid-fallback", contextTokens: 380_000 }),
        ],
        switchWorkerModel: async (target, model, options) => {
          calls.push({ target, model, options: options as Record<string, unknown> });
          return { ok: true, model: model ?? "auto" };
        },
      }),
      metrics: (event) => metrics.push(event),
      deliver: (message) => delivered.push(message),
    });
    const added = addMetricWatch(engine, {
      id: "mw-sw",
      threshold: 350_000,
      targetWorker: "w1",
      autoActions: [{ type: "switch_model", model: "example-provider/synth-fast", thinkingLevel: "high", reason: "ctx high" }],
    });
    assert.equal(added.ok, true);
    assert.equal((added.metricWatch as MetricWatch).wakeDaemon, "on_action_error");

    const summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, "w1");
    assert.equal(calls[0]!.model, "example-provider/synth-fast");
    assert.deepEqual(calls[0]!.options, {
      thinkingLevel: "high",
      reason: "ctx high",
      interrupt: true,
      recover: true,
    });

    // zero-token silent remediation: all autoActions succeeded -> no daemon wake
    assert.equal(engine.getStatusSnapshot().inbox, 0);
    assert.equal(
      scheduler.pendingByDelay(DAEMON_PULSE_DEBOUNCE_MS).length,
      0,
      "no wakeup debounce scheduled when all actions succeed",
    );
    assert.equal(delivered.length, 0);
    const event = metrics.find((e) => e.type === "metric_watch_triggered")!;
    assert.equal(event.wakeDaemon, "on_action_error");
    assert.equal(event.wokeDaemon, false);
    assert.deepEqual(event.actions, [{ type: "switch_model", ok: true, detail: "model=example-provider/synth-fast" }]);
    assert.deepEqual(event.actionErrors, []);
    const ledger = readPulseMemoryFile(stateDir).ledger;
    assert.equal(ledger.length, 1);
    assert.ok(ledger[0]!.includes("actions=switch_model:ok"));
    assert.ok(ledger[0]!.includes("wake=on_action_error"));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction switch_model: explicit interrupt/recover false, default reason, failure wakes daemon", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const calls: Array<{ target: string; model?: string; options?: Record<string, unknown> }> = [];
    const delivered: string[] = [];
    let result: unknown = { ok: true };
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
        switchWorkerModel: async (target, model, options) => {
          calls.push({ target, model, options: options as Record<string, unknown> });
          return result;
        },
      }),
      deliver: (message) => delivered.push(message),
    });
    addMetricWatch(engine, {
      id: "mw-sw2",
      threshold: 350_000,
      cooldownSec: 10,
      autoActions: [{ type: "switch_model", interrupt: false, recover: false }],
    });

    let summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(calls[0]!.model, undefined);
    assert.deepEqual(calls[0]!.options, {
      reason: "metric_watch:ctx_tokens",
      interrupt: false,
      recover: false,
    });

    // second hit: host returns false -> host_returned_false -> on_action_error wakes daemon
    clock = T + 10_000;
    result = false;
    summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(engine.getStatusSnapshot().inbox, 1);
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0]!.includes("[Daemon Pulse Wakeup]"));
    assert.ok(delivered[0]!.includes('actionErrors="switch_model:host_returned_false"'));
    const ledger = readPulseMemoryFile(stateDir).ledger;
    assert.equal(ledger.length, 2);
    assert.ok(ledger[1]!.includes("actions=switch_model:err:host_returned_false"));
    assert.ok(ledger[1]!.includes("errors=switch_model:host_returned_false"));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction switch_model: agy-cli trust exemption refuses switch and wakes daemon", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    let switchCalls = 0;
    const delivered: string[] = [];
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({
        getWorkersHealthSnapshot: () => [
          makeWorker({
            name: "agy-w",
            backend: "agy-cli",
            parent: "orch-main",
            contextTokens: 400_000,
          }),
        ],
        switchWorkerModel: async () => {
          switchCalls += 1;
          return { ok: true };
        },
      }),
      deliver: (message) => delivered.push(message),
      metrics: (event) => metrics.push(event),
    });
    addMetricWatch(engine, {
      id: "mw-agy",
      threshold: 350_000,
      targetWorker: "agy-w",
      autoActions: [{ type: "switch_model", model: "example-provider/synth-fast" }],
    });

    const summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.equal(switchCalls, 0, "agy-cli is trust-exempt and must never be switched");
    const event = metrics.find((e) => e.type === "metric_watch_triggered")!;
    assert.deepEqual(event.actionErrors, ["switch_model:agy_cli_trust_exemption"]);
    assert.equal(event.wokeDaemon, true, "on_action_error wakes on exemption failure");
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0]!.includes("backend=agy-cli"));
    assert.ok(delivered[0]!.includes("parent=orch-main"));
    assert.ok(delivered[0]!.includes('actionErrors="switch_model:agy_cli_trust_exemption"'));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction switch_model: *-free quota halt safety refuses switch (halt marker, free-quota error, host rejection)", async () => {
  const root = tempRoot();
  try {
    const scenarios: Array<{
      name: string;
      worker: Partial<WorkerHealthSnapshot>;
      hostResult?: unknown | (() => never);
      expected: string;
    }> = [
      {
        name: "halt_marker",
        worker: { haltMarker: "[QUOTA_EXHAUSTED_HALTED]", model: "example-provider/synth-fast" },
        expected: "quota_exhausted_halted",
      },
      {
        name: "quota_halted_flag",
        worker: { quotaHalted: true, model: "example-provider/synth-fast" },
        expected: "quota_exhausted_halted",
      },
      {
        name: "free_model_last_error",
        worker: { model: "example-provider/fast-free", lastError: "quota exhausted for today" },
        expected: "quota_exhausted_halted",
      },
      {
        name: "host_returns_quota_rejection",
        worker: { model: "example-provider/fast-free" },
        hostResult: { ok: false, error: "[QUOTA_EXHAUSTED_HALTED] halted" },
        expected: "quota_exhausted_halted",
      },
      {
        name: "host_throws_quota_marker",
        worker: { model: "example-provider/synth-fast" },
        hostResult: () => {
          throw new Error("[QUOTA_EXHAUSTED_HALTED] cannot switch");
        },
        expected: "quota_exhausted_halted",
      },
      {
        name: "host_generic_rejection",
        worker: { model: "example-provider/synth-fast" },
        hostResult: { ok: false, error: "boom" },
        expected: "boom",
      },
      {
        name: "host_delivered_false",
        worker: { model: "example-provider/synth-fast" },
        hostResult: { delivered: false },
        expected: "host_rejected",
      },
    ];

    for (const scenario of scenarios) {
      const stateDir = join(root, scenario.name);
      const scheduler = new FakeScheduler();
      let switchCalls = 0;
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "w1", contextTokens: 400_000, ...scenario.worker }),
          ],
          switchWorkerModel: async () => {
            switchCalls += 1;
            const r = scenario.hostResult;
            if (typeof r === "function") return (r as () => never)();
            return r ?? { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: `mw-${scenario.name}`,
        threshold: 350_000,
        targetWorker: "w1",
        autoActions: [{ type: "switch_model", model: "example-provider/synth-fast" }],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1, scenario.name);
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(
        ledger[0]!.includes(`errors=switch_model:${scenario.expected}`),
        `${scenario.name}: ${ledger[0]}`,
      );
      if (
        scenario.name !== "host_generic_rejection" &&
        scenario.name !== "host_delivered_false" &&
        scenario.name !== "host_returns_quota_rejection" &&
        scenario.name !== "host_throws_quota_marker"
      ) {
        assert.equal(switchCalls, 0, `${scenario.name}: host switch must not be called`);
      }
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction switch_model: unavailable host method fails cleanly", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 400_000 })] }),
    });
    addMetricWatch(engine, {
      id: "mw-nohost",
      threshold: 350_000,
      wakeDaemon: "never",
      autoActions: [{ type: "switch_model", model: "x/y" }],
    });
    const summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    const ledger = readPulseMemoryFile(stateDir).ledger;
    assert.ok(ledger[0]!.includes("errors=switch_model:switch_worker_model_unavailable"));
    assert.equal(engine.getStatusSnapshot().inbox, 0, "wakeDaemon=never suppresses wake even on error");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. autoActions: advisory_steer
// ---------------------------------------------------------------------------

test("M9.4 autoAction advisory_steer: template interpolation + urgent flag + host fallback chain", async () => {
  const root = tempRoot();
  try {
    // deliverAdvisory preferred
    {
      const stateDir = join(root, "a");
      const scheduler = new FakeScheduler();
      const advisories: Array<{ target: string; message: string; options?: unknown }> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({
              name: "w1",
              model: "m1",
              contextTokens: 400_000,
              activeToolCount: 1,
              oldestActiveTool: { toolCallId: "tc", toolName: "bash", startedAt: T - 120_000, dwellMs: 120_000 },
            }),
          ],
          deliverAdvisory: async (target, message, options) => {
            advisories.push({ target, message, options });
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-steer",
        metric: "tool_dwell_sec",
        op: ">",
        threshold: 60,
        targetWorker: "w1",
        wakeDaemon: "never",
        autoActions: [
          {
            type: "advisory_steer",
            urgent: true,
            message: "worker {worker} metric {metric} value {value} threshold {threshold} tool {toolName} model {model}",
          },
        ],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.equal(advisories.length, 1);
      assert.equal(advisories[0]!.target, "w1");
      assert.equal(
        advisories[0]!.message,
        "worker w1 metric tool_dwell_sec value 120 threshold 60 tool bash model m1",
      );
      assert.deepEqual(advisories[0]!.options, { urgent: true, caller: "daemon" });
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("actions=advisory_steer:ok"), ledger[0]);
      engine.dispose();
    }

    // sendAdvisory fallback
    {
      const stateDir = join(root, "b");
      const scheduler = new FakeScheduler();
      const sent: Array<{ message: string; target: string }> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          sendAdvisory: async (message, target) => {
            sent.push({ message, target: target ?? "" });
            return true;
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-send",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "hi {worker}" }],
      });
      await engine.sampleMetricWatches();
      assert.deepEqual(sent, [{ message: "hi w1", target: "w1" }]);
      engine.dispose();
    }

    // engine deliver fallback + advisory_host_unavailable + host failure detection
    {
      const stateDir = join(root, "c");
      const scheduler = new FakeScheduler();
      const delivered: Array<{ message: string; target?: string }> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
        deliver: (message, target) => delivered.push({ message, target }),
      });
      addMetricWatch(engine, {
        id: "mw-fallback",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "fallback {worker}" }],
      });
      await engine.sampleMetricWatches();
      assert.deepEqual(delivered, [{ message: "fallback w1", target: "w1" }]);
      engine.dispose();
    }

    {
      const stateDir = join(root, "d");
      const scheduler = new FakeScheduler();
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
      });
      addMetricWatch(engine, {
        id: "mw-nohost",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "nobody {worker}" }],
      });
      await engine.sampleMetricWatches();
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          "errors=advisory_steer:advisory_host_unavailable",
        ),
      );
      engine.dispose();
    }

    {
      const stateDir = join(root, "e");
      const scheduler = new FakeScheduler();
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          deliverAdvisory: async () => false,
        }),
      });
      addMetricWatch(engine, {
        id: "mw-false",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "rejected {worker}" }],
      });
      await engine.sampleMetricWatches();
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          "errors=advisory_steer:host_returned_false",
        ),
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction advisory_steer: agy-cli routes to non-root parent, never steers agy-cli directly", async () => {
  const root = tempRoot();
  try {
    // parent routing success
    {
      const stateDir = join(root, "a");
      const scheduler = new FakeScheduler();
      const advisories: Array<{ target: string; message: string }> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({
              name: "agy-leaf",
              backend: "agy-cli",
              parent: "orch-main",
              contextTokens: 400_000,
            }),
          ],
          deliverAdvisory: async (target, message) => {
            advisories.push({ target, message });
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-agysteer",
        threshold: 350_000,
        targetWorker: "agy-leaf",
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "please compact {worker}" }],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.deepEqual(advisories, [{ target: "orch-main", message: "please compact agy-leaf" }]);
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("actions=advisory_steer:ok"), ledger[0]);
      engine.dispose();
    }

    // missing / root parent -> agy_cli_no_parent_route
    for (const parent of [undefined, "root", ""]) {
      const stateDir = join(root, `no-parent-${String(parent)}`);
      const scheduler = new FakeScheduler();
      let delivered = 0;
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({
              name: "agy-leaf",
              backend: "agy-cli",
              ...(parent !== undefined ? { parent } : {}),
              contextTokens: 400_000,
            }),
          ],
          deliverAdvisory: async () => {
            delivered += 1;
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-agynoparent",
        threshold: 350_000,
        targetWorker: "agy-leaf",
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "never sent" }],
      });
      await engine.sampleMetricWatches();
      assert.equal(delivered, 0, `parent=${String(parent)} must not steer agy-cli directly`);
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          "errors=advisory_steer:agy_cli_no_parent_route",
        ),
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. autoActions: prefetch_history / ui_notice / record_observation
// ---------------------------------------------------------------------------

test("M9.4 autoAction prefetch_history: query shape, wakeup history summary, unavailable host", async () => {
  const root = tempRoot();
  try {
    {
      const stateDir = join(root, "a");
      const scheduler = new FakeScheduler();
      const queries: Array<{ target: string; query?: Record<string, unknown> }> = [];
      const delivered: string[] = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          getWorkerHistorySlice: async (target, query) => {
            queries.push({ target, query: query as Record<string, unknown> });
            return { summary: "3 errors near quota" };
          },
        }),
        deliver: (message) => delivered.push(message),
      });
      addMetricWatch(engine, {
        id: "mw-hist",
        threshold: 350_000,
        targetWorker: "w1",
        autoActions: [
          { type: "prefetch_history", limit: 20, tail: true, onlyErrors: true, includeTools: false, grep: "error" },
        ],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.equal(queries.length, 1);
      assert.equal(queries[0]!.target, "w1");
      assert.deepEqual(queries[0]!.query, {
        tail: true,
        limit: 20,
        onlyErrors: true,
        includeTools: false,
        grep: "error",
      });
      // prefetch_history-only watch defaults to wakeDaemon=always
      assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]!.includes('history="3 errors near quota"'), delivered[0]);
      engine.dispose();
    }

    {
      const stateDir = join(root, "b");
      const scheduler = new FakeScheduler();
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
      });
      addMetricWatch(engine, {
        id: "mw-nohist",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "prefetch_history", limit: 5 }],
      });
      await engine.sampleMetricWatches();
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          "errors=prefetch_history:history_slice_unavailable",
        ),
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction ui_notice: interpolation, dedupe tolerance, unavailable host", async () => {
  const root = tempRoot();
  try {
    {
      const stateDir = join(root, "a");
      const scheduler = new FakeScheduler();
      const notices: Array<Record<string, unknown>> = [];
      let result: unknown = { ok: true };
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          emitUiNotice: (notice) => {
            notices.push(notice as Record<string, unknown>);
            return result;
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-notice",
        threshold: 350_000,
        targetWorker: "w1",
        wakeDaemon: "never",
        autoActions: [
          {
            type: "ui_notice",
            title: "ctx {value} on {worker}",
            message: "threshold {threshold} ({metric})",
            level: "warning",
            dedupeKey: "ctx:{worker}",
          },
        ],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.equal(notices.length, 1);
      assert.deepEqual(notices[0], {
        title: "ctx 400000 on w1",
        message: "threshold 350000 (ctx_tokens)",
        level: "warning",
        dedupeKey: "ctx:w1",
      });
      let ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("actions=ui_notice:ok"), ledger[0]);
      engine.dispose();
    }

    {
      // deduplicated failure tolerated as success
      const stateDir = join(root, "b");
      const scheduler = new FakeScheduler();
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          emitUiNotice: () => ({ ok: false, deduplicated: true }),
        }),
      });
      addMetricWatch(engine, {
        id: "mw-dedupe",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "ui_notice", message: "dup" }],
      });
      await engine.sampleMetricWatches();
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("actions=ui_notice:ok"), ledger[0]);
      assert.ok(ledger[0]!.includes("errors=") === false, ledger[0]);
      engine.dispose();
    }

    {
      // missing host method -> ui_notice_unavailable
      const stateDir = join(root, "c");
      const scheduler = new FakeScheduler();
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
      });
      addMetricWatch(engine, {
        id: "mw-nonotice",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "ui_notice", message: "no host" }],
      });
      await engine.sampleMetricWatches();
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes("errors=ui_notice:ui_notice_unavailable"),
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 autoAction record_observation: sink + metrics emission, sink failure surfaces, no-sink still emits", async () => {
  const root = tempRoot();
  try {
    {
      const stateDir = join(root, "a");
      const scheduler = new FakeScheduler();
      const observations: Array<Record<string, unknown>> = [];
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", model: "m1", contextTokens: 400_000 })],
        }),
        metrics: (event) => metrics.push(event),
        recordObservation: (input) => {
          observations.push(input);
          return { ok: true };
        },
      });
      addMetricWatch(engine, {
        id: "mw-obs",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [
          { type: "record_observation", category: "ctx-{worker}", summary: "{metric}={value} on {worker}" },
        ],
      });
      await engine.sampleMetricWatches();
      assert.equal(observations.length, 1);
      assert.equal(observations[0]!.category, "ctx-w1");
      assert.equal(observations[0]!.summary, "ctx_tokens=400000 on w1");
      assert.equal(observations[0]!.model, "m1");
      assert.ok(metrics.some((e) => e.type === "metric_watch_observation" && e.watchId === "mw-obs"));
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("actions=record_observation:ok"), ledger[0]);
      engine.dispose();
    }

    {
      // sink throws -> action fails, metric_watch_observation not emitted
      const stateDir = join(root, "b");
      const scheduler = new FakeScheduler();
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
        metrics: (event) => metrics.push(event),
        recordObservation: () => {
          throw new Error("sink_down");
        },
      });
      addMetricWatch(engine, {
        id: "mw-obsfail",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "record_observation", summary: "fail {value}" }],
      });
      await engine.sampleMetricWatches();
      assert.equal(
        metrics.some((e) => e.type === "metric_watch_observation"),
        false,
        "no observation emitted on sink failure",
      );
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes("errors=record_observation:sink_down"),
      );
      engine.dispose();
    }

    {
      // no sink: metrics event still emitted
      const stateDir = join(root, "c");
      const scheduler = new FakeScheduler();
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })] }),
        metrics: (event) => metrics.push(event),
      });
      addMetricWatch(engine, {
        id: "mw-nosink",
        threshold: 350_000,
        wakeDaemon: "never",
        autoActions: [{ type: "record_observation", summary: "no sink {value}" }],
      });
      await engine.sampleMetricWatches();
      assert.ok(
        metrics.some(
          (e) => e.type === "metric_watch_observation" && e.summary === "no sink 400000",
        ),
      );
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. wakeDaemon modes + sequential pipeline
// ---------------------------------------------------------------------------

test("M9.4 pipeline: all 5 autoActions run sequentially, on_action_error stays silent when all succeed", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    const order: string[] = [];
    const delivered: string[] = [];
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({
        getWorkersHealthSnapshot: () => [
          makeWorker({
            name: "w1",
            model: "example-provider/paid-fallback",
            contextTokens: 380_000,
            activeToolCount: 1,
            oldestActiveTool: { toolCallId: "tc", toolName: "bash", startedAt: T - 120_000, dwellMs: 120_000 },
          }),
        ],
        getWorkerHistorySlice: async () => {
          order.push("prefetch_history");
          return { summary: "history: 2 errors" };
        },
        switchWorkerModel: async () => {
          order.push("switch_model");
          return { ok: true };
        },
        deliverAdvisory: async () => {
          order.push("advisory_steer");
          return { ok: true };
        },
        emitUiNotice: () => {
          order.push("ui_notice");
          return { ok: true };
        },
      }),
      deliver: (message) => delivered.push(message),
      metrics: (event) => metrics.push(event),
      recordObservation: () => {
        order.push("record_observation");
        return { ok: true };
      },
    });
    const added = addMetricWatch(engine, {
      id: "mw-all",
      metric: "ctx_tokens",
      op: ">=",
      threshold: 350_000,
      targetWorker: "w1",
      label: "full pipeline",
      prompt: "audit ctx pressure",
      autoActions: [
        { type: "prefetch_history", limit: 10, onlyErrors: true },
        { type: "switch_model", model: "example-provider/synth-fast", thinkingLevel: "high" },
        { type: "advisory_steer", message: "ctx high on {worker}: {value}" },
        { type: "ui_notice", title: "ctx guard", message: "{worker} at {value}", level: "info" },
        { type: "record_observation", category: "m94-pipeline", summary: "all actions ok for {worker}" },
      ],
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal((added.metricWatch as MetricWatch).wakeDaemon, "on_action_error");

    const summary = await engine.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    assert.deepEqual(order, [
      "prefetch_history",
      "switch_model",
      "advisory_steer",
      "ui_notice",
      "record_observation",
    ]);

    // all 5 succeeded -> on_action_error means zero-token silent remediation
    assert.equal(delivered.length, 0);
    assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_DEBOUNCE_MS).length, 0);
    assert.equal(engine.getStatusSnapshot().inbox, 0);

    const event = metrics.find((e) => e.type === "metric_watch_triggered")!;
    assert.equal(event.wokeDaemon, false);
    assert.equal(event.wakeDaemon, "on_action_error");
    assert.deepEqual(
      (event.actions as Array<{ type: string; ok: boolean }>).map((a) => [a.type, a.ok]),
      [
        ["prefetch_history", true],
        ["switch_model", true],
        ["advisory_steer", true],
        ["ui_notice", true],
        ["record_observation", true],
      ],
    );
    assert.deepEqual(event.actionErrors, []);

    const ledger = readPulseMemoryFile(stateDir).ledger;
    assert.equal(ledger.length, 1);
    assert.ok(
      ledger[0]!.includes(
        "actions=prefetch_history:ok,switch_model:ok,advisory_steer:ok,ui_notice:ok,record_observation:ok",
      ),
      ledger[0],
    );
    assert.ok(ledger[0]!.includes("wake=on_action_error"), ledger[0]);
    assert.ok(ledger[0]!.includes("label=full pipeline"), ledger[0]);
    assert.ok(ledger[0]!.includes("note=audit ctx pressure"), ledger[0]);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 wakeDaemon=always wakes daemon even when all autoActions succeed; never suppresses on error", async () => {
  const root = tempRoot();
  try {
    // always + all success -> wake with actions summary + prompt
    {
      const stateDir = join(root, "always");
      const scheduler = new FakeScheduler();
      const delivered: string[] = [];
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", contextTokens: 400_000 })],
          getWorkerHistorySlice: async () => ({ summary: "slice ok" }),
        }),
        deliver: (message) => delivered.push(message),
        metrics: (event) => metrics.push(event),
      });
      addMetricWatch(engine, {
        id: "mw-always",
        threshold: 350_000,
        targetWorker: "w1",
        wakeDaemon: "always",
        prompt: "please review",
        autoActions: [
          { type: "prefetch_history", limit: 5 },
          { type: "record_observation", summary: "ctx={value}" },
        ],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      const event = metrics.find((e) => e.type === "metric_watch_triggered")!;
      assert.equal(event.wakeDaemon, "always");
      assert.equal(event.wokeDaemon, true);
      assert.equal(engine.getStatusSnapshot().inbox, 1);
      assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]!.includes('[metric] id=mw-always'));
      assert.ok(delivered[0]!.includes("worker=w1"));
      assert.ok(delivered[0]!.includes("metric=ctx_tokens"));
      assert.ok(delivered[0]!.includes("op=>="));
      assert.ok(delivered[0]!.includes("threshold=350000"));
      assert.ok(delivered[0]!.includes("value=400000"));
      assert.ok(delivered[0]!.includes("actions=prefetch_history:ok,record_observation:ok"));
      assert.ok(delivered[0]!.includes('history="slice ok"'));
      assert.ok(delivered[0]!.includes('prompt="please review"'));
      engine.dispose();
    }

    // never + failing action -> no wake, still ledger + metrics
    {
      const stateDir = join(root, "never");
      const scheduler = new FakeScheduler();
      const delivered: string[] = [];
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "w1", backend: "agy-cli", parent: "orch", contextTokens: 400_000 }),
          ],
        }),
        deliver: (message) => delivered.push(message),
        metrics: (event) => metrics.push(event),
      });
      addMetricWatch(engine, {
        id: "mw-never",
        threshold: 350_000,
        targetWorker: "w1",
        wakeDaemon: "never",
        autoActions: [{ type: "switch_model", model: "x/y" }],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.equal(delivered.length, 0);
      assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_DEBOUNCE_MS).length, 0);
      assert.equal(engine.getStatusSnapshot().inbox, 0);
      const event = metrics.find((e) => e.type === "metric_watch_triggered")!;
      assert.equal(event.wokeDaemon, false);
      assert.equal(event.wakeDaemon, "never");
      assert.deepEqual(event.actionErrors, ["switch_model:agy_cli_trust_exemption"]);
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(ledger[0]!.includes("errors=switch_model:agy_cli_trust_exemption"));
      assert.ok(ledger[0]!.includes("wake=never"));
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Working set, persistence across engines, tool schema
// ---------------------------------------------------------------------------

test("M9.4 [Daemon Working Set]: getStatusSnapshot exposes active MetricWatches and formats them", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 10 })] }),
    });
    assert.equal(formatDaemonWorkingSetBlock({ ...engine.getStatusSnapshot(), generatedAt: T } as DaemonPulseSnapshot).includes("MetricWatches: none"), true);

    addMetricWatch(engine, {
      id: "mw-ws",
      metric: "ctx_pct",
      op: ">",
      threshold: 80,
      targetWorker: "w1",
      targetStatus: ["running_tool"],
      requireZeroProcessActivity: true,
      wakeDaemon: "on_action_error",
      autoActions: [{ type: "switch_model", model: "example-provider/synth-fast" }],
      label: "ctx pct guard",
    });
    const snapshot = engine.getStatusSnapshot();
    assert.equal(snapshot.metricWatches?.length, 1);
    assert.equal(snapshot.metricWatches?.[0]?.id, "mw-ws");
    const block = formatDaemonWorkingSetBlock({ ...snapshot, generatedAt: T } as DaemonPulseSnapshot);
    assert.ok(block.includes("MetricWatches (1):"), block);
    assert.ok(
      block.includes(
        "- [mw-ws] ctx_pct > 80 target=w1 status=running_tool hits=0/20 cooldown=10s zeroProc=true wake=on_action_error actions=switch_model label=ctx pct guard",
      ),
      block,
    );
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 persistence: triggers.json metricWatches reload into a fresh engine and continue hitting", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler1 = new FakeScheduler();
    const engine1 = newEngine(stateDir, scheduler1, { now: () => T });
    addMetricWatch(engine1, {
      id: "mw-persist",
      metric: "error_streak",
      op: ">=",
      threshold: 2,
      targetWorker: "w1",
      cooldownSec: 10,
      wakeDaemon: "never",
      autoActions: [{ type: "record_observation", summary: "persisted {value}" }],
    });
    engine1.dispose();
    const disk = readTriggersFile(stateDir);
    assert.equal(disk.metricWatches?.length, 1);
    assert.equal(disk.metricWatches?.[0]?.id, "mw-persist");
    assert.equal(disk.metricWatches?.[0]?.hits, 0);

    const scheduler2 = new FakeScheduler();
    const engine2 = newEngine(stateDir, scheduler2, {
      now: () => T + 1000,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ name: "w1", errorStreak: 4 })] }),
    });
    assert.equal(engine2.getStatusSnapshot().metricWatches?.length, 1, "fresh engine loads persisted watches");
    assert.equal(scheduler2.pendingByDelay(5000).length, 1, "sampler armed from persisted watch");
    const summary = await engine2.sampleMetricWatches();
    assert.equal(summary.triggered, 1);
    const after = readTriggersFile(stateDir).metricWatches?.[0];
    assert.equal(after?.hits, 1);
    assert.equal(after?.lastTriggeredAt, T + 1000);
    assert.ok(readPulseMemoryFile(stateDir).ledger[0]!.includes("value=4"));
    engine2.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 wakeup formatting: agy-cli metric entry carries hint, action errors and history summary", () => {
  const entry: DaemonPulseWakeupEntry = {
    kind: "metric",
    id: "mw-agy",
    label: "agy ctx",
    hitCount: 1,
    firstAt: T,
    lastAt: T,
    worker: "agy-leaf",
    profile: "worker",
    backend: "agy-cli",
    parent: "orch-main",
    metric: "ctx_tokens",
    op: ">=",
    value: 400_000,
    threshold: 350_000,
    actions: "switch_model:err:agy_cli_trust_exemption",
    actionErrors: "switch_model:agy_cli_trust_exemption",
    historySummary: "last 3 entries: quota",
    prompt: "route via parent",
  };
  const message = formatPulseWakeupMessage([entry], 0, T);
  assert.ok(message.startsWith("[Daemon Pulse Wakeup] at="));
  assert.ok(message.includes("1) [metric] id=mw-agy label=agy ctx worker=agy-leaf profile=worker backend=agy-cli"));
  assert.ok(message.includes("metric=ctx_tokens op=>= threshold=350000 value=400000"));
  assert.ok(message.includes("actions=switch_model:err:agy_cli_trust_exemption"));
  assert.ok(message.includes('actionErrors="switch_model:agy_cli_trust_exemption"'));
  assert.ok(message.includes('history="last 3 entries: quota"'));
  assert.ok(message.includes('prompt="route via parent"'));
  assert.ok(message.includes("backend=agy-cli, parent=orch-main"), "agy-cli hint line present");
});

test("M9.4 daemon_triggers schema: add_metric_watch action + metric_watches kind, daemon 8-tool total preserved", () => {
  const root = tempRoot();
  try {
    const config = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8")) as {
      topology: { profiles: Record<string, { tools: string[] }> };
    };
    const daemonTools = config.topology.profiles.daemon!.tools;
    assert.equal(daemonTools.length, 8, "Daemon tool whitelist must stay strictly 8 tools");
    assert.ok(daemonTools.includes("daemon_triggers"));

    const registration = makeRegistration(root);
    const raw = daemonToolDefinitions(registration as never) as unknown as Array<{
      name: string;
      parameters?: {
        required?: string[];
        properties?: {
          action?: { enum?: string[] };
          kind?: { enum?: string[] };
          metric?: { enum?: string[] };
          op?: { enum?: string[] };
          wakeDaemon?: { enum?: string[] };
          autoActions?: { items?: { properties?: { type?: { enum?: string[] } } } };
        };
      };
    }>;
    assert.equal(raw.length, 4, "daemon-tools.ts registers 4 of the strict 8 tools");
    const def = raw.find((entry) => entry.name === "daemon_triggers");
    assert.ok(def, "daemon_triggers must be defined");
    assert.deepEqual(def!.parameters?.properties?.action?.enum, [
      "add_timer",
      "add_watch",
      "add_metric_watch",
      "remove",
      "list",
      "clear",
    ]);
    assert.ok(def!.parameters?.properties?.kind?.enum?.includes("metric_watches"));
    assert.deepEqual(def!.parameters?.properties?.metric?.enum, [
      "ctx_tokens",
      "ctx_pct",
      "status_dwell_sec",
      "tool_dwell_sec",
      "stream_silence_sec",
      "reply_delta_sec",
      "error_streak",
      "retry_streak",
    ]);
    assert.deepEqual(def!.parameters?.properties?.op?.enum, [">=", ">", "<=", "<", "=="]);
    assert.deepEqual(def!.parameters?.properties?.wakeDaemon?.enum, ["always", "on_action_error", "never"]);
    assert.deepEqual(def!.parameters?.properties?.autoActions?.items?.properties?.type?.enum, [
      "switch_model",
      "advisory_steer",
      "prefetch_history",
      "ui_notice",
      "record_observation",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. STG_PI audit regression tests (P0-4, P0-5, P1-8..11, P2-15..18)
// ---------------------------------------------------------------------------

test("M9.4 regression P0-4: clear(kind=all|metric_watches) clears metricWatches + processBaselines and stops 5s sampler", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    // Pure disk clear handler: kind=all / metric_watches must drop metricWatches.
    const seeded: MetricWatch[] = [makeMetricWatch({ id: "mw-seeded" })];
    writeTriggersFile(stateDir, {
      version: 1,
      updatedAt: T,
      timers: [],
      watches: [],
      metricWatches: seeded,
    });
    const clearedKinds = ["all", "metric_watches"];
    for (const kind of clearedKinds) {
      writeTriggersFile(stateDir, {
        version: 1,
        updatedAt: T,
        timers: [],
        watches: [],
        metricWatches: seeded,
      });
      const result = applyTriggerAction(stateDir, { action: "clear", kind }, T);
      assert.equal(result.ok, true, `${kind}: ${JSON.stringify(result)}`);
      assert.deepEqual(readTriggersFile(stateDir).metricWatches ?? [], [], `${kind} must clear metricWatches`);
    }
    // clear(kind="timers") must NOT clear metricWatches.
    writeTriggersFile(stateDir, {
      version: 1,
      updatedAt: T,
      timers: [],
      watches: [],
      metricWatches: seeded,
    });
    applyTriggerAction(stateDir, { action: "clear", kind: "timers" }, T);
    assert.deepEqual(
      (readTriggersFile(stateDir).metricWatches ?? []).map((w) => w.id),
      ["mw-seeded"],
      "clear(timers) must preserve metricWatches",
    );

    // Engine level: establish a process baseline, then clear(all) -> sampler stops, baselines cleared.
    const probe: WorkerProcessActivity = {
      worker: "w1",
      backend: "pi",
      pid: 1001,
      alive: true,
      childPids: [],
      cpuTimeMs: 1000,
      ioBytes: 5000,
    };
    const scheduler2 = new FakeScheduler();
    const metrics2: Array<Record<string, unknown>> = [];
    const engine2 = newEngine(stateDir, scheduler2, {
      now: () => T,
      host: () => ({
        getWorkersHealthSnapshot: () => [
          makeWorker({
            name: "w1",
            status: "running_tool",
            activeToolCount: 1,
            oldestActiveTool: {
              toolCallId: "tc",
              toolName: "bash",
              startedAt: T - 200_000,
              dwellMs: 200_000,
            },
          }),
        ],
        probeWorkerProcessActivity: async () => probe,
      }),
      metrics: (event) => metrics2.push(event),
    });
    addMetricWatch(engine2, {
      id: "mw-clear",
      metric: "tool_dwell_sec",
      op: ">",
      threshold: 60,
      toolName: "bash",
      requireZeroProcessActivity: true,
      cooldownSec: 10,
      wakeDaemon: "never",
    });
    assert.equal(scheduler2.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 1);
    // First sample establishes a baseline (suppressed).
    assert.deepEqual(await engine2.sampleMetricWatches(), {
      sampled: 1,
      triggered: 0,
      suppressed: 1,
    });
    assert.equal(
      metrics2.filter((e) => e.type === "metric_watch_process_baseline").length,
      1,
      "first breach records baseline",
    );

    // clear(kind="all") must clear metricWatches, processBaselines and cancel the 5s sampler.
    const clearResult = engine2.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "clear", kind: "all" },
    }) as Record<string, unknown>;
    assert.equal(clearResult.ok, true, JSON.stringify(clearResult));
    assert.deepEqual(readTriggersFile(stateDir).metricWatches ?? [], []);
    assert.equal(scheduler2.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 0,
      "5s metric sampler must stop after clear(all)");
    assert.equal(engine2.getStatusSnapshot().metricWatches.length, 0);

    // Re-add the same watch id: stale baseline must be gone, so a fresh baseline is recorded
    // (no immediate trigger on zero CPU/IO delta).
    addMetricWatch(engine2, {
      id: "mw-clear",
      metric: "tool_dwell_sec",
      op: ">",
      threshold: 60,
      toolName: "bash",
      requireZeroProcessActivity: true,
      cooldownSec: 10,
      wakeDaemon: "never",
    });
    assert.deepEqual(await engine2.sampleMetricWatches(), {
      sampled: 1,
      triggered: 0,
      suppressed: 1,
    });
    assert.equal(
      metrics2.filter((e) => e.type === "metric_watch_process_baseline").length,
      2,
      "processBaselines were cleared by clear(all)",
    );
    engine2.dispose();
    assert.equal(scheduler2.pending().length, 0, "dispose leaves zero timers");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 regression P0-5/P1-9: quotaHalted flag and 'is quota-halted' rejections classify as quota_exhausted_halted", async () => {
  const root = tempRoot();
  try {
    const scenarios: Array<{
      name: string;
      worker: Partial<WorkerHealthSnapshot>;
      hostResult?: unknown | (() => never);
      expected: string;
      expectSwitchCalls: number;
    }> = [
      {
        name: "quota_halted_flag",
        worker: { quotaHalted: true, model: "example-provider/synth-fast" },
        expected: "quota_exhausted_halted",
        expectSwitchCalls: 0,
      },
      {
        name: "last_error_is_quota_halted",
        worker: { lastError: "worker is quota-halted", model: "example-provider/synth-fast" },
        expected: "quota_exhausted_halted",
        expectSwitchCalls: 0,
      },
      {
        name: "host_rejects_quota_halted",
        worker: { model: "example-provider/synth-fast" },
        hostResult: { ok: false, error: "is quota-halted" },
        expected: "quota_exhausted_halted",
        expectSwitchCalls: 1,
      },
      {
        name: "host_throws_quota_halted",
        worker: { model: "example-provider/synth-fast" },
        hostResult: () => {
          throw new Error("is quota-halted");
        },
        expected: "quota_exhausted_halted",
        expectSwitchCalls: 1,
      },
      {
        name: "host_rejects_marker",
        worker: { model: "example-provider/synth-fast" },
        hostResult: { ok: false, error: "[QUOTA_EXHAUSTED_HALTED] no capacity" },
        expected: "quota_exhausted_halted",
        expectSwitchCalls: 1,
      },
    ];
    for (const scenario of scenarios) {
      const stateDir = join(root, scenario.name);
      const scheduler = new FakeScheduler();
      let switchCalls = 0;
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "w1", contextTokens: 400_000, ...scenario.worker }),
          ],
          switchWorkerModel: async () => {
            switchCalls += 1;
            const r = scenario.hostResult;
            if (typeof r === "function") return (r as () => never)();
            return r ?? { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: `mw-${scenario.name}`,
        threshold: 350_000,
        targetWorker: "w1",
        autoActions: [{ type: "switch_model", model: "example-provider/synth-fast" }],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1, scenario.name);
      assert.equal(switchCalls, scenario.expectSwitchCalls, scenario.name);
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          `errors=switch_model:${scenario.expected}`,
        ),
        `${scenario.name}: ${readPulseMemoryFile(stateDir).ledger[0]}`,  
      );
      engine.dispose();
      assert.equal(scheduler.pending().length, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 regression P1-10: sampleMetricWatches syncs disk deletions, prunes expired/exhausted watches and stops sampler", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    mkdirSync(stateDir, { recursive: true });
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, {
      now: () => T,
      host: () => ({ getWorkersHealthSnapshot: () => [makeWorker({ contextTokens: 400_000 })] }),
    });
    // Write expired + exhausted + live watches directly to disk.
    writeTriggersFile(stateDir, {
      version: 1,
      updatedAt: T,
      timers: [],
      watches: [],
      metricWatches: [
        makeMetricWatch({ id: "mw-expired", expiresAt: T - 1, threshold: 1 }),
        makeMetricWatch({ id: "mw-exhausted", hits: 2, maxHits: 2, threshold: 1 }),
        makeMetricWatch({ id: "mw-live", threshold: 350_000, autoPauseWhenTreeIdle: false }),
      ],
    });
    await engine.sampleMetricWatches();
    const afterPrune = readTriggersFile(stateDir);
    assert.deepEqual(
      (afterPrune.metricWatches ?? []).map((w) => w.id),
      ["mw-live"],
      "expired and exhausted watches are pruned and persisted",
    );
    assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 1,
      "sampler stays armed while a live watch remains");

    // External disk deletion of the remaining watch must be synced on the next sample tick.
    writeTriggersFile(stateDir, {
      version: 1,
      updatedAt: T + 1,
      timers: [],
      watches: [],
      metricWatches: [],
    });
    const summary = await engine.sampleMetricWatches();
    assert.deepEqual(summary, { sampled: 0, triggered: 0, suppressed: 0 });
    assert.equal(engine.getStatusSnapshot().metricWatches.length, 0, "disk deletion synced");
    assert.equal(scheduler.pendingByDelay(DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS).length, 0,
      "5s sampler stops when no active metricWatches remain");
    engine.dispose();
    assert.equal(scheduler.pending().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 regression P1-11: requireZeroProcessActivity suppresses trigger on probeOk=false / detail=win32_fallback while PID alive", async () => {
  const root = tempRoot();
  try {
    const variants: Array<{ name: string; patch: Partial<WorkerProcessActivity> }> = [
      { name: "probe_ok_false", patch: { probeOk: false } },
      { name: "detail_fallback", patch: { detail: "win32_fallback" } },
    ];
    for (const variant of variants) {
      const stateDir = join(root, variant.name);
      const scheduler = new FakeScheduler();
      const metrics: Array<Record<string, unknown>> = [];
      let probe: WorkerProcessActivity = {
        worker: "w1",
        backend: "pi",
        pid: 1001,
        alive: true,
        childPids: [],
        cpuTimeMs: 1000,
        ioBytes: 5000,
      };
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({
              name: "w1",
              status: "running_tool",
              activeToolCount: 1,
              oldestActiveTool: {
                toolCallId: "tc",
                toolName: "bash",
                startedAt: T - 200_000,
                dwellMs: 200_000,
              },
            }),
          ],
          probeWorkerProcessActivity: async () => probe,
        }),
        metrics: (event) => metrics.push(event),
      });
      addMetricWatch(engine, {
        id: `mw-${variant.name}`,
        metric: "tool_dwell_sec",
        op: ">",
        threshold: 60,
        toolName: "bash",
        requireZeroProcessActivity: true,
        cooldownSec: 10,
        wakeDaemon: "never",
      });

      // Establish a clean baseline first.
      assert.deepEqual(await engine.sampleMetricWatches(), {
        sampled: 1,
        triggered: 0,
        suppressed: 1,
      });
      // Zero CPU/IO delta, but probe fallback while PID alive -> inconclusive, never trigger.
      probe = { ...probe, ...variant.patch, cpuTimeMs: 1000, ioBytes: 5000 };
      assert.deepEqual(await engine.sampleMetricWatches(), {
        sampled: 1,
        triggered: 0,
        suppressed: 1,
      }, variant.name);
      assert.equal(readPulseMemoryFile(stateDir).ledger.length, 0, `${variant.name}: no trigger`);
      assert.equal(
        metrics.filter((e) => e.type === "metric_watch_process_baseline").length,
        1,
        `${variant.name}: fallback probe must not record a baseline`,
      );
      engine.dispose();
      assert.equal(scheduler.pending().length, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 regression P2-15: normalizeMetricWatch defaults wakeDaemon via defaultWakeDaemonFor and clamps cooldownSec to [10, 3600]", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    mkdirSync(stateDir, { recursive: true });
    const rawWatch = {
      id: "mw-raw-active",
      metric: "ctx_tokens",
      op: ">=",
      threshold: 1,
      targetWorker: "w1",
      requireZeroProcessActivity: false,
      cooldownSec: 1,
      once: false,
      maxHits: 20,
      hits: 0,
      ttlMinutes: 60,
      createdAt: T,
      expiresAt: T + 3_600_000,
      autoPauseWhenTreeIdle: false,
      autoActions: [{ type: "advisory_steer", message: "please compact" }],
    };
    writeTriggersFile(stateDir, {
      version: 1,
      updatedAt: T,
      timers: [],
      watches: [],
      metricWatches: [
        rawWatch as unknown as MetricWatch,
        {
          ...rawWatch,
          id: "mw-raw-high-cooldown",
          cooldownSec: 99_999,
          autoActions: [],
        } as unknown as MetricWatch,
      ],
    });
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, { now: () => T });
    const loaded = engine.getStatusSnapshot().metricWatches;
    const active = loaded.find((w) => w.id === "mw-raw-active");
    const passive = loaded.find((w) => w.id === "mw-raw-high-cooldown");
    assert.ok(active && passive);
    assert.equal(active!.wakeDaemon, "on_action_error",
      "active autoActions default to on_action_error on disk load");
    assert.equal(active!.cooldownSec, DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC, "cooldownSec clamped >= 10");
    assert.equal(passive!.wakeDaemon, "always", "no autoActions default to always");
    assert.equal(passive!.cooldownSec, DAEMON_PULSE_MAX_METRIC_COOLDOWN_SEC, "cooldownSec clamped <= 3600");
    engine.dispose();
    assert.equal(scheduler.pending().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M9.4 regression P2-17: advisory_steer walks agy-cli parent chain to nearest non-agy-cli ancestor", async () => {
  const root = tempRoot();
  try {
    // agy-leaf -> agy-mid (agy-cli) -> orch-main (pi): steer orch-main, never agy-mid.
    {
      const stateDir = join(root, "chain");
      const scheduler = new FakeScheduler();
      const advisories: Array<{ target: string; message: string }> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "agy-leaf", backend: "agy-cli", parent: "agy-mid", contextTokens: 400_000 }),
            makeWorker({ name: "agy-mid", backend: "agy-cli", parent: "orch-main" }),
            makeWorker({ name: "orch-main", backend: "pi", parent: "root" }),
          ],
          deliverAdvisory: async (target, message) => {
            advisories.push({ target, message });
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-chain",
        threshold: 350_000,
        targetWorker: "agy-leaf",
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "please compact {worker}" }],
      });
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1);
      assert.deepEqual(advisories, [{ target: "orch-main", message: "please compact agy-leaf" }]);
      assert.ok(readPulseMemoryFile(stateDir).ledger[0]!.includes("actions=advisory_steer:ok"));
      engine.dispose();
      assert.equal(scheduler.pending().length, 0);
    }

    // All ancestors are agy-cli -> explicit error, no delivery.
    {
      const stateDir = join(root, "all-agy");
      const scheduler = new FakeScheduler();
      let delivered = 0;
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "agy-leaf", backend: "agy-cli", parent: "agy-mid", contextTokens: 400_000 }),
            makeWorker({ name: "agy-mid", backend: "agy-cli", parent: "root" }),
          ],
          deliverAdvisory: async () => {
            delivered += 1;
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-all-agy",
        threshold: 350_000,
        targetWorker: "agy-leaf",
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "never sent" }],
      });
      await engine.sampleMetricWatches();
      assert.equal(delivered, 0, "must not steer an agy-cli parent");
      assert.ok(
        readPulseMemoryFile(stateDir).ledger[0]!.includes(
          "errors=advisory_steer:agy_cli_no_parent_route",
        ),
      );
      engine.dispose();
      assert.equal(scheduler.pending().length, 0);
    }

    // Parent chain available only via host.listWorkers().
    {
      const stateDir = join(root, "listed");
      const scheduler = new FakeScheduler();
      const advisories: string[] = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => T,
        host: () => ({
          getWorkersHealthSnapshot: () => [
            makeWorker({ name: "agy-leaf", backend: "agy-cli", parent: "agy-mid", contextTokens: 400_000 }),
          ],
          listWorkers: () => [
            { name: "agy-mid", backend: "agy-cli", parent: "orch-main", status: "idle", lifecycle: "active" },
            { name: "orch-main", backend: "pi", parent: "root", status: "idle", lifecycle: "active" },
          ],
          deliverAdvisory: async (target) => {
            advisories.push(target);
            return { ok: true };
          },
        }),
      });
      addMetricWatch(engine, {
        id: "mw-listed",
        threshold: 350_000,
        targetWorker: "agy-leaf",
        wakeDaemon: "never",
        autoActions: [{ type: "advisory_steer", message: "route up" }],
      });
      await engine.sampleMetricWatches();
      assert.deepEqual(advisories, ["orch-main"]);
      engine.dispose();
      assert.equal(scheduler.pending().length, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
