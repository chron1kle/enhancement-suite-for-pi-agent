import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { isPidAlive, ManagedBackgroundManager } from "../src/bg-manager.ts";
import { registerWorkerTools } from "../src/worker-tools.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("B2-1: bg-manager exit+close dual-listen drains orphaned grandchild fd and verifies OS PID liveness", async () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(999_999_991), false);

  const finished: string[] = [];
  const bg = new ManagedBackgroundManager({
    closeDrainTimeoutMs: 250,
    onJobFinished: (job) => finished.push(job.id),
  });

  // Grandchild inherits stdout/stderr fd so `close` is held open after main child `exit`.
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 4000)'], { detached: true, stdio: 'inherit' });",
    "g.unref();",
    "process.exit(0);",
  ].join(" ");
  const job = bg.run(`"${process.execPath}" -e "${script}"`, "grandchild-fd");
  await waitUntil(() => finished.includes(job.id), 3_000);
  const snap = await bg.status(job.id, 4);
  assert.equal(snap.job?.status, "exited");
  assert.equal(snap.activeJobs.length, 0);
  bg.shutdown();
});

test("B2-2: worker-tools queues onJobFinished wakeup while busy and flushes on agent_end", async () => {
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const handlers = new Map<string, Array<() => void>>();
  const userMessages: string[] = [];
  const pi = {
    on(ev: string, h: () => void) {
      handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
      return () => {};
    },
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    sendUserMessage(text: string) {
      userMessages.push(text);
    },
    sendMessage() {},
    appendEntry() {},
  } as unknown as ExtensionAPI;

  registerWorkerTools(pi, { allowedTools: ["bg_run", "bg_status", "bg_stop"] });
  for (const h of handlers.get("agent_start") ?? []) h();

  const started = await tools.get("bg_run")!.execute(
    "tc-1",
    { command: `"${process.execPath}" -e "process.exit(0)"`, label: "mid-turn" },
    undefined,
    undefined,
    {},
  );
  const id = started.details.job.id as string;
  await waitUntil(async () => {
    const st = await tools.get("bg_status")!.execute("tc-2", { jobId: id }, undefined, undefined, {});
    return st.details.job.status === "exited";
  });
  assert.equal(userMessages.length, 0, "must remain queued while turn is busy");

  for (const h of handlers.get("agent_end") ?? []) h();
  assert.equal(userMessages.length, 1, "must flush queued followUp wakeup on agent_end");
  assert.match(userMessages[0]!, new RegExp(id));
});

test("B2-3: reconcilePendingIdleTree converges dead-PID / detached bg jobs, refreshes ancestors, and exposes deadlock health fields", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const orchMock = createMockRpcClient();
  const leafMock = createMockRpcClient();
  const clientQueue = [orchMock.client, leafMock.client];
  const manager = createManager(store, leafMock.client, {
    createClient: () => clientQueue.shift() ?? leafMock.client,
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
  });

  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });

  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "coord", acceptance: ["ok"] });
  await manager.dispatch({ taskId: "T-LEAF", worker: "leaf", goal: "work", acceptance: ["ok"] });

  // Leaf enters pending_idle with a bg job whose OS PID is dead; orch enters pending_idle waiting on leaf.
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-dead", jobId: "bg-dead", command: "sleep 9", status: "running", pid: 999_999_992 }] },
    },
  } as unknown as JsonAgentSessionEvent);
  store.updateWorker("leaf", { status: "pending_idle" });
  store.updateWorker("orch", { status: "pending_idle" });

  const reconciled = manager.reconcilePendingIdleTree();
  assert.ok(reconciled.converged.includes("leaf"));
  assert.equal(store.getWorker("leaf")?.status, "idle");
  assert.equal(store.getTask("T-LEAF")?.status, "SETTLED");
  assert.equal(store.getWorker("orch")?.status, "idle");

  // Health snapshot carries objective deadlock fields.
  const snaps = manager.getWorkersHealthSnapshot();
  const leafSnap = snaps.find((s) => s.name === "leaf")!;
  assert.equal(leafSnap.hasNonTerminalTasks, false);
  assert.equal(leafSnap.liveBgJobCount, 0);
  assert.equal(leafSnap.waitingAskCount, 0);
  assert.equal(typeof leafSnap.activeExecutionCount, "number");
  assert.equal(leafSnap.quotaHaltedCount, 0);

  // Detached bg service does not block pending_idle convergence or next delegate_task dispatch.
  await manager.dispatch({ taskId: "T-LEAF-2", worker: "leaf", goal: "serve", acceptance: ["ok"] });
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-svc", jobId: "bg-svc", command: "dev-server", status: "running", pid: process.pid, detach: true }] },
    },
  } as unknown as JsonAgentSessionEvent);
  store.updateWorker("leaf", { status: "pending_idle" });
  const task3 = await manager.dispatch({ taskId: "T-LEAF-3", worker: "leaf", goal: "next", acceptance: ["ok"] });
  assert.ok(task3.status === "DISPATCHED" || task3.status === "RUNNING");
});

