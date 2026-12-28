import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { registerIpcTools } from "../src/ipc-tools.ts";
import { PROXY_TOOLS } from "../src/index.ts";
import { createPiRpcAdapter, type WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { registerDelegationTools } from "../src/tools.ts";
import { CONTROL_TOOLS, formatProxyControlSnapshot } from "../src/topology.ts";
import { formatAskUserTitle } from "../src/worker-tools.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import type {
  DirectSteerResult,
  TurnSettledNotice,
  WorkerAskNotice,
} from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient, waitForMicrotasks } from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

function emitSettled(mock: MockClient, timestamp: number, text: string): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: "stop",
    },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false } as never);
}

function wrappedAdapter(
  mock: MockClient,
  options: { backend?: "pi-rpc" | "agy-cli"; liveSteer?: boolean; steerCalls: string[] },
): WorkerRuntimeAdapter {
  const base = createPiRpcAdapter(mock.client);
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    backend: options.backend ?? "pi-rpc",
    capabilities: { ...base.capabilities, liveSteer: options.liveSteer ?? true },
    steer: async (message: string) => {
      options.steerCalls.push(message);
      return base.steer(message);
    },
  }) as WorkerRuntimeAdapter;
}

test("task_wait and blocking/timeoutMs parameters are completely removed from tools, topology, and IPC", async () => {
  assert.equal(PROXY_TOOLS.includes("task_wait"), false);
  assert.equal(CONTROL_TOOLS.has("task_wait"), false);

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  assert.equal("waitForTasks" in manager, false);
  assert.equal("dispatchAndWait" in manager, false);
  assert.equal("answerAskAndWait" in manager, false);

  const proxyTools = new Map<string, { parameters: { properties?: Record<string, unknown> } }>();
  registerDelegationTools(
    {
      registerTool: (tool: { name: string; parameters: { properties?: Record<string, unknown> } }) => {
        proxyTools.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI,
    manager,
    {
      isEnabled: () => true,
      enter: async () => {},
      exit: async () => {},
      remove: async () => {},
      status: async () => [],
      gc: async () => ({
        workers: [],
        tasks: [],
        files: [],
        skipped: [],
        groups: { removed: [], kept: [] },
        dryRun: false,
      }),
      getWorkerNames: () => [],
    },
  );
  assert.equal(proxyTools.has("task_wait"), false);
  assert.equal("blocking" in (proxyTools.get("delegate_task")?.parameters.properties ?? {}), false);
  assert.equal("timeoutMs" in (proxyTools.get("delegate_task")?.parameters.properties ?? {}), false);
  assert.equal("blocking" in (proxyTools.get("worker_answer")?.parameters.properties ?? {}), false);
  assert.equal("timeoutMs" in (proxyTools.get("worker_answer")?.parameters.properties ?? {}), false);

  const ipcTools = new Map<string, { parameters: { properties?: Record<string, unknown> } }>();
  registerIpcTools(
    {
      registerTool: (tool: { name: string; parameters: { properties?: Record<string, unknown> } }) => {
        ipcTools.set(tool.name, tool);
      },
      on: () => {},
    } as unknown as ExtensionAPI,
    {
      url: "http://127.0.0.1:1",
      token: "tok",
      workerName: "orch",
      profile: "orchestrator",
      allowedTools: ["delegate_task", "task_wait", "worker_answer", "task_status"],
    },
  );
  assert.equal(ipcTools.has("task_wait"), false);
  assert.equal("blocking" in (ipcTools.get("delegate_task")?.parameters.properties ?? {}), false);
  assert.equal("timeoutMs" in (ipcTools.get("delegate_task")?.parameters.properties ?? {}), false);
  assert.equal("blocking" in (ipcTools.get("worker_answer")?.parameters.properties ?? {}), false);
  assert.equal("timeoutMs" in (ipcTools.get("worker_answer")?.parameters.properties ?? {}), false);

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read"] });
  const token = manager.issueIpcToken("orch");
  const server = new DelegationIpcServer(
    (value) => manager.resolveIpcCaller(value),
    (caller, action, args, signal) => manager.dispatchIpc(caller, action, args, signal),
  );
  const url = await server.start();
  try {
    const res = await fetch(`${url}/wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ worker: "orch" }),
    });
    assert.equal(res.status, 404);
  } finally {
    await server.stop();
  }
});

test("IPC delegate_task & worker_answer are strictly non-blocking and return immediately", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const child = createMockRpcClient();
  const notices: TurnSettledNotice[] = [];
  const asks: WorkerAskNotice[] = [];
  const manager = createManager(store, root.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createAdapter: (_opts, name) => createPiRpcAdapter(name === "child" ? child.client : root.client),
    onTurnSettled: async (notice) => {
      notices.push(notice);
      await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker} #${notice.taskId ?? ""} ${notice.taskStatus}: ${notice.text}`,
        "settled",
      );
    },
    onWorkerAsk: async (ask) => {
      asks.push(ask);
      await manager.notifyParent(
        ask.worker,
        `[Subworker Question] ${ask.worker}: ${ask.question} | requestId=${ask.requestId}`,
        "ask",
      );
    },
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read", "ask_user"], parent: "root" });

  // delegate returns immediately with RUNNING TaskRecord without awaiting child settlement.
  const dispatched = (await manager.dispatchIpc("root", "delegate", {
    worker: "child",
    taskId: "T-NONBLOCK",
    goal: "Ask then finish",
    acceptance: ["done"],
  })) as { taskId: string; worker: string; status: string };
  assert.equal(dispatched.taskId, "T-NONBLOCK");
  assert.equal(dispatched.worker, "child");
  assert.equal(dispatched.status, "RUNNING");
  assert.equal(store.getTask("T-NONBLOCK")?.status, "RUNNING");

  child.emit({
    type: "extension_ui_request",
    method: "select",
    id: "ASK-NB",
    title: formatAskUserTitle("Approve path?", { urgency: "high" }),
    options: ["yes", "no"],
  } as never);
  await waitForMicrotasks();
  assert.equal(asks.length, 1);

  // answer returns immediately with answered summary without awaiting child's remaining turn.
  const answerRes = (await manager.dispatchIpc("root", "answer", {
    worker: "child",
    requestId: "ASK-NB",
    answer: "yes",
  })) as { worker: string; answered: boolean; requestId: string; taskId?: string };
  assert.deepEqual(answerRes, {
    worker: "child",
    answered: true,
    requestId: "ASK-NB",
    taskId: "T-NONBLOCK",
  });
  assert.equal(child.uiResponses.at(-1)?.payload.value, "yes");
  assert.equal(store.getTask("T-NONBLOCK")?.status, "RUNNING");

  emitSettled(child, 1_000, "Child work done.");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-NONBLOCK")?.status, "SETTLED");
  assert.equal(notices.length, 1);
  assert.ok(root.promptCalls.some((p) => p.includes("[Subworker Question] child")));
  assert.ok(root.promptCalls.some((p) => p.includes("[Subworker Turn Settled] child #T-NONBLOCK")));
});

test("pending_idle upward suppression + immediate wake-up on last child SETTLED, ERROR, WAITING_ASK_TOOL, and ABORT", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const sub = createMockRpcClient();
  const leafA = createMockRpcClient();
  const leafB = createMockRpcClient();
  const notices: TurnSettledNotice[] = [];
  const errors: WorkerErrorNotice[] = [];
  const asks: WorkerAskNotice[] = [];

  // Deliberately omit onParentNotice so WorkerManager.notifyParent uses its built-in injectToWorker fallback!
  const manager = createManager(store, root.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createAdapter: (_opts, name) => {
      if (name === "sub") return createPiRpcAdapter(sub.client);
      if (name === "leafA") return createPiRpcAdapter(leafA.client);
      if (name === "leafB") return createPiRpcAdapter(leafB.client);
      return createPiRpcAdapter(root.client);
    },
    onTurnSettled: async (notice) => {
      notices.push(notice);
      await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker}${notice.taskId ? ` #${notice.taskId}` : ""} ${notice.taskStatus}: ${notice.text}`,
        "settled",
      );
    },
    onWorkerError: async (notice) => {
      errors.push(notice);
      await manager.notifyParent(
        notice.worker,
        `[Subworker Error] ${notice.worker}${notice.task ? ` #${notice.task.taskId}` : ""}: ${notice.errorMessage}`,
        "error",
      );
    },
    onWorkerAsk: async (ask) => {
      asks.push(ask);
      await manager.notifyParent(
        ask.worker,
        `[Subworker Question] ${ask.worker}: ${ask.question} | requestId=${ask.requestId}`,
        "ask",
      );
    },
  });

  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "sub", cwd: "D:/tmp", tools: ["read"], parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "leafA", cwd: "D:/tmp", tools: ["read", "ask_user"], parent: "sub" });
  await manager.bind({ name: "leafB", cwd: "D:/tmp", tools: ["read", "ask_user"], parent: "sub" });

  // sub runs T-SUB and spawns leafA & leafB, then sub finishes its dispatch turn into pending_idle.
  await manager.dispatch({ taskId: "T-SUB", worker: "sub", goal: "Coordinate", acceptance: ["done"], replyTo: "root" });
  await manager.dispatchIpc("sub", "delegate", { worker: "leafA", taskId: "T-A", goal: "Work A", acceptance: ["done"] });
  await manager.dispatchIpc("sub", "delegate", { worker: "leafB", taskId: "T-B", goal: "Work B", acceptance: ["done"] });
  emitSettled(sub, 1_000, "Dispatched leafA and leafB; waiting.");
  await waitForMicrotasks();

  assert.equal(store.getWorker("sub")?.status, "pending_idle");
  assert.equal(store.getTask("T-SUB")?.status, "RUNNING");
  assert.equal(notices.some((n) => n.worker === "sub"), false, "pending_idle orchestrator must stay silent upward");
  sub.promptCalls.length = 0;

  // 1. leafA raises ask_user -> wakes pending_idle sub immediately (even while leafB still runs!).
  leafA.emit({
    type: "extension_ui_request",
    method: "input",
    id: "ASK-LA",
    title: "Need path?",
  } as never);
  await waitForMicrotasks();
  assert.equal(asks.length, 1);
  assert.equal(store.getWorker("sub")?.status, "waiting_llm", "ask_user wakes pending_idle parent");
  assert.match(sub.promptCalls.at(-1) ?? "", /\[Subworker Question\] leafA: Need path\?/);

  // sub answers leafA and finishes its own turn back into pending_idle while leafA & leafB still run.
  await manager.dispatchIpc("sub", "answer", { worker: "leafA", requestId: "ASK-LA", answer: "src/a.ts" });
  emitSettled(sub, 1_500, "Answered leafA; still waiting.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("sub")?.status, "pending_idle");
  assert.equal(notices.some((n) => n.worker === "sub"), false);

  // 2. leafA settles (leafB still active) -> wakes sub immediately; sub goes back to pending_idle.
  emitSettled(leafA, 2_000, "leafA complete.");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-A")?.status, "SETTLED");
  assert.equal(store.getWorker("sub")?.status, "waiting_llm");
  assert.match(sub.promptCalls.at(-1) ?? "", /\[Subworker Turn Settled\] leafA #T-A SETTLED/);
  emitSettled(sub, 2_500, "Noted leafA; waiting for leafB.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("sub")?.status, "pending_idle");

  // 3. Last child leafB settles -> CRITICAL SUBTLETY: sub wakes into waiting_llm BEFORE refreshAncestorsAfterSettle
  //    runs, so T-SUB MUST NOT prematurely settle before sub's synthesis turn completes!
  emitSettled(leafB, 3_000, "leafB complete.");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-B")?.status, "SETTLED");
  assert.equal(store.getWorker("sub")?.status, "waiting_llm", "sub must wake for synthesis instead of prematurely idling");
  assert.equal(store.getTask("T-SUB")?.status, "RUNNING", "T-SUB stays RUNNING until synthesis turn settles");
  assert.equal(notices.some((n) => n.worker === "sub"), false);

  emitSettled(sub, 3_500, "Final synthesis complete.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("sub")?.status, "idle");
  assert.equal(store.getTask("T-SUB")?.status, "SETTLED");
  assert.equal(notices.filter((n) => n.worker === "sub").length, 1);

  // 4. Last child ERROR wakes pending_idle parent without premature settlement.
  sub.promptCalls.length = 0;
  await manager.dispatch({ taskId: "T-SUB-ERR", worker: "sub", goal: "Handle error", acceptance: ["done"], replyTo: "root" });
  await manager.dispatchIpc("sub", "delegate", { worker: "leafA", taskId: "T-A-ERR", goal: "May fail", acceptance: ["done"] });
  emitSettled(sub, 4_000, "Waiting on leafA error test.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("sub")?.status, "pending_idle");

  leafA.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "boom" }],
      timestamp: 4_200,
      stopReason: "error",
      errorMessage: "Provider 502",
    },
  } as never);
  leafA.emit({ type: "agent_settled", aborted: false } as never);
  await waitForMicrotasks();
  assert.equal(errors.length, 1);
  assert.equal(store.getTask("T-A-ERR")?.status, "FAILED");
  assert.equal(store.getWorker("sub")?.status, "waiting_llm", "child error must wake pending_idle parent");
  assert.equal(store.getTask("T-SUB-ERR")?.status, "RUNNING", "parent task stays RUNNING for error handling turn");
  assert.ok(sub.promptCalls.some((p) => p.includes("[Subworker Error] leafA #T-A-ERR: Error: Provider 502")));

  emitSettled(sub, 4_500, "Handled child error.");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-SUB-ERR")?.status, "SETTLED");

  // 5. External ABORT on last child wakes pending_idle parent; parent's own abort does NOT double-prompt parent.
  sub.promptCalls.length = 0;
  await manager.dispatch({ taskId: "T-SUB-ABORT", worker: "sub", goal: "Handle abort", acceptance: ["done"], replyTo: "root" });
  await manager.dispatchIpc("sub", "delegate", { worker: "leafB", taskId: "T-B-ABORT", goal: "Abort me", acceptance: ["done"] });
  emitSettled(sub, 5_000, "Waiting on leafB.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("sub")?.status, "pending_idle");

  // External proxy abort -> wakes sub!
  await manager.abort("T-B-ABORT", { caller: "proxy", reason: "external cancel" });
  await waitForMicrotasks();
  assert.equal(store.getTask("T-B-ABORT")?.status, "ABORTED");
  assert.equal(store.getWorker("sub")?.status, "waiting_llm", "external abort must wake pending_idle parent");
  assert.equal(store.getTask("T-SUB-ABORT")?.status, "RUNNING");
  assert.match(sub.promptCalls.at(-1) ?? "", /\[Subworker Aborted\] leafB #T-B-ABORT ABORTED: external cancel/);

  // Parent's own IPC abort during its active turn -> does NOT double-prompt parent.
  sub.promptCalls.length = 0;
  await manager.dispatchIpc("sub", "delegate", { worker: "leafB", taskId: "T-B-SELF-ABORT", goal: "Self abort", acceptance: ["done"] });
  await manager.dispatchIpc("sub", "abort", { taskId: "T-B-SELF-ABORT" });
  await waitForMicrotasks();
  assert.equal(store.getTask("T-B-SELF-ABORT")?.status, "ABORTED");
  assert.equal(
    sub.promptCalls.some((p) => p.includes("T-B-SELF-ABORT")),
    false,
    "parent's own task_abort must not double-prompt parent",
  );
});

test("directSteer rejects settled states and syncs in-flight & pending_idle workers + ancestor orchestrators", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const sub = createMockRpcClient();
  const leaf = createMockRpcClient();
  const agy = createMockRpcClient();
  const steerCalls = { root: [] as string[], sub: [] as string[], leaf: [] as string[], agy: [] as string[] };
  const manager = createManager(store, root.client, {
    allowedWorkerTools: ["read"],
    defaultTools: ["read"],
    createAdapter: (_options, name) => {
      if (name === "root") return wrappedAdapter(root, { steerCalls: steerCalls.root });
      if (name === "sub") return wrappedAdapter(sub, { steerCalls: steerCalls.sub });
      if (name === "leaf") return wrappedAdapter(leaf, { steerCalls: steerCalls.leaf });
      return wrappedAdapter(agy, { backend: "agy-cli", liveSteer: false, steerCalls: steerCalls.agy });
    },
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "sub", cwd: "D:/tmp", tools: ["read"], parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], parent: "sub" });
  await manager.bind({ name: "agy", cwd: "D:/tmp", tools: ["read"], parent: "root", backend: "agy-cli" });

  await assert.rejects(
    () => manager.directSteer("sub", "not idle"),
    /status=idle|only allowed for in-flight/,
  );
  store.updateWorker("sub", { status: "waiting_ask_tool", stateUpdatedAt: Date.now() });
  await assert.rejects(() => manager.directSteer("sub", "not waiting"), /waiting_ask_tool/);
  store.updateWorker("sub", { status: "idle", stateUpdatedAt: Date.now() });
  await assert.rejects(() => manager.directSteer("missing", "not offline"), /offline/);
  store.updateWorker("agy", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  agy.setState({ isStreaming: true });
  await assert.rejects(() => manager.directSteer("agy", "not live"), /does not support steering/);

  store.updateWorker("leaf", { status: "running_tool", stateUpdatedAt: Date.now() });
  leaf.setState({ isStreaming: true });
  leaf.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "line one\nline two\nline three\nline four\nline five\nline six\nline seven\nline eight" }],
      timestamp: 1_200,
      stopReason: "toolUse",
    },
  } as never);

  const result = (await manager.directSteer("leaf", "Stop refactoring; keep API stable")) as DirectSteerResult;
  assert.equal(result.worker, "leaf");
  assert.equal(result.instruction, "Stop refactoring; keep API stable");
  assert.deepEqual(result.memoTargets, ["sub", "root"]);
  assert.match(steerCalls.leaf.at(-1) ?? "", /^\[External Direct-Steer\]\nStop refactoring; keep API stable$/);

  // Ancestor memos are deferred: no immediate pending memo on dispatch; topology shows the queued receipt.
  const queuedSnapshot = manager.getTopologySnapshot("leaf");
  assert.ok(
    queuedSnapshot.nodes.some((n) => n.name === "leaf" && n.directSteerPhase === "queued"),
    "passive topology reports the queued direct-steer on the in-flight worker",
  );
  const noMemoSnapshot = manager.getTopologySnapshot("root");
  assert.equal((noMemoSnapshot.pendingMemos ?? []).length, 0, "no immediate ancestor memo on dispatch");

  // First turn settles without a second turn_start -> merged boundary fallback delivers ONE
  // [Direct-Steer First-Turn Report] into each ancestor's pending memo queue.
  leaf.emit({ type: "agent_settled", aborted: false } as never);
  await waitForMicrotasks();
  const rootSnapshot = manager.getTopologySnapshot("root");
  const subSnapshot = manager.getTopologySnapshot("sub");
  const rootMemo = (rootSnapshot.pendingMemos ?? []).join("\n");
  const subMemo = (subSnapshot.pendingMemos ?? []).join("\n");
  assert.match(rootMemo, /\[Direct-Steer First-Turn Report\]/);
  assert.match(rootMemo, /Stop refactoring; keep API stable/);
  assert.match(subMemo, /\[Direct-Steer First-Turn Report\]/);
  assert.match(subMemo, /Stop refactoring; keep API stable/);
  assert.match(subMemo, /state: settled_in_first_turn/);

  const proxySnapshot = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(proxySnapshot, /recentDirectSteers:/);
  assert.match(proxySnapshot, /Stop refactoring; keep API stable/);
  assert.match(proxySnapshot, /memos=\[sub,root\]/);
});
