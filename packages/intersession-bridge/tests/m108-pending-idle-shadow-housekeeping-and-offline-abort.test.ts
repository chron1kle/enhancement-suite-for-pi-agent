import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIDGE_SPI_SYMBOL,
  BridgeSpiRegistry,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type BridgeHost,
  type SubwaveArchiveCandidate,
  type ManagedNodeSnapshot,
  type SelfPhysicalPruneEligibility,
} from "../src/spi.ts";
import type { TaskSpec, WorkerBinding } from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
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

function makeSpec(overrides: Partial<TaskSpec> & { taskId: string; worker: string; goal: string }): TaskSpec {
  return {
    acceptance: ["completed"],
    ...overrides,
  };
}

test("Track 1: BridgeSpiRegistry exposes read-only subwave/snapshot/prune-eligibility SPI with graceful degradation", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();

    // 1. Initial / fallback state when no host is mounted
    assert.deepEqual(registry.getSubwaveArchiveCandidates(), []);
    assert.equal(registry.getManagedNodeSnapshot("worker-1"), null);
    assert.deepEqual(registry.getSelfPhysicalPruneEligibility("worker-1"), {
      eligible: false,
      reason: "unavailable",
    });
    assert.deepEqual(registry.getBridgeActivityCapabilities(), {
      subwaveArchive: false,
      managedNodeSnapshot: false,
      selfPruneEligibility: false,
    });

    // 2. Register mock BridgeHost
    const mockCandidates: SubwaveArchiveCandidate[] = [
      {
        taskId: "task-1",
        worker: "w1",
        isTerminal: true,
        status: "SETTLED",
        subworkers: [],
      },
    ];
    const mockSnapshot: ManagedNodeSnapshot = {
      worker: "orch-1",
      canSpawn: true,
      pendingIdle: true,
      settledSubtasks: [],
    };
    const mockEligibility: SelfPhysicalPruneEligibility = {
      eligible: true,
      observedAt: 12345,
      stableSince: 10000,
    };

    let disposedHost = false;
    const mockHost: BridgeHost = {
      mountPolicy: () => {},
      dispose: () => {
        disposedHost = true;
      },
      getSubwaveArchiveCandidates: () => mockCandidates,
      getManagedNodeSnapshot: () => mockSnapshot,
      getSelfPhysicalPruneEligibility: () => mockEligibility,
      getBridgeActivityCapabilities: () => ({
        subwaveArchive: true,
        managedNodeSnapshot: true,
        selfPruneEligibility: true,
      }),
    };

    registry.registerBridgeHost(mockHost);
    assert.deepEqual(registry.getSubwaveArchiveCandidates(), mockCandidates);
    assert.deepEqual(registry.getManagedNodeSnapshot("orch-1"), mockSnapshot);
    assert.deepEqual(registry.getSelfPhysicalPruneEligibility("w1"), mockEligibility);
    assert.deepEqual(registry.getBridgeActivityCapabilities(), {
      subwaveArchive: true,
      managedNodeSnapshot: true,
      selfPruneEligibility: true,
    });

    // 3. Exception in host methods falls back cleanly
    const brokenHost: BridgeHost = {
      mountPolicy: () => {},
      dispose: () => {},
      getSubwaveArchiveCandidates: () => {
        throw new Error("fault");
      },
      getManagedNodeSnapshot: () => {
        throw new Error("fault");
      },
      getSelfPhysicalPruneEligibility: () => {
        throw new Error("fault");
      },
      getBridgeActivityCapabilities: () => {
        throw new Error("fault");
      },
    };
    registry.registerBridgeHost(brokenHost);
    assert.deepEqual(registry.getSubwaveArchiveCandidates(), []);
    assert.equal(registry.getManagedNodeSnapshot("orch-1"), null);
    assert.deepEqual(registry.getSelfPhysicalPruneEligibility("w1"), {
      eligible: false,
      reason: "unavailable",
    });
    assert.deepEqual(registry.getBridgeActivityCapabilities(), {
      subwaveArchive: false,
      managedNodeSnapshot: false,
      selfPruneEligibility: false,
    });

    // 4. Registry dispose clears host and teardown
    registry.dispose();
    assert.equal(disposedHost, true); // host was disposed on replacement
    assert.deepEqual(registry.getSubwaveArchiveCandidates(), []);
    assert.equal(registry.getManagedNodeSnapshot("orch-1"), null);
    assert.deepEqual(registry.getSelfPhysicalPruneEligibility("w1"), {
      eligible: false,
      reason: "unavailable",
    });
    assert.deepEqual(registry.getBridgeActivityCapabilities(), {
      subwaveArchive: false,
      managedNodeSnapshot: false,
      selfPruneEligibility: false,
    });
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("Track 1: duck-typed cross-Jiti foreign registry gets Track 1 methods attached", () => {
  resetBridgeSpiRegistry();
  try {
    const foreignRegistry: Record<string, unknown> = {
      registerBridgeHost: (host: BridgeHost) => {
        (foreignRegistry as any).activeHost = host;
      },
      getActiveHost: () => (foreignRegistry as any).activeHost,
      dispose: () => {
        (foreignRegistry as any).activeHost = undefined;
      },
    };
    (globalThis as Record<symbol, unknown>)[BRIDGE_SPI_SYMBOL] = foreignRegistry;

    const wrapped = getBridgeSpiRegistry();
    assert.equal(typeof (wrapped as any).getSubwaveArchiveCandidates, "function");
    assert.equal(typeof (wrapped as any).getManagedNodeSnapshot, "function");
    assert.equal(typeof (wrapped as any).getSelfPhysicalPruneEligibility, "function");
    assert.equal(typeof (wrapped as any).getBridgeActivityCapabilities, "function");

    assert.deepEqual(wrapped.getSubwaveArchiveCandidates(), []);
    assert.equal(wrapped.getManagedNodeSnapshot("worker"), null);
    assert.deepEqual(wrapped.getSelfPhysicalPruneEligibility("worker"), {
      eligible: false,
      reason: "unavailable",
    });
    assert.deepEqual(wrapped.getBridgeActivityCapabilities(), {
      subwaveArchive: false,
      managedNodeSnapshot: false,
      selfPruneEligibility: false,
    });

    wrapped.dispose();
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("Track 1 & Track 2b: WorkerManager implements BridgeHost Track 1 methods and canSpawn detection", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const topology = createSyntheticTopology();
  const manager = createManager(store, mockRpc.client, { topology });

  try {
    const caps = manager.getBridgeActivityCapabilities();
    assert.deepEqual(caps, {
      subwaveArchive: true,
      managedNodeSnapshot: true,
      selfPruneEligibility: true,
    });

    const now = Date.now();
    // Setup orchestrator node (canSpawn: true from policy) and leaf worker (canSpawn: false)
    store.setWorker(
      "orch",
      makeWorker("orch", {
        status: "pending_idle",
        profile: "orchestrator",
        backend: "pi-rpc",
        stateUpdatedAt: now,
        statusEnteredAt: now - 40_000,
      }),
    );
    store.setWorker(
      "leaf",
      makeWorker("leaf", {
        status: "pending_idle",
        profile: "worker",
        backend: "pi-rpc",
        parent: "orch",
        stateUpdatedAt: now,
        statusEnteredAt: now - 40_000,
      }),
    );

    // Parent task on orch
    store.setTask({
      taskId: "task-orch",
      worker: "orch",
      status: "DISPATCHED",
      workerState: "pending_idle",
      dispatchedAt: now - 50_000,
      stateUpdatedAt: now - 50_000,
      spec: makeSpec({ taskId: "task-orch", worker: "orch", goal: "orchestrator task" }),
    });
    // Settled child task on leaf
    store.setTask({
      taskId: "task-leaf-1",
      worker: "leaf",
      parentTaskId: "task-orch",
      status: "SETTLED",
      workerState: "idle",
      dispatchedAt: now - 30_000,
      settledAt: now - 10_000,
      stateUpdatedAt: now - 10_000,
      spec: makeSpec({ taskId: "task-leaf-1", worker: "leaf", parentTaskId: "task-orch", goal: "subtask 1" }),
    });

    // Verify getManagedNodeSnapshot for orch
    const orchSnapshot = manager.getManagedNodeSnapshot("orch");
    assert.ok(orchSnapshot);
    assert.equal(orchSnapshot.worker, "orch");
    assert.equal(orchSnapshot.canSpawn, true); // from orchestrator profile canSpawnChildren
    assert.equal(orchSnapshot.pendingIdle, true);
    assert.equal(orchSnapshot.settledSubtasks.length, 1);
    assert.equal(orchSnapshot.settledSubtasks[0].taskId, "task-leaf-1");
    assert.equal(orchSnapshot.settledSubtasks[0].worker, "leaf");

    // Verify leaf node snapshot (cannot spawn)
    const leafSnapshot = manager.getManagedNodeSnapshot("leaf");
    assert.ok(leafSnapshot);
    assert.equal(leafSnapshot.canSpawn, false);
    assert.equal(leafSnapshot.settledSubtasks.length, 0);

    // Verify getSubwaveArchiveCandidates
    const candidates = manager.getSubwaveArchiveCandidates({ parentTaskId: "task-orch" });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].taskId, "task-leaf-1");
    assert.equal(candidates[0].parentTaskId, "task-orch");
  } finally {
    manager.dispose();
  }
});

test("Track 2b: getSelfPhysicalPruneEligibility comprehensive guard evaluation", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const manager = createManager(store, mockRpc.client, {
    selfPhysicalPruneStableMs: 10_000,
  });

  try {
    const now = Date.now();
    (manager as any).adapters.set("w1", mockRpc.client);
    store.setWorker(
      "w1",
      makeWorker("w1", {
        status: "waiting_llm",
        profile: "worker",
        backend: "pi-rpc",
        stateUpdatedAt: now,
        statusEnteredAt: now,
      }),
    );

    // 1. Not in pending_idle
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "not_stable_pending_idle");

    // 2. In pending_idle but not yet passed stable window
    store.updateWorker("w1", {
      status: "pending_idle",
      statusEnteredAt: now - 2_000,
    });
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "not_stable_pending_idle");
    // With ignoreStableWindow
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1", { ignoreStableWindow: true }).eligible, true);

    // 3. Passed stable window
    const currentNow = Date.now();
    store.updateWorker("w1", {
      statusEnteredAt: currentNow - 15_000,
    });
    const eligibility = manager.getSelfPhysicalPruneEligibility("w1");
    assert.equal(eligibility.eligible, true);

    // 4. Frozen / paused
    (manager as any).stwController = { isPaused: () => true };
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "frozen");
    (manager as any).stwController = undefined;

    // 5. Streaming (active RPC turn)
    store.updateWorker("w1", { status: "waiting_llm" });
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "not_stable_pending_idle");
    store.updateWorker("w1", { status: "pending_idle" });

    // 6. In-flight operation (physicalPruneInFlight or rotationInFlight)
    (manager as any).physicalPruneInFlight.set("w1", Promise.resolve());
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "in_flight_operation");
    (manager as any).physicalPruneInFlight.delete("w1");

    // 7. Active non-detach background jobs
    (manager as any).activeBgJobsByWorker.set("w1", [
      { id: "job-1", detach: false, status: "running" },
    ]);
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "active_bg");
    (manager as any).activeBgJobsByWorker.delete("w1");

    // 8. Pending asks or tool calls
    (manager as any).pendingAsks.set("ask-1", {
      requestId: "ask-1",
      worker: "w1",
      question: "confirm?",
    });
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "waiting_ask");
    (manager as any).pendingAsks.delete("ask-1");

    // 9. Housekeeping in flight
    (manager as any).housekeepingWorkers.set("w1", { shadow: true, clearTimer: () => {} });
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "housekeeping");
    (manager as any).housekeepingWorkers.delete("w1");

    // 10. Pending memos not flushed
    (manager as any).pendingMemosByWorker.set("w1", ["memo note"]);
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").reason, "pending_memos");
    (manager as any).pendingMemosByWorker.delete("w1");

    // Return to fully eligible
    store.updateWorker("w1", { statusEnteredAt: Date.now() - 15_000 });
    assert.equal(manager.getSelfPhysicalPruneEligibility("w1").eligible, true);
  } finally {
    manager.dispose();
  }
});

