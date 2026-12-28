import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {DelegationModelStrategy, isQuotaOrBillingExhaustedError, isThinkingUnsupportedHttp400, QUOTA_EXHAUSTED_COOLDOWN_MS, resolveInPlaceRetryOnError, resolveThinkingDowngradeOnError, type ErrorCategory, type ModelCatalogEntry} from "../src/index.ts";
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

const CATALOG: ModelCatalogEntry[] = [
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

const QUOTA_MESSAGES = [
  "HTTP 429 quota exceeded",
  "HTTP 429 quota_exhausted",
  '400: {"message":"insufficient_quota","type":"invalid_request_error"}',
  "HTTP 403 RESOURCE_EXHAUSTED",
  "HTTP 429 daily limit reached",
  "rate_limit_exceeded",
  "free tier quota exhausted",
  "HTTP 402 payment required",
  "免费额度已用尽",
  "额度耗尽",
  "配额不足",
] as const;

function withCleanQuotaEnv<T>(fn: () => T): T {
  const saved = process.env.PI_DELEGATION_QUOTA_COOLDOWN_MINUTES;
  delete process.env.PI_DELEGATION_QUOTA_COOLDOWN_MINUTES;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.PI_DELEGATION_QUOTA_COOLDOWN_MINUTES;
    else process.env.PI_DELEGATION_QUOTA_COOLDOWN_MINUTES = saved;
  }
}

test("M8-1: dual-primary leaf chain (3 tiers) and 5-tier orchestrator chain (carbon probe-back)", () => {
  withCleanQuotaEnv(() => {
    assert.deepEqual([...TEST_LEAF_CHAIN], [
      "example-provider/fast-free",
      "example-provider/k-free",
      "example-provider/heavy-free",
      "example-provider/paid-fallback",
    ]);
    assert.deepEqual([...TEST_ORCHESTRATOR_CHAIN], [
      "example-provider/orch-primary-web",
      "example-provider/k-free",
      "example-provider/example-cli-web",
      "example-provider/orch-secondary",
      "example-provider/orch-tertiary",
      "example-provider/heavy-free",
    ]);
    assert.equal(TEST_EXPLICIT_LIGHT_MODEL, "example-provider/light-slot-studio");
    assert.equal(TEST_LEGACY_LIGHT_MODEL, "example-provider/orch-tertiary");

    const strategy = createTestStrategy({ now: () => 1_700_000_000_000 });
    assert.equal(strategy.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, "example-provider/fast-free");
    assert.equal(strategy.selectDefaultModel(CATALOG, "read-only", "pi-rpc").model, "example-provider/fast-free");
    assert.equal(
      strategy.selectDefaultModel(CATALOG, "orchestrator", "pi-rpc").model,
      "example-provider/orch-primary-web",
    );
    assert.equal(strategy.quotaCooldownMs, 7_200_000);
    assert.equal(QUOTA_EXHAUSTED_COOLDOWN_MS, 7_200_000);
  });
});

test("M8-2: measured thinking HTTP 400 (level not supported / valid levels) matches, downgrades and skips in-place retry", () => {
  const realError =
    '400: {"message":"level \\"xhigh\\" not supported, valid levels: high","type":"invalid_request_error"}';
  assert.equal(isThinkingUnsupportedHttp400(realError), true);
  assert.equal(
    resolveThinkingDowngradeOnError(realError, "xhigh", "example-provider/fast-free", "pi-rpc"),
    "high",
  );
  assert.equal(
    resolveInPlaceRetryOnError(realError, 1, "example-provider/fast-free", "worker", "pi-rpc"),
    undefined,
  );
  const strategy = createTestStrategy();
  assert.equal(strategy.resolveThinkingDowngradeOnError(realError, "xhigh", "m", "pi-rpc"), "high");
  assert.equal(isThinkingUnsupportedHttp400("HTTP 400 bad request"), false);
});

