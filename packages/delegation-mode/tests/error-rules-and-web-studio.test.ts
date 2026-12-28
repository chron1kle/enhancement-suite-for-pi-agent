import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {applyErrorRuleOverride, DEFAULT_ERROR_HANDLING_CONFIG, extractHttpStatusCodes, isImplicitDegeneration, loadErrorHandlingLayers, mergeErrorHandlingLayers, resolveWebStudioPair, testErrorAgainstRules, validateSafeRegex,
} from "../src/error-rules.ts";
import {DelegationModelStrategy, normalizeLeafWebModel, isTransientUpstreamStreamError} from "../src/model-strategy.ts";
import {ProxyWebStudioGuard} from "../src/proxy-web-studio-guard.ts";
import {DaemonL0Control, daemonToolDefinitions} from "../src/daemon-tools.ts";
import delegationModePolicyExtension, { getOrCreateBridgeSpiRegistry } from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, TEST_WEB_TO_STUDIO_PAIRS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

const PI_RPC = "pi-rpc";
const quotaError = "HTTP 429 quota exceeded (free tier daily limit)";
const upstreamError = '502: {"message":"upstream bad gateway"}';
const unexpectedEof = "Error: read upstream stream: unexpected EOF";

function makeStrategy(options: ConstructorParameters<typeof DelegationModelStrategy>[0] = {}) {
  let clock = 1_700_000_000_000;
  return createTestStrategy({
    now: () => clock,
    cooldownMs: 480_000,
    errorHandling: { ...DEFAULT_ERROR_HANDLING_CONFIG, freeTierModels: ["example-provider/fast-free", "example-provider/k-free", "example-provider/heavy-free"], ...(options.errorHandling ?? {}) },
    ...options,
  });
}

test("error-rules: HTTP status extraction, safe regex validation, layer merge, rule overrides", () => {
  assert.deepEqual(extractHttpStatusCodes(upstreamError), [502]);
  assert.deepEqual(extractHttpStatusCodes("HTTP/1.1 503 Service Unavailable"), [503]);
  assert.deepEqual(extractHttpStatusCodes("Retry failed after 3 attempts: 502 Bad Gateway"), [502]);
  assert.deepEqual(extractHttpStatusCodes("latency 502ms, 404 tokens"), []);

  assert.equal(validateSafeRegex("thinking|reasoning").ok, true);
  assert.equal(validateSafeRegex("(.*)*").ok, false);
  assert.equal(validateSafeRegex("(?<=foo)bar").ok, false);
  assert.equal(validateSafeRegex("[unclosed").ok, false);

  const merged = mergeErrorHandlingLayers(
    DEFAULT_ERROR_HANDLING_CONFIG,
    { maxTotalAttemptsPerTurn: 8 },
    { maxTotalAttemptsPerTurn: 12 },
  );
  assert.equal(merged.maxTotalAttemptsPerTurn, 12);
  assert.equal(merged.disablePiNativeAutoRetry, true);

  const overridden = applyErrorRuleOverride(merged, {
    id: "upstream-5xx-progressive",
    delaysSec: [5, 10],
  });
  assert.deepEqual(
    testErrorAgainstRules(upstreamError, overridden)?.delaysSec,
    [5, 10],
  );

  const real502Quota = `502: {"message":"gateway stream error: code=4011 msg=We're sorry, your requests have exceeded the rate limit. Please wait and try again later.","type":"server_error","code":"internal_server_error"}`;
  assert.equal(
    testErrorAgainstRules(real502Quota, overridden)?.rule.id,
    "upstream-5xx-progressive",
  );
  assert.equal(
    testErrorAgainstRules("HTTP 401 unauthorized", overridden)?.rule.id,
    "fatal-auth-or-context-overflow",
  );
  assert.equal(
    testErrorAgainstRules("HTTP 400 thinking level xhigh not supported", overridden)?.rule.action,
    "downgrade_thinking",
  );
  assert.equal(testErrorAgainstRules("some random text", overridden)?.rule.id, "default-fallback");
});

