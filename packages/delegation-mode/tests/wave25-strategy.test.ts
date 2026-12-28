import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {applyErrorRuleOverride, DEFAULT_ERROR_HANDLING_CONFIG, extractHttpStatusCodes, isImplicitDegeneration, loadErrorHandlingLayers, mergeErrorHandlingLayers, resolveWebStudioPair, testErrorAgainstRules, validateSafeRegex} from "../src/error-rules.ts";
import {DelegationModelStrategy, hasPairedStudioModel, normalizeLeafWebModel, type ModelCatalogEntry, type ModelPolicyConfig} from "../src/model-strategy.ts";
import {ProxyWebStudioGuard} from "../src/proxy-web-studio-guard.ts";
import {DaemonL0Control, daemonToolDefinitions} from "../src/daemon-tools.ts";
import {applyOverridesToPolicy} from "../src/daemon-runtime.ts";
import {buildDelegationModePolicy} from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";
const POLICY_DIR_FOR_TESTS = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PI_RPC = "pi-rpc";

// Synthetic generic models (zero private literals).
const ORCH_WEB = "example-provider/orch-web";
const ORCH_STUDIO = "example-provider/orch-studio";
const ORCH_ALT_WEB = "example-provider/orch-alt-web";
const HY_FREE = "example-provider/fast-free";
const K_FREE = "example-provider/k-free";
const DS_FREE = "example-provider/heavy-free";
const PAID = "example-provider/paid-fallback";
const K_PAID = "example-provider/k-paid";
const CAP_X = "example-provider/cap-x";

const quotaError = "HTTP 429 quota exceeded (free tier daily limit)";
const upstreamError = '502: {"message":"upstream bad gateway"}';
const upstreamClassified = { category: "UPSTREAM_5XX" as const, retryable: true, message: upstreamError };

function makePolicyConfig(): ModelPolicyConfig {
  return {
    primaryModel: HY_FREE,
    defaultThinkingByModel: {
      [K_FREE]: "max",
      [DS_FREE]: "max",
    },
    maxThinkingByModel: {
      [K_FREE]: "max",
      [DS_FREE]: "max",
      [CAP_X]: "xhigh",
    },
    heavySlots: [
      { model: K_FREE, maxConcurrent: 1, defaultThinkingLevel: "max" },
      { model: DS_FREE, maxConcurrent: 1, defaultThinkingLevel: "max" },
    ],
    fallbackChain: [HY_FREE, K_FREE, DS_FREE, PAID],
    leafFallbackModel: PAID,
    cooldownRetryCyclesBeforeFallback: 3,
    retryCycleCooldownMs: 15_000,
    freeQuotaProtectedModels: [HY_FREE, K_FREE, DS_FREE],
    profileChains: {
      orchestrator: [
        ORCH_WEB,
        K_FREE,
        ORCH_ALT_WEB,
        "example-provider/orch-carbon",
        "example-provider/orch-hydrogen",
        DS_FREE,
      ],
    },
  };
}

function makeStrategy(extra: Partial<ModelPolicyConfig> = {}, clockRef?: { now: number }) {
  const clock = clockRef ?? { now: 1_700_000_000_000 };
  const modelPolicy = makePolicyConfig();
  return {
    clock,
    strategy: createTestStrategy({
      now: () => clock.now,
      cooldownMs: 480_000,
      modelPolicy: {
        ...modelPolicy,
        ...extra,
      },
      errorHandling: {
        webToStudioPairs: { [ORCH_WEB]: ORCH_STUDIO },
        freeTierModels: [HY_FREE, K_FREE, DS_FREE],
        studioHoldSec: 300,
        progressiveHoldSec: [300, 600, 900],
      },
    }),
  };
}

const catalog: ModelCatalogEntry[] = [
  ORCH_WEB, ORCH_STUDIO, ORCH_ALT_WEB, HY_FREE, K_FREE, DS_FREE, PAID, K_PAID, CAP_X,
].map((id) => {
  const [provider, bare] = id.split("/");
  return { provider: provider!, id: bare!, reasoning: true };
});

