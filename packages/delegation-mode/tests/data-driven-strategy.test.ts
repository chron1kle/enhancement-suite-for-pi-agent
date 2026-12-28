import assert from "node:assert/strict";
import test from "node:test";
import {DelegationModelStrategy, extractGatewayHttpStatusCodes, QUOTA_EXHAUSTED_HALT_MARKER, resolveAutoFallbackSuppressionOnError, resolveInPlaceRetryOnError, type ModelPolicyConfig, type ModelSelectionContext, isTransientUpstreamStreamError} from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

const FAST = "example-provider/fast-free";
const HEAVY = "example-provider/heavy-free";
const ALT_A = "example-provider/alt-a";
const ALT_B = "example-provider/alt-b";
const OVERFLOW_A = "example-provider/overflow-a";
const OVERFLOW_B = "example-provider/overflow-b";
const PAID = "example-provider/paid-fallback";
const DAEMON_PRIMARY = "example-provider/daemon-primary";
const ORCH_PRIMARY = "example-provider/orch-primary";

const CATALOG = [
  { provider: "example-provider", id: "fast-free", reasoning: true, thinkingLevelMap: { high: "high" } },
  { provider: "example-provider", id: "heavy-free", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
  { provider: "example-provider", id: "alt-a", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "alt-b", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "overflow-a", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "overflow-b", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh", max: "max" } },
  { provider: "example-provider", id: "daemon-primary", reasoning: true },
  { provider: "example-provider", id: "orch-primary", reasoning: true },
] as const;

const BASE_POLICY: ModelPolicyConfig = {
  primaryModel: FAST,
  modelDefaultThinkingLevels: {
    [FAST]: "high",
    [HEAVY]: "max",
  },
  heavySlot: {
    model: HEAVY,
    maxConcurrent: 1,
    defaultThinkingLevel: "max",
  },
  rotationPools: [
    {
      id: "alt-pool",
      models: [ALT_A, ALT_B],
      maxConcurrent: 1,
    },
  ],
  overflow: {
    primaryOverflowThreshold: 3,
    overflowModels: [OVERFLOW_A, OVERFLOW_B],
    recommendedBackends: ["example-backend", "alt-backend"],
  },
  fallbackChain: [FAST, HEAVY, PAID],
  cooldownRetryCyclesBeforeFallback: 3,
  retryCycleCooldownMs: 15_000,
  maxInPlaceRetries: 3,
  retryDelaysMs: [15_000, 30_000, 45_000],
  freeQuotaProtectedModels: [FAST, HEAVY],
  quotaExhaustedPatterns: ["custom[:_ ]quota[_ ]signal"],
  daemonChain: [DAEMON_PRIMARY, FAST, PAID],
  profileChains: {
    orchestrator: [ORCH_PRIMARY, PAID],
    daemon: [DAEMON_PRIMARY, FAST, PAID],
  },
  leafFallbackModel: PAID,
};

function strategy(now: () => number = () => 1_700_000_000_000, patch: ModelPolicyConfig = {}) {
  return new DelegationModelStrategy({
    now,
    cooldownMs: 60_000,
    modelPolicy: { ...BASE_POLICY, ...patch },
  });
}

test("data-driven-1: neutral pass-through when no modelPolicy is configured", () => {
  const neutral = new DelegationModelStrategy();
  assert.deepEqual(neutral.getPriorityChain("worker"), []);
  assert.deepEqual(neutral.getProfileChains(), {});
  assert.deepEqual(neutral.selectDefaultModel(CATALOG, "worker", "pi-rpc"), {});
  assert.equal(neutral.preferredModel, "");
  assert.equal(neutral.fallbackModel, "");
  assert.equal(neutral.resolveDefaultThinkingLevel(FAST, "worker", "pi-rpc"), "xhigh");
  assert.equal(neutral.isFreeQuotaProtectedModel(FAST), false);
});

test("data-driven-2: primaryModel + modelDefaultThinkingLevels", () => {
  const s = strategy();
  assert.equal(s.preferredModel, FAST);
  assert.deepEqual(s.getPriorityChain("worker"), [FAST, HEAVY, PAID]);
  assert.deepEqual(s.getPriorityChain("read-only"), [FAST, HEAVY, PAID]);
  assert.deepEqual(s.selectDefaultModel(CATALOG, "worker", "pi-rpc"), {
    model: FAST,
    preferredModel: FAST,
  });
  assert.equal(s.resolveDefaultThinkingLevel(FAST, "worker", "pi-rpc"), "high");
  assert.equal(s.resolveDefaultThinkingLevel("example-provider/fast-free:max", "worker", "pi-rpc"), "high");
  assert.equal(s.resolveDefaultThinkingLevel(HEAVY, "worker", "pi-rpc"), "max");
  assert.equal(s.clampThinkingLevel(undefined, CATALOG[1], undefined, "pi-rpc", HEAVY), "max");
  // Non-pi-rpc backends stay isolated.
  assert.deepEqual(s.selectDefaultModel(CATALOG, "worker", "agy-cli"), {});
});

test("data-driven-3: heavySlot maxConcurrent=1 + default thinking level max + concurrency context", () => {
  let now = 1_700_000_000_000;
  const s = strategy(() => now);
  // Cool down primary -> heavy slot selected (maxConcurrent=1, default thinking max).
  s.recordError(FAST, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503" }, {
    profile: "worker", catalog: CATALOG, backend: "pi-rpc",
  });
  assert.equal(s.resolveDefaultThinkingLevel(HEAVY, "worker", "pi-rpc"), "max");
  assert.equal(
    s.selectDefaultModel(CATALOG, "worker", "pi-rpc", { activeCountsByModel: { [HEAVY]: 0 } }).model,
    HEAVY,
  );
  // Heavy slot already has one active binding -> skip it, advance to rotation pool.
  const ctx: ModelSelectionContext = { activeCountsByModel: { [HEAVY]: 1 } };
  const picked = s.selectDefaultModel(CATALOG, "worker", "pi-rpc", ctx);
  assert.equal(picked.model, ALT_A);
  assert.match(picked.reason ?? "", /rotation_pool:alt-pool/);
  // Internal fallback injection via registerActiveBinding/setActiveCounts.
  s.setActiveCounts(ctx);
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, ALT_B);
  s.registerActiveBinding(HEAVY, "worker", -1);
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, HEAVY);
  s.registerActiveBinding(HEAVY, "worker", 1);
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, ALT_A);
  s.clearActiveCounts();
  now += 120_000;
});

