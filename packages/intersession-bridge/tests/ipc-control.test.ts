import assert from "node:assert/strict";
import test from "node:test";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

const ALL_TOOLS = [
  "read", "bash", "task_status", "worker_bind", "worker_unbind", "task_steer",
  "task_abort", "worker_history", "worker_answer", "delegate_task", "worker_model",
];

async function post(url: string, action: string, token: string, body: Record<string, unknown> = {}) {
  return fetch(`${url}/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("loopback IPC authenticates, enforces ACL, and delegates through the parent worker", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ALL_TOOLS,
    maxDepth: 3,
  });
  await manager.bind({
    name: "root", cwd: "D:/tmp", tools: ALL_TOOLS, profile: "orchestrator",
  });
  const token = manager.issueIpcToken("root");
  const server = new DelegationIpcServer(
    (value) => manager.resolveIpcCaller(value),
    (caller, action, args) => manager.dispatchIpc(caller, action, args),
  );
  const url = await server.start();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const invalid = await post(url, "subtree", "bad-token");
    assert.equal(invalid.status, 401);

    const subtree = await post(url, "subtree", token);
    assert.equal(subtree.status, 200);
    const snapshot = (await subtree.json()) as { ok: boolean; result: { caller: string } };
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.result.caller, "root");

    const bound = await post(url, "bind", token, { name: "sub", cwd: "D:/tmp", profile: "worker" });
    assert.equal(bound.status, 200);
    assert.equal(store.getWorker("sub")?.parent, "root");

    const delegated = await post(url, "delegate", token, {
      worker: "sub", taskId: "T-IPC", goal: "Do work", acceptance: ["done"], blocking: false,
    });
    assert.equal(delegated.status, 200);
    assert.equal(store.getTask("T-IPC")?.spec.replyTo, "root");

    const status = await post(url, "status", token, { worker: "sub" });
    assert.equal(status.status, 200);

    await manager.bind({ name: "sibling", cwd: "D:/tmp", tools: ["read"] });
    const forbidden = await post(url, "status", token, { worker: "sibling" });
    assert.equal(forbidden.status, 403);
  } finally {
    await server.stop();
  }
  assert.equal(server.isRunning(), false);
});

test("subworker notices route to an online parent and fall back to proxy when offline", async () => {
  const { store } = createFakeStore();
  const routed: Array<{ parent: string; kind: string }> = [];
  const manager = createManager(store, createMockRpcClient().client, {
    allowedWorkerTools: ["read"],
    defaultTools: ["read"],
    onParentNotice: (parent, _text, kind) => {
      routed.push({ parent, kind });
    },
  });
  await manager.bind({ name: "parent", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read"], parent: "parent" });

  assert.equal(await manager.notifyParent("child", "notice", "settled"), true);
  assert.deepEqual(routed, [{ parent: "parent", kind: "settled" }]);

  await manager.unbind("parent");
  assert.equal(await manager.notifyParent("child", "notice", "error"), false);
  assert.equal(routed.length, 1);
});