test("Wave2.5 error-rules: status extraction, safe regex, rule priorities, layer merge & overrides", () => {
  assert.deepEqual(extractHttpStatusCodes(upstreamError), [502]);
  assert.deepEqual(extractHttpStatusCodes("HTTP/1.1 503 Service Unavailable"), [503]);
  assert.deepEqual(extractHttpStatusCodes("Retry failed after 3 attempts: 502 Bad Gateway"), [502]);
  assert.deepEqual(extractHttpStatusCodes("latency 502ms, 404 tokens"), []);

  assert.equal(validateSafeRegex("thinking|reasoning").ok, true);
  assert.equal(validateSafeRegex("(.*)*").ok, false);
  assert.equal(validateSafeRegex("(?<=foo)bar").ok, false);
  assert.equal(validateSafeRegex("[unclosed").ok, false);

  // Neutral defaults must not leak private web/free model defaults, but suffix pairing still works.
  assert.deepEqual(DEFAULT_ERROR_HANDLING_CONFIG.webToStudioPairs, {});
  assert.deepEqual(DEFAULT_ERROR_HANDLING_CONFIG.freeTierModels, []);
  assert.equal(resolveWebStudioPair("example-provider/any-web"), "example-provider/any-studio");
  assert.equal(resolveWebStudioPair("example-provider/any-studio"), "example-provider/any-web");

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
  assert.deepEqual(testErrorAgainstRules(upstreamError, overridden)?.delaysSec, [5, 10]);

  const real502Quota =
    '502: {"message":"gateway stream error: code=4011 msg=We\'re sorry, your requests have exceeded the rate limit. Please wait and try again later.","type":"server_error","code":"internal_server_error"}';
  assert.equal(
    testErrorAgainstRules(real502Quota, overridden)?.rule.id,
    "upstream-5xx-progressive",
    "real502Quota 502 body with rate-limit text must follow 5xx progressive rule, not 429 rule",
  );
  assert.equal(
    testErrorAgainstRules("HTTP 401 unauthorized", overridden)?.rule.id,
    "fatal-auth-or-context-overflow",
  );
  assert.equal(
    testErrorAgainstRules("HTTP 400 thinking level xhigh not supported", overridden)?.rule.action,
    "downgrade_thinking",
  );
  assert.equal(
    testErrorAgainstRules("HTTP 429 quota exceeded", DEFAULT_ERROR_HANDLING_CONFIG)?.rule.id,
    "rate-limit-or-quota-429",
  );
  assert.equal(testErrorAgainstRules("some random text", overridden)?.rule.id, "default-fallback");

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
      promptText: "[Task #T1] fix bug",
    }),
    false,
  );
});

test("Wave2.5 maxThinkingByModel + defaultThinkingByModel: default max, xhigh/max allowed, ceiling enforced, paid excluded", () => {
  const { strategy: s } = makeStrategy();

  assert.equal(s.resolveDefaultThinkingLevel(K_FREE, "worker", PI_RPC), "max");
  assert.equal(s.resolveDefaultThinkingLevel(K_FREE, "orchestrator", PI_RPC), "max");
  // Omitted thinkingLevel resolves via model default -> max.
  assert.equal(s.clampThinkingLevel(undefined, undefined, undefined, PI_RPC, K_FREE), "max");
  // Explicit xhigh and max both allowed without being clamped to high.
  assert.equal(s.clampThinkingLevel("xhigh", undefined, undefined, PI_RPC, K_FREE), "xhigh");
  assert.equal(s.clampThinkingLevel("max", undefined, undefined, PI_RPC, K_FREE), "max");

  // maxThinkingByModel is a ceiling on top of model metadata support (real kimi metadata declares max).
  const fullKimiMeta: Partial<ModelCatalogEntry> = {
    provider: "example-provider",
    id: "k-free",
    reasoning: true,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  };
  assert.equal(s.clampThinkingLevel("max", fullKimiMeta, undefined, PI_RPC), "max");
  assert.equal(s.clampThinkingLevel("xhigh", fullKimiMeta, undefined, PI_RPC), "xhigh");
  const partialMeta: Partial<ModelCatalogEntry> = {
    provider: "example-provider",
    id: "k-free",
    reasoning: true,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  };
  assert.equal(s.clampThinkingLevel("max", partialMeta, undefined, PI_RPC), "xhigh");

  // Ceiling below requested level clamps down to configured cap.
  assert.equal(s.clampThinkingLevel("max", undefined, undefined, PI_RPC, CAP_X), "xhigh");

  // agy-cli / non-pi-rpc backend does not apply pi-rpc clamping.
  assert.equal(s.clampThinkingLevel("max", partialMeta, undefined, "agy-cli"), "max");

  // Paid variant never enters free protection or free chain.
  assert.equal(s.isFreeQuotaProtectedModel(K_PAID), false);
  assert.equal(s.getPriorityChain("worker").includes(K_PAID), false);
  assert.deepEqual([...s.getPriorityChain("worker")], [HY_FREE, K_FREE, DS_FREE, PAID]);
});