test("M8-3: quota/free-tier exhaustion keeps 120m cooldown; M8.2 free models retry once in place then halt", () => {
  withCleanQuotaEnv(() => {
    for (const message of QUOTA_MESSAGES) {
      assert.equal(isQuotaOrBillingExhaustedError(message), true, message);
      const has429Or402 = /\b(?:429|402)\b/.test(message);
      if (has429Or402) {
        // Rule 3: explicit 429/402 gets 8s x 5 with free-tier mutual backup before halt.
        assert.deepEqual(
          resolveInPlaceRetryOnError(message, 1, "example-provider/fast-free", "worker", "pi-rpc", { freeQuotaProtectedModels: TEST_FREE_QUOTA_MODELS }),
          { delayMs: 8_000, maxRetries: 5, reason: "rate_limit_or_quota_429" },
          message,
        );
        assert.equal(
          resolveInPlaceRetryOnError(message, 6, "example-provider/fast-free", "worker", "pi-rpc", { freeQuotaProtectedModels: TEST_FREE_QUOTA_MODELS }),
          undefined,
          message,
        );
      } else {
        // Bare free-model quota exhaustion: 5s x 1, then [QUOTA_EXHAUSTED_HALTED].
        assert.deepEqual(
          resolveInPlaceRetryOnError(message, 1, "example-provider/fast-free", "worker", "pi-rpc", { freeQuotaProtectedModels: TEST_FREE_QUOTA_MODELS }),
          { delayMs: 5_000, maxRetries: 1, reason: "free_model_quota_retry" },
          message,
        );
        assert.equal(
          resolveInPlaceRetryOnError(message, 2, "example-provider/fast-free", "worker", "pi-rpc"),
          undefined,
          message,
        );
      }
      // Non-free models still skip in-place retry on quota exhaustion.
      assert.equal(
        resolveInPlaceRetryOnError(message, 1, "example-provider/orch-primary", "worker", "pi-rpc"),
        undefined,
        message,
      );

      let now = 1_700_000_000_000;
      const strategy = createTestStrategy({ now: () => now });
      const result = strategy.recordError(
        "example-provider/fast-free",
        { category: "UNKNOWN", retryable: false, message, raw: `raw:${message}`, summary: message },
        { profile: "worker", catalog: CATALOG, backend: "pi-rpc" },
      );
      assert.equal(result.triggered, true, message);
      assert.equal(result.fallbackModel, "example-provider/k-free", message);
      assert.equal(result.entry!.cooldownUntil - result.entry!.triggeredAt, 7_200_000, message);
      assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), true, message);
      assert.match(result.entry!.reason, /^QUOTA_EXHAUSTED:/, message);

      const binding = {
        model: "example-provider/k-free",
        preferredModel: "example-provider/fast-free",
        fallbackFrom: "example-provider/fast-free",
        profile: "worker",
        backend: "pi-rpc",
      };
      now += 119 * 60_000;
      assert.equal(strategy.shouldRecoverToPreferred(binding, CATALOG), undefined, message);
      assert.equal(strategy.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, "example-provider/k-free", message);

      now += 60_000 + 1;
      assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), false, message);
      assert.equal(
        strategy.shouldRecoverToPreferred(binding, CATALOG),
        "example-provider/fast-free",
        message,
      );
    }
  });
});