test("Track 2b: mailbox buffering during physicalPruneInFlight prevents loss and preserves FIFO notice delivery", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const topology = createSyntheticTopology();
  const noticesDelivered: Array<{ parent: string; text: string; kind: string }> = [];

  const manager = createManager(store, mockRpc.client, {
    topology,
    onParentNotice: async (parent, text, kind) => {
      noticesDelivered.push({ parent, text, kind });
      return true;
    },
  });

  try {
    const now = Date.now();
    store.setWorker(
      "parent-node",
      makeWorker("parent-node", {
        status: "pending_idle",
        profile: "orchestrator",
        backend: "pi-rpc",
        stateUpdatedAt: now,
      }),
    );
    store.setWorker(
      "child-node",
      makeWorker("child-node", {
        status: "waiting_llm",
        profile: "worker",
        backend: "pi-rpc",
        parent: "parent-node",
        stateUpdatedAt: now,
      }),
    );

    // Mock parent adapter
    (manager as any).adapters.set("parent-node", {
      switchSession: async () => ({ cancelled: false }),
      prompt: async () => "started",
    });

    // 1. Mark parent in physicalPruneInFlight
    let resolvePrune: () => void;
    const prunePromise = new Promise<void>((resolve) => {
      resolvePrune = resolve;
    });
    (manager as any).physicalPruneInFlight.set("parent-node", prunePromise);

    // 2. Child emits multiple notices (e.g. ask, settled)
    await manager.notifyParent("child-node", "Notice 1: ask_user", "ask");
    await manager.notifyParent("child-node", "Notice 2: turn_settled", "settled");

    // Notices should NOT be delivered yet; they must be buffered in FIFO order
    assert.equal(noticesDelivered.length, 0);
    const buffered = (manager as any).deferredParentNoticesByWorker.get("parent-node");
    assert.ok(buffered);
    assert.equal(buffered.length, 2);
    assert.equal(buffered[0].text, "Notice 1: ask_user");
    assert.equal(buffered[1].text, "Notice 2: turn_settled");

    // 3. End prune and flush deferred notices
    (manager as any).physicalPruneInFlight.delete("parent-node");
    resolvePrune!();
    (manager as any).flushDeferredParentNotices("parent-node");

    await waitForMicrotasks();
    // Allow async drain loop to process
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(noticesDelivered.length, 2);
    assert.equal(noticesDelivered[0].text, "Notice 1: ask_user");
    assert.equal(noticesDelivered[0].kind, "ask");
    assert.equal(noticesDelivered[1].text, "Notice 2: turn_settled");
    assert.equal(noticesDelivered[1].kind, "settled");
  } finally {
    manager.dispose();
  }
});

