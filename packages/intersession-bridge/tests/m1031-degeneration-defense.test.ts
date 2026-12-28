import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  createStatelessDegenerationJudge,
  DEGENERATION_JUDGE_MAX_TRIGGER_CHARS,
  estimateConservativeTokens,
  parseJudgeVerdictJson,
  parseProviderModelRef,
  truncateTriggerInput,
  type DegenerationJudgeFn,
  type DegenerationJudgeRequest,
  type DegenerationJudgeVerdict,
} from "../src/degeneration-judge.ts";
import {
  defaultErrorHandlingConfig,
  isDegenerationSignature,
  type ErrorHandlingConfig,
} from "../src/error-rules.ts";
import { PassThroughModelStrategy } from "../src/model-priority.ts";
import type { ModelStrategyProvider } from "../src/spi.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

const FIXTURE_ROOT = mkdtempSync(join(tmpdir(), "pi-m1031-degen-"));
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";

test.after(() => {
  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fastErrorConfig(overrides: Partial<ErrorHandlingConfig> = {}): ErrorHandlingConfig {
  const base = defaultErrorHandlingConfig();
  return { ...base, ...overrides };
}

function makePolicy(
  overrides: Partial<Parameters<typeof createSyntheticModePolicy>[0]> = {},
) {
  return createSyntheticModePolicy({
    ...overrides,
    topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
  });
}

function emitAssistantTurn(
  mock: ReturnType<typeof createMockRpcClient>,
  options: {
    text?: string;
    thinking?: string;
    toolCalls?: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>;
    usageOutput?: number;
    stopReason?: string;
  },
): void {
  const content: Array<Record<string, unknown>> = [];
  if (options.thinking !== undefined) {
    content.push({ type: "thinking", thinking: options.thinking });
  }
  if (options.text !== undefined) {
    content.push({ type: "text", text: options.text });
  }
  for (const tc of options.toolCalls ?? []) {
    content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments ?? {} });
  }
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: options.stopReason ?? "stop",
      timestamp: Date.now(),
      content,
      usage: {
        input: 10_000,
        output: options.usageOutput ?? 0,
        totalTokens: 10_000 + (options.usageOutput ?? 0),
      },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("M10.3.1 static signatures and judge helpers align", () => {
  assert.equal(isDegenerationSignature("Hi! What can I help you with today?"), true);
  assert.equal(isDegenerationSignature("What can I help you with?"), true);
  assert.equal(isDegenerationSignature("How can I help you today?"), true);
  assert.equal(isDegenerationSignature("What can I do for you?"), true);
  assert.equal(isDegenerationSignature("How may I assist you?"), true);
  assert.equal(isDegenerationSignature("Hi!"), true);
  assert.equal(isDegenerationSignature("Hello."), true);
  assert.equal(isDegenerationSignature("Hey!"), true);
  assert.equal(isDegenerationSignature("你好！"), true);
  assert.equal(isDegenerationSignature("OK"), false);
  assert.equal(isDegenerationSignature("869874d"), false);
  assert.equal(isDegenerationSignature("VERDICT: GO"), false);

  assert.deepEqual(parseProviderModelRef("provider-a/model/sub"), {
    provider: "provider-a",
    modelId: "model/sub",
  });
  assert.equal(parseProviderModelRef("invalid-no-slash"), undefined);
  assert.equal(parseProviderModelRef("/missing-provider"), undefined);

  const long = "x".repeat(DEGENERATION_JUDGE_MAX_TRIGGER_CHARS + 500);
  assert.equal(truncateTriggerInput(long).length, DEGENERATION_JUDGE_MAX_TRIGGER_CHARS);

  assert.ok(estimateConservativeTokens("Hi! What can I help you with today?") <= 30);
  assert.ok(estimateConservativeTokens("你好！请问有什么可以帮您？") <= 30);
  assert.ok(
    estimateConservativeTokens(
      "我已经完成了全部代码修改、补充了单元测试并验证了所有构建门禁，所有命令退出码均为零，结果稳定可靠。",
    ) > 30,
  );

  assert.deepEqual(parseJudgeVerdictJson('{"valid":true,"reason":"ok"}'), {
    valid: true,
    reason: "ok",
  });
  assert.deepEqual(parseJudgeVerdictJson('```json\n{"valid":false,"reason":"amnesia"}\n```'), {
    valid: false,
    reason: "amnesia",
  });
  assert.equal(parseJudgeVerdictJson('{"valid":"true","reason":"bad type"}'), undefined);
  assert.equal(parseJudgeVerdictJson("not json at all"), undefined);
  assert.equal(parseJudgeVerdictJson(""), undefined);
});

test("M10.3.1 createStatelessDegenerationJudge: registry streamSimple, complete fallback, lazy runtime, timeout & malformed JSON", async () => {
  const streamCalls: Array<{ model: unknown; context: any; options: any }> = [];
  const judgeStream = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId, api: "openai-completions" }),
      streamSimple: (model, context, options) => {
        streamCalls.push({ model, context, options });
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: '{"valid":true,"reason":"short confirmation"}' }],
          }),
        };
      },
    }),
  });
  const okVerdict = await judgeStream({
    triggerInput: "y".repeat(2_000),
    assistantText: "OK",
    model: "synth/judge-model",
    timeoutMs: 8_000,
  });
  assert.equal(okVerdict.valid, true);
  assert.equal(okVerdict.source, "judge");
  assert.equal(streamCalls.length, 1);
  assert.equal(streamCalls[0]!.options.reasoning, "off");
  assert.equal(streamCalls[0]!.options.maxTokens, 64);
  assert.equal(streamCalls[0]!.options.maxRetries, 0);
  assert.equal(streamCalls[0]!.options.disableContinuation, true);
  assert.equal(streamCalls[0]!.options.timeoutMs, 8_000);
  assert.ok(streamCalls[0]!.options.signal instanceof AbortSignal);
  assert.equal(streamCalls[0]!.context.tools, undefined);
  const userText = String(streamCalls[0]!.context.messages[0].content[0].text);
  assert.ok(!userText.includes("y".repeat(1_501)), "trigger input must be capped <= 1500 chars");

  // Google API complete() fallback sets thinking: { enabled: false }.
  const completeCalls: Array<{ options: any }> = [];
  const judgeComplete = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId, api: "google-generative-ai" }),
      complete: async (_model, _context, options) => {
        completeCalls.push({ options });
        return {
          stopReason: "stop",
          content: [{ type: "text", text: '{"valid":false,"reason":"greeting reset"}' }],
        };
      },
    }),
  });
  const badVerdict = await judgeComplete({
    triggerInput: "check diff",
    assistantText: "Hi! What can I help you with today?",
    model: "synth/google-judge",
  });
  assert.equal(badVerdict.valid, false);
  assert.equal(badVerdict.source, "judge");
  assert.deepEqual(completeCalls[0]!.options.thinking, { enabled: false });
  assert.equal(completeCalls[0]!.options.maxTokens, 64);

  // Lazy ModelRuntime fallback when registry is absent.
  let runtimeCreated = 0;
  let runtimeOptions: any;
  const judgeLazy = createStatelessDegenerationJudge({
    createRuntime: async () => {
      runtimeCreated += 1;
      return {
        getModel: (provider, modelId) => ({ provider, id: modelId }),
        completeSimple: async (_model, _context, options) => {
          runtimeOptions = options;
          return {
            stopReason: "stop",
            content: [{ type: "text", text: '{"valid":true,"reason":"commit hash"}' }],
          };
        },
      };
    },
  });
  const lazyVerdict = await judgeLazy({
    triggerInput: "give commit hash",
    assistantText: "869874d",
    model: "synth/lazy-judge",
  });
  assert.equal(lazyVerdict.valid, true);
  assert.equal(runtimeCreated, 1);
  assert.equal(runtimeOptions.reasoning, "off");
  assert.equal(runtimeOptions.maxTokens, 64);

  // Hard timeout when mock ignores AbortSignal -> static fallback (greeting flagged, non-greeting fail-open).
  const judgeTimeout = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId }),
      streamSimple: () => ({
        result: () => new Promise(() => {}),
      }),
    }),
  });
  const timedOutGreeting = await judgeTimeout({
    triggerInput: "fix tests",
    assistantText: "Hi! What can I help you with today?",
    model: "synth/slow-judge",
    timeoutMs: 25,
  });
  assert.equal(timedOutGreeting.valid, false);
  assert.equal(timedOutGreeting.source, "static_fallback");
  const timedOutOk = await judgeTimeout({
    triggerInput: "give hash",
    assistantText: "869874d",
    model: "synth/slow-judge",
    timeoutMs: 25,
  });
  assert.equal(timedOutOk.valid, true);
  assert.equal(timedOutOk.source, "fail_open");

  // Thrown error, error assistant message, bad JSON, unconfigured model -> static fallback / fail-open.
  const judgeThrow = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId }),
      streamSimple: () => ({ result: async () => { throw new Error("HTTP 502"); } }),
    }),
  });
  assert.equal(
    (await judgeThrow({ triggerInput: "t", assistantText: "Hi!", model: "synth/j" })).valid,
    false,
  );
  assert.equal(
    (await judgeThrow({ triggerInput: "t", assistantText: "VERDICT: GO", model: "synth/j" })).valid,
    true,
  );

  const judgeBadJson = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId }),
      streamSimple: () => ({
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: '{"valid":"nope"}' }],
        }),
      }),
    }),
  });
  assert.equal(
    (await judgeBadJson({ triggerInput: "t", assistantText: "OK", model: "synth/j" })).source,
    "fail_open",
  );
  assert.equal(
    (await judgeBadJson({ triggerInput: "t", assistantText: "Hi! What can I help you with today?", model: "synth/j" })).source,
    "static_fallback",
  );

  const judgeErrorMsg = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId }),
      streamSimple: () => ({
        result: async () => ({
          stopReason: "error",
          errorMessage: "429 quota",
          content: [],
        }),
      }),
    }),
  });
  assert.equal(
    (await judgeErrorMsg({ triggerInput: "t", assistantText: "869874d", model: "synth/j" })).source,
    "fail_open",
  );

  assert.equal(
    (await judgeStream({ triggerInput: "t", assistantText: "OK", model: undefined })).source,
    "fail_open",
  );
});

