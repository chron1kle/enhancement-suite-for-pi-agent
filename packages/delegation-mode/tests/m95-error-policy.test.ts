/**
 * M9.5 error policy layer tests:
 * - 1A+2A: daemon full-tree error routing (`evaluateErrorRouting`), per-task takeover cap 2,
 *   one-shot diagnostic escalation, `*-free` QUOTA_EXHAUSTED_HALTED human pass-through with a
 *   silent pulse-ledger trail, agy-cli retry-exhaustion diagnostics escalation;
 * - 3A: Static Defaults -> global (`<persistentRoot>/daemon/global-policy-overrides.json`) ->
 *   local (`<sessionGroupDir>/daemon-state/policy-overrides.json`) three-layer merge with
 *   `.lock` + atomic rename + `statSync` mtime/size hot awareness, cooldown keep-alive across
 *   hot rebuilds, SPI hook retention across hot refresh;
 * - `createDaemonSettlementHook` kernel-fact pass-through + `withhold_and_borrow` ->
 *   `switch_model` rescue;
 * - `daemon_l0_control` new actions (`escalate_error`, `get_overrides`, `reset_overrides`,
 *   `setPreferredModel`, `scope`) while the daemon tool count stays strictly 8.
 *
 * Isolation: every test clears all `PI_DELEGATION_*` / `PI_BRIDGE_*` env vars and points
 * `PI_DELEGATION_META_MEMORY_DIR` / `PI_DELEGATION_SESSION_STATE_DIR` at fresh `mkdtempSync`
 * directories so the formal `agents/delegation-mode/pi/` directory is never touched.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, DelegationModelStrategy, getOrCreateBridgeSpiRegistry, QUOTA_EXHAUSTED_HALT_MARKER, type BridgeHost} from "../src/index.ts";
import {DaemonL0Control, DaemonMetaMemory, daemonToolDefinitions, GLOBAL_POLICY_OVERRIDES_FILE, LOCAL_POLICY_OVERRIDES_FILE, readLayeredOverridesSignature, withFileLockSync, type PolicyOverride} from "../src/daemon-tools.ts";
import {AGY_CLI_RETRY_ESCALATION_THRESHOLD, DaemonPulseEngine, readPulseMemoryFile, type DaemonPulseHostLike} from "../src/daemon-pulse.ts";
import {applyOverridesToPolicy, createDaemonBridgeHook, createDaemonErrorRoutingHook, createDaemonSettlementHook, DaemonBridgeObserver, DaemonSettlementController, ERROR_ROUTING_DEFER_TIMEOUT_MS, ERROR_ROUTING_MAX_TAKEOVERS, isErrorRoutingEligibleProfile, refreshPolicyWithOverrides, wireDaemonRuntime, type DaemonAwarePolicy} from "../src/daemon-runtime.ts";
import type { ErrorRoutingEscalationLike, ModelStrategyProvider } from "../src/model-strategy.ts";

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
const ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"];

const FULL_CATALOG = [
  { provider: "example-provider", id: "orch-primary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-secondary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "light-slot", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "orch-tertiary", reasoning: true, contextWindow: 1_000_000 },
  { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000 },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000 },
];

function clearDelegationEnv(): Map<string, string> {
  const saved = new Map<string, string>();
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (!ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const value = process.env[key];
    if (value !== undefined) saved.set(key, value);
    delete process.env[key];
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  return saved;
}

function restoreDelegationEnv(saved: Map<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
  }
  for (const [key, value] of saved) process.env[key] = value;
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
}

/** Clear all delegation env vars and isolate meta-memory + session-state dirs per test. */
async function withIsolatedEnv<T>(
  fn: (ctx: { root: string; stateDir: string; metaDir: string }) => Promise<T> | T,
): Promise<T> {
  const saved = clearDelegationEnv();
  const root = mkdtempSync(join(tmpdir(), "m95-policy-"));
  const stateDir = join(root, "session-state");
  const metaDir = join(root, "meta-memory");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(metaDir, { recursive: true });
  process.env.PI_DELEGATION_META_MEMORY_DIR = metaDir;
  process.env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
  try {
    return await fn({ root, stateDir, metaDir });
  } finally {
    restoreDelegationEnv(saved);
    rmSync(root, { recursive: true, force: true });
  }
}

/** Run with a fresh Bridge SPI registry on globalThis (restores any previous registry). */
async function withCleanRegistry<T>(fn: () => Promise<T> | T): Promise<T> {
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    return await fn();
  } finally {
    delete g[BRIDGE_SPI_SYMBOL];
    if (saved !== undefined) g[BRIDGE_SPI_SYMBOL] = saved;
  }
}

function asDecision(value: unknown): {
  action: string;
  reason?: string;
  timeoutMs?: number;
  target?: string;
} {
  assert.equal(typeof value, "object", "expected an object decision");
  assert.notEqual(value, null);
  return value as { action: string; reason?: string; timeoutMs?: number; target?: string };
}

function makeEngine(options: {
  stateDir: string;
  now?: () => number;
  host?: () => DaemonPulseHostLike | undefined;
  delivered?: Array<{ message: string; target?: string }>;
  metrics?: Array<Record<string, unknown>>;
}) {
  return new DaemonPulseEngine({
    stateDir: options.stateDir,
    isFreeQuotaProtectedModel: (m?: string) => createTestStrategy().isFreeQuotaProtectedModel(m),
    ...(options.now ? { now: options.now } : {}),
    ...(options.host ? { host: options.host } : {}),
    deliver: (message, target) => {
      options.delivered?.push({ message, ...(target ? { target } : {}) });
      return true;
    },
    metrics: (event) => options.metrics?.push(event),
    scheduleTimer: () => 0,
    cancelTimer: () => {},
  });
}

// ---------------------------------------------------------------------------
// 1. evaluateErrorRouting: routing decisions + fail-open matrix
// ---------------------------------------------------------------------------
test("M95-ERROR-ROUTING: worker/read-only/orchestrator pi-rpc errors defer to resident with reason+timeout", () => {
  const wakeups: Array<Record<string, unknown>> = [];
  const ledgers: string[] = [];
  const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
    now: () => 1_000,
    enqueueWakeup: (input) => wakeups.push(input as unknown as Record<string, unknown>),
    recordLedger: (line) => ledgers.push(line),
  });

  const cases: Array<[string, string]> = [
    ["worker", "w1"],
    ["read-only", "w2"],
    ["orchestrator", "o1"],
    ["orchestrator-leaf", "o2"],
  ];
  for (const [profile, worker] of cases) {
    const decision = asDecision(
      hook.evaluate({
        worker,
        taskId: "t1",
        profile,
        backend: "pi-rpc",
        model: "example-provider/orch-primary",
        errorMessage: "HTTP 502 Bad Gateway",
        parent: "root",
        resident: "daemon",
        attempt: 1,
        at: 1_000,
      }),
    );
    assert.equal(decision.action, "defer_to_resident", `${profile} must defer to resident`);
    assert.equal(decision.reason, "daemon_error_takeover");
    assert.equal(decision.timeoutMs, ERROR_ROUTING_DEFER_TIMEOUT_MS);
    assert.equal(decision.timeoutMs, 180_000);
  }
  assert.equal(wakeups.length, 4, "each takeover enqueues a daemon self-heal wakeup");
  assert.equal(wakeups[0]!.worker, "w1");
  assert.equal(wakeups[0]!.taskId, "t1");
  assert.equal(wakeups[0]!.profile, "worker");
  assert.equal(wakeups[0]!.reason, "error_routing_defer_to_resident");
  assert.match(String(wakeups[0]!.summary), /HTTP 502/);
  assert.equal(ledgers.length, 0);

  assert.equal(isErrorRoutingEligibleProfile(undefined), true);
  assert.equal(isErrorRoutingEligibleProfile("worker"), true);
  assert.equal(isErrorRoutingEligibleProfile("read-only"), true);
  assert.equal(isErrorRoutingEligibleProfile("orchestrator"), true);
  assert.equal(isErrorRoutingEligibleProfile("orchestrator-sub"), true);
  assert.equal(isErrorRoutingEligibleProfile("daemon"), false);
  assert.equal(isErrorRoutingEligibleProfile("custom"), false);
});