test("data-driven-4: rotationPools cursor advances, skips cooling models, caps pool concurrency", () => {
  let now = 1_700_000_000_000;
  const s = strategy(() => now);
  // Cool down primary and heavy slot entirely so rotation pool is the active tier.
  s.recordError(FAST, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503" }, {
    profile: "worker", catalog: CATALOG, backend: "pi-rpc",
  });
  s.recordError(HEAVY, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503" }, {
    profile: "worker", catalog: CATALOG, backend: "pi-rpc",
  });
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, ALT_A);
  // Cursor advanced: next call (with pool active 0) prefers ALT_B.
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, ALT_B);
  // Cooling ALT_B is skipped and cursor advances to ALT_A.
  s.recordError(ALT_B, { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" }, {
    profile: "worker", catalog: CATALOG, backend: "pi-rpc",
  });
  assert.equal(s.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, ALT_A);
  // Pool active total >= maxConcurrent (1) -> do not allocate any pool model.
  assert.equal(
    s.selectDefaultModel(CATALOG, "worker", "pi-rpc", { activeCountsByModel: { [ALT_A]: 1 } }).model,
    PAID,
  );
  now += 120_000;
});

test("data-driven-5: overflow only when primary active concurrency > primaryOverflowThreshold; reason carries recommended backends", () => {
  const s = strategy();
  // At threshold (=3): still primary.
  assert.equal(
    s.selectDefaultModel(CATALOG, "worker", "pi-rpc", { activeCountsByModel: { [FAST]: 3 } }).model,
    FAST,
  );
  // Strictly above threshold (=4): overflow model + recommended backends metadata in reason.
  const overflow = s.selectDefaultModel(CATALOG, "worker", "pi-rpc", {
    activeCountsByModel: { [FAST]: 4 },
  });
  assert.equal(overflow.model, OVERFLOW_A);
  assert.equal(overflow.preferredModel, FAST);
  assert.match(overflow.reason ?? "", /primary_overflow: active=4 > threshold=3/);
  assert.match(overflow.reason ?? "", /recommended_backends=example-backend,alt-backend/);
  // Overflow respects cooldown and falls through to next overflow model.
  s.recordError(OVERFLOW_A, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502" }, {
    profile: "worker", catalog: CATALOG, backend: "pi-rpc",
  });
  const nextOverflow = s.selectDefaultModel(CATALOG, "worker", "pi-rpc", {
    activeCountsByModel: { [FAST]: 4 },
  });
  assert.equal(nextOverflow.model, OVERFLOW_B);
});

