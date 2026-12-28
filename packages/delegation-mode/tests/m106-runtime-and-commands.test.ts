import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DaemonPathTraversalError, isShippedPackageDir, isWithin, resolveDaemonPath } from "../src/daemon-path.ts";
import { DaemonPulseEngine, validateWatchRegex } from "../src/daemon-pulse.ts";
import {
  DaemonSettlementController,
  applyOverridesToPolicy,
  evaluateTurnSettlement,
  getDaemonRuntimeHandle,
  refreshPolicyWithOverrides,
  wireDaemonRuntime,
} from "../src/daemon-runtime.ts";
import { DaemonL0Control, LOCAL_POLICY_OVERRIDES_FILE, overrideSemanticKey, resolveDaemonStateDir, resolveGlobalDaemonDir } from "../src/daemon-tools.ts";
import {
  DEFAULT_ERROR_HANDLING_CONFIG,
  isImplicitDegeneration,
  loadErrorHandlingLayers,
  mergeErrorHandlingLayers,
  resolveWebStudioPair,
  testErrorAgainstRules,
  validateSafeRegex,
} from "../src/error-rules.ts";
import { createAxiomsCommandSpec } from "../src/frontstage-axioms.ts";
import delegationModePolicyExtension, { getOrCreateBridgeSpiRegistry } from "../src/index.ts";

function resetBridgeSpiRegistry(): void {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi.intersession.bridge.v1")];
}
import { DelegationModelStrategy } from "../src/model-strategy.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";
import { ProxyWebStudioGuard } from "../src/proxy-web-studio-guard.ts";
import { buildTestPolicy, createTestStrategy } from "./generic-fixture.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const readDoc = (rel: string): string => readFileSync(join(POLICY_DIR, rel), "utf8");