test("error-rules: web/studio pairing and implicit degeneration detection", () => {
  assert.equal(
    resolveWebStudioPair("example-provider/orch-primary-web", TEST_WEB_TO_STUDIO_PAIRS),
    "example-provider/orch-primary-studio",
  );
  assert.equal(
    resolveWebStudioPair("example-provider/light-slot-studio", TEST_WEB_TO_STUDIO_PAIRS),
    "example-provider/example-cli-web",
  );
  assert.equal(
    resolveWebStudioPair("example-provider/alt-preview-web", TEST_WEB_TO_STUDIO_PAIRS),
    "example-provider/alt-preview-studio",
  );
  assert.equal(
    normalizeLeafWebModel("example-provider/orch-primary-web", "worker", TEST_WEB_TO_STUDIO_PAIRS),
    "example-provider/orch-primary-studio",
  );
  assert.equal(
    normalizeLeafWebModel("example-provider/orch-primary-web", "orchestrator", TEST_WEB_TO_STUDIO_PAIRS),
    "example-provider/orch-primary-web",
  );

  assert.equal(
    isImplicitDegeneration({
      text: "What would you like to work on today?",
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 9000,
      messageCount: 6,
      promptText: "[Task #T1] fix bug",
    }),
    true,
  );
  assert.equal(
    isImplicitDegeneration({
      text: "Applied the fix and verified tests.",
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 9000,
      messageCount: 6,
    }),
    false,
  );
});

test("5xx / unexpected EOF: 15/30/45s in-place retries, 4th returns undefined, transient exclusions", () => {
  const strategy = makeStrategy();
  for (const text of [
    upstreamError,
    "HTTP 502 Bad Gateway",
    "Bad Gateway",
    unexpectedEof,
    "Internal server error: EOF",
    "Retry failed after 3 attempts: 502 Bad Gateway",
    "Retry failed after 3 attempts: unexpected EOF",
    "host_call_failed: EOF",
    "Protected request network error",
    "HTTP 503 Service Unavailable",
    "HTTP 504 Gateway Timeout",
  ]) {
    assert.equal(isTransientUpstreamStreamError(text), true, `expected transient: ${text}`);
    assert.equal(strategy.resolveInPlaceRetryOnError(text, 1, "example-provider/fast-free", "worker", PI_RPC)?.delayMs, 15_000, text);
    assert.equal(strategy.resolveInPlaceRetryOnError(text, 2, "example-provider/fast-free", "worker", PI_RPC)?.delayMs, 30_000, text);
    assert.equal(strategy.resolveInPlaceRetryOnError(text, 3, "example-provider/fast-free", "worker", PI_RPC)?.delayMs, 45_000, text);
    assert.equal(strategy.resolveInPlaceRetryOnError(text, 4, "example-provider/fast-free", "worker", PI_RPC), undefined, text);
  }

  const real502Quota = `502: {"message":"gateway stream error: code=4011 msg=We're sorry, your requests have exceeded the rate limit. Please wait and try again later.","type":"server_error","code":"internal_server_error"}`;
  assert.equal(isTransientUpstreamStreamError(real502Quota), false); // Caught by HTTP status code, not stream pattern
  assert.equal(strategy.resolveInPlaceRetryOnError(real502Quota, 1, "example-provider/fast-free", "worker", PI_RPC)?.delayMs, 15_000);
  assert.equal(strategy.shouldSuppressAutoFallbackOnError(real502Quota, "example-provider/fast-free", { category: "UPSTREAM_5XX", retryable: true, message: real502Quota }, { backend: PI_RPC, profile: "worker" }), undefined);
  for (const local of [
    "fetch failed",
    "Error: ECONNRESET",
    "Error: ECONNREFUSED",
    "Error: ETIMEDOUT",
    "Error: EPIPE",
    "UND_ERR_SOCKET",
    "socket hang up",
    "terminated",
    "stream disconnected before completion",
    "ended without response",
    "The operation was aborted",
    "HTTP 401 unauthorized",
    "HTTP 403 forbidden",
    "HTTP 404 model not found",
    "context length exceeded",
  ]) {
    assert.equal(isTransientUpstreamStreamError(local), false, `expected exclusion: ${local}`);
    assert.equal(strategy.resolveInPlaceRetryOnError(local, 1, "example-provider/fast-free", "worker", PI_RPC), undefined, local);
  }
});

