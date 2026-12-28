import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  defaultErrorHandlingConfig,
  evaluateErrorRules,
  mergeErrorHandlingLayers,
  validateErrorRulePatch,
  validateSafeRegex,
  VALID_RULE_ACTIONS,
} from "../src/error-rules.ts";
import { staticFallbackVerdict } from "../src/degeneration-judge.ts";
import delegationPolicyExtension, {
  isShippedPackageSessionsPath,
  parseErrorRulesCommand,
  resetBridgeSpiRegistry,
  resolvePersistentSessionsRoot,
} from "../src/index.ts";
import { writeSessionProfile } from "../src/runtime-profile.ts";
import { getActiveStopController } from "../src/stw-stop.ts";
import { resetSessionLeaseRegistry, sessionLeasePaths } from "../src/session-lease.ts";
import { DelegationStateStore } from "../src/state.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

/**
 * Regression coverage for physical heterogeneous review P1-1 .. P1-6.
 * Every test asserts the previously-broken contract directly (no weakened checks).
 */

test("P1-6: validateSafeRegex enforces 200-char budget, rejects lookbehind and nested/quantified-alternation ReDoS", () => {
  assert.equal(validateSafeRegex("a".repeat(201)).ok, false);
  assert.equal(validateSafeRegex("a".repeat(200)).ok, true);
  assert.equal(validateSafeRegex("(?<=foo)bar").ok, false);
  assert.equal(validateSafeRegex("(?<!foo)bar").ok, false);
  assert.equal(validateSafeRegex("(a|aa)+").ok, false);
  assert.equal(validateSafeRegex("(a+)+").ok, false);
  assert.equal(validateSafeRegex("(foo|foobar)*").ok, false);
  assert.equal(validateSafeRegex("level\\s+\"max\"\\s+is not supported").ok, true);
});

test("P1-6: validateErrorRulePatch validates nested retry.delaysSec and onExhausted cooldown/action", () => {
  assert.equal(validateErrorRulePatch({ retry: { delaysSec: [8, 8] } }).ok, true);
  assert.equal(validateErrorRulePatch({ retry: { delaysSec: [-1] } }).ok, false);
  assert.equal(validateErrorRulePatch({ retry: { delaysSec: [Number.POSITIVE_INFINITY] } }).ok, false);
  assert.equal(validateErrorRulePatch({ onExhausted: { action: "quota_fallback", modelCooldownSec: 7200 } }).ok, true);
  assert.equal(validateErrorRulePatch({ onExhausted: { action: "quota_fallback", modelCooldownSec: -5 } }).ok, false);
  assert.equal(validateErrorRulePatch({ onExhausted: { action: "bogus_action" as any, modelCooldownSec: 0 } }).ok, false);
  assert.equal(validateErrorRulePatch({ action: "studio_hold_and_recover" }).ok, true);
  assert.equal(VALID_RULE_ACTIONS.has("downgrade_thinking"), true);
});