test("M8-4: quota cascade fast-free -> paid-fallback and auto-recovery (2-tier compatibility fallback when mock CATALOG omits fast-alt)", () => {
  withCleanQuotaEnv(() => {
    let now = 1_700_000_000_000;
    const strategy = createTestStrategy({ now: () => now });
    const classified = {
      category: "UNKNOWN" as ErrorCategory,
      retryable: false,
      message: "免费额度已用尽",
      raw: "quota_exhausted",
    };
    const ctx = { profile: "worker", catalog: CATALOG, backend: "pi-rpc" } as const;

    // 1A free-tier mutual backup (3-free pool: fast-free -> k-free -> heavy-free -> paid paid-fallback).
    strategy.recordError("example-provider/k-free", classified, ctx);
    const first = strategy.recordError("example-provider/fast-free", classified, ctx);
    assert.equal(first.fallbackModel, "example-provider/heavy-free");
    const second = strategy.recordError("example-provider/heavy-free", classified, ctx);
    assert.equal(second.fallbackModel, "example-provider/paid-fallback");
    const third = strategy.recordError("example-provider/paid-fallback", classified, ctx);
    assert.equal(third.fallbackModel, undefined);
    assert.equal(third.entry!.fallbackModel, "");
    assert.equal(third.entry!.cooldownUntil - third.entry!.triggeredAt, 7_200_000);
    assert.equal(strategy.getActiveCooldowns().length, 4);
    assert.equal(
      strategy.selectDefaultModel(CATALOG, "worker", "pi-rpc").reason,
      "all_models_in_cooldown",
    );

    now += 120 * 60_000;
    assert.equal(strategy.getActiveCooldowns().length, 0);
    assert.equal(strategy.selectDefaultModel(CATALOG, "worker", "pi-rpc").model, "example-provider/fast-free");
  });
});

test("M8-5: ordinary 5xx / timeout keep the regular 8m cooldown", () => {
  withCleanQuotaEnv(() => {
    for (const sample of [
      { category: "UPSTREAM_5XX" as ErrorCategory, message: "HTTP 503 Service Unavailable" },
      { category: "TIMEOUT" as ErrorCategory, message: "upstream timeout after 30s" },
    ]) {
      let now = 1_700_000_000_000;
      const strategy = createTestStrategy({ now: () => now });
      const result = strategy.recordError(
        "example-provider/fast-free",
        { ...sample, retryable: true },
        { profile: "worker", catalog: CATALOG, backend: "pi-rpc" },
      );
      assert.equal(result.triggered, true, sample.message);
      assert.equal(result.entry!.cooldownUntil - result.entry!.triggeredAt, 8 * 60_000, sample.message);
      assert.equal(result.fallbackModel, "example-provider/k-free");
      now += 8 * 60_000 - 1;
      assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), true);
      now += 1;
      assert.equal(strategy.isModelInCooldown("example-provider/fast-free"), false);
    }
  });
});

