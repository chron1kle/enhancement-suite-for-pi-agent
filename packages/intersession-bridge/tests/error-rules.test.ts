import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  defaultErrorHandlingConfig,
  ErrorAttemptTracker,
  extractHttpStatusCode,
  extractHttpStatusCodes,
  mergeErrorHandlingLayers,
  testErrorAgainstRules,
  validateSafeRegex,
  type ErrorHandlingConfig,
} from "../src/error-rules.ts";
import { parseErrorRulesCommand } from "../src/index.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

const FIXTURE_ROOT = mkdtempSync(join(tmpdir(), "pi-error-rules-"));
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitError(mock: ReturnType<typeof createMockRpcClient>, message: string): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

function emitDegeneration(mock: ReturnType<typeof createMockRpcClient>, text: string): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text }],
      usage: { input: 12_000, output: 5, totalTokens: 12_005 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

function makePolicy(
  overrides: Partial<Parameters<typeof createSyntheticModePolicy>[0]> = {},
) {
  return createSyntheticModePolicy({
    ...overrides,
    topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
  });
}

function fastConfig(overrides: Partial<ErrorHandlingConfig> = {}): ErrorHandlingConfig {
  const base = defaultErrorHandlingConfig();
  return {
    ...base,
    ...overrides,
    rules: base.rules.map((rule) =>
      rule.id === "upstream-5xx-progressive"
        ? { ...rule, retry: { ...rule.retry, delaysSec: [0.02, 0.02, 0.02] } }
        : rule.id === "rate-limit-or-quota-429"
          ? { ...rule, retry: { ...rule.retry, delaysSec: [0.02, 0.02, 0.02] } }
          : rule,
    ),
  };
}

test("extractHttpStatusCode/Codes cover 502:{}, 429:{}, HTTP 502, status 502, statusCode, code, HTML title and Retry failed", () => {
  assert.equal(extractHttpStatusCode('502: {"error":"bad gateway"}'), 502);
  assert.equal(extractHttpStatusCode('429: {"error":"quota"}'), 429);
  assert.equal(extractHttpStatusCode("HTTP 502 Bad Gateway"), 502);
  assert.equal(extractHttpStatusCode("status 502"), 502);
  assert.equal(extractHttpStatusCode("statusCode: 503"), 503);
  assert.equal(extractHttpStatusCode('"code": 502'), 502);
  assert.equal(extractHttpStatusCode("<title>502 Bad Gateway</title>"), 502);
  assert.equal(extractHttpStatusCode("Retry failed after upstream error: 504 Gateway Timeout"), 504);
  assert.deepEqual(extractHttpStatusCodes("429 then 502: {...}"), [429, 502]);
  assert.equal(extractHttpStatusCode("read upstream stream: unexpected EOF"), undefined);
  assert.equal(extractHttpStatusCode("elapsed 4500ms"), undefined);
});

test("validateSafeRegex rejects ReDoS patterns and enforces length budget", () => {
  assert.equal(validateSafeRegex("HTTP\\s+50[0-9]").ok, true);
  assert.equal(validateSafeRegex("(a+)+").ok, false);
  assert.equal(validateSafeRegex("(.*)*").ok, false);
  assert.equal(validateSafeRegex(".*.*").ok, false);
  assert.equal(validateSafeRegex("x".repeat(201)).ok, false);
  assert.equal(validateSafeRegex("(a)\\1+").ok, false);
});

test("ErrorAttemptTracker supports 429->502 cross-code track switch and maxTotalAttemptsPerTurn", () => {
  const tracker = new ErrorAttemptTracker();
  const config = fastConfig();
  const turn = "w: T-1";
  const first = testErrorAgainstRules(config, tracker, turn, { rawMessage: '429: {"error":"quota"}' });
  assert.equal(first?.rule.id, "rate-limit-or-quota-429");
  tracker.recordAttempt(turn, first!.rule.id);
  assert.equal(tracker.getAttempt(turn, "rate-limit-or-quota-429"), 1);
  const second = testErrorAgainstRules(config, tracker, turn, { rawMessage: '502: {"error":"bad gateway"}' });
  assert.equal(second?.rule.id, "upstream-5xx-progressive");
  assert.equal(second?.attempt, 1, "switching codes starts a fresh rule track");
  assert.equal(second?.totalAttemptsForTurn, 1);
  tracker.recordAttempt(turn, second!.rule.id);
  assert.equal(tracker.getTurnTotal(turn), 2);

  const tight = fastConfig({ maxTotalAttemptsPerTurn: 2 });
  tracker.recordAttempt(turn, "upstream-5xx-progressive");
  const exhausted = testErrorAgainstRules(tight, tracker, turn, { rawMessage: "502: timeout" });
  assert.equal(exhausted?.exhausted, true);
  tracker.resetTurn(turn);
  assert.equal(tracker.getTurnTotal(turn), 0);
});

test("mergeErrorHandlingLayers merges static + global + local by rule id", () => {
  const merged = mergeErrorHandlingLayers(
    defaultErrorHandlingConfig(),
    { rules: [{ id: "upstream-5xx-progressive", priority: 30, match: {}, retry: { delaysSec: [3] }, onExhausted: { action: "fallback_and_recover", modelCooldownSec: 60 } }] },
    { rules: [{ id: "upstream-5xx-progressive", priority: 30, match: {}, retry: { delaysSec: [1] }, onExhausted: { action: "fallback_and_recover", modelCooldownSec: 30 } }] },
  );
  const rule = merged.rules.find((r) => r.id === "upstream-5xx-progressive")!;
  assert.equal(rule.retry.delaysSec[0], 1);
  assert.equal(rule.onExhausted.modelCooldownSec, 30);
  assert.equal(rule.source, "local");
});

test("managed pi-rpc disables native auto-retry on startup", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const base = createMockRpcClient();
  const autoRetryCalls: boolean[] = [];
  const client = {
    ...base.client,
    setAutoRetry: async (enabled: boolean) => { autoRetryCalls.push(enabled); },
  };
  const manager = createManager(store, client, {
    profileDir: join(FIXTURE_ROOT, "profile-native-retry"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
  });
  await manager.bind({ name: "w-native", cwd: FIXTURE_ROOT, profile: "worker" });
  assert.deepEqual(autoRetryCalls, [false]);
});

test("502/unexpected EOF retries on original model then fallback_and_recover auto-resumes prompt", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const base = createMockRpcClient({
    model: { provider: "synth", id: "alpha-pro" },
    availableModels: [
      { provider: "synth", id: "alpha-pro", name: "Alpha Pro", reasoning: true, contextWindow: 100000 },
      { provider: "synth", id: "beta-standard", name: "Beta Standard", reasoning: true, contextWindow: 100000 },
    ],
  });
  const autoRetryCalls: boolean[] = [];
  const client = {
    ...base.client,
    setAutoRetry: async (enabled: boolean) => { autoRetryCalls.push(enabled); },
  };
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const manager = createManager(store, client, {
    profileDir: join(FIXTURE_ROOT, "profile-502"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onBridgeEvent: (event) => void events.push(event as unknown as { type: string }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-502"),
    errorHandling: fastConfig(),
    resolveModelOnErrorRule: (ctx) =>
      ctx.action === "fallback_and_recover"
        ? { nextModel: "synth/beta-standard", studioHoldMs: 60_000 }
        : {},
  }));
  await manager.bind({ name: "w-502", cwd: FIXTURE_ROOT, profile: "worker" });
  assert.deepEqual(autoRetryCalls, [false]);
  await manager.dispatch({ taskId: "T-502", worker: "w-502", goal: "Recover 502", acceptance: ["ok"] });
  const initialPrompt = base.promptCalls[0];
  assert.ok(initialPrompt);

  for (let i = 0; i < 3; i += 1) {
    emitError(base, i === 1 ? "Error: read upstream stream: unexpected EOF" : '502: {"error":"bad gateway"}');
    await delay(40);
  }
  assert.equal(base.promptCalls.length, 4, "3 in-place retries on the original model");
  assert.equal(base.promptCalls.slice(0, 4).every((p) => p === initialPrompt), true);
  assert.equal(manager.getErrorHandlingConfig().rules.find((r) => r.id === "upstream-5xx-progressive")?.id, "upstream-5xx-progressive");

  // 4th error exhausts the 3 delays -> switch to healthy fallback and auto-resume.
  emitError(base, "502: upstream unavailable");
  await delay(80);
  assert.equal(base.setModelCalls.some((c) => c.modelId === "beta-standard"), true);
  assert.equal(base.promptCalls.length, 5, "fallback auto-resumes original prompt");
  assert.equal(base.promptCalls[4], initialPrompt);
  assert.equal(store.getWorker("w-502")?.status, "waiting_llm");
  assert.equal(events.some((e) => e.type === "error_rule_matched"), true);
  assert.equal(events.some((e) => e.type === "error_rule_exhausted"), true);
  assert.equal(events.some((e) => e.type === "web_studio_switched"), true);
});

test("quota_fallback halts with QUOTA_EXHAUSTED_HALTED when no free candidate exists", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const base = createMockRpcClient({ model: { provider: "paid", id: "alpha-paid" } });
  const errors: unknown[] = [];
  const manager = createManager(store, base.client, {
    profileDir: join(FIXTURE_ROOT, "profile-quota"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onWorkerError: (notice) => void errors.push(notice),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-quota"),
    errorHandling: fastConfig({ freeTierModels: ["free/gamma"] }),
    resolveModelOnErrorRule: (ctx) =>
      ctx.action === "quota_fallback" ? { halt: true, marker: "[QUOTA_EXHAUSTED_HALTED]" } : {},
  }));
  await manager.bind({ name: "w-quota", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-QUOTA", worker: "w-quota", goal: "Quota", acceptance: ["ok"] });
  for (let i = 0; i < 4; i += 1) {
    emitError(base, '429: {"error":"quota exhausted"}');
    await delay(45);
  }
  assert.equal(base.setModelCalls.length, 0, "no fallback to paid model");
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { autoFallbackSuppressed?: boolean }).autoFallbackSuppressed, true);
});