test("M95-ERROR-ROUTING: fail-open matrix (daemon/resident, agy-cli, non-pi-rpc, ineligible, empty)", () => {
  const wakeups: unknown[] = [];
  const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
    now: () => 1_000,
    enqueueWakeup: (input) => wakeups.push(input),
  });
  const base = {
    worker: "w-failopen",
    taskId: "t-failopen",
    profile: "worker",
    backend: "pi-rpc",
    errorMessage: "HTTP 502 Bad Gateway",
    attempt: 1,
    at: 1_000,
  };
  assert.equal(hook.evaluate({ ...base, profile: "daemon" }), "deliver");
  assert.equal(hook.evaluate({ ...base, resident: "w-failopen" }), "deliver");
  assert.equal(hook.evaluate({ ...base, backend: "agy-cli" }), "deliver");
  assert.equal(hook.evaluate({ ...base, backend: "openai-compatible" }), "deliver");
  assert.equal(hook.evaluate({ ...base, profile: "custom-profile" }), "deliver");
  assert.equal(hook.evaluate({ ...base, errorMessage: "   " }), "deliver");
  assert.equal(wakeups.length, 0, "fail-open cases never wake the daemon");
});

// ---------------------------------------------------------------------------
// 2. Takeover cap 2 + one-shot escalation
// ---------------------------------------------------------------------------
test("M95-ERROR-ROUTING: per-task takeover cap 2 then one-shot diagnostic escalation", async () => {
  const wakeups: unknown[] = [];
  const sent: Array<{ worker: string; payload: ErrorRoutingEscalationLike }> = [];
  const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
    now: () => 5_000,
    enqueueWakeup: (input) => wakeups.push(input),
    escalationSink: {
      available: () => true,
      send: (worker, payload) => {
        sent.push({ worker, payload });
        return true;
      },
    },
  });
  const base = {
    worker: "w-cap",
    taskId: "task-cap",
    profile: "worker",
    backend: "pi-rpc",
    model: "example-provider/orch-primary",
    errorMessage: "HTTP 500 upstream timeout",
    parent: "root",
    resident: "daemon",
    attempt: 1,
    at: 5_000,
  };
  assert.equal(ERROR_ROUTING_MAX_TAKEOVERS, 2);

  const first = asDecision(hook.evaluate(base));
  const second = asDecision(hook.evaluate(base));
  assert.equal(first.action, "defer_to_resident");
  assert.equal(first.reason, "daemon_error_takeover");
  assert.equal(second.action, "defer_to_resident");
  assert.equal(wakeups.length, 2);
  assert.equal(sent.length, 0);
  assert.equal(hook.getTakeovers()["w-cap:task-cap"]?.count, 2);
  assert.equal(hook.getTakeovers()["w-cap:task-cap"]?.escalated, false);

  // Third consecutive failure: over cap -> one-shot diagnostic escalation to parent.
  const third = asDecision(hook.evaluate(base));
  assert.equal(third.action, "defer_to_resident");
  assert.equal(third.reason, "takeover_cap_exceeded_escalated");
  await Promise.resolve();
  assert.equal(sent.length, 1, "escalation must fire exactly once");
  assert.equal(sent[0]!.worker, "w-cap");
  assert.equal(sent[0]!.payload.reason, "takeover_cap_exceeded");
  assert.match(sent[0]!.payload.summary ?? "", /\[daemon 升级\]/);
  assert.match(sent[0]!.payload.summary ?? "", /takeovers=2\/2/);
  assert.equal(sent[0]!.payload.diagnostic?.takeovers, 2);
  assert.equal(sent[0]!.payload.diagnostic?.maxTakeovers, 2);
  assert.equal(wakeups.length, 2, "no further self-heal wakeups past the cap");
  assert.equal(hook.getTakeovers()["w-cap:task-cap"]?.escalated, true);

  // Fourth failure after escalation: fail-open deliver, never duplicate escalation.
  assert.equal(hook.evaluate(base), "deliver");
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // A different task gets its own cap budget.
  const other = asDecision(hook.evaluate({ ...base, taskId: "task-other" }));
  assert.equal(other.action, "defer_to_resident");
  assert.equal(other.reason, "daemon_error_takeover");

  hook.resetTakeovers("w-cap");
  assert.equal(hook.getTakeovers()["w-cap:task-cap"], undefined);
});

test("M95-ERROR-ROUTING: over cap without escalation sink fails open to deliver", () => {
  const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
    now: () => 1,
    escalationSink: { available: () => false, send: () => true },
  });
  const base = {
    worker: "w-nosink",
    taskId: "t-nosink",
    profile: "worker",
    backend: "pi-rpc",
    errorMessage: "HTTP 502",
    attempt: 1,
    at: 1,
  };
  asDecision(hook.evaluate(base));
  asDecision(hook.evaluate(base));
  assert.equal(hook.evaluate(base), "deliver");
});

test("M95-ERROR-ROUTING: whole-chain cooldown unrecoverable escalates with chain_cooldown_unrecoverable", async () => {
  const sent: Array<{ worker: string; payload: ErrorRoutingEscalationLike }> = [];
  const strategy: Pick<ModelStrategyProvider, "getPriorityChain" | "isModelInCooldown"> = {
    getPriorityChain: () => ["Model/A", "Model/B"],
    isModelInCooldown: () => true,
  };
  const hook = createDaemonErrorRoutingHook({
    now: () => 9_000,
    strategy: strategy as unknown as ModelStrategyProvider,
    escalationSink: {
      available: () => true,
      send: (worker, payload) => {
        sent.push({ worker, payload });
        return true;
      },
    },
  });
  const decision = asDecision(
    hook.evaluate({
      worker: "w-chain",
      taskId: "t-chain",
      profile: "orchestrator",
      backend: "pi-rpc",
      model: "Model/A",
      errorMessage: "HTTP 503",
      parent: "root",
      resident: "daemon",
      attempt: 2,
      at: 9_000,
    }),
  );
  assert.equal(decision.action, "defer_to_resident");
  assert.equal(decision.reason, "chain_cooldown_unrecoverable_escalated");
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.payload.reason, "chain_cooldown_unrecoverable");
  assert.equal(sent[0]!.payload.diagnostic?.chainUnrecoverable, true);
});

// ---------------------------------------------------------------------------
// 3. *-free QUOTA_EXHAUSTED_HALTED: human pass-through + silent ledger
// ---------------------------------------------------------------------------
test("M95-ERROR-ROUTING: *-free QUOTA_EXHAUSTED_HALTED stays human pass-through with silent ledger", () => {
  const wakeups: unknown[] = [];
  const ledgers: string[] = [];
  const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
    now: () => 1_000,
    enqueueWakeup: (input) => wakeups.push(input),
    recordLedger: (line) => ledgers.push(line),
  });
  const decision = hook.evaluate({
    worker: "w-free",
    taskId: "t-free",
    profile: "worker",
    backend: "pi-rpc",
    model: "example-provider/fast-free",
    errorMessage: `HTTP 429 quota exhausted ${QUOTA_EXHAUSTED_HALT_MARKER}`,
    attempt: 1,
    at: 1_000,
  });
  assert.equal(decision, "deliver", "human arbitration must never be swallowed");
  assert.equal(wakeups.length, 0, "no daemon takeover for quota halt");
  assert.equal(ledgers.length, 1);
  assert.match(ledgers[0]!, /event=quota_exhausted_halt/);
  assert.match(ledgers[0]!, /mode=human_pass_through/);
  assert.match(ledgers[0]!, /example-provider\/fast-free/);

  // A non-free model quota error still routes to the resident takeover.
  const takeover = asDecision(
    hook.evaluate({
      worker: "w-paid",
      taskId: "t-paid",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/orch-primary",
      errorMessage: "HTTP 429 quota exceeded",
      attempt: 1,
      at: 1_000,
    }),
  );
  assert.equal(takeover.action, "defer_to_resident");
  assert.equal(ledgers.length, 1);
});

