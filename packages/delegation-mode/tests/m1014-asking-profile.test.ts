/**
 * M10.14 U1-B: pure Q&A no-tool `asking` profile full contract (1A–4A).
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildDelegationModePolicy,
  createModelSelectabilityPredicate,
  DelegationModelStrategy,
} from "../src/index.ts";
import { getBuildLocale } from "../src/i18n/index.ts";
import { composeLeafPrompt, resolveDelegationSystemPrompt, resolveRoleSystemPrompt } from "../src/prompt-composer.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(TESTS_DIR);
const PACKAGES_DIR = dirname(PKG_DIR);
const readPkg = (rel: string): string => readFileSync(join(PKG_DIR, rel), "utf8");
const readPolicy = (): any => JSON.parse(readPkg("policy.config.json"));

const ASK_ONE = "example-provider/ask-one";
const ASK_TWO = "example-provider/ask-two";
const CODING_PRIMARY = "example-provider/coding-primary";
const CODING_FALLBACK = "example-provider/coding-fallback";
const CATALOG = [
  { provider: "example-provider", id: "ask-one", reasoning: true, thinkingLevelMap: { high: "high" } },
  { provider: "example-provider", id: "ask-two", reasoning: true, thinkingLevelMap: { high: "high" } },
  { provider: "example-provider", id: "coding-primary", reasoning: true, thinkingLevelMap: { high: "high" } },
  { provider: "example-provider", id: "coding-fallback", reasoning: true, thinkingLevelMap: { high: "high" } },
] as const;

function createIsolatedStrategy(askingChain: readonly string[] = [ASK_ONE, ASK_TWO]): DelegationModelStrategy {
  return new DelegationModelStrategy({
    isolatedModelChainProfiles: ["asking"],
    freeQuotaProtectedModels: [ASK_ONE, ASK_TWO, CODING_PRIMARY, CODING_FALLBACK],
    modelPolicy: {
      primaryModel: CODING_PRIMARY,
      fallbackChain: [CODING_FALLBACK],
      heavySlot: { model: CODING_PRIMARY, maxConcurrent: 1 },
      rotationPools: [{ id: "coding-pool", models: [CODING_PRIMARY, CODING_FALLBACK] }],
      overflow: { primaryOverflowThreshold: 1, overflowModels: [CODING_FALLBACK] },
      errorHandling: { freeTierModels: [CODING_PRIMARY, CODING_FALLBACK] },
      freeQuotaProtectedModels: [ASK_ONE, ASK_TWO, CODING_PRIMARY, CODING_FALLBACK],
      leafFallbackModel: CODING_FALLBACK,
      profileChains: {
        orchestrator: [CODING_PRIMARY, CODING_FALLBACK],
        asking: [...askingChain],
      },
    },
    cooldownMs: 60_000,
    now: () => 1_000_000,
  });
}

test("M10.14 1A: asking profile declares pure-QA capabilities and zero tools", () => {
  const spec = readPolicy().topology.profiles.asking;
  assert.ok(spec, "asking profile must exist in policy.config.json");
  assert.equal(spec.id, "asking");
  assert.equal(spec.enabled, true);
  assert.equal(spec.promptFile, "asking.md");
  assert.equal(spec.noTools, true);
  assert.equal(spec.noExtensions, true);
  assert.equal(spec.selfCompaction, false);
  assert.equal(spec.isolatedModelChain, true);
  assert.equal(spec.branchMemoryEnabled, false);
  assert.equal(spec.branchMemoryLight, false);
  assert.equal(spec.contextPhaseControl, false);
  assert.deepEqual(spec.tools, []);
  assert.equal(spec.resident, false);
  assert.equal(spec.canSpawnChildren, false);
  assert.equal(spec.controlPlane, false);
  assert.equal(spec.readOnly, true);
});

test("M10.14 1A: 3–5 line bilingual asking.md with root zh mirror and pure pass-through", () => {
  const paths = [
    join(PKG_DIR, "locales/en/asking.md"),
    join(PKG_DIR, "locales/zh/asking.md"),
    join(PKG_DIR, "asking.md"),
  ];
  for (const file of paths) {
    assert.ok(existsSync(file), `missing ${file}`);
    const lines = readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    assert.ok(lines.length >= 3 && lines.length <= 5, `${file} must have 3–5 non-empty lines, got ${lines.length}`);
    assert.ok(/source|来源/i.test(lines.join("\n")), `${file} must mention key sources`);
  }
  assert.equal(readPkg("asking.md"), readPkg("locales/zh/asking.md"), "root asking.md must mirror locales/zh");
  assert.match(readPkg("locales/zh/asking.md"), /直接.*准确.*客观|不确定/);
  assert.match(readPkg("locales/en/asking.md"), /direct|accurate|objectively/i);

  const configCard: any = {
    primaryModel: "example-provider/coding-primary",
    fallbackChain: ["example-provider/coding-fallback"],
    errorRulesSummary: ["coding rule"],
  };
  const buildLocale = getBuildLocale();
  const expectedDefaultPrompt = readPkg(`locales/${buildLocale}/asking.md`);

  const resolved = resolveRoleSystemPrompt({ profile: "asking", backend: "pi-rpc" }, { configCard });
  assert.ok(resolved, "asking role must resolve");
  assert.equal(resolved.content, `${expectedDefaultPrompt.trimEnd()}\n`);

  const resolvedZh = resolveRoleSystemPrompt(
    { profile: "asking", backend: "pi-rpc", profileDir: join(PKG_DIR, "locales/zh") },
    { configCard },
  );
  assert.ok(resolvedZh, "asking role in zh must resolve");
  assert.equal(resolvedZh.content, `${readPkg("locales/zh/asking.md").trimEnd()}\n`);

  const resolvedEn = resolveRoleSystemPrompt(
    { profile: "asking", backend: "pi-rpc", profileDir: join(PKG_DIR, "locales/en") },
    { configCard },
  );
  assert.ok(resolvedEn, "asking role in en must resolve");
  assert.equal(resolvedEn.content, `${readPkg("locales/en/asking.md").trimEnd()}\n`);
  for (const forbidden of [
    "当前运行配置卡",
    "Active Runtime Config Card",
    "coding-primary",
    "coding rule",
    "编码规范",
    "本机私有增量层",
  ]) {
    assert.equal(resolved.content.includes(forbidden), false, `asking prompt leaked ${forbidden}`);
  }
  const genericPureQa = resolveDelegationSystemPrompt(
    { profile: "pure-qa", backend: "pi-rpc", noTools: true, noExtensions: true },
    { configCard },
  );
  assert.equal(genericPureQa, undefined, "unknown pure-QA profile without template stays undefined (no config card)");
});

test("M10.14 2A: proxy & orchestrator authorization, isolated asking topology, bilingual role docs", () => {
  const raw = readPolicy();
  const topology = raw.topology;
  assert.ok(topology.profiles.orchestrator.allowedChildProfiles.includes("asking"));
  assert.deepEqual(topology.profiles.asking.allowedParents, ["proxy", "orchestrator"]);
  assert.equal(topology.profiles.asking.canSpawnChildren, false);
  assert.equal(topology.profiles.asking.resident, false);
  assert.equal(topology.profiles.asking.allowedChildProfiles, undefined);

  for (const locale of ["en", "zh"] as const) {
    for (const role of ["proxy.md", "orchestrator.md"] as const) {
      const text = readPkg(`locales/${locale}/${role}`);
      assert.ok(text.includes("asking"), `locales/${locale}/${role} must describe asking profile`);
      assert.match(text, /tool-free|无工具/);
    }
    const daemon = readPkg(`locales/${locale}/daemon.md`);
    assert.equal((daemon.match(/^## /gm) ?? []).length, 15, `${locale}/daemon.md must keep 15 chapters`);
    const workerDisk = readPkg(`locales/${locale}/worker.md`);
    assert.equal(
      workerDisk,
      composeLeafPrompt("worker", "pi-rpc", { profileDir: join(PKG_DIR, "locales", locale) }).content,
      `${locale}/worker.md must stay byte-identical to composeLeafPrompt`,
    );
  }
  assert.equal(readPkg("proxy.md"), readPkg("locales/zh/proxy.md"));
  assert.equal(readPkg("orchestrator.md"), readPkg("locales/zh/orchestrator.md"));
});

test("M10.14 3A: isolatedModelChain never falls back into coding pool on empty/all-cooled chain", () => {
  const empty = createIsolatedStrategy([]);
  const emptySelection = empty.selectDefaultModel(CATALOG, "asking", "pi-rpc");
  assert.equal(emptySelection.model, undefined);
  assert.equal(emptySelection.reason, "isolated_model_chain_empty");
  assert.deepEqual(empty.getPriorityChain("asking"), []);

  const strategy = createIsolatedStrategy();
  assert.equal(strategy.selectDefaultModel(CATALOG, "asking", "pi-rpc").model, ASK_ONE);
  assert.equal(strategy.selectDefaultModel(CATALOG, "orchestrator", "pi-rpc").model, CODING_PRIMARY);

  const err = { category: "UPSTREAM_5XX" as const, retryable: true, message: "HTTP 503" };
  const first = strategy.recordError(ASK_ONE, err, { profile: "asking", backend: "pi-rpc", catalog: CATALOG });
  assert.equal(first.triggered, true);
  assert.equal(first.fallbackModel, ASK_TWO, "in-chain fallback only");
  const second = strategy.recordError(ASK_TWO, err, { profile: "asking", backend: "pi-rpc", catalog: CATALOG });
  assert.equal(second.triggered, true);
  assert.equal(second.fallbackModel, undefined, "chain exhausted: no coding-pool fallback");

  const exhausted = strategy.selectDefaultModel(CATALOG, "asking", "pi-rpc");
  assert.equal(exhausted.model, undefined);
  assert.equal(exhausted.reason, "all_models_in_cooldown");
  assert.deepEqual(strategy.getPriorityChain("asking"), [ASK_ONE, ASK_TWO]);
  assert.equal(strategy.shouldRecoverToPreferred({ profile: "asking", backend: "pi-rpc", model: ASK_ONE, fallbackFrom: ASK_ONE }), undefined);
});

test("M10.14 3A: error rule actions & quota suppression stay strictly inside isolated chain", () => {
  const strategy = createIsolatedStrategy();
  const catalog = CATALOG;
  const quotaErr = { category: "RATE_LIMIT" as const, retryable: true, message: "HTTP 429 quota exhausted" };

  const ruleFallback = strategy.resolveFallbackForRuleAction({
    action: "fallback_and_recover",
    failedModel: ASK_ONE,
    profile: "asking",
    backend: "pi-rpc",
    catalog,
  });
  assert.equal(ruleFallback.model, ASK_TWO);

  strategy.recordError(ASK_TWO, quotaErr, { profile: "asking", backend: "pi-rpc", catalog });
  const quotaFallback = strategy.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: ASK_ONE,
    profile: "asking",
    backend: "pi-rpc",
    catalog,
  });
  assert.equal(quotaFallback.halt, true, "isolated chain halts rather than borrowing coding free pool");
  assert.equal(quotaFallback.model, undefined);

  const studio = strategy.resolveFallbackForRuleAction({
    action: "studio_hold_and_recover",
    failedModel: ASK_ONE,
    profile: "asking",
    backend: "pi-rpc",
    catalog,
  });
  assert.equal(studio.halt, true, "isolated chain must not borrow an off-chain studio pair");
  assert.equal(studio.model, undefined);

  const suppressed = strategy.shouldSuppressAutoFallbackOnError("HTTP 429 quota exhausted", ASK_ONE, quotaErr, {
    profile: "asking",
    backend: "pi-rpc",
    freeQuotaProtectedModels: [ASK_ONE, CODING_PRIMARY, CODING_FALLBACK],
  });
  assert.equal(suppressed?.suppress, true);
  assert.match(suppressed?.reason ?? "", /isolated_model_chain_quota_halt/);
});

test("M10.14 4A: isModelSelectable allows free manual switching on asking; policy wiring is pure pass-through", () => {
  const topology = readPolicy().topology;
  const predicate = createModelSelectabilityPredicate({ topology });
  // Coding leaves prohibit *-web normalization; asking is exempt so mixer can pick any selectable model.
  assert.equal(predicate({ profile: "asking", backend: "pi-rpc", modelId: "example-provider/ask-web" }), true);
  assert.equal(predicate({ profile: "asking", backend: "pi-rpc", modelId: "example-provider/any-model" }), true);
  assert.equal(predicate({ profile: "asking", backend: "agy-cli", modelId: "agy/example" }), true);

  const policy = buildDelegationModePolicy({ config: readPolicy() });
  assert.equal(policy.topology.profiles.asking?.isolatedModelChain, true);
  const strategy = policy.modelStrategy as DelegationModelStrategy;
  assert.equal(strategy.isIsolatedModelChainProfile("asking"), true);
  const buildLocale = getBuildLocale();
  const expectedDefaultPrompt = readPkg(`locales/${buildLocale}/asking.md`);

  const prompt = policy.resolveSystemPrompt?.({ profile: "asking", backend: "pi-rpc", workerName: "ask-1", profileDir: join(PKG_DIR, "locales", buildLocale), readOnly: true, tools: [] });
  const promptText = typeof prompt === "string" ? prompt : prompt?.content;
  assert.ok(promptText);
  assert.equal(promptText, `${expectedDefaultPrompt.trimEnd()}\n`);
  assert.equal(promptText.includes("当前运行配置卡"), false);
  assert.equal(promptText.includes("Active Runtime Config Card"), false);

  const promptZh = policy.resolveSystemPrompt?.({ profile: "asking", backend: "pi-rpc", workerName: "ask-1", profileDir: join(PKG_DIR, "locales/zh"), readOnly: true, tools: [] });
  assert.equal(typeof promptZh === "string" ? promptZh : promptZh?.content, `${readPkg("locales/zh/asking.md").trimEnd()}\n`);

  const promptEn = policy.resolveSystemPrompt?.({ profile: "asking", backend: "pi-rpc", workerName: "ask-1", profileDir: join(PKG_DIR, "locales/en"), readOnly: true, tools: [] });
  assert.equal(typeof promptEn === "string" ? promptEn : promptEn?.content, `${readPkg("locales/en/asking.md").trimEnd()}\n`);
});

test("M10.14 red lines: zero private model names, personal paths or local MCP names in packages/delegation-mode/**", () => {
  const forbiddenPatterns = [
    new RegExp(["Work", "Buddy/"].join("")),
    new RegExp(["Gemini-", "web2api/"].join("")),
    new RegExp(["C:", "/Users/"].join("")),
    new RegExp(["D:", "/workspace/"].join("")),
    new RegExp(["mcp", "__psil__"].join("")),
  ];
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-dev") continue;
        out.push(...walk(full));
      } else if (entry.isFile() && /\.(ts|js|mjs|json|md)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  };
  const hits: string[] = [];
  for (const file of walk(PKG_DIR)) {
    const text = readFileSync(file, "utf8");
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(text)) hits.push(`${file}: ${pattern}`);
    }
  }
  assert.deepEqual(hits, [], `forbidden private literals in packages/delegation-mode/**: ${hits.join(", ")}`);
});
