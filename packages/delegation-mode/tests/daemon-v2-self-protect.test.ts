import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, DAEMON_SELF_PROTECT_MODEL, DAEMON_SELF_PROTECT_THINKING, DEFAULT_DAEMON_SELF_SWITCH_THRESHOLD, getOrCreateBridgeSpiRegistry, type BridgeHost, type ModePolicy} from "../src/index.ts";
import {createDaemonBridgeHook, DaemonBridgeObserver, DEFAULT_CONTEXT_HIGH_WATER, DEFAULT_PATROL_CALL_THRESHOLD, evaluateDaemonSelfProtection, formatErrorExcerpt, formatPatrolDigest, wireDaemonRuntime, type PatrolStats} from "../src/daemon-runtime.ts";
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
const T = 1_700_500_000_000;

interface AdvisoryCall {
  target: string;
  message: string;
  options?: { urgent?: boolean };
}
interface SwitchCall {
  target: string;
  model: string;
  options?: { thinkingLevel?: string; reason?: string };
}

/** Save/restore the global SPI registry so duck-typing tests never leak state. */
function withCleanRegistry<T>(fn: () => T): T {
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    return fn();
  } finally {
    if (saved === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = saved;
  }
}

async function withCleanRegistryAsync<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = saved;
  }
}

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "daemon-v2-self-protect-"));
}