test("M95-PULSE: worker_error on *-free quota halt writes silent ledger and never wakes daemon", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const engine = makeEngine({ stateDir, now: () => 2_000, delivered, metrics });
    try {
      engine.onBridgeEvent({
        type: "worker_error",
        worker: "w-free",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        taskId: "t-free",
        marker: QUOTA_EXHAUSTED_HALT_MARKER,
        errorMessage: `HTTP 429 quota exhausted ${QUOTA_EXHAUSTED_HALT_MARKER}`,
        at: 2_000,
      });
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(
        ledger.some(
          (line) => line.includes("quota_exhausted_halt") && line.includes("mode=human_pass_through"),
        ),
        "silent ledger must record the quota halt",
      );
      assert.ok(metrics.some((m) => m.type === "pulse_ledger_silent"));
      assert.equal(delivered.length, 0, "no wakeup/advisory for human pass-through");
      assert.equal(engine.hasActiveOutputWatchers(), false);
    } finally {
      engine.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. agy-cli retry exhaustion: diagnostics escalation (no direct-steer)
// ---------------------------------------------------------------------------
test("M95-PULSE: agy-cli 3 retries exhausted aggregates probe/stderr diagnostics and escalates", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    assert.equal(AGY_CLI_RETRY_ESCALATION_THRESHOLD, 3);
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const escalations: Array<{ worker: string; payload: Record<string, unknown> }> = [];
    const host: DaemonPulseHostLike = {
      probeWorkerProcessActivity: async (worker) => ({
        worker,
        backend: "agy-cli",
        alive: false,
        childPids: [],
        cpuTimeMs: 0,
        ioBytes: 0,
        detail: "process exited",
      }),
      getWorkerHistorySlice: async (worker) => ({
        worker,
        entries: ["stderr: connection refused"],
      }),
      escalateWorkerError: (worker, payload) => {
        escalations.push({ worker, payload: payload as unknown as Record<string, unknown> });
        return { ok: true, delivered: true };
      },
    };
    const engine = makeEngine({
      stateDir,
      now: () => 10_000,
      host: () => host,
      delivered,
      metrics,
    });
    try {
      const event = {
        type: "worker_error",
        worker: "agy-1",
        profile: "worker",
        backend: "agy-cli",
        model: "agy/example-cli-xhigh",
        parent: "root",
        taskId: "t-agy",
        errorMessage: "CLI exited 1: connection refused",
        at: 10_000,
      };
      engine.onBridgeEvent(event);
      engine.onBridgeEvent(event);
      assert.equal(escalations.length, 0, "1-2 failures stay below the 3-retry threshold");

      engine.onBridgeEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(escalations.length, 1, "third failure escalates once");
      const payload = escalations[0]!.payload as {
        reason: string;
        summary: string;
        diagnostic: Record<string, unknown>;
      };
      assert.equal(payload.reason, "agy_cli_retries_exhausted");
      assert.equal(
        (payload as { allowNonDeferred?: boolean }).allowNonDeferred,
        true,
        "P1-1: agy-cli escalation must opt into non-deferred escalation",
      );
      assert.match(payload.summary, /\[agy-cli 重试耗尽\]/);
      assert.match(payload.summary, /stderr=/);
      assert.equal(payload.diagnostic.backend, "agy-cli");
      assert.equal(payload.diagnostic.worker, "agy-1");
      assert.equal(payload.diagnostic.retries, 3);
      assert.equal(payload.diagnostic.maxRetries, undefined);
      assert.equal((payload.diagnostic.processProbe as { alive?: boolean }).alive, false);
      assert.deepEqual(
        (payload.diagnostic.historySlice as { entries?: string[] }).entries,
        ["stderr: connection refused"],
      );
      assert.ok((payload.diagnostic.stderrSamples as string[]).length >= 1);
      assert.equal(delivered.length, 0, "agy-cli must never receive a direct-steer/advisory");
      const ledger = readPulseMemoryFile(stateDir).ledger;
      assert.ok(
        ledger.some(
          (line) =>
            line.includes("agy_cli_retries_exhausted") && line.includes("mode=escalate_parent"),
        ),
      );
      assert.ok(metrics.some((m) => m.type === "pulse_agy_cli_escalation"));

      // Dedupe: a fourth error for the same worker+task never escalates again.
      engine.onBridgeEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(escalations.length, 1);
    } finally {
      engine.dispose();
    }
  });
});