test("M10.3.1 scenarios 1 & 2: valid short replies pass (bypassing soft_reject_empty_turn); invalid greetings & cross-language variants detour to -studio", async () => {
  // Scenario 1: OK / 869874d / VERDICT: GO pass cleanly even when settlement hook would soft-reject.
  for (const reply of ["OK", "869874d", "VERDICT: GO"]) {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "example", id: "primary-web" },
      thinkingLevel: "high",
      availableModels: [{ provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 }],
    });
    const judgeCalls: DegenerationJudgeRequest[] = [];
    const settled: Array<{ text: string }> = [];
    let holdCalls = 0;
    const manager = createManager(store, mock.client, {
      profileDir: join(FIXTURE_ROOT, `valid-${reply.replace(/\W/g, "")}`),
      sessionsRoot: join(FIXTURE_ROOT, "sessions"),
      onTurnSettled: (n) => void settled.push({ text: n.text }),
      degenerationJudge: async (req) => {
        judgeCalls.push(req);
        return { valid: true, reason: "valid short reply", source: "judge" };
      },
    });
    const strategy: ModelStrategyProvider = new PassThroughModelStrategy();
    strategy.evaluateTurnSettlement = () => {
      holdCalls += 1;
      return { action: "hold_and_retry", retryMode: "same_model", reason: "soft_reject_empty_turn", maxAttempts: 1 };
    };
    manager.applyPolicy(makePolicy({
      profileDir: join(FIXTURE_ROOT, `valid-${reply.replace(/\W/g, "")}`),
      errorHandling: fastErrorConfig(),
      degenerationJudgeModel: "judge-provider/judge-model",
      modelStrategy: strategy,
    }));
    await manager.bind({ name: "w-ok", cwd: FIXTURE_ROOT, profile: "worker" });
    await manager.dispatch({ taskId: "T-OK", worker: "w-ok", goal: "Reply concisely", acceptance: ["ok"] });
    emitAssistantTurn(mock, { text: reply, usageOutput: 2 });
    await delay(40);
    assert.equal(judgeCalls.length, 1, reply);
    assert.equal(holdCalls, 0, `judge-approved ${reply} must not be withheld by soft_reject_empty_turn`);
    assert.equal(settled.length, 1, reply);
    assert.equal(settled[0]!.text, reply);
    assert.equal(mock.setModelCalls.length, 0);
  }

  // Scenario 2: "Hi! What can I help you with today?" & cross-language variant trigger -studio detour replay.
  for (const variant of [
    "Hi! What can I help you with today?",
    "こんにちは、何かお手伝いできますか？",
  ]) {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "example", id: "primary-web" },
      thinkingLevel: "high",
      availableModels: [
        { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
        { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
      ],
    });
    const events: Array<{ type: string }> = [];
    const manager = createManager(store, mock.client, {
      profileDir: join(FIXTURE_ROOT, `degen-${variant.length}`),
      sessionsRoot: join(FIXTURE_ROOT, "sessions"),
      onBridgeEvent: (e) => void events.push({ type: e.type }),
      degenerationJudge: async () => ({ valid: false, reason: "amnesia greeting", source: "judge" }),
    });
    manager.applyPolicy(makePolicy({
      profileDir: join(FIXTURE_ROOT, `degen-${variant.length}`),
      errorHandling: fastErrorConfig(),
      degenerationJudgeModel: "judge-provider/judge-model",
      resolveModelOnErrorRule: (ctx) =>
        ctx.rule.id === "implicit-degeneration-http200"
          ? { nextModel: "example/primary-studio", studioHoldMs: 5_000 }
          : {},
    }));
    await manager.bind({ name: "w-deg", cwd: FIXTURE_ROOT, profile: "worker" });
    await manager.dispatch({ taskId: "T-DEG", worker: "w-deg", goal: "Fix parser bug", acceptance: ["ok"] });
    const originalPrompt = mock.promptCalls[0]!;
    emitAssistantTurn(mock, { text: variant, usageOutput: 8 });
    await delay(60);
    assert.equal(events.some((e) => e.type === "degeneration_detected"), true, variant);
    assert.equal(events.some((e) => e.type === "web_studio_switched"), true, variant);
    assert.equal(mock.setModelCalls.some((c) => c.modelId === "primary-studio"), true, variant);
    assert.equal(mock.promptCalls.length, 2, variant);
    assert.equal(mock.promptCalls[1], originalPrompt, variant);
  }
});

