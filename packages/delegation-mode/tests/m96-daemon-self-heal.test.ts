import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const STAGING_DIR = dirname(TESTS_DIR);

async function load<T = any>(root: string, rel: string): Promise<T> {
  return import(pathToFileURL(join(root, rel)).href) as Promise<T>;
}

function freshState(): { root: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "m96-daemon-self-heal-"));
  const stateDir = join(root, "daemon-state");
  mkdirSync(stateDir, { recursive: true });
  return {
    root,
    stateDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeHost(overrides: Record<string, unknown> = {}): any {
  return {
    listWorkers: () => [
      { name: "daemon", profile: "daemon", status: "active" },
      { name: "orchestrator", profile: "orchestrator", status: "active" },
    ],
    switchWorkerModel: (target: string, model: string, options: Record<string, unknown>) => {
      calls.push({ target, model, options });
      return true;
    },
    emitUiNotice: (notice: Record<string, unknown>) => {
      notices.push(notice);
    },
    flushDeferredErrors: (reason: string) => {
      flushes.push(reason);
      return 3;
    },
    ...overrides,
  };
  // Closures are declared below via var-like hoisting helper arrays.
}

// Per-test call logs (reset at the start of each test).
let calls: Array<{ target: string; model: string; options: Record<string, unknown> }> = [];
let notices: Array<Record<string, unknown>> = [];
let flushes: string[] = [];

function resetLogs(): void {
  calls = [];
  notices = [];
  flushes = [];
}

function makePulseHost(overrides: Record<string, unknown> = {}): any {
  return {
    listWorkers: () => [
      { name: "daemon", profile: "daemon", status: "active" },
      { name: "worker-live", profile: "worker", status: "active" },
      { name: "worker-discarded", profile: "worker", status: "offline(discarded)" },
    ],
    ...overrides,
  };
}

function seedTriggers(pulse: any, stateDir: string, now: number): void {
  const file = pulse.readTriggersFile(stateDir);
  file.timers = [
    {
      id: "t-live",
      kind: "periodic",
      prompt: "check live worker",
      targetWorker: "worker-live",
      intervalSec: 60,
      maxRuns: 10,
      runs: 0,
      ttlMinutes: 60,
      autoPauseWhenTreeIdle: false,
      createdAt: now,
      expiresAt: now + 3_600_000,
      nextRunAt: now + 60_000,
      enabled: true,
    },
    {
      id: "t-stale",
      kind: "periodic",
      prompt: "check discarded worker",
      targetWorker: "worker-discarded",
      intervalSec: 60,
      maxRuns: 10,
      runs: 0,
      ttlMinutes: 60,
      autoPauseWhenTreeIdle: false,
      createdAt: now,
      expiresAt: now + 3_600_000,
      nextRunAt: now + 60_000,
      enabled: true,
    },
  ];
  file.watches = [
    {
      id: "w-stale",
      targetWorker: "worker-discarded",
      sources: ["tools"],
      keywords: ["error"],
      matchMode: "any",
      caseSensitive: false,
      once: false,
      cooldownSec: 5,
      ttlMinutes: 60,
      maxHits: 5,
      hits: 0,
      createdAt: now,
      expiresAt: now + 3_600_000,
      enabled: true,
    },
  ];
  file.metricWatches = [
    {
      id: "m-stale",
      metric: "error_streak",
      op: ">=",
      threshold: 1,
      targetWorker: "worker-discarded",
      requireZeroProcessActivity: false,
      cooldownSec: 5,
      once: false,
      maxHits: 5,
      hits: 0,
      ttlMinutes: 60,
      createdAt: now,
      expiresAt: now + 3_600_000,
      enabled: true,
    },
  ];
  pulse.writeTriggersFile(stateDir, file);
}

test("M96-L1: in-turn daemon status=error switches along the independent model chain with interrupt+recover", async () => {
  resetLogs();
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const host = makeHost();
  const hook = runtime.createDaemonSelfHealHook({
    host: () => host,
    emitUiNotice: host.emitUiNotice,
    modelChain: ["example-provider/orch-tertiary", "example-provider/fast-free", "example-provider/paid-fallback"],
    freeFallbackModel: "example-provider/paid-fallback",
    freeCascadeMatch: "fast-free",
  });

  hook({ type: "turn_settled", profile: "daemon", worker: "daemon", status: "error", errorMessage: "HTTP 500", model: "example-provider/orch-tertiary", backend: "pi-rpc" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, "daemon");
  assert.equal(calls[0].model, "example-provider/fast-free");
  assert.equal(calls[0].options.interrupt, true);
  assert.equal(calls[0].options.recover, true);
  assert.equal(hook.getConsecutiveHeals(), 1);

  // Dedicated free-model fallback.
  hook({ type: "worker_error", profile: "daemon", worker: "daemon", status: "error", errorMessage: "Region not supported", model: "example-provider/fast-free", backend: "pi-rpc" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, "example-provider/paid-fallback");
  assert.equal(hook.getConsecutiveHeals(), 2);

  // Manual abort and quota-halted human arbitration are excluded.
  hook({ type: "turn_settled", profile: "daemon", worker: "daemon", status: "error", errorMessage: "manual abort by user", model: "example-provider/paid-fallback", backend: "pi-rpc" });
  hook({ type: "turn_settled", profile: "daemon", worker: "daemon", status: "error", errorMessage: "QUOTA_EXHAUSTED_HALT_MARKER", model: "example-provider/paid-fallback", backend: "pi-rpc" });
  assert.equal(calls.length, 2);

  // A clean SETTLED clears the consecutive self-heal counter.
  hook({ type: "turn_settled", profile: "daemon", worker: "daemon", status: "settled", backend: "pi-rpc" });
  assert.equal(hook.getConsecutiveHeals(), 0);
});

test("M96-L1: 2 consecutive self-heals or cooldown exhaustion emit one deduplicated red notice and 0ms flushDeferredErrors", async () => {
  resetLogs();
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const host = makeHost();
  const hook = runtime.createDaemonSelfHealHook({
    host: () => host,
    emitUiNotice: host.emitUiNotice,
    modelChain: ["A", "B", "C"],
  });
  const err = { type: "turn_settled", profile: "daemon", worker: "daemon", status: "error", errorMessage: "stream cut", model: "A", backend: "pi-rpc" };

  hook(err);
  hook({ ...err, model: "B" });
  assert.equal(calls.length, 2);
  hook({ ...err, model: "C" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "error");
  assert.ok(String(notices[0].dedupeKey).includes("daemon-self-heal-exhausted"));
  assert.equal(flushes.length, 1);
  assert.ok(flushes[0].includes("consecutive_self_heal_cap"));

  // Dedupe: further errors do not emit another notice/flush.
  hook({ ...err, model: "C" });
  assert.equal(notices.length, 1);
  assert.equal(flushes.length, 1);

  // Cooldown exhaustion (independent chain) also triggers 0ms release.
  resetLogs();
  const exhausted = runtime.createDaemonSelfHealHook({
    host: () => host,
    emitUiNotice: host.emitUiNotice,
    modelChain: ["A"],
  });
  exhausted(err);
  assert.equal(calls.length, 0);
  assert.equal(notices.length, 1);
  assert.equal(flushes.length, 1);
  assert.ok(flushes[0].includes("chain_cooldown_exhausted"));
});

test("M96-3A: passive recovery reconciles stale triggers against live workers with idle 0-token readiness", async () => {
  const { stateDir, cleanup } = freshState();
  try {
    const pulseMod = await load(STAGING_DIR, "src/daemon-pulse.ts");
    const now = 1_800_000_000_000;
    const delivered: string[] = [];
    let liveWorkers = [
      { name: "daemon", profile: "daemon", status: "active" },
      { name: "worker-live", profile: "worker", status: "active" },
      { name: "worker-discarded", profile: "worker", status: "offline(discarded)" },
    ];
    const host = makePulseHost({ listWorkers: () => liveWorkers });
    const engine = new pulseMod.DaemonPulseEngine({
      stateDir,
      now: () => now,
      host: () => host,
      deliver: (message: string) => {
        delivered.push(message);
        return true;
      },
      debounceMs: 10_000,
      scheduleTimer: () => ({ unref: () => {} }),
      cancelTimer: () => {},
    });
    pulseMod.writePulseMemoryFile(stateDir, {
      version: 1,
      updatedAt: now,
      pins: [{ id: "p1", content: "keep me", createdAt: now, updatedAt: now, expiresAt: now + 3_600_000 }],
      ledger: [],
    });
    seedTriggers(pulseMod, stateDir, now);
    engine.maybeSyncFromDisk(true);
    assert.equal(engine.timers.length, 2);

    const result = engine.reconcileAfterResidentRecovery({ mode: "corrupt_reinit", worker: "daemon", downtimeMs: 4200 });
    assert.deepEqual(result.prunedWorkers, ["worker-discarded"]);
    assert.equal(engine.timers.length, 1);
    assert.equal(engine.timers[0].targetWorker, "worker-live");
    assert.equal(engine.watches.length, 0);
    assert.equal(engine.metricWatches.length, 0);
    assert.equal(result.activePins, 1);

    const memory = pulseMod.readPulseMemoryFile(stateDir);
    assert.ok(memory.ledger.some((line: string) => line.includes("[Daemon Recovery Reconciliation]") && line.includes("corrupt_reinit")));
    assert.equal(memory.pins.length, 1, "passive recovery preserves pins");
    assert.ok(existsSync(pulseMod.triggersFilePath(stateDir)), "passive recovery preserves triggers.json");

    // All non-resident workers are back offline and there is no inbox backlog -> 0 LLM tokens.
    liveWorkers = [
      { name: "daemon", profile: "daemon", status: "active" },
      { name: "worker-discarded", profile: "worker", status: "offline(discarded)" },
    ];
    const work = engine.snapshotRecoveryWork();
    assert.deepEqual(work.activeWorkers, []);
    assert.deepEqual(work.errorWorkers, []);
    assert.equal(work.inboxCount, 0);
    engine.deliverRecoveryReconciliationPulse({
      mode: "corrupt_reinit",
      worker: "daemon",
      ...work,
      rearmed: "timers:1,watches:0,metricWatches:0",
    });
    assert.equal(delivered.length, 0, "idle recovery stays silent (0 LLM tokens)");
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("M96-3A: manual_reset clears dynamic Pins/Triggers/Inbox while keeping three-layer meta-memory and overrides", async () => {
  const { root, stateDir, cleanup } = freshState();
  try {
    const pulseMod = await load(STAGING_DIR, "src/daemon-pulse.ts");
    const now = 1_800_000_000_000;
    const delivered: string[] = [];
    const host = makePulseHost();
    seedTriggers(pulseMod, stateDir, now);
    const engine = new pulseMod.DaemonPulseEngine({
      stateDir,
      now: () => now,
      host: () => host,
      deliver: (message: string) => {
        delivered.push(message);
        return true;
      },
      debounceMs: 10_000,
      scheduleTimer: () => ({ unref: () => {} }),
      cancelTimer: () => {},
    });
    pulseMod.writePulseMemoryFile(stateDir, {
      version: 1,
      updatedAt: now,
      pins: [{ id: "p1", content: "drop me", createdAt: now, updatedAt: now, expiresAt: now + 3_600_000 }],
      ledger: ["[prior ledger]"],
    });
    seedTriggers(pulseMod, stateDir, now);
    engine.maybeSyncFromDisk(true);
    assert.equal(engine.metricWatches.length, 1);
    engine.enqueue({ kind: "error", id: "e1", hitCount: 1, firstAt: now, lastAt: now, summary: "pending", prompt: "pending" });
    assert.equal(engine.inbox.length, 1);

    // Three-layer meta-memory + policy overrides outside stateDir remain untouched.
    const metaDir = join(root, "meta-memory");
    mkdirSync(metaDir, { recursive: true });
    for (const name of ["core-axioms.json", "cases.json", "observations.jsonl"]) {
      writeFileSync(join(metaDir, name), `{"marker":"${name}"}\n`);
    }
    writeFileSync(join(root, "policy-overrides.json"), "{\"entries\":[]}\n");

    const cleared = engine.clearDynamicStateForManualReset({ worker: "daemon", mode: "manual_reset" });
    assert.equal(cleared.clearedTimers, 2);
    assert.equal(cleared.clearedWatches, 1);
    assert.equal(cleared.clearedMetricWatches, 1);
    assert.equal(cleared.clearedInbox, 1);
    assert.equal(engine.inbox.length, 0);
    assert.equal(engine.timers.length, 0);
    assert.equal(engine.watches.length, 0);
    assert.equal(engine.metricWatches.length, 0);

    const memory = pulseMod.readPulseMemoryFile(stateDir);
    assert.equal(memory.pins.length, 0);
    assert.ok(memory.ledger.includes("[prior ledger]"));
    assert.ok(memory.ledger.some((line: string) => line.includes("[MANUAL_RESET]") && line.includes("worker=daemon")));
    for (const name of ["core-axioms.json", "cases.json", "observations.jsonl"]) {
      assert.equal(readFileSync(join(metaDir, name), "utf8"), `{"marker":"${name}"}\n`);
    }
    assert.ok(existsSync(join(root, "policy-overrides.json")));
    assert.equal(delivered.length, 0, "manual reset idle -> 0 tokens");
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("M96-3A: busy recovery delivers exactly one [Daemon Recovery Reconciliation] pulse with active/error snapshot", async () => {
  const { stateDir, cleanup } = freshState();
  try {
    const pulseMod = await load(STAGING_DIR, "src/daemon-pulse.ts");
    const now = 1_800_000_000_000;
    const delivered: string[] = [];
    const host = makePulseHost({
      listWorkers: () => [
        { name: "daemon", profile: "daemon", status: "active" },
        { name: "worker-live", profile: "worker", status: "active" },
        { name: "worker-failing", profile: "worker", status: "error" },
      ],
    });
    const engine = new pulseMod.DaemonPulseEngine({
      stateDir,
      now: () => now,
      host: () => host,
      deliver: (message: string) => {
        delivered.push(message);
        return true;
      },
      debounceMs: 10_000,
      scheduleTimer: () => ({ unref: () => {} }),
      cancelTimer: () => {},
    });
    const work = engine.snapshotRecoveryWork();
    assert.deepEqual(work.activeWorkers, ["worker-live"]);
    assert.deepEqual(work.errorWorkers, ["worker-failing"]);
    assert.equal(
      engine.deliverRecoveryReconciliationPulse({
        mode: "resumed",
        worker: "daemon",
        ...work,
        rearmed: "timers:1,watches:0,metricWatches:0",
      }),
      true,
    );
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0].includes("[Daemon Recovery Reconciliation]"));
    assert.ok(delivered[0].includes("mode=resumed"));
    assert.ok(delivered[0].includes("active=[worker-live]"));
    assert.ok(delivered[0].includes("error=[worker-failing]"));
    assert.ok(delivered[0].includes("rearmed=timers:1"));
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("M96-3A: wireDaemonRuntime wires self-heal observer and resident recovery hooks onto the active policy", async () => {
  resetLogs();
  const idx = await load(STAGING_DIR, "src/index.ts");
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const { stateDir, cleanup } = freshState();
  try {
    const policy = buildTestPolicy({ profileDir: STAGING_DIR, sessionsRoot: stateDir });
    const host = makeHost();
    const previousStateDirEnv = process.env.PI_DELEGATION_SESSION_STATE_DIR;
    process.env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
    try {
      const handle = runtime.wireDaemonRuntime(policy, {
        persistentRoot: stateDir,
        targetDaemonWorker: "daemon",
        hostProvider: () => host,
      });
      assert.equal(typeof policy.onBridgeEvent, "function");
      assert.equal(typeof policy.onResidentReset, "function");
      assert.equal(typeof policy.onResidentRecovered, "function");

      // Reset hook clears dynamic pulse state and preserves ledger boundary.
      const pulseMod = await load(STAGING_DIR, "src/daemon-pulse.ts");
      pulseMod.writePulseMemoryFile(stateDir, {
        version: 1,
        updatedAt: 1_800_000_000_000,
        pins: [{
          id: "p",
          content: "x",
          createdAt: 1_800_000_000_000,
          updatedAt: 1_800_000_000_000,
          expiresAt: 1_800_000_000_000 + 60_000,
        }],
        ledger: [],
      });
      policy.onResidentReset?.({ worker: "daemon", mode: "manual_reset" });
      const memory = pulseMod.readPulseMemoryFile(stateDir);
      assert.ok(memory.ledger.some((line: string) => line.includes("[MANUAL_RESET]")));
      assert.equal(memory.pins.length, 0);
      handle.dispose?.();
    } finally {
      if (previousStateDirEnv === undefined) delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
      else process.env.PI_DELEGATION_SESSION_STATE_DIR = previousStateDirEnv;
    }
  } finally {
    cleanup();
  }
});

test("M96-P1-1: host.switchWorkerModel resolving {ok:false,reason} increments heals, emits deduped red notice and 0ms flush", async () => {
  resetLogs();
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const chain = ["C1", "C2", "C3"];
  const err = {
    type: "turn_settled",
    profile: "daemon",
    worker: "daemon",
    status: "error",
    errorMessage: "HTTP 503",
    model: "C1",
    backend: "pi-rpc",
  };

  for (const mode of ["sync", "async"] as const) {
    resetLogs();
    const host = makeHost({
      switchWorkerModel: (target: string, model: string, options: Record<string, unknown>) => {
        calls.push({ target, model, options });
        const rejected = { ok: false, reason: "all_models_cooled" };
        return mode === "async" ? Promise.resolve(rejected) : rejected;
      },
    });
    const hook = runtime.createDaemonSelfHealHook({
      host: () => host,
      emitUiNotice: host.emitUiNotice,
      modelChain: chain,
    });

    hook(err);
    if (mode === "async") {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(calls.length, 1, `${mode}: first switch attempted`);
    assert.equal(hook.getConsecutiveHeals(), 2, `${mode}: retry object counted as failed heal`);
    assert.equal(notices.length, 1, `${mode}: red notice emitted`);
    assert.equal(notices[0].level, "error");
    assert.ok(String(notices[0].message).includes("[DAEMON_SELF_HEAL_EXHAUSTED]"));
    assert.ok(String(notices[0].message).includes("all_models_cooled"));
    assert.equal(flushes.length, 1, `${mode}: 0ms flush triggered`);

    hook({ ...err, model: "C2" });
    assert.equal(calls.length, 1, `${mode}: exhausted hook does not switch again`);
    assert.equal(notices.length, 1, `${mode}: notice deduplicated`);
    assert.equal(flushes.length, 1, `${mode}: flush deduplicated`);
  }
});

test("M96-P2-1: onResidentRecovered preserves mode=initial ledger semantics without mislabeling as resumed", async () => {
  const idx = await load(STAGING_DIR, "src/index.ts");
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const { stateDir, cleanup } = freshState();
  const previousStateDirEnv = process.env.PI_DELEGATION_SESSION_STATE_DIR;
  process.env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
  try {
    const policy = buildTestPolicy({ profileDir: STAGING_DIR, sessionsRoot: stateDir });
    const host = makeHost();
    const handle = runtime.wireDaemonRuntime(policy, {
      persistentRoot: stateDir,
      targetDaemonWorker: "daemon",
      hostProvider: () => host,
    });
    const pulseMod = await load(STAGING_DIR, "src/daemon-pulse.ts");
    policy.onResidentRecovered?.({ worker: "daemon", mode: "initial", downtimeMs: 0 });
    const memory = pulseMod.readPulseMemoryFile(stateDir);
    const lines = memory.ledger.filter((line: string) => line.includes("[Daemon Recovery Reconciliation]"));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("mode=initial"), `expected mode=initial, got ${lines[0]}`);
    assert.ok(!lines[0].includes("mode=resumed"), "cold start must not be recorded as resumed");
    handle.dispose?.();
  } finally {
    if (previousStateDirEnv === undefined) delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
    else process.env.PI_DELEGATION_SESSION_STATE_DIR = previousStateDirEnv;
    cleanup();
  }
});

test("M96-P2-3: applyOverridesToPolicy preserves bound onResidentReset and onResidentRecovered hooks", async () => {
  const idx = await load(STAGING_DIR, "src/index.ts");
  const runtime = await load(STAGING_DIR, "src/daemon-runtime.ts");
  const { stateDir, cleanup } = freshState();
  try {
    let resets = 0;
    let recoveries = 0;
    const policy = buildTestPolicy({ profileDir: STAGING_DIR, sessionsRoot: stateDir });
    policy.onResidentReset = function () { resets += 1; };
    policy.onResidentRecovered = function () { recoveries += 1; };
    const rebuilt = runtime.applyOverridesToPolicy(policy, []);
    assert.equal(typeof rebuilt.onResidentReset, "function");
    assert.equal(typeof rebuilt.onResidentRecovered, "function");
    rebuilt.onResidentReset({ worker: "daemon", mode: "manual_reset" });
    rebuilt.onResidentRecovered({ worker: "daemon", mode: "manual_reset", downtimeMs: 0 });
    assert.equal(resets, 1, "onResidentReset survives override rebuild");
    assert.equal(recoveries, 1, "onResidentRecovered survives override rebuild");
  } finally {
    cleanup();
  }
});