test("429 8s x 5: free-tier mutual backup first, paid halt only when both free models exhausted", () => {
  const strategy = makeStrategy();
  for (let attempt = 1; attempt <= 5; attempt++) {
    assert.equal(
      strategy.resolveInPlaceRetryOnError(quotaError, attempt, "example-provider/fast-free", "worker", PI_RPC)?.delayMs,
      8_000,
    );
  }
  assert.equal(
    strategy.resolveInPlaceRetryOnError(quotaError, 6, "example-provider/fast-free", "worker", PI_RPC),
    undefined,
  );

  const classified = { category: "RATE_LIMIT" as const, retryable: true, message: quotaError };
  // fast-free exhausted -> automatically backs up to healthy heavy-free.
  assert.equal(
    strategy.shouldSuppressAutoFallbackOnError(quotaError, "example-provider/fast-free", classified, {
      backend: PI_RPC,
      profile: "worker",
    }),
    undefined,
  );
  assert.equal(
    strategy.resolveModelOnErrorRule("example-provider/fast-free", quotaError, {
      backend: PI_RPC,
      profile: "worker",
    }).action,
    "free_tier_mutual_backup",
  );

  // Cool down the other two free models too (k-free first, then heavy-free);
  // only when all 3 free pool models are cooling do we halt before paid paid-fallback.
  assert.equal(
    strategy.resolveModelOnErrorRule("example-provider/fast-free", quotaError, { backend: PI_RPC, profile: "worker" }).model,
    "example-provider/k-free",
  );
  strategy.recordError("example-provider/k-free", classified, {
    backend: PI_RPC,
    profile: "worker",
  });
  assert.equal(
    strategy.shouldSuppressAutoFallbackOnError(quotaError, "example-provider/fast-free", classified, {
      backend: PI_RPC,
      profile: "worker",
    }),
    undefined,
    "heavy-free still healthy so mutual backup continues",
  );
  strategy.recordError("example-provider/heavy-free", classified, {
    backend: PI_RPC,
    profile: "worker",
  });
  const halt = strategy.shouldSuppressAutoFallbackOnError(
    quotaError,
    "example-provider/fast-free",
    classified,
    { backend: PI_RPC, profile: "worker" },
  );
  assert.equal(halt?.suppress, true);
  assert.equal(halt?.marker, "[QUOTA_EXHAUSTED_HALTED]");

  // Daemon keeps its paid paid-fallback exemption.
  assert.equal(
    strategy.shouldSuppressAutoFallbackOnError(quotaError, "example-provider/fast-free", classified, {
      backend: PI_RPC,
      profile: "daemon",
    }),
    undefined,
  );
});

test("strict three-layer chains: leaf free-first + -studio only; orchestrator -web dual fallback & progressive -studio hold; daemon unchanged", () => {
  const strategy = makeStrategy();
  assert.deepEqual([...strategy.getPriorityChain("worker")], [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
    "example-provider/paid-fallback",
  ]);
  assert.deepEqual([...strategy.getPriorityChain("orchestrator")], [
    "example-provider/orch-primary-web",
    "example-provider/k-free",
    "example-provider/example-cli-web",
    "example-provider/orch-secondary",
    "example-provider/orch-tertiary",
    "example-provider/heavy-free",
  ]);
  assert.deepEqual([...strategy.getPriorityChain("daemon")], [
    "example-provider/orch-tertiary",
    "example-provider/fast-free",
    "example-provider/paid-fallback",
  ]);
  for (const chain of ["worker", "read-only"]) {
    assert.ok(strategy.getPriorityChain(chain).every((m) => !m.endsWith("-web")));
  }

  // Hard gateway error -> chain fallback first slot k-free:max (not -studio).
  const hardClassified = { category: "UPSTREAM_5XX" as const, retryable: true, message: upstreamError };
  const ctx = { backend: PI_RPC, profile: "orchestrator" };
  const hard = strategy.recordError("example-provider/orch-primary-web", hardClassified, ctx);
  assert.equal(hard.fallbackModel, "example-provider/k-free");
  assert.equal(strategy.resolveDefaultThinkingLevel(hard.fallbackModel, "orchestrator", PI_RPC), "max");
  assert.equal(strategy.selectDefaultModel(undefined, "orchestrator", PI_RPC).model, "example-provider/k-free");

  // HTTP 200 implicit degeneration -> paired -studio progressive hold 300/600/900s.
  const classified = { category: "UPSTREAM_5XX" as const, retryable: true, message: "HTTP 200 implicit degeneration: empty greeting" };
  strategy.clearCooldown("example-provider/orch-primary-web");
  const first = strategy.recordError("example-provider/orch-primary-web", classified, ctx);
  assert.equal(first.fallbackModel, "example-provider/orch-primary-studio");
  assert.match(first.entry?.reason ?? "", /studio_hold_300s/);
  assert.equal(strategy.selectDefaultModel(undefined, "orchestrator", PI_RPC).model, "example-provider/orch-primary-studio");

  strategy.clearCooldown("example-provider/orch-primary-web");
  const second = strategy.recordError("example-provider/orch-primary-web", classified, ctx);
  assert.match(second.entry?.reason ?? "", /studio_hold_600s/);
  strategy.clearCooldown("example-provider/orch-primary-web");
  const third = strategy.recordError("example-provider/orch-primary-web", classified, ctx);
  assert.match(third.entry?.reason ?? "", /studio_hold_900s/);
});

