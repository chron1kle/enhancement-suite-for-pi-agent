import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import delegationPolicyExtension, {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, clampThinkingLevelForModel, DEFAULT_MODEL_COOLDOWN_MS, DelegationModelStrategy, formatShortModelLabel, getOrCreateBridgeSpiRegistry, normalizeLegacyModelId, normalizeModelAlias, resolveInPlaceRetryOnError, resolveThinkingDowngradeOnError, type BridgeHost, type BridgeSpiRegistryLike, type ModePolicy, type ModelCatalogEntry} from "../src/index.ts";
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

const EXTRA_READ_ONLY_TOOLS = [
  "mcp__extra__inspect_project",
  "mcp__extra__get_guidance",
  "mcp__extra__mount_bundle",
  "mcp__extra__query_bundle",
  "mcp__extra__unmount_bundle",
  "mcp__extra__list_sessions",
] as const;

const EXTRA_WRITE_TOOLS = [
  "mcp__extra__scaffold_bundle",
  "mcp__extra__compile_bundle",
  "mcp__extra__draft_interfaces",
  "mcp__extra__sync_project_bundle",
  "mcp__extra__verify_bundle",
  "mcp__extra__full_bundle",
  "mcp__extra__export_mermaid",
  "mcp__extra__export_drawio",
] as const;

const EXTRA_ALL_TOOLS = [...EXTRA_READ_ONLY_TOOLS, ...EXTRA_WRITE_TOOLS] as const;

