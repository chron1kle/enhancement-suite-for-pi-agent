import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  findCatalogEntry,
  ModelPriorityManager,
  modelsMatch,
  PassThroughModelStrategy,
} from "../src/model-priority.ts";
import {
  classifyResumeEligibility,
  formatActiveCooldownsSummary,
  formatProxyControlSnapshot,
} from "../src/topology.ts";
import type { ModelStrategyProvider } from "../src/spi.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

const SYNTH_PREFERRED = "synth/alpha-pro";
const SYNTH_FALLBACK = "synth/beta-standard";
const SYNTH_ORCH_CHAIN = [SYNTH_PREFERRED, SYNTH_FALLBACK] as const;
const SYNTH_WORKER_CHAIN = [SYNTH_PREFERRED, "alt/gamma-free", "alt/gamma-paid"] as const;
const SYNTH_LIGHT_MODEL = "synth/light-leaf";

function normalizeSyntheticAlias(model?: string): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return model;
  const match = /^((?:synth\/)?)legacy-(alpha|beta|light)((?::(?:off|minimal|low|medium|high|xhigh|max))?)$/i.exec(
    trimmed,
  );
  if (!match) return trimmed;
  const [, rawPrefix, tier, rawSuffix] = match;
  const prefix = rawPrefix ? "synth/" : "";
  const canonicalTier =
    tier!.toLowerCase() === "alpha"
      ? "alpha-pro"
      : tier!.toLowerCase() === "beta"
        ? "beta-standard"
        : "light-leaf";
  const suffix = rawSuffix ? rawSuffix.toLowerCase() : "";
  return `${prefix}${canonicalTier}${suffix}`;
}

