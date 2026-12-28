import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { AgyCliAdapter, type AgyProcessRequest } from "../src/agy-adapter.ts";
import { formatTopologySnapshot } from "../src/ipc-tools.ts";
import {
  clampThinkingLevelForModel,
  extractSupportedThinkingLevels,
  ModelPriorityManager,
  type ModelCatalogEntry,
  type ModelPriorityOptions,
} from "../src/model-priority.ts";
import { forEachJsonlLine } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import { classifyResumeEligibility, formatProxyControlSnapshot } from "../src/topology.ts";
import type { TurnSettledNotice, WorkerThinkingLevel } from "../src/types.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

const SYNTH_ORCH_CHAIN = ["synth/alpha-pro", "synth/alpha-standard"];
const SYNTH_WORKER_CHAIN = [
  "synth/alpha-pro",
  "alt/gamma-free",
  "alt/gamma-pro",
  "alt/delta-flash",
];
const SYNTH_LIGHT_MODEL = "synth/alpha-light";

function normalizeSyntheticAlias(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return raw;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("legacy-")) {
    const colon = lower.indexOf(":");
    const body = colon >= 0 ? lower.slice(0, colon) : lower;
    const suffix = colon >= 0 ? trimmed.slice(colon) : "";
    const map: Record<string, string> = {
      "legacy-pro": "synth/alpha-pro",
      "legacy-standard": "synth/alpha-standard",
      "legacy-light": "synth/alpha-light",
    };
    const mapped = map[body];
    if (mapped) return `${mapped}${suffix}`;
  }
  return trimmed;
}

function createTieredPriority(options: Partial<ModelPriorityOptions> = {}): ModelPriorityManager {
  return new ModelPriorityManager({
    profileChains: {
      orchestrator: [...SYNTH_ORCH_CHAIN],
      worker: [...SYNTH_WORKER_CHAIN],
      "read-only": [...SYNTH_WORKER_CHAIN],
    },
    extraFallbackModels: [SYNTH_LIGHT_MODEL],
    normalizeModelId: normalizeSyntheticAlias,
    ...options,
  });
}

const FULL_TIERED_CATALOG: ModelCatalogEntry[] = [
  {
    provider: "synth",
    id: "alpha-pro",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "synth",
    id: "alpha-standard",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "synth",
    id: "alpha-light",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "alt",
    id: "gamma-free",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "alt",
    id: "gamma-pro",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "alt",
    id: "delta-flash",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
];

function emitAssistantError(mock: ReturnType<typeof createMockRpcClient>, message: string, ts: number): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: message,
      timestamp: ts,
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("profile-tiered priority chains select policy-configured orchestrator and leaf chains with graceful partial catalog and empty pass-through compatibility", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mocks = new Map<string, ReturnType<typeof createMockRpcClient>>();
  const priority = createTieredPriority({ cooldownMs: 8 * 60_000 });

  // Unconfigured kernel ModelPriorityManager starts completely empty (pass-through).
  const emptyPriority = new ModelPriorityManager();
  assert.deepEqual(emptyPriority.getPriorityChain("orchestrator"), []);
  assert.deepEqual(emptyPriority.getPriorityChain("worker"), []);
  assert.deepEqual(emptyPriority.selectDefaultModel(FULL_TIERED_CATALOG, "worker", "pi-rpc"), {});

  assert.deepEqual(priority.getPriorityChain("orchestrator"), [...SYNTH_ORCH_CHAIN]);
  assert.deepEqual(priority.getPriorityChain("worker"), [...SYNTH_WORKER_CHAIN]);
  assert.deepEqual(priority.getPriorityChain("read-only"), [...SYNTH_WORKER_CHAIN]);

  const spawnedOpts = new Map<string, { model?: string; args?: string[] }>();
  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority: priority,
    allowedWorkerTools: ["read", "bash", "edit", "write", "worker_bind", "delegate_task", "task_status"],
    createClient: (opts) => {
      const name = opts.env?.PI_DELEGATION_WORKER_NAME ?? `w-${mocks.size}`;
      spawnedOpts.set(name, { model: opts.model, args: opts.args });
      const rawModelArg = opts.model;
      const initialModel = (() => {
        if (rawModelArg?.includes("/")) {
          const slash = rawModelArg.indexOf("/");
          return { provider: rawModelArg.slice(0, slash), id: rawModelArg.slice(slash + 1) };
        }
        return { provider: "anthropic", id: "claude-sonnet-4-5" };
      })();
      const m = createMockRpcClient({
        model: initialModel,
        availableModels: FULL_TIERED_CATALOG,
      });
      mocks.set(name, m);
      return m.client;
    },
  });

  const orch = await manager.bind({ name: "orch1", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(orch.model, "synth/alpha-pro");
  assert.equal(orch.thinkingLevel, "xhigh");

  const leaf = await manager.bind({ name: "leaf1", cwd: "D:/tmp", parent: "orch1", profile: "worker" });
  assert.equal(leaf.model, "synth/alpha-pro");
  assert.equal(leaf.thinkingLevel, "xhigh");

  const ro = await manager.bind({ name: "ro1", cwd: "D:/tmp", parent: "orch1", profile: "read-only" });
  assert.equal(ro.model, "synth/alpha-pro");
  assert.equal(ro.thinkingLevel, "xhigh");

  // Explicit light model (synth/alpha-light) stays xhigh and is not overridden.
  const light = await manager.bind({
    name: "leaf-light",
    cwd: "D:/tmp",
    parent: "orch1",
    profile: "worker",
    model: SYNTH_LIGHT_MODEL,
  });
  assert.equal(light.model, "synth/alpha-light");
  assert.equal(light.thinkingLevel, "xhigh");
  const lightSpawn = spawnedOpts.get("leaf-light");
  assert.equal(lightSpawn?.model, "synth/alpha-light");
  assert.equal(lightSpawn?.args?.[(lightSpawn.args.indexOf("--thinking")) + 1], "xhigh");

  // Partial catalog without synth falls gracefully to alt tier.
  const altOnlyCatalog = FULL_TIERED_CATALOG.filter((m) => m.provider === "alt");
  const partialSelection = priority.selectDefaultModel(altOnlyCatalog, "worker", "pi-rpc");
  assert.equal(partialSelection.model, "alt/gamma-free");

  // Offline/empty catalog returns empty selection gracefully.
  assert.deepEqual(priority.selectDefaultModel([], "worker", "pi-rpc"), {});

  // Explicit preferredModel/fallbackModel constructor overrides all profiles.
  const legacyMgr = new ModelPriorityManager({
    preferredModel: "Custom/alpha",
    fallbackModel: "Custom/beta",
  });
  assert.deepEqual(legacyMgr.getPriorityChain("orchestrator"), ["Custom/alpha", "Custom/beta"]);
  assert.deepEqual(legacyMgr.getPriorityChain("worker"), ["Custom/alpha", "Custom/beta"]);
});

