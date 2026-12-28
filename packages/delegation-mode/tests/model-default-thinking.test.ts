import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {buildDelegationModePolicy, DelegationModelStrategy, normalizeModelThinkingKey, resolveModelDefaultThinkingLevel} from "../src/index.ts";
import type { ModelStrategyProvider } from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const BRIDGE_ROOT =
  process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;

const KIMI_FREE = "example-provider/k-free";
const DEEPSEEK_FREE = "example-provider/heavy-free";
const HY4_FREE = "example-provider/fast-free";
const NEON = "example-provider/orch-primary-web";

const THINKING_MAP_UP_TO_XHIGH = {
  off: "off",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
} as const;

/** Catalog mirroring models.json: only heavy-free declares `"max": "max"`. */
const FULL_CATALOG = [
  { provider: "example-provider", id: "orch-primary-web", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
  { provider: "example-provider", id: "light-slot", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
  { provider: "example-provider", id: "orch-tertiary", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
  { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
  {
    provider: "example-provider",
    id: "heavy-free",
    reasoning: true,
    contextWindow: 128_000,
    thinkingLevelMap: { ...THINKING_MAP_UP_TO_XHIGH, max: "max" },
  },
  { provider: "example-provider", id: "heavy-paid", reasoning: true, contextWindow: 128_000, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH },
];

interface MockRpc {
  client: any;
  emit: (event: unknown) => void;
  setModelCalls: Array<{ provider: string; modelId: string }>;
  setThinkingLevelCalls: Array<{ level: string; model: string }>;
  promptCalls: string[];
}

interface BridgeRuntime {
  WorkerManager: new (store: any, options: any) => any;
  createFakeStore: () => { store: any; appended: Array<{ customType: string; data: unknown }> };
  createMockRpcClient: (overrides?: Record<string, unknown>) => MockRpc;
  waitForMicrotasks: () => Promise<void>;
}

let bridgePromise: Promise<BridgeRuntime> | undefined;

function getBridge(): Promise<BridgeRuntime> {
  if (!bridgePromise) {
    bridgePromise = (async () => {
      const [managerMod, helpersMod] = await Promise.all([
        import(pathToFileURL(`${BRIDGE_ROOT}/src/worker-manager.ts`).href),
        import(pathToFileURL(`${BRIDGE_ROOT}/tests/helpers.ts`).href),
      ]);
      return {
        WorkerManager: managerMod.WorkerManager as BridgeRuntime["WorkerManager"],
        createFakeStore: helpersMod.createFakeStore as BridgeRuntime["createFakeStore"],
        createMockRpcClient: helpersMod.createMockRpcClient as BridgeRuntime["createMockRpcClient"],
        waitForMicrotasks: helpersMod.waitForMicrotasks as BridgeRuntime["waitForMicrotasks"],
      };
    })();
  }
  return bridgePromise;
}

function emitErrorTurn(mock: MockRpc, errorMessage: string, timestamp: number): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage,
      timestamp,
      content: [],
    },
  });
  mock.emit({ type: "agent_settled", aborted: false });
}

function emitSuccessTurn(mock: MockRpc, timestamp: number): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp,
      content: [{ type: "text", text: "done" }],
    },
  });
  mock.emit({ type: "agent_settled", aborted: false });
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

// ---------------------------------------------------------------------------
// Unit: DelegationModelStrategy.resolveDefaultThinkingLevel
// ---------------------------------------------------------------------------