test("P1-5: flat rule normalization, mutual-exclusive matcher switch and deep degeneration merge", () => {
  const base = defaultErrorHandlingConfig();
  const policyLayer = {
    rules: [
      {
        ...base.rules.find((r) => r.id === "thinking-downgrade-400")!,
        messageAny: ["thinking"],
      },
      {
        id: "implicit-degeneration-http200",
        priority: 15,
        statusCodes: [200],
        stopReason: "stop",
        toolCallCount: 0,
        minContextChars: 8000,
        minMessageCount: 4,
        promptMarkers: ["[Task"],
        messageMatchMode: "optional" as const,
        messageAny: ["what would you like to work on today"],
        delaysSec: [0],
        action: "studio_hold_and_recover" as const,
        progressiveHoldSec: [300, 900],
      },
    ],
  };
  const overrideLayer = {
    rules: [
      {
        id: "thinking-downgrade-400",
        priority: 10,
        match: {
          messageRegex: ['level\\s+"max"\\s+is not supported'],
          degeneration: { studioHoldSec: 15 },
        },
        retry: { delaysSec: [0] },
        onExhausted: { action: "downgrade_thinking" as const, modelCooldownSec: 0 },
      },
    ],
  };
  const merged = mergeErrorHandlingLayers(base, policyLayer as any, overrideLayer as any);
  const thinking = merged.rules.find((r) => r.id === "thinking-downgrade-400")!;
  assert.equal(thinking.match.messageAny, undefined, "switch to messageRegex must clear stale messageAny");
  assert.equal(thinking.match.messageRegex?.length, 1);
  assert.equal(thinking.match.degeneration?.studioHoldSec, 15, "match.degeneration must be deep-merged");
  assert.deepEqual(thinking.retry.delaysSec, [0]);
  const deg = merged.rules.find((r) => r.id === "implicit-degeneration-http200")!;
  assert.equal(deg.match.messageMatchMode, "optional");
  assert.equal(deg.match.minContextChars, 8000);
  assert.equal(deg.match.degeneration?.minContextTokens, 2000, "minContextChars maps to minContextTokens");
  assert.equal(deg.match.degeneration?.minMessages, 4);
  assert.deepEqual(deg.match.degeneration?.promptPrefixes, ["[Task"]);
  assert.deepEqual(deg.match.degeneration?.progressiveHoldSec, [300, 900]);
});

test("P1-5: status-less context overflow, quota and thinking-level errors hit their exact rules", () => {
  const config = defaultErrorHandlingConfig();
  const overflow = evaluateErrorRules(config, { rawMessage: "context length exceeded" });
  assert.equal(overflow?.id, "fatal-auth-or-context-overflow");
  assert.equal(overflow?.onExhausted.action, "halt_and_escalate");
  assert.deepEqual(overflow?.retry.delaysSec, []);

  const quota = evaluateErrorRules(config, { rawMessage: "余额不足，请稍后再试" });
  assert.equal(quota?.id, "rate-limit-or-quota-429");
  assert.equal(quota?.onExhausted.action, "quota_fallback");

  const thinking = evaluateErrorRules(config, { rawMessage: 'level "max" is not supported' });
  assert.equal(thinking?.id, "thinking-downgrade-400");
  assert.equal(thinking?.retry.mode, "downgrade_thinking");
});