test("B2-4: m3-verify-clean incident regression — detached service settles on agent_settled, taskless pending_idle never blocks dispatch, and blocked pending_idle reports taskId/subworkers/pid without worker_bind contradiction", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const orchMock = createMockRpcClient();
  const leafMock = createMockRpcClient();
  const clientQueue = [orchMock.client, leafMock.client];
  const manager = createManager(store, leafMock.client, {
    createClient: () => clientQueue.shift() ?? leafMock.client,
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
  });

  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });

  // 1. Leaf starts a detached long-running service (`detach: true`) and finishes turn -> settles straight to complete idle (SETTLED), NOT pending_idle.
  await manager.dispatch({ taskId: "T-DETACH-SVC", worker: "leaf", goal: "hot restart backend", acceptance: ["healthy"] });
  leafMock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg-detach",
    toolName: "bg_run",
    isError: false,
    result: {
      details: {
        activeJobs: [
          { id: "bg-go-svc", jobId: "bg-go-svc", command: "go run ./cmd/server", status: "running", pid: process.pid, detach: true },
        ],
      },
    },
  } as unknown as JsonAgentSessionEvent);
  leafMock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Server healthy." }], timestamp: 1_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  leafMock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getWorker("leaf")?.status, "idle", "detached service must allow immediate complete idle");
  assert.equal(store.getTask("T-DETACH-SVC")?.status, "SETTLED");

  // 2. If a node has NO active non-terminal task, residual pending_idle + non-detached job self-heals on dispatch and NEVER blocks new delegate_task.
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-leftover", jobId: "bg-leftover", command: "orphan-watcher", status: "running", pid: process.pid }] },
    },
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("leaf")?.status, "idle", "taskless worker must not enter pending_idle");
  store.updateWorker("leaf", { status: "pending_idle" });
  const healedDispatch = await manager.dispatch({ taskId: "T-BLOCKING-GO", worker: "leaf", goal: "blocking server", acceptance: ["ok"] });
  assert.equal(healedDispatch.status, "RUNNING");

  // 3. Leaf has active RUNNING task #T-BLOCKING-GO AND blocking non-detached bg job -> dispatch rejects with taskId + jobId + pid + command + task_steer/task_abort, and NEVER suggests worker_bind.
  store.updateWorker("leaf", { status: "pending_idle" });
  await assert.rejects(
    () => manager.dispatch({ taskId: "T-NEXT", worker: "leaf", goal: "follow-up", acceptance: ["ok"] }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /#T-BLOCKING-GO/);
      assert.match(msg, /bg-leftover/);
      assert.match(msg, new RegExp(`pid=${process.pid}`));
      assert.match(msg, /orphan-watcher/);
      assert.match(msg, /task_steer/);
      assert.match(msg, /task_abort/);
      assert.doesNotMatch(msg, /worker_bind/);
      return true;
    },
  );

  // Orchestrator waiting on unsettled child task also lists child worker + taskId without worker_bind.
  await manager.dispatch({ taskId: "T-ORCH-WAIT", worker: "orch", goal: "supervise", acceptance: ["ok"] });
  store.updateWorker("orch", { status: "pending_idle" });
  await assert.rejects(
    () => manager.dispatch({ taskId: "T-ORCH-NEXT", worker: "orch", goal: "next", acceptance: ["ok"] }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /#T-ORCH-WAIT/);
      assert.match(msg, /leaf\(#T-BLOCKING-GO/);
      assert.doesNotMatch(msg, /worker_bind/);
      return true;
    },
  );
});

