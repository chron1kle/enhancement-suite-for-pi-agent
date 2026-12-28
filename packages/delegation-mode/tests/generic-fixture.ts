import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDelegationModePolicy,
  DelegationModelStrategy,
  isFreeQuotaProtectedModel,
  normalizeAgyVariantModel,
  type BuildDelegationPolicyOptions,
  type DelegationModelStrategyOptions,
  type ModelPolicyConfig,
  type WorkerThinkingLevel,
} from "../src/index.ts";
import { DEFAULT_ERROR_HANDLING_CONFIG } from "../src/error-rules.ts";

/**
 * Synthetic generic model fixtures for the delegation-mode test suite.
 * Zero private providers / model ids / personal paths: every test exercises the data-driven
 * strategy with neutral example names only.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const SIBLING_BRIDGE_ROOT = resolve(HERE, "../../intersession-bridge");
export const SIBLING_SELF_COMPACTION_ROOT = resolve(HERE, "../../self-compaction");
export const SIBLING_ENHANCED_TREE_ROOT = resolve(HERE, "../../enhanced-tree");
export const SIBLING_BRANCH_MEMORY_ROOT = resolve(HERE, "../../branch-memory");
export const SIBLING_PACKAGES_ROOT = resolve(HERE, "../../..");
export const SUITE_TARGET = process.env.PI_SUITE_BUILD_TARGET ?? "dist-dev";
export const POLICY_EXT_PATH = resolve(HERE, "..", SUITE_TARGET, "index.js");
export const SIBLING_BRIDGE_ENTRY = resolve(HERE, "../../intersession-bridge", SUITE_TARGET, "index.js");
export const SIBLING_SELF_COMPACTION_ENTRY = resolve(HERE, "../../self-compaction", SUITE_TARGET, "index.js");
export const SIBLING_ENHANCED_TREE_ENTRY = resolve(HERE, "../../enhanced-tree", SUITE_TARGET, "index.js");
export const SIBLING_BRANCH_MEMORY_ENTRY = resolve(HERE, "../../branch-memory", SUITE_TARGET, "index.js");

export const SYNTH_FAST_FREE = "example-provider/fast-free";
export const SYNTH_FAST_ALT = "example-provider/fast-alt";
export const SYNTH_PAID_FALLBACK = "example-provider/paid-fallback";
export const SYNTH_HEAVY_FREE = "example-provider/heavy-free";
export const SYNTH_HEAVY_PAID = "example-provider/heavy-paid";
export const SYNTH_HEAVY_STANDARD = "example-provider/heavy-standard";
export const SYNTH_HEAVY_MAX = "example-provider/heavy-max";
export const SYNTH_K_FREE = "example-provider/k-free";
export const SYNTH_ORCH_PRIMARY = "example-provider/orch-primary";
export const SYNTH_ORCH_PRIMARY_WEB = "example-provider/orch-primary-web";
export const SYNTH_ORCH_PRIMARY_STUDIO = "example-provider/orch-primary-studio";
export const SYNTH_ORCH_SECONDARY = "example-provider/orch-secondary";
export const SYNTH_ORCH_TERTIARY = "example-provider/orch-tertiary";
export const SYNTH_LIGHT_SLOT = "example-provider/light-slot";
export const SYNTH_LIGHT_STUDIO = "example-provider/light-slot-studio";
export const SYNTH_ALT_WEB = "example-provider/example-cli-web";
export const SYNTH_AGY_PREFERRED = "agy/example-cli-xhigh:xhigh";

export const TEST_WEB_TO_STUDIO_PAIRS: Readonly<Record<string, string>> = {
  [SYNTH_ORCH_PRIMARY_WEB]: SYNTH_ORCH_PRIMARY_STUDIO,
  [SYNTH_ALT_WEB]: SYNTH_LIGHT_STUDIO,
  "example-provider/alt-preview-web": "example-provider/alt-preview-studio",
};

export const TEST_ORCHESTRATOR_CHAIN = [
  SYNTH_ORCH_PRIMARY_WEB,
  SYNTH_K_FREE,
  SYNTH_ALT_WEB,
  SYNTH_ORCH_SECONDARY,
  SYNTH_ORCH_TERTIARY,
  SYNTH_HEAVY_FREE,
] as const;

export const TEST_LEAF_CHAIN = [
  SYNTH_FAST_FREE,
  SYNTH_K_FREE,
  SYNTH_HEAVY_FREE,
  SYNTH_PAID_FALLBACK,
] as const;

export const TEST_DAEMON_CHAIN = [
  SYNTH_ORCH_TERTIARY,
  SYNTH_FAST_FREE,
  SYNTH_PAID_FALLBACK,
] as const;

export const TEST_PRIMARY_MODELS = [SYNTH_FAST_FREE, SYNTH_K_FREE, SYNTH_HEAVY_FREE] as const;
export const TEST_BACKUP_MODELS = [
  SYNTH_AGY_PREFERRED,
  SYNTH_LIGHT_STUDIO,
] as const;
export const TEST_LEAF_FALLBACK_MODEL = SYNTH_PAID_FALLBACK;
export const TEST_FREE_QUOTA_MODELS = [SYNTH_FAST_FREE, SYNTH_K_FREE, SYNTH_HEAVY_FREE] as const;
export const TEST_EXPLICIT_LIGHT_MODEL = SYNTH_LIGHT_STUDIO;
export const TEST_LEGACY_LIGHT_MODEL = SYNTH_ORCH_TERTIARY;
export const TEST_AGY_PREFERRED_MODEL = SYNTH_AGY_PREFERRED;
export const TEST_MODEL_DEFAULT_THINKING_LEVELS: Readonly<Record<string, WorkerThinkingLevel>> = {
  [SYNTH_K_FREE]: "max",
  [SYNTH_HEAVY_FREE]: "max",
};
export const TEST_PROFILE_CHAINS: Record<string, readonly string[]> = {
  orchestrator: TEST_ORCHESTRATOR_CHAIN,
  worker: TEST_LEAF_CHAIN,
  "read-only": TEST_LEAF_CHAIN,
  daemon: TEST_DAEMON_CHAIN,
};

export const TEST_MODEL_POLICY: ModelPolicyConfig = {
  primaryModel: SYNTH_FAST_FREE,
  modelDefaultThinkingLevels: { ...TEST_MODEL_DEFAULT_THINKING_LEVELS },
  defaultThinkingByModel: { ...TEST_MODEL_DEFAULT_THINKING_LEVELS },
  maxThinkingByModel: { ...TEST_MODEL_DEFAULT_THINKING_LEVELS },
  freeQuotaProtectedModels: [...TEST_FREE_QUOTA_MODELS],
  daemonChain: [...TEST_DAEMON_CHAIN],
  profileChains: {
    orchestrator: [...TEST_ORCHESTRATOR_CHAIN],
    worker: [...TEST_LEAF_CHAIN],
    "read-only": [...TEST_LEAF_CHAIN],
    daemon: [...TEST_DAEMON_CHAIN],
  },
  fallbackChain: [...TEST_LEAF_CHAIN],
  leafFallbackModel: TEST_LEAF_FALLBACK_MODEL,
  extraFallbackModels: [
    SYNTH_LIGHT_SLOT,
    SYNTH_ORCH_TERTIARY,
    SYNTH_ORCH_PRIMARY,
    SYNTH_ORCH_PRIMARY_WEB,
    SYNTH_ORCH_PRIMARY_STUDIO,
    SYNTH_ALT_WEB,
    SYNTH_ORCH_SECONDARY,
    SYNTH_FAST_FREE,
    SYNTH_K_FREE,
    SYNTH_FAST_ALT,
    SYNTH_AGY_PREFERRED,
    SYNTH_HEAVY_FREE,
    SYNTH_LIGHT_STUDIO,
    SYNTH_HEAVY_PAID,
  ],
  explicitLightModels: [SYNTH_LIGHT_SLOT, SYNTH_LIGHT_STUDIO],
  probeBack: {
    profile: "orchestrator",
    model: SYNTH_ORCH_PRIMARY_WEB,
    cooldownMs: 300_000,
    observationMs: 300_000,
    reason: "orchestrator_probe_back_5m",
  },
};

export const TEST_FULL_CATALOG = [
  { provider: "example-provider", id: "orch-primary", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "orch-secondary", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "orch-tertiary", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "light-slot", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000, thinkingLevelMap: { high: "high" } },
  { provider: "example-provider", id: "fast-alt", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "paid-fallback", reasoning: true, contextWindow: 256_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "heavy-free", reasoning: true, contextWindow: 128_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
  { provider: "example-provider", id: "heavy-paid", reasoning: true, contextWindow: 128_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "example-provider", id: "heavy-standard", reasoning: true, contextWindow: 128_000, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
] as const;

/** Construct a strategy preloaded with the synthetic generic model policy. */
export function createTestStrategy(
  options: DelegationModelStrategyOptions = {},
): DelegationModelStrategy {
  return new DelegationModelStrategy({
    ...options,
    errorHandling: {
      ...DEFAULT_ERROR_HANDLING_CONFIG,
      webToStudioPairs: { ...TEST_WEB_TO_STUDIO_PAIRS },
      ...(options.errorHandling ?? {}),
    },
    modelPolicy: { ...TEST_MODEL_POLICY, ...(options.modelPolicy ?? {}) },
  });
}