test("Track 3: high-water automatic shadow housekeeping on canSpawn pending_idle node with zero-echo suppression", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const topology = createSyntheticTopology();
  const settledReportsToRoot: string[] = [];

  const manager = createManager(store, mockRpc.client, {
    topology,
    shadowHousekeepingCtxThreshold: 180_000,
    shadowHousekeepingSubtaskThreshold: 3,
    shadowHousekeepingCooldownMs: 10_000,
    onParentNotice: async (parent, text, kind) => {
      if (kind === "settled") settledReportsToRoot.push(text);
      return true;
    },
  });

  try {
    const now = Date.now();
    // Setup orchestrator node in pending_idle owning an active task
    store.setWorker(
      "orch",
      makeWorker("orch", {
        status: "pending_idle",
        profile: "orchestrator",
        backend: "pi-rpc",
        parent: "proxy",
        stateUpdatedAt: now,
        statusEnteredAt: now - 35_000,
        contextUsage: {
          usedTokens: 185_000,
          contextWindow: 200_000,
          percent: 92.5,
          updatedAt: now,
        },
      }),
    );
    store.setWorker(
      "subworker-1",
      makeWorker("subworker-1", {
        status: "pending_idle",
        profile: "worker",
        backend: "pi-rpc",
        parent: "orch",
        stateUpdatedAt: now,
      }),
    );

    // Parent task on orch
    store.setTask({
      taskId: "task-orch-active",
      worker: "orch",
      status: "DISPATCHED",
      workerState: "pending_idle",
      dispatchedAt: now - 50_000,
      stateUpdatedAt: now - 50_000,
      spec: makeSpec({ taskId: "task-orch-active", worker: "orch", goal: "root orch goal" }),
    });
    // Open child task on subworker-1 keeping orch in pending_idle
    store.setTask({
      taskId: "task-sub-active",
      worker: "subworker-1",
      parentTaskId: "task-orch-active",
      status: "DISPATCHED",
      workerState: "waiting_llm",
      dispatchedAt: now - 10_000,
      stateUpdatedAt: now - 10_000,
      spec: makeSpec({ taskId: "task-sub-active", worker: "subworker-1", goal: "sub goal" }),
    });

    let shadowPromptTriggered = false;
    let shadowPromptText = "";
    (manager as any).adapters.set("orch", {
      prompt: async (text: string) => {
        shadowPromptTriggered = true;
        shadowPromptText = text;
        return "started";
      },
    });

    // Verify shouldRemainPendingIdle is true
    assert.equal(manager.shouldRemainPendingIdle("orch"), true);

    // Call maybeStartShadowHousekeeping
    (manager as any).maybeStartShadowHousekeeping("orch");
    await waitForMicrotasks();

    assert.equal(shadowPromptTriggered, true);
    assert.ok(shadowPromptText.includes("[Housekeeping Shadow Turn]"));

    // Check that orch is tracked in housekeepingWorkers with shadow: true
    const hkState = (manager as any).housekeepingWorkers.get("orch");
    assert.ok(hkState);
    assert.equal(hkState.shadow, true);

    // Anti-echo: notifyParent with kind="settled" while shadow: true is suppressed
    const suppressed = await manager.notifyParent("orch", "Task #task-orch-active SETTLED", "settled");
    assert.equal(suppressed, true); // Handled by suppression branch
    assert.equal(settledReportsToRoot.length, 0); // Never leaked to root / parent!
  } finally {
    manager.dispose();
  }
});