test("M10.3.1 scenario 3: prior tool calls + high cumulative output never mask last-hop degeneration; triggerInput captures latest toolResult <= 1500 chars", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const judgeCalls: DegenerationJudgeRequest[] = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "multi-hop"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: async (req) => {
      judgeCalls.push(req);
      return { valid: false, reason: "lost task context after tool call", source: "judge" };
    },
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "multi-hop"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager.bind({ name: "w-hop", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-HOP", worker: "w-hop", goal: "[Task] Multi-step work", acceptance: ["ok"] });

  // Prior tool calls + large intermediate assistant output tokens.
  mock.emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "a.ts" } } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: "content", isError: false } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "toolUse",
      timestamp: Date.now(),
      content: [{ type: "thinking", thinking: "plan" }, { type: "toolCall", id: "tc-1", name: "read", arguments: {} }],
      usage: { input: 20_000, output: 1_500, totalTokens: 21_500 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "toolResult",
      toolName: "read",
      content: [{ type: "text", text: `FILE_MARKER_${"z".repeat(2_000)}` }],
    },
  } as unknown as JsonAgentSessionEvent);

  // Final hop: 0 toolCalls, no thinking, 9 tokens <= 30.
  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 9 });
  await delay(60);

  assert.equal(judgeCalls.length, 1, "last-hop degeneration must not be masked by prior tool calls");
  assert.ok(judgeCalls[0]!.triggerInput?.includes("[toolResult:read] FILE_MARKER_"));
  assert.ok((judgeCalls[0]!.triggerInput?.length ?? 0) <= DEGENERATION_JUDGE_MAX_TRIGGER_CHARS);
  assert.equal(mock.setModelCalls.some((c) => c.modelId === "primary-studio"), true);
});

