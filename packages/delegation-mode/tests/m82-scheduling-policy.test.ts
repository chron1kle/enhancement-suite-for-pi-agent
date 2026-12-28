import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {DelegationModelStrategy, FREE_QUOTA_IN_PLACE_MAX_RETRIES, FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS, isFreeQuotaProtectedModel, isQuotaOrBillingExhaustedError, LEAF_PRIMARY_RATIO, LEAF_TOP_PRIORITY_MODELS, LEAF_TOP_PRIORITY_RATIO, normalizeLegacyModelId,
  normalizeModelAlias, PROBE_BACK_COOLDOWN_MS, QUOTA_EXHAUSTED_HALT_MARKER, resolveAutoFallbackSuppressionOnError, resolveInPlaceRetryOnError, type ClassifiedError, type ErrorCategory, type ModelCatalogEntry} from "../src/index.ts";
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

const KIMI_FREE = "example-provider/k-free";
const NEON_WEB = "example-provider/orch-primary-web";
const HELIUM_WEB = "example-provider/example-cli-web";

const FULL_CATALOG: ModelCatalogEntry[] = [
  {
    provider: "example-provider",
    id: "orch-primary-web",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "example-provider",
    id: "orch-secondary",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "example-provider",
    id: "orch-tertiary",
    reasoning: true,
    contextWindow: 1_000_000,
  },
  {
    provider: "example-provider",
    id: "orch-primary-studio",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "example-cli-web",
    reasoning: true,
    contextWindow: 1_000_000,
    thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "example-provider",
    id: "light-slot-studio",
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
  },
  {
    provider: "example-provider",
    id: "paid-fallback",
    reasoning: true,
    contextWindow: 256_000,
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
  },
  {
    provider: "example-provider",
    id: "heavy-paid",
    reasoning: true,
    contextWindow: 128_000,
  },
];

function classifiedError(message: string, category: ErrorCategory = "UNKNOWN"): ClassifiedError {
  return { category, retryable: false, message, raw: message, summary: message };
}

test("M82-1: exported dual-primary leaf constants (primary/backup tiers, leaf fallback, free quota protection)", () => {
  assert.deepEqual([...TEST_PRIMARY_MODELS], [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
  ]);
  assert.deepEqual([...TEST_BACKUP_MODELS], [
    "agy/example-cli-xhigh:xhigh",
    "example-provider/light-slot-studio",
  ]);
  assert.deepEqual([...TEST_PRIMARY_MODELS], [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
  ]);
  assert.equal(TEST_LEAF_FALLBACK_MODEL, "example-provider/paid-fallback");
  assert.deepEqual([...TEST_LEAF_CHAIN], [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
    "example-provider/paid-fallback",
  ]);
  assert.equal(TEST_AGY_PREFERRED_MODEL, "agy/example-cli-xhigh:xhigh");
  assert.deepEqual(LEAF_PRIMARY_RATIO, { primary: 1, secondary: 0 });
  assert.deepEqual(LEAF_TOP_PRIORITY_RATIO, { primary: 1, secondary: 0 });
  assert.equal(TEST_MODEL_DEFAULT_THINKING_LEVELS["example-provider/heavy-free"], "max");
  assert.equal(TEST_MODEL_DEFAULT_THINKING_LEVELS["example-provider/k-free"], "max");
  assert.deepEqual([...TEST_FREE_QUOTA_MODELS], [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
  ]);
  assert.equal(FREE_QUOTA_IN_PLACE_MAX_RETRIES, 1);
  assert.equal(FREE_QUOTA_IN_PLACE_RETRY_DELAY_MS, 5_000);
  assert.equal(QUOTA_EXHAUSTED_HALT_MARKER, "[QUOTA_EXHAUSTED_HALTED]");

  // isFreeQuotaProtectedModel: full id, bare id, case-insensitive, optional thinking suffix
  for (const yes of [
    "example-provider/fast-free",
    "fast-free",
    "EXAMPLE-PROVIDER/FAST-FREE",
    "fast-free:xhigh",
    "example-provider/heavy-free",
    "heavy-free",
    "example-provider/HEAVY-FREE:high",
  ]) {
    assert.equal(testIsFreeQuotaProtectedModel(yes), true, yes);
  }
  assert.equal(testIsFreeQuotaProtectedModel("example-provider/k-free"), true);
  assert.equal(testIsFreeQuotaProtectedModel("k-free:max"), true);
  for (const no of [
    "example-provider/k-paid",
    "example-provider/paid-fallback",
    "example-provider/heavy-standard",
    "example-provider/heavy-paid",
    "example-provider/light-slot",
    "example-provider/orch-primary",
    "",
    undefined,
  ]) {
    assert.equal(testIsFreeQuotaProtectedModel(no), false, String(no));
  }
});

