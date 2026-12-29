import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { derivePermissionIntent, PI_RPC_PRIMITIVES, piRpcBackendPlugin } from "../src/backend-registry.ts";
import { deriveEffectiveCapabilityBook } from "../src/capability-book.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { canControl } from "../src/topology.ts";
import { normalizeLeafWebModel } from "../src/worker-manager.ts";
import type { ModelStrategyProvider, ProfilePolicySpec } from "../src/spi.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

function readSchema(rel: string): any {
  return JSON.parse(readFileSync(join(process.cwd(), rel), "utf8"));
}

function createZeroToolProfile(overrides: Partial<ProfilePolicySpec> = {}): ProfilePolicySpec {
  return {
    id: "qa-lite",
    description: "Pure Q&A zero-tool profile",
    tools: [],
    readOnly: true,
    canSpawnChildren: false,
    controlPlane: false,
    allowedParents: ["proxy", "orchestrator"],
    noTools: true,
    noExtensions: true,
    selfCompaction: false,
    branchMemoryEnabled: false,
    branchMemoryLight: false,
    contextPhaseControl: false,
    isolatedModelChain: true,
    ...overrides,
  };
}

function createIsolatedStrategy(
  impl: Partial<ModelStrategyProvider> = {},
): ModelStrategyProvider {
  return {
    preferredModel: "synth/default-coding",
    fallbackModel: "synth/default-fallback",
    cooldownMs: 60_000,
    getPriorityChain: () => [],
    getProfileChains: () => ({}),
    isPreferredModel: () => false,
    isFallbackModel: () => false,
    isInCooldown: () => false,
    isModelInCooldown: () => false,
    getActiveCooldowns: () => [],
    getCooldownStatus: () => ({
      active: false,
      model: "",
      fallbackModel: "",
      remainingMs: 0,
      activeCooldowns: [],
    }),
    clearCooldown: () => {},
    selectDefaultModel: () => ({}),
    clampThinkingLevel: (requested) => requested,
    recordError: () => ({ triggered: false }),
    recordManualFallback: () => ({ triggered: false }),
    shouldRecoverToPreferred: () => undefined,
    ...impl,
  };
}

test("M10.14 U1-A (1A): schema & SPI expose optional capability flags and stay backward compatible", () => {
  const schema = readSchema(join("schemas", "mode-policy.schema.json"));
  const props = schema.$defs.ProfilePolicySpec.properties;
  assert.equal(schema.$defs.ProfilePolicySpec.additionalProperties, false);
  assert.deepEqual(props.noTools, { type: "boolean" });
  assert.deepEqual(props.noExtensions, { type: "boolean" });
  assert.deepEqual(props.selfCompaction, { type: "boolean" });
  assert.deepEqual(props.isolatedModelChain, { type: "boolean" });

  // Capability flags are optional; omitting them leaves legacy defaults intact.
  const required: string[] = schema.$defs.ProfilePolicySpec.required;
  assert.equal(required.includes("noTools"), false);
  assert.equal(required.includes("noExtensions"), false);
  assert.equal(required.includes("selfCompaction"), false);
  assert.equal(required.includes("isolatedModelChain"), false);

  const bookDefault = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "compact_prepare", "compact_commit"],
    profilePolicy: { id: "worker", tools: ["read", "compact_prepare", "compact_commit"] },
  });
  assert.equal(bookDefault.selfCompaction, true);

  for (const override of [
    { selfCompaction: false },
    { noExtensions: true },
    { noTools: true },
  ] as const) {
    const book = deriveEffectiveCapabilityBook({
      backend: "pi-rpc",
      profile: "qa-lite",
      primitives: PI_RPC_PRIMITIVES,
      requestedTools: ["compact_prepare", "compact_commit"],
      profilePolicy: { id: "qa-lite", tools: ["compact_prepare", "compact_commit"], ...override },
    });
    assert.equal(book.selfCompaction, false, `expected selfCompaction=false for ${JSON.stringify(override)}`);
  }
});

