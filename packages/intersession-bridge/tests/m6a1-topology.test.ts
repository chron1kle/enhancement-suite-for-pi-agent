import test from "node:test";
import assert from "node:assert/strict";
import type { RpcClientOptions } from "@earendil-works/pi-coding-agent";
import { AgyCliAdapter, stripAgyProviderPrefix } from "../src/agy-adapter.ts";
import { getDelegationArgumentCompletions } from "../src/autocomplete.ts";
import { formatTopologySnapshot } from "../src/ipc-tools.ts";
import { formatProxyControlSnapshot } from "../src/topology.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createMockRpcClient,
  createSyntheticTopology,
} from "./helpers.ts";

const ALL_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "edit",
  "write",
  "worker_bind",
  "worker_unbind",
  "worker_model",
  "delegate_task",
  "task_status",
  "task_steer",
  "task_abort",
  "worker_history",
  "worker_answer",
];

function createProdManager(
  overrides: {
    maxTotalWorkers?: number;
    maxDepth?: number;
    ipcUrl?: string;
    onSpawn?: (opts: RpcClientOptions) => void;
  } = {},
) {
  const { store, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const spawned: RpcClientOptions[] = [];
  const topology = createSyntheticTopology({
    allowRootLeafWorkers: false,
    maxTotalWorkers: overrides.maxTotalWorkers,
    maxDepth: overrides.maxDepth,
  });
  const manager = new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read", "bash", "edit", "write"],
    allowedWorkerTools: ALL_TOOLS,
    topology,
    profileTools: {
      orchestrator: ["read", "worker_bind", "delegate_task", "task_status"],
      worker: ["read", "bash", "edit", "write"],
      "read-only": ["read", "grep", "find", "ls"],
    },
    ipcUrl: overrides.ipcUrl ?? "http://127.0.0.1:41234",
    ...(overrides.maxTotalWorkers !== undefined ? { maxTotalWorkers: overrides.maxTotalWorkers } : {}),
    ...(overrides.maxDepth !== undefined ? { maxDepth: overrides.maxDepth } : {}),
    createClient: (opts) => {
      spawned.push(opts);
      overrides.onSpawn?.(opts);
      const mock = createMockRpcClient({ thinkingLevel: "xhigh" });
      return mock.client;
    },
  });
  return { store, context, manager, spawned };
}

test("production default (allowRootLeafWorkers=false) defaults proxy bind to orchestrator and blocks direct leaf binds", async () => {
  const { manager } = createProdManager();

  // Proxy omitting profile defaults to orchestrator
  const root = await manager.bind({ name: "orch-root", cwd: "D:/tmp" });
  assert.equal(root.profile, "orchestrator");
  assert.equal(root.parent, "proxy");
  assert.equal(root.depth, 1);

  // Proxy cannot directly bind leaf workers or read-only workers
  await assert.rejects(
    () => manager.bind({ name: "direct-leaf", cwd: "D:/tmp", profile: "worker" }),
    /proxy cannot bind leaf profile.*delegate through a parent-capable worker/i,
  );
  await assert.rejects(
    () => manager.bind({ name: "direct-ro", cwd: "D:/tmp", profile: "read-only" }),
    /proxy cannot bind leaf profile.*delegate through a parent-capable worker/i,
  );

  // Parent orchestrator omitting profile defaults to worker, and supports worker / read-only / orchestrator
  const leafDefault = await manager.bind({ name: "leaf-default", cwd: "D:/tmp", caller: "orch-root" });
  assert.equal(leafDefault.profile, "worker");
  assert.equal(leafDefault.parent, "orch-root");
  assert.equal(leafDefault.depth, 2);

  const leafRo = await manager.bind({
    name: "leaf-ro",
    cwd: "D:/tmp",
    caller: "orch-root",
    profile: "read-only",
  });
  assert.equal(leafRo.profile, "read-only");
  assert.equal(leafRo.depth, 2);

  const subOrch = await manager.bind({
    name: "sub-orch",
    cwd: "D:/tmp",
    caller: "orch-root",
    profile: "orchestrator",
  });
  assert.equal(subOrch.profile, "orchestrator");
  assert.equal(subOrch.depth, 2);
});