function shortSyntheticLabel(model: string): string {
  const normalized = (normalizeSyntheticAlias(model) ?? model).trim();
  const lower = normalized.toLowerCase();
  if (lower.endsWith("alpha-pro")) return "alpha";
  if (lower.endsWith("beta-standard")) return "beta";
  const slash = normalized.indexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

const SYNTH_CATALOG = [
  {
    provider: "synth",
    id: "alpha-pro",
    name: "Synth Alpha Pro",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "synth",
    id: "beta-standard",
    name: "Synth Beta Standard",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "alt",
    id: "gamma-free",
    name: "Alt Gamma Free",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "anthropic",
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    reasoning: true,
    contextWindow: 200_000,
  },
];

function createSyntheticPriority(now: () => number, cooldownMs = 8 * 60_000): ModelPriorityManager {
  return new ModelPriorityManager({
    profileChains: {
      orchestrator: [...SYNTH_ORCH_CHAIN],
      worker: [...SYNTH_WORKER_CHAIN],
      "read-only": [...SYNTH_WORKER_CHAIN],
    },
    extraFallbackModels: {
      worker: [SYNTH_LIGHT_MODEL],
      "read-only": [SYNTH_LIGHT_MODEL],
    },
    normalizeModelId: normalizeSyntheticAlias,
    formatShortModelLabel: shortSyntheticLabel,
    cooldownMs,
    now,
  });
}

test("empty ModelPriorityManager and PassThroughModelStrategy expose zero default policy chains", () => {
  const empty = new ModelPriorityManager();
  assert.equal(empty.preferredModel, "");
  assert.equal(empty.fallbackModel, "");
  assert.deepEqual(empty.getProfileChains(), {});
  assert.deepEqual(empty.getPriorityChain("orchestrator"), []);
  assert.deepEqual(empty.selectDefaultModel(SYNTH_CATALOG, "orchestrator", "pi-rpc"), {});

  const passThrough = new PassThroughModelStrategy();
  assert.equal(passThrough.cooldownMs, 0);
  assert.deepEqual(passThrough.selectDefaultModel(SYNTH_CATALOG, "worker", "pi-rpc"), {});
  assert.equal(passThrough.isInCooldown(), false);
  assert.equal(
    passThrough.clampThinkingLevel("xhigh", { reasoning: false }, undefined, "pi-rpc"),
    "off",
  );
});

test("alpha > beta configured priority, 8-min error cooldown, fallback, and automatic recovery after cooldown", async () => {
  let clock = 1_700_000_000_000;
  const modelPriority = createSyntheticPriority(() => clock);

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const errors: WorkerErrorNotice[] = [];

  const clientsByIndex: Array<ReturnType<typeof createMockRpcClient>> = [];
  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority,
    createClient: () => {
      const m = createMockRpcClient({
        availableModels: SYNTH_CATALOG,
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      });
      clientsByIndex.push(m);
      return m.client;
    },
    onWorkerError: (notice) => {
      errors.push(notice);
    },
  });

  // 1. Fresh default orchestrator bind selects SYNTH_PREFERRED
  const w1 = await manager.bind({ name: "w1", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(w1.model, SYNTH_PREFERRED);
  assert.equal(w1.preferredModel, SYNTH_PREFERRED);
  assert.equal(w1.fallbackFrom, undefined);

  // 2. Dispatch and simulate 429 rate-limit error on primary
  await manager.dispatch({
    taskId: "T-PRI-1",
    worker: "w1",
    goal: "Check error fallback",
    acceptance: ["falls back cleanly"],
    replyTo: "proxy",
  });
  clientsByIndex[0]!.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "HTTP 429 Too Many Requests: rate limit exceeded",
      timestamp: clock,
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  clientsByIndex[0]!.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.cooldownTriggered, true);
  assert.equal(errors[0]!.fallbackModel, SYNTH_FALLBACK);
  assert.equal(errors[0]!.classifiedError?.category, "RATE_LIMIT");

  // w1 should have switched to fallback with fallbackFrom recorded
  const w1Model = await manager.getWorkerModel("w1");
  assert.equal(w1Model.model, SYNTH_FALLBACK);
  assert.equal(w1Model.fallbackFrom, SYNTH_PREFERRED);
  assert.equal(w1Model.cooldown?.active, true);

  // task_status surfaces active cooldown
  const statusLines = await manager.status();
  assert.ok(statusLines.some((line) => line.startsWith("model-cooldown:")));

  // 3. During cooldown (+3 minutes), a new orchestrator selects fallback
  clock += 3 * 60_000;
  const w2 = await manager.bind({ name: "w2", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(w2.model, SYNTH_FALLBACK);
  assert.equal(w2.fallbackFrom, SYNTH_PREFERRED);

  // 4. Advance clock past 8-minute cooldown (+6 minutes more => +9 min total)
  clock += 6 * 60_000;
  assert.equal(modelPriority.isInCooldown(), false);

  // New orchestrator w3 selects preferred again
  const w3 = await manager.bind({ name: "w3", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(w3.model, SYNTH_PREFERRED);
  assert.equal(w3.fallbackFrom, undefined);

  // Temporary fallback worker w2 recovers to preferred automatically on next dispatch
  await manager.dispatch({
    taskId: "T-RECOVER-2",
    worker: "w2",
    goal: "Verify auto recovery on dispatch",
    acceptance: ["recovered to preferred"],
    replyTo: "proxy",
  });
  assert.equal(store.getWorker("w2")?.model, SYNTH_PREFERRED);
  assert.equal(store.getWorker("w2")?.fallbackFrom, undefined);

  // Temporary fallback worker w1 recovers to preferred automatically on idle steer
  await manager.steer("T-PRI-1", "Retry now that cooldown expired");
  assert.equal(store.getWorker("w1")?.model, SYNTH_PREFERRED);
  assert.equal(store.getWorker("w1")?.fallbackFrom, undefined);
});

test("manual fallback triggers cooldown and pinnedModel disables automatic recovery", async () => {
  let clock = 1_700_000_000_000;
  const modelPriority = createSyntheticPriority(() => clock);

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority,
    createClient: () =>
      createMockRpcClient({
        availableModels: SYNTH_CATALOG,
      }).client,
  });

  await manager.bind({ name: "w-man", cwd: "D:/tmp", profile: "orchestrator" });
  assert.equal(store.getWorker("w-man")?.model, SYNTH_PREFERRED);

  // Manual fallback from primary -> secondary triggers cooldown
  const switched = await manager.setWorkerModel("w-man", {
    model: "beta-standard",
    reason: "primary produced off-topic output",
    cooldownMinutes: 6,
  });
  assert.equal(switched.model, SYNTH_FALLBACK);
  assert.equal(switched.fallbackFrom, SYNTH_PREFERRED);
  assert.equal(switched.cooldown?.active, true);
  assert.match(switched.cooldown?.reason ?? "", /off-topic/);

  // Bind w-pinned and explicitly pin fallback
  await manager.bind({ name: "w-pinned", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.setWorkerModel("w-pinned", {
    model: "beta-standard",
    pin: true,
  });
  assert.equal(store.getWorker("w-pinned")?.pinnedModel, true);
  assert.equal(store.getWorker("w-pinned")?.fallbackFrom, undefined);

  // Advance clock past 6-minute cooldown
  clock += 7 * 60_000;
  assert.equal(modelPriority.isInCooldown(), false);

  // w-pinned stays on pinned model even on next dispatch
  await manager.dispatch({
    taskId: "T-PIN-1",
    worker: "w-pinned",
    goal: "Check pinned model stays",
    acceptance: ["remains pinned"],
    replyTo: "proxy",
  });
  assert.equal(store.getWorker("w-pinned")?.model, SYNTH_FALLBACK);
});

test("policy normalizeModelId, formatShortModelLabel, ModelPriorityManager, and topology formatting cooperate seamlessly", () => {
  let now = 1_700_050_000_000;
  const priority = createSyntheticPriority(() => now);

  // Constructor legacy-style overrides accept normalizeModelId
  const overridden = new ModelPriorityManager({
    preferredModel: "synth/legacy-alpha",
    fallbackModel: "synth/legacy-beta",
    normalizeModelId: normalizeSyntheticAlias,
  });
  assert.equal(overridden.preferredModel, SYNTH_PREFERRED);
  assert.equal(overridden.fallbackModel, SYNTH_FALLBACK);

  assert.equal(
    modelsMatch("synth/legacy-alpha", SYNTH_PREFERRED, normalizeSyntheticAlias),
    true,
  );
  assert.equal(priority.isPreferredModel("synth/legacy-alpha", "orchestrator"), true);
  assert.equal(priority.isPreferredModel("synth/legacy-alpha", "worker"), true);
  assert.equal(priority.isFallbackModel("synth/legacy-beta", "orchestrator"), true);
  assert.equal(priority.isFallbackModel("synth/legacy-beta", "worker"), false);

  // Cooldown recording & recovery normalize alias IDs
  const errResult = priority.recordError(
    "synth/legacy-alpha",
    { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
    { profile: "orchestrator", catalog: SYNTH_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(errResult.triggered, true);
  assert.equal(errResult.entry?.model, SYNTH_PREFERRED);
  assert.equal(errResult.fallbackModel, SYNTH_FALLBACK);
  assert.equal(priority.isModelInCooldown("synth/legacy-alpha"), true);

  const summary = formatActiveCooldownsSummary(
    [
      {
        model: "synth/legacy-alpha",
        fallbackModel: "synth/legacy-beta",
        reason: "RATE_LIMIT",
        triggeredAt: now,
        cooldownUntil: now + 60_000,
        remainingMs: 60_000,
      },
      {
        model: "synth/legacy-light",
        fallbackModel: "alt/gamma-free",
        reason: "RATE_LIMIT",
        triggeredAt: now,
        cooldownUntil: now + 60_000,
        remainingMs: 60_000,
      },
    ],
    undefined,
    shortSyntheticLabel,
  );
  assert.ok(summary.includes("alpha -> beta"));
  assert.ok(summary.includes("light-leaf -> gamma-free"));

  const proxySnap = formatProxyControlSnapshot({
    backends: [],
    profiles: ["orchestrator", "worker"],
    limits: { maxTotalWorkers: 12 },
    formatShortModelLabel: shortSyntheticLabel,
    modelPriority: {
      preferredModel: "synth/legacy-alpha",
      fallbackModel: "synth/legacy-beta",
      cooldownMs: 8 * 60_000,
      cooldownStatus: priority.getCooldownStatus("orchestrator"),
    },
    workers: [],
    tasks: [],
    asks: [],
  });
  assert.ok(proxySnap.includes("modelPriority: alpha > beta (8m cooldown)"));
  assert.ok(proxySnap.includes("activeCooldown: alpha -> beta"));

  now += 9 * 60_000;
  assert.equal(
    priority.shouldRecoverToPreferred(
      {
        model: "synth/legacy-beta",
        preferredModel: "synth/legacy-alpha",
        fallbackFrom: "synth/legacy-alpha",
        pinnedModel: false,
        profile: "orchestrator",
        backend: "pi-rpc",
      },
      SYNTH_CATALOG,
    ),
    SYNTH_PREFERRED,
  );
});

test("DelegationStateStore.load and resumeWorkers normalize persisted model aliases via policy normalizer", async () => {
  let now = 1_700_060_000_000;
  const priority = createSyntheticPriority(() => now);
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });

  const dir = mkdtempSync(join(tmpdir(), "pi-mp-resume-"));
  const orchSession = join(dir, "orch-legacy.jsonl");
  const alphaSession = join(dir, "w-legacy-alpha.jsonl");
  const lightSession = join(dir, "w-legacy-light.jsonl");
  for (const file of [orchSession, alphaSession, lightSession]) writeFileSync(file, "", "utf8");
  try {
    const legacyPersistedEntry = {
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 3, updatedAt: now },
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
            children: ["w-legacy-alpha", "w-legacy-light"],
            depth: 1,
            model: "synth/legacy-beta",
            preferredModel: "synth/legacy-alpha",
            fallbackFrom: "synth/legacy-alpha",
            pinnedModel: false,
            thinkingLevel: "xhigh",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
          "w-legacy-alpha": {
            name: "w-legacy-alpha",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            sessionFile: alphaSession,
            tools: ["read", "edit"],
            backend: "pi-rpc",
            profile: "worker",
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            parent: "orch-legacy",
            children: [],
            depth: 2,
            model: "legacy-alpha",
            preferredModel: "synth/legacy-alpha",
            pinnedModel: false,
            thinkingLevel: "xhigh",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
          "w-legacy-light": {
            name: "w-legacy-light",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            sessionFile: lightSession,
            tools: ["read"],
            backend: "pi-rpc",
            profile: "read-only",
            status: "offline",
            lifecycle: "suspended",
            offlineReason: "suspended",
            parent: "orch-legacy",
            children: [],
            depth: 2,
            model: "alt/gamma-free",
            preferredModel: "synth/legacy-light",
            fallbackFrom: "synth/legacy-light",
            pinnedModel: false,
            thinkingLevel: "xhigh",
            desiredThinkingLevel: "xhigh",
            boundAt: now,
            lastSeen: now,
            stateUpdatedAt: now,
          },
        },
        tasks: {},
      },
    };

    const { store, context } = createFakeStore([legacyPersistedEntry]);
    store.setNormalizeModelId(normalizeSyntheticAlias);
    store.load(context);

    assert.equal(store.getWorker("orch-legacy")?.model, SYNTH_FALLBACK);
    assert.equal(store.getWorker("orch-legacy")?.preferredModel, SYNTH_PREFERRED);
    assert.equal(store.getWorker("orch-legacy")?.fallbackFrom, SYNTH_PREFERRED);
    assert.equal(store.getWorker("w-legacy-alpha")?.model, "alpha-pro");
    assert.equal(store.getWorker("w-legacy-alpha")?.preferredModel, SYNTH_PREFERRED);
    assert.equal(store.getWorker("w-legacy-light")?.model, "alt/gamma-free");
    assert.equal(store.getWorker("w-legacy-light")?.preferredModel, SYNTH_LIGHT_MODEL);
    assert.equal(store.getWorker("w-legacy-light")?.fallbackFrom, SYNTH_LIGHT_MODEL);

    const fullCatalog = [
      ...SYNTH_CATALOG,
      {
        provider: "synth",
        id: "light-leaf",
        name: "Synth Light Leaf",
        reasoning: true,
        contextWindow: 1_000_000,
      },
    ];
    const spawnedModels = new Map<string, string | undefined>();
    const resumedManager = createManager(store, createMockRpcClient().client, {
      modelPriority: priority,
      topology,
      allowedWorkerTools: ["read", "edit", "worker_bind", "delegate_task"],
      createClient: (opts) => {
        const name = opts.env?.PI_DELEGATION_WORKER_NAME ?? "unknown";
        spawnedModels.set(name, opts.model);
        const matched = findCatalogEntry(fullCatalog, opts.model, normalizeSyntheticAlias);
        return createMockRpcClient({
          availableModels: fullCatalog,
          model: matched
            ? { provider: matched.provider, id: matched.id }
            : { provider: "anthropic", id: "claude-sonnet-4-5" },
        }).client;
      },
    });

    const { eligible, archived } = classifyResumeEligibility(resumedManager.listWorkerBindings(), {
      limits: resumedManager.getTopologyLimits(),
      allowRootLeafWorkers: resumedManager.getAllowRootLeafWorkers(),
      topology,
    });
    assert.equal(archived.length, 0);
    assert.equal(eligible.length, 3);

    for (const binding of eligible) {
      await resumedManager.bind({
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

    assert.equal(spawnedModels.get("orch-legacy"), SYNTH_FALLBACK);
    assert.equal(spawnedModels.get("w-legacy-alpha"), "alpha-pro");
    assert.equal(spawnedModels.get("w-legacy-light"), "alt/gamma-free");

    // Also test direct WorkerManager.bind() with un-normalized model IDs
    const directLegacy = await resumedManager.bind({
      name: "w-direct-legacy",
      cwd: "D:/tmp",
      parent: "orch-legacy",
      profile: "worker",
      model: "synth/legacy-light:high",
      preferredModel: "synth/legacy-light",
    });
    assert.equal(spawnedModels.get("w-direct-legacy"), SYNTH_LIGHT_MODEL);
    assert.equal(directLegacy.model, SYNTH_LIGHT_MODEL);
    assert.equal(directLegacy.thinkingLevel, "high");
    assert.equal(directLegacy.preferredModel, SYNTH_LIGHT_MODEL);

    // Since no cooldown is active, next dispatch auto-recovers resumed fallback workers
    await resumedManager.dispatch({
      taskId: "T-LEGACY-REC-1",
      worker: "orch-legacy",
      goal: "Verify orch-legacy recovers to preferred",
      acceptance: ["ok"],
    });
    assert.equal(store.getWorker("orch-legacy")?.model, SYNTH_PREFERRED);
    assert.equal(store.getWorker("orch-legacy")?.fallbackFrom, undefined);

    await resumedManager.dispatch({
      taskId: "T-LEGACY-REC-2",
      worker: "w-legacy-light",
      goal: "Verify w-legacy-light recovers to light preferred",
      acceptance: ["ok"],
    });
    assert.equal(store.getWorker("w-legacy-light")?.model, SYNTH_LIGHT_MODEL);
    assert.equal(store.getWorker("w-legacy-light")?.fallbackFrom, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