test("M10.3.1 scenarios 4 & 5: non-reasoning, thinking=off, agy-cli, thinking block, last-hop toolCall, and >30 tokens all skip judge (0 calls)", async () => {
  const cases: Array<{
    name: string;
    backend?: string;
    thinkingLevel?: string;
    reasoning?: boolean;
    turn: Parameters<typeof emitAssistantTurn>[1];
  }> = [
    { name: "non-reasoning", reasoning: false, thinkingLevel: "high", turn: { text: "Hi! What can I help you with today?", usageOutput: 8 } },
    { name: "thinking-off", reasoning: true, thinkingLevel: "off", turn: { text: "Hi! What can I help you with today?", usageOutput: 8 } },
    { name: "has-thinking", reasoning: true, thinkingLevel: "high", turn: { thinking: "Checking state", text: "OK", usageOutput: 2 } },
    { name: "has-toolCall", reasoning: true, thinkingLevel: "high", turn: { toolCalls: [{ id: "t1", name: "read" }], text: "OK", usageOutput: 2 } },
    { name: "over-30-tokens", reasoning: true, thinkingLevel: "high", turn: { text: "Here is a normal detailed answer exceeding threshold.", usageOutput: 31 } },
  ];

  for (const c of cases) {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "example", id: "primary-web" },
      thinkingLevel: c.thinkingLevel ?? "high",
      availableModels: [{
        provider: "example",
        id: "primary-web",
        name: "M",
        reasoning: c.reasoning ?? true,
        contextWindow: 100_000,
      }],
    });
    let judgeCount = 0;
    const manager = createManager(store, mock.client, {
      profileDir: join(FIXTURE_ROOT, `skip-${c.name}`),
      sessionsRoot: join(FIXTURE_ROOT, "sessions"),
      degenerationJudge: async () => {
        judgeCount += 1;
        return { valid: false, reason: "should never run", source: "judge" };
      },
    });
    manager.applyPolicy(makePolicy({
      profileDir: join(FIXTURE_ROOT, `skip-${c.name}`),
      errorHandling: fastErrorConfig(),
      degenerationJudgeModel: "judge-provider/judge-model",
    }));
    await manager.bind({
      name: `w-${c.name}`,
      cwd: FIXTURE_ROOT,
      profile: "worker",
      thinkingLevel: (c.thinkingLevel as "off" | "high") ?? "high",
    });
    await manager.dispatch({ taskId: `T-${c.name}`, worker: `w-${c.name}`, goal: "Test skip", acceptance: ["ok"] });
    emitAssistantTurn(mock, c.turn);
    await delay(40);
    assert.equal(judgeCount, 0, `${c.name} must invoke judge 0 times`);
  }

  // agy-cli backend exemption.
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const agyMock = createMockRpcClient({ model: { provider: "example", id: "cli-model" } });
  let agyJudgeCount = 0;
  const agyManager = createManager(store, agyMock.client, {
    profileDir: join(FIXTURE_ROOT, "skip-agy"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: async () => {
      agyJudgeCount += 1;
      return { valid: false, reason: "should never run", source: "judge" };
    },
    agyRunner: {
      run: async () => ({ code: 0, stdout: "Hi!", stderr: "" }),
    } as never,
  });
  agyManager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "skip-agy"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
  }));
  await agyManager.bind({ name: "w-agy", cwd: FIXTURE_ROOT, profile: "worker", backend: "agy-cli" });
  store.updateWorker("w-agy", { backend: "agy-cli", status: "waiting_llm" });
  emitAssistantTurn(agyMock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(40);
  assert.equal(agyJudgeCount, 0, "agy-cli must be exempt from judge");
});