const FULL_CATALOG: ModelCatalogEntry[] = [
  {
    provider: "example-provider",
    id: "orch-primary-web",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "orch-secondary",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "orch-tertiary",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "light-slot",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "k-free",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  },
  {
    provider: "example-provider",
    id: "fast-free",
    reasoning: true,
    contextWindow: 256_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
  },
  {
    provider: "example-provider",
    id: "paid-fallback",
    reasoning: true,
    contextWindow: 256_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
  },
  {
    provider: "example-provider",
    id: "heavy-standard",
    reasoning: false,
    contextWindow: 128_000,
  },
  {
    provider: "example-provider",
    id: "heavy-free",
    reasoning: true,
    contextWindow: 128_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "heavy-paid",
    reasoning: true,
    contextWindow: 128_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
];

function withCleanSpiAndEnv<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const g = globalThis as Record<symbol, unknown>;
  const savedEnv = {
    PI_DELEGATION_ROLE: process.env.PI_DELEGATION_ROLE,
    PI_DELEGATION_PROFILE_DIR: process.env.PI_DELEGATION_PROFILE_DIR,
    PI_DELEGATION_SESSIONS_DIR: process.env.PI_DELEGATION_SESSIONS_DIR,
    PI_DELEGATION_MODEL_COOLDOWN_MINUTES: process.env.PI_DELEGATION_MODEL_COOLDOWN_MINUTES,
  };
  const savedRegistry = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  delete process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_PROFILE_DIR;
  delete process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_MODEL_COOLDOWN_MINUTES;

  const restore = () => {
    const existing = g[BRIDGE_SPI_SYMBOL] as BridgeSpiRegistryLike | undefined;
    if (existing && typeof existing.dispose === "function") {
      existing.dispose();
    }
    if (savedRegistry !== undefined) g[BRIDGE_SPI_SYMBOL] = savedRegistry;
    else delete g[BRIDGE_SPI_SYMBOL];

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    const res = fn();
    if (res && typeof (res as Promise<T>).then === "function") {
      return (res as Promise<T>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test("policy.config.json is single source of truth and legacy worker-tool-policy.json is removed", () => {
  assert.equal(existsSync(join(POLICY_DIR, "worker-tool-policy.json")), false);
  const configPath = join(POLICY_DIR, "policy.config.json");
  assert.equal(existsSync(configPath), true);

  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  assert.equal(raw.id, "delegation-mode");
  assert.equal(raw.commandName, "delegation");
  assert.equal(raw.shortcut, "ctrl+alt+o");
  assert.equal(raw.stateEntryType, "delegation-state");
  assert.equal(raw.frontstagePromptFile, "proxy.md");
  assert.equal(raw.defaultBackend, "pi-rpc");

  assert.deepEqual(raw.frontstageTools, [
    "delegation_control",
    "worker_bind",
    "worker_unbind",
    "worker_model",
    "delegate_task",
    "task_status",
    "task_steer",
    "context_guidance",
    "task_abort",
    "worker_answer",
    "worker_history",
    "compact_prepare",
    "compact_commit",
    "memory_query",
    "handbook_update",
  ]);

  assert.equal(raw.topology.rootActor, "proxy");
  assert.equal(raw.topology.defaultRootChildProfile, "orchestrator");
  assert.equal(raw.topology.defaultSubtreeChildProfile, "worker");
  assert.equal(raw.topology.maxTotalWorkers, 24);
  assert.equal(raw.topology.leafIdleSuspendMs, 180000);
  assert.equal(raw.topology.depthNoticeThreshold, 3);
  assert.equal(raw.topology.allowRootLeafWorkers, false);

  const { orchestrator, worker, "read-only": readOnly, daemon } = raw.topology.profiles;
  assert.equal(orchestrator.enabled, true);
  assert.equal(orchestrator.canSpawnChildren, true);
  assert.equal(orchestrator.controlPlane, true);
  assert.equal(orchestrator.suppressPendingIdleNotice, true);
  assert.deepEqual(orchestrator.allowedParents, ["proxy", "orchestrator"]);
  assert.deepEqual(orchestrator.allowedChildProfiles, ["orchestrator", "worker", "read-only", "asking"]);
  assert.equal(orchestrator.observationScope, "subtree");
  assert.equal(orchestrator.promptFile, "orchestrator.md");
  assert.ok(orchestrator.tools.includes("delegate_task"));
  assert.ok(orchestrator.tools.includes("context_guidance"));
  assert.ok(orchestrator.tools.includes("compact_commit"));
  assert.equal(orchestrator.tools.includes("edit"), false, "1A control plane has no direct edit");
  assert.equal(orchestrator.tools.includes("write"), false, "1A control plane has no direct write");
  assert.ok(orchestrator.tools.includes("read"));
  assert.ok(orchestrator.tools.includes("bash"));

  assert.equal(worker.enabled, true);
  assert.equal(worker.canSpawnChildren, false);
  assert.equal(worker.controlPlane, false);
  assert.deepEqual(worker.allowedParents, ["orchestrator"]);
  assert.equal(worker.promptFile, "worker.md");
  assert.equal(worker.tools.includes("delegate_task"), false);
  assert.equal(worker.tools.includes("context_guidance"), false);

  assert.equal(readOnly.enabled, true);
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.canSpawnChildren, false);
  assert.equal(readOnly.controlPlane, false);
  assert.deepEqual(readOnly.allowedParents, ["orchestrator"]);
  assert.deepEqual(readOnly.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "memory_query",
    "phase_transition",
    "compact_prepare",
    "compact_commit",
    "session_report",
  ]);

  // Generic package contains zero external MCP tools; injected via profile `extraToolsByProfile` only.
  assert.equal(
    raw.frontstageTools.some((t: string) => t.startsWith("mcp__extra__")),
    false,
    "proxy frontstageTools must contain 0 mcp__extra__* tools",
  );
  assert.deepEqual(orchestrator.tools.filter((t: string) => t.startsWith("mcp__extra__")), []);
  assert.deepEqual(worker.tools.filter((t: string) => t.startsWith("mcp__extra__")), []);
  assert.deepEqual(readOnly.tools.filter((t: string) => t.startsWith("mcp__extra__")), []);
  for (const writeTool of EXTRA_WRITE_TOOLS) {
    assert.equal(
      readOnly.tools.includes(writeTool),
      false,
      `read-only profile must block write tool ${writeTool}`,
    );
  }

  assert.equal(daemon.enabled, true);
  assert.equal(daemon.resident, true);
  assert.equal(daemon.residentDefaultName, "daemon");
  assert.equal(daemon.silentLifecycle, true);
  assert.equal(daemon.allowIdleDirectSteer, true);
  assert.equal(daemon.canAdviseRoot, true);
  assert.equal(daemon.advisoryHeader, "[Steer from Daemon]");
  assert.equal(daemon.readOnly, true);
  assert.equal(daemon.canSpawnChildren, false);
  assert.equal(daemon.controlPlane, true);
  assert.equal(daemon.observationScope, "all");
  assert.deepEqual(daemon.allowedParents, ["proxy"]);
  assert.deepEqual(daemon.allowedIpcActions, [
    "subtree",
    "status",
    "history",
    "model",
    "advisory_steer",
    "policy_action",
  ]);
  // Strict daemon tool isolation: no filesystem/shell/control-plane mutation tools.
  assert.deepEqual(daemon.tools, [
    "task_status",
    "worker_history",
    "worker_model",
    "advisory_steer",
    "daemon_l0_control",
    "daemon_meta_memory",
    "daemon_triggers",
    "daemon_memory_pin",
  ]);
  assert.equal(daemon.tools.length, 8);
  for (const forbidden of [
    "read", "write", "edit", "bash", "grep", "find", "ls", "ask_user",
    "delegate_task", "worker_bind", "worker_unbind", "task_abort",
    "handbook_update", "memory_query", "task_steer", "worker_answer",
  ]) {
    assert.equal(daemon.tools.includes(forbidden), false, `daemon must not expose ${forbidden}`);
  }
  assert.equal(daemon.tools.some((t: string) => t.startsWith("mcp__extra__")), false);

  // Backends: zero checkinIntervalMs / hardLeaseMs; agy-cli carries 3m/12m probe params + 4 builtin helium models.
  assert.equal(raw.backends["pi-rpc"].defaultThinkingLevel, "xhigh");
  assert.equal("checkinIntervalMs" in raw.backends["pi-rpc"], false);
  assert.equal("hardLeaseMs" in raw.backends["pi-rpc"], false);

  const agy = raw.backends["agy-cli"];
  assert.equal(agy.defaultModel, "agy/example-cli-xhigh");
  assert.equal(agy.defaultProvider, "agy");
  assert.equal(agy.defaultThinkingLevel, "xhigh");
  assert.equal(agy.defaultTimeout, "24h");
  assert.equal(agy.allowUnlistedBareModel, true);
  assert.equal(agy.firstTurnPromptFile, "worker.md");
  assert.equal(agy.probeIntervalMs, 180_000);
  assert.equal(agy.maxZeroActivityMs, 720_000);
  assert.equal("checkinIntervalMs" in agy, false);
  assert.equal("hardLeaseMs" in agy, false);
  assert.deepEqual(
    agy.builtinModels.map((m: any) => `${m.provider}/${m.id}:${m.contextWindow}:${m.reasoning}`),
    [
      "agy/example-cli-xhigh:1000000:true",
      "agy/example-cli-high:1000000:true",
      "agy/example-cli-medium:1000000:true",
      "agy/example-cli-low:1000000:true",
    ],
  );
});

test("tiered routing, independent 8m cascading cooldown, light-model recovery, pin, and agy-cli isolation", () => {
  let now = 1_700_000_000_000;
  const strategy = createTestStrategy({ now: () => now });
  assert.equal(strategy.cooldownMs, DEFAULT_MODEL_COOLDOWN_MS);
  assert.equal(strategy.cooldownMs, 8 * 60_000);

  assert.deepEqual(strategy.getPriorityChain("orchestrator"), [...TEST_ORCHESTRATOR_CHAIN]);
  assert.deepEqual(strategy.getPriorityChain("worker"), [...TEST_LEAF_CHAIN]);
  assert.deepEqual(strategy.getPriorityChain("read-only"), [...TEST_LEAF_CHAIN]);

  // Default selections on healthy chains
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "orchestrator", "pi-rpc").model,
    "example-provider/orch-primary-web",
  );
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model,
    "example-provider/fast-free",
  );
  assert.deepEqual(strategy.selectDefaultModel(FULL_CATALOG, "worker", "agy-cli"), {});

  // Fail neon-web -> orchestrator cascades to helium-web, leaf free-first to heavy-free
  const err1 = strategy.recordError(
    "example-provider/orch-primary-web",
    { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
    { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(err1.triggered, true);
  assert.equal(err1.fallbackModel, "example-provider/fast-free");
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "orchestrator", "pi-rpc").model,
    "example-provider/k-free",
  );
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "read-only", "pi-rpc").model,
    "example-provider/fast-free",
  );

  // Cascade further: fast-free -> heavy-free (free-first chain)
  now += 60_000;
  const err2 = strategy.recordError(
    "example-provider/fast-free",
    { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503" },
    { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(err2.fallbackModel, "example-provider/k-free");
  assert.equal(strategy.getActiveCooldowns().length, 2);

  // Pinned worker does NOT auto-recover even after cooldowns expire
  now += 10 * 60_000;
  assert.equal(strategy.isInCooldown(), false);
  assert.equal(
    strategy.shouldRecoverToPreferred(
      {
        model: "example-provider/paid-fallback",
        preferredModel: "example-provider/orch-primary",
        fallbackFrom: "example-provider/orch-primary",
        pinnedModel: true,
        profile: "worker",
        backend: "pi-rpc",
      },
      FULL_CATALOG,
    ),
    undefined,
  );
  assert.equal(
    strategy.shouldRecoverToPreferred(
      {
        model: "example-provider/paid-fallback",
        preferredModel: "example-provider/orch-primary-web",
        fallbackFrom: "example-provider/orch-primary-web",
        pinnedModel: false,
        profile: "worker",
        backend: "pi-rpc",
      },
      FULL_CATALOG,
    ),
    "example-provider/orch-primary-web",
  );

  // Explicit light model fallback and self-recovery while neon-routed is still cooled down
  strategy.recordError(
    "example-provider/orch-primary-web",
    { category: "RATE_LIMIT", retryable: true, retryAfterMs: 15 * 60_000, message: "429" },
    { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" },
  );
  const lightErr = strategy.recordError(
    TEST_EXPLICIT_LIGHT_MODEL,
    { category: "UPSTREAM_5XX", retryable: true, message: "502" },
    { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(lightErr.triggered, true);
  assert.equal(lightErr.fallbackModel, "example-provider/fast-free");

  now += 9 * 60_000; // 8m expired for hydrogen-routed, 15m still active for neon-routed
  assert.equal(strategy.isModelInCooldown("example-provider/orch-primary-web"), true);
  assert.equal(strategy.isModelInCooldown(TEST_EXPLICIT_LIGHT_MODEL), false);
  assert.equal(
    strategy.shouldRecoverToPreferred(
      {
        model: "example-provider/fast-free",
        preferredModel: TEST_EXPLICIT_LIGHT_MODEL,
        fallbackFrom: TEST_EXPLICIT_LIGHT_MODEL,
        profile: "worker",
        backend: "pi-rpc",
      },
      FULL_CATALOG,
    ),
    TEST_EXPLICIT_LIGHT_MODEL,
  );

  // Manual fallback and agy-cli isolation
  const manual = strategy.recordManualFallback(
    "example-provider/orch-primary-web",
    "example-provider/orch-secondary",
    "manual switch",
    5,
    { profile: "orchestrator", catalog: FULL_CATALOG, backend: "pi-rpc" },
  );
  assert.equal(manual.triggered, true);
  assert.deepEqual(
    strategy.recordError(
      "agy/example-cli-xhigh",
      { category: "UPSTREAM_5XX", retryable: true, message: "503" },
      { profile: "worker", catalog: FULL_CATALOG, backend: "agy-cli" },
    ),
    { triggered: false },
  );
});

test("data-driven aliases, short labels, and agy variant normalization", () => {
  const aliasMap = {
    "example-provider/orch-primary-task": "example-provider/orch-primary-web",
    "ORCH-SECONDARY-TASK": "example-provider/orch-secondary",
    "example-provider/ORCH-SECONDARY-TASK": "example-provider/orch-secondary",
    "orch-tertiary-task": "orch-tertiary",
    "example-provider/light-slot": "example-provider/light-slot-studio",
    "light-slot": "light-slot-studio",
  };
  assert.equal(
    normalizeModelAlias("example-provider/orch-primary-task", aliasMap),
    "example-provider/orch-primary-web",
  );
  assert.equal(
    normalizeModelAlias("example-provider/ORCH-SECONDARY-TASK:xhigh", aliasMap),
    "example-provider/orch-secondary:xhigh",
  );
  assert.equal(normalizeModelAlias("orch-tertiary-task", aliasMap), "orch-tertiary");
  assert.equal(
    normalizeModelAlias("example-provider/light-slot", aliasMap),
    "example-provider/light-slot-studio",
  );
  assert.equal(normalizeModelAlias("light-slot", aliasMap), "light-slot-studio");
  assert.equal(normalizeTestAgyModel("agy/example-cli", "high"), "example-cli-high");
  assert.equal(normalizeTestAgyModel("agy/example-cli-xhigh:xhigh"), "example-cli-xhigh");
});

test("thinking static clamping and remote HTTP 400 step-down downgrade", () => {
  // Sparse thinkingLevelMap: xhigh/max only enabled when non-null non-empty
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
    }),
    "high",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh", high: null },
    }),
    "xhigh",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevelMap: { xhigh: null, high: "" },
    }),
    "medium",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      thinkingLevels: ["off", "low", "medium"],
    }),
    "medium",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", {
      reasoning: true,
      supportedThinkingLevels: ["off", "minimal", "low"],
    }),
    "low",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", { reasoning: false }),
    "off",
  );
  assert.equal(
    clampThinkingLevelForModel("xhigh", undefined, ["off", "low", "high"], "pi-rpc"),
    "high",
  );
  // Non-pi-rpc untouched
  assert.equal(
    clampThinkingLevelForModel("xhigh", { reasoning: false }, undefined, "agy-cli"),
    "xhigh",
  );
  // M8: light-slot keeps xhigh when its thinkingLevelMap declares it.
  const heliumMeta = FULL_CATALOG.find(
    (m) => `${m.provider}/${m.id}` === TEST_EXPLICIT_LIGHT_MODEL,
  )!;
  assert.equal(clampThinkingLevelForModel("xhigh", heliumMeta, undefined, "pi-rpc"), "xhigh");

  // HTTP 400 thinking downgrade chain: max -> xhigh -> high -> medium -> low -> minimal -> off -> undefined
  const strategy = createTestStrategy();
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      'HTTP 400 thinking level "max" not supported',
      "max",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "xhigh",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 invalid thinking_level",
      "xhigh",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "high",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 invalid reasoning_effort",
      "high",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "medium",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 unsupported thinking budget",
      "medium",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "low",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 unsupported thinking",
      "low",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "minimal",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 invalid thinking_budget for level",
      "minimal",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    "off",
  );
  assert.equal(
    strategy.resolveThinkingDowngradeOnError(
      "HTTP 400 invalid thinking_budget for level",
      "off",
      "example-provider/orch-primary",
      "pi-rpc",
    ),
    undefined,
  );
  // Non-thinking HTTP 400, HTTP 502, or agy-cli must NOT trigger downgrade
  assert.equal(
    resolveThinkingDowngradeOnError("接收回答时官网返回 HTTP 400", "xhigh", "m", "pi-rpc"),
    undefined,
  );
  assert.equal(
    resolveThinkingDowngradeOnError("HTTP 502 thinking_level unsupported", "xhigh", "m", "pi-rpc"),
    undefined,
  );
  assert.equal(
    resolveThinkingDowngradeOnError("HTTP 400 unsupported thinking", "xhigh", "m", "agy-cli"),
    undefined,
  );
});