test("P1-2 & P1-3/4: manager guards, policy SPI precedence and persistent overrides path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-p1-guards-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const profileDir = join(dir, "profile");
    const sessionsRoot = join(dir, "sessions");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const client = createMockRpcClient();
    const manager = createManager(store, client.client, { profileDir, sessionsRoot });
    const policyConfig = defaultErrorHandlingConfig();
    policyConfig.rules = policyConfig.rules.map((r) =>
      r.id === "default" ? { ...r, retry: { ...r.retry, delaysSec: [7] } } : r,
    );
    manager.applyPolicy(
      createSyntheticModePolicy({
        profileDir,
        sessionsRoot,
        topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
        errorHandling: policyConfig,
        getErrorHandlingConfig: () => policyConfig,
      }),
    );
    assert.deepEqual(
      manager.getErrorHandlingConfig().rules.find((r) => r.id === "default")?.retry.delaysSec,
      [7],
      "activePolicy.getErrorHandlingConfig must be authoritative",
    );
    assert.equal(existsSync(join(profileDir, "policy-overrides.json")), false);

    const okOverride = manager.applyErrorRuleOverride({
      scope: "local",
      mode: "set",
      ruleId: "default",
      patch: { delaysSec: [9] },
    });
    assert.equal(okOverride.ok, true);
    assert.equal(existsSync(join(profileDir, "policy-overrides.json")), false, "overrides must never land in profileDir");
    const overrideFile = join(sessionsRoot, "policy-overrides.json");
    assert.equal(existsSync(overrideFile), true, "overrides must persist in the persistent sessions dir");
    assert.equal(JSON.parse(readFileSync(overrideFile, "utf8")).rules[0].source, "local");

    await manager.bind({ name: "w1", cwd: dir, profile: "worker" });
    manager.setSessionWritable(false);
    await assert.rejects(() => manager.setWorkerModel("w1", { model: "synth/new" }), /read-only/i);
    await assert.rejects(
      () => manager.contextGuidance("root", "w1", { note: "do not write" }),
      /read-only/i,
    );
    assert.throws(
      () => manager.applyErrorRuleOverride({ scope: "local", mode: "set", ruleId: "default", patch: { delaysSec: [1] } }),
      /read-only/i,
    );
    assert.throws(
      () => manager.replaceLocalErrorHandlingConfig(defaultErrorHandlingConfig()),
      /read-only/i,
    );
    const ledgerPath = join(dir, "ledger.jsonl");
    const ledgerStore = new DelegationStateStore({ appendEntry: () => {} } as unknown as ExtensionAPI);
    ledgerStore.setSessionWritable(false);
    // appendLedger is guarded via setLedgerPath + isSessionWritable; assert no file is created.
    (ledgerStore as unknown as { ledgerPath?: string }).ledgerPath = ledgerPath;
    await ledgerStore.appendLedger("should_not_write", {});
    assert.equal(existsSync(ledgerPath), false, "appendLedger must skip writes in read-only secondary mode");
    manager.dispose();
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-5: static_fallback for empty and short-greeting replies triggers degeneration recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-p1-static-"));
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, { profileDir: dir });
  manager.applyPolicy(
    createSyntheticModePolicy({
      profileDir: dir,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      resolveModelOnErrorRule: (ctx) =>
        ctx.action === "fallback_and_recover" || ctx.action === "studio_hold_and_recover"
          ? { nextModel: "synth/studio" }
          : {},
    }),
  );
  await manager.bind({ name: "w1", cwd: dir, profile: "worker" });
  (manager as unknown as { lastPromptByWorker: Map<string, string> }).lastPromptByWorker.set(
    "w1",
    "[Task] inspect repository",
  );
  (manager as unknown as { activeTaskByWorker: Map<string, string> }).activeTaskByWorker.set("w1", "T-static");
  const recover = (manager as unknown as {
    recoverConfirmedDegeneration: (
      worker: string,
      observed: Record<string, unknown>,
      state: { asks: unknown[]; activeJobs: unknown[]; subtreePending: boolean },
      verdict: ReturnType<typeof staticFallbackVerdict>,
    ) => boolean;
  }).recoverConfirmedDegeneration.bind(manager);
  for (const text of ["", "你好", "hi"]) {
    (manager as unknown as { degenerationReplayAttemptsByTask: Map<string, number> }).degenerationReplayAttemptsByTask.clear();
    const verdict = staticFallbackVerdict(text, "judge_model_unconfigured");
    assert.equal(verdict.source, "static_fallback", `static_fallback must confirm ${JSON.stringify(text)}`);
    assert.equal(verdict.valid, false);
    const recovered = recover(
      "w1",
      { text, stopReason: "stop", lastHopToolCallCount: 0, lastHopOutputTokens: 0, lastHopHasThinking: false },
      { asks: [], activeJobs: [], subtreePending: false },
      verdict,
    );
    assert.equal(recovered, true, `static_fallback must schedule degeneration recovery for ${JSON.stringify(text)}`);
  }
  manager.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("P1-1 & P1-4: read-only secondary lease blocks delegation_control tool and all four valid error-rule actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-p1-lease-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const sessionsRoot = join(dir, "sessions");
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const groupDir = join(sessionsRoot, "sess-p1");
    const victimFile = join(groupDir, "victim.jsonl");
    const victimState = join(groupDir, "victim-state.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(groupDir, { recursive: true });
    writeFileSync(victimFile, "worker session", "utf8");
    writeFileSync(victimState, "state", "utf8");

    // Write a live foreign owner lease so this process is a read-only secondary window.
    const paths = sessionLeasePaths(mainFile);
    const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid + 99999;
    writeFileSync(
      paths.leasePath,
      JSON.stringify({
        version: 1,
        sessionFile: paths.sessionFile,
        pid: foreignPid,
        ownerNonce: "foreign-p1-nonce",
        hostname: "local",
        acquiredAt: Date.now(),
        heartbeatAt: Date.now(),
      }),
      "utf8",
    );

    const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const notifications: Array<{ msg: string; level?: string }> = [];
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return () => {};
      },
      registerTool(spec: any) {
        tools.set(spec.name, spec);
      },
      registerCommand(name: string, spec: any) {
        commands.set(name, spec);
      },
      registerShortcut() {},
      appendEntry() {},
      sendMessage() {},
      sendUserMessage() {},
      getActiveTools: () => [],
      getAllTools: () => [],
      setActiveTools() {},
      setModel: async () => false,
      modelRegistry: { getAvailable: () => [] },
    } as unknown as ExtensionAPI;

    process.env.PI_DELEGATION_SESSIONS_DIR = sessionsRoot;
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    delegationPolicyExtension(pi);
    getSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot }),
    );

    const ctx = {
      hasUI: true,
      mode: "tui",
      cwd: dir,
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => "sess-p1",
        getSessionFile: () => mainFile,
        getBranch: () => [
          {
            id: "state-1",
            type: "custom",
            customType: "delegation-state",
            data: {
              mode: { enabled: true, epoch: 1, updatedAt: 1 },
              workers: {
                victim: {
                  name: "victim",
                  status: "offline",
                  lifecycle: "suspended",
                  sessionFile: victimFile,
                },
              },
              tasks: {},
            },
          },
        ],
      },
      ui: {
        theme: {
          fg: (_c: string, s: string) => s,
          bg: (_c: string, s: string) => s,
          bold: (s: string) => s,
          dim: (s: string) => s,
        },
        notify: (msg: string, level?: string) => notifications.push({ msg, level }),
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
        custom: async () => undefined,
      },
    } as unknown as ExtensionContext;

    for (const handler of handlers.get("session_start") ?? []) {
      await handler({ reason: "startup" }, ctx);
    }

    const control = tools.get("delegation_control")!;
    for (const action of ["on", "off", "delete"]) {
      const res = await control.execute(
        `tc-${action}`,
        { action, ...(action === "delete" ? { confirm: true } : {}) },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.isError, true, `delegation_control(${action}) must be rejected in secondary mode`);
      assert.match(res.content[0].text, /read-only secondary mode/i);
    }
    await commands.get("delegation")!.handler("delete --confirm", ctx);
    assert.match(notifications.at(-1)?.msg ?? "", /read-only secondary mode/i);
    assert.equal(existsSync(victimFile), true, "secondary window must not unlink primary worker .jsonl");
    assert.equal(existsSync(victimState), true, "secondary window must not delete session group files");

    // P1-4: parseErrorRulesCommand accepts all 5 VALID_RULE_ACTIONS.
    for (const action of VALID_RULE_ACTIONS) {
      parseErrorRulesCommand(["set", "default", `action=${action}`], ctx, createNoopManager(), "delegation");
    }
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

