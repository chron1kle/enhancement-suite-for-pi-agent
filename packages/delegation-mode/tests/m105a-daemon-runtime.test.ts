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
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  atomicWriteFile,
  MAX_SYNC_SLEEP_MS,
  sleepAsync,
  sleepSync,
} from "../src/atomic-fs.ts";
import {
  DAEMON_DIRECT_INSPECT_TURN_THRESHOLD,
  DaemonPulseEngine,
  pulseMemoryFilePath,
  type DaemonPulseHostLike,
} from "../src/daemon-pulse.ts";
import { wireDaemonRuntime } from "../src/daemon-runtime.ts";
import { withFileLock } from "../src/daemon-tools.ts";
import {
  BRIDGE_SPI_SYMBOL,
  buildDelegationModePolicy,
  getOrCreateBridgeSpiRegistry,
  type BridgeHost,
} from "../src/index.ts";
import { META_MEMORY_FILES, MetaMemoryStore } from "../src/meta-memory-store.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const DIST_DAEMON_STATE = join(POLICY_DIR, "dist", "daemon", "state");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function withIsolatedEnvAndRegistry<T>(fn: () => T | Promise<T>): Promise<T> {
  const keys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_PROFILE",
    "PI_DELEGATION_IGNORE_HOME_PROFILE",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_PROFILE_CONFIG_PATH",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_META_MEMORY_DIR",
    "PI_DELEGATION_SESSION_STATE_DIR",
    "PI_DELEGATION_PERSISTENT_ROOT",
  ];
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  const g = globalThis as Record<symbol, unknown>;
  const savedSpi = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  const restore = (): void => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedSpi === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = savedSpi;
  };
  return Promise.resolve()
    .then(fn)
    .finally(restore);
}

function snapshotDistDaemonState(): { exists: boolean; size: number; mtimeMs: number } {
  const file = join(DIST_DAEMON_STATE, "metrics.jsonl");
  if (!existsSync(file)) return { exists: false, size: 0, mtimeMs: 0 };
  const raw = readFileSync(file);
  return { exists: true, size: raw.byteLength, mtimeMs: 0 };
}

// ---------------------------------------------------------------------------
// Track 1: stable delegate shells, stateDir/persistentRoot/metaMemoryDir & fork safety
// ---------------------------------------------------------------------------

