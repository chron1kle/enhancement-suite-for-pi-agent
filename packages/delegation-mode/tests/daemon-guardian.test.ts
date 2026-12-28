import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import delegationModePolicyExtension, {ANTI_PINGPONG_OBSERVATION_MS, BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, DelegationModelStrategy, getOrCreateBridgeSpiRegistry, PROBE_BACK_COOLDOWN_MS, PROBE_BACK_REASON, QUOTA_EXHAUSTED_HALT_MARKER, QUOTA_EXHAUSTED_COOLDOWN_MS} from "../src/index.ts";
import {DaemonL0Control, DaemonMetaMemory, DaemonPathTraversalError, DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD, getRegisteredDaemonTools, registerDaemonTools, resetDaemonTools, resolveDaemonPath} from "../src/daemon-tools.ts";
import {ANTI_PINGPONG_OBSERVATION_MS as RUNTIME_ANTI_PINGPONG_MS, applyOverridesToPolicy, DaemonBridgeObserver, DaemonSettlementController, DEFAULT_CONTEXT_HIGH_WATER, evaluatePatrolTrigger, evaluateTurnSettlement, isAgyCliBackend, PROBE_BACK_MS, refreshPolicyWithOverrides} from "../src/daemon-runtime.ts";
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
const FULL_CATALOG = [
  { provider: "example-provider", id: "orch-primary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-secondary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "light-slot", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-tertiary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000 },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000 },
];
const ctx = (profile: string) =>
  ({ profile, catalog: FULL_CATALOG, backend: "pi-rpc" }) as const;
const regularError = { category: "UPSTREAM_5XX" as const, retryable: true, message: "HTTP 502" };

// ---------------------------------------------------------------------------
// 1. Daemon tool whitelist strict isolation
// ---------------------------------------------------------------------------
test("DAEMON-WHITELIST: policy.config.json daemon.tools is strictly isolated and SPI actions align", () => {
  const policy = buildTestPolicy({ profileDir: POLICY_DIR });
  const daemon = policy.topology.profiles.daemon!;
  assert.equal(daemon.enabled, true);
  assert.equal(daemon.resident, true);
  assert.equal(daemon.residentDefaultName, "daemon");
  assert.equal(daemon.silentLifecycle, true);
  assert.equal(daemon.allowIdleDirectSteer, true);
  assert.equal(daemon.canAdviseRoot, true);
  assert.equal(daemon.advisoryHeader, "[Steer from Daemon]");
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
  assert.equal(daemon.tools.length, 8, "daemon tool whitelist must stay strictly 8 tools");
  assert.equal(daemon.allowPolicyAction, true, "daemon must allow policy_action IPC");
  assert.equal(daemon.tools.includes("compact_prepare"), false);
  assert.equal(daemon.tools.includes("compact_commit"), false);
  for (const forbidden of [
    "read", "write", "edit", "bash", "grep", "find", "ls", "ask_user",
    "delegate_task", "worker_bind", "worker_unbind", "task_abort",
    "handbook_update", "memory_query", "task_steer", "worker_answer",
  ]) {
    assert.equal(daemon.tools.includes(forbidden), false, `forbidden daemon tool: ${forbidden}`);
  }
  assert.equal(daemon.tools.some((t) => t.startsWith("mcp__extra__")), false);
  assert.deepEqual(daemon.allowedIpcActions, [
    "subtree",
    "status",
    "history",
    "model",
    "advisory_steer",
    "policy_action",
  ]);
  assert.deepEqual(daemon.allowedParents, ["proxy"]);
  assert.equal(policy.topology.maxTotalWorkers, 24);
  assert.equal(policy.topology.leafIdleSuspendMs, 180000);

  // Dedicated tools only register for the daemon profile.
  resetDaemonTools();
  assert.equal(registerDaemonTools({ profile: "worker" }), undefined);
  assert.equal(registerDaemonTools({ profile: "orchestrator" }), undefined);
  const registered = registerDaemonTools({ profile: "daemon" });
  assert.ok(registered);
  assert.ok(registered.daemon_l0_control instanceof DaemonL0Control);
  assert.ok(registered.daemon_meta_memory instanceof DaemonMetaMemory);
  assert.ok(registered.pulse, "daemon_triggers / daemon_memory_pin share the pulse tool options");
  resetDaemonTools();
});

// ---------------------------------------------------------------------------
// 2. Physical path traversal interception
// ---------------------------------------------------------------------------
test("DAEMON-PATH: resolveDaemonPath blocks ../ and absolute path traversal", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-path-root-"));
  try {
    assert.equal(
      resolveDaemonPath("state/policy-overrides.json", root),
      join(root, "state/policy-overrides.json"),
    );
    for (const evil of [
      "../outside.json",
      "state/../../outside.json",
      "/etc/passwd",
      "C:\\Windows\\system.ini",
      "\\\\server\\share\\evil",
      "meta-memory/../../../outside.md",
      "./state/../escape.json",
    ]) {
      assert.throws(() => resolveDaemonPath(evil, root), DaemonPathTraversalError, `must block ${evil}`);
    }
    assert.throws(() => resolveDaemonPath("", root), DaemonPathTraversalError);
    assert.throws(() => resolveDaemonPath("a\0b", root), DaemonPathTraversalError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DAEMON-PATH: meta_memory and l0_control cannot escape daemon root via tool methods", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-tools-root-"));
  try {
    const meta = new DaemonMetaMemory({ rootDir: root });
    const l0 = new DaemonL0Control({ rootDir: root });
    assert.throws(() => meta.readPlaybook.call({ ...meta, path: () => resolveDaemonPath("../x", root) }));
    // Direct method calls with crafted inputs never reach a path outside the sandbox.
    assert.throws(() => (meta as unknown as { path(p: string): string }).path("../outside.md"), DaemonPathTraversalError);
    assert.throws(() => (l0 as unknown as { path(p: string): string }).path("/absolute.json"), DaemonPathTraversalError);
    assert.throws(() => meta.draftProposal("../../evil", "x"), DaemonPathTraversalError);
    assert.equal(existsSync(join(root, "meta-memory", "DAEMON-PLAYBOOK.md")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. L0 soft-reject withhold + borrow re-run
// ---------------------------------------------------------------------------
test("DAEMON-L0: HTTP 200 soft reject (0 tools, <=20 tokens) withholds settlement and borrows with 300s probe-back", () => {
  const now = 1_700_000_000_000;
  const soft = evaluateTurnSettlement({
    backend: "pi-rpc", profile: "daemon", httpStatus: 200,
    toolCallCount: 0, outputTokens: 20, now,
  });
  assert.equal(soft.action, "withhold_and_borrow");
  assert.equal(soft.reason, "soft_reject_empty_turn");
  assert.equal(soft.probeBackAt, now + PROBE_BACK_MS);
  assert.equal(PROBE_BACK_MS, 300_000);

  // Boundary: 21 tokens settles; a tool call or pending ask settles.
  assert.equal(evaluateTurnSettlement({ backend: "pi-rpc", httpStatus: 200, toolCallCount: 0, outputTokens: 21, now }).action, "settle");
  assert.equal(evaluateTurnSettlement({ backend: "pi-rpc", httpStatus: 200, toolCallCount: 1, outputTokens: 0, now }).action, "settle");
  assert.equal(evaluateTurnSettlement({ backend: "pi-rpc", httpStatus: 200, toolCallCount: 0, outputTokens: 0, pendingAsk: true, now }).action, "settle");
  // Single borrow per turn.
  assert.equal(evaluateTurnSettlement({ backend: "pi-rpc", httpStatus: 200, toolCallCount: 0, outputTokens: 0, borrowCountInTurn: 1, now }).action, "settle");
  assert.equal(DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD, 20);

  const root = mkdtempSync(join(tmpdir(), "daemon-l0-soft-"));
  try {
    const fireTimers: Array<{ delay: number }> = [];
    const controller = new DaemonSettlementController({
      rootDir: root, now: () => now,
      scheduleTimer: (delay) => { fireTimers.push({ delay: delay as number }); },
      // Soft-reject borrows the next healthy model (no excluded model on this path).
      selectNextModel: () => TEST_DAEMON_CHAIN[1],
    });
    const decision = controller.settle({ backend: "pi-rpc", profile: "daemon", httpStatus: 200, toolCallCount: 0, outputTokens: 3, now });
    assert.equal(decision.action, "withhold_and_borrow");
    assert.equal(controller.getState().activeBorrow?.toModel, "example-provider/fast-free");
    assert.equal(fireTimers.length, 1);
    assert.equal(fireTimers[0]!.delay, 300_000);
    controller.probeBack();
    assert.equal(controller.getState().activeBorrow, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DAEMON-L0: network/gateway exhaustion withholds after retries+downgrade and observes 5m anti-ping-pong", () => {
  const now = 1_700_000_000_000;
  const decision = evaluateTurnSettlement({
    backend: "pi-rpc", profile: "orchestrator", httpStatus: 502,
    errorMessage: "HTTP 502 Bad Gateway", toolCallCount: 0, outputTokens: 0,
    retriesExhausted: true, thinkingDowngradeExhausted: true,
    previousBorrowedModel: "example-provider/orch-secondary", now,
  });
  assert.equal(decision.action, "withhold_and_borrow");
  assert.equal(decision.reason, "network_gateway_retry_exhausted");
  assert.equal(decision.probeBackAt, now + 300_000);
  assert.equal(decision.observationUntil, now + RUNTIME_ANTI_PINGPONG_MS);
  assert.equal(decision.excludedModel, "example-provider/orch-secondary");

  // Before exhaustion: ordinary error settles.
  assert.equal(evaluateTurnSettlement({
    backend: "pi-rpc", httpStatus: 502, errorMessage: "HTTP 502", retriesExhausted: false, thinkingDowngradeExhausted: true, now,
  }).action, "settle");
  // Business quota halt keeps settlement.
  assert.equal(evaluateTurnSettlement({
    backend: "pi-rpc", profile: "worker", httpStatus: 402, errorMessage: "quota exhausted",
    retriesExhausted: true, thinkingDowngradeExhausted: true, quotaHalted: true, now,
  }).reason, "quota_exhausted_halt");
});

// ---------------------------------------------------------------------------
// 4. Orchestrator neon -> carbon double 5m probe-back / anti-ping-pong
// ---------------------------------------------------------------------------
test("DAEMON-ORCH: neon->carbon 5m probe-back + 5m observation excludes last temporary model", () => {
  let now = 1_700_000_000_000;
  const strategy = createTestStrategy({
    now: () => now,
    modelPolicy: {
      profileChains: {
        orchestrator: ["example-provider/orch-primary", "example-provider/orch-secondary", "example-provider/orch-tertiary", "example-provider/fast-free", "example-provider/paid-fallback"],
        worker: [...TEST_LEAF_CHAIN],
        "read-only": [...TEST_LEAF_CHAIN],
        daemon: [...TEST_DAEMON_CHAIN],
      },
      probeBack: { profile: "orchestrator", model: "example-provider/orch-primary", cooldownMs: 300_000, observationMs: 300_000, reason: "orchestrator_probe_back_5m" },
    },
  });
  assert.equal(PROBE_BACK_COOLDOWN_MS, 300_000);
  assert.equal(ANTI_PINGPONG_OBSERVATION_MS, 300_000);
  assert.deepEqual([...TEST_DAEMON_CHAIN], [
    "example-provider/orch-tertiary", "example-provider/fast-free", "example-provider/paid-fallback",
  ]);

  const step1 = strategy.recordError("example-provider/orch-primary", regularError, ctx("orchestrator"));
  assert.equal(step1.fallbackModel, "example-provider/orch-secondary");
  assert.equal(step1.entry!.cooldownUntil - step1.entry!.triggeredAt, 300_000);
  assert.match(step1.entry!.reason, new RegExp(PROBE_BACK_REASON));
  assert.equal(strategy.isInPingPongObservation("orchestrator", now), true);

  // Within the 5m observation window, a carbon failure must not bounce back to neon.
  now += 1_000;
  const step2 = strategy.recordError("example-provider/orch-secondary", regularError, ctx("orchestrator"));
  assert.notEqual(step2.fallbackModel, "example-provider/orch-primary");
  assert.equal(step2.fallbackModel, "example-provider/orch-tertiary");

  // After 5m the observation window closes and neon becomes eligible again.
  now += 300_000;
  assert.equal(strategy.isInPingPongObservation("orchestrator", now), false);
});

// ---------------------------------------------------------------------------
// 5. Daemon independent cooldown + fast-free cascade vs business halt
// ---------------------------------------------------------------------------
test("DAEMON-COOLDOWN: daemon free quota cascades to paid-fallback/120m while business profile halts in isolated pool", () => {
  const now = 1_700_000_000_000;
  const strategy = createTestStrategy({ now: () => now });
  const quota = { category: "UNKNOWN" as const, retryable: false, message: "免费额度已用尽 quota exhausted" };

  // Daemon: no suppression -> cascade to paid-fallback with 120m cooldown.
  const daemonDecision = strategy.shouldSuppressAutoFallbackOnError(
    quota.message, "example-provider/fast-free", quota, ctx("daemon"),
  );
  assert.equal(daemonDecision, undefined);
  const cascaded = strategy.recordError("example-provider/fast-free", quota, ctx("daemon"));
  assert.equal(cascaded.triggered, true);
  assert.equal(cascaded.fallbackModel, "example-provider/paid-fallback");
  assert.equal(cascaded.entry!.cooldownUntil - cascaded.entry!.triggeredAt, QUOTA_EXHAUSTED_COOLDOWN_MS);
  assert.equal(cascaded.entry!.profile, "daemon");

  // Business worker: 1A free-tier mutual backup exhausts the second free model first,
  // then suppression wins with marker and no paid fallback.
  const business = createTestStrategy({ now: () => now, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  business.recordError("example-provider/heavy-free", quota, ctx("worker"));
  // While k-free (free mutual-backup peer) is still healthy, backup continues (no halt).
  assert.equal(
    business.shouldSuppressAutoFallbackOnError(quota.message, "example-provider/fast-free", quota, ctx("worker")),
    undefined,
  );
  // Cool down the remaining free pool peers so all three free models are cooling before paid paid-fallback.
  business.recordError("example-provider/k-free", quota, ctx("worker"));
  const halted = business.shouldSuppressAutoFallbackOnError(
    quota.message, "example-provider/fast-free", quota, ctx("worker"),
  );
  assert.equal(halted?.suppress, true);
  assert.equal(halted?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
  assert.equal(halted?.skipCooldown, true, "business halt keeps the session in place without auto fallback");
  // The bridge honours suppression: it never applies recordError's computed fallback on this path.
  assert.equal(
    business.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model,
    "example-provider/fast-free",
    "halted worker must stay on the model rather than auto-switching",
  );

  // Independent pools: daemon's fast-free cooldown does not leak into the worker chain.
  const daemonCooldowns = strategy.getActiveCooldowns("daemon");
  assert.equal(daemonCooldowns.length, 1);
  assert.equal(daemonCooldowns[0]!.model, "example-provider/fast-free");
  assert.equal(strategy.getActiveCooldowns("worker").length, 0);
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model,
    "example-provider/fast-free",
    "business model must stay healthy despite daemon cooldown",
  );
  assert.equal(
    strategy.selectDefaultModel(FULL_CATALOG, "daemon", "pi-rpc").model,
    "example-provider/orch-tertiary",
    "daemon chain head stays healthy while its own fast-free is cooled",
  );
  assert.equal(
    strategy.isInCooldown("example-provider/fast-free") === false,
    true,
    "daemon cooldown must not leak into the shared/business pool",
  );
});

// ---------------------------------------------------------------------------
// 6. agy-cli trust exemption
// ---------------------------------------------------------------------------
test("DAEMON-AGY-EXEMPT: agy-cli skips withholding, borrow, patrol and advisory steer", () => {
  assert.equal(isAgyCliBackend("agy-cli"), true);
  const now = 1_700_000_000_000;
  const softOnAgy = evaluateTurnSettlement({
    backend: "agy-cli", httpStatus: 200, toolCallCount: 0, outputTokens: 0, now,
  });
  assert.equal(softOnAgy.action, "settle");
  assert.equal(softOnAgy.reason, "agy-cli_trust_exemption");

  const root = mkdtempSync(join(tmpdir(), "daemon-agy-exempt-"));
  try {
    let timers = 0;
    let advisories = 0;
    const controller = new DaemonSettlementController({
      rootDir: root, now: () => now,
      scheduleTimer: () => { timers += 1; },
      onAdvisory: () => { advisories += 1; },
      selectNextModel: () => "example-provider/paid-fallback",
    });
    controller.settle({ backend: "agy-cli", profile: "worker", httpStatus: 200, toolCallCount: 0, outputTokens: 0, now });
    assert.equal(timers, 0);
    assert.equal(controller.getState().activeBorrow, undefined);
    controller.advise("check node", "agy-cli");
    assert.equal(advisories, 0);
    assert.equal(existsSync(join(root, "state", "metrics.jsonl")), false, "agy-cli must produce no telemetry");

    const observer = new DaemonBridgeObserver({ rootDir: root, now: () => now });
    assert.deepEqual(observer.onBridgeEvent({ type: "settled", backend: "agy-cli", toolCallCount: 0 }), {
      run: false, reason: "agy-cli_trust_exemption",
    });
    assert.equal(observer.readMetrics().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DAEMON-PATROL: leaf context >=350k triggers context_high_water (agy-cli exempt, configurable)", () => {
  assert.equal(DEFAULT_CONTEXT_HIGH_WATER, 350_000);
  assert.equal(
    evaluatePatrolTrigger({ events: 1, toolCalls: 0, errors: 0, sinceActivityMs: 0, contextTokens: 350_000 }).reason,
    "context_high_water",
  );
  // Just below the high-water band and idle => no patrol.
  assert.equal(
    evaluatePatrolTrigger({ events: 1, toolCalls: 0, errors: 0, sinceActivityMs: 999_999, contextTokens: 349_999 }).reason,
    "idle_zero_spin",
  );
  // Configurable threshold inside the 300k~400k band.
  assert.equal(
    evaluatePatrolTrigger(
      { events: 1, toolCalls: 0, errors: 0, sinceActivityMs: 0, contextTokens: 300_000 },
      { contextHighWater: 300_000 },
    ).reason,
    "context_high_water",
  );

  const root = mkdtempSync(join(tmpdir(), "daemon-ctx-hw-"));
  try {
    let patrols = 0;
    const observer = new DaemonBridgeObserver({
      rootDir: root,
      now: () => 1_700_000_000_000,
      contextHighWater: 300_000,
      onPatrol: () => { patrols += 1; },
    });
    assert.deepEqual(
      observer.onBridgeEvent({ type: "settled", backend: "pi-rpc", toolCallCount: 0, contextTokens: 310_000 }),
      { run: true, reason: "context_high_water" },
    );
    assert.ok(patrols >= 1);
    assert.ok(observer.readMetrics().some((e) => e.type === "l1_patrol" && e.reason === "context_high_water"));
    // agy-cli stays fully exempt even with an extreme context value.
    assert.deepEqual(
      observer.onBridgeEvent({ type: "settled", backend: "agy-cli", toolCallCount: 0, contextTokens: 900_000 }),
      { run: false, reason: "agy-cli_trust_exemption" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DAEMON-PATROL: idle zero-spin and error-spike/call-count triggers", () => {
  assert.deepEqual(evaluatePatrolTrigger({ events: 0, toolCalls: 0, errors: 0, sinceActivityMs: 0 }), {
    run: false, reason: "idle_zero_spin",
  });
  assert.equal(evaluatePatrolTrigger({ events: 2, toolCalls: 0, errors: 0, sinceActivityMs: 300_000 }).reason, "idle_zero_spin");
  assert.equal(evaluatePatrolTrigger({ events: 1, toolCalls: 0, errors: 3, sinceActivityMs: 0 }).reason, "error_spike");
  assert.equal(evaluatePatrolTrigger({ events: 1, toolCalls: 100, errors: 0, sinceActivityMs: 0 }).reason, "call_threshold");

  const root = mkdtempSync(join(tmpdir(), "daemon-patrol-"));
  try {
    let patrols = 0;
    const observer = new DaemonBridgeObserver({
      rootDir: root, now: () => 1_700_000_000_000, errorSpike: 2,
      onPatrol: () => { patrols += 1; },
    });
    observer.onBridgeEvent({ type: "settled", backend: "pi-rpc", toolCallCount: 2 });
    observer.onBridgeEvent({ type: "error", backend: "pi-rpc", toolCallCount: 0, error: "HTTP 502" });
    observer.onBridgeEvent({ type: "error", backend: "pi-rpc", toolCallCount: 0, error: "HTTP 503" });
    assert.ok(patrols >= 1, "at least one patrol must fire on activity/error triggers");
    assert.ok(observer.readMetrics().some((e) => e.type === "l1_patrol"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. policy-overrides.json hot override
// ---------------------------------------------------------------------------
test("DAEMON-OVERRIDES: TTL overrides write to state and hot-refresh the registered policy", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-overrides-"));
  const now = 1_700_000_000_000;
  let refreshCount = 0;
  try {
    const l0 = new DaemonL0Control({
      rootDir: root, now: () => now,
      onOverridesChanged: () => { refreshCount += 1; },
    });
    l0.setSoftRejectTokenThreshold(12, 60_000);
    l0.setPatrolStepMs(30_000, 60_000);
    l0.blacklistModel("example-provider/orch-primary", 60_000);
    l0.setPriority("orchestrator", ["example-provider/orch-secondary"], 60_000);

    const file = join(root, "state", "policy-overrides.json");
    assert.ok(existsSync(file));
    const raw = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.overrides.length, 4);
    assert.equal(refreshCount, 4, "each override mutation triggers registerPolicy hot refresh");

    const active = l0.readOverrides();
    assert.equal(active.length, 4);
    const policy = applyOverridesToPolicy(buildTestPolicy({ profileDir: POLICY_DIR }), active);
    assert.equal(policy.daemonRuntime?.softRejectTokenThreshold, 12);
    assert.equal(policy.daemonRuntime?.patrolStepMs, 30_000);
    assert.equal(policy.modelStrategy?.getPriorityChain("orchestrator")[0], "example-provider/orch-secondary");
    assert.equal(policy.modelStrategy?.getPriorityChain("orchestrator").includes("example-provider/orch-primary"), false);

    // refresh() re-registers explicitly; expired overrides are pruned.
    l0.refresh();
    assert.equal(refreshCount, 5);

    const expiring = new DaemonL0Control({ rootDir: root, now: () => now + 120_000, onOverridesChanged: () => {} });
    assert.equal(expiring.readOverrides().length, 0, "TTL-expired overrides must be pruned");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DAEMON-OVERRIDES: refreshPolicyWithOverrides registers onto the bridge SPI registry", () => {
  const policy = refreshPolicyWithOverrides([]);
  assert.equal(policy.topology.profiles.daemon?.resident, true);
  assert.equal(policy.daemonRuntime?.probeBackMs, 300_000);
  assert.equal(policy.daemonRuntime?.observationMs, 300_000);
});

// ---------------------------------------------------------------------------
// 8. Meta-memory seed playbook with the five verified real-world experiences (E1-E5)
// ---------------------------------------------------------------------------
// Static seed fixture resolver: staging excludes the runtime daemon/ directory, so read
// core-axioms.json / DAEMON-PLAYBOOK.md read-only from the promoted policy dir when present.
const SEED_META_DIR = process.env.PI_DELEGATION_SEED_META_DIR
  || (existsSync(join(POLICY_DIR, "daemon", "meta-memory", "core-axioms.json"))
    ? join(POLICY_DIR, "daemon", "meta-memory")
    : resolve(POLICY_DIR, "../../../agents/delegation-mode/pi/daemon/meta-memory"));

test("DAEMON-PLAYBOOK: seed manual contains verified E1-E5 meta-experiences (dual-primary probe, amnesia greeting)", () => {
  const playbook = readFileSync(join(SEED_META_DIR, "DAEMON-PLAYBOOK.md"), "utf8");
  // E1/E2: gateway 500 with [Arg] truncation; early EOS reported as SETTLED.
  assert.match(playbook, /三反引号/);
  assert.match(playbook, /HTTP 500/);
  assert.match(playbook, /\[Arg\]/);
  assert.match(playbook, /工具参数/);
  assert.match(playbook, /light-slot/);
  assert.match(playbook, /EOS/);
  assert.match(playbook, /SETTLED/);
  assert.match(playbook, /零文本|直发工具调用/);
  // E3: long-run leaf context high-water -> segmented self-compaction reminder.
  assert.match(playbook, /300k~400k/);
  assert.match(playbook, /350_000/);
  assert.match(playbook, /compact_prepare/);
  assert.match(playbook, /compact_commit/);
  assert.match(playbook, /context_high_water/);
  // E4: dual-primary leaf scheduling evolution + fast-alt connectivity probe verified.
  assert.match(playbook, /## E4/);
  assert.match(playbook, /fast-alt/);
  assert.match(playbook, /探针|连通性/);
  assert.match(playbook, /双首选/);
  // E5: ~245k amnesia greeting under HTTP 200, ~200k early steer reminder, in-place hot-switch recovery.
  assert.match(playbook, /## E5/);
  assert.match(playbook, /245k/);
  assert.match(playbook, /失忆寒暄/);
  assert.match(playbook, /200k/);
  assert.match(playbook, /HTTP 200/);
  assert.match(playbook, /worker_model/);
  assert.match(playbook, /discard/);

  const root = mkdtempSync(join(tmpdir(), "daemon-meta-seed-"));
  try {
    const seed = readFileSync(join(SEED_META_DIR, "DAEMON-PLAYBOOK.md"), "utf8");
    mkdirSync(join(root, "meta-memory"), { recursive: true });
    writeFileSync(join(root, "meta-memory", "DAEMON-PLAYBOOK.md"), seed, "utf8");
    const meta = new DaemonMetaMemory({ rootDir: root });
    assert.match(meta.readPlaybook(), /三反引号/);
    meta.appendObservation({ type: "pattern", summary: "verified" });
    assert.equal(meta.readObservations().length, 1);
    const proposal = meta.draftProposal("l0-tuning-1", "Increase patrol cadence");
    assert.ok(existsSync(proposal));
    assert.deepEqual(meta.listProposals(), ["l0-tuning-1.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. index.ts production entry wiring (daemon tools + L0/L1 frontstage hooks)
// ---------------------------------------------------------------------------
test("DAEMON-ENTRY: index.ts entry registers daemon tools under daemon profile and wires frontstage hooks", () => {
  const savedProfile = process.env.PI_DELEGATION_PROFILE;
  const savedRole = process.env.PI_DELEGATION_ROLE;
  const g = globalThis as Record<symbol, unknown>;
  const savedRegistry = g[BRIDGE_SPI_SYMBOL];
  const registeredDefinitions: Array<{ name: string }> = [];
  try {
    process.env.PI_DELEGATION_PROFILE = "daemon";
    delete process.env.PI_DELEGATION_ROLE;
    delete g[BRIDGE_SPI_SYMBOL];
    resetDaemonTools();

    const pi = {
      registerTool(definition: { name: string }) {
        registeredDefinitions.push(definition);
      },
    };
    delegationModePolicyExtension(pi);

    assert.deepEqual(
      registeredDefinitions.map((d) => d.name).sort(),
      ["daemon_l0_control", "daemon_memory_pin", "daemon_meta_memory", "daemon_triggers"],
      "daemon profile must register all four daemon tools with Pi",
    );
    assert.ok(getRegisteredDaemonTools(), "the registration singleton must be populated");

    const policy = getOrCreateBridgeSpiRegistry().getLatestPolicy();
    assert.ok(policy, "a frontstage policy must be mounted");
    assert.equal(typeof policy!.onBridgeEvent, "function", "onBridgeEvent must be wired");
    assert.equal(
      typeof policy!.modelStrategy?.evaluateTurnSettlement,
      "function",
      "modelStrategy.evaluateTurnSettlement must be wired",
    );

    // Worker subprocess: tools still register (daemon runs as a worker), but no frontstage policy hooks.
    process.env.PI_DELEGATION_ROLE = "worker";
    registeredDefinitions.length = 0;
    delegationModePolicyExtension(pi);
    assert.deepEqual(registeredDefinitions.map((d) => d.name).sort(), [
      "daemon_l0_control",
      "daemon_memory_pin",
      "daemon_meta_memory",
      "daemon_triggers",
    ]);
  } finally {
    resetDaemonTools();
    if (savedProfile === undefined) delete process.env.PI_DELEGATION_PROFILE;
    else process.env.PI_DELEGATION_PROFILE = savedProfile;
    if (savedRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = savedRole;
    if (savedRegistry === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = savedRegistry;
  }
});
