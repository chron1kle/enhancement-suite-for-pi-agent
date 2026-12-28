import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  runDelegationGc,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import {
  deleteWorkerSessionFile,
  gcOrphanSessionFiles,
  sessionGroupDir,
} from "../src/session-storage.ts";
import {
  buildPersistedDelegationState,
  computeDelegationStateFingerprint,
  DelegationStateStore,
  deriveLiveTelemetryPath,
  SPEC_ACCEPTANCE_ITEM_MAX_LENGTH,
  SPEC_ACCEPTANCE_MAX_ITEMS,
  SPEC_ACCEPTANCE_TOTAL_MAX_LENGTH,
  SPEC_CONSTRAINTS_ITEM_MAX_LENGTH,
  SPEC_CONSTRAINTS_MAX_ITEMS,
  SPEC_CONSTRAINTS_TOTAL_MAX_LENGTH,
  SPEC_GOAL_MAX_LENGTH,
  SPEC_SCOPE_TRUNCATION_SUFFIX,
  writeLiveTelemetryAtomicSync,
} from "../src/state.ts";
import {
  buildTopologySnapshot,
  canControl,
  formatProxyControlSnapshot,
} from "../src/topology.ts";
import { canDirectSteerEntry } from "../src/tui-panel.ts";
import type {
  DelegationLiveState,
  EffectiveCapabilityBook,
  PersistedDelegationState,
  TaskRecord,
  WorkerBinding,
} from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

function makeWorker(name: string, overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read", "edit"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    lifecycle: "active",
    children: [],
    depth: 1,
    boundAt: 1_000,
    lastSeen: 1_000,
    stateUpdatedAt: 1_000,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  status: TaskRecord["status"],
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  return {
    taskId,
    worker: "w1",
    spec: {
      taskId,
      worker: "w1",
      goal: "Default goal",
      scope: "Default scope",
      acceptance: ["tests pass"],
    },
    status,
    dispatchedAt: 1_000,
    ...overrides,
  };
}