test("Wave2.5 heavySlots: multiple heavy seats each enforce maxConcurrent=1 independently", () => {
  const { strategy: s } = makeStrategy();
  // Primary healthy -> primary selected.
  assert.equal(s.selectDefaultModel(catalog, "worker", PI_RPC).model, HY_FREE);

  // Cool primary (short retry-cycle cooldown still puts it into cooldown).
  s.recordError(HY_FREE, upstreamClassified, { backend: PI_RPC, profile: "worker" });
  assert.equal(s.isModelInCooldown(HY_FREE, "worker"), true);

  // First heavy slot available (0/1 active) -> K_FREE.
  const pick1 = s.selectDefaultModel(catalog, "worker", PI_RPC);
  assert.equal(pick1.model, K_FREE);
  assert.match(pick1.reason ?? "", /heavy_slot/);

  // K_FREE at its 1/1 slot -> second heavy slot DS_FREE selected.
  s.setActiveCounts({ activeCountsByModel: { [K_FREE]: 1 } });
  const pick2 = s.selectDefaultModel(catalog, "worker", PI_RPC);
  assert.equal(pick2.model, DS_FREE);

  // Both heavy slots full -> neither heavy slot is exceeded even via fallback chain.
  s.setActiveCounts({ activeCountsByModel: { [K_FREE]: 1, [DS_FREE]: 1 } });
  const pick3 = s.selectDefaultModel(catalog, "worker", PI_RPC);
  assert.equal(pick3.model, PAID);
});

test("Wave2.5 leaf -web ban: worker/read-only chains and selections normalize *-web to paired -studio", () => {
  assert.equal(normalizeLeafWebModel(`${ORCH_WEB}`, "worker"), ORCH_STUDIO);
  assert.equal(normalizeLeafWebModel(`${ORCH_WEB}`, "read-only"), ORCH_STUDIO);
  assert.equal(normalizeLeafWebModel(`${ORCH_WEB}`, "orchestrator"), ORCH_WEB);

  const { strategy: s } = makeStrategy({
    primaryModel: ORCH_WEB,
    fallbackChain: [ORCH_WEB, HY_FREE, PAID],
    rotationPools: [],
    heavySlots: [],
  });
  assert.ok(s.getPriorityChain("worker").every((m) => !m.endsWith("-web")), "worker chain has 0 -web");
  assert.equal(s.selectDefaultModel(undefined, "worker", PI_RPC).model, ORCH_STUDIO);
});

test("Wave2.5 orchestrator chain: hard-error cooldown -> first fallback chain[1] with :max; HTTP 200 degeneration -> -studio progressive hold", () => {
  const clockRef = { now: 1_700_000_000_000 };
  const { strategy: s } = makeStrategy({}, clockRef);

  assert.deepEqual(s.getPriorityChain("orchestrator"), [
    ORCH_WEB,
    K_FREE,
    ORCH_ALT_WEB,
    "example-provider/orch-carbon",
    "example-provider/orch-hydrogen",
    DS_FREE,
  ]);

  // Hard gateway 502 error -> chain fallback to chain[1] = K_FREE (NOT -studio), default thinking "max".
  const hard = s.recordError(ORCH_WEB, upstreamClassified, {
    backend: PI_RPC,
    profile: "orchestrator",
  });
  assert.equal(hard.triggered, true);
  assert.equal(hard.fallbackModel, K_FREE, "hard error must land on first chain fallback (chain[1])");
  assert.doesNotMatch(hard.entry?.reason ?? "", /studio_hold/);
  assert.equal(s.resolveDefaultThinkingLevel(hard.fallbackModel, "orchestrator", PI_RPC), "max");
  assert.equal(s.selectDefaultModel(undefined, "orchestrator", PI_RPC).model, K_FREE);

  // HTTP 200 implicit degeneration (no 4xx/5xx code) on orchestrator -web -> paired -studio progressive hold.
  const { strategy: s2 } = makeStrategy({}, clockRef);
  const degClassified = {
    category: "UPSTREAM_5XX" as const,
    retryable: true,
    message: "HTTP 200 implicit degeneration: empty greeting reply",
  };
  const ctx = { backend: PI_RPC, profile: "orchestrator" };
  const d1 = s2.recordError(ORCH_WEB, degClassified, ctx);
  assert.equal(d1.fallbackModel, ORCH_STUDIO);
  assert.match(d1.entry?.reason ?? "", /studio_hold_300s/);
  const selStudio = s2.selectDefaultModel(undefined, "orchestrator", PI_RPC);
  assert.equal(selStudio.model, ORCH_STUDIO);
  assert.equal(selStudio.reason, "studio_hold");

  s2.clearCooldown(ORCH_WEB);
  const d2 = s2.recordError(ORCH_WEB, degClassified, ctx);
  assert.match(d2.entry?.reason ?? "", /studio_hold_600s/);
  s2.clearCooldown(ORCH_WEB);
  const d3 = s2.recordError(ORCH_WEB, degClassified, ctx);
  assert.match(d3.entry?.reason ?? "", /studio_hold_900s/);

  // After 900s studio hold expires, safe boundary selection returns to preferred -web.
  clockRef.now += 900_000;
  assert.equal(s2.selectDefaultModel(undefined, "orchestrator", PI_RPC).model, ORCH_WEB);
});

