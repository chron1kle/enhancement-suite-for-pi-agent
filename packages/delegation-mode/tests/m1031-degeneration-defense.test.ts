import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS,
  DEFAULT_DEGENERATION_MAX_REPLAYS,
  DEFAULT_ERROR_HANDLING_CONFIG,
  isDegenerationGreeting,
  isImplicitDegeneration,
} from "../src/error-rules.ts";
import {
  createDaemonSettlementHook,
  DaemonSettlementController,
} from "../src/daemon-runtime.ts";
import { buildDelegationModePolicy } from "../src/index.ts";
import { ProxyWebStudioGuard } from "../src/proxy-web-studio-guard.ts";

test("M10.3.1 delegation-mode static degeneration phrases & thinking-aware empty reply check", () => {
  assert.equal(isDegenerationGreeting("Hi! What can I help you with today?"), true);
  assert.equal(isDegenerationGreeting("What can I help you with?"), true);
  assert.equal(isDegenerationGreeting("How can I help you today?"), true);
  assert.equal(isDegenerationGreeting("What can I do for you?"), true);
  assert.equal(isDegenerationGreeting("How may I assist?"), true);
  assert.equal(isDegenerationGreeting("Hi!"), true);
  assert.equal(isDegenerationGreeting("Hello."), true);
  assert.equal(isDegenerationGreeting("Hey"), true);
  assert.equal(isDegenerationGreeting("OK"), false);
  assert.equal(isDegenerationGreeting("869874d"), false);
  assert.equal(isDegenerationGreeting("VERDICT: GO"), false);

  assert.equal(
    isImplicitDegeneration({
      text: "Hi! What can I help you with today?",
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 9_000,
      messageCount: 6,
      promptText: "[Task #T1] ship it",
    }),
    true,
  );
  assert.equal(
    isImplicitDegeneration({
      text: "",
      hasThinking: true,
      stopReason: "stop",
      toolCallCount: 0,
      contextChars: 9_000,
      messageCount: 6,
      promptText: "[Task #T1] thinking-only reply",
    }),
    false,
    "empty text with non-empty thinking block must not be flagged as empty degeneration",
  );
});

test("M10.3.1 ProxyWebStudioGuard handles ctx.model object, turn_end ev.message, new phrases, and thinking blocks", async () => {
  const switches: string[] = [];
  let clock = 1_000_000;
  const guard = new ProxyWebStudioGuard({
    pi: {
      on: () => undefined,
      setModel: async (model: unknown) => {
        const m = model as { provider: string; id: string };
        switches.push(`${m.provider}/${m.id}`);
      },
    },
    getConfig: () => ({
      ...DEFAULT_ERROR_HANDLING_CONFIG,
      webToStudioPairs: {
        "example-provider/primary-web": "example-provider/primary-studio",
      },
    }),
    getPreferredWebModel: () => "example-provider/primary-web",
    now: () => clock,
  });

  const ctxObjectModel = {
    model: { provider: "example-provider", id: "primary-web" },
    isIdle: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    getSystemPrompt: () => "[Task #T1] review",
  };

  // Singular ev.message (turn_end shape) + ctx.model object + empty text WITH thinking -> ignored.
  assert.equal(
    await guard.onTurnComplete(
      {
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "thinking", thinking: "Internal reasoning" }],
        },
        contextChars: 10_000,
        messageCount: 6,
      },
      ctxObjectModel,
    ),
    false,
  );
  assert.deepEqual(switches, []);

  // Singular ev.message (turn_end shape) + ctx.model object + "Hi! What can I help you with today?" -> switches.
  assert.equal(
    await guard.onTurnComplete(
      {
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Hi! What can I help you with today?" }],
        },
        contextChars: 10_000,
        messageCount: 6,
      },
      ctxObjectModel,
    ),
    true,
  );
  assert.deepEqual(switches, ["example-provider/primary-studio"]);

  // After hold expires, alignPreferredWebOnSessionStart handles ctx.model object form.
  clock += 300_000;
  assert.equal(await guard.onBeforeAgentStart({}, ctxObjectModel), true);
  assert.equal(switches.at(-1), "example-provider/primary-web");
  assert.equal(
    await guard.alignPreferredWebOnSessionStart({
      model: { provider: "example-provider", id: "primary-studio" },
      isIdle: () => true,
      modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    }),
    true,
  );
  assert.equal(switches.at(-1), "example-provider/primary-web");
});

