/**
 * M9.4 Item 5 — `session_report` (Option 1A) policy + pulse-engine unit tests.
 *
 * Covers:
 * - `policy.config.json` invariants: only `orchestrator`, `worker`, `read-only` receive
 *   `session_report`; `daemon` keeps its exact 8 tools / 6 allowedIpcActions and
 *   `frontstageTools` stays clean.
 * - `reportMode="memo"` (`monitor_ack`): single-line `[SessionReport]` pulse ledger entry +
 *   `pulse_session_report_memo` metric, **0** `deliver()` wakeups (even after 350ms+),
 *   **0** L1 patrol inflation in `DaemonBridgeObserver`.
 * - `reportMode="alert"` (`monitor_request`): ledger + `pulse_session_report_alert` metric,
 *   350ms coalescing into a single `[Daemon Pulse Wakeup]` `[report:...]` delivery, and
 *   busy-daemon deferral (`daemonInFlight` / active turn) flushed at `turn_settled`.
 * - Target filtering: reports addressed to another resident daemon are ignored.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {DAEMON_PULSE_DEBOUNCE_MS, DaemonPulseEngine, formatPulseWakeupMessage, readPulseMemoryFile, type DaemonPulseHostLike, type DaemonPulseWakeupEntry} from "../src/daemon-pulse.ts";
import {DaemonBridgeObserver, type BridgeEvent} from "../src/daemon-runtime.ts";
import type { BridgeKernelEventLike } from "../src/model-strategy.ts";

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

function tempRoot(prefix = "m94-session-report-"): string {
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
  fireDelay(delayMs: number): boolean {
    const next = this.pending().find((t) => t.delayMs === delayMs);
    if (!next) return false;
    next.fired = true;
    next.onFire();
    return true;
  }
}

interface Harness {
  root: string;
  stateDir: string;
  scheduler: FakeScheduler;
  metrics: Array<Record<string, unknown>>;
  delivered: Array<{ message: string; target?: string }>;
  engine: DaemonPulseEngine;
  observer: DaemonBridgeObserver;
  patrols: number;
  clock: () => number;
  setClock: (value: number) => void;
  dispose: () => void;
}

function newHarness(options: {
  now?: number;
  host?: () => DaemonPulseHostLike | undefined;
  deliver?: (message: string, target?: string) => unknown;
  daemonWorker?: string;
} = {}): Harness {
  const root = tempRoot();
  const stateDir = join(root, "daemon-state");
  mkdirSync(stateDir, { recursive: true });
  let clock = options.now ?? T;
  const scheduler = new FakeScheduler();
  const metrics: Array<Record<string, unknown>> = [];
  const delivered: Array<{ message: string; target?: string }> = [];
  let patrols = 0;

  const writeMetrics = (event: Record<string, unknown>): void => {
    metrics.push(event);
    appendFileSync(join(stateDir, "metrics.jsonl"), `${JSON.stringify({ at: clock, ...event })}\n`, "utf8");
  };

  const engine = new DaemonPulseEngine({
    stateDir,
    now: () => clock,
    daemonWorker: options.daemonWorker,
    host: options.host,
    deliver: (message, target) => {
      delivered.push({ message, target });
      return options.deliver ? options.deliver(message, target) : undefined;
    },
    metrics: writeMetrics,
    scheduleTimer: scheduler.schedule,
    cancelTimer: scheduler.cancel,
  });

  // Low patrol thresholds make any accidental L1 patrol inflation immediately visible.
  const observer = new DaemonBridgeObserver({
    rootDir: root,
    stateDir,
    now: () => clock,
    cycle: 3,
    callThreshold: 5,
    onPatrol: () => {
      patrols += 1;
    },
  });

  return {
    root,
    stateDir,
    scheduler,
    metrics,
    delivered,
    engine,
    observer,
    get patrols() {
      return patrols;
    },
    clock: () => clock,
    setClock: (value: number) => {
      clock = value;
    },
    dispose: () => {
      engine.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  if (!readFileSync(path, "utf8").trim()) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// 1. Policy invariants
// ---------------------------------------------------------------------------

test("M94-SR-POLICY: session_report granted ONLY to orchestrator, worker, read-only tools", () => {
  const policy = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8")) as {
    frontstageTools: string[];
    topology: {
      profiles: Record<string, { tools: string[]; allowedIpcActions?: string[] }>;
    };
  };
  const profiles = policy.topology.profiles;

  for (const name of ["orchestrator", "worker", "read-only"]) {
    assert.ok(
      profiles[name]?.tools.includes("session_report"),
      `${name} must include session_report`,
    );
  }

  assert.deepEqual(
    profiles.daemon?.tools,
    [
      "task_status",
      "worker_history",
      "worker_model",
      "advisory_steer",
      "daemon_l0_control",
      "daemon_meta_memory",
      "daemon_triggers",
      "daemon_memory_pin",
    ],
    "daemon must keep its exact 8 tools",
  );
  assert.equal(profiles.daemon?.tools.length, 8);
  assert.equal(profiles.daemon?.tools.includes("session_report"), false);
  assert.deepEqual(
    profiles.daemon?.allowedIpcActions,
    ["subtree", "status", "history", "model", "advisory_steer", "policy_action"],
    "daemon must keep its exact 6 allowedIpcActions",
  );
  assert.equal(policy.frontstageTools.includes("session_report"), false);

  const granted = Object.entries(profiles)
    .filter(([, spec]) => spec.tools.includes("session_report"))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(granted, ["orchestrator", "read-only", "worker"]);
});

// ---------------------------------------------------------------------------
// 2. memo = 0-token ledger + metrics write, 0 wakeups, 0 L1 patrol inflation
// ---------------------------------------------------------------------------

test("M94-SR-MEMO: monitor_ack writes ledger + metrics with 0 deliver() wakeups and 0 L1 patrol", () => {
  const h = newHarness();
  try {
    const event = {
      type: "session_report",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      parent: "orch-main",
      taskId: "T-ack",
      target: "daemon",
      reportMode: "memo",
      requestedMode: "memo",
      category: "monitor_ack",
      message: "  收到 [Steer from Daemon]，已核实无异常\n第二行忽略 ",
      status: "running_tool",
      contextTokens: 12345,
      at: T,
    } satisfies BridgeEvent & BridgeKernelEventLike;

    // 10 memos with low patrol thresholds (cycle=3, callThreshold=5) must never patrol.
    for (let i = 0; i < 10; i += 1) {
      const decision = h.observer.onBridgeEvent({ ...event, at: T + i });
      assert.deepEqual(decision, { run: false, reason: "session_report" });
      h.engine.onBridgeEvent({ ...event, at: T + i });
    }
    assert.equal(h.patrols, 0, "session_report must never inflate L1 patrol events/toolCalls");
    assert.ok(
      h.observer.readMetrics().some((m) => m.type === "bridge_session_report"),
      "observer records a dedicated bridge_session_report metric",
    );

    const ledger = readPulseMemoryFile(h.stateDir).ledger;
    assert.equal(ledger.length, 10);
    assert.match(
      ledger[0]!,
      /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[SessionReport\] mode=memo from=w1 category=monitor_ack task=T-ack status=running_tool ctx=12345 msg=收到 \[Steer from Daemon\]，已核实无异常$/,
    );

    const metrics = readJsonl(join(h.stateDir, "metrics.jsonl"));
    const memoMetrics = metrics.filter((m) => m.type === "pulse_session_report_memo");
    assert.equal(memoMetrics.length, 10);
    assert.equal(memoMetrics[0]!.worker, "w1");
    assert.equal(memoMetrics[0]!.profile, "worker");
    assert.equal(memoMetrics[0]!.target, "daemon");
    assert.equal(memoMetrics[0]!.reportMode, "memo");
    assert.equal(memoMetrics[0]!.requestedMode, "memo");
    assert.equal(memoMetrics[0]!.category, "monitor_ack");
    assert.equal(memoMetrics[0]!.taskId, "T-ack");
    assert.equal(memoMetrics[0]!.contextTokens, 12345);
    assert.equal(metrics.some((m) => m.type === "pulse_session_report_alert"), false);

    assert.equal(h.scheduler.pending().length, 0, "memo must not schedule any debounce timer");
    assert.equal(h.delivered.length, 0, "memo must not wake Daemon LLM");
    assert.equal(h.engine.getStatusSnapshot().inbox, 0);

    h.setClock(T + 5_000);
    assert.equal(h.scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), false);
    assert.equal(h.delivered.length, 0, "still 0 wakeups after 350ms+ timer advance");
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. alert = ledger + metrics + 350ms coalescing wakeup
// ---------------------------------------------------------------------------

test("M94-SR-ALERT: monitor_request coalesces within 350ms into one [report:...] wakeup", () => {
  const h = newHarness();
  try {
    const base = {
      type: "session_report",
      worker: "w2",
      profile: "worker",
      backend: "pi-rpc",
      parent: "orch-main",
      taskId: "T-req",
      target: "daemon",
      reportMode: "alert",
      requestedMode: "alert",
      category: "monitor_request",
      message: "需要 daemon 协助挂载 watch 监控兄弟节点",
      status: "waiting_ask_tool",
      contextTokens: 9000,
      rateLimited: true,
      at: T,
    } satisfies BridgeEvent & BridgeKernelEventLike;
    h.observer.onBridgeEvent({ ...base, at: T });
    h.engine.onBridgeEvent({ ...base, at: T });
    h.engine.onBridgeEvent({ ...base, at: T + 120 });
    h.engine.onBridgeEvent({ ...base, at: T + 240 });

    assert.equal(h.patrols, 0, "alert also must not inflate L1 patrol");
    const ledger = readPulseMemoryFile(h.stateDir).ledger;
    assert.equal(ledger.length, 3);
    assert.match(ledger[0]!, /\[SessionReport\] mode=alert from=w2 category=monitor_request task=T-req status=waiting_ask_tool ctx=9000 msg=/);
    assert.equal(
      readJsonl(join(h.stateDir, "metrics.jsonl")).filter((m) => m.type === "pulse_session_report_alert").length,
      3,
    );
    assert.equal(h.engine.getStatusSnapshot().inbox, 1, "same sender+category coalesces into one entry");
    assert.deepEqual(h.scheduler.pending().map((t) => t.delayMs), [DAEMON_PULSE_DEBOUNCE_MS]);
    assert.equal(h.delivered.length, 0, "debounced, not immediate");

    h.setClock(T + 350);
    assert.equal(h.scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(h.delivered.length, 1);
    assert.equal(h.delivered[0]!.target, "daemon");
    assert.match(h.delivered[0]!.message, /^\[Daemon Pulse Wakeup\]/);
    assert.match(
      h.delivered[0]!.message,
      /\[report:w2:monitor_request\] from=w2\(worker\) category=monitor_request task=T-req status=waiting_ask_tool ctx=9000 hits=3 — 需要 daemon 协助挂载 watch 监控兄弟节点/,
    );
    assert.equal(h.engine.getStatusSnapshot().inbox, 0);
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. busy-daemon deferral + turn_settled flush
// ---------------------------------------------------------------------------

test("M94-SR-BUSY: alert defers while daemon is busy (active status + daemonInFlight) and flushes on turn_settled", () => {
  let daemonStatus = "running_tool";
  const host = (): DaemonPulseHostLike => ({
    listWorkers: () => [
      { name: "daemon", profile: "daemon", status: daemonStatus, lifecycle: "active", resident: true },
    ],
  });
  const h = newHarness({ host });
  try {
    const base = {
      type: "session_report",
      worker: "w3",
      profile: "worker",
      target: "daemon",
      reportMode: "alert",
      category: "monitor_request",
      message: "请求挂载 add_metric_watch",
      at: T + 10,
    } satisfies BridgeEvent & BridgeKernelEventLike;
    h.engine.onBridgeEvent(base);
    assert.equal(h.engine.isDaemonBusy(), true);
    assert.equal(h.scheduler.pending().length, 0, "active daemon status must suppress debounce");
    assert.equal(h.engine.getStatusSnapshot().inbox, 1);

    daemonStatus = "idle";
    h.setClock(T + 1_000);
    h.engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: h.clock() });
    assert.equal(h.delivered.length, 1, "queued alert flushes at turn boundary");
    assert.match(h.delivered[0]!.message, /\[report:w3:monitor_request\]/);

    // Now simulate an in-flight delivery (deliver returns a pending Promise) -> daemonInFlight=true.
    let resolveDelivery: ((value: boolean) => void) | undefined;
    const h2 = newHarness({
      deliver: () => new Promise<boolean>((resolve) => {
        resolveDelivery = resolve;
      }),
    });
    try {
      h2.engine.onBridgeEvent({
        type: "session_report",
        worker: "w4",
        profile: "worker",
        target: "daemon",
        reportMode: "alert",
        category: "risk_warning",
        message: "发现契约漂移",
        at: T + 2_000,
      });
      h2.setClock(T + 2_350);
      assert.equal(h2.scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
      assert.equal(h2.delivered.length, 1);
      assert.equal(h2.engine.getStatusSnapshot().daemonInFlight, true);

      h2.engine.onBridgeEvent({
        type: "session_report",
        worker: "w5",
        profile: "worker",
        target: "daemon",
        reportMode: "alert",
        category: "monitor_request",
        message: "等待前一个回合结束",
        at: T + 2_400,
      });
      assert.equal(h2.scheduler.pending().length, 0, "daemonInFlight must defer the next wakeup");
      assert.equal(h2.engine.getStatusSnapshot().inbox, 1);

      h2.engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: T + 3_000 });
      assert.equal(h2.delivered.length, 2);
      assert.match(h2.delivered[1]!.message, /\[report:w5:monitor_request\] from=w5\(worker\)/);
      resolveDelivery?.(true);
    } finally {
      h2.dispose();
    }
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. target filtering + downgrade from alert to memo
// ---------------------------------------------------------------------------

test("M94-SR-TARGET: reports addressed to another resident daemon are ignored; requestedMode alert downgrade is recorded", () => {
  const h = newHarness({ daemonWorker: "daemon-main" });
  try {
    h.engine.onBridgeEvent({
      type: "session_report",
      worker: "w6",
      target: "daemon-other",
      reportMode: "alert",
      category: "monitor_request",
      message: "wrong resident",
      at: T,
    });
    h.engine.onBridgeEvent({
      type: "session_report",
      worker: "w6",
      target: "daemon-other",
      reportMode: "memo",
      category: "monitor_ack",
      message: "wrong resident memo",
      at: T + 1,
    });
    assert.equal(readPulseMemoryFile(h.stateDir).ledger.length, 0);
    assert.equal(h.metrics.length, 0);
    assert.equal(h.engine.getStatusSnapshot().inbox, 0);
    assert.equal(h.scheduler.pending().length, 0);

    h.engine.onBridgeEvent({
      type: "session_report",
      worker: "w6",
      target: "daemon-main",
      reportMode: "memo",
      requestedMode: "alert",
      category: "progress_milestone",
      message: "rate limited, downgraded to memo",
      rateLimited: true,
      rateLimitReason: "cooldown_60s",
      at: T + 2,
    });
    const ledger = readPulseMemoryFile(h.stateDir).ledger;
    assert.equal(ledger.length, 1);
    assert.match(ledger[0]!, /\[SessionReport\] mode=memo\(from=alert\) from=w6 category=progress_milestone msg=rate limited, downgraded to memo/);
    assert.equal(h.metrics[0]!.type, "pulse_session_report_memo");
    assert.equal(h.metrics[0]!.requestedMode, "alert");
    assert.equal(h.metrics[0]!.rateLimited, true);
    assert.equal(h.delivered.length, 0, "downgraded memo still wakes nobody");
    assert.equal(h.engine.getStatusSnapshot().inbox, 0);
  } finally {
    h.dispose();
  }
});

test("M94-SR-FORMAT: formatPulseWakeupMessage renders report entries without id= prefix", () => {
  const entry: DaemonPulseWakeupEntry = {
    kind: "report",
    id: "w7:contract_drift",
    hitCount: 1,
    firstAt: T,
    lastAt: T,
    worker: "w7",
    profile: "worker",
    reportCategory: "contract_drift",
    reportMode: "alert",
    taskId: "T-7",
    status: "running_tool",
    contextTokens: 42_000,
    summary: "接口签名漂移，需上游裁决",
  };
  const text = formatPulseWakeupMessage([entry], 0, T);
  assert.match(
    text,
    /\[report:w7:contract_drift\] from=w7\(worker\) category=contract_drift task=T-7 status=running_tool ctx=42000 — 接口签名漂移，需上游裁决/,
  );
  assert.equal(text.includes("[report] id="), false);
});