function readWireMetrics(root: string): Array<Record<string, unknown>> {
  const file = join(root, "state/metrics.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// 1. Constants and backward compatibility
// ---------------------------------------------------------------------------
test("V2-CONST: option-3a constants exported; daemon chain and leaf 350k high-water unchanged", () => {
  assert.equal(DEFAULT_DAEMON_SELF_SWITCH_THRESHOLD, 220_000);
  assert.equal(DAEMON_SELF_PROTECT_MODEL, "");
  assert.equal(DAEMON_SELF_PROTECT_THINKING, "high");
  assert.equal(DEFAULT_CONTEXT_HIGH_WATER, 350_000);
  assert.deepEqual([...TEST_DAEMON_CHAIN], [
    "example-provider/orch-tertiary",
    "example-provider/fast-free",
    "example-provider/paid-fallback",
  ]);
});

// ---------------------------------------------------------------------------
// 2. createDaemonBridgeHook: real field passthrough (the hardcoded-0 break)
// ---------------------------------------------------------------------------
test("V2-HOOK: real toolCallCount passes through and triggers call_threshold patrol", () => {
  const root = tempRoot();
  try {
    let patrols = 0;
    let reason = "";
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onPatrol: (stats) => {
        patrols += 1;
        reason = stats.reason;
      },
    });
    const hook = createDaemonBridgeHook(observer);
    hook({
      type: "settled",
      worker: "orch-main",
      at: T,
      backend: "pi-rpc",
      profile: "orchestrator",
      toolCallCount: DEFAULT_PATROL_CALL_THRESHOLD,
    });
    assert.equal(patrols, 1, "a real 100-call increment must fire call_threshold (not hardcoded 0)");
    assert.equal(reason, "call_threshold");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2-HOOK: negative/NaN toolCallCount coerces to 0 and does not falsely patrol", () => {
  const root = tempRoot();
  try {
    let patrols = 0;
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onPatrol: () => {
        patrols += 1;
      },
    });
    const hook = createDaemonBridgeHook(observer);
    hook({
      type: "settled",
      worker: "w",
      at: T,
      backend: "pi-rpc",
      toolCallCount: Number.NaN,
    });
    assert.equal(
      observer.readMetrics().some((e) => e.type === "bridge_settled" && e.toolCallCount === 0),
      true,
    );
    hook({
      type: "settled",
      worker: "w",
      at: T,
      backend: "pi-rpc",
      toolCallCount: -12,
    });
    assert.equal(
      observer.readMetrics().filter((e) => e.type === "bridge_settled" && e.toolCallCount === 0).length,
      2,
    );
    assert.equal(patrols, 0, "invalid counters must not fire a patrol");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2-HOOK: worker/model/contextTokens/errorPreview/alias/degeneration/outputTokens/at all forwarded", () => {
  const root = tempRoot();
  try {
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", rootDir: root, now: () => T });
    const hook = createDaemonBridgeHook(observer);
    hook({
      type: "tool_end",
      worker: "leaf-a",
      at: T + 7,
      backend: "pi-rpc",
      profile: "worker",
      model: "example-provider/paid-fallback",
      toolCallCount: 3,
      turnOutputTokens: 42,
      contextTokens: 120_000,
      errorMessage: "HTTP 502",
      recentToolSummary: "read daemon-runtime.ts",
      recentErrorSnippet: "legacy snippet",
      degenerationDetected: true,
      degenerationReason: "amnesia greeting",
    });
    const recorded = observer.readMetrics().find((e) => e.type === "bridge_tool_end");
    assert.ok(recorded);
    assert.equal(recorded!.worker, "leaf-a");
    assert.equal(recorded!.model, "example-provider/paid-fallback");
    assert.equal(recorded!.contextTokens, 120_000);
    assert.equal(recorded!.error, "HTTP 502");
    assert.equal(recorded!.recentToolSummary, "read daemon-runtime.ts");
    assert.equal(recorded!.recentErrorPreview, "legacy snippet", "legacy alias must be accepted");
    assert.equal(recorded!.degenerationDetected, true);
    assert.equal(recorded!.degenerationReason, "amnesia greeting");
    assert.equal(recorded!.outputTokens, 42);
    assert.equal(recorded!.at, T + 7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2-HOOK: canonical recentErrorPreview wins over the legacy alias; agy-cli stays exempt", () => {
  const root = tempRoot();
  try {
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", rootDir: root, now: () => T });
    const hook = createDaemonBridgeHook(observer);
    hook({
      type: "error",
      worker: "leaf-b",
      at: T,
      backend: "pi-rpc",
      profile: "worker",
      recentErrorPreview: "canonical preview",
      recentErrorSnippet: "legacy alias",
      toolCallCount: 1,
    });
    const recorded = observer.readMetrics().find((e) => e.type === "bridge_error");
    assert.equal(recorded!.recentErrorPreview, "canonical preview");

    hook({
      type: "settled",
      worker: "agy-leaf",
      at: T,
      backend: "agy-cli",
      profile: "worker",
      toolCallCount: 999,
      contextTokens: 900_000,
      degenerationDetected: true,
    });
    assert.equal(observer.readMetrics().filter((e) => String(e.type).startsWith("bridge_")).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Compact incremental digest formatter
// ---------------------------------------------------------------------------
test("V2-DIGEST: formatErrorExcerpt keeps first + last lines and hard-caps the output", () => {
  assert.equal(formatErrorExcerpt(undefined), "");
  assert.equal(formatErrorExcerpt("single error line"), "single error line");
  const multi = formatErrorExcerpt("FIRST upstream failure\nnoise in the middle\nLAST gateway 503", 120);
  assert.match(multi, /FIRST upstream failure/);
  assert.match(multi, /LAST gateway 503/);
  assert.match(multi, /共3行/);
  assert.equal(multi.length <= 130, true, "excerpt must be tightly capped");
  const long = formatErrorExcerpt(`HEAD${"x".repeat(300)}\nTAIL${"y".repeat(300)}`, 80);
  assert.match(long, /^HEAD/);
  assert.match(long, /y+$/);
  assert.equal(long.length <= 90, true);
});

test("V2-DIGEST: compact digest carries reason/workers/tool deltas/error excerpt/ctx over-limit", () => {
  const base: PatrolStats = {
    events: 51,
    toolCalls: 100,
    errors: 2,
    contextTokens: 360_000,
    reason: "call_threshold",
    workers: ["orch", "leaf"],
    toolDeltas: { orch: 40, leaf: 60 },
    peakByWorker: { orch: 120_000, leaf: 360_000 },
    overLimitWorkers: ["leaf"],
    recentToolSummary: "read worker.md then ran tests",
    recentErrorPreview: "FIRST gateway 502\nLAST gateway 503",
    digest: "",
    summary: "",
  };
  const digest = formatPatrolDigest(base);
  assert.match(digest, /\[L1增量摘要\]/);
  assert.match(digest, /触发=call_threshold/);
  assert.match(digest, /工具增量=100/);
  assert.match(digest, /workers=orch,leaf/);
  assert.match(digest, /orch\+40/);
  assert.match(digest, /leaf\+60/);
  assert.match(digest, /越线=leaf=360000/);
  assert.match(digest, /最近工具=/);
  assert.match(digest, /新增异常=.*FIRST gateway 502.*LAST gateway 503/);
  assert.equal(digest.includes("\n"), false, "digest must be a single compact line");
});

test("V2-DIGEST: observer attaches digest/summary and l1_patrol telemetry to onPatrol", () => {
  const root = tempRoot();
  try {
    let captured: PatrolStats | undefined;
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onPatrol: (stats) => {
        captured = stats;
      },
    });
    const hook = createDaemonBridgeHook(observer);
    hook({
      type: "error",
      worker: "leaf",
      at: T,
      backend: "pi-rpc",
      profile: "worker",
      toolCallCount: 2,
      contextTokens: 355_000,
      recentToolSummary: "editing daemon-runtime.ts",
      recentErrorPreview: "FIRST 502\nLAST 503",
    });
    hook({
      type: "error",
      worker: "leaf",
      at: T,
      backend: "pi-rpc",
      profile: "worker",
      error: "HTTP 503",
    });
    assert.ok(captured);
    assert.equal(captured!.reason, "context_high_water");
    assert.match(captured!.digest, /\[L1增量摘要\]/);
    assert.match(captured!.digest, /leaf\+2/);
    assert.match(captured!.summary, /触发=context_high_water/);
    const patrol = observer.readMetrics().find((e) => e.type === "l1_patrol");
    assert.ok(patrol);
    assert.equal(patrol!.digest, captured!.digest);
    assert.deepEqual(patrol!.overLimitWorkers, ["leaf"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Pure option-3a self-protection decision
// ---------------------------------------------------------------------------
test("V2-PURE: 220k hard switch only; below threshold stays silent (obsolete 160k warning branch removed)", () => {
  const base = { profile: "daemon", backend: "pi-rpc" } as const;
  assert.deepEqual(evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", ...base, contextTokens: 159_999 }), {
    action: "none",
    reason: "below_switch_threshold",
  });
  assert.deepEqual(evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", ...base, contextTokens: 165_000, now: T }), {
    action: "none",
    reason: "below_switch_threshold",
  });
  assert.deepEqual(evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", ...base, contextTokens: 219_999, now: T }), {
    action: "none",
    reason: "below_switch_threshold",
  });

  const hard = evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", ...base, contextTokens: 220_000 });
  assert.deepEqual(hard, {
    action: "switch_model",
    reason: "switch_threshold_exceeded",
    contextTokens: 220_000,
    model: "example-provider/fast-free",
    thinkingLevel: "high",
  });
});

test("V2-PURE: degeneration switches at once regardless of context level", () => {
  const base = { profile: "daemon", backend: "pi-rpc" } as const;
  const flagged = evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
    ...base,
    contextTokens: 100_000,
    degenerationDetected: true,
  });
  assert.equal(flagged.action, "switch_model");
  assert.equal(flagged.reason, "degeneration_detected");

  const marked = evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
    ...base,
    contextTokens: 100_000,
    degenerationReason: "失忆寒暄 amnesia",
  });
  assert.equal(marked.action, "switch_model");
  assert.equal(marked.reason, "degeneration_reason_marker");
});

test("V2-PURE: agy-cli and every business profile are exempt; thresholds are configurable", () => {
  assert.deepEqual(
    evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", profile: "daemon", backend: "agy-cli", contextTokens: 900_000 }),
    { action: "none", reason: "agy-cli_trust_exemption" },
  );
  for (const profile of ["worker", "read-only", "orchestrator", "proxy", undefined]) {
    assert.deepEqual(
      evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", profile, backend: "pi-rpc", contextTokens: 900_000 }),
      { action: "none", reason: "profile_not_daemon" },
      `${profile} must not inherit daemon self-protection`,
    );
  }
  const custom = evaluateDaemonSelfProtection({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
    profile: "daemon",
    backend: "pi-rpc",
    contextTokens: 120_000,
    switchThreshold: 110_000,
  });
  assert.equal(custom.action, "switch_model");
  assert.equal(custom.reason, "switch_threshold_exceeded");
});

// ---------------------------------------------------------------------------
// 5. Observer-level self-protection delivery + metrics
// ---------------------------------------------------------------------------
test("V2-OBSERVER: 165k emits no self-compaction warning anymore; 220k switches once with advisory", () => {
  const root = tempRoot();
  try {
    const advisories: string[] = [];
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onAdvisory: (message) => advisories.push(message),
    });
    const decision = observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 165_000,
      toolCallCount: 0,
    });
    assert.notEqual(decision.reason, "context_high_water", "165k must not hijack the leaf 350k patrol");
    assert.deepEqual(advisories, [], "obsolete 160k [SELF_COMPACT_REQUIRED] warning must be gone");
    assert.equal(
      observer.readMetrics().some((e) => e.type === "daemon_self_switch"),
      false,
    );

    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 225_000,
      toolCallCount: 0,
    });
    assert.equal(advisories.length, 1);
    assert.match(advisories[0]!, /\[DAEMON_SELF_SWITCH\]/);
    assert.match(advisories[0]!, /example-provider\/fast-free/);
    assert.equal(
      observer.readMetrics().some((e) => e.type === "daemon_self_switch"),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2-OBSERVER: 220k switches to fast-free/high via injected callback + advisory", () => {
  const root = tempRoot();
  try {
    const advisories: string[] = [];
    const switches: Array<{ model: string; thinkingLevel: string }> = [];
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onAdvisory: (message) => advisories.push(message),
      onDaemonModelSwitch: (d) => {
        if (d.action === "switch_model") {
          switches.push({ model: d.model, thinkingLevel: d.thinkingLevel });
        }
      },
    });
    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 225_000,
    });
    assert.equal(switches.length, 1);
    assert.equal(switches[0]!.model, "example-provider/fast-free");
    assert.equal(switches[0]!.thinkingLevel, "high");
    assert.match(advisories[0]!, /example-provider\/fast-free/);
    assert.match(advisories[0]!, /thinkingLevel=high/);
    // One switch per observer instance: no repeated alarm flood.
    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 230_000,
    });
    assert.equal(switches.length, 1);
    const switchMetric = observer.readMetrics().find((e) => e.type === "daemon_self_switch");
    assert.equal(switchMetric!.model, "example-provider/fast-free");
    assert.equal(switchMetric!.thinkingLevel, "high");
    assert.equal(switchMetric!.reason, "switch_threshold_exceeded");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2-OBSERVER: below 220k stays silent over time; degeneration still switches at once", () => {
  const root = tempRoot();
  try {
    const switches: string[] = [];
    const advisories: string[] = [];
    let clock = T;
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => clock,
      onAdvisory: (message) => advisories.push(message),
      onDaemonModelSwitch: (d) => {
        if (d.action === "switch_model") switches.push(d.reason);
      },
    });
    const emit = (contextTokens: number, extra: Record<string, unknown> = {}) =>
      observer.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "daemon",
        worker: "daemon",
        toolCallCount: 0,
        contextTokens,
        ...extra,
      });

    emit(165_000);
    assert.equal(advisories.length, 0, "below 220k must not warn");
    clock = T + 60_000;
    emit(180_000);
    assert.deepEqual(switches, [], "below 220k never switches regardless of elapsed time");
    assert.equal(advisories.length, 0);

    clock = T + 61_000;
    emit(220_000);
    assert.deepEqual(switches, ["switch_threshold_exceeded"]);
    assert.equal(advisories.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const root2 = tempRoot();
  try {
    const switches: string[] = [];
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root2,
      now: () => T,
      onDaemonModelSwitch: (d) => {
        if (d.action === "switch_model") switches.push(d.reason);
      },
    });
    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 100_000,
      degenerationDetected: true,
    });
    assert.deepEqual(switches, ["degeneration_detected"], "explicit degeneration is immediate");
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }
});

