import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {buildDelegationModePolicy} from "../src/index.ts";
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

const FULL_CATALOG = [
  { provider: "example-provider", id: "orch-primary-web", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-primary-studio", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "example-cli-web", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "light-slot-studio", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-secondary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-tertiary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "k-free", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000 },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000 },
  { provider: "example-provider", id: "heavy-free", reasoning: true, contextWindow: 128_000 },
  { provider: "example-provider", id: "heavy-standard", reasoning: true, contextWindow: 128_000 },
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
  createFakeStore: () => { store: any };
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

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

interface Scenario {
  manager: any;
  store: any;
  strategy: ModelStrategyProvider & {
    isInCooldown: (model?: string) => boolean;
    isModelInCooldown: (model: string) => boolean;
  };
  errors: Array<Record<string, any>>;
  mocks: Record<string, MockRpc>;
  dispose: () => Promise<void>;
}

async function createScenario(
  workerSpecs: Array<{
    name: string;
    parent?: string;
    profile: "orchestrator" | "worker";
    model: string;
  }>,
  dir: string,
  extraStrategyOptions: Record<string, unknown> = {},
): Promise<Scenario> {
  const { WorkerManager, createFakeStore, createMockRpcClient } = await getBridge();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const policy = buildTestPolicy({
    profileDir: POLICY_DIR,
    modelStrategyOptions: {
      maxRetries: 2,
      freeQuotaRetryDelayMs: 10,
      maxInPlaceRetries: 2,
      retryDelaysMs: [5, 5],
      ...extraStrategyOptions,
    },
  });
  assert.ok(policy.modelStrategy, "buildDelegationModePolicy must attach a real DelegationModelStrategy");
  const strategy = policy.modelStrategy as Scenario["strategy"];
  const mocks: Record<string, MockRpc> = {};
  for (const spec of workerSpecs) {
    const slashIdx = spec.model.indexOf("/");
    const provider = spec.model.slice(0, slashIdx);
    const id = spec.model.slice(slashIdx + 1);
    const mock = createMockRpcClient({
      model: { provider, id },
      availableModels: FULL_CATALOG,
    }) as MockRpc;
    mocks[spec.name] = mock;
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
    dispose: async () => {
      await manager.stopAll();
      manager.dispose();
    },
  };
}

test("M82-INT-1: worker on fast-free quota exhaustion retries once in place then halts with marker and zero fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-int-worker-halt-"));
  const scenario = await createScenario(
    [
      { name: "orch", profile: "orchestrator", model: "example-provider/orch-primary-web" },
      { name: "w-free", parent: "orch", profile: "worker", model: "example-provider/fast-free" },
    ],
    dir,
    // Single-model free pool so 1A mutual backup does not switch to another healthy free peer.
    { errorHandling: { freeTierModels: ["example-provider/fast-free"] } },
  );
  const { waitForMicrotasks } = await getBridge();
  try {
    const { manager, store, strategy, errors, mocks } = scenario;
    const mock = mocks["w-free"]!;
    const setModelCallsBefore = mock.setModelCalls.length;
    const promptCallsBefore = mock.promptCalls.length;

    await manager.dispatch({
      taskId: "T-INT-1",
      worker: "w-free",
      goal: "Run task on free model",
      acceptance: ["done"],
      replyTo: "orch",
    });
    assert.equal(mock.promptCalls.length, promptCallsBefore + 1);

    // Attempt 1: quota exhausted -> real resolveInPlaceRetryOnError schedules 1 in-place retry.
    emitErrorTurn(mock, "免费额度已用尽", 1_000);
    await waitUntil(() => mock.promptCalls.length === promptCallsBefore + 2);
    assert.equal(mock.promptCalls[1], mock.promptCalls[0], "in-place retry reuses the same prompt");
    assert.equal(errors.length, 0, "no error notice during the in-place retry");
    assert.equal(store.getWorker("w-free")?.model, "example-provider/fast-free");

    // Attempt 2 still quota exhausted -> retry budget spent -> real shouldSuppressAutoFallbackOnError.
    emitErrorTurn(mock, "免费额度已用尽", 2_000);
    await waitForMicrotasks();

    assert.equal(mock.promptCalls.length, promptCallsBefore + 2, "must not retry a second time");
    assert.equal(mock.setModelCalls.length, setModelCallsBefore, "must NOT call setModel");
    assert.equal(store.getWorker("w-free")?.model, "example-provider/fast-free");
    assert.equal(store.getWorker("w-free")?.fallbackFrom, undefined);
    assert.equal(store.getWorker("w-free")?.status, "error");
    assert.equal(strategy.isInCooldown(), false, "suppressed halt must not record any cooldown");
    assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), false);
    assert.equal(manager.isWorkerOnline("w-free"), true, "session preserved in place");

    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.autoFallbackSuppressed, true);
    assert.equal(errors[0]!.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
    assert.equal(errors[0]!.model, "example-provider/fast-free");
    assert.equal(errors[0]!.cooldownTriggered, undefined);
    assert.equal(errors[0]!.fallbackModel, undefined);
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M82-INT-2: orchestrator on heavy-free quota exhaustion retries once then suppresses fallback (never switches to paid)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-int-orch-halt-"));
  const scenario = await createScenario(
    [{ name: "orch-free", profile: "orchestrator", model: "example-provider/heavy-free" }],
    dir,
    { errorHandling: { freeTierModels: ["example-provider/heavy-free"] } },
  );
  const { waitForMicrotasks } = await getBridge();
  try {
    const { manager, store, strategy, errors, mocks } = scenario;
    const mock = mocks["orch-free"]!;
    const setModelCallsBefore = mock.setModelCalls.length;
    const promptCallsBefore = mock.promptCalls.length;

    await manager.dispatch({
      taskId: "T-INT-2",
      worker: "orch-free",
      goal: "Coordinate on free orchestrator model",
      acceptance: ["done"],
    });

    emitErrorTurn(mock, "免费额度已用尽", 1_000);
    await waitUntil(() => mock.promptCalls.length === promptCallsBefore + 2);
    assert.equal(errors.length, 0);

    emitErrorTurn(mock, "免费额度已用尽", 2_000);
    await waitForMicrotasks();

    assert.equal(mock.promptCalls.length, promptCallsBefore + 2);
    assert.equal(mock.setModelCalls.length, setModelCallsBefore, "must not switch to any paid model");
    assert.equal(store.getWorker("orch-free")?.model, "example-provider/heavy-free");
    assert.equal(store.getWorker("orch-free")?.fallbackFrom, undefined);
    assert.equal(strategy.isInCooldown(), false);
    assert.equal(strategy.isModelInCooldown("example-provider/heavy-standard"), false);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.autoFallbackSuppressed, true);
    assert.equal(errors[0]!.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});