test("profile cooldown divergence, multi-level cascading fallback across synthetic tiers, partial/full recovery, pinnedModel, and orchestrator isolation", async () => {
  let now = 1_700_100_000_000;
  const priority = createTieredPriority({
    cooldownMs: 8 * 60_000,
    now: () => now,
  });

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mocks = new Map<string, ReturnType<typeof createMockRpcClient>>();

  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority: priority,
    allowedWorkerTools: ["read", "bash", "edit", "write", "worker_bind", "delegate_task", "task_status"],
    createClient: (opts) => {
      const m = createMockRpcClient({
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        availableModels: FULL_TIERED_CATALOG,
      });
      mocks.set(opts.env?.PI_DELEGATION_WORKER_NAME ?? "unknown", m);
      return m.client;
    },
  });

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.bind({ name: "w1", cwd: "D:/tmp", parent: "orch", profile: "worker" });
  await manager.bind({ name: "ro1", cwd: "D:/tmp", parent: "orch", profile: "read-only" });
  await manager.bind({ name: "w-pinned", cwd: "D:/tmp", parent: "orch", profile: "worker" });

  assert.equal(store.getWorker("orch")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("w1")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("ro1")?.model, "synth/alpha-pro");

  // 1. Fail alpha-pro on w1 with retry-after 15m -> worker falls back directly to alt/gamma-free (NEVER alpha-standard!).
  await manager.dispatch({ taskId: "T1", worker: "w1", goal: "Step 1", acceptance: ["ok"] });
  emitAssistantError(mocks.get("w1")!, "HTTP 429 Too Many Requests; retry after 900s", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w1");

  assert.equal(store.getWorker("w1")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w1")?.fallbackFrom, "synth/alpha-pro");
  assert.equal(priority.getActiveCooldowns().length, 1);

  // Profile cooldown divergence while alpha-pro is cooled down:
  // orchestrator -> synth/alpha-standard, whereas worker/read-only -> alt/gamma-free.
  assert.equal(
    priority.selectDefaultModel(FULL_TIERED_CATALOG, "orchestrator", "pi-rpc").model,
    "synth/alpha-standard",
  );
  assert.equal(
    priority.selectDefaultModel(FULL_TIERED_CATALOG, "worker", "pi-rpc").model,
    "alt/gamma-free",
  );
  assert.equal(
    priority.selectDefaultModel(FULL_TIERED_CATALOG, "read-only", "pi-rpc").model,
    "alt/gamma-free",
  );
  const orchDiv = await manager.bind({ name: "orch-div", cwd: "D:/tmp", profile: "orchestrator" });
  const roDiv = await manager.bind({ name: "ro-div", cwd: "D:/tmp", parent: "orch", profile: "read-only" });
  assert.equal(orchDiv.model, "synth/alpha-standard");
  assert.equal(orchDiv.fallbackFrom, "synth/alpha-pro");
  assert.equal(roDiv.model, "alt/gamma-free");
  assert.equal(roDiv.fallbackFrom, "synth/alpha-pro");

  // Pin w-pinned on alt/gamma-free so cooldown expiry must NOT move it later.
  await manager.setWorkerModel("w-pinned", { model: "alt/gamma-free", pin: true });
  assert.equal(store.getWorker("w-pinned")?.pinnedModel, true);

  // 2. While alpha-pro is cooled down (15m), alt/gamma-free hits 503 (8m cooldown) -> cascades to alt/gamma-pro!
  now += 60_000;
  await manager.steer("T1", "Retry on gamma-free");
  emitAssistantError(mocks.get("w1")!, "HTTP 503 Service Unavailable", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w1");

  assert.equal(store.getWorker("w1")?.model, "alt/gamma-pro");
  assert.equal(store.getWorker("w1")?.fallbackFrom, "synth/alpha-pro");
  assert.equal(priority.getActiveCooldowns().length, 2);

  // Verify [Delegation Control Snapshot], [Subtree Topology Status], and status() show tiered policy + BOTH active cooldowns.
  const proxySnap = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(proxySnap, /modelTiers \(pi-rpc\):/);
  assert.ok(proxySnap.includes("orchestrator=[synth/alpha-pro > synth/alpha-standard]"));
  assert.ok(
    proxySnap.includes("worker/read-only=[synth/alpha-pro > alt/gamma-free > alt/gamma-pro > alt/delta-flash]"),
  );
  assert.ok(proxySnap.includes("alpha-pro -> gamma-free"));
  assert.ok(proxySnap.includes("gamma-free -> gamma-pro"));

  const topoSnap = formatTopologySnapshot(manager.getTopologySnapshot("orch", { acknowledgeMemos: false }));
  assert.match(topoSnap, /modelTiers \(pi-rpc, 8m cooldown\):/);
  assert.ok(topoSnap.includes("alpha-pro -> gamma-free"));
  assert.ok(topoSnap.includes("gamma-free -> gamma-pro"));

  const statusLines = await manager.status();
  assert.equal(statusLines.filter((l) => l.startsWith("model-cooldown:")).length, 2);

  // 3. Cascade further: alt/gamma-pro -> alt/delta-flash.
  now += 10_000;
  await manager.steer("T1", "Retry on gamma-pro");
  emitAssistantError(mocks.get("w1")!, "ETIMEDOUT request timed out", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w1");
  assert.equal(store.getWorker("w1")?.model, "alt/delta-flash");
  assert.equal(priority.getActiveCooldowns().length, 3);

  // 4. Advance clock to +10m: gamma-free (expired at +9m) and gamma-pro (+9m10s)
  //    have expired, while alpha-pro (15m retry-after) is STILL in cooldown!
  //    w1 must partially ascend directly to the highest healthy worker tier: alt/gamma-free
  //    (preserving fallbackFrom=synth/alpha-pro, never touching alpha-standard).
  now = 1_700_100_000_000 + 10 * 60_000;
  assert.equal(priority.isModelInCooldown("synth/alpha-pro"), true);
  assert.equal(priority.isModelInCooldown("alt/gamma-free"), false);

  await manager.steer("T1", "Proceed after partial expiry");
  assert.equal(store.getWorker("w1")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w1")?.fallbackFrom, "synth/alpha-pro");

  // 5. Advance past alpha-pro's 15m cooldown -> w1 and orchDiv ascend back to alpha-pro and clear fallbackFrom!
  now = 1_700_100_000_000 + 16 * 60_000;
  assert.equal(priority.isInCooldown(), false);

  mocks.get("w1")!.emit({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", timestamp: now, content: [{ type: "text", text: "Done on gamma-free" }] },
  } as unknown as JsonAgentSessionEvent);
  mocks.get("w1")!.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  await manager.dispatch({ taskId: "T2", worker: "w1", goal: "Step 2", acceptance: ["ok"] });
  assert.equal(store.getWorker("w1")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("w1")?.fallbackFrom, undefined);

  await manager.dispatch({ taskId: "T-ORCH-REC", worker: "orch-div", goal: "Orch recover", acceptance: ["ok"] });
  assert.equal(store.getWorker("orch-div")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("orch-div")?.fallbackFrom, undefined);

  // Pinned worker stays strictly on alt/gamma-free even after all cooldowns expire.
  await manager.dispatch({ taskId: "T-PIN", worker: "w-pinned", goal: "Pinned run", acceptance: ["ok"] });
  assert.equal(store.getWorker("w-pinned")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w-pinned")?.pinnedModel, true);

  // 6. alt/* cooldowns leave orchestrator's synth chain completely unaffected,
  //    while an error on orchestrator's alpha-pro diverges to alpha-standard (not alt).
  priority.recordError(
    "alt/gamma-free",
    { category: "RATE_LIMIT", retryable: true, message: "alt 429" },
    { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
  );
  priority.recordError(
    "alt/gamma-pro",
    { category: "UPSTREAM_5XX", retryable: true, message: "alt 503" },
    { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
  );
  priority.recordError(
    "alt/delta-flash",
    { category: "TIMEOUT", retryable: true, message: "alt timeout" },
    { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(priority.getCooldownStatus("orchestrator").active, false);
  assert.equal(
    priority.selectDefaultModel(FULL_TIERED_CATALOG, "orchestrator", "pi-rpc").model,
    "synth/alpha-pro",
  );

  await manager.dispatch({ taskId: "T-ORCH-ISO", worker: "orch", goal: "Orch unaffected by alt", acceptance: ["ok"] });
  assert.equal(store.getWorker("orch")?.model, "synth/alpha-pro");

  // Clear alt cooldowns and fail alpha-pro on orch -> orch falls back to alpha-standard while worker falls back to gamma-free.
  priority.clearCooldown();
  emitAssistantError(mocks.get("orch")!, "HTTP 429 Too Many Requests", now + 50);
  await waitForMicrotasks();
  await manager.getWorkerModel("orch");
  assert.equal(store.getWorker("orch")?.model, "synth/alpha-standard");
  assert.equal(
    priority.selectDefaultModel(FULL_TIERED_CATALOG, "worker", "pi-rpc").model,
    "alt/gamma-free",
  );
});

test("backend isolation: agy-cli leaf workers keep configured agy model and effort, unaffected by Pi model chains, cooldowns, or clamping", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-iso-"));
  try {
    const priority = createTieredPriority({ cooldownMs: 8 * 60_000 });
    // Put synth into active cooldown before binding agy-cli workers.
    priority.recordError(
      "synth/alpha-pro",
      { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
      { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
    );
    assert.equal(priority.getActiveCooldowns().length, 1);

    // Direct ModelPriorityManager & clampThinkingLevelForModel backend isolation checks.
    assert.deepEqual(priority.selectDefaultModel(FULL_TIERED_CATALOG, "worker", "agy-cli"), {});
    assert.equal(
      priority.recordError(
        "agy/synth-cli-xhigh",
        { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
        { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "agy-cli" },
      ).triggered,
      false,
    );
    assert.equal(
      clampThinkingLevelForModel("xhigh", { reasoning: false }, ["off"], "agy-cli"),
      "xhigh",
    );

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const agyCalls: AgyProcessRequest[] = [];
    const errors: WorkerErrorNotice[] = [];
    let failNext = false;

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-iso",
      modelPriority: priority,
      backendPolicies: {
        "agy-cli": {
          defaultProvider: "agy",
          defaultModel: "synth-cli-xhigh",
          defaultThinkingLevel: "xhigh",
        },
      },
      allowedWorkerTools: ["read", "grep", "find", "ls", "edit", "write", "bash"],
      defaultTools: ["read", "grep", "find", "ls"],
      onWorkerError: (notice) => {
        errors.push(notice);
      },
      agyRunner: async (req) => {
        agyCalls.push(req);
        if (failNext) {
          return { exitCode: 1, stdout: "", stderr: "HTTP 429 RESOURCE_EXHAUSTED: Quota exceeded from agy pool" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-iso-1",
            status: "SUCCESS",
            response: "Independent cross-review passed.",
          }),
          stderr: "",
        };
      },
    });

    const agyWorker = await manager.bind({
      name: "agy-leaf",
      cwd: tempRoot,
      backend: "agy-cli",
      profile: "worker",
    });
    const agyRo = await manager.bind({
      name: "agy-audit",
      cwd: tempRoot,
      backend: "agy-cli",
      profile: "read-only",
    });

    assert.equal(agyWorker.model, "agy/synth-cli-xhigh");
    assert.equal(agyWorker.thinkingLevel, "xhigh");
    assert.equal(agyWorker.fallbackFrom, undefined);
    assert.equal(agyRo.model, "agy/synth-cli-xhigh");
    assert.equal(agyRo.thinkingLevel, "xhigh");

    await manager.dispatch({
      taskId: "T-AGY-OK",
      worker: "agy-audit",
      goal: "Independent audit",
      acceptance: ["done"],
    });
    for (let i = 0; i < 40 && agyCalls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(agyCalls.length, 1);
    const mIdx = agyCalls[0]!.args.indexOf("--model");
    const eIdx = agyCalls[0]!.args.indexOf("--effort");
    assert.ok(mIdx >= 0, "agy args must include --model");
    assert.ok(eIdx >= 0, "agy args must include --effort");
    assert.equal(agyCalls[0]!.args[mIdx + 1], "synth-cli-xhigh");
    assert.equal(agyCalls[0]!.args[eIdx + 1], "xhigh");

    // Trigger HTTP 429 error on agy-leaf: must NOT record any Pi cooldown or switch agy-leaf's model.
    failNext = true;
    await manager.dispatch({
      taskId: "T-AGY-429",
      worker: "agy-leaf",
      goal: "Trigger agy 429",
      acceptance: ["done"],
    });
    for (let i = 0; i < 40 && errors.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.cooldownTriggered, undefined);
    assert.equal(store.getWorker("agy-leaf")?.model, "agy/synth-cli-xhigh");
    assert.equal(priority.getActiveCooldowns().length, 1, "agy error must not add Pi cooldown entries");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("thinking level clamping prevents HTTP 400 on bind, manual switch, auto-fallback, and restores xhigh on recovery", async () => {
  // Pure unit checks for every metadata shape.
  assert.equal(clampThinkingLevelForModel("xhigh", { reasoning: false }), "off");
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null },
    }),
    "high",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevels: ["low", "medium"],
    }),
    "medium",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      supportedThinkingLevels: ["off", "low"],
    }),
    "low",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", { reasoning: true }, ["off", "low", "medium", "high"]),
    "high",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    }),
    "xhigh",
  );

  let now = 1_700_200_000_000;
  const priority = createTieredPriority({ cooldownMs: 8 * 60_000, now: () => now });
  const mixedCatalog: ModelCatalogEntry[] = [
    {
      provider: "synth",
      id: "alpha-pro",
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    },
    {
      provider: "alt",
      id: "gamma-free",
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
    },
    {
      provider: "alt",
      id: "gamma-pro",
      reasoning: false,
      contextWindow: 200_000,
    },
    {
      provider: "alt",
      id: "delta-flash",
      reasoning: true,
      supportedThinkingLevels: ["off", "low", "medium"],
      contextWindow: 200_000,
    },
  ];

  // Strict server guard: simulate HTTP 400 if an unsupported level is EVER sent to setThinkingLevel!
  const assertSupported = (level: WorkerThinkingLevel, model: { provider: string; id: string }): void => {
    const full = `${model.provider}/${model.id}`;
    if (full === "alt/gamma-free" && level === "xhigh") {
      throw new Error('HTTP 400: level "xhigh" not supported');
    }
    if (full === "alt/gamma-pro" && level !== "off") {
      throw new Error(`HTTP 400: non-reasoning model rejects thinking level "${level}"`);
    }
    if (full === "alt/delta-flash" && (level === "high" || level === "xhigh")) {
      throw new Error(`HTTP 400: level "${level}" not supported`);
    }
  };

  const mock = createMockRpcClient({
    model: { provider: "synth", id: "alpha-pro" },
    thinkingLevel: "xhigh",
    availableModels: mixedCatalog,
    onSetThinkingLevel: assertSupported,
  });

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, mock.client, { modelPriority: priority });

  // 1. Bind on alpha-pro -> stays xhigh.
  const bound = await manager.bind({ name: "w-clamp", cwd: "D:/tmp", profile: "worker" });
  assert.equal(bound.model, "synth/alpha-pro");
  assert.equal(bound.thinkingLevel, "xhigh");

  // 2. Manual switch to delta-flash with explicit thinkingLevel:"xhigh" -> clamps to medium without throwing HTTP 400.
  const manualSwitch = await manager.setWorkerModel("w-clamp", {
    model: "alt/delta-flash",
    thinkingLevel: "xhigh",
  });
  assert.equal(manualSwitch.model, "alt/delta-flash");
  assert.equal(manualSwitch.thinkingLevel, "medium");
  assert.match(manualSwitch.note ?? "", /Clamped thinkingLevel xhigh -> medium/);

  // Switch back to alpha-pro -> desiredThinking ("xhigh") is restored cleanly.
  const backToPro = await manager.setWorkerModel("w-clamp", {
    model: "synth/alpha-pro",
  });
  assert.equal(backToPro.thinkingLevel, "xhigh");

  // 3. Auto-fallback alpha-pro -> alt/gamma-free (max high) -> alt/gamma-pro (reasoning:false -> off).
  await manager.dispatch({ taskId: "T-CLAMP", worker: "w-clamp", goal: "Clamp fallback", acceptance: ["ok"] });
  emitAssistantError(mock, "HTTP 429 rate limited", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w-clamp");
  assert.equal(store.getWorker("w-clamp")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w-clamp")?.thinkingLevel, "high");

  now += 5_000;
  await manager.steer("T-CLAMP", "Retry on gamma-free");
  emitAssistantError(mock, "HTTP 503 upstream overloaded", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w-clamp");
  assert.equal(store.getWorker("w-clamp")?.model, "alt/gamma-pro");
  assert.equal(store.getWorker("w-clamp")?.thinkingLevel, "off");

  // 4. After cooldown expires, recovery back to alpha-pro restores xhigh!
  now += 9 * 60_000;
  await manager.steer("T-CLAMP", "Continue after cooldown expiry");
  assert.equal(store.getWorker("w-clamp")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("w-clamp")?.thinkingLevel, "xhigh");

  // 5. Bind directly with non-reasoning model -> clamped to off during bind.
  const nonReasonMock = createMockRpcClient({
    model: { provider: "alt", id: "gamma-pro" },
    thinkingLevel: "xhigh",
    availableModels: mixedCatalog,
    onSetThinkingLevel: assertSupported,
  });
  const nonReasonMgr = createManager(store, nonReasonMock.client, { modelPriority: priority });
  const boundOff = await nonReasonMgr.bind({
    name: "w-nonreason",
    cwd: "D:/tmp",
    profile: "worker",
    model: "alt/gamma-pro",
  });
  assert.equal(boundOff.thinkingLevel, "off");
});

test("worker_model(recover: true) resets FAILED / ERROR terminal task state and settledAt so recovered turn accurately emits SETTLED", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const settled: TurnSettledNotice[] = [];
  const mock = createMockRpcClient({
    model: { provider: "synth", id: "alpha-pro" },
    thinkingLevel: "xhigh",
    availableModels: FULL_TIERED_CATALOG,
  });
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => {
      settled.push(notice);
    },
  });

  await manager.bind({ name: "w-rec", cwd: "D:/tmp", profile: "worker" });
  await manager.dispatch({
    taskId: "T-REC-1",
    worker: "w-rec",
    goal: "Complete recovery task",
    acceptance: ["settled cleanly"],
  });

  // Turn fails and settles into terminal FAILED state (with settledAt, lastError, and activeTask cleared).
  const failTs = Date.now();
  emitAssistantError(mock, "HTTP 500 Internal Server Error", failTs);
  await waitForMicrotasks();

  const failedTask = store.getTask("T-REC-1");
  assert.equal(failedTask?.status, "FAILED");
  assert.ok(typeof failedTask?.settledAt === "number", "FAILED task should have settledAt before recovery");
  assert.match(failedTask?.lastError ?? "", /HTTP 500/);
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.taskStatus, "FAILED");

  // Recover in-place via worker_model(..., recover: true).
  const recovered = await manager.setWorkerModel("w-rec", {
    model: "alt/gamma-free",
    recover: true,
  });
  assert.equal(recovered.model, "alt/gamma-free");
  assert.match(recovered.note ?? "", /re-prompted/);

  const afterReset = store.getTask("T-REC-1");
  assert.equal(afterReset?.status, "RUNNING", "recover:true must reset FAILED task back to RUNNING");
  assert.equal(afterReset?.settledAt, undefined, "recover:true must clear stale settledAt");
  assert.equal(afterReset?.lastError, undefined, "recover:true must clear stale lastError");
  assert.equal(store.getWorker("w-rec")?.status, "waiting_llm");
  assert.equal(store.getWorker("w-rec")?.lastError, undefined);
  assert.ok(mock.promptCalls.some((p) => p.includes("[Hot Model Recovery]") && p.includes("Complete recovery task")));

  // Now the recovered turn succeeds cleanly -> MUST transition to SETTLED and emit SETTLED notice!
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: failTs + 5_000,
      content: [{ type: "text", text: "Recovered and finished successfully." }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  const finalTask = store.getTask("T-REC-1");
  assert.equal(finalTask?.status, "SETTLED");
  assert.equal(finalTask?.lastError, undefined);
  assert.ok(typeof finalTask?.settledAt === "number" && finalTask.settledAt >= failTs);
  assert.equal(store.getWorker("w-rec")?.status, "idle");
  assert.equal(settled.length, 2);
  assert.equal(settled[1]!.taskId, "T-REC-1");
  assert.equal(settled[1]!.taskStatus, "SETTLED");
  assert.equal(settled[1]!.error, undefined);
  assert.equal(settled[1]!.text, "Recovered and finished successfully.");

  // Also verify IPC dispatchIpc("model") infers "set" when only interrupt/recover are passed,
  // and does NOT resurrect an already cleanly SETTLED task.
  await manager.dispatch({
    taskId: "T-REC-2",
    worker: "w-rec",
    goal: "Second failure for IPC recover",
    acceptance: ["settled"],
  });
  const failTs2 = failTs + 10_000;
  // Simulate legacy/external ERROR status residue directly in store too.
  store.updateTask("T-REC-2", {
    status: "ERROR" as unknown as "FAILED",
    settledAt: failTs2,
    lastError: "Upstream gateway 502",
  });
  await manager.dispatchIpc("proxy", "model", {
    worker: "w-rec",
    interrupt: true,
    recover: true,
  });
  assert.equal(store.getTask("T-REC-2")?.status, "RUNNING");
  assert.equal(store.getTask("T-REC-2")?.settledAt, undefined);
  assert.equal(store.getTask("T-REC-2")?.lastError, undefined);

  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: failTs2 + 2_000,
      content: [{ type: "text", text: "IPC recover succeeded." }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getTask("T-REC-2")?.status, "SETTLED");
  assert.equal(settled.at(-1)?.taskStatus, "SETTLED");

  // Cleanly SETTLED task must NOT be resurrected when recover:true is called later.
  const settledAtBefore = store.getTask("T-REC-2")?.settledAt;
  await manager.setWorkerModel("w-rec", { recover: true });
  assert.equal(store.getTask("T-REC-2")?.status, "SETTLED");
  assert.equal(store.getTask("T-REC-2")?.settledAt, settledAtBefore);
});