test("fallback setModel/prompt failure falls back to error and routed notice", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const base = createMockRpcClient({ model: { provider: "synth", id: "alpha-pro" } });
  const errors: unknown[] = [];
  const manager = createManager(store, base.client, {
    profileDir: join(FIXTURE_ROOT, "profile-fail"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onWorkerError: (notice) => void errors.push(notice),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-fail"),
    errorHandling: fastConfig(),
    resolveModelOnErrorRule: (ctx) =>
      ctx.action === "fallback_and_recover" ? { nextModel: "synth/beta-standard" } : {},
  }));
  let failPrompt = false;
  const client = {
    ...base.client,
    setModel: async (provider: string, modelId: string) => {
      if (modelId === "beta-standard") throw new Error("fallback model unavailable");
      return base.client.setModel!(provider, modelId);
    },
    prompt: async (message: string) => {
      if (failPrompt) throw new Error("fallback prompt failed");
      return base.client.prompt(message);
    },
  };
  const manager2 = createManager(store, client, {
    profileDir: join(FIXTURE_ROOT, "profile-fail"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onWorkerError: (notice) => void errors.push(notice),
  });
  manager2.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-fail"),
    errorHandling: fastConfig(),
    resolveModelOnErrorRule: (ctx) =>
      ctx.action === "fallback_and_recover" ? { nextModel: "synth/beta-standard" } : {},
  }));
  await manager2.bind({ name: "w-fail", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager2.dispatch({ taskId: "T-FAIL", worker: "w-fail", goal: "Fail", acceptance: ["ok"] });
  for (let i = 0; i < 4; i += 1) {
    emitError(base, '502: {"error":"bad gateway"}');
    await delay(40);
  }
  assert.equal(errors.length, 1, "setModel failure surfaces routed error");
  assert.match(String((errors[0] as { errorMessage?: string }).errorMessage), /fallback model unavailable/);
  assert.equal(store.getWorker("w-fail")?.status, "error");

  // Now let setModel succeed but prompt fail on recovery.
  failPrompt = true;
  errors.length = 0;
  const store2 = createFakeStore().store;
  store2.setMode({ enabled: true, epoch: 1 });
  const base2 = createMockRpcClient({ model: { provider: "synth", id: "alpha-pro" } });
  const manager3 = createManager(store2, {
    ...base2.client,
    prompt: async (message: string) => {
      if (failPrompt) throw new Error("fallback prompt failed");
      return base2.client.prompt(message);
    },
  }, {
    profileDir: join(FIXTURE_ROOT, "profile-fail2"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onWorkerError: (notice) => void errors.push(notice),
  });
  manager3.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-fail2"),
    errorHandling: fastConfig(),
    resolveModelOnErrorRule: (ctx) =>
      ctx.action === "fallback_and_recover" ? { nextModel: "synth/beta-standard" } : {},
  }));
  failPrompt = false;
  await manager3.bind({ name: "w-fail2", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager3.dispatch({ taskId: "T-FAIL2", worker: "w-fail2", goal: "Fail2", acceptance: ["ok"] });
  failPrompt = true;
  for (let i = 0; i < 4; i += 1) {
    emitError(base2, '502: {"error":"bad gateway"}');
    await delay(40);
  }
  assert.equal(errors.length, 1, "prompt failure surfaces routed error");
  assert.match(String((errors[0] as { errorMessage?: string }).errorMessage), /fallback prompt failed/);
});

