import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiRpcAdapter, type WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore, DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE } from "../src/state.ts";
import { setActivePauseClock, StwPauseController } from "../src/stw-pause.ts";
import { classifyResumeEligibility, isIdleTimeoutSuspended } from "../src/topology.ts";
import type { TopologyPolicySpec } from "../src/spi.ts";
import type { WorkerBinding } from "../src/types.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function readLedger(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function makeWorker(name: string, patch: Partial<WorkerBinding> = {}): WorkerBinding {
  const base: WorkerBinding = {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    lifecycle: "active",
    children: [],
    boundAt: 1,
    lastSeen: 1,
    stateUpdatedAt: 1,
  };
  Object.assign(base, patch);
  return base;
}

interface Harness {
  dir: string;
  store: DelegationStateStore;
  ledgerFile: string;
  manager: WorkerManager;
  clients: Map<string, MockClient>;
  bindCalls: () => number;
  dispose: () => void;
}

async function createHarness(opts: {
  leafIdleSuspendMs?: number | false;
  maxTotalWorkers?: number;
  topology?: TopologyPolicySpec;
  autoBind?: boolean;
  createAdapter?: (defaultFactory: (name: string) => WorkerRuntimeAdapter, name: string) => WorkerRuntimeAdapter;
} = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "m1033-"));
  const ledgerFile = join(dir, "ledger.jsonl");
  const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerFile);
  store.setMode({ enabled: true, epoch: 1 });
  const clients = new Map<string, MockClient>();
  let bindCalls = 0;

  const getClient = (name: string): MockClient => {
    let client = clients.get(name);
    if (!client) {
      client = createMockRpcClient();
      const sessionFile = join(dir, `${name}.jsonl`);
      writeFileSync(sessionFile, "", "utf8");
      client.setState({ sessionFile });
      (client.client as { switchSession?: (p: string) => Promise<{ cancelled: boolean }> }).switchSession =
        async () => ({ cancelled: false });
      clients.set(name, client);
    }
    return client;
  };

  const manager = createManager(store, getClient("root").client, {
    ...(opts.leafIdleSuspendMs === false ? {} : { leafIdleSuspendMs: opts.leafIdleSuspendMs ?? 60 }),
    ...(opts.maxTotalWorkers !== undefined ? { maxTotalWorkers: opts.maxTotalWorkers } : {}),
    topology:
      opts.topology ??
      createSyntheticTopology({
        allowRootLeafWorkers: true,
        ...(opts.maxTotalWorkers !== undefined ? { maxTotalWorkers: opts.maxTotalWorkers } : {}),
      }),
    sessionsRoot: join(dir, "sessions"),
    createAdapter: (_options, name) => {
      bindCalls += 1;
      const defaultFactory = (workerName: string) => createPiRpcAdapter(getClient(workerName).client);
      return opts.createAdapter ? opts.createAdapter(defaultFactory, name) : defaultFactory(name);
    },
    physicalPruneRunner: async () => ({ ok: true, prunedEntries: 1 }),
  });

  if (opts.autoBind !== false) {
    await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator" });
    await manager.bind({ name: "leaf", cwd: dir, parent: "orch", profile: "worker" });
  }

  return {
    dir,
    store,
    ledgerFile,
    manager,
    clients,
    bindCalls: () => bindCalls,
    dispose: () => {
      setActivePauseClock(undefined);
      manager.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("M1033-1: kernel default active slot quota is 24 and leafIdleSuspendMs defaults to 180000 (<=0 disables)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m1033-slot-"));
  const store = new DelegationStateStore({ appendEntry: () => {} } as never, join(dir, "ledger.jsonl"));
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read"],
    allowedWorkerTools: ["read"],
    createClient: () => mock.client,
  });
  assert.equal(manager.getTopologyLimits().maxTotalWorkers, 24, "WorkerManager constructor default must be 24");
  assert.equal(
    (manager as unknown as { leafIdleSuspendMs: number }).leafIdleSuspendMs,
    180000,
    "leafIdleSuspendMs default must be 180000ms (3m)",
  );
  manager.dispose();
  rmSync(dir, { recursive: true, force: true });

  for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
    const raw = new WorkerManager(store, {
      profileDir: "D:/tmp",
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      createClient: () => mock.client,
      leafIdleSuspendMs: invalid,
    });
    assert.equal(
      (raw as unknown as { leafIdleSuspendMs: number }).leafIdleSuspendMs,
      0,
      `leafIdleSuspendMs=${String(invalid)} must disable idle auto-suspend`,
    );
    raw.dispose();
  }
  const disabled = await createHarness({ leafIdleSuspendMs: 0 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(disabled.store.getWorker("leaf")?.status, "idle");
    assert.equal(disabled.store.getWorker("leaf")?.suspendReason, undefined);
  } finally {
    disabled.dispose();
  }

  // 24 active slots allowed, 25th rejected by quota guard.
  const quota = await createHarness({ maxTotalWorkers: 24, leafIdleSuspendMs: false, autoBind: false });
  try {
    await quota.manager.bind({ name: "orch", cwd: quota.dir, profile: "orchestrator" });
    for (let i = 1; i <= 23; i += 1) {
      await quota.manager.bind({ name: `leaf-${i}`, cwd: quota.dir, parent: "orch", profile: "worker" });
    }
    assert.equal(quota.store.listWorkers().filter((w) => w.status !== "offline").length, 24);
    await assert.rejects(
      () => quota.manager.bind({ name: "leaf-24", cwd: quota.dir, parent: "orch", profile: "worker" }),
      /Total worker limit reached \(24\)/,
    );
  } finally {
    quota.dispose();
  }
});