test("streaming JSONL reader handles large multi-thousand-line session files, CRLF, malformed lines, offline worker_history, and AgyCliAdapter hydration", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-stream-jsonl-"));
  try {
    const sessionFile = join(tempRoot, "large-worker.jsonl");
    const lines: string[] = [
      JSON.stringify({
        type: "header",
        id: "sess-stream-1",
        backend: "agy-cli",
        remoteSessionId: "conv-stream-42",
        timestamp: "2026-04-01T00:00:00.000Z",
      }),
      "",
      "{not-valid-json-should-be-skipped",
    ];
    const totalMessages = 2_500;
    const baseTs = 1_710_000_000_000;
    const filler = "x".repeat(256);
    for (let i = 0; i < totalMessages; i += 1) {
      const role = i % 2 === 0 ? "user" : "assistant";
      const isErr = i === totalMessages - 3;
      lines.push(
        JSON.stringify({
          type: "message",
          id: `entry_hex_${i.toString(16)}`,
          timestamp: baseTs + i * 1000,
          message: {
            role,
            timestamp: baseTs + i * 1000,
            ...(isErr ? { stopReason: "error", errorMessage: "simulated stream error" } : {}),
            content: [{ type: "text", text: `entry-${i}-${filler}` }],
          },
        }),
      );
    }
    // Mix CRLF to verify crlfDelay: Infinity handling.
    await writeFile(sessionFile, lines.join("\r\n"), "utf8");

    // 1. Direct forEachJsonlLine test + ENOENT error propagation without unhandled stream errors.
    let counted = 0;
    await forEachJsonlLine(sessionFile, () => {
      counted += 1;
    });
    assert.equal(counted, totalMessages + 2); // header + malformed + messages (blank skipped)
    await assert.rejects(
      () => forEachJsonlLine(join(tempRoot, "does-not-exist.jsonl"), () => {}),
      /ENOENT/,
    );

    // 2. Offline WorkerManager.history() streaming read with limit, since, and onlyErrors filters.
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const manager = createManager(store, createMockRpcClient().client);
    store.setWorker("offline-stream", {
      name: "offline-stream",
      cwd: tempRoot,
      cliPath: "cli.js",
      profileDir: tempRoot,
      sessionFile,
      tools: ["read"],
      backend: "pi-rpc",
      profile: "worker",
      status: "offline",
      children: [],
      depth: 1,
      boundAt: baseTs,
      lastSeen: baseTs,
      stateUpdatedAt: baseTs,
    });

    const headEntries = await manager.history("offline-stream", { limit: 5 });
    assert.equal(headEntries.length, 5);
    assert.equal(headEntries[0]!.id, "entry_hex_0");

    const tailEntries = await manager.history("offline-stream", { limit: 5, tail: true });
    assert.equal(tailEntries.length, 5);
    assert.equal(tailEntries[0]!.id, `entry_hex_${(totalMessages - 5).toString(16)}`);
    assert.equal(tailEntries[4]!.id, `entry_hex_${(totalMessages - 1).toString(16)}`);
    assert.ok(tailEntries[4]!.text.startsWith(`entry-${totalMessages - 1}-`));

    const sinceEntries = await manager.history("offline-stream", {
      since: `entry_hex_${(totalMessages - 3).toString(16)}`,
      limit: 10,
    });
    assert.equal(sinceEntries.length, 2);
    assert.equal(sinceEntries[0]!.id, `entry_hex_${(totalMessages - 2).toString(16)}`);

    const errEntries = await manager.history("offline-stream", { onlyErrors: true, limit: 10 });
    assert.equal(errEntries.length, 1);
    assert.equal(errEntries[0]!.id, `entry_hex_${(totalMessages - 3).toString(16)}`);

    // 3. AgyCliAdapter streaming hydration from disk restores remoteSessionId, lastAssistantText, and messages.
    const agyAdapter = new AgyCliAdapter({
      workerName: "agy-stream",
      cwd: tempRoot,
      sessionFile,
      profile: "worker",
      tools: ["read"],
    });
    await agyAdapter.start();
    assert.equal(agyAdapter.getRemoteSessionId(), "conv-stream-42");
    const hydratedMessages = await agyAdapter.getMessages();
    assert.equal(hydratedMessages.length, totalMessages);
    const lastText = await agyAdapter.getLastAssistantText();
    assert.ok(lastText?.startsWith(`entry-${totalMessages - 1}-`));
    const agyErrs = await agyAdapter.getHistory({ onlyErrors: true, limit: 5 });
    assert.equal(agyErrs.length, 1);
    await agyAdapter.stop();
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("repo README.md documents M7 zero-policy SPI contract without private model or personal path leaks", () => {
  const repoReadmePath = join(process.cwd(), "README.md");
  assert.equal(existsSync(repoReadmePath), true, "repo README.md must exist");
  const repoReadme = readFileSync(repoReadmePath, "utf8");
  assert.equal(/synthetic-user-home/i.test(repoReadme), false, "README.md must not embed personal filesystem paths");
  assert.equal(/SyntheticProvider|AcmeAI|synthetic-studio|synthetic-routed|synthetic-flash|synthetic-model/i.test(repoReadme), false, "README.md must not embed private provider/model names");
  for (const token of ["pi.intersession.bridge.v1", "ModePolicy", "BridgeHost", "PI_BRIDGE_POLICY_CONFIG"]) {
    assert.ok(repoReadme.includes(token), `repo README.md missing M7 SPI token: ${token}`);
  }
});

test("P1 #1: thinkingLevelMap follows @earendil-works/pi-ai sparse-override semantics while preserving strict allowlists", () => {
  // Sparse null override: { xhigh: null } removes xhigh only, keeping default base ["off","minimal","low","medium","high"].
  const xhighDisabled: Partial<ModelCatalogEntry> = {
    reasoning: true,
    thinkingLevelMap: { xhigh: null },
  };
  assert.deepEqual(extractSupportedThinkingLevels(xhighDisabled), {
    levels: ["off", "minimal", "low", "medium", "high"],
    allowOff: true,
  });
  assert.equal(clampThinkingLevelForModel("xhigh", xhighDisabled), "high");
  assert.equal(clampThinkingLevelForModel("medium", xhighDisabled), "medium");
  assert.equal(clampThinkingLevelForModel("off", xhighDisabled), "off");

  // Sparse xhigh enablement: { xhigh: "xhigh" } keeps default base levels so explicit medium/high are NEVER upgraded to xhigh.
  const xhighSparse: Partial<ModelCatalogEntry> = {
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh" },
  };
  assert.deepEqual(extractSupportedThinkingLevels(xhighSparse), {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    allowOff: true,
  });
  assert.equal(clampThinkingLevelForModel("medium", xhighSparse), "medium");
  assert.equal(clampThinkingLevelForModel("high", xhighSparse), "high");
  assert.equal(clampThinkingLevelForModel("xhigh", xhighSparse), "xhigh");
  assert.equal(clampThinkingLevelForModel("max", xhighSparse), "xhigh");

  // Empty thinkingLevelMap ({}) without runtime getAvailableThinkingLevels() still clamps xhigh -> high.
  const emptyMap: Partial<ModelCatalogEntry> = {
    reasoning: true,
    thinkingLevelMap: {},
  };
  assert.deepEqual(extractSupportedThinkingLevels(emptyMap), {
    levels: ["off", "minimal", "low", "medium", "high"],
    allowOff: true,
  });
  assert.equal(clampThinkingLevelForModel("xhigh", emptyMap), "high");
  assert.equal(clampThinkingLevelForModel("high", emptyMap), "high");

  // Explicit off:null disables allowOff, and empty-string mapping removes high.
  const offAndHighDisabled: Partial<ModelCatalogEntry> = {
    reasoning: true,
    thinkingLevelMap: { off: null, high: "" },
  };
  assert.deepEqual(extractSupportedThinkingLevels(offAndHighDisabled), {
    levels: ["minimal", "low", "medium"],
    allowOff: false,
  });
  assert.equal(clampThinkingLevelForModel("xhigh", offAndHighDisabled), "medium");
  assert.equal(clampThinkingLevelForModel("off", offAndHighDisabled), "minimal");

  // reasoning: false always clamps to off even if thinkingLevelMap lists xhigh.
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: false,
      thinkingLevelMap: { xhigh: "xhigh" },
    }),
    "off",
  );

  // Strict full-enumeration allowlists still work via supportedThinkingLevels / thinkingLevels.
  assert.equal(
    clampThinkingLevelForModel("xhigh", { reasoning: true, supportedThinkingLevels: ["low", "medium"] }),
    "medium",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", { reasoning: true, thinkingLevels: ["off", "low"] }),
    "low",
  );
});