test("DEFAULT-THINK-1: DelegationModelStrategy.resolveDefaultThinkingLevel maps heavy-free to max and others to xhigh", () => {
  const strategy = createTestStrategy();
  assert.deepEqual(TEST_MODEL_DEFAULT_THINKING_LEVELS, {
    [KIMI_FREE]: "max",
    [DEEPSEEK_FREE]: "max",
  });
  assert.equal(strategy.resolveDefaultThinkingLevel(KIMI_FREE, "worker", "pi-rpc"), "max");

  // Exact model id -> max.
  assert.equal(strategy.resolveDefaultThinkingLevel(DEEPSEEK_FREE, "worker", "pi-rpc"), "max");
  assert.equal(strategy.resolveDefaultThinkingLevel(DEEPSEEK_FREE, "orchestrator", "pi-rpc"), "max");

  // Case-insensitive, `:thinking` suffix, bare id without provider.
  assert.equal(
    strategy.resolveDefaultThinkingLevel("example-provider/HEAVY-FREE", "worker", "pi-rpc"),
    "max",
  );
  assert.equal(
    strategy.resolveDefaultThinkingLevel(`${DEEPSEEK_FREE}:high`, "worker", "pi-rpc"),
    "max",
  );
  assert.equal(strategy.resolveDefaultThinkingLevel("heavy-free", "worker", "pi-rpc"), "max");

  // Other models keep the strategy default (xhigh).
  assert.equal(strategy.resolveDefaultThinkingLevel(HY4_FREE, "worker", "pi-rpc"), "xhigh");
  assert.equal(strategy.resolveDefaultThinkingLevel(NEON, "orchestrator", "pi-rpc"), "xhigh");
  assert.equal(strategy.resolveDefaultThinkingLevel("example-provider/heavy-paid", "worker", "pi-rpc"), "xhigh");
  assert.equal(strategy.resolveDefaultThinkingLevel(undefined, "worker", "pi-rpc"), "xhigh");

  // Non-pi-rpc backends stay isolated (agy-cli keeps its own locked effort).
  assert.equal(strategy.resolveDefaultThinkingLevel(DEEPSEEK_FREE, "worker", "agy-cli"), undefined);
  assert.equal(strategy.resolveDefaultThinkingLevel(HY4_FREE, "worker", "agy-cli"), undefined);

  // Custom strategy default flows through for non-mapped models only.
  const mediumDefault = createTestStrategy({ defaultThinkingLevel: "medium" });
  assert.equal(mediumDefault.resolveDefaultThinkingLevel(DEEPSEEK_FREE, "worker", "pi-rpc"), "max");
  assert.equal(mediumDefault.resolveDefaultThinkingLevel(HY4_FREE, "worker", "pi-rpc"), "medium");

  // Exported helpers.
  assert.equal(normalizeModelThinkingKey(`${DEEPSEEK_FREE}:max`), DEEPSEEK_FREE.toLowerCase());
  assert.equal(resolveModelDefaultThinkingLevel(DEEPSEEK_FREE, "xhigh", TEST_MODEL_DEFAULT_THINKING_LEVELS), "max");
  assert.equal(resolveModelDefaultThinkingLevel(HY4_FREE), "xhigh");
  assert.equal(resolveModelDefaultThinkingLevel(HY4_FREE, "low"), "low");
});

test("DEFAULT-THINK-2: clampThinkingLevel reuses resolveDefaultThinkingLevel when requested level is omitted", () => {
  const strategy = createTestStrategy();
  const deepseekMeta = FULL_CATALOG.find((m) => `${m.provider}/${m.id}` === DEEPSEEK_FREE)!;
  const hy4Meta = FULL_CATALOG.find((m) => `${m.provider}/${m.id}` === HY4_FREE)!;

  // No requested level + modelMeta with provider/id -> model default (max for deepseek).
  assert.equal(strategy.clampThinkingLevel(undefined, deepseekMeta, undefined, "pi-rpc"), "max");
  assert.equal(strategy.clampThinkingLevel(undefined, hy4Meta, undefined, "pi-rpc"), "xhigh");

  // Explicit modelId param also resolves the model default.
  assert.equal(
    strategy.clampThinkingLevel(undefined, { reasoning: true, thinkingLevelMap: { ...THINKING_MAP_UP_TO_XHIGH, max: "max" } }, undefined, "pi-rpc", DEEPSEEK_FREE),
    "max",
  );

  // When the model metadata does not declare max, the model default clamps down to the highest supported level.
  assert.equal(
    strategy.clampThinkingLevel(undefined, { provider: "example-provider", id: "heavy-free", reasoning: true, thinkingLevelMap: THINKING_MAP_UP_TO_XHIGH }, undefined, "pi-rpc"),
    "xhigh",
  );

  // Explicit requested level still wins over the model default.
  assert.equal(strategy.clampThinkingLevel("medium", deepseekMeta, undefined, "pi-rpc"), "medium");
  assert.equal(strategy.clampThinkingLevel("max", hy4Meta, undefined, "pi-rpc"), "xhigh");
});

const DOC_CONSISTENCY_FILES = ["proxy.md", "orchestrator.md", "README.md"] as const;