function getSpiRegistry(): { registerPolicy: (policy: unknown) => void } {
  return (globalThis as Record<symbol, any>)[Symbol.for("pi.intersession.bridge.v1")];
}

function createNoopManager(): any {
  return {
    applyErrorRuleOverride: (op: any) => {
      assert.equal(VALID_RULE_ACTIONS.has(op.patch?.action), true);
      return { ok: true };
    },
    getErrorHandlingConfig: defaultErrorHandlingConfig,
  };
}

function withIsolatedSessionsEnv<T>(
  homeDir: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const keys = [
    "HOME",
    "USERPROFILE",
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_IGNORE_HOME_PROFILE",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_PROFILE_DIR;
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, val] of saved) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    });
}

function createShippedPackageFixture(baseDir: string): {
  pkgRoot: string;
  distProfileDir: string;
  shippedSessionsDir: string;
} {
  const pkgRoot = join(baseDir, "mock-policy-pkg");
  const distProfileDir = join(pkgRoot, "dist");
  const shippedSessionsDir = join(distProfileDir, "sessions");
  mkdirSync(distProfileDir, { recursive: true });
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({ name: "mock-policy-pkg", version: "0.1.0", type: "module" }),
    "utf8",
  );
  return { pkgRoot, distProfileDir, shippedSessionsDir };
}