test("P2 #2: out-of-chain explicit light model falls back to highest healthy worker tier, preserves preferredModel/fallbackFrom, and auto-recovers once its own cooldown expires", async () => {
  let now = 1_700_300_000_000;
  const priority = createTieredPriority({
    cooldownMs: 8 * 60_000,
    now: () => now,
  });
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "synth", id: "alpha-light" },
    thinkingLevel: "xhigh",
    availableModels: FULL_TIERED_CATALOG,
  });
  const manager = createManager(store, mock.client, { modelPriority: priority });

  const bound = await manager.bind({
    name: "w-light",
    cwd: "D:/tmp",
    profile: "worker",
    model: SYNTH_LIGHT_MODEL,
  });
  assert.equal(bound.model, "synth/alpha-light");

  // 1. alpha-light fails with 15m retry-after -> falls back to profileChain[0] (synth/alpha-pro).
  await manager.dispatch({ taskId: "T-H1", worker: "w-light", goal: "Light task", acceptance: ["ok"] });
  emitAssistantError(mock, "HTTP 429 rate limited; retry after 900s", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w-light");
  assert.equal(store.getWorker("w-light")?.model, "synth/alpha-pro");
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.fallbackFrom, "synth/alpha-light");

  // 2. alpha-pro fails with 8m cooldown -> cascades directly to alt/gamma-free while preserving alpha-light as original preferred/fallbackFrom.
  now += 60_000;
  await manager.steer("T-H1", "Retry on alpha-pro");
  emitAssistantError(mock, "HTTP 503 Service Unavailable", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w-light");
  assert.equal(store.getWorker("w-light")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.fallbackFrom, "synth/alpha-light");

  // 3. Advance to +10m: alpha-pro cooldown expired, alpha-light STILL in cooldown (15m).
  //    Partial recovery ascends gamma-free -> alpha-pro and MUST preserve fallbackFrom=synth/alpha-light!
  now = 1_700_300_000_000 + 10 * 60_000;
  assert.equal(priority.isModelInCooldown("synth/alpha-light"), true);
  assert.equal(priority.isModelInCooldown("synth/alpha-pro"), false);

  await manager.steer("T-H1", "Proceed after alpha-pro recovery");
  assert.equal(store.getWorker("w-light")?.model, "synth/alpha-pro");
  assert.equal(
    store.getWorker("w-light")?.fallbackFrom,
    "synth/alpha-light",
    "partial recovery to profileChain[0] must not clear fallbackFrom for an out-of-chain preferred model",
  );
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");

  // 4. Advance to +16m: alpha-light cooldown expires -> next dispatch fully recovers back to alpha-light and clears fallbackFrom.
  now = 1_700_300_000_000 + 16 * 60_000;
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: now,
      content: [{ type: "text", text: "Done on alpha-pro" }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  await manager.dispatch({ taskId: "T-H2", worker: "w-light", goal: "Next light task", acceptance: ["ok"] });
  assert.equal(store.getWorker("w-light")?.model, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.fallbackFrom, undefined);

  // 5. When alpha-pro is ALREADY in cooldown (15m), alpha-light failure falls back directly to alt/gamma-free
  //    and recovers back to alpha-light once its 8m cooldown expires (even while alpha-pro is still in cooldown).
  priority.recordError(
    "synth/alpha-pro",
    { category: "RATE_LIMIT", retryable: true, message: "alpha-pro 429", retryAfterMs: 15 * 60_000 },
    { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
  );
  emitAssistantError(mock, "HTTP 503 alpha-light unavailable", now + 10);
  await waitForMicrotasks();
  await manager.getWorkerModel("w-light");
  assert.equal(store.getWorker("w-light")?.model, "alt/gamma-free");
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.fallbackFrom, "synth/alpha-light");

  now += 9 * 60_000;
  assert.equal(priority.isModelInCooldown("synth/alpha-pro"), true);
  assert.equal(priority.isModelInCooldown("synth/alpha-light"), false);
  await manager.steer("T-H2", "Recover alpha-light directly from alt while alpha-pro still cooled down");
  assert.equal(store.getWorker("w-light")?.model, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.preferredModel, "synth/alpha-light");
  assert.equal(store.getWorker("w-light")?.fallbackFrom, undefined);
});

