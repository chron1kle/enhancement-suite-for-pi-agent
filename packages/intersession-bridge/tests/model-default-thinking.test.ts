import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_THINKING_LEVEL,
  ModelPriorityManager,
  type ModelCatalogEntry,
  type ModelPriorityOptions,
} from "../src/model-priority.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { WorkerThinkingLevel } from "../src/types.ts";
import { buildResumeBindOptions } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  waitForMicrotasks,
} from "./helpers.ts";

/**
 * Neutral synthetic models only: the kernel must never know concrete provider/model names.
 * `provider-a/model-max` supports up to `max`; `provider-a/model-std` tops out at `xhigh`.
 */
const MODEL_MAX = "provider-a/model-max";
const MODEL_STD = "provider-a/model-std";
const MODEL_LOW = "provider-a/model-low";

const DEFAULT_THINKING_BY_MODEL: Record<string, WorkerThinkingLevel> = {
  [MODEL_MAX]: "max",
};

const THINKING_ORDER: readonly WorkerThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

class SyntheticModelDefaultStrategy extends ModelPriorityManager {
  private readonly fallbackLevel: WorkerThinkingLevel;

  constructor(
    options: ModelPriorityOptions & { fallbackThinkingLevel?: WorkerThinkingLevel } = {},
  ) {
    super(options);
    this.fallbackLevel = options.fallbackThinkingLevel ?? DEFAULT_THINKING_LEVEL;
  }

  resolveDefaultThinkingLevel(
    model?: string,
    _profile?: string,
    backend?: string,
  ): WorkerThinkingLevel | undefined {
    if (backend !== undefined && backend !== "pi-rpc" && backend !== "pi" && backend !== "") {
      return undefined;
    }
    const key = model?.trim().toLowerCase();
    if (key && DEFAULT_THINKING_BY_MODEL[key]) return DEFAULT_THINKING_BY_MODEL[key];
    return this.fallbackLevel;
  }
}