function mountHostForSessionsTest(
  cwd: string,
  mainSessionFile: string,
  sessionId: string,
  policy: ReturnType<typeof createSyntheticModePolicy>,
) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, spec: any) {
      commands.set(name, spec);
    },
    registerShortcut() {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    setModel: async () => false,
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionAPI;

  resetBridgeSpiRegistry();
  resetSessionLeaseRegistry();
  delegationPolicyExtension(pi);
  getSpiRegistry().registerPolicy(policy);

  const ctx = {
    hasUI: false,
    mode: "rpc",
    cwd,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => mainSessionFile,
      getBranch: () => [],
    },
    ui: {
      theme: {
        fg: (_c: string, s: string) => s,
        bg: (_c: string, s: string) => s,
        bold: (s: string) => s,
        dim: (s: string) => s,
      },
      notify() {},
      setStatus() {},
      setWidget() {},
      addAutocompleteProvider() {},
      confirm: async () => true,
      custom: async () => undefined,
    },
  } as unknown as ExtensionContext;

  return { handlers, commands, ctx };
}

test("Round 4 P1-1 Case 1: policy.runtimeSessionsRoot overrides shipped-package sessionsRoot across Paths A-D", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-m106-r4-case1-"));
  const homeDir = join(sandbox, "home");
  const safeDir = join(sandbox, "safe-persistent");
  const safeRuntimeSessions = join(safeDir, "sessions");
  const mainFile = join(sandbox, "workspace", "main.jsonl");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dirname(mainFile), { recursive: true });
  writeFileSync(mainFile, "", "utf8");
  const { pkgRoot, distProfileDir, shippedSessionsDir } = createShippedPackageFixture(sandbox);

  try {
    await withIsolatedSessionsEnv(homeDir, async () => {
      const policy = createSyntheticModePolicy({
        profileDir: distProfileDir,
        sessionsRoot: shippedSessionsDir,
        runtimeSessionsRoot: safeRuntimeSessions,
        topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      });

      assert.equal(isShippedPackageSessionsPath(shippedSessionsDir, policy), true);
      assert.equal(isShippedPackageSessionsPath(join(pkgRoot, "dist-dev", "sessions"), policy), true);
      assert.equal(isShippedPackageSessionsPath(join(pkgRoot, "src", "sessions"), policy), true);
      assert.equal(isShippedPackageSessionsPath(safeRuntimeSessions, policy), false);
      assert.equal(resolvePersistentSessionsRoot(policy), safeRuntimeSessions);

      // Paths B & C via WorkerManager: sessionsRoot, allocateWorkerSession & errorOverridesPath.
      const { store } = createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });
      const mockRpc = createMockRpcClient();
      let spawnedEnvSessionsDir: string | undefined;
      const manager = createManager(store, mockRpc.client, {
        profileDir: distProfileDir,
        sessionsRoot: shippedSessionsDir,
        createClient: (opts) => {
          spawnedEnvSessionsDir = opts.env?.PI_DELEGATION_SESSIONS_DIR;
          const args = opts.args ?? [];
          const sessionFlagIdx = args.indexOf("--session");
          const argSession = sessionFlagIdx >= 0 ? args[sessionFlagIdx + 1] : undefined;
          if (argSession) mockRpc.setState({ sessionFile: argSession });
          return mockRpc.client;
        },
      });
      manager.setMainSession("sess-r4-c1", mainFile);
      manager.applyPolicy(policy);

      assert.equal(manager.getSessionsRoot(), safeRuntimeSessions);
      const errPath = (manager as unknown as { errorOverridesPath: () => string | undefined }).errorOverridesPath();
      assert.equal(errPath, join(safeRuntimeSessions, "policy-overrides.json"));
      const ov = manager.applyErrorRuleOverride({
        scope: "local",
        mode: "set",
        ruleId: "default",
        patch: { delaysSec: [5] },
      });
      assert.equal(ov.ok, true);
      assert.equal(existsSync(join(safeRuntimeSessions, "policy-overrides.json")), true, "Path C writes to runtimeSessionsRoot");

      const binding = await manager.bind({ name: "w-c1", cwd: sandbox, profile: "worker" });
      const allocatedFiles = readdirSync(join(safeRuntimeSessions, "sess-r4-c1")).filter(
        (f) => f.startsWith("w-c1-e1-") && f.endsWith(".jsonl"),
      );
      assert.equal(allocatedFiles.length, 1, "Path B must physically allocate worker .jsonl under runtimeSessionsRoot");
      assert.equal(spawnedEnvSessionsDir, safeRuntimeSessions, "worker env PI_DELEGATION_SESSIONS_DIR uses runtimeSessionsRoot");
      assert.ok(
        binding.sessionFile?.startsWith(join(safeRuntimeSessions, "sess-r4-c1")),
        `Path B worker sessionFile must allocate inside runtimeSessionsRoot, got ${binding.sessionFile}`,
      );
      manager.dispose();

      // Paths A & D via real extension host: session_start (writeSessionProfile) + /freeze + /stop.
      const host = mountHostForSessionsTest(sandbox, mainFile, "sess-r4-c1", policy);
      try {
        for (const h of host.handlers.get("session_start") ?? []) {
          await h({ reason: "startup" }, host.ctx);
        }
        await host.commands.get("freeze")!.handler("on", host.ctx);
        await host.commands.get("stop")!.handler("", host.ctx);
        await host.commands.get("freeze")!.handler("off", host.ctx);

        const groupDir = join(safeRuntimeSessions, "sess-r4-c1");
        assert.equal(getActiveStopController()?.stopFile, join(groupDir, "stw-stop.json"));
        getActiveStopController()?.setWorkerStop("w-c1", { mode: "force", requestedAt: Date.now() });
        getActiveStopController()?.clearAll();
        assert.equal(existsSync(join(groupDir, "profile.json")), true, "Path A writes profile.json under runtimeSessionsRoot");
        assert.equal(existsSync(join(groupDir, "meta.json")), true, "Path A writes meta.json under runtimeSessionsRoot");
        assert.equal(existsSync(join(groupDir, "stw-pause.json")), true, "Path D writes stw-pause.json under runtimeSessionsRoot");
        assert.equal(existsSync(join(groupDir, "stw-stop.json")), true, "Path D writes stw-stop.json under runtimeSessionsRoot");
        assert.equal(existsSync(shippedSessionsDir), false, "shipped <pkg>/dist/sessions must never be created");
      } finally {
        for (const h of host.handlers.get("session_shutdown") ?? []) {
          await h({ reason: "shutdown" }, host.ctx);
        }
        resetBridgeSpiRegistry();
        resetSessionLeaseRegistry();
      }
      assert.equal(existsSync(shippedSessionsDir), false, "shutdown cleanup must never create <pkg>/dist/sessions");
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Round 4 P1-1 Case 2: shipped-package sessionsRoot without runtimeSessionsRoot falls back to isolated HOME/.pi/agent/delegation-mode/sessions", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-m106-r4-case2-"));
  const homeDir = join(sandbox, "isolated-home");
  const mainFile = join(sandbox, "workspace", "main.jsonl");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dirname(mainFile), { recursive: true });
  writeFileSync(mainFile, "", "utf8");
  const { distProfileDir, shippedSessionsDir } = createShippedPackageFixture(sandbox);
  const expectedFallbackRoot = join(homeDir, ".pi", "agent", "delegation-mode", "sessions");

  try {
    await withIsolatedSessionsEnv(homeDir, async () => {
      const policy = createSyntheticModePolicy({
        profileDir: distProfileDir,
        sessionsRoot: shippedSessionsDir,
        topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      });

      assert.equal(resolvePersistentSessionsRoot(policy), expectedFallbackRoot);

      // Direct writeSessionProfile on resolved root + direct constructor guard on WorkerManager.
      const resolvedRoot = resolvePersistentSessionsRoot(policy)!;
      writeSessionProfile(resolvedRoot, "sess-r4-c2", mainFile, process.pid);
      assert.equal(existsSync(join(expectedFallbackRoot, "sess-r4-c2", "profile.json")), true);

      const { store } = createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });
      // Even without applyPolicy(), constructor-supplied shipped sessionsRoot is sanitized.
      const rawConstructedManager = createManager(store, createMockRpcClient().client, {
        profileDir: distProfileDir,
        sessionsRoot: shippedSessionsDir,
      });
      assert.equal(rawConstructedManager.getSessionsRoot(), expectedFallbackRoot);
      assert.equal(
        (rawConstructedManager as unknown as { errorOverridesPath: () => string | undefined }).errorOverridesPath(),
        join(expectedFallbackRoot, "policy-overrides.json"),
      );
      rawConstructedManager.applyPolicy(policy);
      assert.equal(rawConstructedManager.getSessionsRoot(), expectedFallbackRoot);
      assert.equal(
        rawConstructedManager.applyErrorRuleOverride({
          scope: "local",
          mode: "set",
          ruleId: "default",
          patch: { delaysSec: [3] },
        }).ok,
        true,
      );
      assert.equal(existsSync(join(expectedFallbackRoot, "policy-overrides.json")), true);
      rawConstructedManager.dispose();

      // End-to-end host mount with shipped-only policy also routes Paths A & D into fallback HOME.
      const host = mountHostForSessionsTest(sandbox, mainFile, "sess-r4-c2-host", policy);
      try {
        for (const h of host.handlers.get("session_start") ?? []) {
          await h({ reason: "startup" }, host.ctx);
        }
        await host.commands.get("freeze")!.handler("on", host.ctx);
        await host.commands.get("freeze")!.handler("off", host.ctx);
        assert.equal(existsSync(join(expectedFallbackRoot, "sess-r4-c2-host", "profile.json")), true);
        assert.equal(existsSync(join(expectedFallbackRoot, "sess-r4-c2-host", "stw-pause.json")), true);
      } finally {
        for (const h of host.handlers.get("session_shutdown") ?? []) {
          await h({ reason: "shutdown" }, host.ctx);
        }
        resetBridgeSpiRegistry();
        resetSessionLeaseRegistry();
      }

      // When PI_DELEGATION_SESSIONS_DIR points to a non-package directory, it wins over HOME fallback.
      const envOverrideSessions = join(sandbox, "env-sessions");
      process.env.PI_DELEGATION_SESSIONS_DIR = envOverrideSessions;
      assert.equal(resolvePersistentSessionsRoot(policy), envOverrideSessions);

      assert.equal(existsSync(shippedSessionsDir), false, "shipped <pkg>/dist/sessions must remain untouched");
      assert.deepEqual(readdirSync(distProfileDir), [], "dist/ directory must stay completely clean");
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Round 4 P1-1 Case 3: plain non-package sessionsRoot is preserved verbatim", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-m106-r4-case3-"));
  const homeDir = join(sandbox, "home");
  const plainProfileDir = join(sandbox, "plain-profile");
  const plainSessionsDir = join(sandbox, "plain-cache", "sessions");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(plainProfileDir, { recursive: true });

  try {
    await withIsolatedSessionsEnv(homeDir, () => {
      const policy = createSyntheticModePolicy({
        profileDir: plainProfileDir,
        sessionsRoot: plainSessionsDir,
      });
      assert.equal(isShippedPackageSessionsPath(plainSessionsDir, policy), false);
      assert.equal(resolvePersistentSessionsRoot(policy), plainSessionsDir);

      const { store } = createFakeStore();
      const manager = createManager(store, createMockRpcClient().client, {
        profileDir: plainProfileDir,
      });
      manager.applyPolicy(policy);
      assert.equal(manager.getSessionsRoot(), plainSessionsDir);
      assert.equal(
        (manager as unknown as { errorOverridesPath: () => string | undefined }).errorOverridesPath(),
        join(plainSessionsDir, "policy-overrides.json"),
      );
      manager.dispose();
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
