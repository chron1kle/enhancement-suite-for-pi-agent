import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  ModelPriorityManager,
  PassThroughModelStrategy,
  resetBridgeSpiRegistry,
  type AutoFallbackSuppressionDecision,
  type InPlaceErrorRetryDecision,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { TurnSettledNotice, WorkerAskNotice, WorkerErrorNotice } from "../src/types.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

const MOCK_CATALOG = [
  { provider: "mock-provider", id: "free-model", name: "Free Model", reasoning: true, contextWindow: 200_000 },
  { provider: "mock-provider", id: "paid-fallback", name: "Paid Fallback", reasoning: true, contextWindow: 200_000 },
] as const;

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function emitErrorTurn(
  mock: ReturnType<typeof createMockRpcClient>,
  errorMessage: string,
  timestamp: number,
): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage,
      timestamp,
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

function emitSuccessTurn(
  mock: ReturnType<typeof createMockRpcClient>,
  text: string,
  timestamp: number,
): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp,
      content: [{ type: "text", text }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("PassThroughModelStrategy and ModelPriorityManager wire shouldSuppressAutoFallbackOnError cleanly", () => {
  const passThrough = new PassThroughModelStrategy();
  assert.equal(
    passThrough.shouldSuppressAutoFallbackOnError(
      "insufficient_quota",
      "mock-provider/free-model",
      { category: "RATE_LIMIT", retryable: true, message: "insufficient_quota" },
      { profile: "worker", backend: "pi-rpc" },
    ),
    undefined,
  );

  const emptyMgr = new ModelPriorityManager();
  assert.equal(
    emptyMgr.shouldSuppressAutoFallbackOnError(
      "insufficient_quota",
      "mock-provider/free-model",
      { category: "RATE_LIMIT", retryable: true, message: "insufficient_quota" },
    ),
    undefined,
  );

  const seen: Array<{ errorMessage: string; model?: string; category: string; profile?: string; backend?: string }> = [];
  const customMgr = new ModelPriorityManager({
    profileChains: { worker: ["mock-provider/free-model", "mock-provider/paid-fallback"] },
    shouldSuppressAutoFallbackOnError(errorMessage, model, classified, context): AutoFallbackSuppressionDecision {
      seen.push({
        errorMessage,
        model,
        category: classified.category,
        profile: context?.profile,
        backend: context?.backend,
      });
      return {
        suppress: classified.category === "RATE_LIMIT" && model === "mock-provider/free-model",
        marker: "[QUOTA_EXHAUSTED_HALTED]",
        reason: "free-tier quota exhausted",
      };
    },
  });

  const decision = customMgr.shouldSuppressAutoFallbackOnError(
    "HTTP 429 quota exceeded",
    "mock-provider/free-model",
    { category: "RATE_LIMIT", retryable: true, message: "HTTP 429 quota exceeded" },
    { profile: "worker", catalog: [...MOCK_CATALOG], backend: "pi-rpc" },
  );
  assert.deepEqual(decision, {
    suppress: true,
    marker: "[QUOTA_EXHAUSTED_HALTED]",
    reason: "free-tier quota exhausted",
  });
  assert.deepEqual(seen, [
    {
      errorMessage: "HTTP 429 quota exceeded",
      model: "mock-provider/free-model",
      category: "RATE_LIMIT",
      profile: "worker",
      backend: "pi-rpc",
    },
  ]);
});

test("shouldSuppressAutoFallbackOnError halts session in place without fallback/cooldown, updates ledger & parent/root notices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-suppress-"));
  try {
    const ledgerPath = join(dir, "ledger.jsonl");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerPath);
    store.setMode({ enabled: true, epoch: 1 });

    const priority = new ModelPriorityManager({
      profileChains: { worker: ["mock-provider/free-model", "mock-provider/paid-fallback"] },
      cooldownMs: 60_000,
      shouldSuppressAutoFallbackOnError(errorMessage, model, classified, context) {
        if (context?.backend !== "pi-rpc") return false;
        if (classified.category === "RATE_LIMIT" && model === "mock-provider/free-model" && /quota/i.test(errorMessage)) {
          return {
            suppress: true,
            marker: "[QUOTA_EXHAUSTED_HALTED]",
            reason: "free model quota exhausted; await supervisor decision",
          };
        }
        return false;
      },
    });

    const orchMock = createMockRpcClient({
      model: { provider: "mock-provider", id: "paid-fallback" },
      availableModels: [...MOCK_CATALOG],
    });
    const childMock = createMockRpcClient({
      model: { provider: "mock-provider", id: "free-model" },
      availableModels: [...MOCK_CATALOG],
    });
    let childStopped = false;
    childMock.client.stop = async () => {
      childStopped = true;
    };

    const errorNotices: WorkerErrorNotice[] = [];
    const settledNotices: TurnSettledNotice[] = [];
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      modelPriority: priority,
      createClient: (opts) =>
        opts.env?.PI_DELEGATION_WORKER_NAME === "orch" ? orchMock.client : childMock.client,
      onWorkerError: async (notice) => {
        errorNotices.push(notice);
        await manager.notifyParent(
          notice.worker,
          notice.autoFallbackSuppressed
            ? `[Subworker Error] ${notice.worker} #${notice.task?.taskId ?? ""} ${notice.suppressionMarker ?? ""} [model=${notice.model ?? ""}]: ${notice.errorMessage} | auto-fallback suppressed (${notice.suppressionReason ?? ""})`
            : `[Subworker Error] ${notice.worker}: ${notice.errorMessage}`,
          "error",
        );
      },
      onTurnSettled: async (notice) => {
        settledNotices.push(notice);
      },
    });

    await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator", tools: ["read"] });
    await manager.bind({ name: "child-free", cwd: dir, parent: "orch", profile: "worker", tools: ["read"] });
    assert.equal(store.getWorker("child-free")?.model, "mock-provider/free-model");

    await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "Coordinate", acceptance: ["done"] });
    await manager.dispatch({
      taskId: "T-QUOTA-HALT",
      worker: "child-free",
      goal: "Run on free model",
      acceptance: ["done"],
      replyTo: "orch",
    });

    emitErrorTurn(childMock, "HTTP 429 insufficient_quota", 1_000);
    await waitForMicrotasks();

    // Preserved model & session in place, zero cooldown, zero fallback switch.
    assert.equal(childMock.setModelCalls.length, 0, "must NOT call setModel when auto-fallback is suppressed");
    assert.equal(childStopped, false, "session must NOT be destroyed");
    assert.equal(manager.isWorkerOnline("child-free"), true);
    assert.equal(priority.isInCooldown(), false, "default skipCooldown skips recording cooldown");
    assert.equal(store.getWorker("child-free")?.model, "mock-provider/free-model");
    assert.equal(store.getWorker("child-free")?.fallbackFrom, undefined);
    assert.equal(store.getWorker("child-free")?.status, "error");
    assert.equal(store.getTask("T-QUOTA-HALT")?.status, "FAILED");

    assert.equal(errorNotices.length, 1);
    assert.equal(errorNotices[0]!.autoFallbackSuppressed, true);
    assert.equal(errorNotices[0]!.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
    assert.equal(errorNotices[0]!.suppressionReason, "free model quota exhausted; await supervisor decision");
    assert.equal(errorNotices[0]!.cooldownTriggered, undefined);
    assert.equal(errorNotices[0]!.fallbackModel, undefined);

    const liveLines = manager.getLiveSnapshot("child-free", 10).lines.join("\n");
    assert.match(liveLines, /\[QUOTA_EXHAUSTED_HALTED\]/);
    assert.match(liveLines, /mock-provider\/free-model/);
    assert.match(liveLines, /free model quota exhausted; await supervisor decision/);

    assert.ok(
      orchMock.promptCalls.some(
        (p) =>
          p.includes("[Subworker Error] child-free #T-QUOTA-HALT") &&
          p.includes("[QUOTA_EXHAUSTED_HALTED]") &&
          p.includes("[model=mock-provider/free-model]") &&
          p.includes("auto-fallback suppressed"),
      ),
      "parent orchestrator must receive marker, model, and suppression notice",
    );

    await waitUntil(() => {
      try {
        return readFileSync(ledgerPath, "utf8").includes("worker_turn_error");
      } catch {
        return false;
      }
    });
    const ledgerEntries = readFileSync(ledgerPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const errLedger = ledgerEntries.find((e) => e.event === "worker_turn_error");
    assert.ok(errLedger);
    assert.equal(errLedger.autoFallbackSuppressed, true);
    assert.equal(errLedger.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
    assert.equal(errLedger.suppressionReason, "free model quota exhausted; await supervisor decision");
    assert.equal(errLedger.cooldownTriggered, undefined);
    assert.equal(errLedger.fallbackModel, undefined);

    // Boolean shorthand `true` and `{ suppress: true, skipCooldown: false }` variants:
    const boolAndCooldownPriority = new ModelPriorityManager({
      profileChains: { worker: ["mock-provider/free-model", "mock-provider/paid-fallback"] },
      cooldownMs: 60_000,
      shouldSuppressAutoFallbackOnError(err) {
        if (err.includes("bool-suppress")) return true;
        if (err.includes("keep-cooldown")) {
          return {
            suppress: true,
            marker: "[HALT_WITH_COOLDOWN]",
            reason: "record cooldown without auto-switching",
            skipCooldown: false,
          };
        }
        return false;
      },
    });
    const { store: store2 } = createFakeStore();
    store2.setMode({ enabled: true, epoch: 1 });
    const m2Mock = createMockRpcClient({
      model: { provider: "mock-provider", id: "free-model" },
      availableModels: [...MOCK_CATALOG],
    });
    const m2Errors: WorkerErrorNotice[] = [];
    const manager2 = createManager(store2, m2Mock.client, {
      modelPriority: boolAndCooldownPriority,
      onWorkerError: (n) => void m2Errors.push(n),
    });
    await manager2.bind({ name: "w-variants", cwd: dir, profile: "worker", tools: ["read"] });
    await manager2.dispatch({ taskId: "T-VAR-1", worker: "w-variants", goal: "bool", acceptance: ["ok"] });
    emitErrorTurn(m2Mock, "bool-suppress error", 1_100);
    await waitForMicrotasks();
    assert.equal(m2Errors[0]!.autoFallbackSuppressed, true);
    assert.equal(m2Errors[0]!.suppressionMarker, undefined);
    assert.equal(boolAndCooldownPriority.isInCooldown(), false);
    assert.equal(m2Mock.setModelCalls.length, 0);

    await manager2.dispatch({ taskId: "T-VAR-2", worker: "w-variants", goal: "skipCooldown=false", acceptance: ["ok"] });
    emitErrorTurn(m2Mock, "keep-cooldown HTTP 429", 1_200);
    await waitForMicrotasks();
    assert.equal(m2Errors[1]!.autoFallbackSuppressed, true);
    assert.equal(m2Errors[1]!.suppressionMarker, "[HALT_WITH_COOLDOWN]");
    assert.equal(m2Errors[1]!.cooldownTriggered, true);
    assert.equal(m2Errors[1]!.fallbackModel, undefined, "suppressed fallback must not claim fallbackModel switch");
    assert.equal(boolAndCooldownPriority.isInCooldown("mock-provider/free-model"), true);
    assert.equal(m2Mock.setModelCalls.length, 0, "skipCooldown=false must still forbid scheduleCooldownFallback");
    assert.equal(store2.getWorker("w-variants")?.model, "mock-provider/free-model");

    await manager2.stopAll();
    manager2.dispose();
    await manager.stopAll();
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after 1 in-place retry still fails, marks suppressed halt in place without fallback, and preserves session for explicit recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-retry-then-halt-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const priority = new ModelPriorityManager({
      profileChains: { worker: ["mock-provider/free-model", "mock-provider/paid-fallback"] },
      cooldownMs: 60_000,
      resolveInPlaceRetryOnError(errorMessage, attempt, model, _profile, backend): InPlaceErrorRetryDecision | undefined {
        if (backend && backend !== "pi-rpc") return undefined;
        if (model === "mock-provider/free-model" && /quota/i.test(errorMessage) && attempt <= 1) {
          return { delayMs: 10, maxRetries: 1, reason: "retry once on free model before halting" };
        }
        return undefined;
      },
      shouldSuppressAutoFallbackOnError(errorMessage, model, classified) {
        if (classified.category === "RATE_LIMIT" && model === "mock-provider/free-model" && /quota/i.test(errorMessage)) {
          return {
            suppress: true,
            marker: "[QUOTA_EXHAUSTED_HALTED]",
            reason: "still failing after 1 in-place retry",
          };
        }
        return false;
      },
    });

    const mock = createMockRpcClient({
      model: { provider: "mock-provider", id: "free-model" },
      availableModels: [...MOCK_CATALOG],
    });
    const errors: WorkerErrorNotice[] = [];
    const settled: TurnSettledNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: priority,
      onWorkerError: (e) => void errors.push(e),
      onTurnSettled: (s) => void settled.push(s),
    });

    await manager.bind({ name: "w-free", cwd: dir, profile: "worker", tools: ["read"] });
    await manager.dispatch({
      taskId: "T-RETRY-HALT",
      worker: "w-free",
      goal: "Execute task on free model",
      acceptance: ["done"],
    });

    // Attempt 1 fails -> triggers 1 in-place retry on mock-provider/free-model.
    emitErrorTurn(mock, "insufficient_quota: free tier limit reached", 1_000);
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(mock.promptCalls.length, 2, "initial prompt + 1 in-place retry");
    assert.equal(mock.promptCalls[1], mock.promptCalls[0]);
    assert.equal(errors.length, 0, "must not fire error notice during retry");
    assert.equal(settled.length, 0);
    assert.equal(store.getWorker("w-free")?.model, "mock-provider/free-model");
    assert.equal(store.getWorker("w-free")?.status, "waiting_llm");

    // Attempt 2 (in-place retry) still fails -> exhausts retry -> enters suppressed halt!
    emitErrorTurn(mock, "insufficient_quota: free tier limit reached", 2_000);
    await waitForMicrotasks();

    assert.equal(mock.promptCalls.length, 2, "must not retry a second time");
    assert.equal(mock.setModelCalls.length, 0, "must not auto-fallback");
    assert.equal(priority.isInCooldown(), false);
    assert.equal(manager.isWorkerOnline("w-free"), true);
    assert.equal(store.getWorker("w-free")?.model, "mock-provider/free-model");
    assert.equal(store.getWorker("w-free")?.status, "error");
    assert.equal(store.getTask("T-RETRY-HALT")?.status, "FAILED");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.autoFallbackSuppressed, true);
    assert.equal(errors[0]!.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
    assert.equal(errors[0]!.suppressionReason, "still failing after 1 in-place retry");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.taskStatus, "FAILED");

    // Preserved session supports explicit supervisor-approved model recovery without rebinding.
    await manager.setWorkerModel("w-free", {
      model: "mock-provider/paid-fallback",
      recover: true,
    });
    assert.equal(store.getWorker("w-free")?.model, "mock-provider/paid-fallback");
    assert.equal(store.getTask("T-RETRY-HALT")?.status, "RUNNING");
    emitSuccessTurn(mock, "Recovered on explicit paid fallback.", 3_000);
    await waitForMicrotasks();
    assert.equal(store.getTask("T-RETRY-HALT")?.status, "SETTLED");
    assert.equal(settled.length, 2);

    await manager.stopAll();
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("src/index.ts onWorkerError renders suppressionMarker, reason, and preserved model to root delegation-error without claiming fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-root-notice-"));
  const fakeCliPath = join(dir, "fake-rpc-cli.mjs");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    fakeCliPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const sessionFile = ${JSON.stringify(join(dir, "w.jsonl"))};`,
      `const promptLog = ${JSON.stringify(join(dir, "root-orch-prompts.log"))};`,
      'const workerName = process.env.PI_DELEGATION_WORKER_NAME ?? "";',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const cmd = JSON.parse(line);",
      '  if (cmd.type === "get_state") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming: false, isCompacting: false, pendingMessageCount: 0, messageCount: 0, model: { provider: "mock-provider", id: "free-model" }, thinkingLevel: "medium", sessionFile } }) + "\\n");',
      '  } else if (cmd.type === "get_available_models") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [{ provider: "mock-provider", id: "free-model", contextWindow: 200000 }, { provider: "mock-provider", id: "paid-fallback", contextWindow: 200000 }] } }) + "\\n");',
      '  } else if (cmd.type === "get_available_thinking_levels") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_available_thinking_levels", success: true, data: { levels: ["off", "low", "medium", "high"] } }) + "\\n");',
      '  } else if (cmd.type === "get_last_assistant_text") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: null } }) + "\\n");',
      '  } else if (cmd.type === "get_messages") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages: [] } }) + "\\n");',
      '  } else if (cmd.type === "set_model") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "set_model", success: true, data: { provider: cmd.provider, id: cmd.modelId } }) + "\\n");',
      '  } else if (cmd.type === "get_entries") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } }) + "\\n");',
      '  } else if (cmd.type === "prompt") {',
      '    if (workerName === "root-orch") appendFileSync(promptLog, String(cmd.message ?? "") + "\\n---\\n", "utf8");',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");',
      '    if (workerName === "root-orch" && String(cmd.message ?? "").includes("[Subworker Error]")) {',
      '      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", timestamp: 2000, content: [{ type: "text", text: "noticed" }] } }) + "\\n");',
      '    } else {',
      '      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 quota exceeded", timestamp: 1234, content: [] } }) + "\\n");',
      '    }',
      '    process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");',
      '  } else {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");',
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );

  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevCli = process.env.PI_DELEGATION_CLI_PATH;
  const prevSessions = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_CLI_PATH = fakeCliPath;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");

  const sm = SessionManager.inMemory();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const sentMessages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut() {},
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>) {
      sentMessages.push({ message, options });
    },
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: sm,
    cwd: dir,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    ui: { notify() {}, setStatus() {}, setWidget() {}, addAutocompleteProvider() {}, confirm: async () => true },
  } as unknown as ExtensionContext;

  const strategy = new ModelPriorityManager({
    profileChains: {
      orchestrator: ["mock-provider/free-model", "mock-provider/paid-fallback"],
      worker: ["mock-provider/free-model", "mock-provider/paid-fallback"],
    },
    shouldSuppressAutoFallbackOnError: (_err, model, classified) =>
      classified.category === "RATE_LIMIT" && model === "mock-provider/free-model"
        ? {
            suppress: true,
            marker: "[QUOTA_EXHAUSTED_HALTED]",
            reason: "free tier halted at root",
          }
        : false,
  });

  resetBridgeSpiRegistry();
  delegationPolicyExtension(pi);
  getBridgeSpiRegistry().registerPolicy(
    createSyntheticModePolicy({
      profileDir: dir,
      sessionsRoot: join(dir, "sessions"),
      modelStrategy: strategy,
    }),
  );

  try {
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    await tools.get("delegation_control")!.execute("tc-on", { action: "on" }, undefined, undefined, ctx);
    await tools.get("worker_bind")!.execute(
      "tc-bind",
      { name: "root-orch", cwd: dir, profile: "orchestrator", tools: "read" },
      undefined,
      undefined,
      ctx,
    );
    await tools.get("delegate_task")!.execute(
      "tc-del",
      { worker: "root-orch", taskId: "T-ROOT-SUPP", goal: "Hit quota", acceptance: ["done"] },
      undefined,
      undefined,
      ctx,
    );

    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      !sentMessages.some((m) => m.message.customType === "delegation-error")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const errMsg = sentMessages.find((m) => m.message.customType === "delegation-error");
    assert.ok(errMsg, "expected delegation-error message at root");
    const content = String(errMsg.message.content);
    assert.match(content, /\[QUOTA_EXHAUSTED_HALTED\]/);
    assert.match(content, /mock-provider\/free-model/);
    assert.match(content, /free tier halted at root/);
    assert.match(content, /Auto-fallback suppressed/);
    assert.equal(content.includes("switching to fallback"), false);

    const details = errMsg.message.details as Record<string, unknown>;
    assert.equal(details.autoFallbackSuppressed, true);
    assert.equal(details.suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
    assert.equal(details.suppressionReason, "free tier halted at root");
    assert.equal(details.cooldownTriggered, undefined);
    assert.equal(details.fallbackModel, undefined);

    // Also verify src/index.ts onWorkerError routed-to-parent branch formats [Subworker Error] with marker, [model=...], and auto-fallback suppressed.
    await tools.get("worker_bind")!.execute(
      "tc-bind-child",
      { name: "leaf-free", cwd: dir, parent: "root-orch", profile: "worker", tools: "read" },
      undefined,
      undefined,
      ctx,
    );
    await tools.get("delegate_task")!.execute(
      "tc-del-child",
      { worker: "leaf-free", taskId: "T-LEAF-SUPP", goal: "Hit quota under parent", acceptance: ["done"] },
      undefined,
      undefined,
      ctx,
    );
    await waitUntil(() => {
      try {
        return readFileSync(join(dir, "root-orch-prompts.log"), "utf8").includes("[Subworker Error] leaf-free");
      } catch {
        return false;
      }
    });
    const routedLog = readFileSync(join(dir, "root-orch-prompts.log"), "utf8");
    assert.match(routedLog, /\[Subworker Error\] leaf-free #T-LEAF-SUPP \[QUOTA_EXHAUSTED_HALTED\] \[model=mock-provider\/free-model\]/);
    assert.match(routedLog, /auto-fallback suppressed/);
  } finally {
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevCli === undefined) delete process.env.PI_DELEGATION_CLI_PATH;
    else process.env.PI_DELEGATION_CLI_PATH = prevCli;
    if (prevSessions === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessions;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waiting_ask_tool (isStreaming=true): parallel sibling SETTLED & ERROR queue via followUp without breaking ask status or interrupting siblings", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const priority = new ModelPriorityManager({
    profileChains: { worker: ["mock-provider/free-model", "mock-provider/paid-fallback"] },
    shouldSuppressAutoFallbackOnError: (_err, model, classified) =>
      classified.category === "RATE_LIMIT" && model === "mock-provider/free-model"
        ? { suppress: true, marker: "[QUOTA_EXHAUSTED_HALTED]", reason: "free quota exhausted" }
        : false,
  });

  const orch = createMockRpcClient({
    isStreaming: true,
    model: { provider: "mock-provider", id: "paid-fallback" },
    availableModels: [...MOCK_CATALOG],
  });
  const childA = createMockRpcClient({
    isStreaming: true,
    model: { provider: "mock-provider", id: "free-model" },
    availableModels: [...MOCK_CATALOG],
  });
  const childB = createMockRpcClient({
    isStreaming: true,
    model: { provider: "mock-provider", id: "paid-fallback" },
    availableModels: [...MOCK_CATALOG],
  });
  const childC = createMockRpcClient({
    isStreaming: true,
    model: { provider: "mock-provider", id: "paid-fallback" },
    availableModels: [...MOCK_CATALOG],
  });

  const orchFollowUps: string[] = [];
  orch.client.followUp = async (text: string) => {
    orchFollowUps.push(text);
    return "queued";
  };
  let childBAborted = false;
  childB.client.abort = async () => {
    childBAborted = true;
  };

  const rootAsks: WorkerAskNotice[] = [];
  const rootSettled: TurnSettledNotice[] = [];
  const rootErrors: WorkerErrorNotice[] = [];

  const manager = createManager(store, orch.client, {
    modelPriority: priority,
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createClient: (opts) => {
      const name = opts.env?.PI_DELEGATION_WORKER_NAME;
      if (name === "orch") return orch.client;
      if (name === "child-a") return childA.client;
      if (name === "child-b") return childB.client;
      return childC.client;
    },
    onWorkerAsk: async (ask) => {
      const routed = await manager.notifyParent(ask.worker, `[Subworker Question] ${ask.worker}`, "ask");
      if (!routed) rootAsks.push(ask);
    },
    onWorkerError: async (notice) => {
      const routed = await manager.notifyParent(
        notice.worker,
        notice.autoFallbackSuppressed
          ? `[Subworker Error] ${notice.worker} ${notice.suppressionMarker ?? ""} [model=${notice.model ?? ""}]: ${notice.errorMessage}`
          : `[Subworker Error] ${notice.worker}: ${notice.errorMessage}`,
        "error",
      );
      if (!routed) rootErrors.push(notice);
    },
    onTurnSettled: async (notice) => {
      const routed = await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker}${notice.taskId ? ` #${notice.taskId}` : ""} ${notice.taskStatus}: ${notice.text}`,
        "settled",
      );
      if (!routed) rootSettled.push(notice);
    },
  });

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read", "ask_user"] });
  await manager.bind({ name: "child-a", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "child-b", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "child-c", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });

  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "Coordinate siblings", acceptance: ["done"], replyTo: "proxy" });
  await manager.dispatch({ taskId: "T-A", worker: "child-a", goal: "Task A", acceptance: ["done"], replyTo: "orch" });
  await manager.dispatch({ taskId: "T-B", worker: "child-b", goal: "Task B", acceptance: ["done"], replyTo: "orch" });
  await manager.dispatch({ taskId: "T-C", worker: "child-c", goal: "Task C", acceptance: ["done"], replyTo: "orch" });

  // 1. child-a hits quota error (suppressed) -> wakes orch via followUp (orch is streaming).
  childA.setState({ isStreaming: false });
  emitErrorTurn(childA, "HTTP 429 quota exceeded", 1_000);
  await waitForMicrotasks();
  assert.equal(orchFollowUps.some((m) => m.includes("[QUOTA_EXHAUSTED_HALTED]")), true);
  orchFollowUps.length = 0;

  // 2. orch calls ask_user while child-b & child-c continue running uninterrupted.
  orch.emit({
    type: "tool_execution_start",
    toolCallId: "tc-orch-ask",
    toolName: "ask_user",
    args: { question: "child-a halted; switch or wait?" },
  } as unknown as JsonAgentSessionEvent);
  orch.emit({
    type: "extension_ui_request",
    id: "ASK-ORCH-1",
    method: "select",
    title: "[ask_user][urgency=high] child-a halted; switch or wait?",
    options: ["switch", "wait"],
  } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.equal(rootAsks.length, 1);
  assert.equal(childBAborted, false, "entering waiting_ask_tool must not interrupt sibling child-b");
  assert.equal(store.getWorker("child-b")?.status, "waiting_llm");
  assert.equal(store.getWorker("child-c")?.status, "waiting_llm");

  // verifyWorkers (task_status) while streaming ask_user must keep waiting_ask_tool.
  const verified = await manager.verifyWorkers("orch");
  assert.equal(verified[0]!.status, "waiting_ask_tool");
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");

  // 3. While orch is waiting_ask_tool, child-b SETTLES and child-c ERRORS!
  orch.promptCalls.length = 0;
  childB.setState({ isStreaming: false });
  emitSuccessTurn(childB, "Sibling B finished cleanly.", 2_000);
  await waitForMicrotasks();

  assert.equal(store.getTask("T-B")?.status, "SETTLED");
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool", "child-b settle must NOT break waiting_ask_tool");
  assert.equal(store.getTask("T-ORCH")?.status, "RUNNING", "T-ORCH must stay RUNNING");
  assert.equal(rootSettled.length, 0, "child-b notice must route to orch, not leak to root");
  assert.equal(orchFollowUps.some((m) => m.includes("[Subworker Turn Settled] child-b #T-B SETTLED")), true);

  childC.setState({ isStreaming: false });
  emitErrorTurn(childC, "HTTP 503 sibling C failed", 3_000);
  await waitForMicrotasks();

  assert.equal(store.getTask("T-C")?.status, "FAILED");
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool", "child-c error must NOT break waiting_ask_tool");
  assert.equal(store.getTask("T-ORCH")?.status, "RUNNING");
  assert.equal(rootErrors.length, 0, "child-c error must route to orch, not leak to root");
  assert.equal(orchFollowUps.some((m) => m.includes("[Subworker Error] child-c")), true);
  assert.equal(orchFollowUps.some((m) => m.includes("[Subworker Turn Settled] child-c #T-C FAILED")), true);
  assert.equal(orch.promptCalls.length, 0, "must NOT issue a fresh prompt() while streaming ask_user");

  // 4. Supervisor answers orch's ask_user -> resumes cleanly without losing any sibling notice.
  await manager.answerAsk("orch", { requestId: "ASK-ORCH-1", answer: "switch" });
  assert.equal(store.getWorker("orch")?.status, "waiting_llm");
  assert.deepEqual(orch.uiResponses, [{ requestId: "ASK-ORCH-1", payload: { value: "switch" } }]);

  orch.emit({
    type: "tool_execution_end",
    toolCallId: "tc-orch-ask",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "switch" }] },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  orch.setState({ isStreaming: false });
  emitSuccessTurn(orch, "Synthesized all siblings and decision.", 4_000);
  await waitForMicrotasks();

  assert.equal(store.getTask("T-ORCH")?.status, "SETTLED");
  assert.equal(store.getWorker("orch")?.status, "idle");
  assert.equal(rootSettled.some((n) => n.worker === "orch" && n.taskStatus === "SETTLED"), true);

  await manager.stopAll();
  manager.dispose();
});