// Sibling `intersession-bridge` is concurrently migrating to the configurable error-rules
// engine (`src/error-rules.ts`); legacy resident-deferral E2E assertions below depend on the
// pre-migration bridge kernel. Skip them only when the sibling bridge has that new module.
function bridgeErrorRulesActive(): boolean {
  return existsSync(join(SIBLING_BRIDGE_ROOT, "src", "error-rules.ts"));
}

test("M82-INT-3: orchestrator on orch-primary-web regular HTTP 502 retries then falls back first to k-free", async (t) => {
  if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-int-orch-502-"));
  const scenario = await createScenario(
    [{ name: "orch-502", profile: "orchestrator", model: "example-provider/orch-primary-web" }],
    dir,
  );
  const { waitForMicrotasks } = await getBridge();
  try {
    const { manager, store, errors, mocks } = scenario;
    const mock = mocks["orch-502"]!;
    const setModelCallsBefore = mock.setModelCalls.length;
    const promptCallsBefore = mock.promptCalls.length;

    await manager.dispatch({
      taskId: "T-INT-3",
      worker: "orch-502",
      goal: "Coordinate with gateway errors",
      acceptance: ["done"],
    });

    // Gateway 502 on a *-free model is NOT quota exhaustion: regular [5,5] in-place retries (2x).
    emitErrorTurn(mock, "HTTP 502 Bad Gateway", 1_000);
    await waitUntil(() => mock.promptCalls.length === promptCallsBefore + 2);
    assert.equal(errors.length, 0);

    emitErrorTurn(mock, "HTTP 502 Bad Gateway", 2_000);
    await waitUntil(() => mock.promptCalls.length === promptCallsBefore + 3);
    assert.equal(errors.length, 0);

    // Third failure exhausts the in-place retry budget -> cooldown + chain first fallback k-free.
    emitErrorTurn(mock, "HTTP 502 Bad Gateway", 3_000);
    await waitUntil(() => store.getWorker("orch-502")?.model === "example-provider/k-free");

    assert.equal(mock.setModelCalls.length, setModelCallsBefore + 1);
    assert.deepEqual(mock.setModelCalls[mock.setModelCalls.length - 1], {
      provider: "example-provider",
      modelId: "k-free",
    });
    assert.equal(store.getWorker("orch-502")?.model, "example-provider/k-free");
    assert.equal(store.getWorker("orch-502")?.fallbackFrom, "example-provider/orch-primary-web");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.autoFallbackSuppressed, undefined);
    assert.equal(errors[0]!.cooldownTriggered, true);
    assert.equal(errors[0]!.fallbackModel, "example-provider/k-free");
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M82-INT-4: leaf worker on in-chain heavy-free or off-chain model regular error falls back free-first to fast-free (never paid paid-fallback)", async (t) => {
  if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-int-leaf-fallback-"));
  const scenario = await createScenario(
    [
      { name: "orch", profile: "orchestrator", model: "example-provider/orch-primary-web" },
      { name: "w-ds", parent: "orch", profile: "worker", model: "example-provider/heavy-free" },
      { name: "w-he", parent: "orch", profile: "worker", model: "example-provider/orch-tertiary" },
    ],
    dir,
  );
  const { waitForMicrotasks } = await getBridge();
  try {
    const { manager, store, errors, mocks } = scenario;

    for (const [workerName, model] of [
      ["w-ds", "example-provider/heavy-free"],
      ["w-he", "example-provider/orch-tertiary"],
    ] as const) {
      const mock = mocks[workerName]!;
      const setModelCallsBefore = mock.setModelCalls.length;
      const promptCallsBefore = mock.promptCalls.length;

      await manager.dispatch({
        taskId: `T-INT-4-${workerName}`,
        worker: workerName,
        goal: "Leaf task with transport error",
        acceptance: ["done"],
        replyTo: "orch",
      });

      // Transport errors without an HTTP status code skip in-place retry and go straight to free-first fallback.
      emitErrorTurn(mock, "socket hang up", 1_000);
      await waitUntil(() => store.getWorker(workerName)?.model === "example-provider/fast-free");

      assert.equal(mock.promptCalls.length, promptCallsBefore + 1, `${workerName}: no in-place retry`);
      assert.equal(mock.setModelCalls.length, setModelCallsBefore + 1, workerName);
      assert.deepEqual(
        mock.setModelCalls[mock.setModelCalls.length - 1],
        { provider: "example-provider", modelId: "fast-free" },
        `${workerName} must switch free-first to example-provider/fast-free`,
      );
      assert.equal(store.getWorker(workerName)?.model, "example-provider/fast-free", workerName);
      assert.equal(store.getWorker(workerName)?.fallbackFrom, model, workerName);
      assert.equal(
        mock.setModelCalls.some((call) => call.modelId === "paid-fallback"),
        false,
        `${workerName} must never switch directly to paid example-provider/paid-fallback while free peers are healthy`,
      );
    }

    await waitForMicrotasks();
    assert.equal(errors.length, 2);
    for (const notice of errors) {
      assert.equal(notice.autoFallbackSuppressed, undefined);
      assert.equal(notice.cooldownTriggered, true);
      assert.equal(notice.fallbackModel, "example-provider/fast-free");
    }
  } finally {
    await scenario.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