test("M1033-2: short-timeout pure complete idle auto-suspends non-resident leaves with idle_timeout and ledger event", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 60 });
  try {
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
    const leaf = h.store.getWorker("leaf")!;
    assert.equal(leaf.status, "offline");
    assert.equal(leaf.lifecycle, "suspended");
    assert.equal(leaf.offlineReason, "suspended");
    assert.equal(leaf.suspendReason, "idle_timeout");
    assert.equal(isIdleTimeoutSuspended(leaf), true);
    // M10.5b Track 1: non-resident parents also auto-suspend once the subtree is quiet.
    await waitUntil(() => h.store.getWorker("orch")?.suspendReason === "idle_timeout");
    assert.equal(h.store.getWorker("orch")?.status, "offline");
    await waitUntil(
      () =>
        readLedger(h.ledgerFile).some(
          (entry) => entry.event === "worker_suspended" && entry.suspendReason === "idle_timeout",
        ),
    );
    assert.ok(
      readLedger(h.ledgerFile).some(
        (entry) => entry.event === "worker_suspended" && entry.suspendReason === "idle_timeout",
      ),
      "ledger must record worker_suspended with idle_timeout",
    );
  } finally {
    h.dispose();
  }
});

test("M1033-3: /freeze PauseAwareTimer freezes leaf idle timer on logical clock and resumes on unfreeze", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 120 });
  const groupDir = join(h.dir, "stw");
  const host = new StwPauseController({
    sessionGroupDir: groupDir,
    isWriter: true,
    actor: "m1033-root",
    staggerMs: 1000,
  });
  setActivePauseClock(host);
  h.manager.setStwController(host);
  try {
    host.setPaused(true, { staggerMs: 1000 });
    h.manager.onPauseStateChanged(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(h.store.getWorker("leaf")?.status, "idle", "frozen logical clock must not expire idle timer");
    assert.equal(h.store.getWorker("leaf")?.suspendReason, undefined);

    host.setPaused(false, { staggerMs: 1000 });
    h.manager.onPauseStateChanged(false);
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
  } finally {
    host.dispose();
    h.dispose();
  }
});

