import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { applyOverridesToPolicy } from "../src/daemon-runtime.ts";
import { getMessages } from "../src/i18n/index.ts";
import { buildDelegationModePolicy } from "../src/index.ts";
import {
  DelegationModelStrategy,
  QUOTA_EXHAUSTED_HALT_MARKER,
  type ModelCatalogEntry,
} from "../src/model-strategy.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(TESTS_DIR);

const SAMPLE_CATALOG: ModelCatalogEntry[] = [
  { provider: "synth", id: "free-a", reasoning: true },
  { provider: "synth", id: "free-b", reasoning: true },
  { provider: "synth", id: "free-c", reasoning: true },
  { provider: "synth", id: "paid-x", reasoning: true },
  { provider: "synth", id: "paid-y", reasoning: true },
  { provider: "synth", id: "orch-1", reasoning: true },
  { provider: "synth", id: "orch-2", reasoning: true },
];

function createStrategy(nowRef = { t: 1_700_000_000_000 }): DelegationModelStrategy {
  return new DelegationModelStrategy({
    now: () => nowRef.t,
    modelPolicy: {
      primaryModel: "synth/free-a",
      fallbackChain: ["synth/free-a", "synth/free-b", "synth/paid-x"],
      freeQuotaProtectedModels: ["synth/free-a", "synth/free-b", "synth/free-c"],
      profileChains: {
        orchestrator: ["synth/orch-1", "synth/orch-2", "synth/paid-y"],
        worker: ["synth/free-a", "synth/free-b", "synth/paid-x"],
      },
    },
    errorHandling: {
      freeTierModels: ["synth/free-a", "synth/free-b", "synth/free-c"],
    },
  });
}