test("ProxyWebStudioGuard: degeneration switches to paired -studio with progressive hold and returns to -web on expiry", async () => {
  const switches: string[] = [];
  const notices: string[] = [];
  let clock = 1_000_000;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, handler);
    },
    setModel: async (model: { provider: string; id: string }) => {
      switches.push(`${model.provider}/${model.id}`);
    },
  };
  const config = { ...DEFAULT_ERROR_HANDLING_CONFIG };
  const guard = new ProxyWebStudioGuard({
    pi: pi as any,
    getConfig: () => config,
    getPreferredWebModel: () => "example-provider/orch-primary-web",
    now: () => clock,
    notify: (message) => notices.push(message),
  });
  guard.register();

  const ctx = {
    model: "example-provider/orch-primary-web",
    isIdle: () => true,
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
    },
    getSystemPrompt: () => "[Task #T1] fix parser",
  };
  const event = {
    messages: [
      { role: "user", content: "[Task #T1] fix parser" },
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "What would you like to work on today?" }],
      },
    ],
    contextChars: 9_000,
    messageCount: 5,
  };

  assert.equal(await guard.onTurnComplete(event, ctx), true);
  assert.equal(switches.at(-1), "example-provider/orch-primary-studio");
  assert.equal(guard.holdRemainingMs, 300_000);
  assert.match(notices.at(-1) ?? "", /ui_notice.*-studio/);
  assert.equal(await guard.onBeforeAgentStart({}, ctx), false);

  clock += 300_000;
  assert.equal(await guard.onBeforeAgentStart({}, ctx), true);
  assert.equal(switches.at(-1), "example-provider/orch-primary-web");
  assert.equal(guard.recurrenceCount, 1);

  // Recurrence escalates hold 300 -> 600 -> 900s.
  await guard.onTurnComplete(event, ctx);
  assert.equal(guard.holdRemainingMs, 600_000);
  clock += 600_000;
  await guard.onBeforeAgentStart({}, ctx);
  await guard.onTurnComplete(event, ctx);
  assert.equal(guard.holdRemainingMs, 900_000);
});

test("ProxyWebStudioGuard P1-1: -studio degeneration never reverses to -web", async () => {
  const switches: string[] = [];
  let clock = 1_000_000;
  const config = {
    ...DEFAULT_ERROR_HANDLING_CONFIG,
    webToStudioPairs: { "example-provider/orch-primary-web": "example-provider/orch-primary-studio" },
  };
  const guard = new ProxyWebStudioGuard({
    pi: {
      on: () => undefined,
      setModel: async (model: any) => {
        switches.push(`${model.provider}/${model.id}`);
      },
    } as any,
    getConfig: () => config,
    getPreferredWebModel: () => "example-provider/orch-primary-web",
    now: () => clock,
  });
  const ctx = {
    model: "example-provider/orch-primary-studio",
    isIdle: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    getSystemPrompt: () => "[Task #T1] fix parser",
  };
  const event = {
    messages: [
      { role: "user", content: "[Task #T1] fix parser" },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hello! What would you like to work on today?" }] },
    ],
    contextChars: 9_000,
    messageCount: 5,
  };
  assert.equal(await guard.onTurnComplete(event, ctx), false);
  assert.deepEqual(switches, []);
  assert.equal(guard.isHolding, false);
  assert.equal(guard.recurrenceCount, 0);
});