function makeCapabilityBook(overrides: Partial<EffectiveCapabilityBook> = {}): EffectiveCapabilityBook {
  return {
    backend: "pi-rpc",
    profile: "worker",
    availableParentActions: ["delegate_task", "task_status", "worker_history"],
    unavailableParentActions: [],
    steerMode: "live_and_idle",
    modelSwitchMode: "hot_in_session",
    verificationBasis: "objective_tool_telemetry",
    canSpawnSubworkers: false,
    selfCompaction: true,
    effectiveWorkerTools: ["read", "edit", "bash"],
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("Option 1A fingerprint: masks telemetry and online status flips while preserving all structural fields", () => {
  const baseState: PersistedDelegationState = {
    mode: { enabled: true, epoch: 1, updatedAt: 100, toolsBeforeDelegation: ["read"] },
    workers: {
      w1: makeWorker("w1", {
        status: "idle",
        lifecycle: "active",
        model: "synth/alpha-pro",
        preferredModel: "synth/alpha-pro",
        thinkingLevel: "high",
        desiredThinkingLevel: "xhigh",
        pinnedModel: false,
        remoteSessionId: "conv-1",
        children: ["c1"],
        lastProcessedOutputKey: "key-1",
        contextUsage: { usedTokens: 10_000, contextWindow: 200_000, percent: 5, updatedAt: 100 },
        accumulatedWorkMs: 5_000,
        lastLlmReplyAt: 900,
        messageCount: 4,
      }),
    },
    tasks: {
      "T-1": makeTask("T-1", "RUNNING", { stateUpdatedAt: 100 }),
    },
  };
  const baseFp = computeDelegationStateFingerprint(baseState);

  // 1. All online non-error statuses + telemetry updates collapse to the exact same fingerprint.
  for (const status of [
    "starting",
    "waiting_llm",
    "running_tool",
    "pending_idle",
    "idle",
    "waiting_ask_tool",
  ] as const) {
    const clone = JSON.parse(JSON.stringify(baseState)) as PersistedDelegationState;
    clone.mode.updatedAt = 99_999;
    clone.workers.w1!.status = status;
    clone.workers.w1!.contextUsage = { usedTokens: 99_000, contextWindow: 200_000, percent: 50, updatedAt: 99_999 };
    clone.workers.w1!.accumulatedWorkMs = 88_000;
    clone.workers.w1!.lastLlmReplyAt = 77_000;
    clone.workers.w1!.messageCount = 123;
    clone.workers.w1!.lastSeen = 99_999;
    clone.workers.w1!.stateUpdatedAt = 99_999;
    clone.tasks["T-1"]!.stateUpdatedAt = 99_999;
    assert.equal(computeDelegationStateFingerprint(clone), baseFp, `online status=${status} must share structural fingerprint`);
  }

  // 2. Every structural field mutation MUST alter the fingerprint.
  const structuralCases: Array<[string, (s: PersistedDelegationState) => void]> = [
    ["lifecycle", (s) => { s.workers.w1!.lifecycle = "suspended"; }],
    ["status error", (s) => { s.workers.w1!.status = "error"; }],
    ["status offline", (s) => { s.workers.w1!.status = "offline"; }],
    ["lastError", (s) => { s.workers.w1!.lastError = "boom"; }],
    ["offlineReason", (s) => { s.workers.w1!.offlineReason = "crashed"; }],
    ["model", (s) => { s.workers.w1!.model = "synth/beta-standard"; }],
    ["preferredModel", (s) => { s.workers.w1!.preferredModel = "synth/beta-standard"; }],
    ["thinkingLevel", (s) => { s.workers.w1!.thinkingLevel = "low"; }],
    ["desiredThinkingLevel", (s) => { s.workers.w1!.desiredThinkingLevel = "medium"; }],
    ["pinnedModel", (s) => { s.workers.w1!.pinnedModel = true; }],
    ["remoteSessionId", (s) => { s.workers.w1!.remoteSessionId = "conv-2"; }],
    ["children", (s) => { s.workers.w1!.children.push("c2"); }],
    ["lastProcessedOutputKey", (s) => { s.workers.w1!.lastProcessedOutputKey = "key-2"; }],
    ["worker added", (s) => { s.workers.w2 = makeWorker("w2"); }],
    ["worker removed", (s) => { delete s.workers.w1; }],
    ["mode enabled", (s) => { s.mode.enabled = false; }],
    ["mode toolsBeforeDelegation", (s) => { s.mode.toolsBeforeDelegation = ["read", "bash"]; }],
    ["task added", (s) => { s.tasks["T-2"] = makeTask("T-2", "DISPATCHED"); }],
    ["task removed", (s) => { delete s.tasks["T-1"]; }],
    ["task.status", (s) => { s.tasks["T-1"]!.status = "SETTLED"; }],
  ];
  for (const [label, mutate] of structuralCases) {
    const mutated = JSON.parse(JSON.stringify(baseState)) as PersistedDelegationState;
    mutate(mutated);
    assert.notEqual(
      computeDelegationStateFingerprint(mutated),
      baseFp,
      `structural mutation (${label}) must change fingerprint`,
    );
  }
});

test("Option 1A structural coalescing: leading-edge sync write + 200ms trailing-edge burst merge + unref + flushSync", async () => {
  const appended: Array<{ customType: string; data: PersistedDelegationState }> = [];
  const fakePi = {
    appendEntry: (customType: string, data: PersistedDelegationState) => {
      appended.push({ customType, data });
    },
  } as unknown as ExtensionAPI;

  const store = new DelegationStateStore(fakePi, { structuralCoalesceMs: 120 });

  // Leading-edge writes immediately synchronously.
  store.setMode({ enabled: true, epoch: 1 });
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.data.mode.epoch, 1);

  // Burst within 120ms window merges into 1 trailing-edge snapshot.
  store.setWorker("w1", makeWorker("w1"));
  store.setTask(makeTask("T-1", "DISPATCHED"));
  store.updateTask("T-1", { status: "RUNNING" });
  store.updateWorker("w1", { model: "synth/beta-standard" });
  assert.equal(appended.length, 1, "burst inside cooldown window must defer to trailing edge");

  await sleep(170);
  assert.equal(appended.length, 2, "trailing edge writes 1 merged snapshot after window");
  assert.equal(appended[1]!.data.workers.w1?.model, "synth/beta-standard");
  assert.equal(appended[1]!.data.tasks["T-1"]?.status, "RUNNING");

  // Once window ends, next structural change writes immediately on leading-edge again.
  store.updateTask("T-1", { status: "SETTLED", settledAt: 5_000 });
  assert.equal(appended.length, 3, "leading-edge writes immediately once window closed");

  // A -> B -> A revert within window cancels pending trailing write.
  store.updateWorker("w1", { model: "synth/gamma-fast" });
  store.updateWorker("w1", { model: "synth/beta-standard" });
  await sleep(160);
  assert.equal(appended.length, 3, "reverting to already-persisted fingerprint cancels trailing write");

  // flushSync() flushes pending dirty state immediately and cancels trailing timer.
  store.updateTask("T-2", { status: "FAILED" }); // unknown, no-op
  store.setTask(makeTask("T-2", "DISPATCHED")); // leading-edge write #4
  assert.equal(appended.length, 4);
  store.updateTask("T-2", { status: "SETTLED", settledAt: 6_000 }); // deferred inside window
  assert.equal(appended.length, 4);
  store.flushSync();
  assert.equal(appended.length, 5, "flushSync flushes pending trailing write immediately");
  assert.equal(appended[4]!.data.tasks["T-2"]?.status, "SETTLED");
  await sleep(160);
  assert.equal(appended.length, 5, "cleared timer must not fire duplicate write after flushSync");

  store.dispose();
});

test("Option 1A live sidecar: path derivation, in-memory fallback, 1000ms throttling, and Windows EPERM atomic write", async () => {
  assert.equal(deriveLiveTelemetryPath(undefined), undefined);
  assert.equal(deriveLiveTelemetryPath("   "), undefined);
  assert.equal(deriveLiveTelemetryPath("D:/sessions/main.jsonl"), "D:/sessions/main.delegation-live.json");
  assert.equal(deriveLiveTelemetryPath("D:/sessions/MAIN.JSONL"), "D:/sessions/MAIN.delegation-live.json");

  // 1. Pure in-memory session creates no disk files.
  const memAppended: unknown[] = [];
  const memStore = new DelegationStateStore({
    appendEntry: (_t: string, d: unknown) => memAppended.push(d),
  } as unknown as ExtensionAPI);
  memStore.setMode({ enabled: true, epoch: 1 });
  memStore.setWorker("w1", makeWorker("w1"));
  memStore.updateWorker("w1", {
    status: "running_tool",
    contextUsage: { usedTokens: 4_000, contextWindow: 100_000, percent: 4, updatedAt: 100 },
    accumulatedWorkMs: 12_000,
  });
  memStore.flushSync();
  assert.equal(memStore.getLiveTelemetryPath(), undefined);
  assert.equal(memAppended.length, 2); // leading setMode + flushSync(setWorker)

  const dir = await mkdtemp(join(tmpdir(), "pi-1a-sidecar-"));
  try {
    const mainSessionFile = join(dir, "main-session.jsonl");
    const livePath = deriveLiveTelemetryPath(mainSessionFile)!;
    const appended: unknown[] = [];
    const store = new DelegationStateStore(
      { appendEntry: (_t: string, d: unknown) => appended.push(d) } as unknown as ExtensionAPI,
      {
        sessionId: "sess-1",
        sessionFile: mainSessionFile,
        structuralCoalesceMs: 150,
        liveThrottleMs: 150,
      },
    );

    store.setMode({ enabled: true, epoch: 1 });
    store.setWorker("w1", makeWorker("w1"));
    store.flushSync();
    const structCountAfterBind = appended.length;

    // Leading sidecar write occurred for w1; rapid telemetry updates within throttle window
    // must NOT call pi.appendEntry and must NOT spam disk writes synchronously.
    for (let i = 1; i <= 25; i += 1) {
      store.updateWorker("w1", {
        status: i % 2 === 0 ? "running_tool" : "waiting_llm",
        contextUsage: { usedTokens: i * 1_000, contextWindow: 100_000, percent: i, updatedAt: 1_000 + i },
        accumulatedWorkMs: i * 500,
        lastLlmReplyAt: 2_000 + i,
        messageCount: i,
      });
    }
    assert.equal(appended.length, structCountAfterBind, "telemetry updates must never call pi.appendEntry");

    // Wait for throttled trailing write -> latest telemetry lands on disk.
    await sleep(220);
    assert.equal(existsSync(livePath), true);
    const onDisk = JSON.parse(readFileSync(livePath, "utf8")) as DelegationLiveState;
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.sessionId, "sess-1");
    assert.equal(onDisk.workers.w1?.accumulatedWorkMs, 12_500);
    assert.equal(onDisk.workers.w1?.lastLlmReplyAt, 2_025);
    assert.equal(onDisk.workers.w1?.messageCount, 25);
    assert.equal(onDisk.workers.w1?.contextUsage?.usedTokens, 25_000);
    assert.equal(onDisk.workers.w1?.status, "waiting_llm");
    assert.equal(
      readdirSync(dir).some((name) => name.includes(".tmp.")),
      false,
      "no residual .tmp files should remain after atomic rename",
    );

    // 2. Simulate Windows EPERM/EACCES on renameSync -> safely falls back to writeFileSync and cleans up tmp.
    const epermTarget = join(dir, "win-lock.delegation-live.json");
    let renameAttempts = 0;
    const simulatedPayload: DelegationLiveState = {
      version: 1,
      sessionId: "sess-win",
      updatedAt: 9_999,
      workers: {
        w1: { status: "idle", accumulatedWorkMs: 777, lastSeen: 9_999, stateUpdatedAt: 9_999 },
      },
    };
    writeLiveTelemetryAtomicSync(epermTarget, simulatedPayload, {
      renameSync: () => {
        renameAttempts += 1;
        const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    assert.equal(renameAttempts, 3, "should attempt initial rename + 2 retries before fallback write");
    const fallbackRead = JSON.parse(readFileSync(epermTarget, "utf8")) as DelegationLiveState;
    assert.equal(fallbackRead.workers.w1?.accumulatedWorkMs, 777);
    assert.equal(
      readdirSync(dir).some((name) => name.startsWith("win-lock.delegation-live.json.tmp")),
      false,
      "fallback path must clean up residual tmp file",
    );

    // Also test EACCES transient lock that succeeds on retry #2.
    let eaccesAttempts = 0;
    const eaccesTarget = join(dir, "win-retry.delegation-live.json");
    writeLiveTelemetryAtomicSync(eaccesTarget, simulatedPayload, {
      renameSync: (from, to) => {
        eaccesAttempts += 1;
        if (eaccesAttempts === 1) {
          const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        writeFileSync(to, readFileSync(from, "utf8"), "utf8");
        // leave `from` cleanup to finally block
      },
    });
    assert.equal(eaccesAttempts, 2);
    assert.equal(
      JSON.parse(readFileSync(eaccesTarget, "utf8")).workers.w1.accumulatedWorkMs,
      777,
    );

    store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Option 1A recovery merge redlines: monotonic telemetry merge, mismatched/corrupt tolerance, and no pseudo-online resurrection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-1a-merge-"));
  try {
    const mainSessionFile = join(dir, "session.jsonl");
    const livePath = deriveLiveTelemetryPath(mainSessionFile)!;

    const structuralEntry = {
      id: "entry-1",
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 2, updatedAt: 1_000 },
        workers: {
          "active-w": makeWorker("active-w", {
            status: "idle",
            lifecycle: "active",
            accumulatedWorkMs: 10_000,
            lastLlmReplyAt: 5_000,
            messageCount: 3,
            lastSeen: 10_000,
            stateUpdatedAt: 10_000,
            contextUsage: { usedTokens: 15_000, contextWindow: 100_000, percent: 15, updatedAt: 10_000 },
          }),
          "offline-w": makeWorker("offline-w", {
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            accumulatedWorkMs: 2_000,
            stateUpdatedAt: 10_000,
          }),
          "discarded-w": makeWorker("discarded-w", {
            status: "offline",
            lifecycle: "discarded",
            offlineReason: "unbound",
            discardedAt: 9_000,
            stateUpdatedAt: 10_000,
          }),
          "error-w": makeWorker("error-w", {
            status: "error",
            lifecycle: "active",
            lastError: "fatal failure",
            stateUpdatedAt: 10_000,
          }),
        },
        tasks: {},
      },
    };

    const makeCtx = (sessionId = "sess-a", sessionFile = mainSessionFile) =>
      ({
        sessionManager: {
          getBranch: () => [structuralEntry],
          getSessionId: () => sessionId,
          getSessionFile: () => sessionFile,
        },
      }) as unknown as ExtensionContext;

    const pi = { appendEntry: () => {} } as unknown as ExtensionAPI;

    // 1. Corrupt JSON -> safely tolerated, structural baseline preserved.
    await writeFile(livePath, "{corrupt json!!!", "utf8");
    const corruptStore = new DelegationStateStore(pi);
    assert.doesNotThrow(() => corruptStore.load(makeCtx()));
    assert.equal(corruptStore.getWorker("active-w")?.accumulatedWorkMs, 10_000);

    // 2. Mismatched sessionId -> sidecar ignored completely.
    await writeFile(
      livePath,
      JSON.stringify({
        version: 1,
        sessionId: "different-session",
        updatedAt: 99_999,
        workers: {
          "active-w": { accumulatedWorkMs: 999_999 },
        },
      }),
      "utf8",
    );
    const mismatchStore = new DelegationStateStore(pi);
    mismatchStore.load(makeCtx("sess-a"));
    assert.equal(mismatchStore.getWorker("active-w")?.accumulatedWorkMs, 10_000);

    // 3. Matching sessionId: monotonic merge + NEVER resurrect offline/discarded/suspended/error + ignore ghost worker.
    await writeFile(
      livePath,
      JSON.stringify({
        version: 1,
        sessionId: "sess-a",
        updatedAt: 50_000,
        workers: {
          "active-w": {
            status: "running_tool",
            stateUpdatedAt: 50_000,
            lastSeen: 50_000,
            messageCount: 9,
            accumulatedWorkMs: 42_000,
            lastLlmReplyAt: 48_000,
            contextUsage: { usedTokens: 60_000, contextWindow: 100_000, percent: 60, updatedAt: 49_000 },
          },
          "offline-w": {
            status: "running_tool",
            stateUpdatedAt: 99_999,
            accumulatedWorkMs: 3_500,
            contextUsage: { usedTokens: 8_000, contextWindow: 100_000, percent: 8, updatedAt: 20_000 },
          },
          "discarded-w": {
            status: "waiting_llm",
            stateUpdatedAt: 99_999,
          },
          "error-w": {
            status: "idle",
            stateUpdatedAt: 99_999,
          },
          "ghost-w": {
            status: "idle",
            accumulatedWorkMs: 1_000,
          },
        },
      }),
      "utf8",
    );

    const mergedStore = new DelegationStateStore(pi);
    mergedStore.load(makeCtx("sess-a"));

    const active = mergedStore.getWorker("active-w")!;
    assert.equal(active.status, "running_tool");
    assert.equal(active.accumulatedWorkMs, 42_000);
    assert.equal(active.lastLlmReplyAt, 48_000);
    assert.equal(active.messageCount, 9);
    assert.equal(active.lastSeen, 50_000);
    assert.equal(active.contextUsage?.usedTokens, 60_000);

    // Offline / discarded / suspended / error must NEVER be resurrected to online status.
    assert.equal(mergedStore.getWorker("offline-w")?.status, "offline");
    assert.equal(mergedStore.getWorker("offline-w")?.lifecycle, "suspended");
    assert.equal(mergedStore.getWorker("offline-w")?.accumulatedWorkMs, 3_500);
    assert.equal(mergedStore.getWorker("offline-w")?.contextUsage?.usedTokens, 8_000);

    assert.equal(mergedStore.getWorker("discarded-w")?.status, "offline");
    assert.equal(mergedStore.getWorker("discarded-w")?.lifecycle, "discarded");
    assert.equal(mergedStore.getWorker("error-w")?.status, "error");
    assert.equal(mergedStore.getWorker("error-w")?.lastError, "fatal failure");
    assert.equal(mergedStore.getWorker("ghost-w"), undefined, "workers absent from structural state must not be added");

    // 4. Older sidecar values must never overwrite newer structural values.
    await writeFile(
      livePath,
      JSON.stringify({
        version: 1,
        sessionId: "sess-a",
        updatedAt: 5_000,
        workers: {
          "active-w": {
            status: "starting",
            stateUpdatedAt: 2_000,
            lastSeen: 2_000,
            messageCount: 1,
            accumulatedWorkMs: 1_000,
            lastLlmReplyAt: 1_000,
            contextUsage: { usedTokens: 1_000, contextWindow: 100_000, percent: 1, updatedAt: 2_000 },
          },
        },
      }),
      "utf8",
    );
    const nonDowngradeStore = new DelegationStateStore(pi);
    nonDowngradeStore.load(makeCtx("sess-a"));
    const nonDown = nonDowngradeStore.getWorker("active-w")!;
    assert.equal(nonDown.status, "idle");
    assert.equal(nonDown.accumulatedWorkMs, 10_000);
    assert.equal(nonDown.lastLlmReplyAt, 5_000);
    assert.equal(nonDown.messageCount, 3);
    assert.equal(nonDown.contextUsage?.usedTokens, 15_000);

    // 5. verifyWorkers() crash reconciliation preserves recovered telemetry while marking crashed active worker offline.
    const crashManager = createManager(mergedStore, createMockRpcClient().client);
    await crashManager.verifyWorkers();
    assert.equal(mergedStore.getWorker("active-w")?.status, "offline");
    assert.equal(mergedStore.getWorker("active-w")?.lifecycle, "suspended");
    assert.equal(mergedStore.getWorker("active-w")?.offlineReason, "crashed");
    assert.equal(mergedStore.getWorker("active-w")?.accumulatedWorkMs, 42_000);
    assert.equal(mergedStore.getWorker("active-w")?.contextUsage?.usedTokens, 60_000);
    assert.equal(mergedStore.getWorker("discarded-w")?.lifecycle, "discarded");
    await mergedStore.waitForPendingLiveWrites();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Option 1A snapshot deep slimming: truncates goal/acceptance/constraints, strips discarded capabilityBook/tools, and keeps all readers safe", () => {
  const longGoal = `GOAL_${"G".repeat(700)}_END`;
  const longAcceptances = Array.from({ length: 16 }, (_, i) =>
    `ACC_${i}_${"A".repeat(260)}_END`,
  );
  const longConstraints = Array.from({ length: 15 }, (_, i) =>
    `CON_${i}_${"C".repeat(250)}_END`,
  );

  const state: PersistedDelegationState = {
    mode: { enabled: true, epoch: 1, updatedAt: 100 },
    workers: {
      "active-orch": makeWorker("active-orch", {
        profile: "orchestrator",
        lifecycle: "active",
        tools: ["read", "worker_bind", "delegate_task"],
        capabilityBook: makeCapabilityBook({ profile: "orchestrator", canSpawnSubworkers: true }),
      }),
      "disc-w": makeWorker("disc-w", {
        status: "offline",
        lifecycle: "discarded",
        offlineReason: "unbound",
        discardedAt: 500,
        tools: ["read", "edit", "bash"],
        capabilityBook: makeCapabilityBook(),
      }),
    },
    tasks: {
      "T-SLIM": makeTask("T-SLIM", "SETTLED", {
        settledAt: 900,
        spec: {
          taskId: "T-SLIM",
          worker: "disc-w",
          goal: longGoal,
          scope: "S".repeat(900),
          acceptance: longAcceptances,
          constraints: longConstraints,
        },
      }),
    },
  };

  const slimmed = buildPersistedDelegationState(state);

  // Runtime state untouched.
  assert.equal(state.tasks["T-SLIM"]!.spec.goal, longGoal);
  assert.equal(state.tasks["T-SLIM"]!.spec.acceptance.length, 16);
  assert.equal(state.tasks["T-SLIM"]!.spec.constraints?.length, 15);
  assert.ok(state.workers["disc-w"]!.capabilityBook);
  assert.equal(state.workers["disc-w"]!.tools.length, 3);

  // Spec bounds enforced.
  const spec = slimmed.tasks["T-SLIM"]!.spec;
  assert.ok(spec.goal.length <= SPEC_GOAL_MAX_LENGTH);
  assert.ok(spec.goal.endsWith(SPEC_SCOPE_TRUNCATION_SUFFIX));

  assert.ok(spec.acceptance.length <= SPEC_ACCEPTANCE_MAX_ITEMS);
  for (const item of spec.acceptance) {
    assert.ok(item.length <= SPEC_ACCEPTANCE_ITEM_MAX_LENGTH);
  }
  const accTotal = spec.acceptance.reduce((sum, item) => sum + item.length, 0);
  assert.ok(accTotal <= SPEC_ACCEPTANCE_TOTAL_MAX_LENGTH, `acceptance total=${accTotal} must be <= ${SPEC_ACCEPTANCE_TOTAL_MAX_LENGTH}`);

  assert.ok((spec.constraints?.length ?? 0) <= SPEC_CONSTRAINTS_MAX_ITEMS);
  for (const item of spec.constraints ?? []) {
    assert.ok(item.length <= SPEC_CONSTRAINTS_ITEM_MAX_LENGTH);
  }
  const conTotal = (spec.constraints ?? []).reduce((sum, item) => sum + item.length, 0);
  assert.ok(conTotal <= SPEC_CONSTRAINTS_TOTAL_MAX_LENGTH, `constraints total=${conTotal} must be <= ${SPEC_CONSTRAINTS_TOTAL_MAX_LENGTH}`);

  // Discarded worker has capabilityBook and tools stripped; active worker keeps them.
  assert.equal(slimmed.workers["disc-w"]!.capabilityBook, undefined);
  assert.equal((slimmed.workers["disc-w"] as { tools?: unknown }).tools, undefined);
  assert.ok(slimmed.workers["active-orch"]!.capabilityBook);
  assert.deepEqual(slimmed.workers["active-orch"]!.tools, ["read", "worker_bind", "delegate_task"]);

  // Reloading stripped discarded worker is 100% safe across all readers and does not re-persist redundantly.
  const appended: Array<{ customType: string; data: unknown }> = [];
  const reloadStore = new DelegationStateStore({
    appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
  } as unknown as ExtensionAPI);
  reloadStore.load({
    sessionManager: {
      getBranch: () => [{ id: "e-slim", type: "custom", customType: "delegation-state", data: slimmed }],
    },
  } as unknown as ExtensionContext);

  const loadedDisc = reloadStore.getWorker("disc-w")!;
  assert.deepEqual(loadedDisc.tools, []);
  assert.equal(loadedDisc.capabilityBook, undefined);
  assert.equal(reloadStore.persist(), false, "loaded slimmed discarded worker must not trigger redundant write");

  // All readers handle missing capabilityBook and empty/undefined tools without TypeError.
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  assert.doesNotThrow(() => buildTopologySnapshot([loadedDisc], [], [], "proxy", { topology }));
  assert.doesNotThrow(() =>
    formatProxyControlSnapshot({
      backends: [],
      profiles: ["worker"],
      limits: { maxTotalWorkers: 12 },
      topology,
      modelPriority: {
        preferredModel: "",
        fallbackModel: "",
        cooldownMs: 60_000,
        cooldownStatus: { active: false, model: "", fallbackModel: "", remainingMs: 0 },
      },
      workers: [loadedDisc],
      tasks: [],
      asks: [],
    }),
  );
  assert.doesNotThrow(() =>
    canDirectSteerEntry({
      binding: loadedDisc,
      live: { worker: "disc-w", activity: "offline", updatedAt: 1, lines: [] },
    }),
  );
  // Even without topology policy, canControl safely handles missing tools/capabilityBook on raw binding.
  const rawStripped = { ...loadedDisc } as Record<string, unknown>;
  delete rawStripped.tools;
  assert.deepEqual(
    canControl("disc-w", "other", "status", [rawStripped as unknown as WorkerBinding], { maxTotalWorkers: 12 }),
    { allowed: false, reason: "disc-w has no control-plane tools" },
  );
});

test("Option 1A lifecycle hooks: stopAll, unbind, session_before_switch, session_before_fork, session_shutdown flush structural + live telemetry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-1a-lifecycle-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");

  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    const livePath = deriveLiveTelemetryPath(mainFile)!;

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      appendEntry(customType: string, data?: unknown) {
        sm.appendCustomEntry(customType, data);
      },
      getActiveTools: () => ["read", "bash"],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );

    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    try {
      for (const h of handlers.get("session_start") ?? []) {
        await h({}, ctx);
      }

      // Trigger session_before_fork and session_before_switch cleanly (must flush without error).
      assert.ok((handlers.get("session_before_fork") ?? []).length > 0, "session_before_fork hook must be registered");
      for (const h of handlers.get("session_before_fork") ?? []) {
        await h({}, ctx);
      }
      for (const h of handlers.get("session_before_switch") ?? []) {
        await h({}, ctx);
      }
    } finally {
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({}, ctx);
      }
      resetBridgeSpiRegistry();
    }

    // Also test WorkerManager stopAll + unbind synchronous sidecar flush + crash/restart recovery.
    const { store, appended, context } = createFakeStore();
    const sessionFile = join(dir, "mgr-main.jsonl");
    const mgrLivePath = deriveLiveTelemetryPath(sessionFile)!;
    const mgrStore = new DelegationStateStore(
      { appendEntry: (t: string, d: unknown) => appended.push({ customType: t, data: d }) } as unknown as ExtensionAPI,
      { sessionId: "mgr-sess", sessionFile, structuralCoalesceMs: 5_000, liveThrottleMs: 60_000 },
    );
    void store;
    void context;
    mgrStore.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const manager = createManager(mgrStore, mock.client, {
      createAdapter: () => createPiRpcAdapter(mock.client),
    });

    await manager.bind({ name: "w1", cwd: dir, tools: ["read"] });
    await manager.dispatch({ taskId: "T-MGR", worker: "w1", goal: "Work", acceptance: ["ok"] });
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "step 1" }],
        usage: { input: 20_000, output: 500 },
        timestamp: 5_000,
        stopReason: "toolUse",
      },
    } as never);
    await waitForMicrotasks();
    // Sidecar was throttled (60_000ms), so calling stopAll must flush it synchronously!
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    assert.equal(existsSync(mgrLivePath), true);
    const liveData = JSON.parse(readFileSync(mgrLivePath, "utf8")) as DelegationLiveState;
    assert.equal(liveData.workers.w1?.contextUsage?.usedTokens, 20_500);
    assert.equal(typeof liveData.workers.w1?.accumulatedWorkMs, "number");
    assert.equal(typeof liveData.workers.w1?.lastLlmReplyAt, "number");
    assert.equal(liveData.workers.w1?.status, "offline");
    void livePath;

    // Unbind also flushes sidecar synchronously even under 60_000ms throttle.
    const mgrStore2 = new DelegationStateStore(
      { appendEntry: () => {} } as unknown as ExtensionAPI,
      { sessionId: "mgr-sess-2", sessionFile: join(dir, "mgr-2.jsonl"), liveThrottleMs: 60_000 },
    );
    mgrStore2.setMode({ enabled: true, epoch: 1 });
    const mock2 = createMockRpcClient();
    const manager2 = createManager(mgrStore2, mock2.client);
    await manager2.bind({ name: "w2", cwd: dir, tools: ["read"] });
    mgrStore2.updateWorker("w2", {
      contextUsage: { usedTokens: 33_000, contextWindow: 100_000, percent: 33, updatedAt: 9_000 },
      accumulatedWorkMs: 8_888,
    });
    await manager2.unbind("w2", { mode: "discard" });
    const live2 = JSON.parse(readFileSync(deriveLiveTelemetryPath(join(dir, "mgr-2.jsonl"))!, "utf8")) as DelegationLiveState;
    assert.equal(live2.workers.w2?.contextUsage?.usedTokens, 33_000);
    assert.equal(live2.workers.w2?.status, "offline");
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Option 1A GC sync: deleteWorkerSessionFile, gcOrphanSessionFiles, and runDelegationGc clean .delegation-live.json and residual .tmp* files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-1a-gc-"));
  try {
    const group = sessionGroupDir(root, "main");
    mkdirSync(group, { recursive: true });

    // 1. deleteWorkerSessionFile deletes .jsonl, .branch-memory, .delegation-live.json, and .tmp*
    const directFile = join(group, "direct-w.jsonl");
    const directCompanion = join(group, "direct-w.branch-memory");
    const directLive = join(group, "direct-w.delegation-live.json");
    const directTmp1 = join(group, "direct-w.delegation-live.json.tmp.1234.abc");
    const directTmp2 = join(group, "direct-w.delegation-live.json.tmp.5678.def");
    writeFileSync(directFile, "", "utf8");
    mkdirSync(directCompanion, { recursive: true });
    writeFileSync(directLive, "{}", "utf8");
    writeFileSync(directTmp1, "{}", "utf8");
    writeFileSync(directTmp2, "{}", "utf8");

    assert.equal(await deleteWorkerSessionFile(root, "main", directFile), true);
    assert.equal(existsSync(directFile), false);
    assert.equal(existsSync(directCompanion), false);
    assert.equal(existsSync(directLive), false);
    assert.equal(existsSync(directTmp1), false);
    assert.equal(existsSync(directTmp2), false);

    // 2. gcOrphanSessionFiles sweeps both live/tmp alongside orphan .jsonl AND dangling orphan live/tmp without .jsonl,
    // while protecting kept workers and avoiding duplicate reporting in dryRun.
    const keepFile = join(group, "keep-w.jsonl");
    const keepLive = join(group, "keep-w.delegation-live.json");
    const keepTmp = join(group, "keep-w.delegation-live.json.tmp.111.aaa");

    const orphanJsonl = join(group, "orphan-w.jsonl");
    const orphanLive = join(group, "orphan-w.delegation-live.json");
    const orphanTmp = join(group, "orphan-w.delegation-live.json.tmp.222.bbb");

    const danglingLive = join(group, "dangling-w.delegation-live.json");
    const danglingTmp = join(group, "dangling-w.delegation-live.json.tmp.333.ccc");

    for (const f of [keepFile, keepLive, keepTmp, orphanJsonl, orphanLive, orphanTmp, danglingLive, danglingTmp]) {
      writeFileSync(f, "{}", "utf8");
    }

    const keepSet = new Set([keepFile]);
    const dry = await gcOrphanSessionFiles(root, "main", keepSet, true);
    assert.equal(new Set(dry).size, dry.length, "dryRun must not report duplicate paths");
    assert.equal(dry.includes(orphanJsonl), true);
    assert.equal(dry.includes(orphanLive), true);
    assert.equal(dry.includes(orphanTmp), true);
    assert.equal(dry.includes(danglingLive), true);
    assert.equal(dry.includes(danglingTmp), true);
    assert.equal(dry.includes(keepLive), false);
    assert.equal(dry.includes(keepTmp), false);

    const removed = await gcOrphanSessionFiles(root, "main", keepSet, false);
    assert.equal(removed.includes(orphanJsonl), true);
    assert.equal(removed.includes(orphanLive), true);
    assert.equal(removed.includes(orphanTmp), true);
    assert.equal(removed.includes(danglingLive), true);
    assert.equal(removed.includes(danglingTmp), true);

    assert.equal(existsSync(orphanJsonl), false);
    assert.equal(existsSync(orphanLive), false);
    assert.equal(existsSync(orphanTmp), false);
    assert.equal(existsSync(danglingLive), false);
    assert.equal(existsSync(danglingTmp), false);
    assert.equal(existsSync(keepFile), true);
    assert.equal(existsSync(keepLive), true);
    assert.equal(existsSync(keepTmp), true);

    // 3. End-to-end runDelegationGc sweeps discarded worker's live + tmp while preserving retained worker's live + tmp.
    const discFile = join(group, "disc-w.jsonl");
    const discLive = join(group, "disc-w.delegation-live.json");
    const discTmp = join(group, "disc-w.delegation-live.json.tmp.999.xyz");
    writeFileSync(discFile, "", "utf8");
    writeFileSync(discLive, "{}", "utf8");
    writeFileSync(discTmp, "{}", "utf8");

    const { store, context } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    store.setWorker("keep-w", makeWorker("keep-w", { status: "idle", lifecycle: "active", sessionFile: keepFile }));
    store.setWorker("disc-w", makeWorker("disc-w", { status: "offline", lifecycle: "discarded", offlineReason: "unbound", discardedAt: 10, sessionFile: discFile }));
    const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
    manager.setMainSession("main", join(root, "main.jsonl"));

    await runDelegationGc(context, manager, root, {});
    assert.equal(existsSync(discFile), false);
    assert.equal(existsSync(discLive), false);
    assert.equal(existsSync(discTmp), false);
    assert.equal(existsSync(keepFile), true);
    assert.equal(existsSync(keepLive), true);
    assert.equal(existsSync(keepTmp), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Option 1A legacy auto-slim on discarded capabilityBook/tools and unref() on coalescing/throttle timers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-1a-unref-legacy-"));
  try {
    // 1. Verify both structural coalescing timer and live telemetry throttle timer invoke .unref().
    const unrefCalls: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(fn, ms, ...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCalls.push(ms ?? 0);
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout;

    try {
      const store = new DelegationStateStore(
        { appendEntry: () => {} } as unknown as ExtensionAPI,
        {
          sessionId: "unref-sess",
          sessionFile: join(dir, "unref.jsonl"),
          structuralCoalesceMs: 200,
          liveThrottleMs: 1_000,
        },
      );
      store.setMode({ enabled: true, epoch: 1 }); // arms 200ms structural cooldown timer
      store.setWorker("w1", makeWorker("w1")); // leading live sidecar write
      store.updateWorker("w1", {
        contextUsage: { usedTokens: 1_000, contextWindow: 10_000, percent: 10, updatedAt: 100 },
      }); // arms 1000ms live throttle timer
      assert.ok(unrefCalls.includes(200), "structural cooldown timer must call unref()");
      assert.ok(
        unrefCalls.some((ms) => ms > 0 && ms <= 1_000),
        "live sidecar throttle timer must call unref()",
      );
      store.dispose();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    // 2. Legacy giant snapshot with discarded capabilityBook/tools and oversized goal/acceptance/constraints
    // auto-slims on next persist().
    const legacyEntry = {
      id: "legacy-disc",
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 5, updatedAt: 100 },
        workers: {
          "old-disc": makeWorker("old-disc", {
            status: "offline",
            lifecycle: "discarded",
            offlineReason: "unbound",
            discardedAt: 50,
            tools: ["read", "edit", "bash"],
            capabilityBook: makeCapabilityBook(),
          }),
        },
        tasks: {
          "T-LEGACY": makeTask("T-LEGACY", "SETTLED", {
            settledAt: 99,
            spec: {
              taskId: "T-LEGACY",
              worker: "old-disc",
              goal: `G_${"X".repeat(800)}`,
              scope: `S_${"Y".repeat(900)}`,
              acceptance: Array.from({ length: 18 }, (_, i) => `A${i}_${"Z".repeat(280)}`),
              constraints: Array.from({ length: 18 }, (_, i) => `C${i}_${"W".repeat(280)}`),
            },
          }),
        },
      },
    };
    const { store: legacyStore, appended, context } = createFakeStore([legacyEntry]);
    legacyStore.load(context);
    assert.equal(legacyStore.persist(), true);
    assert.equal(appended.length, 1);
    const slimmed = appended[0]!.data as PersistedDelegationState;
    assert.equal(slimmed.workers["old-disc"]!.capabilityBook, undefined);
    assert.equal((slimmed.workers["old-disc"] as { tools?: unknown }).tools, undefined);
    assert.ok(slimmed.tasks["T-LEGACY"]!.spec.goal.length <= SPEC_GOAL_MAX_LENGTH);
    assert.ok(slimmed.tasks["T-LEGACY"]!.spec.acceptance.length <= SPEC_ACCEPTANCE_MAX_ITEMS);
    assert.ok((slimmed.tasks["T-LEGACY"]!.spec.constraints?.length ?? 0) <= SPEC_CONSTRAINTS_MAX_ITEMS);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