test("M106-T1: orchestrator.md & proxy.md include t2 archive taxonomy and HUD guardrails; daemon.md stays 15 chapters; worker.md byte-identical", () => {
  const orch = readDoc("orchestrator.md");
  const proxy = readDoc("proxy.md");
  for (const doc of [orch, proxy]) {
    for (const token of [
      "紧耦合返工",
      "同域已封板递进",
      "跨专题切换",
      "compact_commit({ archiveTasks: [...] })",
      "unfolded_closed_tasks >= 3",
      "ctx >= 180k",
      "archivable=[...]",
      "免 `compact_prepare`",
      "不进 Stage 2 锁",
      "physical-prune",
    ]) {
      assert.ok(doc.includes(token), `missing token ${token}`);
    }
  }
  const daemonChapters = readDoc("daemon.md").match(/^## /gm) ?? [];
  assert.equal(daemonChapters.length, 15, "daemon.md must stay at 15 chapters");
  const composed = composeLeafPrompt("worker", "pi-rpc", { profileDir: POLICY_DIR });
  assert.equal(readDoc("worker.md"), composed.content, "worker.md must remain byte-identical");
});

test("M106-T2: /axioms supports structured help/--help/-h and includes help in completions", async () => {
  const cmd = createAxiomsCommandSpec({ metaMemoryDir: join(tmpdir(), "nonexistent-axioms-m106") });
  assert.ok(cmd.description.includes("help"));
  const completions = cmd.getArgumentCompletions("") ?? [];
  assert.ok(completions.some((c) => c.value === "help"), "completions must expose help");
  const sections =
    getBuildLocale() === "zh"
      ? ["【功能简介】", "【语法与子命令】", "【快捷键对照】", "【常用示例】", "【状态限制与注意事项】"]
      : ["[Overview]", "[Usage & Subcommands]", "[Shortcuts]", "[Examples]", "[Notes & Constraints]"];
  for (const flag of ["help", "--help", "-h"]) {
    const out: string[] = [];
    await cmd.handler(flag, { ui: { notify: (msg) => out.push(msg) } });
    assert.equal(out.length, 1);
    for (const section of sections) {
      assert.ok(out[0]!.includes(section), `/axioms ${flag} missing ${section}`);
    }
    assert.equal(out[0], getMessages().frontstageAxioms.helpText);
  }
});

test("M106-P0-1: refreshPolicyWithOverrides keeps L0 evaluateTurnSettlement wired to the live controller", () => {
  const root = mkdtempSync(join(tmpdir(), "m106-refresh-l0-"));
  try {
    resetBridgeSpiRegistry();
    const policy = buildTestPolicy({ profileDir: root, sessionsRoot: join(root, "sessions") });
    wireDaemonRuntime(policy, { stateDir: join(root, "state"), persistentRoot: root, enableSilentDeadlockWatch: false });
    getOrCreateBridgeSpiRegistry().registerPolicy(policy);
    const oldHandle = getDaemonRuntimeHandle(policy)!;
    const oldHook = policy.modelStrategy!.evaluateTurnSettlement;
    assert.equal(typeof oldHook, "function");

    const refreshed = refreshPolicyWithOverrides([]);
    const newHandle = getDaemonRuntimeHandle(refreshed)!;
    assert.ok(newHandle && newHandle !== oldHandle, "hot refresh must create a new handle");
    assert.notEqual(
      refreshed.modelStrategy!.evaluateTurnSettlement,
      oldHook,
      "refreshed strategy must not reuse the disposed old controller hook",
    );

    const decision = refreshed.modelStrategy!.evaluateTurnSettlement!({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/fast-free",
      httpStatus: 200,
      toolCallCount: 0,
      turnOutputTokens: 5,
      attempt: 1,
    });
    assert.ok(decision && typeof decision === "object", "refreshed L0 hook must remain active");
    assert.equal((decision as { action: string }).action, "hold_and_retry");
    refreshed.dispose?.();
  } finally {
    resetBridgeSpiRegistry();
    rmSync(root, { recursive: true, force: true });
  }
});

test("M106-P0-2: session_shutdown disposes the refreshed policy and keeps onSessionChanged connected", () => {
  const savedRole = process.env.PI_DELEGATION_ROLE;
  const savedProfile = process.env.PI_DELEGATION_PROFILE;
  const savedIgnore = process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
  const savedCfgDir = process.env.PI_DELEGATION_PROFILE_DIR;
  const root = mkdtempSync(join(tmpdir(), "m106-shutdown-ref-"));
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  try {
    delete process.env.PI_DELEGATION_ROLE;
    delete process.env.PI_DELEGATION_PROFILE;
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    process.env.PI_DELEGATION_PROFILE_DIR = root;
    resetBridgeSpiRegistry();
    writeFileSync(join(root, "profile.local.json"), JSON.stringify({ sessionsDir: join(root, "sessions") }), "utf8");

    const host = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      registerCommand: () => undefined,
    };
    delegationModePolicyExtension(host);
    const refreshed = refreshPolicyWithOverrides([]);
    const refreshedHandle = getDaemonRuntimeHandle(refreshed)!;
    const nextGroup = join(root, "group-2");
    refreshed.onSessionChanged?.({
      reason: "switch",
      sessionGroupDir: nextGroup,
      persistentRoot: root,
      rootSessionId: "s2",
    });
    assert.equal(refreshedHandle.getStateDir(), join(nextGroup, "daemon-state"));

    let disposedCount = 0;
    const origDispose = refreshed.dispose?.bind(refreshed);
    refreshed.dispose = () => {
      disposedCount += 1;
      origDispose?.();
    };
    for (const fn of listeners.get("session_shutdown") ?? []) fn();
    assert.equal(disposedCount, 1, "session_shutdown must dispose the refreshed policy");
  } finally {
    resetBridgeSpiRegistry();
    if (savedRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = savedRole;
    if (savedProfile === undefined) delete process.env.PI_DELEGATION_PROFILE;
    else process.env.PI_DELEGATION_PROFILE = savedProfile;
    if (savedIgnore === undefined) delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
    else process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = savedIgnore;
    if (savedCfgDir === undefined) delete process.env.PI_DELEGATION_PROFILE_DIR;
    else process.env.PI_DELEGATION_PROFILE_DIR = savedCfgDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("M106-P0-3: error-rules supports nested schema, Rule 5 optional match + overflow cooldown 0, fail-closed regex, and stricter isImplicitDegeneration", () => {
  // Rule 5 matches bare HTTP 401/403/404/413 and sets cooldown 0 for context overflow.
  assert.equal(testErrorAgainstRules("HTTP 401")?.rule.id, "fatal-auth-or-context-overflow");
  assert.equal(testErrorAgainstRules("HTTP 404")?.rule.id, "fatal-auth-or-context-overflow");
  assert.equal(testErrorAgainstRules("HTTP 413")?.modelCooldownSec, 0);
  assert.equal(testErrorAgainstRules("context length exceeded")?.modelCooldownSec, 0);

  // Nested bridge-aligned rule schema works alongside flat rules.
  const nestedConfig = mergeErrorHandlingLayers(DEFAULT_ERROR_HANDLING_CONFIG, {
    rules: [
      {
        id: "custom-nested",
        priority: 5,
        match: { statusCodes: [503], messageAny: ["overloaded"] },
        retry: { mode: "same_model", delaysSec: [2, 4, 6, 8] },
        onExhausted: { action: "fallback_and_recover", modelCooldownSec: 60 },
        delaysSec: [],
        action: "fallback_and_recover",
      },
    ],
  });
  const nestedMatch = testErrorAgainstRules("HTTP 503 overloaded", nestedConfig);
  assert.equal(nestedMatch?.rule.id, "custom-nested");

  // Backreferences & overlapping wildcards rejected; invalid-only messageRegex fails closed.
  assert.equal(validateSafeRegex("(a)\\1").ok, false);
  assert.equal(validateSafeRegex(".*.*").ok, false);
  const badRegexConfig = {
    rules: [
      {
        id: "bad-regex",
        priority: 1,
        messageRegex: ["[unclosed"],
        delaysSec: [1],
        action: "halt_and_escalate" as const,
        onExhausted: { action: "halt_and_escalate" as const, modelCooldownSec: 0 },
      },
    ],
  };
  assert.equal(testErrorAgainstRules("anything", badRegexConfig), undefined);

  // Short casual chats with messageCount >= 4 and no task marker must not false-positive.
  assert.equal(
    isImplicitDegeneration({
      text: "Hello!",
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 200,
      messageCount: 6,
      promptText: "casual chat",
    }),
    false,
  );
  assert.equal(
    isImplicitDegeneration({
      text: "Hello!",
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 200,
      messageCount: 6,
      promptText: "[Task #T1] build module",
    }),
    true,
  );
});

test("M106-P1-1/2/3: shiftCooldowns skips studio_recurrence:*, toStudio never flips back to -web, rule delays unshadowed, blacklist case-insensitive, borrowCount resets", () => {
  let clock = 1_700_000_000_000;
  const strategy = createTestStrategy({
    now: () => clock,
    errorHandling: {
      ...DEFAULT_ERROR_HANDLING_CONFIG,
      webToStudioPairs: { "example-provider/orch-primary-web": "example-provider/orch-primary-studio" },
      rules: [
        {
          id: "custom-four-step",
          priority: 12,
          statusCodes: [503],
          messageMatchMode: "optional",
          delaysSec: [3, 6, 9, 12],
          action: "fallback_and_recover",
          onExhausted: { action: "fallback_and_recover", modelCooldownSec: 120 },
        },
        ...(DEFAULT_ERROR_HANDLING_CONFIG.rules ?? []),
      ],
    },
  });

  // Unconfigured maxRetries must not shadow rule's 4-step schedule.
  assert.equal(strategy.resolveInPlaceRetryOnError("HTTP 503", 4, "example-provider/fast-free", "worker", "pi-rpc")?.delayMs, 12_000);

  // Direction guard: toStudio never returns a -web model.
  assert.equal(
    resolveWebStudioPair("example-provider/orch-primary-studio", { "example-provider/orch-primary-web": "example-provider/orch-primary-studio" }, "toStudio"),
    undefined,
  );
  assert.equal(
    strategy.resolveFallbackForRuleAction({ action: "studio_hold_and_recover", failedModel: "example-provider/orch-primary-studio", profile: "orchestrator" }).model,
    undefined,
  );

  // shiftCooldowns must never shift integer counter `studio_recurrence:*`.
  const obs = (strategy as unknown as { observationWindows: Map<string, number> }).observationWindows;
  obs.set("studio_recurrence:orchestrator", 1);
  obs.set("studio_hold_until:orchestrator", clock + 300_000);
  strategy.shiftCooldowns(60_000);
  assert.equal(obs.get("studio_recurrence:orchestrator"), 1);
  assert.equal(obs.get("studio_hold_until:orchestrator"), clock + 360_000);

  // Case-insensitive blacklist normalization in applyOverridesToPolicy.
  const basePolicy = buildTestPolicy({ profileDir: tmpdir() });
  const filtered = applyOverridesToPolicy(basePolicy, [
    {
      id: "blacklist:upper",
      kind: "blacklist",
      value: "EXAMPLE-PROVIDER/FAST-FREE",
      createdAt: clock,
      expiresAt: clock + 60_000,
    },
  ]);
  assert.equal(
    filtered.modelStrategy!.getPriorityChain("worker").some((m) => m.toLowerCase() === "example-provider/fast-free"),
    false,
  );

  // Clean settlement resets borrowCountInTurn when caller omits per-turn count.
  const root = mkdtempSync(join(tmpdir(), "m106-borrow-reset-"));
  try {
    const controller = new DaemonSettlementController({ stateDir: root, now: () => clock });
    const d1 = controller.settle({ backend: "pi-rpc", profile: "worker", toolCallCount: 0, outputTokens: 5 });
    assert.equal(d1.action, "withhold_and_borrow");
    const d2 = controller.settle({ backend: "pi-rpc", profile: "worker", toolCallCount: 2, outputTokens: 200 });
    assert.equal(d2.action, "settle");
    const d3 = controller.settle({ backend: "pi-rpc", profile: "worker", toolCallCount: 0, outputTokens: 5 });
    assert.equal(d3.action, "withhold_and_borrow");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M106-P1-4/5/6/7: overrideSemanticKey distinct error rules, ProxyWebStudioGuard hold preservation & dispose, daemon-path win32/dangling symlink, daemon-pulse unbalanced paren & discard cleanup", async () => {
  // P1-4: distinct error-rule:* overrides do not clobber each other in readEffectiveOverrides().
  const root = mkdtempSync(join(tmpdir(), "m106-l0-keys-"));
  try {
    const k1 = overrideSemanticKey({ id: "error-rule:r1", kind: "errorHandling", value: {}, createdAt: 0, expiresAt: 1 });
    const k2 = overrideSemanticKey({ id: "error-rule:r2", kind: "errorHandling", value: {}, createdAt: 0, expiresAt: 1 });
    assert.notEqual(k1, k2);
    const l0 = new DaemonL0Control({ stateDir: root });
    l0.setErrorRuleOverride({ id: "upstream-5xx-progressive", delaysSec: [5, 10] });
    l0.setErrorRuleOverride({ id: "rate-limit-or-quota-429", delaysSec: [4, 4] });
    const eff = l0.readEffectiveOverrides().filter((o) => o.kind === "errorHandling");
    assert.equal(eff.length, 2, "both error rule overrides must survive layer merge");
    assert.equal(l0.resetErrorRuleOverride("upstream-5xx-progressive"), true);
    assert.equal(l0.readEffectiveOverrides().filter((o) => o.kind === "errorHandling").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // P1-5: ProxyWebStudioGuard retains hold when setModel returns false and dispose() unsubscribes.
  let clock = 1_000_000;
  let unsubCount = 0;
  let allowSetModel = true;
  const guard = new ProxyWebStudioGuard({
    pi: {
      on: () => () => {
        unsubCount += 1;
      },
      setModel: async () => {
        if (!allowSetModel) throw new Error("transient failure");
      },
    },
    getConfig: () => ({
      ...DEFAULT_ERROR_HANDLING_CONFIG,
      webToStudioPairs: { "example-provider/primary-web": "example-provider/primary-studio" },
    }),
    getPreferredWebModel: () => "example-provider/primary-web",
    now: () => clock,
  });
  guard.register();
  assert.equal(
    await guard.onTurnComplete(
      {
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hi!" }] },
        contextChars: 9_000,
        messageCount: 6,
        prompt: "[Task #T1] test",
      },
      { model: { provider: "example-provider", id: "primary-web" } },
    ),
    true,
  );
  clock += 300_000;
  // Simulate failed return via missing setModel -> holdUntil must stay set.
  const noSetGuard = new ProxyWebStudioGuard({
    pi: {},
    getConfig: () => ({
      ...DEFAULT_ERROR_HANDLING_CONFIG,
      webToStudioPairs: { "example-provider/primary-web": "example-provider/primary-studio" },
    }),
    getPreferredWebModel: () => "example-provider/primary-web",
    now: () => clock,
  });
  (noSetGuard as unknown as { holdUntil: number; preferredWebDuringHold: string }).holdUntil = clock - 1;
  (noSetGuard as unknown as { holdUntil: number; preferredWebDuringHold: string }).preferredWebDuringHold =
    "example-provider/primary-web";
  assert.equal(await noSetGuard.onBeforeAgentStart({}, {}), false);
  assert.equal((noSetGuard as unknown as { holdUntil: number }).holdUntil, clock - 1);
  allowSetModel = false;
  guard.dispose();
  assert.equal(unsubCount, 3, "dispose must unsubscribe all 3 registered listeners");
  assert.equal(guard.isHolding, false);
  void allowSetModel;

  // P1-6: Windows case normalization + dangling symlink rejection.
  if (process.platform === "win32") {
    assert.equal(isWithin("C:\\Sandbox\\Root", "c:\\sandbox\\root\\sub\\file.json"), true);
  }
  const symRoot = mkdtempSync(join(tmpdir(), "m106-sym-"));
  const inside = join(symRoot, "inside");
  mkdirSync(inside, { recursive: true });
  let symlinkCreated = false;
  try {
    symlinkSync(join(symRoot, "missing-outside-target.txt"), join(inside, "dangling.txt"));
    symlinkCreated = true;
  } catch {
    // Some Windows environments disallow unprivileged symlinks.
  }
  try {
    if (symlinkCreated) {
      assert.throws(() => resolveDaemonPath("dangling.txt", inside), DaemonPathTraversalError);
    }
  } finally {
    rmSync(symRoot, { recursive: true, force: true });
  }

  // P1-7: unbalanced `)` regex rejected cleanly without crashing, and discard clears agy/baseline state.
  assert.equal(validateWatchRegex("foo)|bar").ok, false);
  const pulseRoot = mkdtempSync(join(tmpdir(), "m106-pulse-"));
  try {
    const engine = new DaemonPulseEngine({ stateDir: pulseRoot, enableSilentDeadlockWatch: false });
    const failures = (engine as unknown as { agyCliFailures: Map<string, unknown> }).agyCliFailures;
    const escalated = (engine as unknown as { agyCliEscalated: Set<string> }).agyCliEscalated;
    const baselines = (engine as unknown as { processBaselines: Map<string, unknown> }).processBaselines;
    failures.set("w-disc", { count: 2, samples: ["e"], lastAt: 1 });
    escalated.add("w-disc:T1");
    baselines.set("mw1:w-disc", { pid: 1, cpuTimeMs: 0, ioBytes: 0, at: 1 });
    engine.onBridgeEvent({ type: "worker_unbound", worker: "w-disc", lifecycle: "discarded" } as never);
    assert.equal(failures.has("w-disc"), false);
    assert.equal(escalated.has("w-disc:T1"), false);
    assert.equal(baselines.has("mw1:w-disc"), false);
    engine.dispose();
  } finally {
    rmSync(pulseRoot, { recursive: true, force: true });
  }
});

test("M106-P1-3: hot guard merges onto static base; reset_error_rule and TTL expiry cleanly restore defaults", () => {
  const savedRole = process.env.PI_DELEGATION_ROLE;
  const savedProfile = process.env.PI_DELEGATION_PROFILE;
  const savedIgnore = process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
  const savedCfgDir = process.env.PI_DELEGATION_PROFILE_DIR;
  const savedSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  const savedStateDir = process.env.PI_DELEGATION_SESSION_STATE_DIR;
  const root = mkdtempSync(join(tmpdir(), "m106-p1-3-guard-"));
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  try {
    delete process.env.PI_DELEGATION_ROLE;
    delete process.env.PI_DELEGATION_PROFILE;
    delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    process.env.PI_DELEGATION_PROFILE_DIR = root;
    process.env.PI_DELEGATION_SESSIONS_DIR = join(root, "sessions");
    resetBridgeSpiRegistry();
    writeFileSync(join(root, "profile.local.json"), JSON.stringify({ sessionsDir: join(root, "sessions") }), "utf8");
    const host = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      registerCommand: () => undefined,
    };
    delegationModePolicyExtension(host);
    const policy = getOrCreateBridgeSpiRegistry().getLatestPolicy()!;
    const handle = getDaemonRuntimeHandle(policy)!;
    const stateDir = handle.getStateDir();
    const localFile = join(stateDir, "policy-overrides.json");
    const globalFile = join(root, "daemon", "global-policy-overrides.json");
    const l0 = new DaemonL0Control({ stateDir });
    const strategy = () => (policy.modelStrategy as DelegationModelStrategy).getErrorHandlingConfig();
    const ruleDelays = () => testErrorAgainstRules("HTTP 429 quota", strategy())?.delaysSec;
    const triggerRefresh = () => {
      for (const fn of listeners.get("before_agent_start") ?? []) fn();
    };

    assert.deepEqual(ruleDelays(), [8, 8, 8, 8, 8]);

    // Apply override via daemon L0 (5-minute TTL), then hot refresh.
    l0.setErrorRuleOverride({ id: "rate-limit-or-quota-429", delaysSec: [2, 2] });
    assert.ok(existsSync(localFile), "local daemon override file must exist");
    triggerRefresh();
    assert.deepEqual(ruleDelays(), [2, 2], "hot refresh must apply L0 override");

    // Reset must restore static defaults (old code kept merging onto already-overridden config).
    assert.equal(l0.resetErrorRuleOverride("rate-limit-or-quota-429"), true);
    triggerRefresh();
    assert.deepEqual(ruleDelays(), [8, 8, 8, 8, 8], "reset_error_rule must cleanly restore static base");

    // TTL expiry must restore static defaults even when file mtime/size never changes.
    l0.setErrorRuleOverride({ id: "rate-limit-or-quota-429", delaysSec: [3, 3] });
    triggerRefresh();
    assert.deepEqual(ruleDelays(), [3, 3]);
    const realDateNow = Date.now;
    try {
      Date.now = () => realDateNow() + 6 * 60_000;
      const ttlSnapshot = loadErrorHandlingLayers({
        base: DEFAULT_ERROR_HANDLING_CONFIG,
        globalPath: globalFile,
        localPath: localFile,
        lastSignature: `missing|missing|${JSON.stringify(mergeErrorHandlingLayers(DEFAULT_ERROR_HANDLING_CONFIG, {
          rules: [{ ...DEFAULT_ERROR_HANDLING_CONFIG.rules!.find((r) => r.id === "rate-limit-or-quota-429")!, delaysSec: [3, 3] }],
        }))}`,
      });
      assert.equal(ttlSnapshot.changed, true, "TTL expiry must change hot-refresh signature");
      assert.deepEqual(
        testErrorAgainstRules("HTTP 429 quota", ttlSnapshot.config)?.delaysSec,
        [8, 8, 8, 8, 8],
        "expired override must be filtered from hot refresh",
      );
      triggerRefresh();
      assert.deepEqual(ruleDelays(), [8, 8, 8, 8, 8], "TTL expiry must restore static base on guard refresh");
    } finally {
      Date.now = realDateNow;
    }
    policy.dispose?.();
  } finally {
    resetBridgeSpiRegistry();
    if (savedRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = savedRole;
    if (savedProfile === undefined) delete process.env.PI_DELEGATION_PROFILE;
    else process.env.PI_DELEGATION_PROFILE = savedProfile;
    if (savedIgnore === undefined) delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
    else process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = savedIgnore;
    if (savedCfgDir === undefined) delete process.env.PI_DELEGATION_PROFILE_DIR;
    else process.env.PI_DELEGATION_PROFILE_DIR = savedCfgDir;
    if (savedSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = savedSessionsDir;
    if (savedStateDir === undefined) delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
    else process.env.PI_DELEGATION_SESSION_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("M106-P1-4: policy.applyErrorRuleOverride writes daemon global/local layers (never dist/) and getErrorHandlingConfig stays live", () => {
  const savedIgnore = process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
  const savedCfgDir = process.env.PI_DELEGATION_PROFILE_DIR;
  const root = mkdtempSync(join(tmpdir(), "m106-p1-4-policy-"));
  try {
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    process.env.PI_DELEGATION_PROFILE_DIR = root;
    resetBridgeSpiRegistry();
    writeFileSync(join(root, "profile.local.json"), JSON.stringify({ sessionsDir: join(root, "sessions") }), "utf8");
    const policy = buildTestPolicy({ profileDir: root, sessionsRoot: join(root, "sessions") });
    wireDaemonRuntime(policy, { stateDir: join(root, "state"), persistentRoot: root, enableSilentDeadlockWatch: false });
    getOrCreateBridgeSpiRegistry().registerPolicy(policy);

    assert.equal(typeof policy.getErrorHandlingConfig, "function");
    assert.equal(typeof policy.applyErrorRuleOverride, "function");
    const globalFile = join(root, "daemon", "global-policy-overrides.json");
    const localFile = join(root, "state", "policy-overrides.json");
    const distDir = join(POLICY_DIR, "dist");
    const distBefore = existsSync(distDir) ? readFileSync(join(distDir, "index.js"), "utf8") : undefined;

    const g = policy.applyErrorRuleOverride!({
      scope: "global",
      mode: "set",
      ruleId: "rate-limit-or-quota-429",
      patch: { delaysSec: [4, 4] },
    });
    assert.equal(g.ok, true, g.error);
    assert.ok(existsSync(globalFile), "global override must land in <persistentRoot>/daemon/");
    assert.equal(existsSync(localFile), false, "global scope must not write local layer");
    assert.deepEqual(testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec, [4, 4]);
    assert.deepEqual(g.config && testErrorAgainstRules("HTTP 429 quota", g.config)?.delaysSec, [4, 4]);

    const l = policy.applyErrorRuleOverride!({
      scope: "local",
      mode: "set",
      ruleId: "rate-limit-or-quota-429",
      patch: { delaysSec: [1, 1] },
    });
    assert.equal(l.ok, true, l.error);
    assert.ok(existsSync(localFile), "local override must land in <stateDir>/policy-overrides.json");
    assert.deepEqual(testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec, [1, 1]);

    assert.equal(policy.applyErrorRuleOverride!({ scope: "local", mode: "reset", ruleId: "rate-limit-or-quota-429" }).ok, true);
    assert.deepEqual(testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec, [4, 4], "local reset exposes global layer");
    assert.equal(policy.applyErrorRuleOverride!({ scope: "global", mode: "reset", ruleId: "rate-limit-or-quota-429" }).ok, true);
    assert.deepEqual(testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec, [8, 8, 8, 8, 8], "global reset restores static base");

    const rejected = policy.applyErrorRuleOverride!({
      scope: "local",
      mode: "set",
      ruleId: "rate-limit-or-quota-429",
      patch: { messageRegex: ["(?<=foo)bar"] },
    });
    assert.equal(rejected.ok, false, "unsafe regex must be rejected");
    assert.ok(rejected.error && rejected.error.length > 0);

    if (distBefore !== undefined) {
      assert.equal(readFileSync(join(distDir, "index.js"), "utf8"), distBefore, "dist/ must stay untouched");
    }
    assert.equal(existsSync(join(root, "dist")), false, "override must never create dist/");
    policy.dispose?.();
  } finally {
    resetBridgeSpiRegistry();
    if (savedIgnore === undefined) delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
    else process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = savedIgnore;
    if (savedCfgDir === undefined) delete process.env.PI_DELEGATION_PROFILE_DIR;
    else process.env.PI_DELEGATION_PROFILE_DIR = savedCfgDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("M106-P1-6: nested ErrorRule override of built-in id replaces all flat fields; validateSafeRegex enforces 200-char budget, no lookbehind / quantified alternation", () => {
  const nestedOverride = {
    id: "rate-limit-or-quota-429",
    priority: 20,
    match: { statusCodes: [503], messageAny: ["overloaded"] },
    retry: { mode: "same_model" as const, delaysSec: [2, 4] },
    onExhausted: { action: "fallback_and_recover" as const, modelCooldownSec: 60 },
  };
  const merged = mergeErrorHandlingLayers(DEFAULT_ERROR_HANDLING_CONFIG, { rules: [nestedOverride as never] });
  const rule = merged.rules!.find((r) => r.id === "rate-limit-or-quota-429")!;
  assert.deepEqual(rule.statusCodes, [503]);
  assert.deepEqual(rule.messageAny, ["overloaded"]);
  assert.deepEqual(rule.delaysSec, [2, 4]);
  assert.equal(rule.action, "fallback_and_recover");
  assert.equal(rule.onExhausted.modelCooldownSec, 60);

  const hit = testErrorAgainstRules("HTTP 503 overloaded", merged);
  assert.equal(hit?.rule.id, "rate-limit-or-quota-429");
  assert.deepEqual(hit?.delaysSec, [2, 4]);
  assert.equal(hit?.action, "fallback_and_recover");
  assert.equal(hit?.modelCooldownSec, 60);
  assert.equal(testErrorAgainstRules("HTTP 429 quota", merged)?.rule.id, "default-fallback", "old flat statusCodes/messageAny must not survive");

  assert.equal(validateSafeRegex("a".repeat(200)).ok, true);
  assert.equal(validateSafeRegex("a".repeat(201)).ok, false);
  assert.equal(validateSafeRegex("(?<=foo)bar").ok, false);
  assert.equal(validateSafeRegex("(?<!foo)bar").ok, false);
  assert.equal(validateSafeRegex("(a|aa)+").ok, false);
  assert.equal(validateSafeRegex("(a+)+").ok, false);
  assert.equal(validateSafeRegex("thinking|reasoning").ok, true);
});

test("M106-P1-5/bridge-contract: static_fallback degeneration normalizes to soft_reject_empty_turn while judge/explicit reasons stay verbatim", () => {
  const base = {
    worker: "w1",
    backend: "pi-rpc",
    profile: "worker",
    httpStatus: 200,
    toolCallCount: 0,
    outputTokens: 0,
    degenerationDetected: true,
    degenerationReason: "static_fallback:judge_model_unconfigured",
  };
  const empty = evaluateTurnSettlement(base);
  assert.equal(empty.action, "withhold_and_borrow");
  assert.equal(empty.reason, "soft_reject_empty_turn", "empty turn must keep canonical settlement reason");

  const greeting = evaluateTurnSettlement({ ...base, outputTokens: 8 });
  assert.equal(greeting.action, "withhold_and_borrow", "non-empty short greeting recovery path stays open");
  assert.equal(greeting.reason, "soft_reject_empty_turn");

  const judge = evaluateTurnSettlement({
    ...base,
    degenerationReason: "semantic_judge:degenerate",
  });
  assert.equal(judge.reason, "semantic_judge:degenerate", "judge degeneration reason must stay verbatim");
});

test("M106-state-isolation: default stateDir honors PI_DELEGATION_PERSISTENT_ROOT and never leaks into dist/daemon/state", () => {
  const savedState = process.env.PI_DELEGATION_SESSION_STATE_DIR;
  const savedPersistent = process.env.PI_DELEGATION_PERSISTENT_ROOT;
  const savedRootDir = process.env.PI_DELEGATION_ROOT_DIR;
  const distState = join(POLICY_DIR, "dist", "daemon", "state");
  try {
    delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
    delete process.env.PI_DELEGATION_ROOT_DIR;
    const persistent = mkdtempSync(join(tmpdir(), "m106-persistent-root-"));
    try {
      process.env.PI_DELEGATION_PERSISTENT_ROOT = persistent;
      assert.equal(resolveDaemonStateDir(), join(persistent, "daemon", "state"));
      assert.equal(resolveDaemonStateDir().includes(join(POLICY_DIR, "dist")), false, "default stateDir must not land in dist/");
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, { enableSilentDeadlockWatch: false });
      assert.equal(handle.getStateDir(), join(persistent, "daemon", "state"));
      assert.equal(resolve(distState).startsWith(resolve(persistent)), false);
      handle.dispose();
    } finally {
      rmSync(persistent, { recursive: true, force: true });
    }
    delete process.env.PI_DELEGATION_PERSISTENT_ROOT;
    assert.equal(
      resolveDaemonStateDir().includes(join(POLICY_DIR, "dist")),
      false,
      "fallback stateDir must never land in dist/daemon/state",
    );
  } finally {
    if (savedState === undefined) delete process.env.PI_DELEGATION_SESSION_STATE_DIR;
    else process.env.PI_DELEGATION_SESSION_STATE_DIR = savedState;
    if (savedPersistent === undefined) delete process.env.PI_DELEGATION_PERSISTENT_ROOT;
    else process.env.PI_DELEGATION_PERSISTENT_ROOT = savedPersistent;
    if (savedRootDir === undefined) delete process.env.PI_DELEGATION_ROOT_DIR;
    else process.env.PI_DELEGATION_ROOT_DIR = savedRootDir;
  }
});

test("M106-P1-shipped-package-root: default frontstage / explicit dist persistentRoot / global override never land in packages/delegation-mode", async () => {
  const savedKeys = [
    "PI_DELEGATION_PERSISTENT_ROOT",
    "PI_DELEGATION_SESSION_STATE_DIR",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_ROOT_DIR",
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_PROFILE",
    "HOME",
    "USERPROFILE",
  ] as const;
  const saved = new Map<string, string | undefined>(savedKeys.map((k) => [k, process.env[k]]));
  const fakeHome = mkdtempSync(join(tmpdir(), "m106-safe-home-"));
  const distDir = join(POLICY_DIR, "dist");
  const shippedGlobalFile = join(distDir, "daemon", "global-policy-overrides.json");
  const shippedLocalFile = join(distDir, "daemon", "state", "policy-overrides.json");
  try {
    for (const key of savedKeys) delete process.env[key];
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    assert.equal(isShippedPackageDir(POLICY_DIR), true);
    assert.equal(isShippedPackageDir(distDir), true);
    assert.equal(isShippedPackageDir(join(distDir, "daemon", "state")), true);
    assert.equal(isShippedPackageDir(join(POLICY_DIR, "src", "daemon-tools.ts")), true);
    assert.equal(isShippedPackageDir(fakeHome), false);

    // Path resolvers unconditionally reject shipped-package candidates.
    for (const root of [distDir, POLICY_DIR, join(distDir, "daemon")]) {
      assert.equal(isShippedPackageDir(resolveGlobalDaemonDir({ persistentRoot: root })), false);
    }
    assert.equal(
      isShippedPackageDir(resolveDaemonStateDir({ stateDir: join(distDir, "daemon", "state") })),
      false,
    );
    assert.equal(isShippedPackageDir(resolveDaemonStateDir()), false);

    // M10.6 P1-1: when sessionsRoot is already outside the package, runtimeSessionsRoot mirrors it.
    const outsidePolicy = buildTestPolicy({ profileDir: fakeHome, sessionsRoot: join(fakeHome, "sessions") });
    assert.equal(outsidePolicy.runtimeSessionsRoot, outsidePolicy.sessionsRoot);
    assert.equal(isShippedPackageDir(outsidePolicy.runtimeSessionsRoot!), false);
    outsidePolicy.dispose?.();

    const exerciseRuntime = (label: string, options: { persistentRoot?: string }): void => {
      const policy = buildTestPolicy({ profileDir: distDir });
      const handle = wireDaemonRuntime(policy, {
        ...options,
        enableSilentDeadlockWatch: false,
      });
      try {
        assert.equal(isShippedPackageDir(handle.getPersistentRoot()), false, `${label}: persistentRoot escaped package`);
        assert.equal(isShippedPackageDir(handle.getStateDir()), false, `${label}: stateDir escaped package`);
        assert.equal(existsSync(shippedLocalFile), false, `${label}: no local override in dist/`);
        // M10.6 P1-1: legacy `sessionsRoot` stays package-compatible, while the new
        // `runtimeSessionsRoot` is guaranteed to live outside PACKAGE_ROOT.
        assert.equal(policy.sessionsRoot, join(distDir, "sessions"), `${label}: legacy sessionsRoot compatibility`);
        assert.ok(policy.runtimeSessionsRoot && policy.runtimeSessionsRoot.length > 0, `${label}: runtimeSessionsRoot present`);
        assert.equal(isShippedPackageDir(policy.runtimeSessionsRoot!), false, `${label}: runtimeSessionsRoot escaped package`);

        // switchSession without sessionGroupDir must not fall back to <pkg>/dist/daemon/state.
        handle.switchSession({ rootSessionId: "s-fallback", reason: "session_start", persistentRoot: distDir });
        assert.equal(isShippedPackageDir(handle.getStateDir()), false, `${label}: switchSession fallback escaped package`);
        assert.equal(isShippedPackageDir(handle.getPersistentRoot()), false, `${label}: switchSession persistentRoot escaped package`);

        // Round-3 P1: an in-package sessionGroupDir (the default sessionsRoot fallback)
        // must be dropped on both session_start and fork, never creating or wiping files
        // under <pkg>/dist/sessions/.
        const shippedGroupDir = join(distDir, "sessions", "s-in-pkg");
        for (const reason of ["session_start", "fork"] as const) {
          handle.switchSession({
            rootSessionId: "s-in-pkg",
            reason,
            sessionGroupDir: shippedGroupDir,
            persistentRoot: distDir,
          });
          assert.equal(isShippedPackageDir(handle.getStateDir()), false, `${label}:${reason}: stateDir escaped package`);
          assert.equal(isShippedPackageDir(handle.getPersistentRoot()), false, `${label}:${reason}: persistentRoot escaped package`);
          assert.equal(existsSync(shippedGroupDir), false, `${label}:${reason}: package sessionGroupDir created`);
          assert.equal(existsSync(join(shippedGroupDir, "daemon-state")), false, `${label}:${reason}: package daemon-state created`);
        }

        const res = policy.applyErrorRuleOverride!({
          scope: "global",
          mode: "set",
          ruleId: "rate-limit-or-quota-429",
          patch: { delaysSec: [7, 7] },
        });
        assert.equal(res.ok, true, `${label}: ${res.error ?? ""}`);
        const globalFile = join(resolveGlobalDaemonDir({ persistentRoot: handle.getPersistentRoot() }), "global-policy-overrides.json");
        assert.equal(isShippedPackageDir(globalFile), false, `${label}: global override path escaped package`);
        assert.ok(existsSync(globalFile), `${label}: global override must be written to safe root`);
        assert.equal(existsSync(shippedGlobalFile), false, `${label}: no global override in dist/`);
        assert.deepEqual(
          testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec,
          [7, 7],
        );
        const localRes = policy.applyErrorRuleOverride!({
          scope: "local",
          mode: "set",
          ruleId: "rate-limit-or-quota-429",
          patch: { delaysSec: [9, 9] },
        });
        assert.equal(localRes.ok, true, `${label}: local override ${localRes.error ?? ""}`);
        const localFile = join(resolveDaemonStateDir({ stateDir: handle.getStateDir() }), LOCAL_POLICY_OVERRIDES_FILE);
        assert.equal(isShippedPackageDir(localFile), false, `${label}: local override path escaped package`);
        assert.ok(existsSync(localFile), `${label}: local override must be written outside package`);
        assert.equal(existsSync(shippedLocalFile), false, `${label}: local override must not land in dist/`);
        assert.deepEqual(
          testErrorAgainstRules("HTTP 429 quota", policy.getErrorHandlingConfig!())?.delaysSec,
          [9, 9],
        );
      } finally {
        try {
          policy.applyErrorRuleOverride?.({ scope: "local", mode: "reset", ruleId: "rate-limit-or-quota-429" });
        } catch {
          // best-effort cleanup of the isolated local override layer
        }
        handle.dispose();
      }
    };

    // 1) Default profile assembly (no explicit persistentRoot).
    exerciseRuntime("default", {});
    // 2) Explicit shipped-package persistentRoot=<pkg>/dist.
    exerciseRuntime("explicit-dist", { persistentRoot: distDir });

    // 3) Frontstage extension entrypoint under default profile.
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const host = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      registerCommand: () => undefined,
    };
    delegationModePolicyExtension(host);
    const frontPolicy = getOrCreateBridgeSpiRegistry().getLatestPolicy()!;
    const frontHandle = getDaemonRuntimeHandle(frontPolicy)!;
    try {
      assert.equal(isShippedPackageDir(frontHandle.getPersistentRoot()), false, "frontstage persistentRoot escaped package");
      assert.equal(isShippedPackageDir(frontHandle.getStateDir()), false, "frontstage stateDir escaped package");
      assert.ok(frontPolicy.runtimeSessionsRoot && frontPolicy.runtimeSessionsRoot.length > 0, "frontstage runtimeSessionsRoot present");
      assert.equal(isShippedPackageDir(frontPolicy.runtimeSessionsRoot!), false, "frontstage runtimeSessionsRoot escaped package");
      const frontShippedGroupDir = join(distDir, "sessions", "s-in-pkg-front");
      await frontPolicy.onSessionChanged!({
        rootSessionId: "s-in-pkg-front",
        reason: "session_start",
        sessionGroupDir: frontShippedGroupDir,
        persistentRoot: distDir,
      });
      assert.equal(isShippedPackageDir(frontHandle.getStateDir()), false, "frontstage onSessionChanged stateDir escaped package");
      assert.equal(isShippedPackageDir(frontHandle.getPersistentRoot()), false, "frontstage onSessionChanged persistentRoot escaped package");
      assert.equal(existsSync(frontShippedGroupDir), false, "frontstage onSessionChanged must not create package sessions dir");
      await frontPolicy.onSessionChanged!({
        rootSessionId: "s-in-pkg-front",
        reason: "fork",
        sessionGroupDir: frontShippedGroupDir,
        persistentRoot: distDir,
      });
      assert.equal(isShippedPackageDir(frontHandle.getStateDir()), false, "frontstage fork onSessionChanged stateDir escaped package");
      assert.equal(existsSync(frontShippedGroupDir), false, "frontstage fork onSessionChanged must not touch package sessions dir");
      const res = frontPolicy.applyErrorRuleOverride!({
        scope: "global",
        mode: "set",
        ruleId: "rate-limit-or-quota-429",
        patch: { delaysSec: [6, 6] },
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(existsSync(shippedGlobalFile), false, "frontstage global override must not land in dist/");
      assert.equal(
        isShippedPackageDir(join(resolveGlobalDaemonDir({ persistentRoot: frontHandle.getPersistentRoot() }), "global-policy-overrides.json")),
        false,
      );
    } finally {
      frontPolicy.dispose?.();
      frontHandle?.dispose();
    }
  } finally {
    resetBridgeSpiRegistry();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