function syntheticDowngradeResolver(
  errorMessage: string,
  currentLevel: WorkerThinkingLevel | undefined,
  _model?: string,
  backend?: string,
): WorkerThinkingLevel | undefined {
  if (backend !== undefined && backend !== "pi-rpc") return undefined;
  if (!currentLevel) return undefined;
  const isThinking400 =
    /HTTP\s*400/i.test(errorMessage) &&
    (/thinking/i.test(errorMessage) ||
      /level\s+["']?[\w.-]+["']?\s+(?:is\s+)?not\s+supported/i.test(errorMessage) ||
      /valid\s+levels?\s*:/i.test(errorMessage));
  if (!isThinking400) return undefined;
  const idx = THINKING_ORDER.indexOf(currentLevel);
  return idx > 0 ? THINKING_ORDER[idx - 1] : undefined;
}

const CATALOG: ModelCatalogEntry[] = [
  {
    provider: "provider-a",
    id: "model-max",
    reasoning: true,
    contextWindow: 128_000,
    thinkingLevelMap: {
      off: "off",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
  },
  {
    provider: "provider-a",
    id: "model-std",
    reasoning: true,
    contextWindow: 128_000,
    thinkingLevelMap: {
      off: "off",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  {
    provider: "provider-a",
    id: "model-low",
    reasoning: true,
    contextWindow: 64_000,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
  },
];

function createStrategy(
  overrides: Partial<ModelPriorityOptions> = {},
): SyntheticModelDefaultStrategy {
  return new SyntheticModelDefaultStrategy({
    profileChains: {
      orchestrator: [MODEL_MAX, MODEL_STD],
      worker: [MODEL_MAX, MODEL_STD, MODEL_LOW],
      "read-only": [MODEL_MAX, MODEL_STD, MODEL_LOW],
    },
    cooldownMs: 8 * 60_000,
    now: () => 1_700_100_000_000,
    ...overrides,
  });
}

function createMock(initialModel: string): ReturnType<typeof createMockRpcClient> {
  const slash = initialModel.indexOf("/");
  return createMockRpcClient({
    model: { provider: initialModel.slice(0, slash), id: initialModel.slice(slash + 1) },
    thinkingLevel: "xhigh",
    availableModels: CATALOG,
  });
}

function emitThinking400(
  mock: ReturnType<typeof createMockRpcClient>,
  ts: number,
): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: 'HTTP 400: level "max" not supported, valid levels: low, high, xhigh',
      timestamp: ts,
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

function emitRateLimit(mock: ReturnType<typeof createMockRpcClient>, ts: number): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "HTTP 429 rate limited",
      timestamp: ts,
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

function emitSuccess(mock: ReturnType<typeof createMockRpcClient>, ts: number): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: ts,
      content: [{ type: "text", text: "done" }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("worker_bind: omitted thinkingLevel follows the model/strategy default, explicit level pins", async () => {
  const strategy = createStrategy();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  // 1. Omitted thinkingLevel on a model whose default is max -> unpinned + max.
  const maxMock = createMock(MODEL_MAX);
  const maxMgr = createManager(store, maxMock.client, { modelPriority: strategy });
  const boundMax = await maxMgr.bind({ name: "w-max", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
  assert.equal(boundMax.model, MODEL_MAX);
  assert.equal(boundMax.thinkingLevel, "max");
  assert.equal(boundMax.desiredThinkingLevel, "max");
  assert.equal(boundMax.pinnedThinkingLevel, false);

  // 2. Omitted thinkingLevel on a standard model -> unpinned + strategy fallback xhigh.
  const stdMock = createMock(MODEL_STD);
  const stdMgr = createManager(store, stdMock.client, { modelPriority: strategy });
  const boundStd = await stdMgr.bind({ name: "w-std", cwd: "D:/tmp", profile: "worker", model: MODEL_STD });
  assert.equal(boundStd.thinkingLevel, "xhigh");
  assert.equal(boundStd.desiredThinkingLevel, "xhigh");
  assert.equal(boundStd.pinnedThinkingLevel, false);

  // 3. Explicit thinkingLevel option pins the level.
  const explicitMock = createMock(MODEL_MAX);
  const explicitMgr = createManager(store, explicitMock.client, { modelPriority: strategy });
  const boundExplicit = await explicitMgr.bind({
    name: "w-explicit",
    cwd: "D:/tmp",
    profile: "worker",
    model: MODEL_MAX,
    thinkingLevel: "medium",
  });
  assert.equal(boundExplicit.thinkingLevel, "medium");
  assert.equal(boundExplicit.desiredThinkingLevel, "medium");
  assert.equal(boundExplicit.pinnedThinkingLevel, true);

  // 4. `model:thinking` suffix also pins.
  const suffixMock = createMock(MODEL_MAX);
  const suffixMgr = createManager(store, suffixMock.client, { modelPriority: strategy });
  const boundSuffix = await suffixMgr.bind({
    name: "w-suffix",
    cwd: "D:/tmp",
    profile: "worker",
    model: `${MODEL_MAX}:low`,
  });
  assert.equal(boundSuffix.model, MODEL_MAX);
  assert.equal(boundSuffix.thinkingLevel, "low");
  assert.equal(boundSuffix.desiredThinkingLevel, "low");
  assert.equal(boundSuffix.pinnedThinkingLevel, true);
});

test("worker_bind: omitted model uses selectDefaultModel and computes the default for the selected model", async () => {
  const strategy = createStrategy();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMock(MODEL_STD);
  const manager = createManager(store, mock.client, { modelPriority: strategy });

  // Profile chain for orchestrator starts with MODEL_MAX; adapter default is MODEL_STD.
  const bound = await manager.bind({ name: "w-orch", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(bound.model, MODEL_MAX, "selectDefaultModel must pick the chain head");
  assert.equal(bound.thinkingLevel, "max");
  assert.equal(bound.desiredThinkingLevel, "max");
  assert.equal(bound.pinnedThinkingLevel, false);
  assert.equal(store.getWorker("w-orch")?.thinkingLevel, "max");
  assert.equal(store.getWorker("w-orch")?.desiredThinkingLevel, "max");
});

test("worker_model(action=set): unpinned recomputes model default, pinned keeps the explicit level", async () => {
  const strategy = createStrategy();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMock(MODEL_MAX);
  const manager = createManager(store, mock.client, { modelPriority: strategy });

  // Unpinned worker bound on MODEL_MAX -> default max.
  await manager.bind({ name: "w-unpinned", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
  assert.equal(store.getWorker("w-unpinned")?.thinkingLevel, "max");

  // Switch to MODEL_STD without thinkingLevel -> recomputed default xhigh.
  const toStd = await manager.setWorkerModel("w-unpinned", { model: MODEL_STD });
  assert.equal(toStd.model, MODEL_STD);
  assert.equal(toStd.thinkingLevel, "xhigh");
  assert.equal(store.getWorker("w-unpinned")?.desiredThinkingLevel, "xhigh");
  assert.equal(store.getWorker("w-unpinned")?.pinnedThinkingLevel, false);

  // Switch back to MODEL_MAX without thinkingLevel -> recomputed default max.
  const toMax = await manager.setWorkerModel("w-unpinned", { model: MODEL_MAX });
  assert.equal(toMax.model, MODEL_MAX);
  assert.equal(toMax.thinkingLevel, "max");
  assert.equal(store.getWorker("w-unpinned")?.desiredThinkingLevel, "max");

  // Explicit override pins the worker: switch to MODEL_STD keeps high.
  const pinnedSwitch = await manager.setWorkerModel("w-unpinned", {
    model: MODEL_STD,
    thinkingLevel: "high",
  });
  assert.equal(pinnedSwitch.thinkingLevel, "high");
  assert.equal(store.getWorker("w-unpinned")?.pinnedThinkingLevel, true);
  const backToMaxPinned = await manager.setWorkerModel("w-unpinned", { model: MODEL_MAX });
  assert.equal(backToMaxPinned.thinkingLevel, "high");
  assert.equal(store.getWorker("w-unpinned")?.desiredThinkingLevel, "high");

  // A separate worker bound explicitly with medium stays medium across unpinned-looking switches.
  const pinnedMock = createMock(MODEL_MAX);
  const pinnedMgr = createManager(store, pinnedMock.client, { modelPriority: strategy });
  await pinnedMgr.bind({
    name: "w-pinned",
    cwd: "D:/tmp",
    profile: "worker",
    model: MODEL_MAX,
    thinkingLevel: "medium",
  });
  const pinnedToStd = await pinnedMgr.setWorkerModel("w-pinned", { model: MODEL_STD });
  assert.equal(pinnedToStd.thinkingLevel, "medium");
  assert.equal(store.getWorker("w-pinned")?.desiredThinkingLevel, "medium");
  assert.equal(store.getWorker("w-pinned")?.pinnedThinkingLevel, true);
  const pinnedToMax = await pinnedMgr.setWorkerModel("w-pinned", { model: MODEL_MAX });
  assert.equal(pinnedToMax.thinkingLevel, "medium");
  assert.equal(store.getWorker("w-pinned")?.pinnedThinkingLevel, true);
});

test("worker_model(action=set): offline worker branch keeps unpinned/pinned thinking semantics", async () => {
  const strategy = createStrategy();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const unpinnedMock = createMock(MODEL_MAX);
  const unpinnedMgr = createManager(store, unpinnedMock.client, { modelPriority: strategy });
  await unpinnedMgr.bind({ name: "w-off-unpinned", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
  await unpinnedMgr.stopAll({ suspendForResume: true, reason: "suspended" });
  assert.equal(unpinnedMgr.isWorkerOnline("w-off-unpinned"), false);

  const offlineSwitch = await unpinnedMgr.setWorkerModel("w-off-unpinned", { model: MODEL_STD });
  assert.equal(offlineSwitch.online, false);
  assert.equal(store.getWorker("w-off-unpinned")?.model, MODEL_STD);
  assert.equal(store.getWorker("w-off-unpinned")?.thinkingLevel, "xhigh");
  assert.equal(store.getWorker("w-off-unpinned")?.desiredThinkingLevel, "xhigh");
  assert.equal(store.getWorker("w-off-unpinned")?.pinnedThinkingLevel, false);

  const pinnedMock = createMock(MODEL_MAX);
  const pinnedMgr = createManager(store, pinnedMock.client, { modelPriority: strategy });
  await pinnedMgr.bind({
    name: "w-off-pinned",
    cwd: "D:/tmp",
    profile: "worker",
    model: MODEL_MAX,
    thinkingLevel: "medium",
  });
  await pinnedMgr.stopAll({ suspendForResume: true, reason: "suspended" });
  const pinnedOfflineSwitch = await pinnedMgr.setWorkerModel("w-off-pinned", { model: MODEL_STD });
  assert.equal(pinnedOfflineSwitch.online, false);
  assert.equal(store.getWorker("w-off-pinned")?.model, MODEL_STD);
  assert.equal(store.getWorker("w-off-pinned")?.thinkingLevel, "medium");
  assert.equal(store.getWorker("w-off-pinned")?.desiredThinkingLevel, "medium");
  assert.equal(store.getWorker("w-off-pinned")?.pinnedThinkingLevel, true);
});

test("cooldown fallback and recovery recompute model defaults when unpinned and keep explicit levels when pinned", async () => {
  // ---- Unpinned worker: max -> fallback xhigh -> recovery max ----
  {
    let now = 1_700_200_000_000;
    const strategy = createStrategy({ now: () => now });
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMock(MODEL_MAX);
    const manager = createManager(store, mock.client, { modelPriority: strategy });

    await manager.bind({ name: "w-cd", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
    assert.equal(store.getWorker("w-cd")?.thinkingLevel, "max");

    await manager.dispatch({ taskId: "T-CD", worker: "w-cd", goal: "Fallback", acceptance: ["ok"] });
    emitRateLimit(mock, now + 10);
    await waitForMicrotasks();
    await manager.getWorkerModel("w-cd");
    assert.equal(store.getWorker("w-cd")?.model, MODEL_STD);
    assert.equal(store.getWorker("w-cd")?.thinkingLevel, "xhigh");
    assert.equal(store.getWorker("w-cd")?.desiredThinkingLevel, "xhigh");

    now += 9 * 60_000;
    await manager.steer("T-CD", "Continue after cooldown expiry");
    assert.equal(store.getWorker("w-cd")?.model, MODEL_MAX);
    assert.equal(store.getWorker("w-cd")?.thinkingLevel, "max");
    assert.equal(store.getWorker("w-cd")?.desiredThinkingLevel, "max");
    assert.equal(store.getWorker("w-cd")?.pinnedThinkingLevel, false);
  }

  // ---- Pinned worker: explicit medium stays medium on fallback and recovery ----
  {
    let now = 1_700_300_000_000;
    const strategy = createStrategy({ now: () => now });
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMock(MODEL_MAX);
    const manager = createManager(store, mock.client, { modelPriority: strategy });

    await manager.bind({
      name: "w-cd-pinned",
      cwd: "D:/tmp",
      profile: "worker",
      model: MODEL_MAX,
      thinkingLevel: "medium",
    });
    await manager.dispatch({
      taskId: "T-CD-PIN",
      worker: "w-cd-pinned",
      goal: "Fallback pinned",
      acceptance: ["ok"],
    });
    emitRateLimit(mock, now + 10);
    await waitForMicrotasks();
    await manager.getWorkerModel("w-cd-pinned");
    assert.equal(store.getWorker("w-cd-pinned")?.model, MODEL_STD);
    assert.equal(store.getWorker("w-cd-pinned")?.thinkingLevel, "medium");
    assert.equal(store.getWorker("w-cd-pinned")?.desiredThinkingLevel, "medium");
    assert.equal(store.getWorker("w-cd-pinned")?.pinnedThinkingLevel, true);

    now += 9 * 60_000;
    await manager.steer("T-CD-PIN", "Continue pinned after cooldown expiry");
    assert.equal(store.getWorker("w-cd-pinned")?.model, MODEL_MAX);
    assert.equal(store.getWorker("w-cd-pinned")?.thinkingLevel, "medium");
    assert.equal(store.getWorker("w-cd-pinned")?.desiredThinkingLevel, "medium");
    assert.equal(store.getWorker("w-cd-pinned")?.pinnedThinkingLevel, true);
  }
});

test("HTTP 400 thinking downgrade keeps max -> xhigh -> high while desired/pinned stay untouched", async () => {
  const strategy = createStrategy({
    resolveThinkingDowngradeOnError: syntheticDowngradeResolver,
  });
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMock(MODEL_MAX);
  const errors: unknown[] = [];
  const manager = createManager(store, mock.client, {
    modelPriority: strategy,
    onWorkerError: (notice) => void errors.push(notice),
  });

  const bound = await manager.bind({ name: "w-400", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
  assert.equal(bound.thinkingLevel, "max");
  assert.equal(bound.desiredThinkingLevel, "max");
  assert.equal(bound.pinnedThinkingLevel, false);

  await manager.dispatch({ taskId: "T-400", worker: "w-400", goal: "Downgrade", acceptance: ["ok"] });

  // Attempt 1 (max) -> HTTP 400 thinking unsupported -> downgrade to xhigh and retry.
  emitThinking400(mock, 1_000);
  await waitForMicrotasks();
  assert.equal(store.getWorker("w-400")?.thinkingLevel, "xhigh");
  assert.equal(store.getWorker("w-400")?.desiredThinkingLevel, "max");
  assert.equal(store.getWorker("w-400")?.pinnedThinkingLevel, false);
  assert.equal(mock.promptCalls.length, 2, "initial prompt + one in-place retry");

  // Attempt 2 (xhigh) -> HTTP 400 -> downgrade to high and retry.
  emitThinking400(mock, 2_000);
  await waitForMicrotasks();
  assert.equal(store.getWorker("w-400")?.thinkingLevel, "high");
  assert.equal(store.getWorker("w-400")?.desiredThinkingLevel, "max");
  assert.equal(store.getWorker("w-400")?.pinnedThinkingLevel, false);
  assert.equal(mock.promptCalls.length, 3);

  assert.deepEqual(
    mock.setThinkingLevelCalls.map((call) => call.level).filter((level) => level !== "max"),
    ["xhigh", "high"],
    "downgrade must walk max -> xhigh -> high",
  );
  assert.equal(store.getWorker("w-400")?.model, MODEL_MAX, "downgrade must not switch model");
  assert.equal(strategy.isInCooldown(), false, "downgrade retries must not trigger model cooldown");
  assert.equal(errors.length, 0, "downgraded retries must not surface worker errors");

  // Attempt 3 (high) succeeds.
  emitSuccess(mock, 3_000);
  await waitForMicrotasks();
  assert.equal(store.getWorker("w-400")?.thinkingLevel, "high");
  assert.equal(store.getWorker("w-400")?.desiredThinkingLevel, "max");
});

test("resumeWorkers: unpinned historical binding recomputes the target model default, pinned keeps the explicit level", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mdt-resume-"));
  try {
    const sessionFile = join(dir, "mock-resume.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const strategy = createStrategy();
    const { store, appended } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });

    const mock = createMock(MODEL_MAX);
    mock.setState({ sessionFile });
    const manager = createManager(store, mock.client, { modelPriority: strategy });
    await manager.bind({ name: "w-resume-unpinned", cwd: "D:/tmp", profile: "worker", model: MODEL_MAX });
    await manager.bind({
      name: "w-resume-pinned",
      cwd: "D:/tmp",
      profile: "worker",
      model: MODEL_MAX,
      thinkingLevel: "medium",
    });
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });

    // Reload persisted delegation state into a fresh store (simulating /delegation on resume).
    const branchEntries = appended.map((entry, idx) => ({
      id: `state-${idx}`,
      type: "custom",
      customType: entry.customType,
      data: entry.data,
    }));
    const reloadedStore = new DelegationStateStore({ appendEntry: () => {} } as never);
    reloadedStore.load({ sessionManager: { getBranch: () => branchEntries } } as never);

    // Simulate a historical (pre-pinnedThinkingLevel) unpinned record: the stored xhigh was
    // only a model default, not an explicit caller pin.
    reloadedStore.updateWorker("w-resume-unpinned", {
      thinkingLevel: "xhigh",
      desiredThinkingLevel: "xhigh",
      pinnedThinkingLevel: undefined,
    });

    const resumedMock = createMock(MODEL_MAX);
    resumedMock.setState({ sessionFile });
    const resumedMgr = createManager(reloadedStore, resumedMock.client, { modelPriority: strategy });

    const unpinnedSaved = reloadedStore.getWorker("w-resume-unpinned")!;
    const resumedUnpinned = await resumedMgr.bind(buildResumeBindOptions(unpinnedSaved));
    assert.equal(resumedUnpinned.model, MODEL_MAX);
    assert.equal(resumedUnpinned.thinkingLevel, "max");
    assert.equal(resumedUnpinned.desiredThinkingLevel, "max");
    assert.equal(resumedUnpinned.pinnedThinkingLevel, false);

    const pinnedSaved = reloadedStore.getWorker("w-resume-pinned")!;
    assert.equal(pinnedSaved.pinnedThinkingLevel, true);
    const resumedPinned = await resumedMgr.bind(buildResumeBindOptions(pinnedSaved));
    assert.equal(resumedPinned.thinkingLevel, "medium");
    assert.equal(resumedPinned.desiredThinkingLevel, "medium");
    assert.equal(resumedPinned.pinnedThinkingLevel, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