test("pi-rpc gateway HTTP error code triggers in-place retry while exclusions and native stream-guard network errors do not", () => {
  const strategy = createTestStrategy();
  // Rule 4 (5xx/unexpected EOF): maxRetries=3, delays [15_000, 30_000, 45_000]
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError(
      '502: {"message":"Bad Gateway"}',
      1,
      "example-provider/orch-primary-web",
      "worker",
      "pi-rpc",
    ),
    { delayMs: 15_000, maxRetries: 3, reason: "gateway_http_502" },
  );
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError(
      '502: {"message":"Bad Gateway"}',
      2,
      "example-provider/orch-primary-web",
      "worker",
      "pi-rpc",
    ),
    { delayMs: 30_000, maxRetries: 3, reason: "gateway_http_502" },
  );
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError(
      '502: {"message":"Bad Gateway"}',
      3,
      "example-provider/orch-primary-web",
      "worker",
      "pi-rpc",
    ),
    { delayMs: 45_000, maxRetries: 3, reason: "gateway_http_502" },
  );
  assert.equal(
    strategy.resolveInPlaceRetryOnError(
      '502: {"message":"Bad Gateway"}',
      4,
      "example-provider/orch-primary-web",
      "worker",
      "pi-rpc",
    ),
    undefined,
  );
  // Generic HTTP 400 falls through to default-fallback rule delays [10_000, 20_000] (unshadowed).
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError(
      "接收回答时官网返回 HTTP 400",
      1,
      "example-provider/orch-primary-web",
      "worker",
      "pi-rpc",
    ),
    { delayMs: 10_000, maxRetries: 2, reason: "gateway_http_400" },
  );

  // Constructor override for millisecond test verification
  const fastStrategy = createTestStrategy({
    maxRetries: 2,
    retryDelaysMs: [5, 15],
  });
  assert.deepEqual(
    fastStrategy.resolveInPlaceRetryOnError('{"code": 502, "msg": "Bad Gateway"}', 1, "m", "worker", "pi-rpc"),
    { delayMs: 5, maxRetries: 2, reason: "gateway_http_502" },
  );
  assert.deepEqual(
    fastStrategy.resolveInPlaceRetryOnError("statusCode: 503", 2, "m", "worker", "pi-rpc"),
    { delayMs: 15, maxRetries: 2, reason: "gateway_http_503" },
  );

  // Positive gateway codes
  for (const msg of [
    "HTTP 400 Bad Request",
    "HTTP 408 Request Timeout",
    "HTTP 429 Too Many Requests",
    "HTTP 500 Internal Server Error",
    "status 502",
    "statusCode: 503",
    "HTTP 504 Gateway Timeout",
    "HTTP 520 Web server returned an unknown error",
    "HTTP 524 A timeout occurred",
    "HTTP 529 Site is overloaded",
    '{"error": {"code": 502}}',
  ]) {
    const decision = resolveInPlaceRetryOnError(msg, 1, "m", "worker", "pi-rpc");
    assert.ok(decision, `Expected gateway error to retry in place: ${msg}`);
  }

  // Exclusions (auth/ban, model not found, context overflow, thinking unsupported)
  // 429/402 quota now follows Rule 3 (8s x 5 + free-tier mutual backup) in the new test file.
  for (const excluded of [
    "HTTP 401 Unauthorized",
    "HTTP 403 Forbidden",
    "HTTP 401 unauthenticated",
    "HTTP 400 invalid api key",
    "HTTP 403 account suspended",
    "HTTP 403 banned",
    "HTTP 401 token expired",
    "HTTP 404 Not Found",
    "HTTP 400 model not found",
    "HTTP 404 model does not exist",
    "HTTP 400 unknown model",
    "HTTP 400 context length exceeded",
    "HTTP 400 context_length_exceeded",
    "HTTP 400 maximum context length",
    "HTTP 400 prompt is too long",
    "HTTP 400 too many tokens",
    'HTTP 400 thinking level "xhigh" not supported',
    "HTTP 400 invalid thinking_level",
    "HTTP 400 invalid reasoning_effort",
    "HTTP 400 unsupported thinking",
  ]) {
    assert.equal(
      strategy.resolveInPlaceRetryOnError(excluded, 1, "m", "worker", "pi-rpc"),
      undefined,
      `Expected excluded error NOT to retry in place: ${excluded}`,
    );
  }

  // Pi native stream-guard / local transport errors without HTTP status code MUST NOT retry in place
  for (const nativeErr of [
    "fetch failed",
    "TypeError: fetch failed (ECONNRESET)",
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "EPIPE",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT after 500ms",
    "UND_ERR_SOCKET",
    "socket hang up",
    "socket connection was closed",
    "terminated",
    "stream disconnected before completion",
    "stream ended without a final message",
    "The operation was aborted",
  ]) {
    assert.equal(
      strategy.resolveInPlaceRetryOnError(nativeErr, 1, "m", "worker", "pi-rpc"),
      undefined,
      `Expected native stream-guard / transport error NOT to retry in place: ${nativeErr}`,
    );
  }

  // Non-pi-rpc backend skipped
  assert.equal(
    strategy.resolveInPlaceRetryOnError("HTTP 502 Bad Gateway", 1, "m", "worker", "agy-cli"),
    undefined,
  );
});