test("M82-1b: leaf chain cascades fast-free -> k-free -> heavy-free -> paid-fallback on non-quota errors", () => {
  const primaryCatalog: ModelCatalogEntry[] = [
    { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000 },
    { provider: "example-provider", id: "k-free", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
    { provider: "example-provider", id: "heavy-free", reasoning: true, contextWindow: 128_000 },
    { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000 },
  ];
  const leafCtx = { profile: "worker", catalog: primaryCatalog, backend: "pi-rpc" } as const;
  const regular = (message: string): ClassifiedError => ({
    category: "UPSTREAM_5XX",
    retryable: true,
    message,
    raw: message,
    summary: message,
  });

  // Default selection follows strict TEST_LEAF_CHAIN order skipping cooled models.
  const strategy = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  assert.equal(strategy.selectDefaultModel(primaryCatalog, "worker", "pi-rpc").model, "example-provider/fast-free");
  const first = strategy.recordError("example-provider/fast-free", regular("HTTP 503"), leafCtx);
  assert.equal(first.fallbackModel, "example-provider/k-free");
  assert.equal(strategy.selectDefaultModel(primaryCatalog, "worker", "pi-rpc").model, "example-provider/k-free");
  strategy.recordError("example-provider/k-free", regular("HTTP 502"), leafCtx);
  assert.equal(strategy.selectDefaultModel(primaryCatalog, "worker", "pi-rpc").model, "example-provider/heavy-free");
  strategy.recordError("example-provider/heavy-free", regular("HTTP 502"), leafCtx);
  assert.equal(strategy.selectDefaultModel(primaryCatalog, "worker", "pi-rpc").model, "example-provider/paid-fallback");
});

test("M82-2: leaf non-quota fallback follows free-first TEST_LEAF_CHAIN order and paid paid-fallback only after all free cooled", () => {
  const chain = [
    "example-provider/fast-free",
    "example-provider/k-free",
    "example-provider/heavy-free",
    "example-provider/paid-fallback",
  ];
  const s = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  for (const profile of ["worker", "read-only"] as const) {
    assert.equal(s.selectDefaultModel(FULL_CATALOG, profile, "pi-rpc").model, chain[0]);
  }
  const ctx = { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" } as const;
  s.recordError(chain[0]!, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" }, ctx);
  assert.equal(s.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model, chain[1]);
  s.recordError(chain[1]!, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" }, ctx);
  assert.equal(s.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model, chain[2]);

  // Once all three free models are in cooldown, non-quota fallback reaches paid paid-fallback tail.
  const s2 = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  for (const m of chain.slice(0, 3)) {
    s2.recordError(m, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503 Service Unavailable" }, ctx);
  }
  assert.equal(s2.selectDefaultModel(FULL_CATALOG, "worker", "pi-rpc").model, "example-provider/paid-fallback");
  const recPaid = s2.recordError(chain[2]!, { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" }, ctx);
  assert.equal(recPaid.fallbackModel, "example-provider/paid-fallback", "non-quota fallback reaches paid paid-fallback only after free tier cooled");

  // Leaf chains never contain *-web models.
  assert.ok(s.getPriorityChain("worker").every((m) => !m.endsWith("-web")));
  assert.ok(s.getPriorityChain("read-only").every((m) => !m.endsWith("-web")));
});

test("M82-3: orchestrator 6-tier chain cascades in order with k-free:max first fallback and probe-back cooldown", () => {
  const expectedChain = [
    "example-provider/orch-primary-web",
    "example-provider/k-free",
    "example-provider/example-cli-web",
    "example-provider/orch-secondary",
    "example-provider/orch-tertiary",
    "example-provider/heavy-free",
  ];
  assert.deepEqual([...TEST_ORCHESTRATOR_CHAIN], expectedChain);

  let now = 1_700_000_000_000;
  const strategy = createTestStrategy({ now: () => now, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  assert.deepEqual(strategy.getPriorityChain("orchestrator"), expectedChain);
  assert.equal(strategy.selectDefaultModel(FULL_CATALOG, "orchestrator", "pi-rpc").model, "example-provider/orch-primary-web");

  const ctx = { profile: "orchestrator", catalog: FULL_CATALOG, backend: "pi-rpc" } as const;
  const regularError = { category: "UPSTREAM_5XX" as ErrorCategory, retryable: true, message: "HTTP 502 Bad Gateway" };

  const step1 = strategy.recordError("example-provider/orch-primary-web", regularError, ctx);
  assert.equal(step1.fallbackModel, "example-provider/k-free", "hard error first fallback must be k-free");
  assert.equal(step1.entry!.cooldownUntil! - step1.entry!.triggeredAt, PROBE_BACK_COOLDOWN_MS);
  assert.equal(strategy.resolveDefaultThinkingLevel("example-provider/k-free", "orchestrator", "pi-rpc"), "max");
  assert.equal(strategy.selectDefaultModel(FULL_CATALOG, "orchestrator", "pi-rpc").model, "example-provider/k-free");

  for (const model of expectedChain.slice(1, -1)) {
    strategy.recordError(model, regularError, ctx);
    assert.equal(strategy.isModelInCooldown(model, "orchestrator"), true, model);
  }
  assert.equal(strategy.selectDefaultModel(FULL_CATALOG, "orchestrator", "pi-rpc").model, "example-provider/heavy-free");

  // Data-driven legacy alias mapping (neutral 3A keeps hardcoded aliases in config, not src).
  const aliasMap = {
    "example-provider/light-slot": "example-provider/light-slot-studio",
    "light-slot": "light-slot-studio",
    "example-provider/orch-secondary-task": "example-provider/orch-secondary",
    "orch-primary-task": "orch-primary-web",
    "orch-tertiary-task": "orch-tertiary",
  };
  assert.equal(normalizeModelAlias("example-provider/light-slot", aliasMap), "example-provider/light-slot-studio");
  assert.equal(normalizeModelAlias("light-slot", aliasMap), "light-slot-studio");
  assert.equal(normalizeModelAlias("example-provider/orch-secondary-task", aliasMap), "example-provider/orch-secondary");
  assert.equal(normalizeModelAlias("orch-primary-task", aliasMap), "orch-primary-web");
  assert.equal(normalizeModelAlias("orch-tertiary-task", aliasMap), "orch-tertiary");
});

test("M82-4: free quota state machine — 5s in-place retry once on status-less quota text, then halt when free pool exhausted; 429/402 rule budget", () => {
  const statusLessQuotaMessages = [
    "免费额度已用尽",
    "免费次数已用尽",
    "次数已用尽",
    "次数用完",
    "额度用尽",
    "额度耗尽",
    "余额不足",
    "insufficient balance",
    "balance exhausted",
    "out of balance",
  ] as const;

  // Include k-free in protected free models and exclude paid k-paid.
  for (const model of ["example-provider/fast-free", "example-provider/k-free", "example-provider/heavy-free"] as const) {
    assert.equal(testIsFreeQuotaProtectedModel(model), true, model);
    for (const profile of ["worker", "read-only", "orchestrator"] as const) {
      for (const message of statusLessQuotaMessages) {
        assert.equal(isQuotaOrBillingExhaustedError(message), true, message);

        // Single-model free pool (no healthy free peers) isolates the 5s x1 + halt state machine.
        const strategy = createTestStrategy({
          now: () => 1_700_000_000_000,
          errorHandling: { freeTierModels: [model] },
        });
        assert.deepEqual(
          strategy.resolveInPlaceRetryOnError(message, 1, model, profile, "pi-rpc"),
          { delayMs: 5_000, maxRetries: 1, reason: "free_model_quota_retry" },
          `${model}/${profile}/${message}`,
        );
        assert.equal(strategy.resolveInPlaceRetryOnError(message, 0, model, profile, "pi-rpc"), undefined);
        assert.equal(strategy.resolveInPlaceRetryOnError(message, 2, model, profile, "pi-rpc"), undefined, `${model}/${profile}/${message}`);

        const decision = strategy.shouldSuppressAutoFallbackOnError(
          message,
          model,
          classifiedError(message),
          { profile, catalog: FULL_CATALOG, backend: "pi-rpc" },
        );
        assert.ok(decision && typeof decision === "object", `${model}/${profile}/${message}`);
        assert.equal(decision!.suppress, true, `${model}/${profile}/${message}`);
        assert.equal(decision!.marker, "[QUOTA_EXHAUSTED_HALTED]", `${model}/${profile}/${message}`);
        assert.equal(decision!.skipCooldown, true, `${model}/${profile}/${message}`);
        assert.match(decision!.reason ?? "", /free_model_quota_exhausted/, `${model}/${profile}/${message}`);

        assert.equal(strategy.resolveInPlaceRetryOnError(message, 1, model, profile, "agy-cli"), undefined);
        assert.equal(
          strategy.shouldSuppressAutoFallbackOnError(message, model, classifiedError(message), { profile, backend: "agy-cli" }),
          undefined,
        );
      }
    }
  }

  // Explicit HTTP 429/402 enters the error-rules 429 quota_fallback budget (8s x 5) before free mutual backup.
  const ruleStrategy = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  assert.equal(
    ruleStrategy.resolveInPlaceRetryOnError("HTTP 429 quota exceeded", 1, "example-provider/k-free", "worker", "pi-rpc")?.delayMs,
    8_000,
  );
  assert.equal(
    ruleStrategy.resolveInPlaceRetryOnError("HTTP 429 quota exceeded", 6, "example-provider/k-free", "worker", "pi-rpc"),
    undefined,
  );
  assert.equal(testIsFreeQuotaProtectedModel("example-provider/k-paid"), false);

  // Suppression also works when quota text only appears in classified.raw/summary (free pool exhausted).
  const strategy = createTestStrategy({ errorHandling: { freeTierModels: ["example-provider/heavy-free"] } });
  const suppressed = strategy.shouldSuppressAutoFallbackOnError(
    "",
    "example-provider/heavy-free",
    { category: "UNKNOWN", retryable: false, message: "upstream error", raw: "免费额度已用尽" },
    { profile: "orchestrator", backend: "pi-rpc" },
  );
  assert.equal(suppressed?.suppress, true);
  assert.equal(suppressed?.marker, QUOTA_EXHAUSTED_HALT_MARKER);

  // Pure module-level helper without healthyFreeModels mirrors halt behavior.
  const pure = resolveAutoFallbackSuppressionOnError(
    "额度耗尽",
    "example-provider/fast-free",
    classifiedError("额度耗尽"),
    { profile: "worker", backend: "pi-rpc", freeQuotaProtectedModels: ["example-provider/fast-free", "example-provider/heavy-free"] },
  );
  assert.equal(pure?.suppress, true);
  assert.equal(pure?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
});

test("M82-5: free quota retry budget is configurable via strategy options", () => {
  const strategy = createTestStrategy({
    freeQuotaMaxRetries: 2,
    freeQuotaRetryDelayMs: 50,
  });
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError("额度耗尽", 1, "example-provider/fast-free", "worker", "pi-rpc"),
    { delayMs: 50, maxRetries: 2, reason: "free_model_quota_retry" },
  );
  assert.deepEqual(
    strategy.resolveInPlaceRetryOnError("额度耗尽", 2, "example-provider/fast-free", "worker", "pi-rpc"),
    { delayMs: 50, maxRetries: 2, reason: "free_model_quota_retry" },
  );
  assert.equal(
    strategy.resolveInPlaceRetryOnError("额度耗尽", 3, "example-provider/fast-free", "worker", "pi-rpc"),
    undefined,
  );

  // Pure function honors the same options.
  assert.deepEqual(
    resolveInPlaceRetryOnError("余额不足", 1, "heavy-free", "orchestrator", "pi-rpc", {
      freeQuotaMaxRetries: 3,
      freeQuotaRetryDelayMs: 1_000,
      freeQuotaProtectedModels: ["example-provider/heavy-free"],
    }),
    { delayMs: 1_000, maxRetries: 3, reason: "free_model_quota_retry" },
  );

  // freeQuotaMaxRetries = 0 disables the in-place retry entirely.
  const disabled = createTestStrategy({ freeQuotaMaxRetries: 0 });
  assert.equal(
    disabled.resolveInPlaceRetryOnError("额度耗尽", 1, "example-provider/fast-free", "worker", "pi-rpc"),
    undefined,
  );
});

test("M82-6: heavy-free on orchestrator — regular 502 stays in orchestrator chain (free-first), quota halts when pool exhausted", () => {
  const strategy = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  const ctx = { profile: "orchestrator", catalog: FULL_CATALOG, backend: "pi-rpc" } as const;

  const regular502 = { category: "UPSTREAM_5XX" as ErrorCategory, retryable: true, message: "HTTP 502 Bad Gateway" };
  assert.equal(
    strategy.shouldSuppressAutoFallbackOnError("HTTP 502 Bad Gateway", "example-provider/heavy-free", regular502, ctx),
    undefined,
  );
  const fallback = strategy.recordError("example-provider/heavy-free", regular502, ctx);
  assert.equal(fallback.triggered, true);
  assert.ok(fallback.fallbackModel, "orchestrator regular 502 returns a chain fallback");
  assert.ok((TEST_ORCHESTRATOR_CHAIN as readonly string[]).includes(fallback.fallbackModel!), "fallback stays in TEST_ORCHESTRATOR_CHAIN");
  assert.equal(fallback.fallbackModel, "example-provider/k-free", "healthy free peer kimi is preferred before non-free chain models");

  // Quota exhaustion with exhausted free pool: suppression wins, no paid auto-fallback.
  const quotaStrategy = createTestStrategy({
    now: () => 1_700_000_000_000,
    errorHandling: { freeTierModels: ["example-provider/heavy-free"] },
  });
  const quotaDecision = quotaStrategy.shouldSuppressAutoFallbackOnError(
    "免费额度已用尽",
    "example-provider/heavy-free",
    classifiedError("免费额度已用尽"),
    ctx,
  );
  assert.ok(quotaDecision && typeof quotaDecision === "object");
  assert.equal(quotaDecision.suppress, true);
  assert.equal(quotaDecision.marker, QUOTA_EXHAUSTED_HALT_MARKER);

  // Worker role on fast-free with a regular 5xx: no suppression, free-first chain fallback to kimi.
  const workerCtx = { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" } as const;
  assert.equal(
    quotaStrategy.shouldSuppressAutoFallbackOnError("HTTP 503 Service Unavailable", "example-provider/fast-free", {
      category: "UPSTREAM_5XX",
      retryable: true,
      message: "HTTP 503 Service Unavailable",
    }, workerCtx),
    undefined,
  );
  const workerFallback = quotaStrategy.recordError(
    "example-provider/fast-free",
    { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 503 Service Unavailable" },
    workerCtx,
  );
  assert.equal(workerFallback.fallbackModel, "example-provider/k-free");
});

test("M82-7: enhanced quota patterns do not misfire on ordinary non-quota errors", () => {
  for (const quotaText of [
    "免费额度已用尽",
    "免费次数已用尽",
    "次数已用尽",
    "次数用完",
    "额度用尽",
    "额度耗尽",
    "余额不足",
    "insufficient balance",
    "balance exhausted",
    "out of balance",
    "insufficient credits",
    "credits exhausted",
  ]) {
    assert.equal(isQuotaOrBillingExhaustedError(quotaText), true, quotaText);
  }

  for (const ordinary of [
    "HTTP 502 Bad Gateway",
    "HTTP 503 Service Unavailable",
    "HTTP 500 Internal Server Error",
    "HTTP 401 Unauthorized",
    "HTTP 404 Not Found",
    "fetch failed",
    "ECONNRESET",
    "socket hang up",
    "stream disconnected before completion",
    "context length exceeded",
    'HTTP 400 thinking level "xhigh" not supported',
    "HTTP 400 invalid api key",
    "The operation was aborted",
    // Keyword counter-examples: bare numbers / nouns / status-less phrasing must NOT misfire.
    "TypeError at line 402",
    "HTTP 500 request 402 failed",
    "查询额度接口返回 HTTP 502",
    "配额查询超时 ETIMEDOUT",
    "quota service returned 502",
    "failed to parse rate limit header",
    "free tier metadata sync timeout",
    "credit balance query HTTP 503",
  ]) {
    assert.equal(isQuotaOrBillingExhaustedError(ordinary), false, ordinary);
  }
});

test("M82-9: recordError never borrows leafChain for explicit orchestrator; shouldRecoverToPreferred never switches off-chain preferred in cooldown", () => {
  const regularError = {
    category: "UPSTREAM_5XX" as ErrorCategory,
    retryable: true,
    message: "HTTP 502 Bad Gateway",
  };

  // Minor-3: explicit orchestrator profile must stay on the orchestrator chain even for a
  // model that only exists in the leaf chain, and even with a reduced catalog.
  for (const catalog of [FULL_CATALOG, FULL_CATALOG.filter((m) => m.provider === "example-provider")]) {
    const strategy = createTestStrategy({ now: () => 1_700_000_000_000, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
    const result = strategy.recordError("example-provider/fast-free", regularError, {
      profile: "orchestrator",
      catalog,
      backend: "pi-rpc",
    });
    assert.equal(result.triggered, true);
    assert.ok(result.fallbackModel, "orchestrator must still fall back within its own chain");
    assert.equal(
      result.fallbackModel === "example-provider/paid-fallback" || result.fallbackModel === "example-provider/fast-free",
      false,
      `orchestrator must never borrow leafChain, got ${result.fallbackModel}`,
    );
    assert.ok(
      (TEST_ORCHESTRATOR_CHAIN as readonly string[]).includes(result.fallbackModel!),
      `orchestrator fallback must stay inside TEST_ORCHESTRATOR_CHAIN, got ${result.fallbackModel}`,
    );
  }

  // Minor-4: off-chain explicit preferred (carbon-routed on a worker) that is still
  // cooling down must yield undefined instead of being silently switched to another model.
  let now = 1_700_000_000_000;
  const strategy = createTestStrategy({ now: () => now, errorHandling: { freeTierModels: [...TEST_FREE_QUOTA_MODELS] } });
  const workerCtx = { profile: "worker", catalog: FULL_CATALOG, backend: "pi-rpc" } as const;
  const OFF_CHAIN_PREFERRED = "example-provider/orch-secondary";
  strategy.recordError(OFF_CHAIN_PREFERRED, regularError, workerCtx);

  const binding = {
    model: "example-provider/paid-fallback",
    preferredModel: OFF_CHAIN_PREFERRED,
    fallbackFrom: OFF_CHAIN_PREFERRED,
    profile: "worker",
    backend: "pi-rpc",
  } as const;
  assert.equal(
    strategy.shouldRecoverToPreferred(binding, FULL_CATALOG),
    undefined,
    "off-chain preferred still in cooldown must not silently switch to another model",
  );

  // Once the cooldown expires the off-chain preferred is restored.
  now += strategy.cooldownMs + 1;
  assert.equal(
    strategy.shouldRecoverToPreferred(binding, FULL_CATALOG),
    OFF_CHAIN_PREFERRED,
  );
});

test("M82-8: generic role docs and README describe the data-driven scheduling & quota-protection rules; prompts stay isolated", () => {
  const workerMd = readFileSync(join(POLICY_DIR, "worker.md"), "utf8");
  const orchestratorMd = readFileSync(join(POLICY_DIR, "orchestrator.md"), "utf8");
  const proxyMd = readFileSync(join(POLICY_DIR, "proxy.md"), "utf8");
  const readmeMd = readFileSync(join(POLICY_DIR, "README.md"), "utf8");

  // Hard prompt isolation red lines: zero violations.
  assert.equal(
    /\bproxy\b|\bCEO\b|\bwatch\b/i.test(orchestratorMd),
    false,
    "orchestrator.md must have zero proxy / CEO / watch leakage",
  );
  assert.equal(
    /delegation|proxy|orchestrator|subworker|harness|pi-rpc|agy-cli|ipc|topology|subtree|委派|编排|子任务|拓扑|控制面|通信桥/i.test(
      workerMd,
    ),
    false,
    "worker.md must keep zero delegation-protocol leakage",
  );
  assert.equal(/同权双首选/.test(orchestratorMd), false);
  assert.equal(/1\s*:\s*1/.test(orchestratorMd), false);

  for (const [name, content] of [
    ["proxy.md", proxyMd],
    ["orchestrator.md", orchestratorMd],
    ["README.md", readmeMd],
  ] as const) {
    assert.match(content, /modelPolicy/, `${name} must document modelPolicy`);
    assert.match(content, /heavySlot/, `${name} must document the heavy slot`);
    assert.match(content, /rotationPools/, `${name} must document rotation pools`);
    assert.match(content, /overflow/, `${name} must document overflow scheduling`);
    assert.match(content, /cooldownRetryCyclesBeforeFallback/, `${name} must document multi-round retry cycles`);
    assert.match(content, /freeQuotaProtectedModels/, `${name} must document free-quota protection`);
    assert.match(content, /errorHandling\.rules/, `${name} must document Wave 2.5 errorHandling.rules`);
    assert.match(content, /8s\s*×\s*5/, `${name} must document Wave 2.5 8s x 5 quota retry`);
    assert.match(content, /freeTierModels/, `${name} must document Wave 2.5 freeTierModels mutual backup`);
    assert.match(content, /\[QUOTA_EXHAUSTED_HALTED\]/, `${name} must document the halt marker`);
    assert.match(content, /ask_user/, `${name} must document ask_user escalation`);
    assert.match(content, /120\s*(?:分钟|m)/, `${name} must retain the 120m quota cooldown`);
    assert.match(content, /max -> xhigh -> high -> medium -> low -> minimal -> off/, `${name} must document the thinking-level downgrade ladder`);
  }

  assert.match(proxyMd, /逐级穿透上报至前台\s*`proxy`/);
  assert.match(orchestratorMd, /向上游委托方逐级穿透上报/);
});