test("M8-6: explicit helium-task / neon-routed / legacy hydrogen-routed leaf errors fall precisely to example-provider/paid-fallback", () => {
  withCleanQuotaEnv(() => {
    for (const model of [
      TEST_EXPLICIT_LIGHT_MODEL,
      TEST_ORCHESTRATOR_CHAIN[0],
      TEST_LEGACY_LIGHT_MODEL,
    ]) {
      for (const profile of ["worker", "read-only", undefined] as const) {
        const strategy = createTestStrategy({ now: () => 1_700_000_000_000 });
        const result = strategy.recordError(
          model,
          { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
          { ...(profile ? { profile } : {}), catalog: CATALOG, backend: "pi-rpc" },
        );
        assert.equal(result.triggered, true, `${model}/${profile}`);
        assert.equal(result.fallbackModel, "example-provider/fast-free", `${model}/${profile}`);
      }
    }
  });
});

test("M8-7 / M10.7-Track2-3: policy.config.json allowlists handbook_update only for frontstage + orchestrator, memory_query/phase_transition for light-mode leaves", () => {
  const raw = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8")) as Record<string, any>;
  assert.ok(raw.frontstageTools.includes("handbook_update"), "frontstageTools must include handbook_update");
  assert.ok(raw.frontstageTools.includes("memory_query"), "frontstageTools must include memory_query");
  assert.equal(raw.frontstageTools.includes("phase_transition"), false, "frontstageTools must never include phase_transition");
  assert.ok(
    raw.topology.profiles.orchestrator.tools.includes("handbook_update"),
    "orchestrator.tools must include handbook_update",
  );
  assert.ok(
    raw.topology.profiles.orchestrator.tools.includes("memory_query"),
    "orchestrator.tools must include memory_query",
  );
  assert.equal(raw.topology.profiles.orchestrator.tools.includes("phase_transition"), false);
  assert.equal(raw.topology.profiles.orchestrator.branchMemoryLight, undefined);
  assert.equal(raw.topology.profiles.orchestrator.contextPhaseControl, undefined);
  assert.equal(raw.topology.profiles.daemon.branchMemoryLight, undefined);
  assert.equal(raw.topology.profiles.daemon.contextPhaseControl, undefined);
  for (const profile of ["worker", "read-only"] as const) {
    const spec = raw.topology.profiles[profile];
    assert.equal(spec.branchMemoryLight, true, `${profile} must enable branchMemoryLight`);
    assert.equal(spec.contextPhaseControl, true, `${profile} must enable contextPhaseControl`);
    assert.ok(spec.tools.includes("memory_query"), `${profile}.tools must include memory_query`);
    assert.ok(spec.tools.includes("phase_transition"), `${profile}.tools must include phase_transition`);
    assert.equal(spec.tools.includes("handbook_update"), false, `${profile}.tools must NOT include handbook_update`);
  }
  for (const tool of ["memory_query", "handbook_update", "phase_transition"]) {
    assert.equal(raw.topology.profiles.daemon.tools.includes(tool), false, `${tool} must NOT be in daemon.tools`);
  }
});

test("M8-8: prompts stay role-isolated and document M8 dual-first / quota / handbook / memory collaboration", () => {
  const workerMd = readFileSync(join(POLICY_DIR, "worker.md"), "utf8");
  const orchestratorMd = readFileSync(join(POLICY_DIR, "orchestrator.md"), "utf8");
  const proxyMd = readFileSync(join(POLICY_DIR, "proxy.md"), "utf8");
  const readmeMd = readFileSync(join(POLICY_DIR, "README.md"), "utf8");

  assert.equal(
    /delegation|proxy|orchestrator|subworker|harness|pi-rpc|agy-cli|ipc|topology|subtree|委派|编排|子任务|拓扑|控制面|通信桥/i.test(
      workerMd,
    ),
    false,
    "worker.md must keep zero delegation-protocol leakage",
  );
  assert.equal(
    /\bproxy\b|\bCEO\b|\bwatch\b/i.test(orchestratorMd),
    false,
    "orchestrator.md must keep zero proxy / CEO / watch leakage",
  );

  for (const [name, content] of [
    ["proxy.md", proxyMd],
    ["orchestrator.md", orchestratorMd],
    ["README.md", readmeMd],
  ] as const) {
    assert.match(content, /120\s*(?:分钟|m)/, `${name} must document the 120m quota cooldown`);
    assert.match(content, /memory_query/, `${name} must document memory_query`);
    assert.match(content, /handbook_update/, `${name} must document handbook_update`);
    assert.match(content, /\[Branch Handbook\]/, `${name} must document [Branch Handbook]`);
    assert.equal(
      /7_200_000/.test(content),
      false,
      `${name} must not retain the obsolete lease literal 7_200_000`,
    );
  }
  assert.match(readmeMd, /example-provider\/fast-free/, "README.md must keep synthetic example modelPolicy");
  for (const [name, content] of [
    ["proxy.md", proxyMd],
    ["orchestrator.md", orchestratorMd],
  ] as const) {
    assert.equal(/1\s*:\s*1/.test(content), false, `${name} must not retain the obsolete 1:1 split`);
    assert.equal(/fast-alt/.test(content), false, `${name} must drop obsolete fast-alt`);
    assert.equal(/light-slot/.test(content), false, `${name} must drop obsolete light-slot`);
    assert.match(content, /discard/, `${name} must document the no-discard rescue boundary`);
  }
});

test("M8-9: handbook dual-layer physical isolation, anti-recency guardrail, collection guidance and no-read direct-write", () => {
  const proxyMd = readFileSync(join(POLICY_DIR, "proxy.md"), "utf8");
  const orchestratorMd = readFileSync(join(POLICY_DIR, "orchestrator.md"), "utf8");
  const readmeMd = readFileSync(join(POLICY_DIR, "README.md"), "utf8");
  const workerMd = readFileSync(join(POLICY_DIR, "worker.md"), "utf8");

  // The obsolete frontstage self-restriction must be gone.
  assert.equal(
    proxyMd.includes("不越级改写分支手册"),
    false,
    "proxy.md must drop the obsolete '不越级改写分支手册' restriction",
  );

  // Role isolation stays 100% strict (unchanged hard red lines).
  assert.equal(
    /\bproxy\b|\bCEO\b|\bwatch\b/i.test(orchestratorMd),
    false,
    "orchestrator.md must keep zero proxy / CEO / watch leakage",
  );
  assert.equal(
    /delegation|proxy|orchestrator|subworker|harness|pi-rpc|agy-cli|ipc|topology|subtree|委派|编排|子任务|拓扑|控制面|通信桥/i.test(
      workerMd,
    ),
    false,
    "worker.md must keep zero delegation-protocol leakage",
  );

  // Shared handbook contracts required in both frontstage and orchestrator prompts.
  for (const [name, content] of [
    ["proxy.md", proxyMd],
    ["orchestrator.md", orchestratorMd],
  ] as const) {
    assert.match(content, /物理隔离/, `${name} must document physical isolation`);
    assert.match(content, /各自自治/, `${name} must document autonomous self-maintenance`);
    assert.match(content, /近因/, `${name} must document the anti-recency guardrail`);
    assert.match(content, /重心/, `${name} must document no focus-shift from the current task`);
    assert.match(content, /免\s*`read`\s*直写/, `${name} must document no-read direct write`);
    assert.match(content, /replace_section/, `${name} must document replace_section`);
    assert.match(content, /append_item/, `${name} must document append_item`);
    assert.match(content, /remove_item/, `${name} must document remove_item`);
    assert.match(content, /action\s*[:=]\s*"?read"?/, `${name} must forbid a pre-update action="read"`);
    assert.match(content, /常用项目目录/, `${name} must document common project directories`);
    assert.match(content, /关键文件地址/, `${name} must document key file addresses`);
    assert.match(content, /高频概念词汇释义/, `${name} must document a high-frequency glossary`);
    assert.match(content, /默会约定/, `${name} must document tacit conventions`);
    assert.match(content, /默会习惯/, `${name} must document tacit collaboration habits`);
  }

  // Frontstage-specific: main-session self-maintenance + scope propagation.
  assert.match(proxyMd, /主会话自身/, "proxy.md must document main-session self-maintenance");
  assert.match(proxyMd, /delegate_task\(scope\)/, "proxy.md must document scope pass-through");

  // Orchestrator-specific: own orchestration session + upstream-only terminology + refresh triggers.
  assert.match(orchestratorMd, /自身编排会话/, "orchestrator.md must reference its own orchestration session");
  assert.match(orchestratorMd, /上游委派单|上游委托方/, "orchestrator.md must use upstream terminology");
  assert.match(
    orchestratorMd,
    /上游委派变更|代码事实证伪|悬置项闭环/,
    "orchestrator.md must document proactive refresh triggers",
  );

  // README mirrors the dual-layer autonomy, protocol injection, anti-recency guardrail and no-read mechanism.
  assert.match(readmeMd, /物理隔离/, "README.md must document physical isolation");
  assert.match(readmeMd, /双层各自自治/, "README.md must document dual-layer autonomy");
  assert.match(readmeMd, /System Prompt/, "README.md must document System Prompt protocol injection");
  assert.match(readmeMd, /近因/, "README.md must document the anti-recency guardrail");
  assert.match(readmeMd, /免\s*`read`\s*直写/, "README.md must document no-read direct write");
  assert.match(readmeMd, /常用项目目录/, "README.md must document common project directories");
  assert.match(readmeMd, /高频概念词汇释义/, "README.md must document a high-frequency glossary");
  assert.match(readmeMd, /默会习惯/, "README.md must document tacit collaboration habits");
  assert.match(readmeMd, /空态仅单行|单行提示/, "README.md must document the empty-state single-line mount");
});