test("M10.3.1 createDaemonSettlementHook honors degenerationMaxReplays=2 without capping non-degeneration errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m1031-daemon-hook-"));
  try {
    const controller = new DaemonSettlementController({
      rootDir: dir,
      now: () => 1_700_000_000_000,
      selectNextModel: () => "example-provider/primary-studio",
    });
    const hook = createDaemonSettlementHook(controller, { degenerationMaxReplays: 2 });

    const first = hook({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/primary-web",
      httpStatus: 200,
      toolCallCount: 0,
      attempt: 1,
      degenerationDetected: true,
      degenerationReason: "amnesia greeting",
    });
    assert.ok(first && typeof first === "object");
    assert.equal(first.action, "hold_and_retry");
    assert.equal(first.maxAttempts, 2);

    const second = hook({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/primary-web",
      httpStatus: 200,
      toolCallCount: 0,
      attempt: 2,
      degenerationDetected: true,
      degenerationReason: "amnesia greeting again",
    });
    assert.ok(second && typeof second === "object");
    assert.equal(second.action, "hold_and_retry");
    assert.equal(second.maxAttempts, 2);

    const third = hook({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/primary-web",
      httpStatus: 200,
      toolCallCount: 0,
      attempt: 3,
      degenerationDetected: true,
      degenerationReason: "amnesia greeting third time",
    });
    assert.equal(third, "deliver");

    // Non-degeneration error retains maxAttempts: 1 contract.
    const errController = new DaemonSettlementController({
      rootDir: dir,
      now: () => 1_700_000_000_000,
      selectNextModel: () => "example-provider/fallback-model",
    });
    const errHook = createDaemonSettlementHook(errController, { degenerationMaxReplays: 2 });
    const errHeld = errHook({
      worker: "w2",
      profile: "worker",
      backend: "pi-rpc",
      model: "example-provider/primary-web",
      errorMessage: "HTTP 502 gateway",
      retriesExhausted: true,
      thinkingDowngradeExhausted: true,
      attempt: 1,
    });
    assert.ok(errHeld && typeof errHeld === "object");
    assert.equal(errHeld.maxAttempts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.3.1 buildDelegationModePolicy passes degeneration config from profile.local.json with top-level precedence and defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m1031-policy-"));
  const baseConfig = {
    id: "test-mode",
    commandName: "delegation",
    topology: {
      maxTotalWorkers: 4,
      profiles: {
        worker: { id: "worker", tools: ["read"], canSpawnChildren: false },
      },
    },
  };
  try {
    // Defaults when unset.
    const defaultPolicy = buildDelegationModePolicy({
      profileDir: dir,
      config: baseConfig,
      sessionsRoot: join(dir, "sessions"),
    });
    assert.equal(defaultPolicy.degenerationJudgeModel, undefined);
    assert.equal(defaultPolicy.degenerationJudgeTimeoutMs, DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS);
    assert.equal(defaultPolicy.degenerationMaxReplays, DEFAULT_DEGENERATION_MAX_REPLAYS);

    // Top-level fields override nested errorHandling fields.
    const localPath = join(dir, "profile.local.json");
    writeFileSync(
      localPath,
      JSON.stringify({
        degenerationJudgeModel: "example-provider/top-judge",
        degenerationJudgeTimeoutMs: 6_500,
        degenerationMaxReplays: 3,
        errorHandling: {
          degenerationJudgeModel: "example-provider/nested-judge",
          degenerationJudgeTimeoutMs: 4_000,
          degenerationMaxReplays: 1,
        },
      }),
      "utf8",
    );
    const mergedPolicy = buildDelegationModePolicy({
      profileDir: dir,
      profileConfigPath: localPath,
      config: baseConfig,
      sessionsRoot: join(dir, "sessions"),
    });
    assert.equal(mergedPolicy.degenerationJudgeModel, "example-provider/top-judge");
    assert.equal(mergedPolicy.degenerationJudgeTimeoutMs, 6_500);
    assert.equal(mergedPolicy.degenerationMaxReplays, 3);

    // Nested errorHandling fallback works when top-level keys are omitted.
    const nestedOnlyPath = join(dir, "nested.local.json");
    writeFileSync(
      nestedOnlyPath,
      JSON.stringify({
        errorHandling: {
          degenerationJudgeModel: "example-provider/nested-judge",
          degenerationJudgeTimeoutMs: 5_000,
          degenerationMaxReplays: 4,
        },
      }),
      "utf8",
    );
    const nestedPolicy = buildDelegationModePolicy({
      profileDir: dir,
      profileConfigPath: nestedOnlyPath,
      config: baseConfig,
      sessionsRoot: join(dir, "sessions"),
    });
    assert.equal(nestedPolicy.degenerationJudgeModel, "example-provider/nested-judge");
    assert.equal(nestedPolicy.degenerationJudgeTimeoutMs, 5_000);
    assert.equal(nestedPolicy.degenerationMaxReplays, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