test("M1033-4: all busy / resident / control-plane / housekeeping / queued / pending_idle / ask / bg / prune exemptions hold", async () => {
  const customTopology = createSyntheticTopology({ allowRootLeafWorkers: true });
  customTopology.profiles["resident-seat"] = {
    id: "resident-seat",
    description: "Resident observer",
    tools: ["read"],
    resident: true,
    canSpawnChildren: false,
    controlPlane: false,
  };
  customTopology.profiles["control-seat"] = {
    id: "control-seat",
    description: "Control plane leaf",
    tools: ["read", "task_status"],
    canSpawnChildren: false,
    controlPlane: true,
  };
  customTopology.profiles.orchestrator.allowedChildProfiles = [
    ...(customTopology.profiles.orchestrator.allowedChildProfiles ?? []),
    "resident-seat",
    "control-seat",
  ];
  const h = await createHarness({ leafIdleSuspendMs: 50, topology: customTopology, autoBind: false });
  try {
    await h.manager.bind({ name: "orch", cwd: h.dir, profile: "orchestrator" });
    await h.manager.bind({ name: "resident", cwd: h.dir, parent: "orch", profile: "resident-seat" });
    await h.manager.bind({ name: "control", cwd: h.dir, parent: "orch", profile: "control-seat" });
    await h.manager.bind({ name: "leaf", cwd: h.dir, parent: "orch", profile: "worker" });

    const internal = h.manager as unknown as {
      housekeepingWorkers: Map<string, unknown>;
      housekeepingGateByWorker: Map<string, unknown>;
      queuedTaskByWorker: Map<string, unknown>;
      pendingModelOpByWorker: Map<string, unknown>;
      inPlaceRetryTimers: Map<string, unknown>;
      detourProbeTimers: Map<string, unknown>;
      deferredErrorByWorker: Map<string, unknown>;
      pendingPhysicalPrune: Set<string>;
      physicalPruneInFlight: Map<string, unknown>;
      rotationInFlight: Map<string, unknown>;
      activeBgJobsByWorker: Map<string, unknown>;
      settleInFlightByWorker: Map<string, Promise<void>>;
      quotaHaltedByWorker: Map<string, unknown>;
      inFlightDelivery: Set<string>;
      syncLeafIdleSuspendTimer: (name: string) => void;
    };

    const setExempt = (key: keyof typeof internal, value: unknown) => {
      const target = internal[key] as Map<string, unknown> | Set<string>;
      if (target instanceof Set) target.add("leaf");
      else target.set("leaf", value);
      internal.syncLeafIdleSuspendTimer("leaf");
    };
    const clearExempt = (key: keyof typeof internal) => {
      const target = internal[key] as Map<string, unknown> | Set<string>;
      if (target instanceof Set) target.delete("leaf");
      else target.delete("leaf");
    };

    const assertProtected = async (
      label: string,
      seed?: () => void,
      cleanup?: () => void,
      expectedStatus = "idle",
    ) => {
      seed?.();
      internal.syncLeafIdleSuspendTimer("leaf");
      await new Promise((resolve) => setTimeout(resolve, 130));
      assert.equal(
        h.store.getWorker("leaf")?.status,
        expectedStatus,
        `${label} must exempt idle auto-suspend`,
      );
      assert.equal(h.store.getWorker("leaf")?.suspendReason, undefined, `${label} must not set idle_timeout`);
      cleanup?.();
      internal.syncLeafIdleSuspendTimer("leaf");
    };

    // Policy capability exemptions: only resident:true is exempt from idle auto-suspend;
    // non-resident controlPlane and orchestrator profiles suspend once completely quiet.
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(h.store.getWorker("resident")?.status, "idle", "resident profile must exempt idle auto-suspend");
    assert.equal(h.store.getWorker("resident")?.suspendReason, undefined);
    assert.equal(h.store.getWorker("control")?.suspendReason, "idle_timeout", "non-resident controlPlane suspends when idle");
    assert.equal(h.store.getWorker("leaf")?.suspendReason, "idle_timeout");
    await h.manager.bind({ name: "leaf", cwd: h.dir, parent: "orch", profile: "worker" });

    // Housekeeping / gate / queued task / pending model op / retry / probe / deferred error / delivery / settle / quota.
    for (const key of [
      "housekeepingWorkers",
      "housekeepingGateByWorker",
      "queuedTaskByWorker",
      "pendingModelOpByWorker",
      "inPlaceRetryTimers",
      "detourProbeTimers",
      "deferredErrorByWorker",
      "physicalPruneInFlight",
      "rotationInFlight",
      "activeBgJobsByWorker",
      "quotaHaltedByWorker",
    ] as const) {
      const seed = () =>
        setExempt(
          key,
          key === "activeBgJobsByWorker"
            ? [{ jobId: "job-1", status: "running", detach: false, command: "npm test", requestedAt: 1 }]
            : {},
        );
      const cleanup = () => clearExempt(key);
      await assertProtected(`in-flight ${key}`, seed, cleanup);
    }
    for (const key of ["pendingPhysicalPrune", "inFlightDelivery"] as const) {
      await assertProtected(`in-flight ${key}`, () => setExempt(key, undefined), () => clearExempt(key));
    }
    await assertProtected(
      "in-flight settleInFlightByWorker",
      () => setExempt("settleInFlightByWorker", Promise.resolve()),
      () => clearExempt("settleInFlightByWorker"),
    );

    // pending_idle / waiting_ask_tool / non-detach active bg_run.
    for (const status of ["pending_idle", "waiting_ask_tool"] as const) {
      await assertProtected(
        `status ${status}`,
        () => h.store.updateWorker("leaf", { status }),
        () => h.store.updateWorker("leaf", { status: "idle" }),
        status,
      );
    }
    await assertProtected(
      "non-detach active bg_run",
      () =>
        setExempt("activeBgJobsByWorker", [
          { jobId: "job-1", status: "running", detach: false, command: "npm test", requestedAt: 1 },
        ]),
      () => clearExempt("activeBgJobsByWorker"),
    );
    // Reverse: detach:true background jobs must NOT exempt idle_timeout.
    setExempt("activeBgJobsByWorker", [
      { jobId: "job-detached", status: "running", detach: true, command: "npm run dev", requestedAt: 1 },
    ]);
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
    clearExempt("activeBgJobsByWorker");
    await h.manager.bind({ name: "leaf", cwd: h.dir, parent: "orch", profile: "worker" });

    // Live adapter state exemption (streaming / compacting / pending messages).
    const leafClient = h.clients.get("leaf")!;
    for (const patch of [
      { isStreaming: true },
      { isCompacting: true },
      { pendingMessageCount: 1 },
    ]) {
      leafClient.setState(patch);
      await assertProtected(`rpc state ${JSON.stringify(patch)}`);
      leafClient.setState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
    }

    // Once every exemption clears, idle timeout resumes normally.
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
  } finally {
    h.dispose();
  }
});