test("DEFAULT-THINK-3: generic role docs and README document model-level default thinking, omit-thinkingLevel convention, and HTTP 400 downgrade", () => {
  for (const file of DOC_CONSISTENCY_FILES) {
    const doc = readFileSync(join(POLICY_DIR, file), "utf8");
    assert.match(doc, /modelDefaultThinkingLevels/, `${file} must document modelDefaultThinkingLevels`);
    assert.match(doc, /heavySlot/, `${file} must document heavySlot default thinking level`);
    assert.ok(doc.includes("worker_bind"), `${file} must mention worker_bind`);
    assert.ok(doc.includes("worker_model"), `${file} must mention worker_model`);
    assert.ok(doc.includes("省略 `thinkingLevel`"), `${file} must instruct omitting thinkingLevel`);
    assert.match(
      doc,
      /省略 `thinkingLevel`[\s\S]{0,80}(?:即)?(?:自动)?采用(?:目标)?模型(?:\/策略)?默认/,
      `${file} must explain that omitting thinkingLevel adopts the model/strategy default`,
    );
    assert.match(doc, /显式覆盖/, `${file} must mention explicit override`);
    assert.ok(
      doc.includes('避免固定传 `thinkingLevel="xhigh"`'),
      `${file} must warn against always passing thinkingLevel="xhigh"`,
    );
    assert.ok(doc.includes("HTTP 400"), `${file} must retain HTTP 400 downgrade protection`);
    assert.ok(
      doc.includes("max -> xhigh -> high -> medium -> low -> minimal -> off"),
      `${file} must document the max -> xhigh -> high -> ... downgrade ladder`,
    );
    assert.doesNotMatch(doc, /默认思考强度统一\s*`?xhigh`?/, `${file} must not claim a uniform xhigh default`);
    assert.doesNotMatch(doc, /统一默认请求\s*`?xhigh`?/, `${file} must not claim a uniform xhigh request`);
    assert.doesNotMatch(doc, /统一\s*`?xhigh`?/, `${file} must not claim a uniform xhigh default`);
  }
});

// ---------------------------------------------------------------------------
// Integration: real DelegationModelStrategy + real bridge WorkerManager
// ---------------------------------------------------------------------------

interface Scenario {
  manager: any;
  store: any;
  strategy: ModelStrategyProvider & {
    isInCooldown: (model?: string) => boolean;
    isModelInCooldown: (model: string) => boolean;
    recordError: (...args: any[]) => any;
  };
  errors: Array<Record<string, any>>;
  mocks: Record<string, MockRpc>;
  clock: { now: number };
  dispose: () => Promise<void>;
}

async function createScenario(
  workerSpecs: Array<{
    name: string;
    parent?: string;
    profile: "orchestrator" | "worker";
    model: string;
    thinkingLevel?: string;
  }>,
  dir: string,
): Promise<Scenario> {
  const { WorkerManager, createFakeStore, createMockRpcClient } = await getBridge();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const clock = { now: 1_700_500_000_000 };

  const policy = buildTestPolicy({
    profileDir: POLICY_DIR,
    modelStrategyOptions: {
      now: () => clock.now,
      freeQuotaRetryDelayMs: 10,
      retryDelaysMs: [5, 5],
    },
  });
  assert.ok(policy.modelStrategy, "buildDelegationModePolicy must attach a real DelegationModelStrategy");
  const strategy = policy.modelStrategy as Scenario["strategy"];
  const mocks: Record<string, MockRpc> = {};
  for (const spec of workerSpecs) {
    const slashIdx = spec.model.indexOf("/");
    const provider = spec.model.slice(0, slashIdx);
    const id = spec.model.slice(slashIdx + 1);
    mocks[spec.name] = createMockRpcClient({
      model: { provider, id },
      availableModels: FULL_CATALOG,
    }) as MockRpc;
  }

  const errors: Array<Record<string, any>> = [];
  const manager = new WorkerManager(store, {
    profileDir: dir,
    cliPath: "cli.js",
    defaultTools: ["read"],
    allowedWorkerTools: ["read"],
    topology: policy.topology,
    backendPolicies: policy.backends,
    policyConfigPath: policy.policyConfigPath,
    modelPriority: strategy,
    createClient: (opts: { env?: Record<string, string> }) =>
      mocks[opts.env?.PI_DELEGATION_WORKER_NAME ?? ""]?.client,
    onWorkerError: (notice: Record<string, any>) => {
      errors.push(notice);
    },
  });

  for (const spec of workerSpecs) {
    await manager.bind({
      name: spec.name,
      cwd: dir,
      ...(spec.parent ? { parent: spec.parent } : {}),
      profile: spec.profile,
      tools: ["read"],
      model: spec.model,
      ...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
    });
    assert.equal(
      store.getWorker(spec.name)?.model,
      spec.model,
      `worker ${spec.name} must bind to ${spec.model}`,
    );
  }

  return {
    manager,
    store,
    strategy,
    errors,
    mocks,
    clock,
    dispose: async () => {
      await manager.stopAll();
      manager.dispose();
    },
  };
}