test("M105A-T1-1: wireDaemonRuntime mounts stable delegate shells once and avoids split state or hook chaining across switchSession", async () => {
  await withIsolatedEnvAndRegistry(async () => {
    const root = makeTempDir("m105a-shells-");
    const distBefore = snapshotDistDaemonState();
    try {
      const base = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8"));
      const policy = buildDelegationModePolicy({ config: base });
      let resetCalls = 0;
      let recoveredCalls = 0;
      policy.onResidentReset = () => {
        resetCalls += 1;
      };
      policy.onResidentRecovered = () => {
        recoveredCalls += 1;
      };
      const advisories: Array<{ message: string; target?: string }> = [];
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        deliverAdvisory: (target: string, message: string) => {
          advisories.push({ message, target });
          return { ok: true };
        },
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
        ],
      } as unknown as BridgeHost);

      let clock = 1_700_900_000_000;
      const handle = wireDaemonRuntime(policy, {
        persistentRoot: root,
        now: () => clock,
        onAdvisory: (message, target) => {
          advisories.push({ message, target });
          return true;
        },
        scheduleTimer: () => 1,
        cancelTimer: () => {},
      });

      // Default activeStateDir derives from activePersistentRoot, never dist/daemon/state.
      assert.equal(handle.getPersistentRoot(), root);
      assert.equal(handle.getStateDir(), join(root, "daemon", "state"));
      assert.equal(snapshotDistDaemonState().size, distBefore.size);

      // Capture all outer hook references BEFORE switchSession.
      const refs = {
        onBridgeEvent: policy.onBridgeEvent,
        hasActiveOutputWatchers: policy.hasActiveOutputWatchers,
        onWorkerOutputFrame: policy.onWorkerOutputFrame,
        onPolicyAction: policy.onPolicyAction,
        evaluateErrorRouting: policy.evaluateErrorRouting,
        onResidentReset: policy.onResidentReset,
        onResidentRecovered: policy.onResidentRecovered,
        evaluateTurnSettlement: policy.modelStrategy?.evaluateTurnSettlement,
      };
      for (const [name, fn] of Object.entries(refs)) {
        assert.equal(typeof fn, "function", `${name} must be mounted`);
      }

      // First error routing takeover before switchSession.
      const routing1 = refs.evaluateErrorRouting!({
        worker: "w1",
        taskId: "T-SPLIT",
        errorMessage: "HTTP 502 Bad Gateway",
        profile: "worker",
        backend: "pi-rpc",
        resident: "daemon",
        attempt: 1,
        at: clock,
      });
      assert.equal(
        typeof routing1 === "object" ? routing1?.action : routing1,
        "defer_to_resident",
      );
      assert.equal(handle.getErrorRouting()?.getTakeovers()["w1:T-SPLIT"]?.count, 1);

      // Switch across multiple sessions (non-fork).
      const groupA = join(root, "group-a");
      const groupB = join(root, "group-b");
      handle.switchSession({
        reason: "switch",
        rootSessionId: "root-a",
        sessionGroupDir: groupA,
        persistentRoot: root,
      });
      handle.switchSession({
        reason: "switch",
        rootSessionId: "root-b",
        sessionGroupDir: groupB,
        persistentRoot: root,
      });

      // Every outer delegate shell reference stays strictly identical.
      assert.equal(policy.onBridgeEvent, refs.onBridgeEvent);
      assert.equal(policy.hasActiveOutputWatchers, refs.hasActiveOutputWatchers);
      assert.equal(policy.onWorkerOutputFrame, refs.onWorkerOutputFrame);
      assert.equal(policy.onPolicyAction, refs.onPolicyAction);
      assert.equal(policy.evaluateErrorRouting, refs.evaluateErrorRouting);
      assert.equal(policy.onResidentReset, refs.onResidentReset);
      assert.equal(policy.onResidentRecovered, refs.onResidentRecovered);
      assert.equal(policy.modelStrategy?.evaluateTurnSettlement, refs.evaluateTurnSettlement);

      // Resident hooks fire original callback exactly once (no recursive chaining).
      refs.onResidentReset!({ worker: "daemon", mode: "manual_reset" });
      refs.onResidentRecovered!({ worker: "daemon", mode: "resumed", downtimeMs: 100 });
      assert.equal(resetCalls, 1);
      assert.equal(recoveredCalls, 1);

      // Pre-captured policy_action & hasActiveOutputWatchers target the switched engine (groupB).
      assert.equal(refs.hasActiveOutputWatchers!(), false);
      const addWatchRes = refs.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: {
          action: "add_watch",
          id: "w-post-switch",
          keywords: ["WATCH_HIT"],
          sources: ["assistant"],
          once: true,
        },
      }) as { ok?: boolean };
      assert.equal(addWatchRes.ok, true);
      assert.equal(refs.hasActiveOutputWatchers!(), true);
      assert.equal(existsSync(join(groupB, "daemon-state", "triggers.json")), true);
      assert.equal(existsSync(join(groupA, "daemon-state", "triggers.json")), false);

      // Pre-captured onBridgeEvent routes into the active observer/metrics for groupB.
      refs.onBridgeEvent!({
        type: "turn_settled",
        worker: "w1",
        profile: "worker",
        backend: "pi-rpc",
        toolCallCount: 2,
        at: clock,
      });
      assert.equal(existsSync(join(groupB, "daemon-state", "metrics.jsonl")), true);
      assert.equal(snapshotDistDaemonState().size, distBefore.size);

      // Error routing count carried cleanly without splitting between captured ref and live hook.
      clock += 1_000;
      const routing2 = refs.evaluateErrorRouting!({
        worker: "w1",
        taskId: "T-SPLIT",
        errorMessage: "HTTP 502 Bad Gateway",
        profile: "worker",
        backend: "pi-rpc",
        resident: "daemon",
        attempt: 2,
        at: clock,
      });
      assert.equal(
        typeof routing2 === "object" ? routing2?.action : routing2,
        "defer_to_resident",
      );
      assert.equal(handle.getErrorRouting()?.getTakeovers()["w1:T-SPLIT"]?.count, 2);

      // Fork to an isolated groupDir resets error routing takeover counters and wipes stale state.
      const groupFork = join(root, "group-fork");
      mkdirSync(join(groupFork, "daemon-state"), { recursive: true });
      writeFileSync(join(groupFork, "daemon-state", "stale.txt"), "old", "utf8");
      handle.switchSession({
        reason: "fork",
        rootSessionId: "root-fork",
        sessionGroupDir: groupFork,
        persistentRoot: root,
      });
      assert.equal(existsSync(join(groupFork, "daemon-state", "stale.txt")), false);
      assert.deepEqual(handle.getErrorRouting()?.getTakeovers(), {});
      assert.equal(snapshotDistDaemonState().size, distBefore.size);

      handle.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("M105A-T1-2: pinned options.stateDir/persistentRoot survive missing groupDir, fork never wipes shared dir, and recordObservation aligns metaMemoryDir", async () => {
  await withIsolatedEnvAndRegistry(async () => {
    const root = makeTempDir("m105a-pin-");
    const pinnedPersistent = join(root, "pinned-persistent");
    const pinnedState = join(root, "pinned-state");
    const otherPersistent = join(root, "other-persistent");
    const explicitMeta = join(root, "custom-meta");
    const distBefore = snapshotDistDaemonState();
    try {
      mkdirSync(pinnedState, { recursive: true });
      writeFileSync(join(pinnedState, "shared-sentinel.txt"), "keep", "utf8");
      const base = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8"));
      const policy = buildDelegationModePolicy({ config: base });
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        getWorkersHealthSnapshot: () => [
          {
            name: "w1",
            profile: "worker",
            backend: "pi-rpc",
            status: "running_tool",
            lifecycle: "active",
            contextTokens: 100_000,
          },
        ],
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
          { name: "w1", profile: "worker", backend: "pi-rpc", status: "running_tool", lifecycle: "active" },
        ],
      } as unknown as BridgeHost);

      const handle = wireDaemonRuntime(policy, {
        persistentRoot: pinnedPersistent,
        stateDir: pinnedState,
        metaMemoryDir: explicitMeta,
        now: () => 1_700_900_010_000,
        onAdvisory: () => true,
        scheduleTimer: () => 1,
        cancelTimer: () => {},
      });

      // Missing sessionGroupDir and lower-priority info.persistentRoot must not override pinned options.
      handle.switchSession({
        reason: "switch",
        rootSessionId: "s-1",
        persistentRoot: otherPersistent,
      });
      assert.equal(handle.getPersistentRoot(), pinnedPersistent);
      assert.equal(handle.getStateDir(), pinnedState);

      // Fork without an isolated groupDir must NEVER delete the shared/pinned directory.
      handle.switchSession({
        reason: "fork",
        rootSessionId: "s-2",
        persistentRoot: otherPersistent,
      });
      assert.equal(handle.getPersistentRoot(), pinnedPersistent);
      assert.equal(handle.getStateDir(), pinnedState);
      assert.equal(existsSync(join(pinnedState, "shared-sentinel.txt")), true);

      // Trigger `record_observation` autoAction and verify it writes into explicit metaMemoryDir.
      const engine = handle.getPulseEngine()!;
      const added = engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: {
          action: "add_metric_watch",
          id: "mw-meta-align",
          targetWorker: "w1",
          metric: "ctx_tokens",
          op: ">=",
          threshold: 50_000,
          once: true,
          autoPauseWhenTreeIdle: false,
          wakeDaemon: "never",
          autoActions: [{ type: "record_observation", category: "m105a", summary: "aligned meta dir" }],
        },
      }) as { ok?: boolean };
      assert.equal(added.ok, true);
      await engine.sampleMetricWatches();

      const obsFile = join(explicitMeta, META_MEMORY_FILES.observations);
      assert.equal(existsSync(obsFile), true, "recordObservation must land in explicit metaMemoryDir");
      assert.match(readFileSync(obsFile, "utf8"), /aligned meta dir/);
      assert.equal(snapshotDistDaemonState().size, distBefore.size);

      handle.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Track 2: atomic-fs async helpers, bounded sleepSync, withFileLock & MetaMemoryStore async path