test("recursive orchestrator nesting (depth 3-4) succeeds without default maxDepth cap, emits [DEPTH_NOTICE], and keeps maxTotalWorkers/cycle guards", async () => {
  const { manager } = createProdManager();

  await manager.bind({ name: "o1", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.bind({ name: "o2", cwd: "D:/tmp", caller: "o1", profile: "orchestrator" });

  // Depth 2 orchestrator: no [DEPTH_NOTICE] yet
  const shallowProxySnap = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(shallowProxySnap, /currentMaxDepth=2/);
  assert.match(shallowProxySnap, /o2 \| depth=2 \| profile=orchestrator/);
  assert.doesNotMatch(shallowProxySnap, /\[DEPTH_NOTICE\]/);

  const shallowSubtreeSnap = formatTopologySnapshot(manager.getTopologySnapshot("o1"));
  assert.match(shallowSubtreeSnap, /currentMaxDepth=2/);
  assert.match(shallowSubtreeSnap, /o2 \[depth=2 status=/);
  assert.doesNotMatch(shallowSubtreeSnap, /\[DEPTH_NOTICE\]/);

  // Depth 3 orchestrator and depth 4 worker succeed with no default maxDepth cap
  const o3 = await manager.bind({ name: "o3", cwd: "D:/tmp", caller: "o2", profile: "orchestrator" });
  assert.equal(o3.depth, 3);
  const w4 = await manager.bind({ name: "w4", cwd: "D:/tmp", caller: "o3" });
  assert.equal(w4.profile, "worker");
  assert.equal(w4.depth, 4);

  const deepProxySnap = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(deepProxySnap, /currentMaxDepth=4/);
  assert.match(deepProxySnap, /o3 \| depth=3 \| profile=orchestrator/);
  assert.match(deepProxySnap, /w4 \| depth=4 \| profile=worker/);
  assert.match(
    deepProxySnap,
    /\[DEPTH_NOTICE\] Deep nesting detected \(depth >= 3\); audit whether intermediate pass-through coordinators can be consolidated\./,
  );

  const deepSubtreeSnap = formatTopologySnapshot(manager.getTopologySnapshot("o1"));
  assert.match(deepSubtreeSnap, /currentMaxDepth=4/);
  assert.match(deepSubtreeSnap, /o3 \[depth=3 status=/);
  assert.match(deepSubtreeSnap, /w4 \[depth=4 status=/);
  assert.match(
    deepSubtreeSnap,
    /\[DEPTH_NOTICE\] Deep nesting detected \(depth >= 3\); audit whether intermediate pass-through coordinators can be consolidated\./,
  );

  // Cycle check still rejects self-parenting or descendant parenting
  await assert.rejects(
    () => manager.bind({ name: "o1", cwd: "D:/tmp", parent: "o3", profile: "orchestrator" }),
    /already bound|already exists|cycle/i,
  );
  await manager.unbind("o1", { mode: "suspend" });
  await assert.rejects(
    () => manager.bind({ name: "o1", cwd: "D:/tmp", parent: "o3", profile: "orchestrator" }),
    /cycle/i,
  );

  // Default maxTotalWorkers = 12 caps active (non-offline) workers only
  const { manager: capManager, store: capStore } = createProdManager();
  await capManager.bind({ name: "root", cwd: "D:/tmp", profile: "orchestrator" });
  for (let i = 1; i <= 11; i++) {
    await capManager.bind({ name: `w-${i}`, cwd: "D:/tmp", caller: "root" });
  }
  await assert.rejects(
    () => capManager.bind({ name: "w-12", cwd: "D:/tmp", caller: "root" }),
    /Total worker limit reached \(12\)/,
  );

  // Unbinding historical workers (suspended) frees active slots while keeping them resumable
  await capManager.unbind("w-1", { mode: "suspend" });
  await capManager.unbind("w-2", { mode: "suspend" });
  assert.equal(capStore.getWorker("w-1")?.status, "offline");
  assert.equal(capStore.getWorker("w-2")?.status, "offline");
  const snapAfterUnbind = formatProxyControlSnapshot(capManager.getProxyControlSnapshotInput());
  assert.match(snapAfterUnbind, /quota: workers=10\/12/);

  await capManager.bind({ name: "w-12", cwd: "D:/tmp", caller: "root" });
  await capManager.bind({ name: "w-13", cwd: "D:/tmp", caller: "root" });
  assert.equal(capStore.listWorkers().length, 14, "historical offline records are preserved");

  // Active slots are full again (12/12): both new binds and offline re-binds are rejected
  await assert.rejects(
    () => capManager.bind({ name: "w-14", cwd: "D:/tmp", caller: "root" }),
    /Total worker limit reached \(12\)/,
  );
  await assert.rejects(
    () => capManager.bind({ name: "w-1", cwd: "D:/tmp", caller: "root" }),
    /Total worker limit reached \(12\)/,
  );
});

test("daemon profile is suspended across bind and autocomplete while historical state loads safely", async () => {
  const { manager } = createProdManager();
  await assert.rejects(
    () => manager.bind({ name: "obs", cwd: "D:/tmp", profile: "daemon" }),
    /Profile "daemon" is currently suspended\./,
  );

  const enabledProfiles = Object.values(createSyntheticTopology().profiles)
    .filter((p) => p.enabled !== false)
    .map((p) => ({ id: p.id, description: p.description }));
  const profileCompletions = getDelegationArgumentCompletions("bind name=x profile=", {
    workers: [],
    taskIds: [],
    profiles: enabledProfiles,
  });
  assert.ok(profileCompletions && profileCompletions.length > 0);
  assert.equal(
    profileCompletions.some((item) => item.value.includes("daemon")),
    false,
    "autocomplete must not offer daemon",
  );

  // Historical session snapshot containing a legacy daemon worker still loads without crashing
  const historicalEntry = {
    type: "custom",
    customType: "delegation-state",
    data: {
      mode: { enabled: true, epoch: 1, updatedAt: 1_700_000_000_000 },
      workers: {
        "legacy-daemon": {
          name: "legacy-daemon",
          cwd: "D:/tmp",
          status: "offline",
          profile: "daemon",
          backend: "pi-rpc",
          parent: "proxy",
          depth: 1,
          children: [],
          tools: ["read", "task_status"],
          boundAt: 1_700_000_000_000,
          lastSeen: 1_700_000_000_000,
          stateUpdatedAt: 1_700_000_000_000,
        },
      },
      tasks: {},
    },
  };
  const { store: legacyStore, context: legacyCtx } = createFakeStore([historicalEntry]);
  assert.doesNotThrow(() => legacyStore.load(legacyCtx));
  assert.equal(legacyStore.getWorker("legacy-daemon")?.profile, "daemon");
});

test("leaf workers (worker/read-only) cannot escalate control-plane tools and never receive IPC URL/token", async () => {
  const { manager, spawned } = createProdManager({ ipcUrl: "http://127.0.0.1:45678" });

  const orch = await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(orch.capabilityBook?.canSpawnSubworkers, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.env?.PI_DELEGATION_IPC_URL, "http://127.0.0.1:45678");
  assert.ok(spawned[0]?.env?.PI_DELEGATION_IPC_TOKEN, "orchestrator must receive IPC token");

  // Leaf worker with explicit control-plane tool escalation must be rejected
  await assert.rejects(
    () =>
      manager.bind({
        name: "bad-leaf",
        cwd: "D:/tmp",
        caller: "orch",
        profile: "worker",
        tools: ["read", "worker_bind"],
      }),
    /cannot be granted control-plane tools \[worker_bind\]/i,
  );
  await assert.rejects(
    () =>
      manager.bind({
        name: "bad-ro",
        cwd: "D:/tmp",
        caller: "orch",
        profile: "read-only",
        tools: ["read", "delegate_task", "task_status"],
      }),
    /cannot be granted control-plane tools \[delegate_task, task_status\]/i,
  );

  // Legitimate worker and read-only leaves receive NO IPC URL and NO IPC token
  const leaf = await manager.bind({ name: "good-leaf", cwd: "D:/tmp", caller: "orch", profile: "worker" });
  const ro = await manager.bind({ name: "good-ro", cwd: "D:/tmp", caller: "orch", profile: "read-only" });
  assert.equal(leaf.capabilityBook?.canSpawnSubworkers, false);
  assert.equal(ro.capabilityBook?.canSpawnSubworkers, false);

  assert.equal(spawned.length, 3);
  for (const leafSpawn of [spawned[1], spawned[2]]) {
    assert.equal(leafSpawn?.env?.PI_DELEGATION_IPC_URL, undefined);
    assert.equal(leafSpawn?.env?.PI_DELEGATION_IPC_TOKEN, undefined);
    assert.equal("PI_DELEGATION_IPC_URL" in (leafSpawn?.env ?? {}), false);
    assert.equal("PI_DELEGATION_IPC_TOKEN" in (leafSpawn?.env ?? {}), false);
  }
});

test("default thinkingLevel is xhigh for pi-rpc and optional/policy-driven for agy-cli", async () => {
  // 1. pi-rpc defaults to --thinking xhigh when omitted
  const { manager, spawned } = createProdManager();
  await manager.bind({ name: "orch-xhigh", cwd: "D:/tmp", profile: "orchestrator" });
  const args = spawned[0]?.args ?? [];
  const thinkingIdx = args.indexOf("--thinking");
  assert.ok(thinkingIdx >= 0, "pi-rpc args must include --thinking");
  assert.equal(args[thinkingIdx + 1], "xhigh");

  // 2. stripAgyProviderPrefix returns undefined without fallback when no model is supplied
  assert.equal(stripAgyProviderPrefix(undefined), undefined);
  assert.equal(stripAgyProviderPrefix("synth-cli-xhigh"), "synth-cli-xhigh");
  assert.equal(stripAgyProviderPrefix("agy/synth-cli-low"), "synth-cli-low");

  const normalizeTierModel = (raw: string | undefined, thinking?: string): string | undefined => {
    const trimmed = stripAgyProviderPrefix(raw);
    if (!trimmed) return "synth-cli-xhigh";
    if (trimmed === "synth-cli-bare") {
      return `synth-cli-${thinking ?? "xhigh"}`;
    }
    return trimmed;
  };

  // 3. AgyCliAdapter passes policy defaultModel/defaultThinkingLevel when configured
  const capturedArgs: string[][] = [];
  const adapter = new AgyCliAdapter({
    cwd: "D:/tmp",
    profile: "worker",
    tools: ["read"],
    defaultModel: "synth-cli-xhigh",
    defaultThinkingLevel: "xhigh",
    normalizeModel: normalizeTierModel,
    runner: async (req) => {
      capturedArgs.push(req.args);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ status: "SUCCESS", response: "ok", conversation_id: "conv-xhigh-1" }),
        stderr: "",
      };
    },
  });
  await adapter.start();
  await adapter.promptAndWait("ping");
  assert.equal(capturedArgs.length, 1);
  const agyArgs = capturedArgs[0]!;
  assert.equal(agyArgs[agyArgs.indexOf("--model") + 1], "synth-cli-xhigh");
  assert.equal(agyArgs[agyArgs.indexOf("--effort") + 1], "xhigh");

  // 4. Bare model with policy normalizer & explicit thinkingLevel="high" normalizes to -high + --effort high
  const capturedHigh: string[][] = [];
  const adapterHigh = new AgyCliAdapter({
    cwd: "D:/tmp",
    profile: "worker",
    tools: ["read"],
    model: "agy/synth-cli-bare",
    thinkingLevel: "high",
    normalizeModel: normalizeTierModel,
    runner: async (req) => {
      capturedHigh.push(req.args);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ status: "SUCCESS", response: "ok", conversation_id: "conv-high-1" }),
        stderr: "",
      };
    },
  });
  await adapterHigh.start();
  await adapterHigh.promptAndWait("ping");
  assert.equal(capturedHigh.length, 1);
  const highArgs = capturedHigh[0]!;
  assert.equal(highArgs[highArgs.indexOf("--model") + 1], "synth-cli-high");
  assert.equal(highArgs[highArgs.indexOf("--effort") + 1], "high");
});
