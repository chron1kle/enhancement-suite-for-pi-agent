import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type BridgeEvent,
} from "../src/index.ts";
import {
  correlateToolResults,
  createPiRpcAdapter,
  historyEntryFromMessage,
} from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { WorkerHistoryResult } from "../src/types.ts";
import {
  extractUsageTokens,
  MAX_PHYSICAL_PRUNE_RETRIES,
  PHYSICAL_PRUNE_RETRY_BACKOFF_MS,
  WorkerManager,
} from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  waitForMicrotasks,
} from "./helpers.ts";

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

test("worker_history v2: tail, grep, includeTools:false skeleton and metadata", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: [
      { role: "user", content: "Alpha request", timestamp: 1_000 },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check that file." },
          { type: "toolCall", name: "read", id: "tc1", arguments: { path: "src/a.ts" } },
        ],
        stopReason: "toolUse",
        timestamp: 2_000,
      },
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: "tc1",
        content: [{ type: "text", text: "file contents here" }],
        isError: false,
        timestamp: 2_100,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Beta conclusion" }],
        stopReason: "stop",
        timestamp: 3_000,
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running checks." },
          { type: "toolCall", name: "bash", id: "tc2", arguments: { command: "go test" } },
        ],
        stopReason: "toolUse",
        timestamp: 3_500,
      },
      {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "tc2",
        content: [{ type: "text", text: "failure" }],
        isError: true,
        timestamp: 3_600,
      },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const all = await manager.history("w1", { limit: 20, includeTools: true });
  const allMeta = all as unknown as WorkerHistoryResult;
  assert.equal(allMeta.totalCount, 6);
  assert.equal(allMeta.matchedCount, 6);
  assert.equal(allMeta.hasMore, false);

  // Pure tool-result entries are removed, but assistant tool-call entries keep their
  // body plus a one-line tool skeleton (arg summary / result size / error marker).
  const noTools = await manager.history("w1", { limit: 20 });
  assert.equal(noTools.length, 4);
  const withRead = noTools.find((entry) => entry.text.includes("[tool] read"));
  assert.ok(withRead, "assistant tool-call body must be kept with includeTools:false");
  assert.ok(withRead!.text.includes("Let me check that file."));
  assert.match(withRead!.text, /\[tool\] read path=src\/a\.ts -> 18 chars/);
  const withBash = noTools.find((entry) => entry.text.includes("[tool] bash"));
  assert.ok(withBash);
  assert.match(withBash!.text, /\[tool\] bash command=go test -> 7 chars \[error\]/);
  assert.ok(!noTools.some((entry) => entry.role === "toolResult"));

  // tail returns the newest entries in chronological order.
  const tailed = await manager.history("w1", { limit: 2, tail: true });
  assert.equal(tailed.length, 2);
  assert.ok(tailed[0]!.text.includes("Beta conclusion"));
  assert.ok(tailed[1]!.text.includes("Running checks."));
  assert.ok(tailed[1]!.text.includes("[tool] bash"));
  assert.equal((tailed as unknown as WorkerHistoryResult).hasMore, true);

  // grep is case-insensitive and reports matched vs total counts.
  const grepped = await manager.history("w1", { grep: "beta", limit: 20 });
  assert.equal(grepped.length, 1);
  assert.ok(grepped[0]!.text.includes("Beta conclusion"));
  const grepMeta = grepped as unknown as WorkerHistoryResult;
  assert.equal(grepMeta.totalCount, 6);
  assert.equal(grepMeta.matchedCount, 1);
  assert.equal(grepMeta.hasMore, false);
});