test("M10.3.1 scenario 7: per-task consecutive degeneration replay cap is 2; 3rd releases settlement", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const events: Array<{ type: string; reason?: string }> = [];
  const settled: Array<{ text: string }> = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "cap-2"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onBridgeEvent: (e) => void events.push({ type: e.type, reason: e.reason }),
    onTurnSettled: (n) => void settled.push({ text: n.text }),
    degenerationJudge: async () => ({ valid: false, reason: "still degenerated", source: "judge" }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "cap-2"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    degenerationMaxReplays: 2,
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager.bind({ name: "w-cap", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-CAP", worker: "w-cap", goal: "Task cap", acceptance: ["ok"] });

  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  assert.equal(mock.promptCalls.length, 3, "initial prompt + 2 replays");
  assert.equal(settled.length, 0, "first 2 degenerations must be withheld");

  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  assert.equal(mock.promptCalls.length, 3, "3rd degeneration must not replay");
  assert.equal(
    events.some((e) => e.type === "error_rule_exhausted" && e.reason === "degeneration_max_replays_exhausted"),
    true,
  );
  assert.equal(settled.length, 1, "3rd degeneration must release settlement");
});

test("M10.3.1 scenario 8: abort/dispose during await judge safely cancels replay", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  let resolveJudge!: (verdict: DegenerationJudgeVerdict) => void;
  const settled: Array<{ text: string }> = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "race-abort"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onTurnSettled: (n) => void settled.push({ text: n.text }),
    degenerationJudge: () =>
      new Promise<DegenerationJudgeVerdict>((resolve) => {
        resolveJudge = resolve;
      }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "race-abort"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager.bind({ name: "w-race", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-RACE", worker: "w-race", goal: "Race abort", acceptance: ["ok"] });

  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(10);
  await manager.abort("T-RACE", { reason: "cancelled" });
  resolveJudge({ valid: false, reason: "late verdict", source: "judge" });
  await delay(50);

  assert.equal(mock.setModelCalls.length, 0, "aborted task must not switch model after late judge verdict");
  assert.equal(mock.promptCalls.length, 1, "aborted task must not replay prompt");
  assert.equal(settled.length, 0, "aborted task must not emit duplicate settlement");

  // Also verify dispose cancels late judge verdict cleanly.
  const store2 = createFakeStore().store;
  store2.setMode({ enabled: true, epoch: 1 });
  const mock2 = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
  });
  let resolveJudge2!: (verdict: DegenerationJudgeVerdict) => void;
  const manager2 = createManager(store2, mock2.client, {
    profileDir: join(FIXTURE_ROOT, "race-dispose"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: () =>
      new Promise<DegenerationJudgeVerdict>((resolve) => {
        resolveJudge2 = resolve;
      }),
  });
  manager2.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "race-dispose"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio" }),
  }));
  await manager2.bind({ name: "w-disp", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager2.dispatch({ taskId: "T-DISP", worker: "w-disp", goal: "Race dispose", acceptance: ["ok"] });
  emitAssistantTurn(mock2, { text: "Hi!", usageOutput: 2 });
  await delay(10);
  manager2.dispose();
  resolveJudge2({ valid: false, reason: "late after dispose", source: "judge" });
  await delay(40);
  assert.equal(mock2.setModelCalls.length, 0);
  assert.equal(mock2.promptCalls.length, 1);
});

test("M10.3.1 deliverWorkerInjection updates trigger input & lastPrompt for idle prompt and followUp", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const judgeCalls: DegenerationJudgeRequest[] = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "inject"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: async (req) => {
      judgeCalls.push(req);
      return { valid: false, reason: "greeting after inject", source: "judge" };
    },
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "inject"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager.bind({ name: "w-inj", cwd: FIXTURE_ROOT, profile: "worker" });

  // Idle prompt injection path.
  assert.equal(await manager.injectToWorker("w-inj", "[Subworker Turn Settled] child-1 SETTLED: done"), true);
  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  assert.equal(judgeCalls.length, 1);
  assert.equal(judgeCalls[0]!.triggerInput, "[Subworker Turn Settled] child-1 SETTLED: done");
  assert.equal(mock.promptCalls.at(-1), "[Subworker Turn Settled] child-1 SETTLED: done");

  // Streaming followUp injection path.
  mock.setState({ isStreaming: true });
  assert.equal(await manager.injectToWorker("w-inj", "[Subworker Turn Settled] child-2 SETTLED: ready"), true);
  mock.setState({ isStreaming: false });
  emitAssistantTurn(mock, { text: "Hi!", usageOutput: 2 });
  await delay(60);
  assert.equal(judgeCalls.length, 2);
  assert.equal(judgeCalls[1]!.triggerInput, "[Subworker Turn Settled] child-2 SETTLED: ready");
  assert.equal(mock.promptCalls.at(-1), "[Subworker Turn Settled] child-2 SETTLED: ready");
});

test("M10.3.1 audit P1-1: new injection during await judge aborts stale signal and lets Turn 2 judge and settle", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const judgeCalls: Array<{
    req: DegenerationJudgeRequest;
    resolve: (v: DegenerationJudgeVerdict) => void;
  }> = [];
  const settled: Array<{ text: string }> = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "p1-1-turn2"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onTurnSettled: (n) => void settled.push({ text: n.text }),
    degenerationJudge: (req) =>
      new Promise<DegenerationJudgeVerdict>((resolve) => {
        judgeCalls.push({ req, resolve });
      }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "p1-1-turn2"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
  }));
  await manager.bind({ name: "w-turn2", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-T2", worker: "w-turn2", goal: "Turn 1", acceptance: ["ok"] });

  emitAssistantTurn(mock, { text: "OK", usageOutput: 2 });
  await delay(10);
  assert.equal(judgeCalls.length, 1);
  assert.equal(judgeCalls[0]!.req.signal?.aborted, false);

  // New injection arrives while Judge 1 is still pending -> aborts Judge 1 and starts Turn 2.
  assert.equal(await manager.injectToWorker("w-turn2", "[Subworker Turn Settled] turn-2 input"), true);
  assert.equal(judgeCalls[0]!.req.signal?.aborted, true, "stale judge signal must be aborted on new turn");

  // Turn 2 completes quickly and hits Stage-1 physical screen.
  emitAssistantTurn(mock, { text: "869874d", usageOutput: 3 });
  await delay(10);
  assert.equal(judgeCalls.length, 2, "Turn 2 must run its own judge without being blocked by Turn 1");
  judgeCalls[1]!.resolve({ valid: true, reason: "valid commit hash", source: "judge" });
  // Late Turn 1 verdict arrives afterwards and must be ignored.
  judgeCalls[0]!.resolve({ valid: false, reason: "late stale turn 1", source: "judge" });
  await delay(50);

  assert.equal(settled.length, 1, "Turn 2 must settle exactly once");
  assert.equal(settled[0]!.text, "869874d");
  assert.equal(store.getWorker("w-turn2")?.status, "idle");
});

test("M10.3.1 audit P1-1: duplicate agent_settled on same adapter+turnGen deduplicates to one judge call", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
    ],
  });
  let resolveJudge!: (v: DegenerationJudgeVerdict) => void;
  let judgeCount = 0;
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "p1-1-dedupe"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: () => {
      judgeCount += 1;
      return new Promise<DegenerationJudgeVerdict>((resolve) => {
        resolveJudge = resolve;
      });
    },
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "p1-1-dedupe"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
  }));
  await manager.bind({ name: "w-dup", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-DUP", worker: "w-dup", goal: "Dedupe", acceptance: ["ok"] });

  emitAssistantTurn(mock, { text: "OK", usageOutput: 2 });
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await delay(10);
  assert.equal(judgeCount, 1, "same adapter+turnGen duplicate agent_settled must invoke judge once");
  resolveJudge({ valid: true, reason: "ok", source: "judge" });
  await delay(40);
  assert.equal(store.getWorker("w-dup")?.status, "idle");
});