test("M10.14 U1-A (1A): backend-registry emits --no-tools and --no-extensions for zero-tool / zero-extension adapters", () => {
  let capturedArgs: string[] | undefined;
  const mock = createMockRpcClient();
  const profile = createZeroToolProfile();
  const permissions = derivePermissionIntent("qa-lite", [], undefined, profile);
  piRpcBackendPlugin.createAdapter({
    workerName: "qa-1",
    cwd: "D:/tmp",
    profile: "qa-lite",
    profileDir: "D:/tmp",
    systemPromptPath: "D:/tmp/qa.md",
    permissions,
    noTools: true,
    noExtensions: true,
    env: {},
    createPiClient: (opts) => {
      capturedArgs = opts.args;
      return mock.client;
    },
  });
  assert.ok(capturedArgs, "expected createPiClient to receive args");
  assert.ok(capturedArgs.includes("--no-tools"), "expected --no-tools in pi-rpc args");
  assert.equal(capturedArgs.includes("--tools"), false, "must not pass --tools when noTools=true");
  assert.ok(capturedArgs.includes("--no-extensions"), "expected --no-extensions in pi-rpc args");

  // Default non-empty tool set keeps legacy --tools <csv> behavior without --no-extensions.
  let legacyArgs: string[] | undefined;
  const legacyPermissions = derivePermissionIntent("worker", ["read", "grep"]);
  piRpcBackendPlugin.createAdapter({
    workerName: "w-1",
    cwd: "D:/tmp",
    profile: "worker",
    profileDir: "D:/tmp",
    systemPromptPath: "D:/tmp/w.md",
    permissions: legacyPermissions,
    env: {},
    createPiClient: (opts) => {
      legacyArgs = opts.args;
      return mock.client;
    },
  });
  assert.ok(legacyArgs);
  assert.equal(legacyArgs.includes("--no-tools"), false);
  assert.equal(legacyArgs.includes("--no-extensions"), false);
  assert.equal(legacyArgs[legacyArgs.indexOf("--tools") + 1], "read,grep");
});