test("V2-OBSERVER: 350k leaf patrol and 220k daemon self-protection never misfire into each other", () => {
  const root = tempRoot();
  try {
    let leafPatrol = 0;
    let daemonWarnings = 0;
    const leaf = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high", rootDir: root, now: () => T, onPatrol: () => leafPatrol += 1 });
    const daemon = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      onAdvisory: () => daemonWarnings += 1,
    });
    assert.equal(
      leaf.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "worker",
        worker: "leaf",
        contextTokens: 350_000,
      }).reason,
      "context_high_water",
    );
    assert.equal(leafPatrol, 1);
    assert.equal(daemonWarnings, 0, "a business worker at 350k must not trigger daemon self-protection");

    assert.notEqual(
      daemon.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "daemon",
        worker: "daemon",
        contextTokens: 225_000,
      }).reason,
      "context_high_water",
    );
    assert.equal(daemonWarnings, 1);
    assert.equal(leafPatrol, 1, "daemon 225k must not trigger the leaf 350k patrol");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. wireDaemonRuntime: explicit injection + BridgeHost duck typing
// ---------------------------------------------------------------------------
test("V2-WIRE: mock BridgeHost.deliverAdvisory + switchWorkerModel are really invoked at 220k", () => {
  withCleanRegistry(() => {
    const root = tempRoot();
    const registry = getOrCreateBridgeSpiRegistry();
    const advisoryCalls: AdvisoryCall[] = [];
    const switchCalls: SwitchCall[] = [];
    const host: BridgeHost & {
      deliverAdvisory: (t: string, m: string, o?: { urgent?: boolean }) => void;
      switchWorkerModel: (t: string, m: string, o?: { thinkingLevel?: string; reason?: string }) => Promise<unknown>;
    } = {
      mountPolicy: () => {},
      dispose: () => {},
      deliverAdvisory: (target, message, options) =>
        advisoryCalls.push({ target: target ?? "", message: message ?? "", options }) as unknown as Promise<unknown>,
      switchWorkerModel: (target, model, options) => {
        switchCalls.push({ target: target ?? "", model: model ?? "", options });
        return Promise.resolve({ ok: true });
      },
    };
    registry.registerBridgeHost(host);
    const policy = buildTestPolicy({ profileDir: POLICY_DIR });
    let clock = T;
    wireDaemonRuntime(policy, { rootDir: root, now: () => clock });
    const hook = policy.onBridgeEvent!;

    hook({
      type: "settled",
      worker: "daemon",
      at: T,
      backend: "pi-rpc",
      profile: "daemon",
      toolCallCount: 1,
      contextTokens: 165_000,
    } as never);
    assert.equal(advisoryCalls.length, 0, "obsolete 160k warning must not fire");
    assert.equal(switchCalls.length, 0, "165k must not switch");

    // 220k hard line switches in place immediately.
    clock = T + 1;
    hook({
      type: "settled",
      worker: "daemon",
      at: T + 1,
      backend: "pi-rpc",
      profile: "daemon",
      toolCallCount: 1,
      contextTokens: 225_000,
    } as never);
    assert.equal(switchCalls.length, 1, "220k hard line must switch immediately");
    assert.equal(switchCalls[0]!.target, "daemon");
    assert.equal(switchCalls[0]!.model, "example-provider/fast-free");
    assert.equal(switchCalls[0]!.options?.thinkingLevel, "high");
    assert.equal(switchCalls[0]!.options?.reason, "switch_threshold_exceeded");
    assert.equal(advisoryCalls.length, 1);
    assert.match(advisoryCalls[0]!.message, /\[DAEMON_SELF_SWITCH\]/);
    assert.match(advisoryCalls[0]!.message, /example-provider\/fast-free/);
    assert.equal(advisoryCalls[0]!.target, "daemon");
    assert.equal(advisoryCalls[0]!.options?.urgent, true);

    // One switch per observer instance: no repeated alarm flood.
    clock = T + 2;
    hook({
      type: "settled",
      worker: "daemon",
      at: T + 2,
      backend: "pi-rpc",
      profile: "daemon",
      toolCallCount: 1,
      contextTokens: 230_000,
    } as never);
    assert.equal(switchCalls.length, 1);
    assert.equal(advisoryCalls.length, 1);
    rmSync(root, { recursive: true, force: true });
  });
});