test("M1033-5: dispose / stopWorker / removeWorkersForGc cancel all idle timers with no late suspension", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 60 });
  try {
    const internal = h.manager as unknown as { leafIdleSuspendTimers: Map<string, unknown> };
    assert.equal(internal.leafIdleSuspendTimers.has("leaf"), true);
    h.manager.dispose();
    assert.equal(internal.leafIdleSuspendTimers.size, 0, "dispose must cancel all timers");
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(h.store.getWorker("leaf")?.suspendReason, undefined, "no late suspension after dispose");
  } finally {
    h.dispose();
  }

  const h2 = await createHarness({ leafIdleSuspendMs: 60 });
  try {
    const internal = h2.manager as unknown as { leafIdleSuspendTimers: Map<string, unknown> };
    await h2.manager.unbind("leaf", { mode: "suspend" });
    assert.equal(internal.leafIdleSuspendTimers.has("leaf"), false, "stopWorker must cancel timer");
    await h2.manager.bind({ name: "leaf", cwd: h2.dir, parent: "orch", profile: "worker" });
    await h2.manager.removeWorkersForGc(["leaf"]);
    assert.equal(internal.leafIdleSuspendTimers.has("leaf"), false, "GC must cancel timer");
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(h2.store.getWorker("leaf"), undefined);
  } finally {
    h2.dispose();
  }
});