test("M1015-U1-B: single-instance worker fallback override isolates target worker without polluting siblings", () => {
  const strategy = createStrategy();

  // Compressed arbitrary order (e.g. [#2, #5, #6]) with duplicates & whitespace
  strategy.setWorkerFallbackOverride("worker-alpha", [
    " synth/free-c ",
    "synth/paid-y",
    "synth/free-c",
    "synth/free-b",
  ]);

  assert.deepEqual(strategy.getWorkerFallbackOverride("worker-alpha"), [
    "synth/free-c",
    "synth/paid-y",
    "synth/free-b",
  ]);
  assert.equal(strategy.getWorkerFallbackOverride("worker-beta"), undefined);

  // Effective chains diverge per instance
  assert.deepEqual(strategy.getEffectiveFallbackChain("worker", "worker-alpha"), [
    "synth/free-c",
    "synth/paid-y",
    "synth/free-b",
  ]);
  assert.deepEqual(strategy.getEffectiveFallbackChain("worker", "worker-beta"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);

  // selectDefaultModel honors worker override only for worker-alpha
  assert.equal(
    strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc", { workerName: "worker-alpha" })
      .model,
    "synth/free-c",
  );
  assert.equal(
    strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc", { workerName: "worker-beta" })
      .model,
    "synth/free-a",
  );

  // Non-quota 5xx fallback follows worker-alpha's custom order without touching worker-beta
  const alphaErr = strategy.recordError(
    "synth/free-c",
    { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" },
    { profile: "worker", workerName: "worker-alpha", catalog: SAMPLE_CATALOG },
  );
  assert.equal(alphaErr.triggered, true);
  assert.equal(alphaErr.fallbackModel, "synth/paid-y");

  const betaErr = strategy.recordError(
    "synth/free-a",
    { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" },
    { profile: "worker", workerName: "worker-beta", catalog: SAMPLE_CATALOG },
  );
  assert.equal(betaErr.triggered, true);
  assert.equal(betaErr.fallbackModel, "synth/free-b");

  // Empty array clears the single-instance override and restores profile chain
  strategy.setWorkerFallbackOverride("worker-alpha", []);
  assert.equal(strategy.getWorkerFallbackOverride("worker-alpha"), undefined);
  assert.deepEqual(strategy.getEffectiveFallbackChain("worker", "worker-alpha"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
});

test("M1015-U1-B: profile-level fallback chain override updates profileChains and resets cleanly on empty array", () => {
  const strategy = createStrategy();

  strategy.setProfileFallbackChain("worker", [
    "synth/free-b",
    "synth/free-c",
    "synth/free-b",
    "synth/paid-y",
  ]);

  assert.deepEqual(strategy.getProfileFallbackChain("worker"), [
    "synth/free-b",
    "synth/free-c",
    "synth/paid-y",
  ]);
  assert.deepEqual(strategy.getPriorityChain("worker"), [
    "synth/free-b",
    "synth/free-c",
    "synth/paid-y",
  ]);
  assert.deepEqual(strategy.getProfileChains().worker, [
    "synth/free-b",
    "synth/free-c",
    "synth/paid-y",
  ]);
  assert.equal(
    strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc").model,
    "synth/free-b",
  );

  // Worker override still takes precedence over profile override
  strategy.setWorkerFallbackOverride("worker-special", ["synth/free-c", "synth/paid-x"]);
  assert.equal(
    strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc", { workerName: "worker-special" })
      .model,
    "synth/free-c",
  );
  assert.equal(
    strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc", { workerName: "worker-other" })
      .model,
    "synth/free-b",
  );

  // Empty array restores baseline profile chain
  strategy.setProfileFallbackChain("worker", []);
  assert.deepEqual(strategy.getProfileFallbackChain("worker"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  // Worker override remains independent until cleared
  assert.deepEqual(strategy.getWorkerFallbackOverride("worker-special"), [
    "synth/free-c",
    "synth/paid-x",
  ]);
  strategy.clearWorkerFallbackOverride("worker-special");
  assert.equal(strategy.getWorkerFallbackOverride("worker-special"), undefined);
});

test("M1015-U1-B: custom worker & profile fallback chains strictly preserve free-tier [QUOTA_EXHAUSTED_HALTED] protection", () => {
  const strategy = createStrategy();

  // Put paid model right after free-a in both profile & worker custom orders
  strategy.setProfileFallbackChain("worker", ["synth/free-a", "synth/paid-x", "synth/free-c"]);
  strategy.setWorkerFallbackOverride("worker-1", ["synth/free-a", "synth/paid-y", "synth/free-c"]);

  // Step 1: free-a hits 429 quota; free-c is still healthy -> mutual backup picks free-c (NEVER paid-y)
  const firstRuleRes = strategy.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: "synth/free-a",
    profile: "worker",
    workerName: "worker-1",
    catalog: SAMPLE_CATALOG,
  });
  assert.equal(firstRuleRes.halt, undefined);
  assert.equal(firstRuleRes.nextModel, "synth/free-c");

  // Step 2: cool down all free-tier peers (free-a, free-b, free-c)
  for (const freeModel of ["synth/free-a", "synth/free-b", "synth/free-c"]) {
    strategy.recordError(
      freeModel,
      { category: "RATE_LIMIT", retryable: true, message: "HTTP 429 quota exceeded" },
      { profile: "worker", workerName: "worker-1", catalog: SAMPLE_CATALOG },
    );
  }

  // Even though paid-y / paid-x are healthy in the custom worker & profile chains,
  // quota_fallback and shouldSuppressAutoFallbackOnError MUST halt with [QUOTA_EXHAUSTED_HALTED].
  const workerHalt = strategy.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: "synth/free-a",
    profile: "worker",
    workerName: "worker-1",
    catalog: SAMPLE_CATALOG,
  });
  assert.equal(workerHalt.halt, true);
  assert.equal(workerHalt.marker, QUOTA_EXHAUSTED_HALT_MARKER);
  assert.equal(workerHalt.nextModel, undefined);

  const profileHalt = strategy.resolveFallbackForRuleAction({
    action: "quota_fallback",
    failedModel: "synth/free-a",
    profile: "worker",
    catalog: SAMPLE_CATALOG,
  });
  assert.equal(profileHalt.halt, true);
  assert.equal(profileHalt.marker, QUOTA_EXHAUSTED_HALT_MARKER);
  assert.equal(profileHalt.nextModel, undefined);

  const suppressDecision = strategy.shouldSuppressAutoFallbackOnError(
    "HTTP 429 rate limit exceeded: free quota exhausted",
    "synth/free-a",
    { category: "RATE_LIMIT", retryable: true, message: "free quota exhausted" },
    { profile: "worker", workerName: "worker-1", catalog: SAMPLE_CATALOG },
  );
  assert.equal(suppressDecision?.suppress, true);
  assert.equal(suppressDecision?.marker, QUOTA_EXHAUSTED_HALT_MARKER);
});

test("M1015-U1-B: applyOverridesToPolicy preserves worker/profile fallback overrides and exposes methods", () => {
  const strategy = createStrategy();
  strategy.setProfileFallbackChain("orchestrator", ["synth/orch-2", "synth/orch-1"]);
  strategy.setWorkerFallbackOverride("w-hot", ["synth/free-c", "synth/free-a"]);

  const basePolicy = buildDelegationModePolicy({ modelStrategy: strategy });
  const effectivePolicy = applyOverridesToPolicy(basePolicy, [], strategy);

  assert.equal(typeof effectivePolicy.modelStrategy?.setWorkerFallbackOverride, "function");
  assert.equal(typeof effectivePolicy.modelStrategy?.getWorkerFallbackOverride, "function");
  assert.equal(typeof effectivePolicy.modelStrategy?.setProfileFallbackChain, "function");
  assert.equal(typeof effectivePolicy.modelStrategy?.getProfileFallbackChain, "function");
  assert.equal(typeof effectivePolicy.modelStrategy?.getEffectiveFallbackChain, "function");
  assert.deepEqual(effectivePolicy.modelStrategy?.getWorkerFallbackOverride?.("w-hot"), [
    "synth/free-c",
    "synth/free-a",
  ]);
  assert.deepEqual(effectivePolicy.modelStrategy?.getProfileFallbackChain?.("orchestrator"), [
    "synth/orch-2",
    "synth/orch-1",
  ]);
});

test("M1015-U1-B: bilingual prompts, root mirrors, and i18n reflect 6-section HANDBOOK, Scheduling Policy caution, and Shift+Alt+M", () => {
  const zhProxy = readFileSync(join(PKG_DIR, "locales/zh/proxy.md"), "utf8");
  const rootProxy = readFileSync(join(PKG_DIR, "proxy.md"), "utf8");
  const zhOrch = readFileSync(join(PKG_DIR, "locales/zh/orchestrator.md"), "utf8");
  const rootOrch = readFileSync(join(PKG_DIR, "orchestrator.md"), "utf8");
  const enProxy = readFileSync(join(PKG_DIR, "locales/en/proxy.md"), "utf8");
  const enOrch = readFileSync(join(PKG_DIR, "locales/en/orchestrator.md"), "utf8");

  assert.equal(rootProxy, zhProxy, "root proxy.md must mirror locales/zh/proxy.md");
  assert.equal(rootOrch, zhOrch, "root orchestrator.md must mirror locales/zh/orchestrator.md");

  for (const [label, content] of [
    ["locales/zh/proxy.md", zhProxy],
    ["locales/zh/orchestrator.md", zhOrch],
  ] as const) {
    assert.ok(content.includes("六分区"), `${label} missing 六分区`);
    assert.equal(content.includes("五分区"), false, `${label} still mentions 五分区`);
    assert.ok(content.includes("Scheduling Policy"), `${label} missing Scheduling Policy`);
    assert.ok(content.includes("谨慎修改该分区"), `${label} missing 谨慎修改该分区`);
    assert.ok(content.includes("/delegation schedule-policy"), `${label} missing /delegation schedule-policy`);
    assert.ok(content.includes("Active Decisions & Scheduling Overrides"), `${label} missing legacy alias`);
    assert.ok(content.includes("Amended by user"), `${label} missing Amended by user`);
    assert.ok(content.includes("10,000"), `${label} missing 10,000 char cap`);
  }

  for (const [label, content] of [
    ["locales/en/proxy.md", enProxy],
    ["locales/en/orchestrator.md", enOrch],
  ] as const) {
    assert.ok(/six sections/i.test(content), `${label} missing six sections`);
    assert.equal(/five sections/i.test(content), false, `${label} still mentions five sections`);
    assert.ok(content.includes("Scheduling Policy"), `${label} missing Scheduling Policy`);
    assert.ok(content.includes("Modify this section with caution"), `${label} missing Modify this section with caution`);
    assert.ok(content.includes("/delegation schedule-policy"), `${label} missing /delegation schedule-policy`);
    assert.ok(content.includes("Active Decisions & Scheduling Overrides"), `${label} missing legacy alias`);
    assert.ok(content.includes("Amended by user"), `${label} missing Amended by user`);
    assert.ok(content.includes("10,000"), `${label} missing 10,000 char cap`);
  }

  // Shift+Alt+M unified in proxy prompts & i18n
  assert.ok(zhProxy.includes("Shift+Alt+M"));
  assert.ok(enProxy.includes("Shift+Alt+M"));
  assert.ok(getMessages("en").frontstageAxioms.helpText.includes("Shift+Alt+M"));
  assert.ok(getMessages("zh").frontstageAxioms.helpText.includes("Shift+Alt+M"));
  assert.equal(getMessages("en").frontstageAxioms.helpText.includes("Ctrl+Alt+M"), false);
  assert.equal(getMessages("zh").frontstageAxioms.helpText.includes("Ctrl+Alt+M"), false);
});

test("M1015-U3-B.1: clearProfileFallbackChains restores all profile overrides and leaf fallbackChain to baseline", () => {
  const strategy = createStrategy();

  strategy.setProfileFallbackChain("worker", ["synth/free-c", "synth/paid-y"]);
  strategy.setProfileFallbackChain("read-only", ["synth/free-b", "synth/paid-x"]);
  strategy.setProfileFallbackChain("orchestrator", ["synth/orch-2", "synth/orch-1"]);
  strategy.setProfileFallbackChain("custom-role", ["synth/paid-x", "synth/free-a"]);

  assert.deepEqual(strategy.getProfileFallbackChain("worker"), ["synth/free-c", "synth/paid-y"]);
  assert.deepEqual(strategy.getProfileFallbackChain("read-only"), ["synth/free-b", "synth/paid-x"]);
  assert.deepEqual(strategy.getProfileFallbackChain("orchestrator"), ["synth/orch-2", "synth/orch-1"]);
  assert.deepEqual(strategy.getProfileFallbackChain("custom-role"), ["synth/paid-x", "synth/free-a"]);

  strategy.clearProfileFallbackChains();

  // Every overridden profile returns to its constructor baseline; non-baseline profile is cleared.
  assert.deepEqual(strategy.getProfileFallbackChain("worker"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.deepEqual(strategy.getPriorityChain("worker"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.deepEqual(strategy.getProfileFallbackChain("orchestrator"), [
    "synth/orch-1",
    "synth/orch-2",
    "synth/paid-y",
  ]);
  assert.deepEqual(strategy.getProfileFallbackChain("read-only"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.equal(strategy.getProfileFallbackChain("custom-role"), undefined);
  // Leaf fallbackChain view is also restored to baseline.
  assert.deepEqual(strategy.getPriorityChain("read-only"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.equal(strategy.selectDefaultModel(SAMPLE_CATALOG, "worker", "pi-rpc").model, "synth/free-a");

  // Non-quota 5xx fallback after clearProfileFallbackChains restores default free-first behavior.
  const afterReset = strategy.recordError(
    "synth/free-a",
    { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway" },
    { profile: "worker", catalog: SAMPLE_CATALOG },
  );
  assert.equal(afterReset.triggered, true);
  assert.equal(afterReset.fallbackModel, "synth/free-b");
});

test("M1015-U3-B.1: policy.modelStrategy exposes clearProfileFallbackChains for cross-branch reset", () => {
  const basePolicy = buildDelegationModePolicy();
  const baseStrategy = basePolicy.modelStrategy;
  assert.equal(typeof baseStrategy?.clearProfileFallbackChains, "function");

  const baselineWorker = baseStrategy!.getPriorityChain("worker");
  const baselineOrch = baseStrategy!.getPriorityChain("orchestrator");

  baseStrategy!.setProfileFallbackChain?.("worker", ["synth/paid-y", "synth/free-c"]);
  baseStrategy!.setProfileFallbackChain?.("orchestrator", ["synth/orch-2", "synth/orch-1"]);
  baseStrategy!.clearProfileFallbackChains?.();

  assert.deepEqual(baseStrategy!.getPriorityChain("worker"), baselineWorker);
  assert.deepEqual(baseStrategy!.getPriorityChain("orchestrator"), baselineOrch);

  // applyOverridesToPolicy path also exposes and executes clearProfileFallbackChains cleanly.
  const strategy = createStrategy();
  const effectivePolicy = applyOverridesToPolicy(buildDelegationModePolicy({ modelStrategy: strategy }), [], strategy);
  assert.equal(typeof effectivePolicy.modelStrategy?.clearProfileFallbackChains, "function");
  effectivePolicy.modelStrategy!.setProfileFallbackChain?.("worker", ["synth/free-c", "synth/paid-y"]);
  effectivePolicy.modelStrategy!.setProfileFallbackChain?.("read-only", ["synth/free-b", "synth/paid-x"]);
  effectivePolicy.modelStrategy!.setProfileFallbackChain?.("custom-role", ["synth/paid-x", "synth/free-a"]);
  effectivePolicy.modelStrategy!.clearProfileFallbackChains!();
  assert.deepEqual(effectivePolicy.modelStrategy!.getProfileFallbackChain?.("worker"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.deepEqual(effectivePolicy.modelStrategy!.getProfileFallbackChain?.("read-only"), [
    "synth/free-a",
    "synth/free-b",
    "synth/paid-x",
  ]);
  assert.equal(effectivePolicy.modelStrategy!.getProfileFallbackChain?.("custom-role"), undefined);
});

test("M1015-U1-B: policy.config.json capability flags uniquely identify orchestrator without role literals", () => {
  const policy = buildDelegationModePolicy();
  const eligible = Object.values(policy.topology.profiles)
    .filter(
      (spec) =>
        spec.enabled !== false &&
        spec.canSpawnChildren === true &&
        spec.branchMemoryEnabled === true &&
        spec.branchMemoryLight !== true,
    )
    .map((spec) => spec.id);

  assert.deepEqual(eligible, ["orchestrator"]);
});