test("M10.3.1 audit P1-1: stopWorker + same-name rebind preserves Judge 2 guard when stale Judge 1 resolves", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const rbDir = join(FIXTURE_ROOT, "p1-1-rebind");
  mkdirSync(rbDir, { recursive: true });
  const rbSessionFile = join(rbDir, "w-rb.jsonl");
  writeFileSync(rbSessionFile, "", "utf8");
  const mock1 = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
    ],
  });
  mock1.setState({ sessionFile: rbSessionFile });
  const mock2 = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
    ],
  });
  mock2.setState({ sessionFile: rbSessionFile });
  let clientSeq = 0;
  const judgeCalls: Array<{
    req: DegenerationJudgeRequest;
    resolve: (v: DegenerationJudgeVerdict) => void;
  }> = [];
  const manager = createManager(store, mock1.client, {
    profileDir: join(FIXTURE_ROOT, "p1-1-rebind"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    createClient: () => {
      clientSeq += 1;
      return clientSeq === 1 ? mock1.client : mock2.client;
    },
    degenerationJudge: (req) =>
      new Promise<DegenerationJudgeVerdict>((resolve) => {
        judgeCalls.push({ req, resolve });
      }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "p1-1-rebind"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
  }));

  await manager.bind({ name: "w-rb", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-RB1", worker: "w-rb", goal: "First bind", acceptance: ["ok"] });
  emitAssistantTurn(mock1, { text: "OK", usageOutput: 2 });
  await delay(10);
  assert.equal(judgeCalls.length, 1);

  await manager.unbind("w-rb", { mode: "suspend" });
  assert.equal(judgeCalls[0]!.req.signal?.aborted, true, "stopWorker/unbind must abort Judge 1");

  await manager.bind({ name: "w-rb", cwd: FIXTURE_ROOT, profile: "worker" });
  assert.equal(await manager.injectToWorker("w-rb", "[Subworker Turn Settled] second bind turn"), true);
  emitAssistantTurn(mock2, { text: "OK", usageOutput: 2 });
  await delay(10);
  assert.equal(judgeCalls.length, 2);

  // Stale Judge 1 finishes AFTER Judge 2 started -> its finally must NOT clear Judge 2's guard.
  judgeCalls[0]!.resolve({ valid: false, reason: "late stale judge 1", source: "judge" });
  await delay(20);
  mock2.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await delay(20);
  assert.equal(judgeCalls.length, 2, "stale Judge 1 finally must not clear Judge 2 in-flight guard");

  judgeCalls[1]!.resolve({ valid: true, reason: "ok", source: "judge" });
  await delay(40);
  assert.equal(store.getWorker("w-rb")?.status, "idle");
});

test("M10.3.1 audit P1-2: non-interrupt setWorkerModel during await judge aborts and discards stale verdict", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "healthy-alt", name: "Alt", reasoning: true, contextWindow: 100_000 },
    ],
  });
  let judgeReq!: DegenerationJudgeRequest;
  let resolveJudge!: (v: DegenerationJudgeVerdict) => void;
  const events: Array<{ type: string }> = [];
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "p1-2-switch"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onBridgeEvent: (e) => void events.push({ type: e.type }),
    degenerationJudge: (req) => {
      judgeReq = req;
      return new Promise<DegenerationJudgeVerdict>((resolve) => {
        resolveJudge = resolve;
      });
    },
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "p1-2-switch"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager.bind({ name: "w-sw", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-SW", worker: "w-sw", goal: "Switch mid-judge", acceptance: ["ok"] });

  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(10);
  assert.equal(judgeReq.signal?.aborted, false);

  // Non-interrupt model switch while Judge is awaiting.
  await manager.setWorkerModel("w-sw", { model: "example/healthy-alt", interrupt: false });
  assert.equal(judgeReq.signal?.aborted, true, "non-interrupt setWorkerModel must abort stale judge");
  assert.equal(store.getWorker("w-sw")?.model, "example/healthy-alt");

  // Stale invalid verdict arrives -> must be silently discarded without switching/replaying.
  resolveJudge({ valid: false, reason: "stale verdict for old model", source: "judge" });
  await delay(50);

  assert.equal(events.some((e) => e.type === "web_studio_switched"), false);
  assert.equal(mock.promptCalls.length, 1, "must not replay prompt against newly switched model");
  assert.equal(store.getWorker("w-sw")?.model, "example/healthy-alt");
});