test("M1033-6: load / stopAll / classifyResumeEligibility / ensureResidentWorkers preserve idle_timeout and never auto-resume it", async () => {
  // 1. state.load() must preserve idle_timeout instead of scrubbing it.
  const dir = mkdtempSync(join(tmpdir(), "m1033-load-"));
  const storedWorker = makeWorker("leaf-idle", {
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "idle_timeout",
    sessionFile: join(dir, "leaf-idle.jsonl"),
  });
  const branch = [
    { type: "custom", customType: STATE_ENTRY_TYPE, data: { workers: { "leaf-idle": storedWorker }, tasks: {}, mode: { enabled: true } } },
  ];
  const loaded = new DelegationStateStore({ appendEntry: () => {} } as never, join(dir, "ledger.jsonl"));
  loaded.load({ sessionManager: { getBranch: () => branch } } as unknown as ExtensionContext);
  assert.equal(loaded.getWorker("leaf-idle")?.suspendReason, "idle_timeout", "load must not scrub idle_timeout");

  // 2. classifyResumeEligibility puts idle_timeout into idleSuspended (separate from blocked), never eligible/archived.
  const classified = classifyResumeEligibility(loaded.listWorkers(), {
    limits: { maxTotalWorkers: 24 },
    allowRootLeafWorkers: true,
    topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
  });
  assert.deepEqual(classified.eligible.map((w) => w.name), []);
  assert.deepEqual(classified.archived.map((w) => w.name), []);
  assert.deepEqual(classified.idleSuspended?.map((w) => w.name), ["leaf-idle"]);

  // 3. stopAll({ suspendForResume: true }) must not overwrite idle_timeout with lifecycle.
  const h = await createHarness({ leafIdleSuspendMs: 50 });
  try {
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
    await h.manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    assert.equal(h.store.getWorker("leaf")?.suspendReason, "idle_timeout", "stopAll must preserve idle_timeout");
    // Non-resident orchestrator is also eligible for idle_timeout and preserves it across stopAll.
    assert.equal(h.store.getWorker("orch")?.suspendReason, "idle_timeout");
    const afterStopAll = classifyResumeEligibility(h.store.listWorkers(), {
      limits: h.manager.getTopologyLimits(),
      allowRootLeafWorkers: true,
      topology: h.manager.getTopology(),
    });
    assert.deepEqual(
      new Set(afterStopAll.idleSuspended?.map((w) => w.name)),
      new Set(["leaf", "orch"]),
    );

    // ensureResidentWorkers must defensively skip idle_timeout nodes.
    const custom = createSyntheticTopology({ allowRootLeafWorkers: true });
    custom.profiles["resident-leaf"] = {
      id: "resident-leaf",
      description: "Resident",
      tools: ["read"],
      resident: true,
      residentDefaultName: "leaf",
    };
    h.manager.applyPolicy({
      id: "test-policy",
      commandName: "delegation",
      profileDir: h.dir,
      topology: custom,
    });
    const ensured = await h.manager.ensureResidentWorkers({ cwd: h.dir });
    assert.deepEqual(ensured.skipped, ["leaf"], "ensureResidentWorkers must skip idle_timeout");
    assert.equal(h.store.getWorker("leaf")?.status, "offline");
  } finally {
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1033-7: dispatch() transparently single-flight wakes idle_timeout on original .jsonl, reuses quota and keeps durable task flow", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 50 });
  try {
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
    const sessionFileBefore = h.store.getWorker("leaf")?.sessionFile;
    assert.ok(sessionFileBefore, "suspended leaf must retain its .jsonl sessionFile");
    const bindsBefore = h.bindCalls();
    const orchWasIdleTimeout = h.store.getWorker("orch")?.suspendReason === "idle_timeout";

    const [first, second] = await Promise.allSettled([
      h.manager.dispatch({ worker: "leaf", taskId: "T-1", goal: "first", acceptance: ["ok"] }),
      h.manager.dispatch({ worker: "leaf", taskId: "T-2", goal: "second", acceptance: ["ok"] }),
    ]);
    assert.equal(first.status, "fulfilled", `first dispatch failed: ${first.status === "rejected" ? first.reason : ""}`);
    assert.equal(
      h.bindCalls() - bindsBefore,
      orchWasIdleTimeout ? 2 : 1,
      "concurrent double dispatch must single-flight wake leaf exactly once (plus idle_timeout parent if asleep)",
    );
    assert.equal(h.store.getWorker("orch")?.status, "idle", "parent must be online after transparent wake");
    const activeTasks = h.store.listTasks().filter((t) => t.worker === "leaf" && t.status !== "SETTLED" && t.status !== "FAILED" && t.status !== "ABORTED");
    assert.equal(activeTasks.length, 1, "only one task may be reserved; second reports busy");
    assert.equal(second.status, "rejected", "second concurrent dispatch must reject cleanly as busy");

    const woken = h.store.getWorker("leaf")!;
    assert.equal(woken.status, "waiting_llm");
    assert.equal(woken.lifecycle, "active");
    assert.equal(woken.suspendReason, undefined);
    assert.equal(woken.sessionFile, sessionFileBefore, "transparent wake must reuse original .jsonl");
  } finally {
    h.dispose();
  }
});

test("M1033-8: full quota rejects transparent wake, rollbackFailedBind preserves idle_timeout, manual/discarded hard-refuse", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 50, maxTotalWorkers: 4 });
  try {
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
    // Keep filler workers online while testing quota overflow on transparent wake.
    h.manager.applyPolicy({
      id: "no-idle-suspend",
      commandName: "delegation",
      profileDir: h.dir,
      topology: { ...createSyntheticTopology({ allowRootLeafWorkers: true, maxTotalWorkers: 4 }), leafIdleSuspendMs: 0 },
    });
    await h.manager.bind({ name: "f1", cwd: h.dir, parent: "orch", profile: "worker" });
    await h.manager.bind({ name: "f2", cwd: h.dir, parent: "orch", profile: "worker" });
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");

    // orch + f1 + f2 + f3 occupy all 4 active slots while leaf is offline(idle_timeout).
    await h.manager.bind({ name: "f3", cwd: h.dir, parent: "orch", profile: "worker" });
    let quotaError: unknown;
    try {
      await h.manager.dispatch({ worker: "leaf", taskId: "T-QUOTA", goal: "wake", acceptance: ["ok"] });
    } catch (error) {
      quotaError = error;
    }
    assert.match(
      String(quotaError),
      /Total worker limit reached \(4\)/,
      "full quota must reject transparent wake cleanly",
    );
    const preserved = h.store.getWorker("leaf")!;
    assert.equal(preserved.status, "offline");
    assert.equal(preserved.suspendReason, "idle_timeout", "rollbackFailedBind must preserve idle_timeout");
    assert.ok(preserved.sessionFile, "sessionFile must remain intact after failed wake");
  } finally {
    h.dispose();
  }

  // Real rollbackFailedBind(): adapter.start() and getState() failures must preserve idle_timeout.
  for (const mode of ["start", "getState"] as const) {
    let failOnce = true;
    let armed = false;
    const rb = await createHarness({
      leafIdleSuspendMs: false,
      createAdapter: (defaultFactory, name) => {
        const adapter = defaultFactory(name);
        if (name !== "leaf") return adapter;
        const origStart = adapter.start.bind(adapter);
        const origGetState = adapter.getState.bind(adapter);
        adapter.start = async () => {
          if (mode === "start" && armed && failOnce) {
            failOnce = false;
            throw new Error("simulated adapter.start failure");
          }
          return origStart();
        };
        adapter.getState = async () => {
          if (mode === "getState" && armed && failOnce) {
            failOnce = false;
            throw new Error("simulated adapter.getState failure");
          }
          return origGetState();
        };
        return adapter;
      },
    });
    try {
      await rb.manager.unbind("leaf", { mode: "suspend" });
      rb.store.updateWorker("leaf", { suspendReason: "idle_timeout" });
      assert.equal(rb.store.getWorker("leaf")?.suspendReason, "idle_timeout");
      armed = true;
      await assert.rejects(
        () => rb.manager.dispatch({ worker: "leaf", taskId: `T-RB-${mode}`, goal: "wake", acceptance: ["ok"] }),
        /simulated adapter\.(start|getState) failure/,
      );
      assert.equal(failOnce, false, `rollbackFailedBind (${mode}) must actually fire`);
      const after = rb.store.getWorker("leaf")!;
      assert.equal(after.status, "offline");
      assert.equal(after.lifecycle, "suspended");
      assert.equal(after.suspendReason, "idle_timeout", `rollbackFailedBind (${mode}) must preserve idle_timeout`);
      assert.ok(after.sessionFile, "rollbackFailedBind must keep original .jsonl");
    } finally {
      rb.dispose();
    }
  }

  // manual / discarded / lifecycle / crashed never auto-wake in dispatch().
  const h2 = await createHarness({ leafIdleSuspendMs: false, autoBind: false });
  try {
    await h2.manager.bind({ name: "orch", cwd: h2.dir, profile: "orchestrator" });
    await h2.manager.bind({ name: "manual-w", cwd: h2.dir, parent: "orch", profile: "worker" });
    await h2.manager.bind({ name: "discard-w", cwd: h2.dir, parent: "orch", profile: "worker" });
    await h2.manager.bind({ name: "lifecycle-w", cwd: h2.dir, parent: "orch", profile: "worker" });
    await h2.manager.bind({ name: "crashed-w", cwd: h2.dir, parent: "orch", profile: "worker" });
    await h2.manager.unbind("manual-w", { mode: "suspend" });
    await h2.manager.unbind("discard-w", { mode: "discard" });
    await h2.manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    h2.store.updateWorker("crashed-w", { offlineReason: "crashed", suspendReason: undefined });
    assert.equal(h2.store.getWorker("manual-w")?.suspendReason, "manual");
    assert.equal(h2.store.getWorker("lifecycle-w")?.suspendReason, "lifecycle");
    assert.equal(h2.store.getWorker("crashed-w")?.offlineReason, "crashed");
    assert.equal(h2.store.getWorker("discard-w")?.lifecycle, "discarded");
    const bindsBefore = h2.bindCalls();
    for (const [name, taskId] of [
      ["manual-w", "T-M"],
      ["discard-w", "T-D"],
      ["lifecycle-w", "T-L"],
      ["crashed-w", "T-C"],
    ] as const) {
      await assert.rejects(
        () => h2.manager.dispatch({ worker: name, taskId, goal: "no wake", acceptance: ["ok"] }),
        /Worker is not ready/,
      );
    }
    assert.equal(h2.bindCalls(), bindsBefore, "manual/discarded/lifecycle/crashed must never trigger bind()");
  } finally {
    h2.dispose();
  }
});