test("Wave2.5 1A quota_fallback 3-free mutual backup: mutual backup while any peer healthy, halt before paid only when all free cooled", () => {
  const { strategy: s } = makeStrategy();
  const classified = { category: "RATE_LIMIT" as const, retryable: true, message: quotaError };
  const ctx = { backend: PI_RPC, profile: "worker" };

  // Paid variant is never part of the pool; leaf chain order has all 3 free models before paid tail.
  assert.deepEqual([...s.getPriorityChain("worker")], [HY_FREE, K_FREE, DS_FREE, PAID]);

  // 1. All 3 free models healthy: failing HY_FREE backs up to another healthy free model, never paid.
  assert.equal(s.shouldSuppressAutoFallbackOnError(quotaError, HY_FREE, classified, ctx), undefined);
  const r1 = s.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: HY_FREE,
    profile: "worker",
    backend: PI_RPC,
  });
  assert.equal(r1.action, "free_tier_mutual_backup");
  assert.equal(r1.nextModel, K_FREE);
  assert.notEqual(r1.nextModel, PAID);

  const rec1 = s.recordError(HY_FREE, classified, ctx);
  assert.equal(rec1.fallbackModel, K_FREE, "recordError quota fallback picks healthy free peer over paid");

  // 2. Now HY_FREE cooling; K_FREE fails -> DS_FREE still healthy so still mutual backup, no halt.
  assert.equal(s.shouldSuppressAutoFallbackOnError(quotaError, K_FREE, classified, ctx), undefined);
  const rec2 = s.recordError(K_FREE, classified, ctx);
  assert.equal(rec2.fallbackModel, DS_FREE);

  // 3. Now HY_FREE and K_FREE both cooling; DS_FREE (last free model) also quota-exhausted ->
  //    all other free pool models cooling -> halt with QUOTA_EXHAUSTED_HALTED before paid PAID.
  const halt = s.shouldSuppressAutoFallbackOnError(quotaError, DS_FREE, classified, ctx);
  assert.ok(halt && typeof halt === "object");
  assert.equal(halt.suppress, true);
  assert.equal(halt.marker, "[QUOTA_EXHAUSTED_HALTED]");
  const rLast = s.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: DS_FREE,
    profile: "worker",
    backend: PI_RPC,
  });
  assert.equal(rLast.halt, true);
  assert.equal(rLast.marker, "[QUOTA_EXHAUSTED_HALTED]");
  assert.equal(rLast.nextModel, undefined, "quota_fallback must never return paid model as nextModel");

  // Cool DS_FREE too -> still halt, never auto-cross into paid.
  s.recordError(DS_FREE, classified, ctx);
  const rAllCool = s.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: HY_FREE,
    profile: "worker",
    backend: PI_RPC,
  });
  assert.equal(rAllCool.halt, true);
  assert.equal(rAllCool.marker, "[QUOTA_EXHAUSTED_HALTED]");

  // Legacy behavior when freeTierModels NOT configured: single-model free quota still halts immediately.
  const legacy = createTestStrategy({
    now: () => 1_700_000_000_000,
    modelPolicy: {
      freeQuotaProtectedModels: [HY_FREE, K_FREE],
      fallbackChain: [HY_FREE, K_FREE, PAID],
    },
  });
  const legacyHalt = legacy.shouldSuppressAutoFallbackOnError(quotaError, HY_FREE, classified, ctx);
  assert.ok(legacyHalt && typeof legacyHalt === "object");
  assert.equal(legacyHalt.suppress, true);
});