test("worker_history v2: entryId precision lookup and raw only in tiny range", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const longText = "PRECISION-" + "A".repeat(9_000) + "-END";
  const mock = createMockRpcClient({
    entries: [
      {
        id: "e-target",
        type: "message",
        timestamp: 1_000,
        message: {
          role: "assistant",
          content: [{ type: "text", text: longText }],
          stopReason: "stop",
        },
      },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const byId = await manager.history("w1", { entryId: "e-target" });
  const byIdMeta = byId as unknown as WorkerHistoryResult;
  assert.equal(byIdMeta.matchedCount, 1);
  assert.equal(byIdMeta.budgetChars, 60_000);
  assert.equal(byId.length, 1);
  assert.ok(byId[0]!.text.includes("PRECISION-"));
  assert.ok(byId[0]!.text.includes("-END"));

  const missing = await manager.history("w1", { entryId: "no-such-entry" });
  assert.equal(missing.length, 0);
  assert.equal((missing as unknown as WorkerHistoryResult).matchedCount, 0);

  const truncating = "HEAD-" + "B".repeat(8_000) + "-TAIL";
  mock.setMessages([
    { role: "assistant", content: [{ type: "text", text: truncating }], stopReason: "stop", timestamp: 1_000 },
  ]);
  const truncated = await manager.history("w1", { limit: 1 });
  assert.ok(truncated[0]!.text.includes("HEAD-"));
  assert.ok(truncated[0]!.text.includes("-TAIL"), "tail slice must be preserved");
  assert.equal((truncated as unknown as WorkerHistoryResult).truncated, true);
  assert.ok(truncated[0]!.text.length < 5_000);

  const rawSmall = await manager.history("w1", { limit: 1, raw: true });
  assert.equal(rawSmall[0]!.text, truncating);
  assert.equal((rawSmall as unknown as WorkerHistoryResult).truncated, false);

  // raw is ignored when limit exceeds the tiny 3-entry window.
  const rawLarge = await manager.history("w1", { limit: 20, raw: true });
  assert.ok(rawLarge[0]!.text.length < 5_000);
});

test("IPC history enforces 28k total budget with single-entry head/tail truncation", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const messages = Array.from({ length: 12 }, (_, i) => ({
    role: "assistant",
    content: [{ type: "text", text: `ENTRY${i}-` + "C".repeat(6_000) + `-STACK${i}` }],
    stopReason: "stop",
    timestamp: 1_000 + i,
  }));
  const mock = createMockRpcClient({ messages });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const result = (await manager.dispatchIpc("proxy", "history", {
    worker: "w1",
    limit: 500,
    includeTools: true,
  })) as WorkerHistoryResult;

  assert.equal(result.budgetChars, 28_000);
  assert.equal(result.truncated, true);
  assert.ok(result.omittedEntryCount! > 0);
  assert.equal(result.hasMore, true);
  assert.ok(result.entries.length < messages.length);
  const totalChars = result.entries.reduce((sum, entry) => sum + entry.text.length, 0);
  assert.ok(totalChars <= 28_000, `total ${totalChars} must be <= 28000`);
  assert.ok(result.entries[0]!.text.includes("ENTRY"), "head of first entry preserved");
  assert.ok(result.entries[0]!.text.includes("STACK"), "tail of first entry preserved");
});

test("stub-only and combined self-context-fold deduct tokens and register physical prune", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vh2-prune-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "start", timestamp: 1_000 });
    const sessionFile = sm.getSessionFile()!;
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const worker = createMockRpcClient();
    worker.setState({ sessionFile });
    const root = createMockRpcClient();
    const pruneCalls: string[] = [];
    const manager = createManager(store, root.client, {
      createAdapter: (_opts, name) => {
        if (name === "w1") {
          worker.client.switchSession = async () => ({ cancelled: false });
          return createPiRpcAdapter(worker.client);
        }
        return createPiRpcAdapter(root.client);
      },
      physicalPruneRunner: async (_file, name) => {
        pruneCalls.push(name);
        return { ok: true, prunedEntries: 1 };
      },
      pruneCliPath: join(dir, "mock-prune.ts"),
    });
    await manager.bind({ name: "w1", cwd: dir, tools: ["read"], sessionFile });
    await manager.dispatch({
      taskId: "T1",
      worker: "w1",
      goal: "g",
      acceptance: ["done"],
      replyTo: "proxy",
    });

    const seed = (tokens: number) =>
      worker.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "seed" }],
          timestamp: Date.now(),
          stopReason: "stop",
          usage: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      } as never);
    const settle = () => worker.emit({ type: "agent_settled", aborted: false } as never);

    seed(50_000);
    settle();
    await waitForMicrotasks();
    assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, 50_000);

    // Stub-only fold: no ranges, but saved tokens still counted and prune registered.
    worker.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "self-context-fold",
        data: {
          version: 2,
          batchId: "b1",
          createdAt: new Date().toISOString(),
          induction: "i",
          ranges: [],
          stubToolResults: [
            { entryId: "e1", summary: "s", originalTokens: 9_000, summaryTokens: 1_000 },
          ],
        },
      },
    } as never);
    assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, 42_000);
    worker.setState({ isStreaming: false });
    seed(42_000);
    settle();
    await waitUntil(() => pruneCalls.length >= 1);

    // Combined fold: ranges + stubToolResults both contribute to the deduction.
    worker.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "self-context-fold",
        data: {
          version: 2,
          batchId: "b2",
          createdAt: new Date().toISOString(),
          induction: "i",
          ranges: [{ originalTokens: 6_000, summaryTokens: 1_000 }],
          stubToolResults: [
            { entryId: "e2", summary: "s", originalTokens: 3_000, summaryTokens: 500 },
          ],
        },
      },
    } as never);
    assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, 34_500);
    worker.setState({ isStreaming: false });
    seed(34_500);
    settle();
    await waitUntil(() => pruneCalls.length >= 2);
    assert.ok(pruneCalls.length >= 2);
    assert.ok(pruneCalls.every((name) => name === "w1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BridgeEvent carries real tool telemetry and context usage", async () => {
  const events: BridgeEvent[] = [];
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onBridgeEvent: (event) => {
      events.push(event);
    },
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], profile: "custom-profile" });
  await manager.dispatch({
    taskId: "T1",
    worker: "w1",
    goal: "g",
    acceptance: ["done"],
    replyTo: "proxy",
  });

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc1",
    toolName: "read",
    args: { path: "src/a.ts" },
  } as never);
  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc1",
    toolName: "read",
    result: "some output",
    isError: false,
  } as never);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      timestamp: 2_000,
      stopReason: "stop",
      usage: { input: 12_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false } as never);
  await waitForMicrotasks();

  const settled = events.filter((event) => event.type === "turn_settled").at(-1);
  assert.ok(settled, "a turn_settled bridge event must be emitted");
  assert.equal(settled!.backend, "pi-rpc");
  assert.equal(settled!.profile, "custom-profile");
  assert.equal(settled!.toolCallCount, 1);
  assert.ok(settled!.recentToolSummary?.includes("read"));
  assert.ok(settled!.recentToolSummary?.includes("path=src/a.ts"));
  assert.ok((settled!.contextTokens ?? 0) > 0);
  assert.equal(settled!.recentErrorPreview, undefined);

  // An error settlement propagates a bounded error preview plus backend/profile.
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "failed" }],
      timestamp: 3_000,
      stopReason: "error",
      errorMessage: "A long failure line. ".repeat(80),
    },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false } as never);
  await waitForMicrotasks();
  const withError = events.find((event) => event.recentErrorPreview !== undefined);
  assert.ok(withError, "an error bridge event must carry recentErrorPreview");
  assert.equal(withError!.backend, "pi-rpc");
  assert.equal(withError!.profile, "custom-profile");
  assert.ok(withError!.recentErrorPreview!.length <= 600);

  // Non-error events must not copy `reason` into recentErrorPreview, while error events do.
  const internal = manager as unknown as {
    emitBridgeEvent: (event: BridgeEvent) => void;
  };
  events.length = 0;
  internal.emitBridgeEvent({
    type: "model_detoured",
    worker: "w1",
    at: 4_000,
    fromModel: "generic/model-a",
    toModel: "generic/model-b",
    reason: "temporary detour policy",
  });
  internal.emitBridgeEvent({
    type: "settlement_held",
    worker: "w1",
    at: 4_100,
    reason: "output too short",
    retryMode: "same_model",
  });
  internal.emitBridgeEvent({
    type: "probe_back_failed",
    worker: "w1",
    at: 4_200,
    toModel: "generic/model-a",
    reason: "target model unavailable",
  });
  internal.emitBridgeEvent({
    type: "turn_settled",
    worker: "missing-worker",
    at: 4_300,
    taskStatus: "SETTLED",
  });

  const detoured = events.find((e) => e.type === "model_detoured")!;
  assert.equal(detoured.backend, "pi-rpc");
  assert.equal(detoured.profile, "custom-profile");
  assert.equal(detoured.recentErrorPreview, undefined);

  const held = events.find((e) => e.type === "settlement_held")!;
  assert.equal(held.backend, "pi-rpc");
  assert.equal(held.profile, "custom-profile");
  assert.equal(held.recentErrorPreview, undefined);

  const probeFailed = events.find((e) => e.type === "probe_back_failed")!;
  assert.equal(probeFailed.backend, "pi-rpc");
  assert.equal(probeFailed.profile, "custom-profile");
  assert.equal(probeFailed.recentErrorPreview, "target model unavailable");

  const missingWorkerEvent = events.find((e) => e.worker === "missing-worker")!;
  assert.equal(missingWorkerEvent.backend, undefined);
  assert.equal(missingWorkerEvent.profile, undefined);
  assert.equal(missingWorkerEvent.recentErrorPreview, undefined);
});