test("data-driven-6: fallbackChain + cooldownRetryCyclesBeforeFallback transient retry cycles before paid tail", () => {
  let now = 1_700_000_000_000;
  const s = strategy(() => now);
  const ctx = { profile: "worker", catalog: CATALOG, backend: "pi-rpc" } as const;
  const transient = { category: "UPSTREAM_5XX" as const, retryable: true, message: "HTTP 502" };

  // Cycle 1 & 2 stay on the free/primary tier (short retry-cycle cooldown).
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    const res = s.recordError(FAST, transient, ctx);
    assert.equal(res.triggered, true);
    // Retry cycles must never fabricate a fallback to the same model or skip to the paid tail.
    assert.equal(res.fallbackModel, undefined);
    assert.equal(res.entry!.fallbackModel, "");
    assert.match(res.entry!.reason, new RegExp(`TRANSIENT_RETRY_CYCLE:${cycle}/3`));
    assert.equal(res.entry!.cooldownUntil - res.entry!.triggeredAt, 15_000);
    now += 16_000;
  }
  // Cycle budget exhausted -> strictly ordered fallbackChain: first healthy non-current model (HEAVY),
  // NEVER skipping healthy free models directly to PAID.
  const final = s.recordError(FAST, transient, ctx);
  assert.equal(final.triggered, true);
  assert.equal(final.fallbackModel, HEAVY);
  assert.match(final.entry!.reason, /^UPSTREAM_5XX/);
  assert.equal(final.entry!.cooldownUntil - final.entry!.triggeredAt, 60_000);
});