test("V2-WIRE: legacy duck signatures (advisorySteer / setWorkerModel) stay supported", () => {
  withCleanRegistry(() => {
    const root = tempRoot();
    const advisory: string[] = [];
    const switched: Array<{ target: string; model: string }> = [];
    getOrCreateBridgeSpiRegistry().registerBridgeHost({
      mountPolicy: () => {},
      dispose: () => {},
      advisorySteer: (message: string) => advisory.push(message),
      setWorkerModel: (target: string, opts: { model: string }) => switched.push({ target, model: opts.model }),
    } as BridgeHost);
    const policy = buildTestPolicy({ profileDir: POLICY_DIR });
    wireDaemonRuntime(policy, { rootDir: root, now: () => T });
    policy.onBridgeEvent!({
      type: "settled",
      worker: "daemon",
      at: T,
      backend: "pi-rpc",
      profile: "daemon",
      toolCallCount: 225_000 > 0 ? 1 : 0,
      contextTokens: 225_000,
    } as never);
    assert.equal(advisory.length, 1);
    assert.match(advisory[0]!, /example-provider\/fast-free/);
    assert.deepEqual(switched, [{ target: "daemon", model: "example-provider/fast-free" }]);
    rmSync(root, { recursive: true, force: true });
  });
});

test("V2-WIRE: explicit onAdvisory wins; no host mounted degrades to metrics without throwing", () => {
  withCleanRegistry(() => {
    const root = tempRoot();
    const explicit: string[] = [];
    const hostDelivered: string[] = [];
    getOrCreateBridgeSpiRegistry().registerBridgeHost({
      mountPolicy: () => {},
      dispose: () => {},
      deliverAdvisory: (_target: string, message: string) =>
        hostDelivered.push(message) as unknown as Promise<unknown>,
    } as BridgeHost);
    const policy = buildTestPolicy({ profileDir: POLICY_DIR });
    wireDaemonRuntime(policy, {
      rootDir: root,
      now: () => T,
      onAdvisory: (message) => explicit.push(message),
    });
    policy.onBridgeEvent!({
      type: "settled",
      worker: "daemon",
      at: T,
      backend: "pi-rpc",
      profile: "daemon",
      toolCallCount: 1,
      contextTokens: 225_000,
    } as never);
    assert.equal(explicit.length, 1);
    assert.equal(hostDelivered.length, 0, "explicit injection must take precedence");

    getOrCreateBridgeSpiRegistry().dispose();
    const lonePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
    wireDaemonRuntime(lonePolicy, { rootDir: root, now: () => T });
    assert.doesNotThrow(() =>
      lonePolicy.onBridgeEvent!({
        type: "settled",
        worker: "daemon",
        at: T,
        backend: "pi-rpc",
        profile: "daemon",
        contextTokens: 225_000,
      } as never),
    );
    assert.equal(typeof lonePolicy.onBridgeEvent, "function");
    rmSync(root, { recursive: true, force: true });
  });
});