test("DEFAULT-THINK-INT-1: worker_bind on heavy-free omitting thinkingLevel lands on max; explicit medium pins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-default-think-bind-"));
  const scenario = await createScenario(
    [
      { name: "orch", profile: "orchestrator", model: NEON },
      { name: "w-default", parent: "orch", profile: "worker", model: DEEPSEEK_FREE },
      { name: "w-pinned", parent: "orch", profile: "worker", model: DEEPSEEK_FREE, thinkingLevel: "medium" },
    ],
    dir,
  );
  try {
    const { store } = scenario;

    const wDefault = store.getWorker("w-default");
    assert.equal(wDefault?.thinkingLevel, "max");
    assert.equal(wDefault?.desiredThinkingLevel, "max");
    assert.equal(wDefault?.pinnedThinkingLevel, false);

    const wPinned = store.getWorker("w-pinned");
    assert.equal(wPinned?.thinkingLevel, "medium");
    assert.equal(wPinned?.desiredThinkingLevel, "medium");
    assert.equal(wPinned?.pinnedThinkingLevel, true);

    // The orchestrator on neon-routed stays at the strategy default xhigh.
    const orch = store.getWorker("orch");
    assert.equal(orch?.thinkingLevel, "xhigh");
    assert.equal(orch?.desiredThinkingLevel, "xhigh");
    assert.equal(orch?.pinnedThinkingLevel, false);
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFAULT-THINK-INT-2: worker_model switches fast-free <-> heavy-free (unpinned xhigh <-> max, pinned keeps medium)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-default-think-switch-"));
  const scenario = await createScenario(
    [
      { name: "orch", profile: "orchestrator", model: NEON },
      { name: "w-unpinned", parent: "orch", profile: "worker", model: HY4_FREE },
      { name: "w-pinned", parent: "orch", profile: "worker", model: HY4_FREE, thinkingLevel: "medium" },
    ],
    dir,
  );
  try {
    const { manager, store, mocks } = scenario;

    // Unpinned: fast-free default xhigh -> deepseek max -> hy4 xhigh.
    assert.equal(store.getWorker("w-unpinned")?.thinkingLevel, "xhigh");
    const toDeepseek = await manager.setWorkerModel("w-unpinned", { model: DEEPSEEK_FREE });
    assert.equal(toDeepseek.model, DEEPSEEK_FREE);
    assert.equal(toDeepseek.thinkingLevel, "max");
    assert.equal(store.getWorker("w-unpinned")?.desiredThinkingLevel, "max");
    assert.equal(store.getWorker("w-unpinned")?.pinnedThinkingLevel, false);
    assert.equal(
      mocks["w-unpinned"]!.setThinkingLevelCalls.at(-1)?.level,
      "max",
      "bridge must push max to the runtime on switch",
    );

    const backToHy = await manager.setWorkerModel("w-unpinned", { model: HY4_FREE });
    assert.equal(backToHy.thinkingLevel, "xhigh");
    assert.equal(store.getWorker("w-unpinned")?.desiredThinkingLevel, "xhigh");

    // Pinned: explicit medium stays medium across both switches.
    assert.equal(store.getWorker("w-pinned")?.thinkingLevel, "medium");
    const pinnedToDeepseek = await manager.setWorkerModel("w-pinned", { model: DEEPSEEK_FREE });
    assert.equal(pinnedToDeepseek.thinkingLevel, "medium");
    assert.equal(store.getWorker("w-pinned")?.desiredThinkingLevel, "medium");
    assert.equal(store.getWorker("w-pinned")?.pinnedThinkingLevel, true);
    const pinnedBackToHy = await manager.setWorkerModel("w-pinned", { model: HY4_FREE });
    assert.equal(pinnedBackToHy.thinkingLevel, "medium");
    assert.equal(store.getWorker("w-pinned")?.pinnedThinkingLevel, true);
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFAULT-THINK-INT-3: orchestrator explicit heavy-free (depth>=2) auto-uses max; switching back to neon-routed restores xhigh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-default-think-explicit-ds-"));
  const scenario = await createScenario(
    [{ name: "orch", profile: "orchestrator", model: NEON }],
    dir,
  );
  try {
    const { manager, store, mocks } = scenario;
    const mock = mocks["orch"]!;
    assert.equal(store.getWorker("orch")?.thinkingLevel, "xhigh");

    // heavy-free is no longer on the default orchestrator chain; it stays
    // selectable only by explicit depth>=2 designation, which auto-uses max thinking.
    const toDeepseek = await manager.setWorkerModel("orch", { model: DEEPSEEK_FREE });
    assert.equal(toDeepseek.model, DEEPSEEK_FREE);
    assert.equal(toDeepseek.thinkingLevel, "max");
    assert.equal(store.getWorker("orch")?.desiredThinkingLevel, "max");
    assert.equal(store.getWorker("orch")?.pinnedThinkingLevel, false);
    assert.deepEqual(
      mock.setModelCalls.at(-1),
      { provider: "example-provider", modelId: "heavy-free" },
    );
    assert.equal(mock.setThinkingLevelCalls.at(-1)?.level, "max");

    const backToNeon = await manager.setWorkerModel("orch", { model: NEON });
    assert.equal(backToNeon.model, NEON);
    assert.equal(backToNeon.thinkingLevel, "xhigh");
    assert.equal(store.getWorker("orch")?.desiredThinkingLevel, "xhigh");
    assert.equal(store.getWorker("orch")?.pinnedThinkingLevel, false);
    assert.equal(mock.setThinkingLevelCalls.at(-1)?.level, "xhigh");
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFAULT-THINK-INT-4: HTTP 400 from max downgrades max -> xhigh -> high without touching desired/pinned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-default-think-400-"));
  const scenario = await createScenario(
    [
      { name: "orch", profile: "orchestrator", model: NEON },
      { name: "w-max", parent: "orch", profile: "worker", model: DEEPSEEK_FREE },
    ],
    dir,
  );
  const { waitForMicrotasks } = await getBridge();
  try {
    const { manager, store, strategy, errors, mocks } = scenario;
    const mock = mocks["w-max"]!;
    assert.equal(store.getWorker("w-max")?.thinkingLevel, "max");

    await manager.dispatch({
      taskId: "T-MAX-400",
      worker: "w-max",
      goal: "Hit thinking-level HTTP 400",
      acceptance: ["done"],
      replyTo: "orch",
    });
    const promptsBefore = mock.promptCalls.length;

    // Attempt 1 (max) -> HTTP 400 -> real resolveThinkingDowngradeOnError steps to xhigh.
    emitErrorTurn(mock, 'HTTP 400: level "max" not supported, valid levels: low, high, xhigh', 1_000);
    await waitUntil(() => store.getWorker("w-max")?.thinkingLevel === "xhigh");
    await waitForMicrotasks();
    assert.equal(store.getWorker("w-max")?.desiredThinkingLevel, "max");
    assert.equal(store.getWorker("w-max")?.pinnedThinkingLevel, false);
    assert.equal(mock.promptCalls.length, promptsBefore + 1, "in-place downgrade retry re-prompts");

    // Attempt 2 (xhigh) -> HTTP 400 -> steps to high.
    emitErrorTurn(mock, 'HTTP 400: level "xhigh" not supported, valid levels: low, medium, high', 2_000);
    await waitUntil(() => store.getWorker("w-max")?.thinkingLevel === "high");
    await waitForMicrotasks();
    assert.equal(store.getWorker("w-max")?.desiredThinkingLevel, "max");
    assert.equal(store.getWorker("w-max")?.pinnedThinkingLevel, false);

    // Attempt 3 (high) succeeds.
    emitSuccessTurn(mock, 3_000);
    await waitForMicrotasks();

    const downgrades = mock.setThinkingLevelCalls
      .map((call) => call.level)
      .filter((level) => level === "xhigh" || level === "high");
    assert.deepEqual(downgrades, ["xhigh", "high"], "downgrade must walk max -> xhigh -> high");
    assert.equal(store.getWorker("w-max")?.model, DEEPSEEK_FREE, "downgrade must not switch model");
    assert.equal(strategy.isInCooldown(), false, "thinking downgrade must not trigger cooldown");
    assert.equal(errors.length, 0, "downgraded retries must not surface worker errors");
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