test("waiting_ask_tool (isStreaming=false): buffers parallel sibling SETTLED/ERROR notices and flushes in FIFO order after answerAsk", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  // Simulate an adapter/pause-window where isStreaming is false while waiting_ask_tool.
  const orch = createMockRpcClient({ isStreaming: false });
  const childB = createMockRpcClient({ isStreaming: true });
  const childC = createMockRpcClient({ isStreaming: true });

  const orchEventsOrder: string[] = [];
  let orchStreamingAfterAnswer = false;
  const origRespondToUi = orch.client.respondToUi!;
  orch.client.respondToUi = async (requestId, payload) => {
    orchEventsOrder.push(`respondToUi:${requestId}`);
    return origRespondToUi(requestId, payload);
  };
  orch.client.prompt = async (text: string) => {
    orchEventsOrder.push(`prompt:${text}`);
    orch.promptCalls.push(text);
    // Simulate real runtime entering streaming upon the first flushed prompt so subsequent queued notices use followUp.
    orchStreamingAfterAnswer = true;
    orch.setState({ isStreaming: true });
    return "started";
  };
  orch.client.followUp = async (text: string) => {
    orchEventsOrder.push(`followUp:${text}`);
    return "queued";
  };

  const rootSettled: TurnSettledNotice[] = [];
  const rootErrors: WorkerErrorNotice[] = [];
  const manager = createManager(store, orch.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createClient: (opts) => {
      const name = opts.env?.PI_DELEGATION_WORKER_NAME;
      if (name === "orch") return orch.client;
      if (name === "child-b") return childB.client;
      return childC.client;
    },
    onWorkerError: async (notice) => {
      const routed = await manager.notifyParent(
        notice.worker,
        `[Subworker Error] ${notice.worker}${notice.task ? ` #${notice.task.taskId}` : ""}: ${notice.errorMessage}`,
        "error",
      );
      if (!routed) rootErrors.push(notice);
    },
    onTurnSettled: async (notice) => {
      const routed = await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker}${notice.taskId ? ` #${notice.taskId}` : ""} ${notice.taskStatus}: ${notice.text}`,
        "settled",
      );
      if (!routed) rootSettled.push(notice);
    },
  });

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read", "ask_user"] });
  await manager.bind({ name: "child-b", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "child-c", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });

  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "Coordinate", acceptance: ["done"], replyTo: "proxy" });
  await manager.dispatch({ taskId: "T-B", worker: "child-b", goal: "Work B", acceptance: ["done"], replyTo: "orch" });
  await manager.dispatch({ taskId: "T-C", worker: "child-c", goal: "Work C", acceptance: ["done"], replyTo: "orch" });
  orchEventsOrder.length = 0;
  orch.promptCalls.length = 0;
  orchStreamingAfterAnswer = false;
  orch.setState({ isStreaming: false });

  // orch enters waiting_ask_tool with TWO pending asks while isStreaming=false.
  orch.emit({
    type: "extension_ui_request",
    id: "ASK-1",
    method: "input",
    title: "[ask_user] Question 1?",
  } as unknown as JsonAgentSessionEvent);
  orch.emit({
    type: "extension_ui_request",
    id: "ASK-2",
    method: "input",
    title: "[ask_user] Question 2?",
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");

  // While waiting_ask_tool with isStreaming=false, child-b SETTLES and child-c ERRORS!
  childB.setState({ isStreaming: false });
  emitSuccessTurn(childB, "Child B complete.", 1_000);
  await waitForMicrotasks();

  childC.setState({ isStreaming: false });
  emitErrorTurn(childC, "HTTP 500 downstream failure", 2_000);
  await waitForMicrotasks();

  // Critical assertions during waiting_ask_tool:
  // 1) Neither prompt() nor followUp() fired while waiting on ask_user.
  assert.deepEqual(orchEventsOrder, [], "must buffer notices instead of overwriting waiting_ask_tool with prompt()");
  // 2) orch remains waiting_ask_tool and T-ORCH remains RUNNING (never flipped to idle or waiting_llm).
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.equal(store.getTask("T-ORCH")?.status, "RUNNING");
  // 3) Notices did not leak upward to root.
  assert.equal(rootSettled.length, 0);
  assert.equal(rootErrors.length, 0);

  // Answering ASK-1 leaves ASK-2 pending -> must stay waiting_ask_tool and NOT flush buffered notices yet.
  await manager.answerAsk("orch", { requestId: "ASK-1", answer: "Answer 1" });
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.deepEqual(orchEventsOrder, ["respondToUi:ASK-1"]);

  // Answering ASK-2 completes all asks -> status moves to waiting_llm and buffered notices flush AFTER respondToUi in FIFO order!
  await manager.answerAsk("orch", { requestId: "ASK-2", answer: "Answer 2" });
  assert.equal(store.getWorker("orch")?.status, "waiting_llm");
  assert.equal(orchStreamingAfterAnswer, true);

  assert.equal(orchEventsOrder.length, 5);
  assert.equal(orchEventsOrder[0], "respondToUi:ASK-1");
  assert.equal(orchEventsOrder[1], "respondToUi:ASK-2");
  assert.match(orchEventsOrder[2]!, /^prompt:\[Subworker Turn Settled\] child-b #T-B SETTLED: Child B complete\.$/);
  assert.match(orchEventsOrder[3]!, /^followUp:\[Subworker Error\] child-c #T-C: Error: HTTP 500 downstream failure$/);
  assert.match(orchEventsOrder[4]!, /^followUp:\[Subworker Turn Settled\] child-c #T-C FAILED:/);

  await manager.stopAll();
  manager.dispose();
});

test("waiting_ask_tool buffered notices are cleaned up on unbind/dispose without leaking into future turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m82-ask-"));
  try {
    const orchFile = join(dir, "orch.jsonl");
    writeFileSync(orchFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const orch = createMockRpcClient({ isStreaming: false });
    orch.setState({ sessionFile: orchFile });
    const child = createMockRpcClient({ isStreaming: true });
    const manager = createManager(store, orch.client, {
      allowedWorkerTools: ["read", "ask_user"],
      defaultTools: ["read", "ask_user"],
      createClient: (opts) =>
        opts.env?.PI_DELEGATION_WORKER_NAME === "orch" ? orch.client : child.client,
      onTurnSettled: async (notice) => {
        await manager.notifyParent(notice.worker, `[Subworker Turn Settled] ${notice.worker}`, "settled");
      },
    });

    await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read", "ask_user"] });
    await manager.bind({ name: "child", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });
    await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "g", acceptance: ["ok"] });
    await manager.dispatch({ taskId: "T-CHILD", worker: "child", goal: "g", acceptance: ["ok"] });

    orch.emit({
      type: "extension_ui_request",
      id: "ASK-CLEANUP",
      method: "input",
      title: "[ask_user] Wait?",
    } as unknown as JsonAgentSessionEvent);
    child.setState({ isStreaming: false });
    emitSuccessTurn(child, "done", 1_000);
    await waitForMicrotasks();

    // Suspending orch cleans buffered notices; resuming and receiving an unrelated ask must NOT replay stale notices.
    orch.promptCalls.length = 0;
    await manager.unbind("orch", { mode: "suspend" });
    await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read", "ask_user"] });
    orch.emit({
      type: "extension_ui_request",
      id: "ASK-FRESH",
      method: "input",
      title: "[ask_user] Fresh ask?",
    } as unknown as JsonAgentSessionEvent);
    await manager.answerAsk("orch", { requestId: "ASK-FRESH", answer: "ok" });
    assert.equal(orch.promptCalls.length, 0, "stale buffered ask notices must not replay after unbind+resume");

    await manager.stopAll();
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delayed tool_execution_end(ask_user, tc-1) during answerAsk/flush does not wipe newly raised req-2 or overwrite waiting_ask_tool", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const orch = createMockRpcClient({ isStreaming: false });
  const childB = createMockRpcClient({ isStreaming: true });
  const childC = createMockRpcClient({ isStreaming: true });

  const deliveredPrompts: string[] = [];
  orch.client.prompt = async (text: string) => {
    deliveredPrompts.push(text);
    orch.promptCalls.push(text);
    if (text.includes("child-b")) {
      // Simulate the first flushed notice triggering a second ask_user (tc-2 / req-2) before tc-1's tool_execution_end arrives.
      orch.emit({
        type: "tool_execution_start",
        toolCallId: "tc-2",
        toolName: "ask_user",
        args: { question: "Follow-up decision?" },
      } as unknown as JsonAgentSessionEvent);
      orch.emit({
        type: "extension_ui_request",
        id: "req-2",
        method: "input",
        title: "[ask_user] Follow-up decision?",
      } as unknown as JsonAgentSessionEvent);
    }
    return "started";
  };

  const manager = createManager(store, orch.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createClient: (opts) => {
      const name = opts.env?.PI_DELEGATION_WORKER_NAME;
      if (name === "orch") return orch.client;
      if (name === "child-b") return childB.client;
      return childC.client;
    },
    onTurnSettled: async (notice) => {
      await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker}${notice.taskId ? ` #${notice.taskId}` : ""} ${notice.taskStatus}: ${notice.text}`,
        "settled",
      );
    },
  });

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator", tools: ["read", "ask_user"] });
  await manager.bind({ name: "child-b", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "child-c", cwd: "D:/tmp", parent: "orch", profile: "worker", tools: ["read"] });

  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "Coordinate", acceptance: ["done"], replyTo: "proxy" });
  await manager.dispatch({ taskId: "T-B", worker: "child-b", goal: "Work B", acceptance: ["done"], replyTo: "orch" });
  await manager.dispatch({ taskId: "T-C", worker: "child-c", goal: "Work C", acceptance: ["done"], replyTo: "orch" });
  deliveredPrompts.length = 0;

  // 1. orch starts ask_user tc-1 / req-1
  orch.emit({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "ask_user",
    args: { question: "First decision?" },
  } as unknown as JsonAgentSessionEvent);
  orch.emit({
    type: "extension_ui_request",
    id: "req-1",
    method: "input",
    title: "[ask_user] First decision?",
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.deepEqual(
    manager.getPendingAsks("orch").map((a) => ({ requestId: a.requestId, toolCallId: a.toolCallId })),
    [{ requestId: "req-1", toolCallId: "tc-1" }],
  );

  // 2. While orch is waiting_ask_tool (isStreaming=false), child-b and child-c both settle into buffered queue
  childB.setState({ isStreaming: false });
  emitSuccessTurn(childB, "Child B done.", 1_000);
  await waitForMicrotasks();

  childC.setState({ isStreaming: false });
  emitSuccessTurn(childC, "Child C done.", 2_000);
  await waitForMicrotasks();
  assert.equal(deliveredPrompts.length, 0);

  // 3. answerAsk(req-1) flushes child-b, which triggers tc-2 / req-2 and pauses flush for child-c
  await manager.answerAsk("orch", { requestId: "req-1", answer: "Choice A" });
  assert.equal(deliveredPrompts.length, 1);
  assert.match(deliveredPrompts[0]!, /child-b #T-B/);
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.deepEqual(
    manager.getPendingAsks("orch").map((a) => ({ requestId: a.requestId, toolCallId: a.toolCallId })),
    [{ requestId: "req-2", toolCallId: "tc-2" }],
  );

  // 4. Delayed tool_execution_end(ask_user, tc-1) arrives (followed by a toolCallId-less ask_user end)
  orch.emit({
    type: "tool_execution_end",
    toolCallId: "tc-1",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "Choice A" }] },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  orch.emit({
    type: "tool_execution_end",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "unbound end" }] },
    isError: false,
  } as unknown as JsonAgentSessionEvent);

  // Critical assertions: req-2 survives, status remains waiting_ask_tool, and child-c notice stays buffered!
  assert.deepEqual(
    manager.getPendingAsks("orch").map((a) => ({ requestId: a.requestId, toolCallId: a.toolCallId })),
    [{ requestId: "req-2", toolCallId: "tc-2" }],
  );
  assert.equal(store.getWorker("orch")?.status, "waiting_ask_tool");
  assert.equal(deliveredPrompts.length, 1, "remaining queued notice must wait until req-2 is answered");

  // 5. Answering req-2 finally flushes remaining queued notice (child-c)
  await manager.answerAsk("orch", { requestId: "req-2", answer: "Choice B" });
  assert.equal(manager.getPendingAsks("orch").length, 0);
  assert.equal(store.getWorker("orch")?.status, "waiting_llm");
  assert.equal(deliveredPrompts.length, 2);
  assert.match(deliveredPrompts[1]!, /child-c #T-C/);

  await manager.stopAll();
  manager.dispose();
});

