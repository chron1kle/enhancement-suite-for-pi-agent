import assert from "node:assert/strict";
import test from "node:test";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { canControl, canObserve, descendants } from "../src/topology.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
} from "./helpers.ts";

const ALL_TOOLS = [
  "read", "bash", "task_status", "worker_bind", "worker_unbind", "task_steer",
  "task_abort", "worker_history", "worker_answer", "delegate_task", "worker_model",
];

function managerWith(store: ReturnType<typeof createFakeStore>["store"], client: ReturnType<typeof createMockRpcClient>["client"], options = {}) {
  return createManager(store, client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ALL_TOOLS,
    maxDepth: 2,
    ...options,
  });
}

test("depth guard rejects bindings beyond maxDepth and total worker cap", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = managerWith(store, createMockRpcClient().client);
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ALL_TOOLS, parent: "root", profile: "orchestrator" });

  assert.equal(store.getWorker("child")?.depth, 2);
  await assert.rejects(
    manager.bind({ name: "grand", cwd: "D:/tmp", tools: ["read"], parent: "child" }),
    /Max topology depth/,
  );

  const capped = managerWith(store, createMockRpcClient().client, { maxDepth: 4, maxTotalWorkers: 2 });
  await assert.rejects(
    capped.bind({ name: "extra", cwd: "D:/tmp", tools: ["read"] }),
    /Total worker limit/,
  );
});

test("subtree ACL allows parent control, denies sibling access, and rejects suspended daemon", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = managerWith(store, mock.client, { maxDepth: 3 });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ALL_TOOLS, profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ALL_TOOLS, parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "sibling", cwd: "D:/tmp", tools: ["read"] });
  await assert.rejects(
    () => manager.bind({ name: "daemon", cwd: "D:/tmp", tools: ["task_status"], profile: "daemon" }),
    /Profile "daemon" is currently suspended/,
  );

  const synthTopo = createSyntheticTopology({ allowRootLeafWorkers: true });
  const workers = store.listWorkers();
  const limits = { maxDepth: 3, maxTotalWorkers: 12 };
  assert.deepEqual(descendants(workers, "root"), ["child"]);
  assert.equal(canObserve("root", "child", workers, synthTopo), true);
  assert.equal(canObserve("root", "sibling", workers, synthTopo), false);
  assert.equal(canObserve("child", "root", workers, synthTopo), false);

  assert.equal(canControl("root", "child", "status", workers, limits, { topology: synthTopo }).allowed, true);
  assert.equal(canControl("child", "sibling", "status", workers, limits, { topology: synthTopo }).allowed, false);
  assert.equal(canControl("child", "grand", "bind", workers, limits, { topology: synthTopo }).allowed, true);
  assert.equal(canControl("sibling", "child", "status", workers, limits, { topology: synthTopo }).allowed, false);
  assert.equal(canControl("sibling", "new", "bind", workers, limits, { topology: synthTopo }).allowed, false);

  await assert.rejects(manager.dispatchIpc("child", "status", { worker: "sibling" }), /403|non-descendant/);
});

test("unbind cascades to descendants and preserves offline history", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = managerWith(store, createMockRpcClient().client, { maxDepth: 3 });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ALL_TOOLS, parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "grand", cwd: "D:/tmp", tools: ["read"], parent: "child" });

  await manager.unbind("root");

  for (const name of ["root", "child", "grand"]) {
    assert.equal(store.getWorker(name)?.status, "offline", name);
  }
  assert.deepEqual(store.getWorker("child")?.children, []);
  assert.deepEqual(store.getWorker("grand")?.children, []);
});

test("panel entries and status text use depth-first tree prefixes", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = managerWith(store, createMockRpcClient().client);
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "a", cwd: "D:/tmp", tools: ["read"], parent: "root" });
  await manager.bind({ name: "b", cwd: "D:/tmp", tools: ["read"], parent: "root" });

  const entries = manager.getPanelEntries(0);
  assert.deepEqual(entries.map((entry) => entry.binding.name), ["root", "a", "b"]);
  assert.equal(entries[0]?.treePrefix, "");
  assert.equal(entries[1]?.treePrefix, "  ├─ ");
  assert.equal(entries[2]?.treePrefix, "  └─ ");

  const lines = await manager.status();
  assert.ok(lines.some((line) => line.startsWith("  ├─ a: binding=")));
  assert.ok(lines.some((line) => line.startsWith("  └─ b: binding=")));
});

test("parent settles to pending_idle while its subtree is active and returns to idle when it converges", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const parentMock = createMockRpcClient();
  const childMock = createMockRpcClient();
  const manager = createManager(store, parentMock.client, {
    allowedWorkerTools: ["read"],
    defaultTools: ["read"],
    createAdapter: (_options, name) =>
      createPiRpcAdapter(name === "child" ? childMock.client : parentMock.client),
  });
  await manager.bind({ name: "parent", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read"], parent: "parent" });
  await manager.dispatch({
    taskId: "T-PARENT", worker: "parent", goal: "Supervise", acceptance: ["done"], replyTo: "proxy",
  });
  store.updateWorker("child", { status: "running_tool", stateUpdatedAt: Date.now() });

  parentMock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "waiting on child" }], timestamp: 1_000, stopReason: "stop" },
  } as never);
  parentMock.emit({ type: "agent_settled", aborted: false } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getWorker("parent")?.status, "pending_idle");

  store.updateWorker("child", { status: "idle", stateUpdatedAt: Date.now() });
  childMock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "child done" }], timestamp: 2_000, stopReason: "stop" },
  } as never);
  childMock.emit({ type: "agent_settled", aborted: false } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getWorker("parent")?.status, "idle");
});