test("M1033-9: applyPolicy updates leafIdleSuspendMs and resyncs existing idle timers", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 0 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.store.getWorker("leaf")?.status, "idle");
    h.manager.applyPolicy({
      id: "resync-policy",
      commandName: "delegation",
      profileDir: h.dir,
      topology: {
        ...createSyntheticTopology({ allowRootLeafWorkers: true }),
        leafIdleSuspendMs: 40,
      },
    });
    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout");
  } finally {
    h.dispose();
  }
});

test("M1033-10: context_guidance({ wakeIdle: true }) silently wakes an idle orchestrator for proxy -> orchestrator t1 housekeeping", async () => {
  const h = await createHarness({ leafIdleSuspendMs: 0, autoBind: false });
  try {
    await h.manager.bind({ name: "orch", cwd: h.dir, profile: "orchestrator" });
    await h.manager.bind({ name: "leaf", cwd: h.dir, parent: "orch", profile: "worker" });
    const result = (await h.manager.contextGuidance("proxy", "orch", {
      wakeIdle: true,
      disposable: "old probe logs",
      retain: "core-axioms.json",
      note: "milestone sealed t1 housekeeping",
    })) as { mode: string; delivered: boolean };
    assert.equal(result.mode, "wake");
    assert.equal(result.delivered, true);
    const internal = h.manager as unknown as { housekeepingWorkers: Map<string, unknown> };
    assert.equal(internal.housekeepingWorkers.has("orch"), true, "silent t1 housekeeping turn must be active");
    await waitForMicrotasks();
    assert.ok(
      readLedger(h.ledgerFile).some(
        (entry) => entry.event === "context_guidance" && entry.mode === "wake" && entry.housekeeping === true,
      ),
    );
  } finally {
    h.dispose();
  }
});