test("P2 #3: persisted desiredThinkingLevel survives clamped fallback + suspend/resume and restores xhigh on cooldown recovery", async () => {
  let now = 1_700_400_000_000;
  const priority = createTieredPriority({ cooldownMs: 8 * 60_000, now: () => now });
  const catalogWithClampedFallback: ModelCatalogEntry[] = [
    {
      provider: "synth",
      id: "alpha-pro",
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: { xhigh: "xhigh" },
    },
    {
      provider: "alt",
      id: "gamma-free",
      reasoning: false,
      contextWindow: 1_000_000,
    },
  ];

  const tempRoot = await mkdtemp(join(tmpdir(), "pi-tiered-p23-"));
  try {
    const sessionFile = join(tempRoot, "w-res.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const { store, appended } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock1 = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "xhigh",
      availableModels: catalogWithClampedFallback,
    });
    mock1.setState({ sessionFile });
    const manager1 = createManager(store, mock1.client, { modelPriority: priority });

    const bound = await manager1.bind({ name: "w-res", cwd: "D:/tmp", profile: "worker" });
    assert.equal(bound.model, "synth/alpha-pro");
    assert.equal(bound.thinkingLevel, "xhigh");
    assert.equal(bound.desiredThinkingLevel, "xhigh");

    // Trigger cooldown fallback to non-reasoning gamma-free -> active thinkingLevel clamped to "off", desiredThinkingLevel remains "xhigh".
    await manager1.dispatch({ taskId: "T-RES-1", worker: "w-res", goal: "Fallback before suspend", acceptance: ["ok"] });
    emitAssistantError(mock1, "HTTP 429 Too Many Requests", now + 10);
    await waitForMicrotasks();
    await manager1.getWorkerModel("w-res");

    const clampedBinding = store.getWorker("w-res");
    assert.equal(clampedBinding?.model, "alt/gamma-free");
    assert.equal(clampedBinding?.thinkingLevel, "off");
    assert.equal(clampedBinding?.desiredThinkingLevel, "xhigh");
    assert.equal(clampedBinding?.fallbackFrom, "synth/alpha-pro");

    // Suspend (simulating /delegation off) and reload persisted delegation-state into a brand new store & WorkerManager (simulating /delegation on resume).
    await manager1.stopAll({ suspendForResume: true, reason: "suspended" });
    const branchEntries = appended.map((entry, idx) => ({
      id: `state-${idx}`,
      type: "custom",
      customType: entry.customType,
      data: entry.data,
    }));
    const reloadedPi = { appendEntry: () => {} } as unknown as ExtensionAPI;
    const reloadedStore = new DelegationStateStore(reloadedPi);
    reloadedStore.load({
      sessionManager: { getBranch: () => branchEntries },
    } as unknown as ExtensionContext);

    const saved = reloadedStore.getWorker("w-res");
    assert.ok(saved);
    assert.equal(saved.thinkingLevel, "off");
    assert.equal(saved.desiredThinkingLevel, "xhigh");
    assert.equal(saved.fallbackFrom, "synth/alpha-pro");

    const mock2 = createMockRpcClient({
      model: { provider: "alt", id: "gamma-free" },
      thinkingLevel: "off",
      availableModels: catalogWithClampedFallback,
    });
    mock2.setState({ sessionFile });
    const manager2 = createManager(reloadedStore, mock2.client, { modelPriority: priority });

    // Resume bind mirrors resumeWorkers() forwarding thinkingLevel + desiredThinkingLevel.
    const resumed = await manager2.bind({
      name: saved.name,
      cwd: saved.cwd,
      sessionFile: saved.sessionFile,
      model: saved.model,
      thinkingLevel: saved.thinkingLevel,
      desiredThinkingLevel: saved.desiredThinkingLevel,
      preferredModel: saved.preferredModel,
      fallbackFrom: saved.fallbackFrom,
      pinnedModel: saved.pinnedModel ?? false,
      backend: saved.backend,
      profile: saved.profile,
    });
    assert.equal(resumed.model, "alt/gamma-free");
    assert.equal(resumed.thinkingLevel, "off");
    assert.equal(resumed.desiredThinkingLevel, "xhigh");

    // Advance past cooldown expiry -> next dispatch recovers back to alpha-pro AND restores xhigh!
    now += 9 * 60_000;
    await manager2.dispatch({ taskId: "T-RES-2", worker: "w-res", goal: "Recover after resume", acceptance: ["ok"] });
    assert.equal(reloadedStore.getWorker("w-res")?.model, "synth/alpha-pro");
    assert.equal(reloadedStore.getWorker("w-res")?.thinkingLevel, "xhigh");
    assert.equal(reloadedStore.getWorker("w-res")?.desiredThinkingLevel, "xhigh");
    assert.equal(reloadedStore.getWorker("w-res")?.fallbackFrom, undefined);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("P2 #4: getWorkerModel / listWorkerModels / setWorkerModel isolate cooldown reporting by backend and profile", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-cd-iso-"));
  try {
    const priority = createTieredPriority({ cooldownMs: 8 * 60_000 });
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mocks = new Map<string, ReturnType<typeof createMockRpcClient>>();

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-cd-iso",
      modelPriority: priority,
      backendPolicies: {
        "agy-cli": {
          defaultProvider: "agy",
          defaultModel: "synth-cli-xhigh",
          defaultThinkingLevel: "xhigh",
        },
      },
      allowedWorkerTools: ["read", "bash", "edit", "write", "worker_bind", "delegate_task", "task_status"],
      createClient: (opts) => {
        const m = createMockRpcClient({
          model: { provider: "anthropic", id: "claude-sonnet-4-5" },
          availableModels: FULL_TIERED_CATALOG,
        });
        mocks.set(opts.env?.PI_DELEGATION_WORKER_NAME ?? `w-${mocks.size}`, m);
        return m.client;
      },
      agyRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ conversation_id: "c-1", status: "SUCCESS", response: "ok" }),
        stderr: "",
      }),
    });

    await manager.bind({ name: "orch", cwd: tempRoot, profile: "orchestrator" });
    await manager.bind({ name: "pi-leaf", cwd: tempRoot, parent: "orch", profile: "worker" });
    await manager.bind({
      name: "agy-leaf",
      cwd: tempRoot,
      parent: "orch",
      profile: "worker",
      backend: "agy-cli",
    });

    // Activate cooldown ONLY on worker chain (alt/gamma-free).
    priority.recordError(
      "alt/gamma-free",
      { category: "RATE_LIMIT", retryable: true, message: "worker 429" },
      { profile: "worker", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
    );

    // 1. pi-rpc worker sees worker cooldown.
    const leafGet = await manager.getWorkerModel("pi-leaf");
    assert.equal(leafGet.cooldown?.active, true);
    assert.equal(leafGet.cooldown?.model, "alt/gamma-free");
    const leafList = await manager.listWorkerModels("pi-leaf");
    assert.equal(leafList.cooldown?.active, true);

    // 2. pi-rpc orchestrator MUST NOT see alt worker cooldown.
    const orchGet = await manager.getWorkerModel("orch");
    assert.equal(orchGet.cooldown?.active, false);
    assert.deepEqual(orchGet.cooldown?.activeCooldowns, []);
    const orchList = await manager.listWorkerModels("orch");
    assert.equal(orchList.cooldown?.active, false);
    const orchSet = await manager.setWorkerModel("orch", { thinkingLevel: "high" });
    assert.equal(orchSet.cooldown?.active, false);

    // 3. agy-cli leaf MUST NOT receive any Pi cooldown (online get/list/set AND offline get/set).
    const agyGet = await manager.getWorkerModel("agy-leaf");
    assert.equal(agyGet.cooldown, undefined);
    const agyList = await manager.listWorkerModels("agy-leaf");
    assert.equal(agyList.cooldown, undefined);
    const agySet = await manager.setWorkerModel("agy-leaf", { thinkingLevel: "high" });
    assert.equal(agySet.cooldown, undefined);

    await manager.unbind("agy-leaf");
    const agyOfflineGet = await manager.getWorkerModel("agy-leaf");
    assert.equal(agyOfflineGet.cooldown, undefined);
    const agyOfflineSet = await manager.setWorkerModel("agy-leaf", { thinkingLevel: "xhigh" });
    assert.equal(agyOfflineSet.cooldown, undefined);

    // 4. Add orchestrator-only cooldown (alpha-standard): each profile sees ONLY its own non-shared cooldown.
    priority.recordError(
      "synth/alpha-standard",
      { category: "UPSTREAM_5XX", retryable: true, message: "orch 503" },
      { profile: "orchestrator", catalog: FULL_TIERED_CATALOG, backend: "pi-rpc" },
    );
    const orchGet2 = await manager.getWorkerModel("orch");
    assert.equal(orchGet2.cooldown?.active, true);
    assert.deepEqual(
      orchGet2.cooldown?.activeCooldowns?.map((c) => c.model),
      ["synth/alpha-standard"],
    );
    const leafGet2 = await manager.getWorkerModel("pi-leaf");
    assert.deepEqual(
      leafGet2.cooldown?.activeCooldowns?.map((c) => c.model),
      ["alt/gamma-free"],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("P2 #5: clampAndApplyThinkingLevel ignores stale rpcMeta when getState().model does not match switched activeModel", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const catalog: ModelCatalogEntry[] = [
    {
      provider: "synth",
      id: "alpha-pro",
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: { xhigh: "xhigh" },
    },
    {
      provider: "alt",
      id: "gamma-free",
      reasoning: false,
      contextWindow: 200_000,
    },
  ];

  // Simulate a lagging RPC getState() that still reports the OLD non-reasoning model right after setModel() succeeds!
  let lagStaleModel = false;
  let activeStateModel: Record<string, unknown> = {
    provider: "alt",
    id: "gamma-free",
    reasoning: false,
  };
  let activeThinking: WorkerThinkingLevel = "off";
  const appliedThinking: WorkerThinkingLevel[] = [];

  const mock = createMockRpcClient({
    model: { provider: "alt", id: "gamma-free" },
    thinkingLevel: "off",
    availableModels: catalog,
  });
  mock.client.getState = async () =>
    ({
      isStreaming: false,
      isCompacting: false,
      pendingMessageCount: 0,
      messageCount: 0,
      model: lagStaleModel
        ? { provider: "alt", id: "gamma-free", reasoning: false }
        : activeStateModel,
      thinkingLevel: activeThinking,
      sessionFile: "D:/tmp/stale-meta.jsonl",
    }) as any;
  mock.client.setModel = async (provider, modelId) => {
    activeStateModel = { provider, id: modelId };
    return { provider, id: modelId };
  };
  mock.client.setThinkingLevel = async (level) => {
    appliedThinking.push(level);
    activeThinking = level;
  };

  const manager = createManager(store, mock.client, { modelPriority: createTieredPriority() });
  const bound = await manager.bind({
    name: "w-stale",
    cwd: "D:/tmp",
    profile: "worker",
    model: "alt/gamma-free",
  });
  assert.equal(bound.thinkingLevel, "off");
  assert.equal(bound.desiredThinkingLevel, "xhigh");

  // Switch to a brand-new xhigh-capable model NOT yet in catalog OR in catalog while getState() lags with old reasoning:false rpcMeta.
  lagStaleModel = true;
  const switched = await manager.setWorkerModel("w-stale", {
    model: "synth/alpha-pro",
  });
  assert.equal(switched.model, "synth/alpha-pro");
  assert.equal(
    switched.thinkingLevel,
    "xhigh",
    "stale reasoning:false rpcMeta from previous model must not clamp the newly switched xhigh model to off",
  );
  assert.equal(appliedThinking.at(-1), "xhigh");

  // Even for an unlisted model not in catalog (so catalogEntry is undefined and ONLY stale rpcMeta exists),
  // mismatched stale rpcMeta must NOT contaminate clamping to "off"!
  const switchedUnlisted = await manager.setWorkerModel("w-stale", {
    model: "CustomProvider/brand-new-reasoning-model",
    thinkingLevel: "high",
  });
  assert.equal(switchedUnlisted.model, "CustomProvider/brand-new-reasoning-model");
  assert.equal(
    switchedUnlisted.thinkingLevel,
    "high",
    "unlisted model must not inherit stale reasoning:false from mismatched getState().model",
  );
});

test("caller-injected normalizeModelId migrates persisted aliases across DelegationStateStore.load and WorkerManager resume flow", async () => {
  const priority = createTieredPriority({ cooldownMs: 8 * 60_000 });
  assert.equal(priority.normalizeModelId?.("legacy-pro"), "synth/alpha-pro");
  assert.equal(priority.normalizeModelId?.("legacy-standard:xhigh"), "synth/alpha-standard:xhigh");

  // 2. DelegationStateStore.load migrates persisted alias worker models, preferredModel, and fallbackFrom via normalizeModelId hook.
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-tiered-mig-"));
  try {
    const orchSession = join(tempRoot, "orch-legacy.jsonl");
    const leafSession = join(tempRoot, "leaf-legacy.jsonl");
    const roSession = join(tempRoot, "ro-legacy.jsonl");
    for (const file of [orchSession, leafSession, roSession]) await writeFile(file, "", "utf8");
    const now = 1_700_500_000_000;
    const legacyEntry = {
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 4, updatedAt: now },
        workers: {
          "orch-legacy": {
            name: "orch-legacy",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            sessionFile: orchSession,
            tools: ["read", "worker_bind", "delegate_task"],
            backend: "pi-rpc",
            profile: "orchestrator",
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            parent: "proxy",
            children: ["leaf-legacy", "ro-legacy"],
            depth: 1,
            model: "legacy-standard",
            preferredModel: "legacy-pro",
            fallbackFrom: "legacy-pro",
            pinnedModel: false,
            thinkingLevel: "xhigh",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
          "leaf-legacy": {
            name: "leaf-legacy",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            sessionFile: leafSession,
            tools: ["read", "edit"],
            backend: "pi-rpc",
            profile: "worker",
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            parent: "orch-legacy",
            children: [],
            depth: 2,
            model: "alt/gamma-free",
            preferredModel: "legacy-pro",
            fallbackFrom: "legacy-pro",
            pinnedModel: false,
            thinkingLevel: "xhigh",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
          "ro-legacy": {
            name: "ro-legacy",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            sessionFile: roSession,
            tools: ["read"],
            backend: "pi-rpc",
            profile: "read-only",
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            parent: "orch-legacy",
            children: [],
            depth: 2,
            model: "legacy-light",
            preferredModel: "legacy-light",
            pinnedModel: false,
            thinkingLevel: "high",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
        },
        tasks: {},
      },
    };

    const { store, context } = createFakeStore([legacyEntry]);
    store.setNormalizeModelId((m) => (m ? priority.normalizeModelId?.(m) : m));
    store.load(context);

    assert.equal(store.getWorker("orch-legacy")?.model, "synth/alpha-standard");
    assert.equal(store.getWorker("orch-legacy")?.preferredModel, "synth/alpha-pro");
    assert.equal(store.getWorker("orch-legacy")?.fallbackFrom, "synth/alpha-pro");

    assert.equal(store.getWorker("leaf-legacy")?.model, "alt/gamma-free");
    assert.equal(store.getWorker("leaf-legacy")?.preferredModel, "synth/alpha-pro");
    assert.equal(store.getWorker("leaf-legacy")?.fallbackFrom, "synth/alpha-pro");

    assert.equal(store.getWorker("ro-legacy")?.model, "synth/alpha-light");
    assert.equal(store.getWorker("ro-legacy")?.preferredModel, "synth/alpha-light");

    // 3. Resume eligibility + WorkerManager.bind (mirroring resumeWorkers() in src/index.ts)
    //    spawns with normalized models and auto-recovers fallback workers when no cooldown is active.
    const resumePriority = createTieredPriority({ cooldownMs: 8 * 60_000, now: () => now });
    const spawnedModels = new Map<string, string | undefined>();
    const manager = createManager(store, createMockRpcClient().client, {
      modelPriority: resumePriority,
      topology: createSyntheticTopology(),
      allowedWorkerTools: ["read", "edit", "worker_bind", "delegate_task"],
      createClient: (opts) => {
        const name = opts.env?.PI_DELEGATION_WORKER_NAME ?? "unknown";
        spawnedModels.set(name, opts.model);
        const slash = opts.model?.indexOf("/") ?? -1;
        const initialModel =
          slash > 0 && opts.model
            ? { provider: opts.model.slice(0, slash), id: opts.model.slice(slash + 1) }
            : opts.model
              ? { provider: "synth", id: opts.model }
              : { provider: "anthropic", id: "claude-sonnet-4-5" };
        return createMockRpcClient({
          availableModels: FULL_TIERED_CATALOG,
          model: initialModel,
        }).client;
      },
    });

    const { eligible, archived } = classifyResumeEligibility(manager.listWorkerBindings(), {
      limits: manager.getTopologyLimits(),
      allowRootLeafWorkers: manager.getAllowRootLeafWorkers(),
      topology: createSyntheticTopology(),
    });
    assert.equal(archived.length, 0);
    assert.equal(eligible.length, 3);

    for (const binding of eligible) {
      await manager.bind({
        name: binding.name,
        cwd: binding.cwd,
        cliPath: binding.cliPath,
        profileDir: binding.profileDir,
        sessionFile: binding.sessionFile,
        remoteSessionId: binding.remoteSessionId,
        tools: binding.tools,
        model: binding.model,
        thinkingLevel: binding.thinkingLevel,
        desiredThinkingLevel: binding.desiredThinkingLevel,
        preferredModel: binding.preferredModel,
        fallbackFrom: binding.fallbackFrom,
        pinnedModel: binding.pinnedModel ?? false,
        parent: binding.parent,
        backend: binding.backend,
        profile: binding.profile,
      });
    }

    assert.equal(spawnedModels.get("orch-legacy"), "synth/alpha-standard");
    assert.equal(spawnedModels.get("leaf-legacy"), "alt/gamma-free");
    assert.equal(spawnedModels.get("ro-legacy"), "synth/alpha-light");

    // Also verify direct bind() accepts caller-normalized model:thinking specs and normalizes them smoothly.
    const direct = await manager.bind({
      name: "w-direct-legacy",
      cwd: "D:/tmp",
      parent: "orch-legacy",
      profile: "worker",
      model: "legacy-light:high",
      preferredModel: "legacy-light",
    });
    assert.equal(spawnedModels.get("w-direct-legacy"), "synth/alpha-light");
    assert.equal(direct.model, "synth/alpha-light");
    assert.equal(direct.thinkingLevel, "high");
    assert.equal(direct.preferredModel, "synth/alpha-light");

    // Without active cooldowns, resumed fallback workers auto-recover back to synth/alpha-pro.
    await manager.dispatch({
      taskId: "T-MIG-ORCH",
      worker: "orch-legacy",
      goal: "Verify orch recovers from standard fallback to alpha-pro",
      acceptance: ["ok"],
    });
    assert.equal(store.getWorker("orch-legacy")?.model, "synth/alpha-pro");
    assert.equal(store.getWorker("orch-legacy")?.fallbackFrom, undefined);

    await manager.dispatch({
      taskId: "T-MIG-LEAF",
      worker: "leaf-legacy",
      goal: "Verify leaf recovers from alt fallback to alpha-pro",
      acceptance: ["ok"],
    });
    assert.equal(store.getWorker("leaf-legacy")?.model, "synth/alpha-pro");
    assert.equal(store.getWorker("leaf-legacy")?.fallbackFrom, undefined);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