test("extractUsageTokens avoids double-counting cached tokens when totalTokens is plausible", () => {
  // Provider reports `input` already including cacheRead; trust totalTokens instead of summing.
  assert.equal(
    extractUsageTokens({
      usage: { input: 100_000, cacheRead: 80_000, cacheWrite: 0, output: 1_000, totalTokens: 101_000 },
    }),
    101_000,
  );
  // Separate cache accounting matches partsSum and totalTokens.
  assert.equal(
    extractUsageTokens({
      usage: { input: 10_000, cacheRead: 90_000, cacheWrite: 0, output: 1_000, totalTokens: 101_000 },
    }),
    101_000,
  );
  // Implausibly low or high totalTokens falls back to the non-negative parts sum.
  assert.equal(
    extractUsageTokens({
      usage: { input: 10_000, cacheRead: 90_000, cacheWrite: 0, output: 1_000, totalTokens: 5_000 },
    }),
    101_000,
  );
  assert.equal(
    extractUsageTokens({
      usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 1_000, totalTokens: 500_000 },
    }),
    11_000,
  );
  // Missing totalTokens or negative/NaN fields sum only positive finite components.
  assert.equal(
    extractUsageTokens({
      usage: { input: 100_000, cacheRead: 40_000, cacheWrite: Number.NaN, output: -5 },
    }),
    140_000,
  );
  // Only totalTokens supplied.
  assert.equal(extractUsageTokens({ usage: { totalTokens: 4_200 } }), 4_200);
  // No positive token counts.
  assert.equal(extractUsageTokens({ usage: { input: 0, output: 0, totalTokens: 0 } }), undefined);
});