test("Wave2.5 ProxyWebStudioGuard: HTTP-200 degeneration switches to -studio with progressive hold and returns to -web on expiry", async () => {
  const switches: string[] = [];
  const notices: string[] = [];
  let clock = 1_000_000;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, handler);
    },
    setModel: async (model: any) => {
      switches.push(`${model.provider}/${model.id}`);
    },
  };
  const config = {
    ...DEFAULT_ERROR_HANDLING_CONFIG,
    webToStudioPairs: { [ORCH_WEB]: ORCH_STUDIO },
    progressiveHoldSec: [300, 600, 900],
  };
  const guard = new ProxyWebStudioGuard({
    pi,
    getConfig: () => config,
    getPreferredWebModel: () => ORCH_WEB,
    now: () => clock,
    notify: (message) => notices.push(message),
  });
  guard.register();
  assert.ok(handlers.has("agent_end") && handlers.has("before_agent_start"));

  const ctx = {
    model: ORCH_WEB,
    isIdle: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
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
  assert.equal(switches.at(-1), ORCH_STUDIO);
  assert.equal(guard.holdRemainingMs, 300_000);
  assert.equal(await guard.onBeforeAgentStart({}, ctx), false);

  clock += 300_000;
  assert.equal(await guard.onBeforeAgentStart({}, ctx), true);
  assert.equal(switches.at(-1), ORCH_WEB);

  // Recurrence escalates hold 300 -> 600 -> 900s.
  await guard.onTurnComplete(event, ctx);
  assert.equal(guard.holdRemainingMs, 600_000);
  clock += 600_000;
  await guard.onBeforeAgentStart({}, ctx);
  await guard.onTurnComplete(event, ctx);
  assert.equal(guard.holdRemainingMs, 900_000);
});

