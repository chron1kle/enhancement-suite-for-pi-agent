import assert from "node:assert/strict";
import test from "node:test";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import type { PolicyActionRequest } from "../src/spi.ts";
import { canControl } from "../src/topology.ts";
import type { WorkerBinding } from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

const LIMITS = { maxTotalWorkers: 12 };

function worker(name: string, profile: string): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile,
    status: "idle",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
  };
}

test("canControl gates policy_action on explicit allowPolicyAction grant", () => {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.actor = {
    id: "actor",
    tools: ["read"],
    allowPolicyAction: true,
    allowedIpcActions: [],
  };
  topology.profiles.plain = {
    id: "plain",
    tools: ["read"],
    allowedIpcActions: ["policy_action", "status", "steer"],
  };
  topology.profiles.disabled = {
    id: "disabled",
    tools: ["read"],
    enabled: false,
    allowPolicyAction: true,
  };
  const workers = [
    worker("a", "actor"),
    worker("p", "plain"),
    worker("d", "disabled"),
  ];

  assert.equal(canControl("a", "", "policy_action", workers, LIMITS, { topology }).allowed, true);
  assert.equal(canControl("proxy", "", "policy_action", workers, LIMITS, { topology }).allowed, true);

  const plain = canControl("p", "", "policy_action", workers, LIMITS, { topology });
  assert.equal(plain.allowed, false);
  assert.match(plain.reason ?? "", /allowPolicyAction/);

  const disabled = canControl("d", "", "policy_action", workers, LIMITS, { topology });
  assert.equal(disabled.allowed, false);
  assert.match(disabled.reason ?? "", /disabled/);

  const unknown = canControl("ghost", "", "policy_action", workers, LIMITS, { topology });
  assert.equal(unknown.allowed, false);
  assert.match(unknown.reason ?? "", /Unknown caller/);
});

test("dispatchIpc policy_action validates payload and forwards caller/profile", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const requests: PolicyActionRequest[] = [];
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.actor = { id: "actor", tools: ["read"], allowPolicyAction: true };
  const manager = createManager(store, createMockRpcClient().client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    onPolicyAction: (request) => {
      requests.push(request);
      return { handled: true, action: request.action };
    },
  }));
  await manager.bind({ name: "a", cwd: "D:/tmp", profile: "actor", tools: ["read"] });
  await manager.bind({ name: "p", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  const result = (await manager.dispatchIpc("a", "policy_action", {
    action: "custom",
    payload: { key: 1 },
  })) as { handled: boolean; action: string };
  assert.deepEqual(result, { handled: true, action: "custom" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.worker, "a");
  assert.equal(requests[0]!.profile, "actor");
  assert.equal(requests[0]!.action, "custom");
  assert.deepEqual(requests[0]!.payload, { key: 1 });

  const trimmed = (await manager.dispatchIpc("a", "policy_action", {
    action: "  padded  ",
    payload: { key: 2 },
  })) as { handled: boolean; action: string };
  assert.deepEqual(trimmed, { handled: true, action: "padded" });
  assert.equal(requests[1]!.action, "padded", "policy action names are trimmed");

  await assert.rejects(
    () => manager.dispatchIpc("a", "policy_action", { action: "  " }),
    /non-empty action string/,
  );
  await assert.rejects(
    () => manager.dispatchIpc("a", "policy_action", { action: "x", payload: [] }),
    /plain object or undefined/,
  );
  await assert.rejects(
    () => manager.dispatchIpc("p", "policy_action", { action: "x" }),
    /allowPolicyAction|Unknown worker/,
  );
  manager.dispose();
});

test("dispatchIpc policy_action reports missing handler clearly", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.actor = { id: "actor", tools: ["read"], allowPolicyAction: true };
  const manager = createManager(store, createMockRpcClient().client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({ topology }));
  await manager.bind({ name: "a", cwd: "D:/tmp", profile: "actor", tools: ["read"] });

  await assert.rejects(
    () => manager.dispatchIpc("a", "policy_action", { action: "orphan" }),
    /No policy action handler is mounted/,
  );
  manager.dispose();
});

test("POST policy-action routes enforce auth and profile grant", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const seen: string[] = [];
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.actor = { id: "actor", tools: ["read"], allowPolicyAction: true };
  const manager = createManager(store, createMockRpcClient().client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    onPolicyAction: (request) => {
      seen.push(request.action);
      return { ok: true };
    },
  }));
  await manager.bind({ name: "a", cwd: "D:/tmp", profile: "actor", tools: ["read"] });
  await manager.bind({ name: "p", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  const server = new DelegationIpcServer(
    (token) => manager.resolveIpcCaller(token),
    (caller, action, args) => manager.dispatchIpc(caller, action, args),
  );
  const url = await server.start();
  const post = (route: string, token: string) =>
    fetch(`${url}/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "ping", payload: { n: 1 } }),
    });

  try {
    for (const route of ["ipc/policy-action", "policy-action", "policy_action"]) {
      assert.equal((await post(route, "bad-token")).status, 401, `${route} auth`);
      const ok = await post(route, manager.issueIpcToken("a"));
      assert.equal(ok.status, 200, `${route} granted`);
      assert.deepEqual(await ok.json(), { ok: true, result: { ok: true } });
      assert.equal((await post(route, manager.issueIpcToken("p"))).status, 403, `${route} denied`);
    }
    assert.equal(seen.length, 3);
  } finally {
    await server.stop();
    manager.dispose();
  }
});