test("M10.14 U1-A (1A): WorkerManager binds noTools/noExtensions profile with empty tools, protected env, and blocks tool escalation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m1014-zero-"));
  const prevSelfCompactDisabled = process.env.PI_SELF_COMPACTION_DISABLED;
  const prevBranchEnabled = process.env.PI_BRANCH_MEMORY_ENABLED;
  const prevBranchLight = process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
  const prevPhaseControl = process.env.PI_CONTEXT_PHASE_CONTROL;
  try {
    process.env.PI_BRANCH_MEMORY_ENABLED = "1";
    process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "1";
    process.env.PI_CONTEXT_PHASE_CONTROL = "1";

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "qa-model" },
      availableModels: [
        { provider: "synth", id: "qa-model", name: "QA Model", reasoning: true, contextWindow: 128000 },
      ],
    });
    let capturedEnv: Record<string, string | undefined> | undefined;
    let capturedArgs: string[] | undefined;

    const topology = createSyntheticTopology({ allowRootLeafWorkers: false });
    topology.profiles["qa-lite"] = createZeroToolProfile();
    const strategy = createIsolatedStrategy({
      selectDefaultModel: (_catalog, profile) =>
        profile === "qa-lite" ? { model: "synth/qa-model", preferredModel: "synth/qa-model" } : {},
    });
    const policy = createSyntheticModePolicy({
      profileDir: dir,
      topology,
      modelStrategy: strategy,
      extraWorkerEnv: () => ({
        // Attempt to override core security env keys; kernel must ignore these.
        PI_SELF_COMPACTION_DISABLED: "0",
        PI_BRANCH_MEMORY_DISABLED: "0",
        PI_BRANCH_MEMORY_ENABLED: "1",
        PI_BRANCH_MEMORY_LIGHT_MODE: "1",
        PI_CONTEXT_PHASE_CONTROL: "1",
        PI_DELEGATION_WORKER_TOOLS: "bash,edit",
        SAFE_CUSTOM_FLAG: "ok",
      }),
    });

    const manager = createManager(store, mock.client, {
      allowRootLeafWorkers: false,
      createClient: (opts) => {
        capturedEnv = opts.env;
        capturedArgs = opts.args;
        return mock.client;
      },
    });
    manager.applyPolicy(policy);

    // Reject explicit non-empty tools injection on a noTools=true profile.
    await assert.rejects(
      () => manager.bind({ name: "qa-bad", cwd: dir, profile: "qa-lite", tools: ["read"] }),
      /noTools=true/,
    );

    const bound = await manager.bind({ name: "qa-ok", cwd: dir, profile: "qa-lite" });
    assert.deepEqual(bound.tools, []);
    assert.equal(bound.capabilityBook?.selfCompaction, false);
    assert.deepEqual(bound.capabilityBook?.effectiveWorkerTools, []);

    assert.ok(capturedArgs);
    assert.ok(capturedArgs.includes("--no-tools"));
    assert.equal(capturedArgs.includes("--tools"), false);
    assert.ok(capturedArgs.includes("--no-extensions"));

    assert.ok(capturedEnv);
    assert.equal(capturedEnv.PI_DELEGATION_WORKER_TOOLS, "");
    assert.equal(capturedEnv.PI_SELF_COMPACTION_DISABLED, "1");
    assert.equal(capturedEnv.PI_BRANCH_MEMORY_DISABLED, "1");
    assert.equal(capturedEnv.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv.PI_BRANCH_MEMORY_LIGHT_MODE, "0");
    assert.equal(capturedEnv.PI_CONTEXT_PHASE_CONTROL, undefined);
    assert.equal(capturedEnv.SAFE_CUSTOM_FLAG, "ok");

    manager.dispose();
  } finally {
    if (prevSelfCompactDisabled === undefined) delete process.env.PI_SELF_COMPACTION_DISABLED;
    else process.env.PI_SELF_COMPACTION_DISABLED = prevSelfCompactDisabled;
    if (prevBranchEnabled === undefined) delete process.env.PI_BRANCH_MEMORY_ENABLED;
    else process.env.PI_BRANCH_MEMORY_ENABLED = prevBranchEnabled;
    if (prevBranchLight === undefined) delete process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
    else process.env.PI_BRANCH_MEMORY_LIGHT_MODE = prevBranchLight;
    if (prevPhaseControl === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
    else process.env.PI_CONTEXT_PHASE_CONTROL = prevPhaseControl;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.14 U1-A (2A): topology allows proxy and orchestrator to bind allowed non-resident leaf and forbids child spawning", () => {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: false });
  topology.profiles["qa-lite"] = createZeroToolProfile();
  topology.profiles.orchestrator!.allowedChildProfiles = [
    ...(topology.profiles.orchestrator!.allowedChildProfiles ?? []),
    "qa-lite",
  ];
  const limits = { maxTotalWorkers: 12, maxDepth: 4 };

  // rootActor ("proxy") can bind directly when allowedParents includes "proxy".
  const fromProxy = canControl("proxy", "qa-1", "bind", [], limits, {
    parent: "proxy",
    profile: "qa-lite",
    allowRootLeafWorkers: false,
    topology,
  });
  assert.equal(fromProxy.allowed, true);

  const orchBinding = {
    name: "orch-1",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "orchestrator",
    status: "idle" as const,
    lifecycle: "active" as const,
    parent: "proxy",
    children: [],
    depth: 1,
    boundAt: Date.now(),
    lastSeen: Date.now(),
    stateUpdatedAt: Date.now(),
  };

  // orchestrator can also bind qa-lite when allowedChildProfiles/allowedParents permit it.
  const fromOrch = canControl("orch-1", "qa-2", "bind", [orchBinding], limits, {
    parent: "orch-1",
    profile: "qa-lite",
    allowRootLeafWorkers: false,
    topology,
  });
  assert.equal(fromOrch.allowed, true);

  const qaBinding = {
    name: "qa-1",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: [],
    backend: "pi-rpc",
    profile: "qa-lite",
    status: "idle" as const,
    lifecycle: "active" as const,
    parent: "proxy",
    children: [],
    depth: 1,
    boundAt: Date.now(),
    lastSeen: Date.now(),
    stateUpdatedAt: Date.now(),
  };

  // canSpawnChildren=false strictly prevents spawning any child under qa-1.
  const childAttempt = canControl("qa-1", "child-1", "bind", [qaBinding], limits, {
    parent: "qa-1",
    profile: "worker",
    allowRootLeafWorkers: false,
    topology,
  });
  assert.equal(childAttempt.allowed, false);
});