test("executePhysicalPrune enforces retry cap and backoff, then resets on next self-context-fold", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vh2-prune-retry-"));
  try {
    const sessionFile = join(dir, "worker.jsonl");
    const ledgerPath = join(dir, "ledger.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerPath);
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    let pruneCalls = 0;
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: () => createPiRpcAdapter(mock.client),
      physicalPruneRunner: async () => {
        pruneCalls += 1;
        throw new Error("persistent prune failure");
      },
    });
    await manager.bind({ name: "w-retry", cwd: dir, tools: ["read"], sessionFile });

    t.mock.timers.enable({ apis: ["Date"] });
    const emitFold = (batchId: string) =>
      mock.emit({
        type: "entry_appended",
        entry: { type: "custom", customType: "self-context-fold", data: { batchId, ranges: [] } },
      } as never);
    const internal = manager as unknown as {
      awaitPendingPhysicalPrune: (worker: string) => Promise<void>;
    };

    assert.equal(MAX_PHYSICAL_PRUNE_RETRIES, 3);
    assert.deepEqual([...PHYSICAL_PRUNE_RETRY_BACKOFF_MS], [0, 30_000]);

    emitFold("b1");
    // Attempt 1 fails -> immediate first retry allowed (0ms backoff).
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 1);

    // Attempt 2 fails -> enters 30s backoff window.
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 2);

    // Inside backoff window -> skipped immediately without invoking runner.
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 2);

    // Advance past 30s -> attempt 3 fails and exhausts retries, clearing pendingPhysicalPrune.
    t.mock.timers.tick(30_000);
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 3);
    const snap = manager.getLiveSnapshot("w-retry", 20);
    assert.match(snap.lines.join("\n"), /giving up until next self-context-fold/);
    assert.equal(snap.activity, "physical prune abandoned");

    // Even far in the future, exhausted prune must not retry again.
    t.mock.timers.tick(120_000);
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 3);

    // A new self-context-fold clears retry state and re-arms physical prune.
    emitFold("b2");
    await internal.awaitPendingPhysicalPrune("w-retry");
    assert.equal(pruneCalls, 4);
  } finally {
    t.mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("correlateToolResults preserves natural assistant lines starting with '[tool] '", () => {
  const assistant = historyEntryFromMessage(
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "[tool] quoted example line\nLet me inspect the file.\n[tool] read path=src/a.ts",
        },
        { type: "toolCall", name: "read", id: "tc-prose", arguments: { path: "src/a.ts" } },
      ],
      stopReason: "toolUse",
      timestamp: 1_000,
    },
    0,
  )!;
  const result = historyEntryFromMessage(
    {
      role: "toolResult",
      toolName: "read",
      toolCallId: "tc-prose",
      content: [{ type: "text", text: "1234567" }],
      isError: false,
      timestamp: 1_100,
    },
    1,
  )!;

  const correlated = correlateToolResults([assistant, result]);
  assert.equal(
    correlated[0]!.text,
    [
      "[tool] quoted example line",
      "Let me inspect the file.",
      "[tool] read path=src/a.ts",
      "[tool] read path=src/a.ts -> 7 chars",
    ].join("\n"),
  );

  // Calling correlateToolResults again must remain idempotent and keep natural prose lines.
  const recorrelated = correlateToolResults(correlated);
  assert.equal(recorrelated[0]!.text, correlated[0]!.text);
});