test("data-driven-7: free-quota protected models 5s + 1 in-place retry then [QUOTA_EXHAUSTED_HALTED] without auto paid fallback", () => {
  const s = strategy();
  const ctx = { profile: "worker", catalog: CATALOG, backend: "pi-rpc" } as const;
  for (const message of ["额度耗尽", "free tier quota exceeded", "custom:quota_signal"]) {
    for (const model of [FAST, HEAVY]) {
      assert.deepEqual(
        s.resolveInPlaceRetryOnError(message, 1, model, "worker", "pi-rpc"),
        { delayMs: 5_000, maxRetries: 1, reason: "free_model_quota_retry" },
        `${model}/${message}`,
      );
      assert.equal(s.resolveInPlaceRetryOnError(message, 2, model, "worker", "pi-rpc"), undefined);
      const decision = s.shouldSuppressAutoFallbackOnError(message, model, {
        category: "UNKNOWN", retryable: false, message, raw: message,
      }, ctx);
      assert.equal(decision?.suppress, true);
      assert.equal(decision?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
      assert.equal(decision?.skipCooldown, true);
    }
  }
  // True quota exhaustion NEVER falls back to the paid tail and bypasses transient retry cycles.
  const before = s.exportRuntimeState().cooldowns.length;
  const res = s.recordError(FAST, {
    category: "UNKNOWN", retryable: false, message: "额度耗尽",
  }, ctx);
  assert.equal(res.triggered, true);
  assert.notEqual(res.fallbackModel, PAID, "true quota exhaustion must never auto-switch to paid tail");
  assert.equal(s.exportRuntimeState().cooldowns.length, before + 1);
  assert.match(res.entry!.reason, /^QUOTA_EXHAUSTED:/);

  // Pure helper mirrors provider behavior.
  const pure = resolveAutoFallbackSuppressionOnError("custom:quota_signal", FAST, {
    category: "UNKNOWN", retryable: false, message: "custom:quota_signal",
  }, {
    profile: "worker", backend: "pi-rpc",
    freeQuotaProtectedModels: [FAST, HEAVY],
    quotaExhaustedPatterns: BASE_POLICY.quotaExhaustedPatterns ?? [],
  });
  assert.equal(pure?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
  assert.deepEqual(
    resolveInPlaceRetryOnError("custom:quota_signal", 1, FAST, "worker", "pi-rpc", {
      freeQuotaProtectedModels: [FAST],
      quotaExhaustedPatterns: (BASE_POLICY.quotaExhaustedPatterns ?? [])
        .map((source) => new RegExp(source, "i")),
    }),
    { delayMs: 5_000, maxRetries: 1, reason: "free_model_quota_retry" },
  );
});

test("data-driven-8: daemonChain independent cooldown pool and daemon-only quota cascade exception", () => {
  const s = strategy();
  const daemonCtx = { profile: "daemon", catalog: CATALOG, backend: "pi-rpc" } as const;
  assert.deepEqual(s.getPriorityChain("daemon"), [DAEMON_PRIMARY, FAST, PAID]);
  // Daemon chain model cooldown does not affect business profiles.
  s.recordError(FAST, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503" }, daemonCtx);
  assert.equal(s.isModelInCooldown(FAST, "daemon"), true);
  assert.equal(s.isModelInCooldown(FAST, "worker"), false);
  // Business quota halt stays suppressed; daemon quota on the daemon chain cascades instead.
  const quota = { category: "UNKNOWN" as const, retryable: false, message: "额度耗尽" };
  const business = s.shouldSuppressAutoFallbackOnError(quota.message, FAST, quota, {
    ...daemonCtx, profile: "worker",
  });
  assert.equal(business?.suppress, true);
  assert.equal(business?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
  const daemonDecision = s.shouldSuppressAutoFallbackOnError(quota.message, FAST, quota, daemonCtx);
  assert.equal(daemonDecision, undefined);
  const daemonFallback = s.recordError(FAST, quota, daemonCtx);
  assert.equal(daemonFallback.triggered, true);
  assert.equal(daemonFallback.fallbackModel, PAID);
});

test("data-driven-9: config-driven aliases and agy variant normalization (zero literals)", () => {
  const s = strategy(() => 1_700_000_000_000, {
    modelAliases: { "old/fast": FAST },
    shortLabels: { "fast-free": "fast" },
  });
  assert.equal(s.normalizeModelId("old/fast"), FAST);
  assert.equal(s.formatShortModelLabel(FAST), "fast");
  assert.deepEqual(s.selectDefaultModel(CATALOG, "worker", "pi-rpc"), {
    model: FAST,
    preferredModel: FAST,
  });
});

test("high-priority-1: bare `502: {...}` and `Retry failed after N attempts: 502 ...` extract status codes", () => {
  assert.deepEqual(extractGatewayHttpStatusCodes('502: {"message":"Bad Gateway"}'), [502]);
  assert.deepEqual(extractGatewayHttpStatusCodes("Retry failed after 3 attempts: 502 Bad Gateway"), [502]);
  assert.deepEqual(extractGatewayHttpStatusCodes("HTTP 503 Service Unavailable"), [503]);
  assert.deepEqual(extractGatewayHttpStatusCodes("TypeError at line 402"), []);
  assert.equal(isTransientUpstreamStreamError("read upstream stream: unexpected EOF"), true);
});

test("high-priority-2: transient upstream stream errors enter in-place retry; local transport errors stay excluded", () => {
  const s = strategy();
  const retryable = [
    `502: {"message":"Bad Gateway"}`,
    "Retry failed after 3 attempts: 502 Bad Gateway",
    "read upstream stream: unexpected EOF",
    "Bad Gateway",
    "Internal server error: EOF",
    "host_call_failed: upstream stream EOF",
    "Protected request network error",
  ];
  for (const message of retryable) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      assert.ok(
        s.resolveInPlaceRetryOnError(message, attempt, FAST, "worker", "pi-rpc"),
        `expected in-place retry for ${message} attempt ${attempt}`,
      );
    }
    assert.equal(s.resolveInPlaceRetryOnError(message, 4, FAST, "worker", "pi-rpc"), undefined);
  }
  // Default delays [15_000, 30_000, 45_000] and maxRetries=3.
  assert.deepEqual(
    s.resolveInPlaceRetryOnError("read upstream stream: unexpected EOF", 1, FAST, "worker", "pi-rpc"),
    { delayMs: 15_000, maxRetries: 3, reason: "transient_upstream_stream" },
  );
  assert.deepEqual(
    s.resolveInPlaceRetryOnError("read upstream stream: unexpected EOF", 2, FAST, "worker", "pi-rpc"),
    { delayMs: 30_000, maxRetries: 3, reason: "transient_upstream_stream" },
  );
  assert.deepEqual(
    s.resolveInPlaceRetryOnError("read upstream stream: unexpected EOF", 3, FAST, "worker", "pi-rpc"),
    { delayMs: 45_000, maxRetries: 3, reason: "transient_upstream_stream" },
  );
  // Strict exclusions remain.
  for (const excluded of [
    "fetch failed",
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EPIPE",
    "UND_ERR_HEADERS_TIMEOUT",
    "socket hang up",
    "terminated",
    "stream disconnected before completion",
    "ended without response",
    "The operation was aborted",
    "额度耗尽",
    "HTTP 401 Unauthorized",
    "HTTP 403 Forbidden",
    "HTTP 404 Not Found",
    "HTTP 402 payment required",
    "context length exceeded",
    'HTTP 400 thinking level "max" not supported',
  ]) {
    assert.equal(
      s.resolveInPlaceRetryOnError(excluded, 1, PAID, "worker", "pi-rpc"),
      undefined,
      `must exclude ${excluded}`,
    );
  }
});

test("high-priority-3: profile-driven retry settings and ordered fallback after exhausted cycles", () => {
  let now = 1_700_000_000_000;
  const s = strategy(() => now);
  assert.equal(s.exportConstructorOptions().modelPolicy?.maxInPlaceRetries, 3);
  assert.deepEqual(s.exportConstructorOptions().modelPolicy?.retryDelaysMs, [15_000, 30_000, 45_000]);
  const ctx = { profile: "worker", catalog: CATALOG, backend: "pi-rpc" } as const;
  const err = { category: "UPSTREAM_5XX" as const, retryable: true, message: "read upstream stream: unexpected EOF" };
  for (let i = 0; i < 3; i += 1) {
    const cycle = s.recordError(FAST, err, ctx);
    assert.equal(cycle.fallbackModel, undefined);
    now += 16_000;
  }
  const final = s.recordError(FAST, err, ctx);
  assert.equal(final.fallbackModel, HEAVY, "first healthy non-current fallback in fallbackChain");
  assert.notEqual(final.fallbackModel, PAID, "must not skip healthy free models to paid tail");
});