// ---------------------------------------------------------------------------

test("M105A-T2-1: atomicWriteFile, sleepAsync, withFileLock and MetaMemoryStore async mutations avoid blocking the event loop", async () => {
  const root = makeTempDir("m105a-atomic-");
  try {
    // Bounded sleepSync sanity check.
    assert.ok(MAX_SYNC_SLEEP_MS > 0 && MAX_SYNC_SLEEP_MS <= 500);
    sleepSync(0);

    // Non-blocking atomicWriteFile writes cleanly with no temp residue.
    const targetFile = join(root, "nested", "data.json");
    await atomicWriteFile(targetFile, '{"ok":true}\n');
    assert.equal(readFileSync(targetFile, "utf8"), '{"ok":true}\n');

    // sleepAsync lets concurrent timers fire.
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 5);
    await sleepAsync(20);
    assert.equal(timerFired, true);

    // withFileLock waits asynchronously until holder releases lock.
    const lockPath = join(root, "test.lock");
    mkdirSync(root, { recursive: true });
    writeFileSync(lockPath, `${process.pid}:${Date.now()}:holder\n`, "utf8");
    const releaseTimer = setTimeout(() => {
      rmSync(lockPath, { force: true });
    }, 25);
    let tickRan = false;
    const tickTimer = setTimeout(() => {
      tickRan = true;
    }, 5);
    try {
      const value = await withFileLock(
        lockPath,
        () => "acquired",
        { timeoutMs: 2_000, retryMs: 10 },
      );
      assert.equal(value, "acquired");
      assert.equal(tickRan, true, "event loop stayed unblocked while waiting on lock");
      assert.equal(existsSync(lockPath), false, "lock released in finally");
    } finally {
      clearTimeout(releaseTimer);
      clearTimeout(tickTimer);
    }

    // MetaMemoryStore async mutation path works under lock contention without Atomics.wait.
    const metaDir = join(root, "meta");
    const store = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      lockTimeoutMs: 2_000,
      lockRetryMs: 10,
      now: () => 1_700_900_020_000,
    });
    const metaLock = join(metaDir, META_MEMORY_FILES.lock);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      metaLock,
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other-holder" }),
      "utf8",
    );
    let metaTickRan = false;
    const metaTick = setTimeout(() => {
      metaTickRan = true;
    }, 5);
    const metaRelease = setTimeout(() => {
      rmSync(metaLock, { force: true });
    }, 25);
    try {
      const promoted = await store.promoteToAxiom({
        id: "E1",
        title: "async-lock-check",
        trigger: "when lock is busy",
        antiTrigger: "never when idle",
        humanAuthorized: true,
        directSteerEvidence: "synthetic test authorization",
      });
      assert.equal(promoted.axiom?.id, "E1");
      assert.equal(metaTickRan, true, "event loop stayed unblocked during promoteToAxiom");
      const updated = await store.updateAxiom({ id: "E1", title: "async-lock-updated" });
      assert.equal(updated.axiom?.title, "async-lock-updated");
      const demoted = await store.demoteAxiom("E1");
      assert.equal(demoted.case?.signature, "async-lock-updated");
      const promoted2 = await store.promoteToAxiom({
        id: "E2",
        title: "async-remove-check",
        trigger: "trigger",
        antiTrigger: "anti",
        humanAuthorized: true,
        directSteerEvidence: "synthetic",
      });
      assert.ok(promoted2.axiom?.id);
      const removed = await store.removeAxiom(promoted2.axiom!.id);
      assert.equal(removed.removedId, "E2");
    } finally {
      clearTimeout(metaTick);
      clearTimeout(metaRelease);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Track 4: daemon-pulse post-SETTLED >3 direct-inspect one-shot memo
// ---------------------------------------------------------------------------

test("M105A-T4-1: direct-inspect reminder fires once on 4th turn (>3), resets on governance tool, skips resident/non-spawn/missing toolNames, respects STW/cooldown, and never writes pulse-memory.json", () => {
  const root = makeTempDir("m105a-direct-inspect-");
  try {
    let clock = 1_700_900_100_000;
    let paused = false;
    let pausedOffsetMs = 0;
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];

    const host: DaemonPulseHostLike = {
      listWorkers: () => [
        { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
        {
          name: "lead-alpha",
          profile: "planner-slot",
          status: "idle",
          lifecycle: "active",
          resident: false,
          canSpawnChildren: true,
        },
        {
          name: "leaf-1",
          profile: "worker",
          parent: "lead-alpha",
          status: "idle",
          lifecycle: "active",
          resident: false,
          canSpawnChildren: false,
        },
        {
          name: "leaf-2",
          profile: "worker",
          parent: "lead-alpha",
          status: "idle",
          lifecycle: "active",
          resident: false,
          canSpawnChildren: false,
        },
      ],
    };

    const engine = new DaemonPulseEngine({
      stateDir: root,
      now: () => clock,
      host: () => host,
      isPaused: () => paused,
      getPausedOffsetMs: () => pausedOffsetMs,
      directInspectCooldownMs: 60_000,
      deliver: (message, target) => {
        delivered.push({ message, target });
        return true;
      },
      metrics: (event) => metrics.push(event),
      scheduleTimer: () => 1,
      cancelTimer: () => {},
    });

    assert.equal(DAEMON_DIRECT_INSPECT_TURN_THRESHOLD, 3);

    // Child settles -> opens anchor for lead-alpha.
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-1",
      parent: "lead-alpha",
      profile: "worker",
      taskId: "T-101",
      at: clock,
    });

    // Missing toolNames must be ignored (downward compatibility).
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "idle",
      at: clock + 100,
    });

    // 3 consecutive read-only direct-inspect turns -> zero reminders.
    for (let i = 1; i <= 3; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: i % 2 === 1 ? ["read", "grep"] : ["worker_history", "find", "ls"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 0, "3 turns must not trigger");

    // 4th turn while STW paused -> suppressed.
    paused = true;
    pausedOffsetMs = 5_000;
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "pending_idle",
      toolNames: ["read"],
      at: clock,
    });
    assert.equal(delivered.length, 0, "STW pause must suppress direct-inspect memo");

    // Resume from pause -> next turn (>3) delivers once as mode=memo.
    paused = false;
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "pending_idle",
      toolNames: ["read"],
      at: clock,
    });
    assert.equal(delivered.length, 1, "4th+ unpaused direct-inspect turn triggers once");
    assert.equal(delivered[0]!.target, "lead-alpha");
    assert.match(delivered[0]!.message, /mode=memo/);
    assert.match(delivered[0]!.message, /child=leaf-1/);
    assert.match(delivered[0]!.message, /task=T-101/);
    assert.match(delivered[0]!.message, /连续 5 轮/);
    assert.match(delivered[0]!.message, /非强制命令/);

    // Same anchor repeated direct-inspect turns must stay deduplicated.
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "idle",
      toolNames: ["read"],
      at: clock,
    });
    assert.equal(delivered.length, 1, "same anchor must never remind twice");

    // Governance tool (`delegate_task`) clears and removes the anchor.
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "idle",
      toolNames: ["read", "delegate_task"],
      at: clock,
    });
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 1, "delegate_task must clear anchor until next child SETTLED");

    // New child anchor within cooldown still suppresses reminder.
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "lead-alpha",
      profile: "worker",
      taskId: "T-102",
      at: clock,
    });
    for (let i = 1; i <= 4; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["grep"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 1, "cooldown must suppress premature repeat memo");

    // After cooldown expires and a new child settles, 4th direct-inspect turn fires once.
    clock += 120_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "lead-alpha",
      profile: "worker",
      taskId: "T-103",
      at: clock,
    });
    for (let i = 1; i <= 4; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 2, "new anchor after cooldown fires once on 4th turn");
    assert.match(delivered[1]!.message, /task=T-103/);
    assert.match(delivered[1]!.message, /连续 4 轮/);

    // Mid-streak delegate_task clears counter so subsequent 3 turns do not trigger.
    clock += 120_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "lead-alpha",
      profile: "worker",
      taskId: "T-103b",
      at: clock,
    });
    for (let i = 0; i < 2; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    clock += 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "lead-alpha",
      profile: "planner-slot",
      status: "idle",
      toolNames: ["delegate_task"],
      at: clock,
    });
    for (let i = 0; i < 3; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 2, "mid-streak delegate_task resets count");

    // Resident parent & non-spawn worker never receive direct-inspect reminders.
    clock += 120_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "daemon",
      profile: "worker",
      taskId: "T-RES",
      at: clock,
    });
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "leaf-1",
      profile: "worker",
      taskId: "T-LEAF",
      at: clock,
    });
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "leaf-1",
        profile: "worker",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 2, "resident/non-spawn parents never trigger");

    // Must never persist direct-inspect memos into pulse-memory.json.
    assert.equal(existsSync(pulseMemoryFilePath(root)), false);
    assert.equal(
      metrics.filter((m) => m.type === "pulse_direct_inspect_memo_delivered").length,
      2,
    );

    // dispose() clears in-memory anchors cleanly.
    engine.dispose();
    clock += 120_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "leaf-2",
      parent: "lead-alpha",
      profile: "worker",
      taskId: "T-104",
      at: clock,
    });
    for (let i = 1; i <= 5; i += 1) {
      clock += 1_000;
      engine.onBridgeEvent({
        type: "turn_settled",
        worker: "lead-alpha",
        profile: "planner-slot",
        status: "idle",
        toolNames: ["read"],
        at: clock,
      });
    }
    assert.equal(delivered.length, 2, "disposed engine never delivers");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