test("BridgeHost optional callbacks forward through the host gracefully", async () => {
  const sm = SessionManager.inMemory();
  const pi = {
    registerCommand: () => {},
    registerShortcut: () => {},
    registerTool: () => {},
    on: () => () => {},
    appendEntry: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    sendMessage: () => {},
    sendUserMessage: () => {},
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: sm,
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      addAutocompleteProvider: () => {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;

  const envKeys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_IPC_URL",
    "PI_DELEGATION_IPC_TOKEN",
    "PI_DELEGATION_WORKER_NAME",
    "PI_DELEGATION_PROFILE",
    "PI_BRIDGE_POLICY_CONFIG",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_LEDGER_PATH",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  resetBridgeSpiRegistry();
  try {
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy());
    const host = getBridgeSpiRegistry().getActiveHost();
    assert.ok(host);
    assert.equal(typeof host!.deliverAdvisory, "function");
    assert.equal(typeof host!.switchWorkerModel, "function");

    // Missing targets resolve to a structured rejection rather than an unhandled throw.
    const advisory = (await host!.deliverAdvisory!("no-such-worker", "a note")) as {
      ok: boolean;
      reason?: string;
    };
    assert.equal(advisory.ok, false);
    assert.match(advisory.reason ?? "", /Unknown worker|not bound|no control/i);

    const switched = (await host!.switchWorkerModel!("no-such-worker", "generic/model-x")) as {
      ok: boolean;
      reason?: string;
    };
    assert.equal(switched.ok, false);
    assert.match(switched.reason ?? "", /not bound|Unknown worker/i);

    const invalidThinking = (await host!.switchWorkerModel!("no-such-worker", "generic/model-x", {
      thinkingLevel: "bogus",
    })) as { ok: boolean; reason?: string };
    assert.equal(invalidThinking.ok, false);
    assert.match(invalidThinking.reason ?? "", /Invalid thinking level/i);
  } finally {
    const host = getBridgeSpiRegistry().getActiveHost();
    if (host) host.dispose();
    resetBridgeSpiRegistry();
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