test("M10.3.1 audit P2-1: degeneration replay does not consume ordinary 502 settlementHoldAttemptsByWorker budget", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const holdContexts: Array<{ attempt: number; degenerationDetected?: boolean; errorMessage?: string }> = [];
  const strategy: ModelStrategyProvider = new PassThroughModelStrategy();
  strategy.evaluateTurnSettlement = (ctx) => {
    holdContexts.push({
      attempt: ctx.attempt,
      degenerationDetected: ctx.degenerationDetected,
      errorMessage: ctx.errorMessage,
    });
    if (ctx.degenerationDetected) {
      return {
        action: "hold_and_retry",
        retryMode: "switch_model",
        targetModel: "example/primary-studio",
        reason: "degeneration_replay",
        maxAttempts: 2,
      };
    }
    if (ctx.errorMessage && ctx.attempt === 1) {
      return {
        action: "hold_and_retry",
        retryMode: "same_model",
        reason: "ordinary_502_hold",
        maxAttempts: 1,
      };
    }
    return "deliver";
  };
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "p2-1-budget"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: async () => ({ valid: false, reason: "amnesia greeting", source: "judge" }),
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "p2-1-budget"),
    errorHandling: fastErrorConfig({
      rules: defaultErrorHandlingConfig().rules.map((r) =>
        r.id === "upstream-5xx-progressive" ? { ...r, retry: { ...r.retry, delaysSec: [] } } : r,
      ),
    }),
    degenerationJudgeModel: "judge-provider/judge-model",
    modelStrategy: strategy,
  }));
  await manager.bind({ name: "w-bgt", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-BGT", worker: "w-bgt", goal: "Budget separation", acceptance: ["ok"] });

  // First: degeneration replay held via evaluateTurnSettlement (must NOT increment ordinary budget).
  emitAssistantTurn(mock, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  assert.equal(holdContexts.length, 1);
  assert.equal(holdContexts[0]!.degenerationDetected, true);
  assert.equal(holdContexts[0]!.attempt, 1);

  // Immediately followed by an ordinary HTTP 502 error on the next turn.
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "HTTP 502 Bad Gateway",
      timestamp: Date.now(),
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await delay(60);

  assert.equal(holdContexts.length, 2);
  assert.equal(holdContexts[1]!.degenerationDetected, undefined);
  assert.equal(holdContexts[1]!.attempt, 1, "ordinary 502 must still see attempt=1 after degeneration replay");
  assert.ok(mock.promptCalls.length >= 3, "ordinary 502 hold must still fire");
});

test("M10.3.1 audit P2-5: external request.signal abort exits judge race immediately", async () => {
  const judge = createStatelessDegenerationJudge({
    getModelRegistry: () => ({
      find: (provider, modelId) => ({ provider, id: modelId }),
      streamSimple: () => ({
        result: () => new Promise(() => {}),
      }),
    }),
  });
  const ac = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => ac.abort(new Error("caller_cancelled")), 20);
  const verdict = await judge({
    triggerInput: "check diff",
    assistantText: "OK",
    model: "synth/slow-judge",
    timeoutMs: 8_000,
    signal: ac.signal,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(verdict.valid, true);
  assert.equal(verdict.source, "fail_open");
  assert.ok(elapsedMs < 1_000, `expected immediate abort exit, got ${elapsedMs}ms`);
});

test("M10.3.1 exemptions (housekeeping / pendingAsks / error stopReason) and unconfigured static fallback e2e", async () => {
  // 1. pendingAsks & error stopReason exemptions -> 0 judge calls.
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
    ],
  });
  let judgeCount = 0;
  const manager = createManager(store, mock.client, {
    profileDir: join(FIXTURE_ROOT, "exemptions"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    degenerationJudge: async () => {
      judgeCount += 1;
      return { valid: false, reason: "must not run", source: "judge" };
    },
  });
  manager.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "exemptions"),
    errorHandling: fastErrorConfig(),
    degenerationJudgeModel: "judge-provider/judge-model",
  }));
  await manager.bind({ name: "w-ex", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager.dispatch({ taskId: "T-EX", worker: "w-ex", goal: "Exemption test", acceptance: ["ok"] });

  // error stopReason
  emitAssistantTurn(mock, { text: "Hi!", usageOutput: 2, stopReason: "error" });
  await delay(30);
  assert.equal(judgeCount, 0, "stopReason=error must bypass judge");

  // pendingAsks
  mock.emit({
    type: "extension_ui_request",
    id: "ask-1",
    method: "input",
    title: "Need input",
  } as unknown as JsonAgentSessionEvent);
  await delay(10);
  assert.equal(store.getWorker("w-ex")?.status, "waiting_ask_tool");
  emitAssistantTurn(mock, { text: "Hi!", usageOutput: 2 });
  await delay(30);
  assert.equal(judgeCount, 0, "pendingAsks must bypass judge");

  // housekeeping turn (requires an idle worker with no active task)
  await manager.abort("T-EX", { reason: "move to housekeeping test" });
  store.updateWorker("w-ex", { status: "idle" });
  const wake = await manager.contextGuidance(manager.getRootActor(), "w-ex", {
    wakeIdle: true,
    note: "clean up",
  });
  assert.equal(wake.mode, "wake", "contextGuidance must enter housekeeping wake mode");
  emitAssistantTurn(mock, { text: "Hi!", usageOutput: 2 });
  await delay(30);
  assert.equal(judgeCount, 0, "housekeeping turn must bypass judge");

  // 2. Unconfigured degenerationJudgeModel -> synchronous static fallback e2e.
  const store2 = createFakeStore().store;
  store2.setMode({ enabled: true, epoch: 1 });
  const mock2 = createMockRpcClient({
    model: { provider: "example", id: "primary-web" },
    thinkingLevel: "high",
    availableModels: [
      { provider: "example", id: "primary-web", name: "Web", reasoning: true, contextWindow: 100_000 },
      { provider: "example", id: "primary-studio", name: "Studio", reasoning: true, contextWindow: 100_000 },
    ],
  });
  const settled2: Array<{ text: string }> = [];
  const events2: Array<{ type: string }> = [];
  const manager2 = createManager(store2, mock2.client, {
    profileDir: join(FIXTURE_ROOT, "unconfigured-fallback"),
    sessionsRoot: join(FIXTURE_ROOT, "sessions"),
    onTurnSettled: (n) => void settled2.push({ text: n.text }),
    onBridgeEvent: (e) => void events2.push({ type: e.type }),
  });
  manager2.applyPolicy(makePolicy({
    profileDir: join(FIXTURE_ROOT, "unconfigured-fallback"),
    errorHandling: fastErrorConfig(),
    resolveModelOnErrorRule: () => ({ nextModel: "example/primary-studio", studioHoldMs: 5_000 }),
  }));
  await manager2.bind({ name: "w-fb", cwd: FIXTURE_ROOT, profile: "worker" });
  await manager2.dispatch({ taskId: "T-FB", worker: "w-fb", goal: "[Task] Static fallback", acceptance: ["ok"] });
  store2.updateWorker("w-fb", {
    contextUsage: { usedTokens: 12_000, contextWindow: 100_000, percent: 12, updatedAt: Date.now() },
    messageCount: 6,
  });

  // Greeting is intercepted synchronously by static fallback and replayed on -studio.
  emitAssistantTurn(mock2, { text: "Hi! What can I help you with today?", usageOutput: 8 });
  await delay(60);
  assert.equal(events2.some((e) => e.type === "degeneration_detected"), true);
  assert.equal(mock2.setModelCalls.some((c) => c.modelId === "primary-studio"), true);
  assert.equal(mock2.promptCalls.length, 2);

  // Non-greeting short reply passes through synchronously (fail-open).
  emitAssistantTurn(mock2, { text: "OK", usageOutput: 1 });
  await delay(50);
  assert.equal(settled2.length, 1);
  assert.equal(settled2[0]!.text, "OK");
});