test("M1033-11 (P1-1): repeated syncLeafIdleSuspendTimer / applyPolicy mid-countdown never resets the deadline", async () => {
  const delayMs = 600;
  const h = await createHarness({ leafIdleSuspendMs: delayMs });
  try {
    const internal = h.manager as unknown as {
      leafIdleSuspendTimers: Map<string, { timer: { remaining: number }; idleSinceLogicalMs: number; delayMs: number }>;
      syncLeafIdleSuspendTimer: (name: string) => void;
    };
    const started = Date.now();
    const timerRef = internal.leafIdleSuspendTimers.get("leaf");
    assert.ok(timerRef, "idle timer must be armed");
    assert.equal(timerRef.delayMs, delayMs, "timer entry must carry delayMs");

    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      internal.syncLeafIdleSuspendTimer("leaf");
      assert.equal(internal.leafIdleSuspendTimers.get("leaf"), timerRef, "same timer instance must be reused");
    }
    h.manager.applyPolicy({
      id: "same-delay-policy",
      commandName: "delegation",
      profileDir: h.dir,
      topology: { ...createSyntheticTopology({ allowRootLeafWorkers: true }), leafIdleSuspendMs: delayMs },
    });
    assert.equal(internal.leafIdleSuspendTimers.get("leaf"), timerRef, "applyPolicy with same delay must not reset timer");

    await waitUntil(() => h.store.getWorker("leaf")?.suspendReason === "idle_timeout", 3_000);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_400, `idle_timeout must fire near original deadline, not starve (elapsed=${elapsed}ms)`);
  } finally {
    h.dispose();
  }
});