test("pending_idle implicit degeneration replays swallowed prompt on alternate model and restores preferred model after hold", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const base = createMockRpcClient({
    model: { provider: "example", id: "web-primary" },
  });
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const manager = createManager(store, base.client, {
    profileDir: join(FIXTURE_ROOT, "profile-degen"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onBridgeEvent: (event) => void events.push(event as unknown as { type: string }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "profile-degen"),
    errorHandling: fastConfig(),
    resolveModelOnErrorRule: (ctx) =>
      ctx.rule.id === "implicit-degeneration-http200"
        ? { nextModel: "example/studio-alt", studioHoldMs: 150 }
        : {},
  }));
  await manager.bind({ name: "w-degen", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({
    taskId: "T-DEGEN",
    worker: "w-degen",
    goal: "[Task Steer] Implicit degeneration guard",
    acceptance: ["ok"],
  });
  const triggerPrompt = base.promptCalls[0]!;
  // Simulate active subtree (child worker bound) so settledStatus would be pending_idle.
  store.updateWorker("w-child", {
    name: "w-child",
    parent: "w-degen",
    status: "waiting_llm",
    lifecycle: "active",
    backend: "pi-rpc",
    profile: "worker",
    boundAt: Date.now(),
    lastSeen: Date.now(),
    stateUpdatedAt: Date.now(),
  } as never);
  store.updateWorker("w-degen", {
    children: ["w-child"],
    contextUsage: { usedTokens: 12_000, contextWindow: 100_000, percent: 12, updatedAt: Date.now() },
    messageCount: 8,
  });
  emitDegeneration(base, "What would you like to work on today?");
  await delay(100);
  assert.equal(events.some((e) => e.type === "degeneration_detected"), true);
  assert.equal(events.some((e) => e.type === "web_studio_switched"), true);
  assert.equal(base.promptCalls.length, 2, "swallowed trigger prompt is replayed");
  assert.equal(base.promptCalls[1], triggerPrompt);
  assert.equal(base.setModelCalls.some((c) => c.modelId === "studio-alt"), true);

  // Studio hold expiry restores preferred model at a safe idle boundary.
  store.updateWorker("w-degen", { status: "idle" });
  await delay(400);
  assert.equal(base.setModelCalls.some((c) => c.modelId === "web-primary"), true);
  assert.equal(events.some((e) => e.type === "web_studio_restored"), true);
});

test("/delegation errors list|test|set|reset operate on the shared config", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    profileDir: join(FIXTURE_ROOT, "profile-errors-cmd"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
  });
  const notes: Array<{ text: string; level?: string }> = [];
  const ctx = {
    ui: { notify: (text: string, level?: string) => void notes.push({ text, level }) },
  } as never;
  parseErrorRulesCommand(["list"], ctx, manager, "delegation");
  assert.match(notes.at(-1)!.text, /upstream-5xx-progressive/);

  parseErrorRulesCommand(["test", '"502: {\\"error\\":\\"bad gateway\\"}"'], ctx, manager, "delegation");
  assert.match(notes.at(-1)!.text, /Matched: upstream-5xx-progressive/);

  parseErrorRulesCommand(["set", "upstream-5xx-progressive", "delays=1,2,3", "cooldown=120s", "local"], ctx, manager, "delegation");
  assert.match(notes.at(-1)!.text, /Updated rule upstream-5xx-progressive/);
  const after = manager.getErrorHandlingConfig().rules.find((r) => r.id === "upstream-5xx-progressive")!;
  assert.deepEqual([...after.retry.delaysSec], [1, 2, 3]);
  assert.equal(after.onExhausted.modelCooldownSec, 120);

  parseErrorRulesCommand(["reset", "upstream-5xx-progressive", "local"], ctx, manager, "delegation");
  assert.match(notes.at(-1)!.text, /Reset upstream-5xx-progressive/);
});

test("temporary session isolation", () => {
  assert.equal(process.env.PI_DELEGATION_IGNORE_HOME_PROFILE, "1");
});