test("M10.6 Track 4 Class B-2: ModelRuntime.dispose?.() compatibility (Pi 1.10 no-dispose, Pi 1.11 idempotent/isolated dispose, in-flight create, WorkerManager teardown)", async () => {
  // 1. Pi 1.10.0 runtime without dispose(): verdict succeeds and judge.dispose() is a safe no-op.
  const judgeV110 = createStatelessDegenerationJudge({
    createRuntime: async () => ({
      getModel: (provider, modelId) => ({ provider, id: modelId }),
      completeSimple: async () => ({
        stopReason: "stop",
        content: [{ type: "text", text: '{"valid":true,"reason":"v110 ok"}' }],
      }),
    }),
  });
  const v110 = await judgeV110({
    triggerInput: "ping",
    assistantText: "pong",
    model: "synth/v110",
  });
  assert.equal(v110.valid, true);
  assert.equal(v110.source, "judge");
  await judgeV110.dispose?.();
  await judgeV110.dispose?.();

  // 2. Pi 1.11.0 runtime with dispose(): reused across calls and disposed at most once.
  let createdV111 = 0;
  let disposedV111 = 0;
  const judgeV111 = createStatelessDegenerationJudge({
    createRuntime: async () => {
      createdV111 += 1;
      return {
        getModel: (provider, modelId) => ({ provider, id: modelId }),
        completeSimple: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: '{"valid":true,"reason":"v111 ok"}' }],
        }),
        dispose: async () => {
          disposedV111 += 1;
        },
      };
    },
  });
  assert.equal((await judgeV111({ triggerInput: "a", assistantText: "ok", model: "synth/v111" })).valid, true);
  assert.equal((await judgeV111({ triggerInput: "b", assistantText: "ok", model: "synth/v111" })).valid, true);
  assert.equal(createdV111, 1);
  assert.equal(disposedV111, 0);
  await Promise.all([judgeV111.dispose?.(), judgeV111.dispose?.()]);
  await judgeV111.dispose?.();
  assert.equal(disposedV111, 1, "runtime.dispose() must execute exactly once");

  // 3. Throwing / rejecting dispose() is completely isolated and never breaks verdict or caller.
  const judgeSyncThrow = createStatelessDegenerationJudge({
    createRuntime: async () => ({
      getModel: (provider, modelId) => ({ provider, id: modelId }),
      completeSimple: async () => ({
        stopReason: "stop",
        content: [{ type: "text", text: '{"valid":true,"reason":"sync throw"}' }],
      }),
      dispose: () => {
        throw new Error("sync dispose boom");
      },
    }),
  });
  assert.equal((await judgeSyncThrow({ triggerInput: "x", assistantText: "ok", model: "synth/st" })).valid, true);
  await assert.doesNotReject(async () => {
    await judgeSyncThrow.dispose?.();
  });

  const judgeAsyncReject = createStatelessDegenerationJudge({
    createRuntime: async () => ({
      getModel: (provider, modelId) => ({ provider, id: modelId }),
      completeSimple: async () => ({
        stopReason: "stop",
        content: [{ type: "text", text: '{"valid":true,"reason":"async reject"}' }],
      }),
      dispose: async () => {
        throw new Error("async dispose boom");
      },
    }),
  });
  assert.equal((await judgeAsyncReject({ triggerInput: "x", assistantText: "ok", model: "synth/ar" })).valid, true);
  await assert.doesNotReject(async () => {
    await judgeAsyncReject.dispose?.();
  });

  // 4. dispose() called while createRuntime() is still pending disposes once the promise settles.
  let resolveRuntime!: (rt: {
    getModel: (p: string, m: string) => unknown;
    completeSimple: () => Promise<unknown>;
    dispose: () => Promise<void>;
  }) => void;
  let inFlightDisposed = 0;
  const judgeInFlight = createStatelessDegenerationJudge({
    createRuntime: () =>
      new Promise((resolve) => {
        resolveRuntime = resolve;
      }),
  });
  const pendingCall = judgeInFlight({
    triggerInput: "x",
    assistantText: "ok",
    model: "synth/if",
    timeoutMs: 100,
  });
  await new Promise((r) => setTimeout(r, 10));
  const pendingDispose = judgeInFlight.dispose?.();
  resolveRuntime({
    getModel: (provider, modelId) => ({ provider, id: modelId }),
    completeSimple: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: '{"valid":true,"reason":"late"}' }],
    }),
    dispose: async () => {
      inFlightDisposed += 1;
    },
  });
  await Promise.all([pendingCall, pendingDispose]);
  assert.equal(inFlightDisposed, 1, "in-flight created runtime must still be disposed");

  // 5. WorkerManager.dispose() invokes degenerationJudge.dispose?.() and isolates errors.
  let managerJudgeDisposed = 0;
  const judgeForManager: DegenerationJudgeFn = Object.assign(
    async (): Promise<DegenerationJudgeVerdict> => ({ valid: true, reason: "ok", source: "judge" }),
    {
      dispose: () => {
        managerJudgeDisposed += 1;
        throw new Error("manager judge dispose boom");
      },
    },
  );
  const { store } = createFakeStore();
  const manager = createManager(store, createMockRpcClient().client, {
    profileDir: FIXTURE_ROOT,
    degenerationJudge: judgeForManager,
  });
  assert.doesNotThrow(() => manager.dispose());
  assert.equal(managerJudgeDisposed, 1);
});