test("role prompts and README enforce zero leaks and reflect M7 decoupled architecture", () => {
  const workerMd = readFileSync(join(POLICY_DIR, "worker.md"), "utf8");
  const orchestratorMd = readFileSync(join(POLICY_DIR, "orchestrator.md"), "utf8");
  const proxyMd = readFileSync(join(POLICY_DIR, "proxy.md"), "utf8");
  const readmeMd = readFileSync(join(POLICY_DIR, "README.md"), "utf8");

  assert.equal(
    /delegation|proxy|orchestrator|subworker|harness|pi-rpc|agy-cli|ipc|topology|subtree|委派|编排|子任务|拓扑|控制面|通信桥/i.test(
      workerMd,
    ),
    false,
    "worker.md must have zero delegation protocol leakage",
  );
  assert.equal(
    /\bproxy\b|\bCEO\b|\bwatch\b/i.test(orchestratorMd),
    false,
    "orchestrator.md must have zero proxy / CEO / watch leakage",
  );

  for (const [name, content] of [
    ["proxy.md", proxyMd],
    ["orchestrator.md", orchestratorMd],
    ["README.md", readmeMd],
  ] as const) {
    assert.equal(
      /Check-in: RUNNING|checkinIntervalMs|hardLeaseMs|480_000|7_200_000|worker-tool-policy/i.test(
        content,
      ),
      false,
      `${name} must not retain obsolete 8m check-in / 2h lease / worker-tool-policy descriptions`,
    );
  }

  assert.match(proxyMd, /policy\.config\.json/);
  assert.match(proxyMd, /probeIntervalMs|180_000|3m/);
  assert.match(proxyMd, /720_000|12m/);
  assert.match(orchestratorMd, /3m|180_000/);
  assert.match(orchestratorMd, /12m|720_000/);
  assert.match(readmeMd, /policy\.config\.json/);
  assert.match(readmeMd, /resolveInPlaceRetryOnError/);
});