test("B2-5: worker-tools delivers followUp wakeup when busy === false for non-detached jobs, and never wakes on detached exit", async () => {
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const userMessages: string[] = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const pi = {
    on() {
      return () => {};
    },
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    sendUserMessage(text: string) {
      userMessages.push(text);
    },
    sendMessage() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;

  registerWorkerTools(pi, { allowedTools: ["bg_run", "bg_status", "bg_stop"] });

  // Non-detached job exits naturally while busy === false (pending_idle).
  const normalStarted = await tools.get("bg_run")!.execute(
    "tc-idle-1",
    { command: `"${process.execPath}" -e "process.exit(0)"`, label: "idle-job" },
    undefined,
    undefined,
    {},
  );
  const normalId = normalStarted.details.job.id as string;
  await waitUntil(() => userMessages.length === 1, 5_000);
  assert.match(userMessages[0]!, new RegExp(normalId));

  // Detached job exits naturally while busy === false -> appends state entry, ZERO followUp wakeup.
  const entriesBefore = entries.length;
  const detachedStarted = await tools.get("bg_run")!.execute(
    "tc-idle-2",
    { command: `"${process.execPath}" -e "process.exit(0)"`, label: "detached-svc", detach: true },
    undefined,
    undefined,
    {},
  );
  const detachedId = detachedStarted.details.job.id as string;
  await waitUntil(async () => {
    const st = await tools.get("bg_status")!.execute("tc-idle-st", { jobId: detachedId }, undefined, undefined, {});
    return st.details.job.status === "exited";
  }, 5_000);
  assert.ok(entries.length > entriesBefore, "detached exit still updates delegation-bg-state");
  assert.equal(userMessages.length, 1, "detached exit must not send followUp wakeup to idle node");
});

test("B2-6: bg-manager.shutdown() keeps detach: true child process alive and releases local handles", async () => {
  const bg = new ManagedBackgroundManager({ closeDrainTimeoutMs: 250 });
  const job = bg.run(
    `"${process.execPath}" -e "setTimeout(()=>{}, 30000)"`,
    "detached-daemon",
    undefined,
    true,
  );
  const pid = job.pid;
  assert.ok(typeof pid === "number" && pid > 0, "expected live detached child PID");
  try {
    assert.equal(isPidAlive(pid), true);
    bg.shutdown();
    assert.equal(isPidAlive(pid), true, "shutdown() must NOT terminate detach: true child process");
    const snap = await bg.status(job.id, 1);
    assert.equal(snap.job?.status, "running", "shutdown() must NOT mark detach: true job as stopped");
  } finally {
    try {
      process.kill(pid);
    } catch {
      // Child already exited.
    }
  }
});

test("B2-7: detach: true bg jobs do not block markError auto-recovery; ensureResidentWorkers skips manual; getResidentStatus uses worker names", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    availableModels: [
      { provider: "alpha", id: "m1", name: "M1", reasoning: true, contextWindow: 200_000 },
      { provider: "alpha", id: "m2", name: "M2", reasoning: true, contextWindow: 200_000 },
    ],
    model: { provider: "alpha", id: "m1" },
  });
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
    topology: {
      profiles: {
        resident_svc: { id: "resident_svc", resident: true, residentDefaultName: "res-a", tools: ["read"] },
        worker: { id: "worker", tools: ["read", "bg_run"] },
      },
    },
    modelPriority: {
      cooldownMs: 60_000,
      preferredModel: "alpha/m1",
      fallbackModel: "alpha/m2",
      getPriorityChain: () => ["alpha/m1", "alpha/m2"],
      getProfileChains: () => ({ worker: ["alpha/m1", "alpha/m2"] }),
      isPreferredModel: (m?: string) => m === "alpha/m1",
      isFallbackModel: (m?: string) => m === "alpha/m2",
      isModelInCooldown: () => false,
      isInCooldown: () => false,
      getActiveCooldowns: () => [],
      getCooldownStatus: () => ({ active: false, cooldowns: [] }),
      clearCooldown: () => {},
      selectDefaultModel: () => ({ model: "alpha/m1", reason: "preferred" }),
      clampThinkingLevel: (level: string) => level,
      recordError: () => ({ triggered: true, fallbackModel: "alpha/m2" }),
      recordManualFallback: () => ({ triggered: false }),
      shouldRecoverToPreferred: () => undefined,
      shouldSuppressAutoFallbackOnError: () => ({ suppress: false }),
    },
  } as any);

  // 1. ensureResidentWorkers skips offline resident with suspendReason === "manual".
  store.setWorker("res-a", {
    name: "res-a",
    cwd: process.cwd(),
    cliPath: "cli.js",
    profileDir: process.cwd(),
    tools: ["read"],
    backend: "pi-rpc",
    profile: "resident_svc",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "manual",
    children: [],
    boundAt: 1,
    lastSeen: 1,
    stateUpdatedAt: 1,
  });
  const resStatus = manager.getResidentStatus() as Array<{ worker: string }>;
  assert.ok(resStatus.some((s) => s.worker === "res-a"));
  assert.equal(resStatus.some((s) => s.worker === "0" || s.worker === "1"), false);
  const ensured = await manager.ensureResidentWorkers({ cwd: process.cwd() });
  assert.ok(ensured.skipped.includes("res-a"));
  assert.equal(ensured.resumed.includes("res-a"), false);

  // 2. Worker with a blocking non-detached bg job suppresses markError auto-recovery,
  //    while a worker with a detached long-running service (detach: true) allows it.
  const blockMock = createMockRpcClient({
    availableModels: [
      { provider: "alpha", id: "m1", name: "M1", reasoning: true, contextWindow: 200_000 },
      { provider: "alpha", id: "m2", name: "M2", reasoning: true, contextWindow: 200_000 },
    ],
    model: { provider: "alpha", id: "m1" },
  });
  const clientQueue = [blockMock.client, mock.client];
  const recoveryManager = createManager(store, mock.client, {
    createClient: () => clientQueue.shift() ?? mock.client,
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
    modelPriority: {
      cooldownMs: 60_000,
      preferredModel: "alpha/m1",
      fallbackModel: "alpha/m2",
      getPriorityChain: () => ["alpha/m1", "alpha/m2"],
      getProfileChains: () => ({ worker: ["alpha/m1", "alpha/m2"] }),
      isPreferredModel: (m?: string) => m === "alpha/m1",
      isFallbackModel: (m?: string) => m === "alpha/m2",
      isModelInCooldown: () => false,
      isInCooldown: () => false,
      getActiveCooldowns: () => [],
      getCooldownStatus: () => ({ active: false, cooldowns: [] }),
      clearCooldown: () => {},
      selectDefaultModel: () => ({ model: "alpha/m1", reason: "preferred" }),
      clampThinkingLevel: (level: string) => level,
      recordError: () => ({ triggered: true, fallbackModel: "alpha/m2" }),
      recordManualFallback: () => ({ triggered: false }),
      shouldRecoverToPreferred: () => undefined,
      shouldSuppressAutoFallbackOnError: () => ({ suppress: false }),
    },
  } as any);

  await recoveryManager.bind({ name: "w-block", cwd: process.cwd(), profile: "worker", model: "alpha/m1" });
  await recoveryManager.dispatch({ taskId: "T-BLK", worker: "w-block", goal: "build", acceptance: ["ok"] });
  blockMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: {
        activeJobs: [
          { id: "bg-block", jobId: "bg-block", command: "build", status: "running", pid: process.pid },
        ],
      },
    },
  } as unknown as JsonAgentSessionEvent);
  const blocked = await (recoveryManager as any).markError("w-block", "transient gateway 502", {
    allowAutoFallback: true,
    rule: { id: "r-502", onExhausted: { action: "fallback_and_recover" } },
  });
  assert.equal(blocked, false, "non-detached blocking bg job must suppress markError auto-recovery");

  await recoveryManager.bind({ name: "w-rec", cwd: process.cwd(), profile: "worker", model: "alpha/m1" });
  await recoveryManager.dispatch({ taskId: "T-REC", worker: "w-rec", goal: "recover", acceptance: ["ok"] });
  mock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: {
        activeJobs: [
          { id: "bg-det", jobId: "bg-det", command: "svc", status: "running", pid: process.pid, detach: true },
        ],
      },
    },
  } as unknown as JsonAgentSessionEvent);
  const recovered = await (recoveryManager as any).markError("w-rec", "transient gateway 502", {
    allowAutoFallback: true,
    rule: { id: "r-502", onExhausted: { action: "fallback_and_recover" } },
  });
  assert.equal(recovered, true, "detached bg job must not block markError auto-recovery");
  recoveryManager.dispose?.();
  manager.dispose?.();
});