test("Wave2.5 daemon_l0_control set_error_rule / reset_error_rule and get_overrides errorHandling + hot override refresh keeps cooldowns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wave25-l0-"));
  const globalPath = join(dir, "global-policy-overrides.json");
  const localPath = join(dir, "policy-overrides.json");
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
    assert.notEqual(set.details.ok, false, JSON.stringify(set.details));
    const eh = set.details.errorHandling as { rules?: Array<{ id: string; delaysSec?: number[] }> };
    assert.deepEqual(eh.rules?.find((r) => r.id === "upstream-5xx-progressive")?.delaysSec, [3, 6]);

    const get = await l0Def.execute("r2", { action: "get_overrides", scope: "local" });
    assert.ok(get.details.errorHandling, "get_overrides must expose errorHandling");

    const reset = await l0Def.execute("r3", {
      action: "reset_error_rule",
      ruleId: "upstream-5xx-progressive",
      scope: "local",
    });
    assert.equal(reset.details.removed, true);
    const resetEh = reset.details.errorHandling as { rules?: Array<{ id: string; delaysSec?: number[] }> };
    assert.deepEqual(resetEh.rules?.find((r) => r.id === "upstream-5xx-progressive")?.delaysSec, [15, 30, 45]);

    // Hot layer refresh preserves active cooldowns.
    writeFileSync(globalPath, JSON.stringify({ errorHandling: { maxTotalAttemptsPerTurn: 18 } }));
    const first = loadErrorHandlingLayers({ globalPath, localPath });
    assert.equal(first.changed, true);
    const { strategy: s } = makeStrategy();
    s.recordError(HY_FREE, upstreamClassified, { backend: PI_RPC, profile: "worker" });
    assert.equal(s.isModelInCooldown(HY_FREE, "worker"), true);
    writeFileSync(
      localPath,
      JSON.stringify({ errorHandling: { rules: [{ id: "upstream-5xx-progressive", delaysSec: [1, 2] }] } }),
    );
    const second = loadErrorHandlingLayers({ globalPath, localPath, lastSignature: first.signature });
    assert.equal(second.changed, true);
    s.updateErrorHandlingConfig(second.config);
    assert.deepEqual(testErrorAgainstRules(upstreamError, s.getErrorHandlingConfig())?.delaysSec, [1, 2]);
    assert.equal(s.isModelInCooldown(HY_FREE, "worker"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave2.5 buildDelegationModePolicy merges external profile.local.json modelPolicy/errorHandling and exposes kernel ModePolicy hooks", () => {
  const dir = mkdtempSync(join(tmpdir(), "wave25-profile-"));
  try {
    copyFileSync(join(POLICY_DIR_FOR_TESTS, "policy.config.json"), join(dir, "policy.config.json"));
    const localProfile = {
      profileId: "synthetic-wave25-test",
      modelPolicy: {
        primaryModel: HY_FREE,
        defaultThinkingByModel: { [K_FREE]: "max", [DS_FREE]: "max" },
        maxThinkingByModel: { [K_FREE]: "max", [DS_FREE]: "max" },
        fallbackChain: [HY_FREE, K_FREE, DS_FREE, PAID],
        leafFallbackModel: PAID,
        freeQuotaProtectedModels: [HY_FREE, K_FREE, DS_FREE],
        profileChains: {
          orchestrator: [ORCH_WEB, K_FREE, ORCH_ALT_WEB, DS_FREE],
        },
      },
      errorHandling: {
        freeTierModels: [HY_FREE, K_FREE, DS_FREE],
        webToStudioPairs: { [ORCH_WEB]: ORCH_STUDIO },
      },
    };
    const profilePath = join(dir, "profile.local.json");
    writeFileSync(profilePath, JSON.stringify(localProfile, null, 2), "utf8");

    const policy = buildDelegationModePolicy({
      profileDir: dir,
      policyConfigPath: join(dir, "policy.config.json"),
      profileConfigPath: profilePath,
    });
    try {
      assert.equal(policy.disablePiNativeAutoRetry, true);
      assert.deepEqual(policy.errorHandling?.freeTierModels, [HY_FREE, K_FREE, DS_FREE]);
      assert.ok(Array.isArray(policy.errorHandling?.rules));

      const s = policy.modelStrategy as DelegationModelStrategy;
      assert.ok(s instanceof DelegationModelStrategy);
      const hard = s.recordError(ORCH_WEB, upstreamClassified, {
        backend: PI_RPC,
        profile: "orchestrator",
      });
      assert.equal(hard.fallbackModel, K_FREE);
      assert.equal(s.resolveDefaultThinkingLevel(hard.fallbackModel, "orchestrator", PI_RPC), "max");

      // Kernel SPI resolveModelOnErrorRule for quota_fallback -> healthy free nextModel first.
      const rule = {
        id: "rate-limit-or-quota-429",
        onExhausted: { action: "quota_fallback" as const, modelCooldownSec: 7200 },
      };
      const kTarget = policy.resolveModelOnErrorRule!({
        rule,
        model: HY_FREE,
        profile: "worker",
        backend: PI_RPC,
        action: "quota_fallback",
      });
      assert.equal(kTarget.nextModel, K_FREE);
      assert.notEqual(kTarget.halt, true);

      // Cool remaining free peers -> kernel SPI returns halt + QUOTA_EXHAUSTED_HALTED marker.
      s.recordError(K_FREE, { category: "RATE_LIMIT", retryable: true, message: quotaError }, {
        backend: PI_RPC,
        profile: "worker",
      });
      s.recordError(DS_FREE, { category: "RATE_LIMIT", retryable: true, message: quotaError }, {
        backend: PI_RPC,
        profile: "worker",
      });
      const hTarget = policy.resolveModelOnErrorRule!({
        rule,
        model: HY_FREE,
        profile: "worker",
        backend: PI_RPC,
        action: "quota_fallback",
      });
      assert.equal(hTarget.halt, true);
      assert.equal(hTarget.marker, "[QUOTA_EXHAUSTED_HALTED]");
      assert.equal(hTarget.nextModel, undefined);

      // Degeneration rule -> paired -studio with studioHoldMs.
      const degTarget = policy.resolveModelOnErrorRule!({
        rule: { id: "implicit-degeneration-http200", match: { degeneration: {} } },
        model: ORCH_WEB,
        profile: "orchestrator",
        backend: PI_RPC,
        action: "fallback_and_recover",
      });
      assert.equal(degTarget.nextModel, ORCH_STUDIO);
      assert.ok((degTarget.studioHoldMs ?? 0) > 0);

      // P2-4: bridge SPI passes progressiveHoldSec under match.degeneration; the first
      // element must drive studioHoldMs instead of always falling back to 300s.
      const bridgeDegTarget = policy.resolveModelOnErrorRule!({
        rule: { id: "implicit-degeneration-http200", match: { degeneration: { progressiveHoldSec: [900, 1200] } } },
        model: ORCH_WEB,
        profile: "orchestrator",
        backend: PI_RPC,
        action: "fallback_and_recover",
      });
      assert.equal(bridgeDegTarget.studioHoldMs, 900_000);
      const explicitHoldTarget = policy.resolveModelOnErrorRule!({
        rule: { id: "degeneration", studioHoldSec: 120, match: { degeneration: { progressiveHoldSec: [900] } } },
        model: ORCH_WEB,
        profile: "orchestrator",
        backend: PI_RPC,
        action: "fallback_and_recover",
      });
      assert.equal(explicitHoldTarget.studioHoldMs, 120_000);
    } finally {
      policy.dispose?.();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModePolicy.isModelSelectable: roles, backends, custom/hot webToStudioPairs, blacklist override, and /delegation model docs", () => {
  const dir = mkdtempSync(join(tmpdir(), "wave25-selectable-"));
  try {
    copyFileSync(join(POLICY_DIR_FOR_TESTS, "policy.config.json"), join(dir, "policy.config.json"));
    const policy = buildDelegationModePolicy({
      profileDir: dir,
      policyConfigPath: join(dir, "policy.config.json"),
    });
    const selectable = policy.isModelSelectable;
    assert.equal(typeof selectable, "function");

    // 1. Backend isolation: agy-cli only allows agy/*; pi-rpc rejects agy/*.
    assert.equal(selectable!({ profile: "worker", backend: "agy-cli", modelId: "agy/example-cli-xhigh" }), true);
    assert.equal(selectable!({ profile: "worker", backend: "agy-cli", modelId: "agy/example-cli-xhigh:xhigh" }), true);
    assert.equal(selectable!({ profile: "worker", backend: "agy-cli", modelId: HY_FREE }), false);
    assert.equal(selectable!({ profile: "orchestrator", backend: "agy-cli", modelId: ORCH_WEB }), false);
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: "agy/example-cli-xhigh" }), false);
    assert.equal(selectable!({ profile: "proxy", backend: PI_RPC, modelId: "AGY/example-cli-xhigh" }), false);
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: "" }), false);

    // 2. Scheme two: paired *-web stays selectable for every role as an explicit manual
    // emergency option in the /delegation model mixer (automatic paths normalize separately).
    for (const role of ["proxy", "orchestrator", "daemon", "worker", "read-only", "custom-leaf", ""]) {
      assert.equal(selectable!({ profile: role, backend: PI_RPC, modelId: ORCH_WEB }), true, `${role || "<empty>"} allows paired -web manually`);
      assert.equal(selectable!({ profile: role, backend: PI_RPC, modelId: `${ORCH_WEB}:xhigh` }), true, `${role || "<empty>"} allows paired -web:xhigh manually`);
      assert.equal(selectable!({ profile: role, backend: PI_RPC, modelId: ORCH_STUDIO }), true, `${role || "<empty>"} allows -studio`);
      assert.equal(selectable!({ profile: role, backend: PI_RPC, modelId: HY_FREE }), true, `${role || "<empty>"} allows regular model`);
    }

    // 3. Hot-override custom webToStudioPairs (non-`-web` key mapped to `-studio`, and `-web` mapped to non-`-studio`).
    const strategy = policy.modelStrategy as DelegationModelStrategy;
    const customAlias = "example-provider/custom-chat";
    const nonStudioWeb = "example-provider/experimental-web";
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: customAlias }), true);
    strategy.updateErrorHandlingConfig({
      ...strategy.getErrorHandlingConfig(),
      webToStudioPairs: {
        [customAlias]: "example-provider/custom-studio",
        [nonStudioWeb]: "example-provider/experimental-alt",
      },
    });
    assert.equal(hasPairedStudioModel(customAlias, strategy.getErrorHandlingConfig().webToStudioPairs), true);
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: customAlias }), true, "custom paired web remains manually selectable");
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: "example-provider/custom-studio" }), true);
    assert.equal(selectable!({ profile: "orchestrator", backend: PI_RPC, modelId: customAlias }), true);
    assert.equal(selectable!({ profile: "worker", backend: PI_RPC, modelId: nonStudioWeb }), true);

    // 4. applyOverridesToPolicy propagates hot webToStudioPairs and enforces normalized blacklist overrides.
    const now = Date.now();
    const overridden = applyOverridesToPolicy(policy, [
      {
        id: `blacklist:${HY_FREE}`,
        kind: "blacklist",
        value: HY_FREE,
        createdAt: now,
        expiresAt: now + 60_000,
        reason: "disabled model test",
      },
    ]);
    assert.equal(overridden.isModelSelectable!({ profile: "worker", backend: PI_RPC, modelId: HY_FREE }), false);
    assert.equal(
      overridden.isModelSelectable!({ profile: "proxy", backend: PI_RPC, modelId: `${HY_FREE.toUpperCase()}:high` }),
      false,
    );
    assert.equal(overridden.isModelSelectable!({ profile: "worker", backend: PI_RPC, modelId: K_FREE }), true);
    assert.equal(overridden.isModelSelectable!({ profile: "worker", backend: PI_RPC, modelId: customAlias }), true);
    assert.equal(overridden.isModelSelectable!({ profile: "orchestrator", backend: PI_RPC, modelId: customAlias }), true);

    // 5. Docs carry concise /delegation model mixer notes.
    for (const doc of ["proxy.md", "README.md"]) {
      const content = readFileSync(join(POLICY_DIR_FOR_TESTS, doc), "utf8");
      for (const token of ["/delegation model", "Tab", "Enter", "interrupt+recover", "Ctrl+T", "Ctrl+P", "Ctrl+R", "isModelSelectable"]) {
        assert.ok(content.includes(token), `${doc} missing ${token}`);
      }
    }
    policy.dispose?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.9 U1-A Track 1 方案二: leaf manual paired *-web selectable, automatic paths never auto-pick *-web, degeneration studio_hold protects leaf", () => {
  const clockRef = { now: 1_700_000_000_000 };
  const { strategy: s } = makeStrategy(
    {
      rotationPools: [
        { id: "leaf-pool", models: [ORCH_WEB, ORCH_STUDIO, HY_FREE], maxConcurrent: 1 },
      ],
    },
    clockRef,
  );
  const pairs = s.getErrorHandlingConfig().webToStudioPairs ?? {};

  // Automatic normalization guard: paired -web maps to paired -studio for leaf profiles.
  assert.equal(normalizeLeafWebModel(ORCH_WEB, "worker", pairs), ORCH_STUDIO);
  assert.equal(normalizeLeafWebModel(ORCH_WEB, "read-only", pairs), ORCH_STUDIO);

  // Rotation pool (pickFromRotationPool) must never hand a -web model to a leaf.
  const pickLeaf = (s as any).pickFromRotationPool(
    { id: "leaf-pool", models: [ORCH_WEB, HY_FREE], maxConcurrent: 1 },
    catalog,
    clockRef.now,
    "worker",
  );
  assert.equal(pickLeaf, ORCH_STUDIO, "pickFromRotationPool must normalize leaf -web -> -studio");
  const pickOrch = (s as any).pickFromRotationPool(
    { id: "orch-pool", models: [ORCH_WEB, HY_FREE], maxConcurrent: 1 },
    catalog,
    clockRef.now,
    "orchestrator",
  );
  assert.equal(pickOrch, ORCH_WEB, "non-leaf rotation pool keeps -web");

  // selectDefaultModel on leaf never selects -web from the default chain.
  const leafDefault = s.selectDefaultModel(catalog, "worker", PI_RPC);
  assert.equal(leafDefault.model?.endsWith("-web"), false, "leaf default chain must not auto-select -web");

  // Manual leaf -web then HTTP 200 implicit degeneration -> paired -studio progressive hold.
  const degClassified = {
    category: "UPSTREAM_5XX" as const,
    retryable: true,
    message: "HTTP 200 implicit degeneration: empty greeting reply",
  };
  const leafError = s.recordError(ORCH_WEB, degClassified, { backend: PI_RPC, profile: "worker" });
  assert.equal(leafError.fallbackModel, ORCH_STUDIO, "leaf -web degeneration borrows paired -studio");
  assert.match(leafError.entry?.reason ?? "", /studio_hold_300s/);
  (s as any).primaryModel = ORCH_WEB;
  const holdSelection = s.selectDefaultModel(catalog, "worker", PI_RPC);
  assert.equal(holdSelection.model?.endsWith("-web"), false, "leaf automatic default selection must never auto-pick -web during studio_hold");

  // Hard gateway 502 on leaf -web follows normal chain fallback, never studio_hold.
  const { strategy: s2 } = makeStrategy({}, clockRef);
  const hard = s2.recordError(ORCH_WEB, upstreamClassified, { backend: PI_RPC, profile: "worker" });
  assert.doesNotMatch(hard.entry?.reason ?? "", /studio_hold/);
});