test("M1033-12 (P1-2): stopWorker after adapter.stop() never downgrades discarded or overwrites manual with idle_timeout", async () => {
  for (const scenario of ["discard", "manual"] as const) {
    let gateOpen = false;
    const h = await createHarness({
      leafIdleSuspendMs: false,
      createAdapter: (defaultFactory, name) => {
        const adapter = defaultFactory(name);
        if (name !== "leaf") return adapter;
        const origStop = adapter.stop.bind(adapter);
        adapter.stop = async () => {
          while (!gateOpen) await new Promise((resolve) => setTimeout(resolve, 5));
          return origStop();
        };
        return adapter;
      },
    });
    try {
      const internal = h.manager as unknown as {
        stopWorker: (name: string, options: Record<string, unknown>) => Promise<void>;
      };
      const run = internal.stopWorker("leaf", {
        suspendForResume: true,
        reason: "suspended",
        suspendReason: "idle_timeout",
        ledgerEvent: "worker_suspended",
        ledgerData: { suspendReason: "idle_timeout" },
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (scenario === "discard") {
        h.store.updateWorker("leaf", {
          lifecycle: "discarded",
          offlineReason: "discarded",
          suspendReason: undefined,
        });
      } else {
        h.store.updateWorker("leaf", { suspendReason: "manual" });
      }
      gateOpen = true;
      await run;
      const leaf = h.store.getWorker("leaf")!;
      assert.equal(leaf.status, "offline");
      if (scenario === "discard") {
        assert.equal(leaf.lifecycle, "discarded", "concurrent discard must be irreversible");
        assert.equal(leaf.suspendReason, undefined);
      } else {
        assert.equal(leaf.lifecycle, "suspended");
        assert.equal(leaf.suspendReason, "manual", "concurrent manual suspend must not be overwritten by idle_timeout");
      }
    } finally {
      h.dispose();
    }
  }
});

test("M1033-13 (P1-3 + P2-2): starting-phase concurrent dispatch joins single-flight wake, preserves createdBy, and /freeze->idle->unfreeze arms timer", async () => {
  // 1. starting-phase single-flight wake + createdBy preservation.
  let gateOpen = true;
  const h = await createHarness({
    leafIdleSuspendMs: false,
    createAdapter: (defaultFactory, name) => {
      const adapter = defaultFactory(name);
      if (name !== "leaf") return adapter;
      const origStart = adapter.start.bind(adapter);
      adapter.start = async () => {
        while (!gateOpen) await new Promise((resolve) => setTimeout(resolve, 5));
        return origStart();
      };
      return adapter;
    },
  });
  try {
    await h.manager.unbind("leaf", { mode: "suspend" });
    h.store.updateWorker("leaf", {
      status: "offline",
      lifecycle: "suspended",
      offlineReason: "suspended",
      suspendReason: "idle_timeout",
      createdBy: "orch",
    });
    gateOpen = false;
    const bindsBefore = h.bindCalls();
    const releaseGate = setTimeout(() => {
      gateOpen = true;
    }, 220);
    try {
      const [first, second] = await Promise.allSettled([
        h.manager.dispatch({ worker: "leaf", taskId: "T-START-1", goal: "first", acceptance: ["ok"] }),
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return h.manager.dispatch({ worker: "leaf", taskId: "T-START-2", goal: "second", acceptance: ["ok"] });
        })(),
      ]);
      assert.equal(first.status, "fulfilled", `first failed: ${first.status === "rejected" ? first.reason : ""}`);
      assert.equal(second.status, "rejected", "second dispatch during starting must cleanly report busy");
      assert.equal(h.bindCalls() - bindsBefore, 1, "starting-phase double dispatch must trigger exactly 1 bind()");
      const activeTasks = h.store.listTasks().filter((t) => t.worker === "leaf" && t.status !== "SETTLED" && t.status !== "FAILED" && t.status !== "ABORTED");
      assert.equal(activeTasks.length, 1);
      assert.equal(h.store.getWorker("leaf")?.createdBy, "orch", "transparent auto-wake must preserve original createdBy");
    } finally {
      clearTimeout(releaseGate);
      gateOpen = true;
    }
  } finally {
    h.dispose();
  }

  // 2. /freeze -> idle -> unfreeze arms timer immediately.
  const h2 = await createHarness({ leafIdleSuspendMs: 100 });
  const host = new StwPauseController({
    sessionGroupDir: join(h2.dir, "stw"),
    isWriter: true,
    actor: "m1033-unfreeze",
    staggerMs: 1000,
  });
  setActivePauseClock(host);
  h2.manager.setStwController(host);
  try {
    host.setPaused(true, { staggerMs: 1000 });
    h2.manager.onPauseStateChanged(true);
    // Simulate a turn settling into idle while frozen (store writes are not gated by PauseAwareTimer).
    h2.store.updateWorker("leaf", { status: "idle", stateUpdatedAt: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(h2.store.getWorker("leaf")?.suspendReason, undefined, "no idle_timeout while frozen");
    host.setPaused(false, { staggerMs: 1000 });
    h2.manager.onPauseStateChanged(false);
    await waitUntil(() => h2.store.getWorker("leaf")?.suspendReason === "idle_timeout", 1_000);
  } finally {
    host.dispose();
    h2.dispose();
  }
});

test("M1033-14 (P2-1/P2-3): wakeIdle offline race rejects instead of queueing memo; disposed bind cleans up adapter", async () => {
  // P2-1: contextGuidance wakeIdle must reject when target goes offline mid-race (after initial check).
  let offlineRaceArmed = false;
  const h = await createHarness({
    leafIdleSuspendMs: 0,
    autoBind: false,
    createAdapter: (defaultFactory, name) => {
      const adapter = defaultFactory(name);
      if (name !== "leaf") return adapter;
      const origGetState = adapter.getState.bind(adapter);
      adapter.getState = async () => {
        if (offlineRaceArmed) {
          offlineRaceArmed = false;
          h.store.updateWorker("leaf", {
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            suspendReason: "idle_timeout",
          });
        }
        return origGetState();
      };
      return adapter;
    },
  });
  try {
    await h.manager.bind({ name: "orch", cwd: h.dir, profile: "orchestrator" });
    await h.manager.bind({ name: "leaf", cwd: h.dir, parent: "orch", profile: "worker" });
    offlineRaceArmed = true;
    const result = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "raced with idle_timeout",
    })) as { mode: string; delivered: boolean; reason?: string };
    assert.equal(result.mode, "rejected");
    assert.equal(result.delivered, false);
    assert.match(String(result.reason), /went offline before housekeeping wake/);
    assert.equal(offlineRaceArmed, false, "offline race must actually fire");
    const internal = h.manager as unknown as { pendingMemosByWorker: Map<string, string[]> };
    assert.equal(internal.pendingMemosByWorker.has("leaf"), false, "must not fall through to queuePendingMemo");
  } finally {
    h.dispose();
  }

  // P2-3: bind() detects disposal after adapter.start() and stops the freshly created adapter.
  const dir = mkdtempSync(join(tmpdir(), "m1033-p2-3-"));
  const store = new DelegationStateStore({ appendEntry: () => {} } as never, join(dir, "ledger.jsonl"));
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  let stopped = false;
  const manager = new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read"],
    allowedWorkerTools: ["read"],
    topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
    createClient: () => mock.client,
    createAdapter: () => {
      const adapter = createPiRpcAdapter(mock.client);
      const origStart = adapter.start.bind(adapter);
      const origStop = adapter.stop.bind(adapter);
      adapter.start = async () => {
        await origStart();
        manager.dispose();
      };
      adapter.stop = async () => {
        stopped = true;
        return origStop();
      };
      return adapter;
    },
  });
  try {
    await assert.rejects(
      () => manager.bind({ name: "leaf", cwd: dir, profile: "worker" }),
      /WorkerManager disposed during startup/,
    );
    assert.equal(stopped, true, "adapter must be stopped when manager is disposed during startup");
    const internal = manager as unknown as { adapters: Map<string, unknown> };
    assert.equal(internal.adapters.size, 0, "no online adapter may leak after dispose");
  } finally {
    manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
