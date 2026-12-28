/**
 * P1-C cross-repo contract: real BR_WT WorkerManager topology + real BridgeHost.deliverAdvisory.
 *
 * No mocks of `selfCompaction` or `deliverAdvisory`: the host comes from the real bridge
 * extension (`delegationPolicyExtension`), its topology comes from the real WorkerManager
 * `listWorkers()` / `getWorkersHealthSnapshot()`, and delivery goes through the real
 * `BridgeHost.deliverAdvisory` -> `WorkerManager.advisorySteer` -> pi-rpc adapter chain.
 *
 * Run against the promoted bridge repo (or override via `PI_BRIDGE_ROOT`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {resolvePatrolHighWaterTargets} from "../src/daemon-runtime.ts";

const BR_WT =
  process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;
const ENV_KEYS = [
  "PI_DELEGATION_ROLE",
  "PI_DELEGATION_IPC_URL",
  "PI_DELEGATION_IPC_TOKEN",
  "PI_DELEGATION_WORKER_NAME",
  "PI_DELEGATION_PROFILE",
  "PI_BRIDGE_POLICY_CONFIG",
  "PI_DELEGATION_PROFILE_DIR",
  "PI_DELEGATION_SESSIONS_DIR",
  "PI_DELEGATION_LEDGER_PATH",
] as const;

type AnyRecord = Record<string, any>;
const load = async (rel: string): Promise<AnyRecord> =>
  (await import(pathToFileURL(join(BR_WT, rel)).href)) as AnyRecord;

test("P1-C-17: real BR_WT topology + real BridgeHost.deliverAdvisory caller contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p1c-cross-repo-"));
  const savedEnv = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  process.env.PI_DELEGATION_LEDGER_PATH = join(dir, "ledger.jsonl");

  const [
    bridge,
    helpers,
    workerManagerMod,
    runtimeAdapterMod,
  ] = await Promise.all([
    load("src/index.ts"),
    load("tests/helpers.ts"),
    load("src/worker-manager.ts"),
    load("src/runtime-adapter.ts"),
  ]);

  const baseTopology = helpers.createSyntheticTopology({ allowRootLeafWorkers: true }) as AnyRecord;
  const topology: AnyRecord = {
    ...baseTopology,
    profiles: {
      ...baseTopology.profiles,
      daemon: {
        ...baseTopology.profiles.daemon,
        enabled: true,
        disabledReason: undefined,
        resident: true,
        residentDefaultName: "daemon",
        controlPlane: true,
        canAdviseRoot: true,
        advisoryHeader: "[Steer from Daemon]",
        observationScope: "all",
        allowedParents: [baseTopology.rootActor ?? "proxy", "orchestrator"],
        allowedIpcActions: ["subtree", "status", "history", "advisory_steer"],
      },
    },
  };

  const { store } = helpers.createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const daemonMock = helpers.createMockRpcClient();
  const leafMock = helpers.createMockRpcClient();
  const steerCalls: string[] = [];
  const rootAdvisoryCalls: string[] = [];
  const wrap = (mock: AnyRecord, calls?: string[]): AnyRecord => {
    const base = runtimeAdapterMod.createPiRpcAdapter(mock.client);
    return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      backend: "pi-rpc",
      capabilities: { ...base.capabilities, liveSteer: true },
      steer: async (message: string) => {
        calls?.push(message);
        return base.steer(message);
      },
    });
  };

  const testManager = helpers.createManager(store, daemonMock.client, {
    topology,
    allowedWorkerTools: ["read", "advisory_steer", "compact_prepare", "compact_commit"],
    defaultTools: ["read"],
    onRootAdvisory: (adv: { text: string }) => {
      rootAdvisoryCalls.push(adv.text);
      return true;
    },
    createAdapter: (_options: AnyRecord, name: string) =>
      name === "leaf-w" ? wrap(leafMock, steerCalls) : wrap(daemonMock),
  });
  await testManager.bind({ name: "daemon", cwd: dir, profile: "daemon", tools: ["read"] });
  await testManager.bind({ name: "leaf-w", cwd: dir, profile: "worker", tools: ["read", "compact_prepare", "compact_commit"] });
  await testManager.bind({ name: "leaf-nc", cwd: dir, profile: "worker", tools: ["read"] });
  leafMock.setState({ isStreaming: true });
  store.updateWorker("leaf-w", {
    contextUsage: { usedTokens: 380_000, updatedAt: Date.now() },
  });

  // Route the real BridgeHost's internal manager methods onto the isolated test manager
  // (same pattern as BR_WT's own P1-C test); neither deliverAdvisory nor selfCompaction is mocked.
  const WM = workerManagerMod.WorkerManager as AnyRecord;
  const originalAdvisorySteer = WM.prototype.advisorySteer;
  const originalListWorkers = WM.prototype.listWorkers;
  const originalHealth = WM.prototype.getWorkersHealthSnapshot;
  WM.prototype.advisorySteer = function (...args: unknown[]) {
    return originalAdvisorySteer.apply(testManager, args);
  };
  WM.prototype.listWorkers = function () {
    return originalListWorkers.call(testManager);
  };
  WM.prototype.getWorkersHealthSnapshot = function () {
    return originalHealth.call(testManager);
  };

  try {
    bridge.resetBridgeSpiRegistry();
    const pi: AnyRecord = {
      registerTool: () => {},
      registerCommand: () => {},
      registerShortcut: () => {},
      on: () => () => {},
      appendEntry: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      hasUI: false,
      events: new Map(),
    };
    bridge.default(pi);
    bridge.getBridgeSpiRegistry().registerPolicy(
      helpers.createSyntheticModePolicy({ topology, profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const host = bridge.getBridgeSpiRegistry().getActiveHost() as AnyRecord;
    assert.ok(host?.deliverAdvisory, "real BridgeHost.deliverAdvisory must exist");
    assert.equal(typeof host.listWorkers, "function");
    assert.equal(typeof host.getWorkersHealthSnapshot, "function");

    const listed = host.listWorkers();
    const snapshot = host.getWorkersHealthSnapshot();
    assert.ok(listed.some((w: AnyRecord) => w.name === "leaf-w"), "real listWorkers sees leaf-w");
    const leafHealth = snapshot.find((w: AnyRecord) => w.name === "leaf-w");
    assert.ok(leafHealth, "real getWorkersHealthSnapshot sees leaf-w");
    assert.equal(leafHealth.contextTokens, 380_000);
    const noCompact = snapshot.find((w: AnyRecord) => w.name === "leaf-nc");
    assert.equal(leafHealth.selfCompaction, true, "real WorkerManager exposes selfCompaction");
    assert.equal(
      listed.find((w: AnyRecord) => w.name === "leaf-w")?.selfCompaction,
      true,
      "real listWorkers exposes selfCompaction",
    );
    assert.equal(noCompact?.selfCompaction, true, "explicit tools whitelist retains policy-authorized self-compaction governance tools");

    const routes = resolvePatrolHighWaterTargets(
      {
        contextTokens: 380_000,
        overLimitWorkers: ["leaf-w"],
        peakByWorker: { "leaf-w": 380_000 },
      },
      host,
    );
    assert.equal(routes.length, 1);
    assert.equal(routes[0]!.target, "proxy", "M10.2 P1-C: leaf without parent orchestrator routes to rootActor");
    assert.equal(routes[0]!.routedToParent, false);
    assert.equal(routes[0]!.degradedToRoot, true);
    assert.match(routes[0]!.message, /下属越限节点 `leaf-w`/);
    assert.match(routes[0]!.message, /非接收者自身高水位/);
    assert.match(routes[0]!.message, /worker_history\(skeleton=true\)/);
    assert.match(routes[0]!.message, /context_guidance/);
    const degraded = resolvePatrolHighWaterTargets(
      { contextTokens: 380_000, overLimitWorkers: ["leaf-nc"] },
      host,
    );
    assert.equal(degraded[0]!.target, "proxy", "real selfCompaction=false leaf degrades to rootActor");
    assert.match(degraded[0]!.message, /非接收者自身高水位/);

    const delivered = (await host.deliverAdvisory(routes[0]!.target, routes[0]!.message, {
      caller: "daemon",
      urgent: false,
    })) as AnyRecord;
    assert.equal(delivered.ok, true);
    assert.equal(delivered.result?.caller, "daemon");
    assert.equal(delivered.result?.delivered, true);
    assert.equal(delivered.result?.worker, routes[0]!.target);
    assert.equal(delivered.result?.mode, "root");
    assert.match(rootAdvisoryCalls.at(-1) ?? "", /\[Steer from Daemon\] from=daemon/);
  } finally {
    WM.prototype.advisorySteer = originalAdvisorySteer;
    WM.prototype.listWorkers = originalListWorkers;
    WM.prototype.getWorkersHealthSnapshot = originalHealth;
    try {
      bridge.getBridgeSpiRegistry().reset?.();
    } catch {
      // ignore teardown races
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