test("Track 4: task_abort directly settles offline node tasks without calling adapter", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];

  const manager = createManager(store, mockRpc.client, {
    onParentNotice: async (parent, text, kind) => {
      parentNotices.push({ parent, text, kind });
      return true;
    },
  });

  try {
    const now = Date.now();
    // Parent orchestrator
    store.setWorker(
      "parent-orch",
      makeWorker("parent-orch", {
        status: "pending_idle",
        profile: "orchestrator",
        backend: "pi-rpc",
        parent: "proxy",
        stateUpdatedAt: now,
      }),
    );
    // Offline child worker with no adapter attached
    store.setWorker(
      "offline-child",
      makeWorker("offline-child", {
        status: "offline",
        lifecycle: "suspended",
        profile: "worker",
        backend: "pi-rpc",
        parent: "parent-orch",
        stateUpdatedAt: now,
      }),
    );

    // Parent task
    store.setTask({
      taskId: "task-parent",
      worker: "parent-orch",
      status: "DISPATCHED",
      workerState: "pending_idle",
      dispatchedAt: now - 30_000,
      stateUpdatedAt: now - 30_000,
      spec: makeSpec({ taskId: "task-parent", worker: "parent-orch", goal: "parent goal" }),
    });
    // Lingering non-terminal task on the offline child
    store.setTask({
      taskId: "task-offline-child",
      worker: "offline-child",
      parentTaskId: "task-parent",
      status: "DISPATCHED",
      workerState: "waiting_llm",
      dispatchedAt: now - 20_000,
      stateUpdatedAt: now - 20_000,
      spec: makeSpec({ taskId: "task-offline-child", worker: "offline-child", parentTaskId: "task-parent", goal: "child goal" }),
    });

    (manager as any).activeTaskByWorker.set("offline-child", "task-offline-child");
    (manager as any).activeTaskByWorker.set("parent-orch", "task-parent");

    // Parent has adapter
    (manager as any).adapters.set("parent-orch", {
      prompt: async () => "started",
    });

    // Execute task_abort on the offline child task - must NOT throw "No active adapter for offline-child"
    await manager.abort("task-offline-child", { reason: "test offline abort" });

    // Verify task status converged to ABORTED
    const abortedTask = store.getTask("task-offline-child");
    assert.ok(abortedTask);
    assert.equal(abortedTask.status, "ABORTED");
    assert.equal(abortedTask.workerState, "offline");
    assert.equal(abortedTask.lastError, "test offline abort");
    assert.equal((manager as any).activeTaskByWorker.has("offline-child"), false);

    // Verify parent was notified
    assert.ok(
      parentNotices.some(
        (n) => n.parent === "parent-orch" && n.text.includes("[Subworker Aborted]") && n.kind === "abort",
      ),
    );

    // Verify parent pending_idle auto-reconciled since child task is now terminal!
    const updatedParentWorker = store.getWorker("parent-orch");
    assert.ok(updatedParentWorker);
    assert.equal(updatedParentWorker.status, "idle");
    const updatedParentTask = store.getTask("task-parent");
    assert.ok(updatedParentTask);
    assert.equal(updatedParentTask.status, "SETTLED");
  } finally {
    manager.dispose();
  }
});