test("ProxyWebStudioGuard P1-1: agent_end + turn_end concurrent events deduplicate to one -studio switch", async () => {
  const switches: string[] = [];
  let clock = 1_000_000;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const config = { ...DEFAULT_ERROR_HANDLING_CONFIG };
  const guard = new ProxyWebStudioGuard({
    pi: {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(event, handler);
      },
      setModel: async (model: any) => {
        // Yield so both lifecycle events can enter onTurnComplete before holdUntil is set.
        await new Promise((resolve) => setTimeout(resolve, 5));
        switches.push(`${model.provider}/${model.id}`);
      },
    } as any,
    getConfig: () => config,
    getPreferredWebModel: () => "example-provider/orch-primary-web",
    now: () => clock,
  });
  guard.register();
  const ctx = {
    model: "example-provider/orch-primary-web",
    isIdle: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    getSystemPrompt: () => "[Task #T1] fix parser",
  };
  const event = {
    messages: [
      { role: "user", content: "[Task #T1] fix parser" },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "What would you like to work on today?" }] },
    ],
    contextChars: 9_000,
    messageCount: 5,
  };
  const [a, b] = await Promise.all([
    guard.onTurnComplete(event, ctx),
    guard.onTurnComplete(event, ctx),
  ]);
  assert.equal(switches.length, 1, "double lifecycle event must trigger exactly one switch");
  assert.equal(switches[0], "example-provider/orch-primary-studio");
  assert.equal(a === true || b === true, true);
  assert.equal(a === true && b === true, false, "only one of the two events should win");
  assert.equal(guard.recurrenceCount, 1);
  assert.equal(guard.holdRemainingMs, 300_000);
  // Registered agent_end + turn_end handlers must also deduplicate via the same guard.
  handlers.get("agent_end")!(event, ctx);
  handlers.get("turn_end")!(event, ctx);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(switches.length, 1, "registered lifecycle handlers must not switch while holding");
});