test("tool_execution_end(ask_user, tc-x, isError=true) precisely cleans matching pending ask even without answerAsk", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const w1 = createMockRpcClient({ isStreaming: true });
  const manager = createManager(store, w1.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
  });

  await manager.bind({ name: "w1", cwd: "D:/tmp", profile: "worker", tools: ["read", "ask_user"] });
  await manager.dispatch({ taskId: "T-SELF-ERR", worker: "w1", goal: "g", acceptance: ["ok"] });

  w1.emit({
    type: "tool_execution_start",
    toolCallId: "tc-x",
    toolName: "ask_user",
    args: { question: "Self error?" },
  } as unknown as JsonAgentSessionEvent);
  w1.emit({
    type: "extension_ui_request",
    id: "req-x",
    method: "input",
    title: "[ask_user] Self error?",
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("w1")?.status, "waiting_ask_tool");
  assert.equal(manager.getPendingAsks("w1").length, 1);
  assert.equal(manager.getPendingAsks("w1")[0]!.toolCallId, "tc-x");

  // Also register a second ask bound to explicit toolCallId="tc-y" to ensure only tc-x is removed
  w1.emit({
    type: "extension_ui_request",
    id: "req-y",
    toolCallId: "tc-y",
    method: "input",
    title: "[ask_user] Keep me?",
  } as unknown as JsonAgentSessionEvent);
  assert.equal(manager.getPendingAsks("w1").length, 2);

  w1.emit({
    type: "tool_execution_end",
    toolCallId: "tc-x",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "ask_user failed" }] },
    isError: true,
  } as unknown as JsonAgentSessionEvent);

  assert.deepEqual(
    manager.getPendingAsks("w1").map((a) => ({ requestId: a.requestId, toolCallId: a.toolCallId })),
    [{ requestId: "req-y", toolCallId: "tc-y" }],
  );
  assert.equal(store.getWorker("w1")?.status, "waiting_ask_tool");

  // Now end tc-y with isError=true without calling answerAsk -> precisely removes req-y and returns to waiting_llm
  w1.emit({
    type: "tool_execution_end",
    toolCallId: "tc-y",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "ask_user failed" }] },
    isError: true,
  } as unknown as JsonAgentSessionEvent);
  assert.equal(manager.getPendingAsks("w1").length, 0);
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");

  await manager.stopAll();
  manager.dispose();
});