test("Track 4: worker_unbind(mode='suspend') preserves non-terminal task until task_abort directly reconciles and unlocks parent pending_idle", async () => {
  const { store } = createFakeStore();
  const mockRpc = createMockRpcClient();
  const topology = createSyntheticTopology();

  const manager = createManager(store, mockRpc.client, { topology });

  try {
    const now = Date.now();
    // Parent orchestrator
    store.setWorker(
      "parent-orch",
      makeWorker("parent-orch", {
        status: "pending_idle",
        profile: "orchestrator",
        backend: "pi-rpc",
        parent: "proxy",
        stateUpdatedAt: now,
      }),
    );
    // Active child worker
    store.setWorker(
      "child-worker",
      makeWorker("child-worker", {
        status: "waiting_llm",
        profile: "worker",
        backend: "pi-rpc",
        parent: "parent-orch",
        sessionFile: "D:/tmp/child.jsonl",
        stateUpdatedAt: now,
      }),
    );

    // Parent task
    store.setTask({
      taskId: "task-parent",
      worker: "parent-orch",
      status: "DISPATCHED",
      workerState: "pending_idle",
      dispatchedAt: now - 30_000,
      stateUpdatedAt: now - 30_000,
      spec: makeSpec({ taskId: "task-parent", worker: "parent-orch", goal: "parent goal" }),
    });
    // Child task
    store.setTask({
      taskId: "task-child",
      worker: "child-worker",
      parentTaskId: "task-parent",
      status: "DISPATCHED",
      workerState: "waiting_llm",
      dispatchedAt: now - 20_000,
      stateUpdatedAt: now - 20_000,
      spec: makeSpec({ taskId: "task-child", worker: "child-worker", parentTaskId: "task-parent", goal: "child goal" }),
    });

    (manager as any).activeTaskByWorker.set("child-worker", "task-child");
    (manager as any).activeTaskByWorker.set("parent-orch", "task-parent");

    // Mock child adapter stop
    (manager as any).adapters.set("child-worker", {
      stop: async () => {},
      abort: async () => {},
    });

    // Suspend child-worker via unbind
    await manager.unbind("child-worker", { mode: "suspend" });

    // Two-phase lifecycle contract: suspend retains non-terminal task state
    const childWorker = store.getWorker("child-worker");
    assert.ok(childWorker);
    assert.equal(childWorker.status, "offline");
    assert.equal(childWorker.lifecycle, "suspended");
    const childTaskBeforeAbort = store.getTask("task-child");
    assert.ok(childTaskBeforeAbort);
    assert.equal(childTaskBeforeAbort.status, "DISPATCHED");
    assert.equal(store.getWorker("parent-orch")?.status, "pending_idle");

    // Next step in two-phase lifecycle: explicit task_abort directly settles the offline child task
    await manager.abort("task-child", { reason: "cleanup after suspend" });

    // Child task must be reconciled to ABORTED
    const childTask = store.getTask("task-child");
    assert.ok(childTask);
    assert.equal(childTask.status, "ABORTED");
    assert.equal(childTask.lastError, "cleanup after suspend");
    assert.equal((manager as any).activeTaskByWorker.has("child-worker"), false);

    // Parent node should have converged out of pending_idle
    const parent = store.getWorker("parent-orch");
    assert.ok(parent);
    assert.equal(parent.status, "idle");
    const parentTask = store.getTask("task-parent");
    assert.ok(parentTask);
    assert.equal(parentTask.status, "SETTLED");
  } finally {
    manager.dispose();
  }
});