/** Construct a policy with the synthetic generic model policy injected. */
export function buildTestPolicy(options: BuildDelegationPolicyOptions = {}) {
  const policy = options.modelStrategy
    ? buildDelegationModePolicy(options)
    : buildDelegationModePolicy({
        ...options,
        modelStrategyOptions: {
          ...(options.modelStrategyOptions ?? {}),
          modelPolicy: {
            ...TEST_MODEL_POLICY,
            ...(options.modelStrategyOptions?.modelPolicy ?? {}),
          },
        },
      });
  // Data-driven synthetic daemon self-protection config for tests (no private literals in src).
  policy.daemonConfig = {
    selfProtectModel: SYNTH_FAST_FREE,
    selfProtectThinking: "high",
    selfProtectThreshold: 220_000,
    selfHealFreeFallbackModel: SYNTH_PAID_FALLBACK,
    selfHealFreeCascadeMatch: "fast-free",
    ...(policy.daemonConfig ?? {}),
  };
  return policy;
}

export function normalizeTestAgyModel(
  rawModel?: string,
  thinkingLevel?: WorkerThinkingLevel,
): string | undefined {
  const normalizedLegacy = rawModel?.replace(/^agy\/legacy-cli(-.*)?$/i, "example-cli$1");
  return normalizeAgyVariantModel(normalizedLegacy ?? rawModel, thinkingLevel, {
    baseModel: "example-cli",
    legacyBases: ["legacy-cli"],
  });
}

export function testIsFreeQuotaProtectedModel(model?: string): boolean {
  return isFreeQuotaProtectedModel(model, TEST_FREE_QUOTA_MODELS);
}

/** Neutral synthetic test models usable in prompt/doc assertions. */
export const SYNTH_MARKERS = {
  fastFree: SYNTH_FAST_FREE,
  heavyFree: SYNTH_HEAVY_FREE,
  paidFallback: SYNTH_PAID_FALLBACK,
  orchPrimary: SYNTH_ORCH_PRIMARY,
  orchSecondary: SYNTH_ORCH_SECONDARY,
  orchTertiary: SYNTH_ORCH_TERTIARY,
  lightSlot: SYNTH_LIGHT_SLOT,
  agyPreferred: SYNTH_AGY_PREFERRED,
} as const;