test("V2-WIRE: non-destructive hooks, fresh state per policy, and no write on construction", () => {
  withCleanRegistry(() => {
    const rootA = tempRoot();
    const rootB = tempRoot();
    try {
      const existingSettle = () => "deliver" as const;
      const existingEvent = () => {};
      const policyA = buildTestPolicy({ profileDir: POLICY_DIR });
      policyA.modelStrategy!.evaluateTurnSettlement = existingSettle;
      policyA.onBridgeEvent = existingEvent;
      wireDaemonRuntime(policyA, { rootDir: rootA, now: () => T });
      assert.equal(policyA.modelStrategy!.evaluateTurnSettlement, existingSettle);
      assert.equal(policyA.onBridgeEvent, existingEvent);

      const alertsA: string[] = [];
      const alertsB: string[] = [];
      const policy1 = buildTestPolicy({ profileDir: POLICY_DIR });
      const policy2 = buildTestPolicy({ profileDir: POLICY_DIR });
      assert.equal(existsSync(join(rootA, "state/metrics.jsonl")), false);
      wireDaemonRuntime(policy1, { rootDir: rootA, now: () => T, onAdvisory: (m) => alertsA.push(m) });
      wireDaemonRuntime(policy2, { rootDir: rootB, now: () => T, onAdvisory: (m) => alertsB.push(m) });
      assert.equal(existsSync(join(rootA, "state/metrics.jsonl")), false, "construction must not write");
      assert.equal(existsSync(join(rootB, "state/metrics.jsonl")), false);

      policy1.onBridgeEvent!({
        type: "settled",
        worker: "daemon",
        at: T,
        backend: "pi-rpc",
        profile: "daemon",
        contextTokens: 225_000,
      } as never);
      assert.equal(alertsA.length, 1);
      assert.equal(alertsB.length, 0, "policy-1 events must not leak into policy-2 state");
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 6b. P0 linkage: named daemon worker + agy-cli exemption; BridgeHost semantic failures
// ---------------------------------------------------------------------------
test("V2-P0: non-default named daemon worker hits self-protection; agy-cli stays exempt", () => {
  const root = tempRoot();
  try {
    const advisories: string[] = [];
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => T,
      targetDaemonWorker: "daemon-alpha",
      onAdvisory: (message) => advisories.push(message),
    });
    // A business profile on a worker matching targetDaemonWorker still routes to daemon self-protection.
    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "worker",
      worker: "daemon-alpha",
      contextTokens: 225_000,
    });
    assert.equal(advisories.length, 1);
    assert.match(advisories[0]!, /example-provider\/fast-free/);
    assert.ok(
      observer.readMetrics().some((e) => e.type === "daemon_self_switch"),
      "a named daemon worker must hit the self-switch path",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const root2 = tempRoot();
  try {
    const advisories: string[] = [];
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root2,
      now: () => T,
      onAdvisory: (message) => advisories.push(message),
    });
    const decision = observer.onBridgeEvent({
      type: "settled",
      backend: "agy-cli",
      profile: "daemon",
      worker: "daemon",
      contextTokens: 900_000,
    });
    assert.equal(decision.reason, "agy-cli_trust_exemption");
    assert.deepEqual(advisories, [], "agy-cli must not receive any self-protection advisory");
    assert.equal(observer.readMetrics().length, 0, "agy-cli must not even log bridge metrics");
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }
});

test("V2-WIRE: BridgeHost semantic resolve failures (ok:false / delivered:false) drop fallback metrics", async () => {
  for (const scenario of [
    {
      name: "ok:false",
      advisoryResult: { ok: false, reason: "offline" },
      switchResult: { ok: false, reason: "host_busy" },
      advisoryReason: "offline",
      switchReason: "host_busy",
    },
    {
      name: "delivered:false",
      advisoryResult: { delivered: false, reason: "no_target" },
      switchResult: {
        ok: true,
        result: { delivered: false, mode: "rejected", reason: "target_busy" },
      },
      advisoryReason: "no_target",
      switchReason: "target_busy",
    },
  ] as const) {
    await withCleanRegistryAsync(async () => {
      const root = tempRoot();
      try {
        getOrCreateBridgeSpiRegistry().registerBridgeHost({
          mountPolicy: () => {},
          dispose: () => {},
          deliverAdvisory: () => scenario.advisoryResult as unknown as Promise<unknown>,
          switchWorkerModel: () => Promise.resolve(scenario.switchResult),
        } as BridgeHost);
        const policy = buildTestPolicy({ profileDir: POLICY_DIR });
        wireDaemonRuntime(policy, { rootDir: root, now: () => T });
        policy.onBridgeEvent!({
          type: "settled",
          worker: "daemon",
          at: T,
          backend: "pi-rpc",
          profile: "daemon",
          toolCallCount: 1,
          contextTokens: 225_000,
        } as never);
        // BridgeHost.switchWorkerModel is Promise-based: let the semantic-failure microtask settle.
        await Promise.resolve();
        await Promise.resolve();
        const metrics = readWireMetrics(root);
        const advisoryFallback = metrics.find((e) => e.type === "advisory_steer_fallback");
        assert.ok(advisoryFallback, `${scenario.name}: ok:false/delivered:false must be recorded`);
        assert.equal(advisoryFallback!.reason, scenario.advisoryReason);
        assert.equal(advisoryFallback!.target, "daemon");
        const switchFallback = metrics.find((e) => e.type === "daemon_self_switch_fallback");
        assert.ok(switchFallback, `${scenario.name}: switch rejection must be recorded`);
        assert.equal(switchFallback!.reason, scenario.switchReason);
        assert.equal(switchFallback!.decisionReason, "switch_threshold_exceeded");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 7. Role prompts / README document the upgraded design
// ---------------------------------------------------------------------------
test("V2-DOCS: daemon/worker/proxy/README document pulse-v3 self-protection and funnel discipline", () => {
  const read = (name: string) => readFileSync(join(POLICY_DIR, name), "utf8");
  const daemonMd = read("daemon.md");
  assert.match(daemonMd, /220[_\s]*000|220k/i);
  assert.match(daemonMd, /example-provider\/fast-free/);
  assert.match(daemonMd, /thinkingLevel["']?\s*[:=]\s*"?high/);
  assert.match(daemonMd, /worker_history/);
  assert.match(daemonMd, /轻量增量异动摘要包|增量摘要/);
  assert.match(daemonMd, /tail\s*:\s*true/);
  assert.match(daemonMd, /entryId/);
  assert.match(daemonMd, /不.*盲拉全量|严禁盲拉全量/);
  assert.match(daemonMd, /agy-cli/);
  // v3: the obsolete 160k [SELF_COMPACT_REQUIRED] two-step self-compaction path is gone from daemon.md.
  assert.equal(/160[_\s]*000|160k/i.test(daemonMd), false, "daemon.md must not mention the obsolete 160k line");
  assert.equal(daemonMd.includes("[SELF_COMPACT_REQUIRED]"), false);
  assert.equal(/compact_prepare|compact_commit/.test(daemonMd), false, "daemon.md must not mention compact_prepare/compact_commit");
  // v3: pulse-v3 docs cover 2A traceless memory, pins, triggers and the 3A agy-cli boundary.
  assert.match(daemonMd, /daemon_memory_pin/);
  assert.match(daemonMd, /daemon_triggers/);
  assert.match(daemonMd, /\[Daemon Working Set\]/);
  assert.match(daemonMd, /\[Daemon Recent Pulse Ledger\]/);

  const workerMd = read("worker.md");
  for (const token of ["K=4", "[ANCHOR]", "[TASK-PROMPT]", "stubToolResults", "allowFullFold", "Working Memory", "Outline"]) {
    assert.ok(workerMd.includes(token), `worker.md must mention ${token}`);
  }

  for (const name of ["proxy.md", "README.md"]) {
    const doc = read(name);
    assert.match(doc, /220k|220[_\s]*000/i, `${name} must document the 220k line`);
    assert.match(doc, /daemonConfig\.selfProtectModel|fast-free/);
    assert.match(doc, /worker_history/);
    assert.match(doc, /entryId/);
    assert.equal(/160k|160[_\s]*000/i.test(doc), false, `${name} must not mention the obsolete 160k line`);
  }
});