test("mountFrontstageErrorHandlingGuard P1-2: watches daemon-aligned override paths and refreshes on session change", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-frontstage-overrides-"));
  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_")) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const host = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
    registerCommand: () => undefined,
    registerTool: () => undefined,
    ui: { notify: () => undefined },
    setModel: () => undefined,
  };
  try {
    copyFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "policy.config.json"),
      join(sandbox, "policy.config.json"),
    );
    process.env.PI_DELEGATION_PROFILE_DIR = sandbox;
    process.env.PI_DELEGATION_SESSIONS_DIR = join(sandbox, "sessions");
    process.env.PI_DELEGATION_SESSION_STATE_DIR = join(sandbox, "state-a");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delegationModePolicyExtension(host);
    const policy = getOrCreateBridgeSpiRegistry().getLatestPolicy();
    assert.ok(policy, "policy must be registered into the bridge SPI registry");
    const strategy = policy.modelStrategy as DelegationModelStrategy;
    assert.equal(strategy.getErrorHandlingConfig().progressiveHoldSec?.[0], 300);

    const fireBeforeAgentStart = () => {
      for (const handler of handlers.get("before_agent_start") ?? []) {
        handler({ systemPrompt: "base" }, {});
      }
    };

    // Global layer written by daemon_l0_control at <persistentRoot>/daemon/global-policy-overrides.json
    mkdirSync(join(sandbox, "daemon"), { recursive: true });
    writeFileSync(
      join(sandbox, "daemon", "global-policy-overrides.json"),
      JSON.stringify({ errorHandling: { progressiveHoldSec: [111, 222] } }),
    );
    fireBeforeAgentStart();
    assert.equal(strategy.getErrorHandlingConfig().progressiveHoldSec?.[0], 111);

    // Local layer at <sessionStateDir>/policy-overrides.json
    mkdirSync(join(sandbox, "state-a"), { recursive: true });
    writeFileSync(
      join(sandbox, "state-a", "policy-overrides.json"),
      JSON.stringify({ overrides: [{ kind: "errorHandling", value: { progressiveHoldSec: [444] } }] }),
    );
    fireBeforeAgentStart();
    assert.equal(strategy.getErrorHandlingConfig().progressiveHoldSec?.[0], 444);

    // Session switch moves the watched local path to <sessionGroupDir>/daemon-state
    const groupB = join(sandbox, "group-b");
    mkdirSync(join(groupB, "daemon-state"), { recursive: true });
    policy.onSessionChanged?.({
      reason: "session_start",
      rootSessionId: "sess-b",
      sessionGroupDir: groupB,
      persistentRoot: sandbox,
    });
    writeFileSync(
      join(groupB, "daemon-state", "policy-overrides.json"),
      JSON.stringify({ errorHandling: { progressiveHoldSec: [777] } }),
    );
    fireBeforeAgentStart();
    assert.equal(strategy.getErrorHandlingConfig().progressiveHoldSec?.[0], 777);
  } finally {
    getOrCreateBridgeSpiRegistry().dispose();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_")) delete process.env[key];
    }
    for (const [key, value] of savedEnv) {
      if (value !== undefined) process.env[key] = value;
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("daemon_l0_control set_error_rule / reset_error_rule and get_overrides errorHandling with 8 daemon tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-error-rules-l0-"));
  const localPath = join(dir, "policy-overrides.json");
  const globalPath = join(dir, "global-policy-overrides.json");
  try {
    const l0 = new DaemonL0Control({
      stateDir: dir,
      rootDir: dir,
      globalDir: dir,
      now: () => Date.now(),
    } as ConstructorParameters<typeof DaemonL0Control>[0]);
    const defs = daemonToolDefinitions({
      daemon_l0_control: l0,
      daemon_meta_memory: {} as never,
    }) as Array<{
      name: string;
      parameters: { properties: { action: { enum: string[] } } };
      execute: (id: string, raw: unknown) => Promise<{ details: Record<string, unknown> }>;
    }>;
    const l0Def = defs.find((d) => d.name === "daemon_l0_control")!;
    assert.ok(l0Def.parameters.properties.action.enum.includes("set_error_rule"));
    assert.ok(l0Def.parameters.properties.action.enum.includes("reset_error_rule"));

    const set = await l0Def.execute("r1", {
      action: "set_error_rule",
      ruleId: "upstream-5xx-progressive",
      rule: { delaysSec: [3, 6] },
      scope: "local",
    });
    assert.equal(set.details.ok !== false, true, JSON.stringify(set.details));
    const eh = set.details.errorHandling as { rules?: Array<{ id: string; delaysSec?: number[] }> };
    assert.deepEqual(
      eh.rules?.find((r) => r.id === "upstream-5xx-progressive")?.delaysSec,
      [3, 6],
    );

    const get = await l0Def.execute("r2", { action: "get_overrides", scope: "local" });
    assert.ok(get.details.errorHandling, "get_overrides must expose errorHandling");

    const reset = await l0Def.execute("r3", {
      action: "reset_error_rule",
      ruleId: "upstream-5xx-progressive",
      scope: "local",
    });
    assert.equal(reset.details.removed, true);
    const resetEh = reset.details.errorHandling as { rules?: Array<{ id: string; delaysSec?: number[] }> };
    assert.deepEqual(
      resetEh.rules?.find((r) => r.id === "upstream-5xx-progressive")?.delaysSec,
      [15, 30, 45],
    );
    assert.ok(!localPath.includes("..") && !globalPath.includes(".."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hot override: statSync mtime/size refresh merges global+local without resetting cooldowns", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-error-rules-hot-"));
  const globalPath = join(dir, "global-policy-overrides.json");
  const localPath = join(dir, "local-policy-overrides.json");
  try {
    writeFileSync(globalPath, JSON.stringify({ errorHandling: { maxTotalAttemptsPerTurn: 18 } }));
    const first = loadErrorHandlingLayers({ globalPath, localPath });
    assert.equal(first.config.maxTotalAttemptsPerTurn, 18);
    assert.equal(first.changed, true);

    const unchanged = loadErrorHandlingLayers({ globalPath, localPath, lastSignature: first.signature });
    assert.equal(unchanged.changed, false);

    writeFileSync(localPath, JSON.stringify({
      errorHandling: {
        rules: [{ id: "upstream-5xx-progressive", delaysSec: [1, 2, 3] }],
      },
    }));
    const strategy = makeStrategy({ errorHandling: first.config });
    strategy.recordError(
      "example-provider/fast-free",
      { category: "UPSTREAM_5XX", retryable: true, message: upstreamError },
      { backend: PI_RPC, profile: "worker" },
    );
    assert.equal(strategy.isModelInCooldown("example-provider/fast-free", "worker"), true);

    const second = loadErrorHandlingLayers({
      globalPath,
      localPath,
      lastSignature: first.signature,
    });
    assert.equal(second.changed, true);
    assert.equal(second.config.maxTotalAttemptsPerTurn, 18);
    strategy.updateErrorHandlingConfig(second.config);
    assert.deepEqual(
      testErrorAgainstRules(upstreamError, strategy.getErrorHandlingConfig())?.delaysSec,
      [1, 2, 3],
    );
    assert.equal(strategy.isModelInCooldown("example-provider/fast-free", "worker"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