test("M95-PULSE: agy-cli [retries=3/3] text escalates immediately on first event", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const escalations: Array<{ worker: string; payload: Record<string, unknown> }> = [];
    const host: DaemonPulseHostLike = {
      escalateWorkerError: (worker, payload) => {
        escalations.push({ worker, payload: payload as unknown as Record<string, unknown> });
        return { ok: true };
      },
    };
    const engine = makeEngine({ stateDir, now: () => 20_000, host: () => host });
    try {
      engine.onBridgeEvent({
        type: "worker_error",
        worker: "agy-2",
        profile: "worker",
        backend: "agy-cli",
        model: "agy/example-cli-xhigh",
        parent: "root",
        taskId: "t-agy-2",
        errorMessage: "CLI crashed [retries=3/3]",
        at: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(escalations.length, 1);
      const payload = escalations[0]!.payload as {
        diagnostic: Record<string, unknown>;
        summary: string;
      };
      assert.equal(payload.diagnostic.retries, 3);
      assert.equal(payload.diagnostic.maxRetries, 3);
      assert.match(payload.summary, /retries=3\/3/);
    } finally {
      engine.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Three-layer override merge (Static Defaults -> global -> local)
// ---------------------------------------------------------------------------
test("M95-OVERRIDES: three-layer merge Static Defaults -> global -> local with semantic keys", async () => {
  await withIsolatedEnv(async ({ root }) => {
    const NOW = 1_700_000_000_000;
    const persistentRoot = join(root, "persistent");
    const stateDir = join(root, "group-a", "daemon-state");
    const l0 = new DaemonL0Control({ stateDir, persistentRoot, now: () => NOW });

    l0.setPriority("orchestrator", ["Global/M1", "Global/M2"], 600_000, "global");
    l0.blacklistModel("Global/Black", 600_000, "global");
    l0.setSoftRejectTokenThreshold(30, 600_000, "global");

    l0.setPriority("orchestrator", ["Local/M1"], 600_000, "local");
    l0.setPreferredModel("worker", "Local/Primary", 600_000, "local");
    l0.setSoftRejectTokenThreshold(12, 600_000, "local");
    l0.blacklistModel("Local/Black", 600_000, "local");

    assert.ok(
      existsSync(join(persistentRoot, "daemon", GLOBAL_POLICY_OVERRIDES_FILE)),
      "global layer lives at <persistentRoot>/daemon/global-policy-overrides.json",
    );
    assert.ok(
      existsSync(join(stateDir, LOCAL_POLICY_OVERRIDES_FILE)),
      "local layer lives at <sessionGroupDir>/daemon-state/policy-overrides.json",
    );

    const snapshot = l0.getOverrides();
    assert.equal(snapshot.global.length, 3);
    assert.equal(snapshot.local.length, 4);
    const effective = snapshot.effective;
    assert.equal(effective.filter((e) => e.kind === "softRejectTokenThreshold").length, 1);
    assert.equal(
      effective.find((e) => e.kind === "softRejectTokenThreshold")?.value,
      12,
      "local scalar wins over global",
    );
    assert.equal(effective.filter((e) => e.kind === "priority").length, 1);
    assert.deepEqual(effective.find((e) => e.kind === "priority")?.value, {
      profile: "orchestrator",
      chain: ["Local/M1"],
    });
    assert.equal(
      effective.filter((e) => e.kind === "blacklist").length,
      2,
      "different blacklist models from both layers merge",
    );
    assert.ok(effective.some((e) => e.kind === "preferredModel"));

    const policy = applyOverridesToPolicy(
      buildTestPolicy({ profileDir: POLICY_DIR }),
      effective,
    );
    assert.equal(policy.modelStrategy?.getPriorityChain("orchestrator")[0], "Local/M1");
    assert.equal(
      policy.modelStrategy?.getPriorityChain("orchestrator").includes("Global/M2"),
      false,
    );
    assert.equal(policy.modelStrategy?.getPriorityChain("worker")[0], "Local/Primary");
    assert.equal(policy.daemonRuntime?.softRejectTokenThreshold, 12);

    // Resetting local keeps the global layer intact.
    const afterLocalReset = l0.resetOverrides("local");
    assert.equal(l0.readOverrides("local").length, 0);
    assert.equal(l0.readOverrides("global").length, 3);
    assert.equal(afterLocalReset.length, 3);
    assert.equal(
      afterLocalReset.find((e) => e.kind === "softRejectTokenThreshold")?.value,
      30,
    );

    // Resetting global clears everything.
    assert.equal(l0.resetOverrides("global").length, 0);
    assert.equal(l0.readEffectiveOverrides().length, 0);
  });
});

// ---------------------------------------------------------------------------
// 6. .lock + atomic write + statSync mtime/size hot awareness
// ---------------------------------------------------------------------------
test("M95-OVERRIDES: withFileLockSync exclusive lock, stale reclaim, dead-pid reclaim and timeout", async () => {
  await withIsolatedEnv(async ({ root }) => {
    const lockPath = join(root, "state", `${LOCAL_POLICY_OVERRIDES_FILE}.lock`);
    let sawLock = false;
    const value = withFileLockSync(lockPath, () => {
      sawLock = existsSync(lockPath);
      const lockContent = readFileSync(lockPath, "utf8").trim();
      assert.ok(
        lockContent.startsWith(`${process.pid}:`),
        `lock must record an ownership token (pid:timestamp:nonce), got: ${lockContent}`,
      );
      assert.equal(lockContent.split(":").length, 3, "ownership token has three segments");
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(sawLock, true, "lock file exists during the critical section");
    assert.equal(existsSync(lockPath), false, "lock is removed after the critical section");

    // Ownership check: if the lock file is replaced during the critical section (stale
    // reclaim by another holder), the old holder must NOT delete the new holder's lock.
    const ownerLock = join(root, "state", "owner-check.lock");
    withFileLockSync(ownerLock, () => {
      writeFileSync(ownerLock, "12345:999:other-holder-token\n");
    });
    assert.equal(
      readFileSync(ownerLock, "utf8").trim(),
      "12345:999:other-holder-token",
      "stale holder must leave a lock owned by someone else intact",
    );
    rmSync(ownerLock, { force: true });

    // Stale lock (old mtime) is reclaimed.
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, "999999\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    assert.equal(
      withFileLockSync(lockPath, () => "stale-ok", { staleMs: 1_000, timeoutMs: 500, retryMs: 10 }),
      "stale-ok",
    );
    assert.equal(existsSync(lockPath), false);

    // Dead owner pid is reclaimed even when fresh.
    writeFileSync(lockPath, "999999\n");
    assert.equal(
      withFileLockSync(lockPath, () => "dead-ok", { staleMs: 60_000, timeoutMs: 500, retryMs: 10 }),
      "dead-ok",
    );
    assert.equal(existsSync(lockPath), false);

    // Live held lock times out instead of silently writing concurrently.
    writeFileSync(lockPath, `${process.pid}\n`);
    assert.throws(
      () => withFileLockSync(lockPath, () => "never", { staleMs: 60_000, timeoutMs: 60, retryMs: 10 }),
      /lock timeout/,
    );
    rmSync(lockPath, { force: true });

    // P2-3: non-ENOENT stat/read errors inside the EEXIST branch (e.g. lockPath is a
    // directory -> EISDIR on readFileSync) must honour timeoutMs + backoff, never busy-spin.
    rmSync(lockPath, { force: true });
    mkdirSync(lockPath, { recursive: true });
    const started = Date.now();
    assert.throws(
      () => withFileLockSync(lockPath, () => "never", { staleMs: 60_000, timeoutMs: 80, retryMs: 10 }),
      /lock timeout/,
    );
    assert.ok(Date.now() - started >= 60, "non-ENOENT lock errors must respect timeoutMs");
    rmSync(lockPath, { recursive: true, force: true });
  });
});

test("M95-OVERRIDES: statSync mtime/size hot awareness detects external edits and invalidates cache", async () => {
  await withIsolatedEnv(async ({ root }) => {
    const NOW = 1_700_000_000_000;
    const persistentRoot = join(root, "persistent");
    const stateDir = join(root, "group-a", "daemon-state");
    const before = readLayeredOverridesSignature({ stateDir, persistentRoot });
    const l0 = new DaemonL0Control({ stateDir, persistentRoot, now: () => NOW });

    l0.setPreferredModel("worker", "External/Model", 600_000, "local");
    const afterLocal = readLayeredOverridesSignature({ stateDir, persistentRoot });
    assert.notEqual(afterLocal, before, "local write changes the layered signature");

    l0.setPriority("orchestrator", ["Global/Model"], 600_000, "global");
    const afterGlobal = readLayeredOverridesSignature({ stateDir, persistentRoot });
    assert.notEqual(afterGlobal, afterLocal, "global write changes the layered signature");

    // External edit (different size) must be detected without any L0 instance notification.
    const localFile = join(stateDir, LOCAL_POLICY_OVERRIDES_FILE);
    const parsed = JSON.parse(readFileSync(localFile, "utf8")) as {
      overrides: Array<Record<string, unknown>>;
    };
    parsed.overrides[0]!.reason = "external edit that grows the file size";
    writeFileSync(localFile, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const afterExternal = readLayeredOverridesSignature({ stateDir, persistentRoot });
    assert.notEqual(afterExternal, afterGlobal, "size change is detected by statSync");

    const active = l0.readOverrides("local");
    assert.equal(active.length, 1);
    assert.equal(active[0]!.reason, "external edit that grows the file size");
  });
});

// ---------------------------------------------------------------------------
// 7. Cooldown keep-alive + SPI hook retention across hot rebuild/refresh
// ---------------------------------------------------------------------------
test("M95-COOLDOWN: applyOverridesToPolicy preserves cooldowns, observation windows and last temporary model", async () => {
  await withIsolatedEnv(async () => {
    const strategy = createTestStrategy({ now: () => Date.now() });
    const triggered = strategy.recordError(
      "example-provider/orch-primary-web",
      { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
      { profile: "orchestrator", catalog: FULL_CATALOG, backend: "pi-rpc" },
    );
    assert.equal(triggered.triggered, true);
    assert.equal(strategy.isModelInCooldown("example-provider/orch-primary-web"), true);
    assert.equal(strategy.isInPingPongObservation("orchestrator"), true);
    const before = strategy.exportRuntimeState();
    assert.ok(before.cooldowns.length >= 1);
    assert.ok(before.observationWindows.length >= 1);
    assert.ok(before.lastTemporaryModels.length >= 1);

    const policy = buildTestPolicy({ profileDir: POLICY_DIR, modelStrategy: strategy });
    const overridden = applyOverridesToPolicy(policy, [
      {
        id: "priority:orchestrator",
        kind: "priority",
        value: { profile: "orchestrator", chain: ["example-provider/orch-secondary"] },
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
    ]);
    const rebuilt = overridden.modelStrategy as DelegationModelStrategy;
    assert.notEqual(rebuilt, strategy, "hot rebuild creates a new strategy instance");
    assert.equal(
      rebuilt.isModelInCooldown("example-provider/orch-primary-web"),
      true,
      "cooldowns must survive the hot rebuild",
    );
    assert.equal(
      rebuilt.isInPingPongObservation("orchestrator"),
      true,
      "observation windows must survive the hot rebuild",
    );
    const after = rebuilt.exportRuntimeState();
    assert.deepEqual(after.cooldowns, before.cooldowns);
    assert.deepEqual(after.observationWindows, before.observationWindows);
    assert.deepEqual(after.lastTemporaryModels, before.lastTemporaryModels);
  });
});

test("M95-SPI: applyOverridesToPolicy preserves every ModePolicy hook and model-strategy hook", async () => {
  await withIsolatedEnv(async ({ root }) => {
    const policy = buildTestPolicy({ profileDir: POLICY_DIR });
    const calls: string[] = [];
    policy.onBridgeEvent = () => {
      calls.push("bridge");
    };
    policy.hasActiveOutputWatchers = () => true;
    policy.onWorkerOutputFrame = () => {
      calls.push("frame");
    };
    policy.onPolicyAction = () => ({ ok: true });
    policy.evaluateErrorRouting = () => "deliver";
    policy.onSessionChanged = () => {
      calls.push("session");
    };
    policy.dispose = () => {
      calls.push("dispose");
    };
    const strategy = policy.modelStrategy as DelegationModelStrategy & ModelStrategyProvider;
    strategy.evaluateTurnSettlement = () => "deliver";
    strategy.evaluateErrorRouting = () => "deliver";

    const rebuilt = applyOverridesToPolicy(policy, [
      {
        id: "softRejectTokenThreshold",
        kind: "softRejectTokenThreshold",
        value: 12,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
    ]);
    assert.equal(typeof rebuilt.onBridgeEvent, "function");
    assert.equal(typeof rebuilt.hasActiveOutputWatchers, "function");
    assert.equal(typeof rebuilt.onWorkerOutputFrame, "function");
    assert.equal(typeof rebuilt.onPolicyAction, "function");
    assert.equal(typeof rebuilt.evaluateErrorRouting, "function");
    assert.equal(typeof rebuilt.onSessionChanged, "function");
    assert.equal(typeof rebuilt.dispose, "function");
    assert.equal(typeof rebuilt.modelStrategy?.evaluateTurnSettlement, "function");
    assert.equal(typeof rebuilt.modelStrategy?.evaluateErrorRouting, "function");
    assert.equal(rebuilt.daemonRuntime?.softRejectTokenThreshold, 12);

    rebuilt.onBridgeEvent!({ type: "worker_unbound", worker: "w", at: 1 });
    rebuilt.onWorkerOutputFrame!({
      worker: "w",
      source: "assistant",
      text: "hi",
      at: 1,
    });
    assert.equal(rebuilt.hasActiveOutputWatchers!(), true);
    assert.deepEqual(rebuilt.onPolicyAction!({ worker: "daemon", action: "daemon_pulse_status", payload: {} }), { ok: true });
    assert.equal(
      rebuilt.evaluateErrorRouting!({ worker: "w", errorMessage: "x", attempt: 1, at: 1 }),
      "deliver",
    );
    assert.equal(
      rebuilt.modelStrategy!.evaluateTurnSettlement!({ worker: "w", attempt: 1 }),
      "deliver",
    );
    rebuilt.onSessionChanged!({ reason: "session_start", persistentRoot: root });
    rebuilt.dispose!();
    assert.deepEqual(calls, ["bridge", "frame", "session", "dispose"]);
  });
});

test("M95-HOT-RELOAD: onBridgeEvent statSync hot awareness refreshes the registered policy and keeps hooks", async () => {
  await withIsolatedEnv(async ({ root }) => {
    await withCleanRegistry(async () => {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
      } as unknown as BridgeHost);
      const persistentRoot = join(root, "persistent");
      const stateDir = join(root, "group-a", "daemon-state");
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, { stateDir, rootDir: root, persistentRoot });
      try {
        registry.registerPolicy(policy);
        assert.equal(typeof policy.evaluateErrorRouting, "function");
        assert.equal(typeof policy.modelStrategy?.evaluateTurnSettlement, "function");
        assert.equal(typeof policy.onBridgeEvent, "function");
        assert.equal(typeof handle.getErrorRouting(), "object");

        const l0 = new DaemonL0Control({ stateDir, persistentRoot, now: () => Date.now() });
        l0.setSoftRejectTokenThreshold(12, 600_000, "local");

        // Trigger a bridge event: the statSync signature changed -> deferred hot refresh.
        policy.onBridgeEvent!({
          type: "worker_unbound",
          worker: "w-noop",
          lifecycle: "active",
          at: Date.now(),
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        const latest = registry.getLatestPolicy();
        assert.ok(latest, "registry must expose the refreshed policy");
        assert.notEqual(latest, policy, "policy must be rebuilt after an override file change");
        assert.equal((latest as DaemonAwarePolicy).daemonRuntime?.softRejectTokenThreshold, 12);
        assert.equal(typeof latest!.evaluateErrorRouting, "function");
        assert.equal(typeof latest!.modelStrategy?.evaluateTurnSettlement, "function");
        assert.equal(typeof latest!.onBridgeEvent, "function");
        assert.equal(typeof latest!.hasActiveOutputWatchers, "function");
        assert.equal(typeof latest!.onWorkerOutputFrame, "function");
        assert.equal(typeof latest!.onPolicyAction, "function");
        assert.equal(typeof latest!.dispose, "function");
        const decision = asDecision(
          latest!.evaluateErrorRouting!({
            worker: "w-after",
            taskId: "t-after",
            profile: "worker",
            backend: "pi-rpc",
            errorMessage: "HTTP 502",
            attempt: 1,
            at: Date.now(),
          }),
        );
        assert.equal(decision.action, "defer_to_resident");
        latest!.dispose!();
      } finally {
        handle.dispose();
      }
    });
  });
});

test("M95-SPI: refreshPolicyWithOverrides keeps cooldowns and evaluateErrorRouting wired", async () => {
  await withIsolatedEnv(async ({ root }) => {
    await withCleanRegistry(async () => {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
      } as unknown as BridgeHost);
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const strategy = policy.modelStrategy as DelegationModelStrategy;
      strategy.recordError(
        "example-provider/fast-free",
        { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
        { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" },
      );
      assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), true);
      const handle = wireDaemonRuntime(policy, { rootDir: root, stateDir: join(root, "state") });
      try {
        registry.registerPolicy(policy);
        const refreshed = refreshPolicyWithOverrides([]);
        const nextStrategy = refreshed.modelStrategy as DelegationModelStrategy;
        assert.equal(
          nextStrategy.isModelInCooldown("example-provider/fast-free"),
          true,
          "cooldowns survive refreshPolicyWithOverrides",
        );
        assert.equal(typeof refreshed.evaluateErrorRouting, "function");
        assert.equal(typeof refreshed.modelStrategy?.evaluateTurnSettlement, "function");
        assert.equal(typeof refreshed.onBridgeEvent, "function");
        assert.equal(typeof refreshed.hasActiveOutputWatchers, "function");
        assert.equal(typeof refreshed.onWorkerOutputFrame, "function");
        assert.equal(typeof refreshed.onPolicyAction, "function");
        assert.equal(typeof refreshed.dispose, "function");
        refreshed.dispose!();
      } finally {
        handle.dispose();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 8. daemon_l0_control new actions + strict 8-tool count
// ---------------------------------------------------------------------------
test("M95-TOOLS: daemon tool count stays 8 with escalate_error/get_overrides/reset_overrides/scope", async () => {
  await withIsolatedEnv(async ({ root, stateDir, metaDir }) => {
    const persistentRoot = join(root, "persistent");
    const escalations: Array<{ worker: string; payload: ErrorRoutingEscalationLike }> = [];
    const l0 = new DaemonL0Control({
      stateDir,
      persistentRoot,
      now: () => Date.now(),
      escalateError: (worker, payload) => {
        escalations.push({ worker, payload });
        return { ok: true, delivered: true };
      },
    });
    const meta = new DaemonMetaMemory({ rootDir: root, metaMemoryDir: metaDir, stateDir });
    const defs = daemonToolDefinitions({
      daemon_l0_control: l0,
      daemon_meta_memory: meta,
    }) as Array<{
      name: string;
      parameters: { properties: Record<string, { enum?: string[] }> };
      execute: (toolCallId: string, raw: unknown) => Promise<{ details: Record<string, unknown> }>;
    }>;

    assert.equal(defs.length, 4, "daemon-tools.ts registers 4 of the strict 8 daemon tools");
    assert.deepEqual(
      defs.map((d) => d.name).sort(),
      [
        "daemon_l0_control",
        "daemon_memory_pin",
        "daemon_meta_memory",
        "daemon_triggers",
      ].sort(),
    );
    const daemonProfile = buildTestPolicy({ profileDir: POLICY_DIR }).topology.profiles.daemon!;
    assert.equal(daemonProfile.tools.length, 8, "daemon tool whitelist must stay strictly 8 tools");
    assert.deepEqual(
      [...daemonProfile.tools].sort(),
      [
        "advisory_steer",
        "daemon_l0_control",
        "daemon_memory_pin",
        "daemon_meta_memory",
        "daemon_triggers",
        "task_status",
        "worker_history",
        "worker_model",
      ].sort(),
    );
    const l0Def = defs.find((d) => d.name === "daemon_l0_control")!;
    const actionEnum = l0Def.parameters.properties.action?.enum ?? [];
    for (const action of [
      "escalate_error",
      "get_overrides",
      "reset_overrides",
      "setPreferredModel",
      "readOverrides",
      "refresh",
    ]) {
      assert.ok(actionEnum.includes(action), `daemon_l0_control must expose ${action}`);
    }
    assert.deepEqual(l0Def.parameters.properties.scope?.enum, ["local", "global"]);

    const setPreferred = await l0Def.execute("c1", {
      action: "setPreferredModel",
      scope: "global",
      profile: "orchestrator",
      model: "example-provider/orch-secondary",
      ttlMs: 600_000,
    });
    const preferredOverride = setPreferred.details.override as PolicyOverride;
    assert.equal(preferredOverride.kind, "preferredModel");
    assert.equal(setPreferred.details.scope, "global");
    assert.ok(existsSync(join(persistentRoot, "daemon", GLOBAL_POLICY_OVERRIDES_FILE)));

    const snapshot = await l0Def.execute("c2", { action: "get_overrides" });
    const snapDetails = snapshot.details as {
      scope: string;
      local: PolicyOverride[];
      global: PolicyOverride[];
      effective: PolicyOverride[];
    };
    assert.equal(snapDetails.scope, "local", "scope defaults to local");
    assert.equal(snapDetails.local.length, 0);
    assert.equal(snapDetails.global.length, 1);
    assert.equal(snapDetails.effective.length, 1);

    const reset = await l0Def.execute("c3", { action: "reset_overrides", scope: "global" });
    assert.equal((reset.details.effective as PolicyOverride[]).length, 0);

    const escalation = await l0Def.execute("c4", {
      action: "escalate_error",
      worker: "w-esc",
      taskId: "t-esc",
      reason: "manual_escalation",
      summary: "[daemon 升级] manual test",
      diagnostic: { profile: "worker", takeovers: 2 },
      value: "HTTP 500 upstream",
    });
    assert.equal(escalation.details.ok, true);
    assert.equal(escalation.details.escalated, true, "async escalation result must be awaited");
    assert.equal(
      escalation.details.degraded,
      true,
      "without IPC env the tool degrades to the in-process bridge host fallback",
    );
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0]!.worker, "w-esc");
    assert.equal(escalations[0]!.payload.reason, "manual_escalation");
    assert.equal(escalations[0]!.payload.taskId, "t-esc");
    assert.equal(escalations[0]!.payload.errorMessage, "HTTP 500 upstream");
    assert.deepEqual(escalations[0]!.payload.diagnostic, { profile: "worker", takeovers: 2 });

    // P0-1: a rejected / non-deferred escalation must surface ok:false, never a silent
    // success from an un-awaited Promise.
    const rejectedL0 = new DaemonL0Control({
      stateDir,
      persistentRoot,
      now: () => Date.now(),
      escalateError: async () => false,
    });
    const rejectedDefs = daemonToolDefinitions({
      daemon_l0_control: rejectedL0,
      daemon_meta_memory: meta,
    }) as Array<{
      name: string;
      execute: (toolCallId: string, raw: unknown) => Promise<{ details: Record<string, unknown> }>;
    }>;
    const rejectedDef = rejectedDefs.find((d) => d.name === "daemon_l0_control")!;
    const rejected = await rejectedDef.execute("c5", {
      action: "escalate_error",
      worker: "w-rej",
      taskId: "t-rej",
    });
    assert.equal(rejected.details.ok, false, "false sink result must not be reported as ok");
    assert.equal(rejected.details.error, "escalate_rejected_or_not_deferred");

    // Async sink returning { ok: false } and a throwing sink are both surfaced as failures.
    const okFalseL0 = new DaemonL0Control({
      stateDir,
      persistentRoot,
      now: () => Date.now(),
      escalateError: async () => ({ ok: false, error: "not_deferred" }),
    });
    const okFalseResult = await okFalseL0.escalateError({ worker: "w-okf" });
    assert.equal(okFalseResult.ok, false);
    assert.equal(okFalseResult.error, "not_deferred");
    const throwingL0 = new DaemonL0Control({
      stateDir,
      persistentRoot,
      now: () => Date.now(),
      escalateError: async () => {
        throw new Error("host exploded");
      },
    });
    const throwingResult = await throwingL0.escalateError({ worker: "w-throw" });
    assert.equal(throwingResult.ok, false);
    assert.match(String(throwingResult.error), /host exploded/);
    const missingWorker = await okFalseL0.escalateError({ worker: "" });
    assert.equal(missingWorker.ok, false);
    assert.equal(missingWorker.error, "missing_worker");
  });
});

// ---------------------------------------------------------------------------
// 9. createDaemonSettlementHook: kernel facts + withhold_and_borrow -> switch_model
// ---------------------------------------------------------------------------
test("M95-SETTLEMENT: createDaemonSettlementHook passes kernel facts and maps withhold_and_borrow to switch_model", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const nowMs = Date.now();
    const makeController = () =>
      new DaemonSettlementController({
        stateDir,
        now: () => nowMs,
        selectNextModel: () => "example-provider/paid-fallback",
        scheduleTimer: () => 0,
      });

    // agy-cli stays fully exempt.
    const agyHook = createDaemonSettlementHook(makeController());
    assert.equal(
      agyHook({ worker: "agy", profile: "worker", backend: "agy-cli", errorMessage: "boom", attempt: 1 }),
      "deliver",
    );

    // Error + retries exhausted + thinking downgrade exhausted -> network_gateway_retry_exhausted
    // -> hold_and_retry with switch_model + concrete targetModel. P0-2: both flags must come
    // from the kernel context, never inferred from `hasError`.
    const errorHook = createDaemonSettlementHook(makeController());
    const held = errorHook({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/orch-primary",
      errorMessage: "HTTP 502 gateway",
      attempt: 1,
      retriesExhausted: true,
      thinkingDowngradeExhausted: true,
      excludedModels: ["example-provider/fast-free"],
    });
    assert.ok(held && typeof held === "object");
    assert.equal(held.action, "hold_and_retry");
    assert.equal(held.retryMode, "switch_model");
    assert.equal(held.reason, "network_gateway_retry_exhausted");
    assert.equal(held.targetModel, "example-provider/paid-fallback");
    assert.equal(held.maxAttempts, 1);
    assert.ok((held.probeBackAfterMs ?? 0) >= 299_000);

    // P0-2: 401/403 (or any error without kernel retry-exhaustion flags) must never be
    // inferred as network_gateway_retry_exhausted -> settle -> deliver.
    const authHook = createDaemonSettlementHook(makeController());
    for (const authError of ["HTTP 401 Unauthorized", "HTTP 403 Forbidden: invalid api key"]) {
      assert.equal(
        authHook({
          worker: "w-auth",
          profile: "worker",
          backend: "pi-rpc",
          model: "example-provider/orch-primary",
          errorMessage: authError,
          attempt: 1,
        }),
        "deliver",
        `${authError} must not be held as retry-exhausted`,
      );
    }
    // Only one of the two flags true is also not enough.
    assert.equal(
      authHook({
        worker: "w-auth",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/orch-primary",
        errorMessage: "HTTP 502 gateway",
        attempt: 1,
        retriesExhausted: true,
      }),
      "deliver",
    );
    assert.equal(
      authHook({
        worker: "w-auth",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/orch-primary",
        errorMessage: "HTTP 502 gateway",
        attempt: 1,
        thinkingDowngradeExhausted: true,
      }),
      "deliver",
    );

    // P0-2: unknown toolCallCount (undefined) on a clean turn must not be misjudged as a
    // 0-tool soft reject (safe fallback toolCallCount = 1 -> deliver).
    const unknownToolsHook = createDaemonSettlementHook(makeController());
    assert.equal(
      unknownToolsHook({
        worker: "w-unknown",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        attempt: 1,
        turnOutputTokens: 0,
      }),
      "deliver",
      "missing toolCallCount must fail safe, not trigger soft_reject_empty_turn",
    );

    // Real toolCallCount prevents a soft-reject empty-turn withhold.
    const toolsHook = createDaemonSettlementHook(makeController());
    assert.equal(
      toolsHook({
        worker: "w2",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        attempt: 1,
        turnOutputTokens: 0,
        toolCallCount: 5,
      }),
      "deliver",
    );

    // Zero tool calls + zero tokens -> soft_reject_empty_turn -> switch_model rescue.
    const emptyHook = createDaemonSettlementHook(makeController());
    const emptyTurn = emptyHook({
      worker: "w3",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/fast-free",
      attempt: 1,
      turnOutputTokens: 0,
      toolCallCount: 0,
    });
    assert.ok(emptyTurn && typeof emptyTurn === "object");
    assert.equal(emptyTurn.action, "hold_and_retry");
    assert.equal(emptyTurn.retryMode, "switch_model");
    assert.equal(emptyTurn.reason, "soft_reject_empty_turn");
    assert.equal(emptyTurn.targetModel, "example-provider/paid-fallback");

    // pendingAsk pass-through: a pending question is never treated as a soft reject.
    const pendingHook = createDaemonSettlementHook(makeController());
    assert.equal(
      pendingHook({
        worker: "w4",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        attempt: 1,
        turnOutputTokens: 0,
        toolCallCount: 0,
        pendingAsk: true,
      }),
      "deliver",
    );

    // *-free quota halt stays a human decision -> deliver (quota_exhausted_halt settle).
    const quotaHook = createDaemonSettlementHook(makeController());
    assert.equal(
      quotaHook({
        worker: "w5",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        errorMessage: "HTTP 429 quota exceeded",
        attempt: 1,
      }),
      "deliver",
    );

    // Explicit quotaHalted flag also settles (no borrow).
    const explicitQuotaHook = createDaemonSettlementHook(makeController());
    assert.equal(
      explicitQuotaHook({
        worker: "w6",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/orch-primary",
        errorMessage: "HTTP 429 quota exceeded",
        attempt: 1,
        quotaHalted: true,
      }),
      "deliver",
    );
  });
});

// ---------------------------------------------------------------------------
// 10. P1-2 / P2-2 / P2-6 / P2-7 / P2-8 hardening
// ---------------------------------------------------------------------------
test("M95-ERROR-ROUTING: async escalation send failure triggers fallbackEscalate and stays retryable", async () => {
  await withIsolatedEnv(async () => {
    const fallbacks: Array<{ worker: string; reason?: string; failure: string }> = [];
    let mode: "false" | "reject" | "ok" = "false";
    const hook = createDaemonErrorRoutingHook({ strategy: createTestStrategy(),
      now: () => 5_000,
      maxTakeovers: 1,
      escalationSink: {
        available: () => true,
        send: async () => {
          if (mode === "false") return false;
          if (mode === "reject") throw new Error("ipc down");
          return true;
        },
      },
      fallbackEscalate: (info) =>
        fallbacks.push({
          worker: info.worker,
          ...(info.payload.reason ? { reason: info.payload.reason } : {}),
          failure: info.failure,
        }),
    });
    const base = {
      worker: "w-async",
      taskId: "t-async",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502 gateway",
      attempt: 1,
      at: 5_000,
    };
    assert.equal(asDecision(hook.evaluate(base)).action, "defer_to_resident");
    const second = asDecision(hook.evaluate(base));
    assert.equal(second.action, "defer_to_resident");
    assert.equal(second.reason, "takeover_cap_exceeded_escalated");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fallbacks.length, 1, "async send=false must trigger the immediate fallback");
    assert.equal(fallbacks[0]!.failure, "send_returned_false");
    assert.equal(fallbacks[0]!.reason, "takeover_cap_exceeded");
    assert.equal(
      hook.getTakeovers()["w-async:t-async"]!.escalated,
      false,
      "failed escalation resets the one-shot guard so a later attempt can retry",
    );

    mode = "reject";
    assert.equal(asDecision(hook.evaluate(base)).action, "defer_to_resident");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fallbacks.length, 2);
    assert.match(String(fallbacks[1]!.failure), /ipc down/, "rejection reason is surfaced");

    mode = "ok";
    assert.equal(asDecision(hook.evaluate(base)).action, "defer_to_resident");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fallbacks.length, 2, "successful escalation never triggers the fallback");
    assert.equal(hook.getTakeovers()["w-async:t-async"]!.escalated, true);
    assert.equal(hook.evaluate(base), "deliver", "already-escalated tasks fail open");
  });
});

test("M95-ERROR-ROUTING: whole-chain cooldown check passes the profile to isModelInCooldown", async () => {
  await withIsolatedEnv(async () => {
    const profileArgs: Array<string | undefined> = [];
    const stubStrategy = {
      getPriorityChain: () => ["Model/A", "Model/B"],
      isModelInCooldown: (_model: string, profile?: string) => {
        profileArgs.push(profile);
        return profile === "worker";
      },
    } as unknown as ModelStrategyProvider;
    const hook = createDaemonErrorRoutingHook({
      now: () => 1_000,
      strategy: stubStrategy,
      escalationSink: { available: () => true, send: () => true },
    });
    const workerDecision = asDecision(
      hook.evaluate({
        worker: "w-prof",
        taskId: "t-prof",
        profile: "worker",
        backend: "pi-rpc",
        errorMessage: "HTTP 502",
        attempt: 1,
        at: 1_000,
      }),
    );
    assert.equal(workerDecision.reason, "chain_cooldown_unrecoverable_escalated");
    assert.deepEqual(
      profileArgs,
      ["worker", "worker"],
      "profile must reach isModelInCooldown for every chain member",
    );

    const orchDecision = asDecision(
      hook.evaluate({
        worker: "w-prof-orch",
        taskId: "t-prof-orch",
        profile: "orchestrator",
        backend: "pi-rpc",
        errorMessage: "HTTP 502",
        attempt: 1,
        at: 1_000,
      }),
    );
    assert.equal(orchDecision.reason, "daemon_error_takeover");
    assert.deepEqual(profileArgs, ["worker", "worker", "orchestrator"]);
  });
});

test("M95-ERROR-ROUTING: hot refresh keeps per-task takeover counters (cap 2 not reset)", async () => {
  await withIsolatedEnv(async ({ root }) => {
    await withCleanRegistry(async () => {
      const registry = getOrCreateBridgeSpiRegistry();
      const escalations: Array<{ worker: string; payload: ErrorRoutingEscalationLike }> = [];
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        escalateWorkerError: (worker: string, payload: ErrorRoutingEscalationLike) => {
          escalations.push({ worker, payload });
          return { ok: true };
        },
      } as unknown as BridgeHost);
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, { rootDir: root, stateDir: join(root, "state") });
      try {
        registry.registerPolicy(policy);
        const base = {
          worker: "w-keep",
          taskId: "t-keep",
          profile: "worker",
          backend: "pi-rpc",
          errorMessage: "HTTP 502 gateway",
          attempt: 1,
          at: Date.now(),
        };
        assert.equal(asDecision(policy.evaluateErrorRouting!(base)).action, "defer_to_resident");
        assert.equal(
          asDecision(policy.evaluateErrorRouting!({ ...base, attempt: 2 })).action,
          "defer_to_resident",
        );
        assert.equal(handle.getErrorRouting()?.getTakeovers()["w-keep:t-keep"]?.count, 2);

        const refreshed = refreshPolicyWithOverrides([]);
        const decision = asDecision(refreshed.evaluateErrorRouting!({ ...base, attempt: 3 }));
        assert.equal(
          decision.reason,
          "takeover_cap_exceeded_escalated",
          "takeover count survives hot refresh instead of resetting to a fresh defer",
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(escalations.length, 1);
        assert.match(String(escalations[0]!.payload.summary), /takeovers=2\/2/);
        refreshed.dispose!();
      } finally {
        handle.dispose();
      }
    });
  });
});

test("M95-ERROR-ROUTING: DaemonBridgeObserver ignores worker_error_escalated snapshots", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const patrols: Array<{ reason: string; errors: number }> = [];
    const observer = new DaemonBridgeObserver({
      stateDir,
      now: () => 1_000,
      errorSpike: 2,
      callThreshold: 999,
      cycle: 999,
      idleMs: 999_999,
      onPatrol: (stats) => patrols.push({ reason: stats.reason, errors: stats.errors }),
    });
    observer.onBridgeEvent({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      error: "HTTP 502",
      at: 1_000,
    });
    for (let i = 0; i < 3; i += 1) {
      const decision = observer.onBridgeEvent({
        type: "worker_error_escalated",
        worker: "w1",
        profile: "worker",
        backend: "pi-rpc",
        error: "HTTP 502",
        escalated: true,
        at: 1_000,
      });
      assert.equal(decision.run, false);
      assert.equal(decision.reason, "worker_error_escalated");
    }
    // Legacy shape: type worker_error but escalated:true is equally ignored.
    const legacy = observer.onBridgeEvent({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      error: "HTTP 502",
      escalated: true,
      at: 1_000,
    });
    assert.equal(legacy.reason, "worker_error_escalated");
    assert.equal(patrols.length, 0, "escalated snapshots must not trip error_spike");

    // A second genuine error reaches errorSpike=2 exactly once.
    observer.onBridgeEvent({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      error: "HTTP 503",
      at: 1_000,
    });
    assert.equal(patrols.length, 1);
    assert.equal(patrols[0]!.reason, "error_spike");
    assert.equal(patrols[0]!.errors, 2, "errors counter must not be inflated by snapshots");
  });
});