test("SPI handshake works in [bridge, policy], [policy, bridge], /reload idempotency, and worker-role guard", () => {
  withCleanSpiAndEnv(() => {
    const g = globalThis as Record<symbol, unknown>;
    assert.equal(BRIDGE_SPI_SYMBOL, Symbol.for("pi.intersession.bridge.v1"));

    // 1. Child worker guard: PI_DELEGATION_ROLE === "worker" must immediately return
    process.env.PI_DELEGATION_ROLE = "worker";
    delegationPolicyExtension({});
    assert.equal(g[BRIDGE_SPI_SYMBOL], undefined);
    delete process.env.PI_DELEGATION_ROLE;

    // 2. [bridge, policy] forward order: bridge initializes registry + host first
    const mountedForward: ModePolicy[] = [];
    let forwardDisposed = 0;
    const forwardHost: BridgeHost = {
      mountPolicy: (p) => void mountedForward.push(p),
      dispose: () => {
        forwardDisposed += 1;
      },
    };
    const bridgeCreatedRegistry = getOrCreateBridgeSpiRegistry();
    bridgeCreatedRegistry.registerBridgeHost(forwardHost);
    assert.equal(mountedForward.length, 0);

    delegationPolicyExtension({});
    assert.equal(mountedForward.length, 1);
    assert.equal(mountedForward[0]!.id, "delegation-mode");
    assert.equal(typeof mountedForward[0]!.backends?.["agy-cli"]?.normalizeModel, "function");

    // 3. /reload idempotency: repeated policy invocation updates latestPolicy & notifies activeHost without duplicating host
    delegationPolicyExtension({});
    assert.equal(mountedForward.length, 2);
    assert.equal(forwardDisposed, 0);
    assert.equal(bridgeCreatedRegistry.getActiveHost(), forwardHost);
    assert.equal(bridgeCreatedRegistry.getLatestPolicy()?.commandName, "delegation");

    // Reset for reverse load order test
    bridgeCreatedRegistry.dispose();
    delete g[BRIDGE_SPI_SYMBOL];
    assert.equal(forwardDisposed, 1);

    // 4. [policy, bridge] reverse order: policy loads first when globalThis[BRIDGE_SPI_SYMBOL] is unset
    delegationPolicyExtension({});
    const reverseRegistry = g[BRIDGE_SPI_SYMBOL] as unknown as BridgeSpiRegistryLike;
    assert.ok(reverseRegistry);
    assert.equal(typeof reverseRegistry.registerBridgeHost, "function");
    assert.equal(typeof reverseRegistry.registerPolicy, "function");
    assert.equal(typeof reverseRegistry.getActiveHost, "function");
    assert.equal(typeof reverseRegistry.getLatestPolicy, "function");
    assert.equal(typeof reverseRegistry.dispose, "function");
    assert.equal(reverseRegistry.getActiveHost(), undefined);
    assert.equal(reverseRegistry.getLatestPolicy()?.id, "delegation-mode");

    const mountedReverse: ModePolicy[] = [];
    const reverseHost: BridgeHost = {
      mountPolicy: (p) => void mountedReverse.push(p),
      dispose: () => {},
    };
    reverseRegistry.registerBridgeHost(reverseHost);
    assert.equal(mountedReverse.length, 1);
    assert.equal(mountedReverse[0]!.profileDir, join(POLICY_DIR, process.env.PI_SUITE_BUILD_TARGET ?? "dist-dev"));
    assert.equal(mountedReverse[0]!.policyConfigPath, join(mountedReverse[0]!.profileDir, "policy.config.json"));
    assert.equal(mountedReverse[0]!.sessionsRoot, join(POLICY_DIR, process.env.PI_SUITE_BUILD_TARGET ?? "dist-dev", "sessions"));

    // Replacing host on /reload disposes previous host cleanly and mounts latestPolicy onto new host
    let prevDisposed = 0;
    const hostA: BridgeHost = {
      mountPolicy: () => {},
      dispose: () => {
        prevDisposed += 1;
      },
    };
    const mountedB: ModePolicy[] = [];
    const hostB: BridgeHost = {
      mountPolicy: (p) => void mountedB.push(p),
      dispose: () => {},
    };
    reverseRegistry.registerBridgeHost(hostA);
    reverseRegistry.registerBridgeHost(hostB);
    assert.equal(prevDisposed, 1);
    assert.equal(mountedB.length, 1);
  });
});

test("buildDelegationModePolicy respects PI_DELEGATION_PROFILE_DIR and PI_DELEGATION_SESSIONS_DIR overrides", () => {
  withCleanSpiAndEnv(() => {
    process.env.PI_DELEGATION_PROFILE_DIR = POLICY_DIR;
    process.env.PI_DELEGATION_SESSIONS_DIR = "D:/custom/sessions";
    const policy = buildTestPolicy();
    assert.equal(policy.profileDir, POLICY_DIR);
    assert.equal(policy.sessionsRoot, "D:/custom/sessions");
    assert.equal(policy.policyConfigPath, join(POLICY_DIR, "policy.config.json"));
    assert.equal(policy.backends?.["agy-cli"]?.probeIntervalMs, 180_000);
    assert.equal(policy.backends?.["agy-cli"]?.maxZeroActivityMs, 720_000);
  });
});