test("M10.14 U1-A (3A): isolatedModelChain skips -web -> -studio rewrite and fails loudly without leaking adapter or stopping latch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m1014-iso-"));
  try {
    // Pure helper check: isolatedModelChain=true bypasses -web -> -studio rewrite.
    assert.equal(
      normalizeLeafWebModel("synth/sample-web", "qa-lite", createZeroToolProfile()),
      "synth/sample-web",
    );
    assert.equal(
      normalizeLeafWebModel(
        "synth/sample-web",
        "worker",
        createZeroToolProfile({ id: "worker", isolatedModelChain: false }),
      ),
      "synth/sample-studio",
    );

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    let stopCount = 0;
    const makeClient = (overrides: { model?: { provider: string; id: string } } = {}) => {
      const m = createMockRpcClient({
        model: overrides.model ?? { provider: "synth", id: "default-coding" },
        availableModels: [
          { provider: "synth", id: "default-coding", name: "Default Coding", reasoning: true, contextWindow: 128000 },
          { provider: "synth", id: "sample-web", name: "Sample Web", reasoning: true, contextWindow: 128000 },
        ],
      });
      const origStop = m.client.stop.bind(m.client);
      m.client.stop = async () => {
        stopCount += 1;
        await origStop();
      };
      return m;
    };

    let currentMock = makeClient();
    let mode: "empty" | "throw" | "ok" = "empty";
    let explicitWebModel = false;
    const seenBindModels: Array<string | undefined> = [];
    const topology = createSyntheticTopology({ allowRootLeafWorkers: false });
    topology.profiles["qa-lite"] = createZeroToolProfile();
    const strategy = createIsolatedStrategy({
      selectDefaultModel: () => {
        if (mode === "throw") throw new Error("boom-select");
        if (mode === "empty") return {};
        return { model: "synth/sample-web", preferredModel: "synth/sample-web" };
      },
    });
    const manager = createManager(store, currentMock.client, {
      allowRootLeafWorkers: false,
      createClient: () => {
        currentMock = makeClient({ model: explicitWebModel ? { provider: "synth", id: "sample-web" } : undefined });
        return currentMock.client;
      },
      createAdapter: (rpcOptions) => {
        seenBindModels.push(rpcOptions.model);
        currentMock = makeClient({
          model: rpcOptions.model
            ? { provider: "synth", id: rpcOptions.model.split("/").slice(1).join("/") }
            : undefined,
        });
        return createPiRpcAdapter(currentMock.client);
      },
    });
    manager.applyPolicy(createSyntheticModePolicy({ profileDir: dir, topology, modelStrategy: strategy }));

    // Case 1: empty model selection must fail loudly and reap the spawned adapter.
    await assert.rejects(
      () => manager.bind({ name: "qa-iso", cwd: dir, profile: "qa-lite" }),
      /no usable default model configured/i,
    );
    assert.ok(stopCount >= 1, "expected failed bind adapter to be stopped/reaped");
    assert.equal(store.getWorker("qa-iso"), undefined, "failed never-succeeded bind must clean ledger entry");
    assert.equal((manager as any).adapters.has("qa-iso"), false);
    assert.equal((manager as any).controlledStoppingWorkers.has("qa-iso"), false);

    // Case 2: selectDefaultModel throwing must propagate cleanly without silent fallback.
    mode = "throw";
    const stopsBeforeThrow = stopCount;
    await assert.rejects(
      () => manager.bind({ name: "qa-iso", cwd: dir, profile: "qa-lite" }),
      /boom-select/,
    );
    assert.ok(stopCount > stopsBeforeThrow, "expected throwing selectDefaultModel bind to reap adapter");
    assert.equal(store.getWorker("qa-iso"), undefined);
    assert.equal((manager as any).controlledStoppingWorkers.has("qa-iso"), false);

    // Case 3: explicit -web model on same name succeeds and stays -web (no -studio rewrite).
    explicitWebModel = true;
    const bound = await manager.bind({
      name: "qa-iso",
      cwd: dir,
      profile: "qa-lite",
      model: "synth/sample-web",
    });
    assert.equal(seenBindModels.at(-1), "synth/sample-web", "rpcOptions.model must keep explicit -web");
    assert.equal(bound.model, "synth/sample-web");

    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.14 U1-A (4A): non-resident zero-tool isolated profile is eligible for leafIdleSuspendMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m1014-idle-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "qa-model" },
      availableModels: [
        { provider: "synth", id: "qa-model", name: "QA Model", reasoning: true, contextWindow: 128000 },
      ],
    });
    const topology = createSyntheticTopology({ allowRootLeafWorkers: false });
    topology.leafIdleSuspendMs = 180_000;
    topology.profiles["qa-lite"] = createZeroToolProfile();
    const strategy = createIsolatedStrategy({
      selectDefaultModel: () => ({ model: "synth/qa-model", preferredModel: "synth/qa-model" }),
    });
    const manager = createManager(store, mock.client, {
      allowRootLeafWorkers: false,
      createClient: () => mock.client,
    });
    manager.applyPolicy(createSyntheticModePolicy({ profileDir: dir, topology, modelStrategy: strategy }));

    const bound = await manager.bind({ name: "qa-idle", cwd: dir, profile: "qa-lite" });
    assert.equal((manager as any).isLeafIdleSuspendCandidate(bound), true);

    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