test("M95-PULSE: pulse engine ignores escalated snapshots and samples auto_retry events", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const escalations: Array<{ worker: string; payload: Record<string, unknown> }> = [];
    const host: DaemonPulseHostLike = {
      escalateWorkerError: (worker, payload) => {
        escalations.push({ worker, payload: payload as unknown as Record<string, unknown> });
        return { ok: true };
      },
    };
    const engine = makeEngine({ stateDir, now: () => 40_000, host: () => host, delivered, metrics });
    try {
      // Escalated snapshots of a *-free quota halt never duplicate the silent ledger row.
      const quotaEvent = {
        type: "worker_error",
        worker: "w-free",
        profile: "worker",
        backend: "pi-rpc",
        model: "example-provider/fast-free",
        errorMessage: `HTTP 429 quota exceeded ${QUOTA_EXHAUSTED_HALT_MARKER}`,
        at: 40_000,
      };
      engine.onBridgeEvent(quotaEvent);
      const before = readPulseMemoryFile(stateDir).ledger.filter((line) =>
        line.includes("quota_exhausted_halt"),
      ).length;
      engine.onBridgeEvent({ ...quotaEvent, type: "worker_error_escalated", escalated: true });
      engine.onBridgeEvent({ ...quotaEvent, escalated: true });
      const after = readPulseMemoryFile(stateDir).ledger.filter((line) =>
        line.includes("quota_exhausted_halt"),
      ).length;
      assert.equal(after, before, "escalated snapshots must not duplicate the silent ledger");

      // agy-cli: auto_retry_start/auto_retry_end events are sampled as diagnostics; escalated
      // snapshots neither inflate the retry counter nor escalate early.
      const agyBase = {
        worker: "agy-auto",
        profile: "worker",
        backend: "agy-cli",
        model: "agy/example-cli-xhigh",
        parent: "root",
        taskId: "t-auto",
        at: 40_000,
      };
      engine.onBridgeEvent({
        ...agyBase,
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        errorMessage: "auto retry 1/3: connection reset",
      });
      engine.onBridgeEvent({
        ...agyBase,
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 3,
        errorMessage: "auto retry 2/3: connection reset",
      });
      engine.onBridgeEvent({
        ...agyBase,
        type: "auto_retry_end",
        attempt: 2,
        success: false,
        finalError: "auto retry 2/3 final: connection reset",
      });
      // Escalated snapshots must not push the counter over the threshold.
      engine.onBridgeEvent({
        ...agyBase,
        type: "worker_error_escalated",
        escalated: true,
        errorMessage: "escalated snapshot",
      });
      engine.onBridgeEvent({
        ...agyBase,
        type: "worker_error",
        escalated: true,
        errorMessage: "escalated snapshot",
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(escalations.length, 0, "auto_retry samples alone do not reach 3 retries");

      // The single terminal event with [retries=3/3] escalates once with sampled diagnostics.
      engine.onBridgeEvent({
        ...agyBase,
        type: "worker_error",
        errorMessage: "CLI exited 1: connection reset [retries=3/3]",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(escalations.length, 1);
      const payload = escalations[0]!.payload as {
        diagnostic: Record<string, unknown>;
        allowNonDeferred?: boolean;
      };
      assert.equal(payload.allowNonDeferred, true);
      const samples = payload.diagnostic.stderrSamples as string[];
      assert.ok(
        samples.some((line) => line.startsWith("auto_retry_start:")),
        "auto_retry_start samples must be part of the diagnostic summary",
      );
      assert.ok(samples.some((line) => line.startsWith("auto_retry_end:")));
      assert.ok(samples.some((line) => line.includes("[retries=3/3]")));
      assert.equal(delivered.length, 0, "no advisory/direct-steer is ever sent to agy-cli");
    } finally {
      engine.dispose();
    }
  });
});

test("M95-COOLDOWN: applyOverridesToPolicy preserves strategy constructor options", async () => {
  await withIsolatedEnv(async () => {
    const strategy = createTestStrategy({
      now: () => 12_345,
      cooldownMs: 123_456,
      maxRetries: 3,
      retryDelaysMs: [11, 22, 33],
      freeQuotaMaxRetries: 2,
      freeQuotaRetryDelayMs: 777,
      defaultThinkingLevel: "low",
    });
    const policy = buildTestPolicy({ profileDir: POLICY_DIR, modelStrategy: strategy });
    const overridden = applyOverridesToPolicy(policy, [
      {
        id: "softRejectTokenThreshold",
        kind: "softRejectTokenThreshold",
        value: 15,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
    ]);
    const rebuilt = overridden.modelStrategy as DelegationModelStrategy;
    assert.notEqual(rebuilt, strategy);
    const options = rebuilt.exportConstructorOptions();
    assert.equal(options.cooldownMs, 123_456);
    assert.equal(options.maxRetries, 3);
    assert.deepEqual(options.retryDelaysMs, [11, 22, 33]);
    assert.equal(options.freeQuotaMaxRetries, 2);
    assert.equal(options.freeQuotaRetryDelayMs, 777);
    assert.equal(options.defaultThinkingLevel, "low");
    assert.equal(options.now?.(), 12_345);
  });
});

test("M95-OVERRIDES: ctimeMs is part of the stat signature and RMW mutations keep concurrent entries", async () => {
  await withIsolatedEnv(async ({ root }) => {
    const NOW = 1_700_000_000_000;
    const persistentRoot = join(root, "persistent");
    const stateDir = join(root, "group-a", "daemon-state");
    const empty = readLayeredOverridesSignature({ stateDir, persistentRoot });
    assert.equal(empty, "0:0:0:0|0:0:0:0", "missing files yield an all-zero four-field signature");

    const l0 = new DaemonL0Control({ stateDir, persistentRoot, now: () => NOW });
    l0.setPriority("orchestrator", ["Local/M1"], 600_000, "local");
    const signature = readLayeredOverridesSignature({ stateDir, persistentRoot });
    const localPart = signature.split("|")[0]!.split(":");
    assert.equal(localPart.length, 4, "exists:mtimeMs:ctimeMs:size");
    assert.equal(localPart[0], "1");
    assert.ok(Number(localPart[2]) > 0, "ctimeMs must be recorded in the signature");

    // External edit on disk between two L0 mutations must survive: mutateOverrides re-reads
    // the file inside the lock instead of trusting the stat cache.
    const localFile = join(stateDir, LOCAL_POLICY_OVERRIDES_FILE);
    const parsed = JSON.parse(readFileSync(localFile, "utf8")) as {
      overrides: Array<Record<string, unknown>>;
    };
    parsed.overrides.push({
      id: "blacklist:External/Black",
      kind: "blacklist",
      value: "External/Black",
      createdAt: NOW,
      expiresAt: NOW + 600_000,
    });
    writeFileSync(localFile, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    l0.setPreferredModel("worker", "Local/Preferred", 600_000, "local");
    const ids = l0.readOverrides("local").map((entry) => entry.id);
    assert.ok(ids.includes("blacklist:External/Black"), "external entry must survive the RMW");
    assert.ok(ids.includes("priority:orchestrator"), "earlier local entry must survive the RMW");
    assert.ok(ids.includes("preferredModel:worker"));
    assert.equal(existsSync(`${localFile}.lock`), false, "lock is always released");
  });
});

test("M95-ERROR-ROUTING: createDaemonBridgeHook passes eventType/escalated so the observer never double counts", async () => {
  await withIsolatedEnv(async ({ stateDir }) => {
    const patrols: Array<{ reason: string; errors: number }> = [];
    const observer = new DaemonBridgeObserver({
      stateDir,
      now: () => 1_000,
      errorSpike: 2,
      callThreshold: 999,
      cycle: 999,
      idleMs: 999_999,
      onPatrol: (stats) => patrols.push({ reason: stats.reason, errors: stats.errors }),
    });
    const hook = createDaemonBridgeHook(observer);
    // One genuine worker error (counts exactly once).
    hook({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502",
      at: 1_000,
    });
    // Escalated snapshots in every shape the bridge can emit through the hook boundary.
    hook({
      type: "worker_error_escalated",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502",
      escalated: true,
      at: 1_000,
    });
    hook({
      type: "bridge_event",
      eventType: "error_escalation",
      escalated: true,
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502",
      at: 1_000,
    });
    hook({
      type: "bridge_event",
      eventType: "error_routing_context",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502",
      at: 1_000,
    });
    // Legacy shape: worker_error with escalated:true is equally ignored.
    hook({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 502",
      escalated: true,
      at: 1_000,
    });
    assert.equal(patrols.length, 0, "escalated snapshots must not trip error_spike through the hook");

    // A second genuine error reaches errorSpike=2 exactly once.
    hook({
      type: "worker_error",
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      errorMessage: "HTTP 503",
      at: 1_000,
    });
    assert.equal(patrols.length, 1);
    assert.equal(patrols[0]!.reason, "error_spike");
    assert.equal(patrols[0]!.errors, 2, "observer.errors must not be double counted via the hook");

    const metricsFile = join(stateDir, "metrics.jsonl");
    const rows = readFileSync(metricsFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const types = rows.map((row) => String(row.type));
    assert.equal(
      types.includes("bridge_worker_error_escalated"),
      false,
      "escalated snapshots must never reach metrics.jsonl",
    );
    assert.equal(
      types.includes("bridge_bridge_event"),
      false,
      "generic bridge_event error channels must be skipped before metrics",
    );
    assert.equal(
      types.filter((type) => type === "bridge_worker_error").length,
      2,
      "only genuine worker_error rows are recorded",
    );
  });
});
