import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_DELEGATION_STREAM_TIMEOUT_MS,
  ensureDelegationHttpDispatcher,
  parseDelegationStreamTimeoutMs,
} from "../src/index.ts";
import { WorkerLiveTracker } from "../src/live-output.ts";
import { createPiRpcAdapter, filterHistoryEntries } from "../src/runtime-adapter.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  waitForMicrotasks,
} from "./helpers.ts";

const SYNTH_PREFERRED_MODEL = "anthropic/claude-sonnet-4-5";

function settled(mock: { emit: (event: JsonAgentSessionEvent) => void }, timestamp: number, text: string, extra: Record<string, unknown> = {}): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: "stop",
      ...extra,
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("delegation HTTP dispatcher defaults to 1_800_000ms and is idempotent", () => {
  const saved = process.env.PI_DELEGATION_STREAM_TIMEOUT_MS;
  delete process.env.PI_DELEGATION_STREAM_TIMEOUT_MS;
  try {
    assert.equal(DEFAULT_DELEGATION_STREAM_TIMEOUT_MS, 1_800_000);
    assert.equal(parseDelegationStreamTimeoutMs(undefined), 1_800_000);
    const first = ensureDelegationHttpDispatcher({ force: true, timeoutMs: 1_800_000 });
    assert.equal(first.timeoutMs, 1_800_000);
    assert.equal(first.configured, true);
    const second = ensureDelegationHttpDispatcher();
    assert.equal(second.configured, false);
    assert.equal(second.source, "cached");
  } finally {
    if (saved === undefined) delete process.env.PI_DELEGATION_STREAM_TIMEOUT_MS;
    else process.env.PI_DELEGATION_STREAM_TIMEOUT_MS = saved;
  }
});

test("WorkerLiveTracker records lastDeltaAt and warns after a long silent waiting_llm turn", () => {
  const tracker = new WorkerLiveTracker();
  tracker.onTaskDispatched("w1", "T-SILENCE", "long thinking");
  tracker.onEvent(
    "w1",
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "thinking" } } as unknown as JsonAgentSessionEvent,
    "T-SILENCE",
  );
  const probe = tracker.getSnapshot("w1", 5);
  const lastDeltaAt = probe.lastDeltaAt!;
  const snap = tracker.getSnapshot("w1", 5, { now: lastDeltaAt + 240_000, workerStatus: "waiting_llm" });
  assert.equal(typeof snap.lastDeltaAt, "number");
  assert.ok(snap.silenceMs! >= 240_000);
  assert.match(snap.silenceWarning ?? "", /waiting_llm silent/);
});

test("auto_retry intermediate errors are silent; only agent_settled emits once", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const notices: string[] = [];
  const errors: string[] = [];
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => void notices.push(notice.text),
    onWorkerError: (notice) => void errors.push(notice.errorMessage),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-RETRY", worker: "w1", goal: "retry", acceptance: [], replyTo: "proxy" });

  mock.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "429" } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [], timestamp: 1_000, stopReason: "error", errorMessage: "transient 429" },
  } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(errors, [], "intermediate retry errors must not notify");
  assert.deepEqual(notices, []);

  mock.emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: "final 429" } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(errors, [], "final retry failure still waits for agent_settled");
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(errors, ["final 429"]);
  assert.equal(notices.length, 1);
});

test("watermark distinguishes same-millisecond outputs by entryId and still dedupes replays", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const texts: string[] = [];
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => void texts.push(notice.text),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-SAME-MS", worker: "w1", goal: "same ms", acceptance: [], replyTo: "proxy" });

  mock.emit({
    type: "message_end",
    entryId: "e1",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], timestamp: 5_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(texts, ["first"]);

  // Replay of the exact same entry is still a no-op.
  mock.emit({
    type: "message_end",
    entryId: "e1",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], timestamp: 5_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(texts, ["first"]);

  // A different entryId in the same millisecond must not be swallowed.
  mock.emit({
    type: "message_end",
    entryId: "e2",
    message: { role: "assistant", content: [{ type: "text", text: "second" }], timestamp: 5_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(texts, ["first", "second"]);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputKey, "id:e2");
});

test("explicitAbortPending suppresses error marks after an intentional abort", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const errors: string[] = [];
  const manager = createManager(store, mock.client, {
    onWorkerError: (notice) => void errors.push(notice.errorMessage),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-ABORT", worker: "w1", goal: "abort", acceptance: [], replyTo: "proxy" });
  await manager.abort("T-ABORT");

  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [], timestamp: 1_000, stopReason: "aborted", errorMessage: "aborted by user" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: true } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.deepEqual(errors, []);
  assert.equal(store.getWorker("w1")?.status, "idle");
});

test("self-context fold subtracts and unfold restores saved tokens", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-FOLD", worker: "w1", goal: "fold", acceptance: [], replyTo: "proxy" });

  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "usage" }],
      usage: { input: 1_000, output: 100 },
      timestamp: 1_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  const before = store.getWorker("w1")?.contextUsage?.usedTokens ?? 0;
  assert.equal(before, 1_100);

  mock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "self-context-fold",
      data: { batchId: "batch-1", ranges: [{ originalTokens: 900, summaryTokens: 100 }] },
    },
  } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, before - 800);

  mock.emit({
    type: "entry_appended",
    entry: { type: "custom", customType: "self-context-unfold", data: { version: 1, target: "all", unfoldedBatchIds: ["batch-1"] } },
  } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, before);
});

test("hot model interrupt+recover heals an error anchor without aborting the original task", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-STUCK", worker: "w1", goal: "stuck stream", acceptance: [], replyTo: "proxy" });
  mock.setState({ isStreaming: true });
  store.updateWorker("w1", { status: "error", lastError: "UND_ERR_HEADERS_TIMEOUT", stateUpdatedAt: Date.now() });

  const status = await manager.setWorkerModel("w1", {
    model: SYNTH_PREFERRED_MODEL,
    interrupt: true,
    recover: true,
  });
  assert.match(status.note ?? "", /re-prompted/);
  assert.equal(store.getTask("T-STUCK")?.status, "RUNNING");
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");
  settled(mock, 2_000, "recovered on new model");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-STUCK")?.status, "SETTLED");

  // Old transcript errors must not resurrect after the heal anchor.
  mock.setMessages([{ role: "assistant", stopReason: "error", errorMessage: "UND_ERR_HEADERS_TIMEOUT", timestamp: 1 }]);
  await manager.status("w1");
  assert.equal(store.getWorker("w1")?.lastError, undefined);
});

test("pin is explicit only and cooldown fallback preserves an explicit pin", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: SYNTH_PREFERRED_MODEL });
  assert.notEqual(store.getWorker("w1")?.pinnedModel, true, "naming a model must not pin it");
  await manager.setWorkerModel("w1", { model: SYNTH_PREFERRED_MODEL, pin: true });
  assert.equal(store.getWorker("w1")?.pinnedModel, true);

  await manager.dispatch({ taskId: "T-COOL", worker: "w1", goal: "cooldown", acceptance: [], replyTo: "proxy" });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "HTTP 429 Too Many Requests: rate limit",
      timestamp: 3_000,
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  await waitForMicrotasks();
  assert.equal(store.getWorker("w1")?.pinnedModel, true, "cooldown fallback must not overwrite pin");
});

test("directSteer wakes pending_idle worker & ancestor orchestrator immediately via prompt", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const sub = createMockRpcClient();
  const leaf = createMockRpcClient();
  const leafSteers: string[] = [];
  const subSteers: string[] = [];
  const notices: import("../src/types.ts").TurnSettledNotice[] = [];
  const wrap = (mock: ReturnType<typeof createMockRpcClient>, calls: string[]) => {
    const base = createPiRpcAdapter(mock.client);
    return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      capabilities: { ...base.capabilities, liveSteer: true },
      steer: async (message: string) => {
        calls.push(message);
        return base.steer(message);
      },
    }) as import("../src/runtime-adapter.ts").WorkerRuntimeAdapter;
  };
  const manager = createManager(store, root.client, {
    createAdapter: (_options, name) =>
      name === "leaf" ? wrap(leaf, leafSteers)
      : name === "sub" ? wrap(sub, subSteers)
      : createPiRpcAdapter(root.client),
    onTurnSettled: async (notice) => {
      notices.push(notice);
      await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker} #${notice.taskId ?? ""}: ${notice.text}`,
        "settled",
      );
    },
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "sub", cwd: "D:/tmp", tools: ["read"], parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], parent: "sub" });

  await manager.dispatch({ taskId: "T-SUB-DS", worker: "sub", goal: "supervise", acceptance: ["done"], replyTo: "root" });
  const dispatched = (await manager.dispatchIpc("sub", "delegate", {
    worker: "leaf", taskId: "T-DS", goal: "work", acceptance: ["done"],
  })) as { taskId: string; status: string };
  assert.equal(dispatched.taskId, "T-DS");
  assert.equal(dispatched.status, "RUNNING");

  await waitForMicrotasks();
  store.updateWorker("leaf", { status: "pending_idle", stateUpdatedAt: Date.now() });
  leaf.setState({ isStreaming: false });
  store.updateWorker("sub", { status: "pending_idle", stateUpdatedAt: Date.now() });
  sub.setState({ isStreaming: false });
  leaf.promptCalls.length = 0;
  sub.promptCalls.length = 0;

  const result = await manager.directSteer("leaf", "keep API stable");
  assert.equal(result.delivered, true);
  assert.deepEqual(leafSteers, [], "pending_idle turn must not receive a live steer");
  assert.deepEqual(subSteers, [], "pending_idle ancestor must wake via prompt(), not steer()");
  assert.ok(leaf.promptCalls.some((msg) => msg.includes("[External Direct-Steer]")));
  // Ancestor memo is deferred; the pending_idle parent is NOT woken until the merged report.
  assert.equal(sub.promptCalls.length, 0);
  assert.equal(store.getWorker("leaf")?.status, "waiting_llm");
  assert.equal(store.getWorker("sub")?.status, "pending_idle");

  settled(leaf, 5_000, "done");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-DS")?.status, "SETTLED");
  // Merged boundary fallback delivers ONE [Direct-Steer First-Turn Report] to the ancestor.
  assert.ok(sub.promptCalls.some((msg) => msg.includes("[Direct-Steer First-Turn Report]")));
  assert.ok(sub.promptCalls.some((msg) => msg.includes("keep API stable")));
  // The separate settlement notice is suppressed (merged into the report).
  assert.equal(sub.promptCalls.some((msg) => msg.includes("[Subworker Turn Settled] leaf")), false);
});

test("topology peek surfaces pending memos without acknowledging them", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const child = createMockRpcClient();
  const childAdapter = createPiRpcAdapter(child.client);
  const manager = createManager(store, root.client, {
    createAdapter: (_options, name) =>
      name === "child"
        ? Object.assign(Object.create(Object.getPrototypeOf(childAdapter)), childAdapter, {
            capabilities: { ...childAdapter.capabilities, liveSteer: true },
          }) as import("../src/runtime-adapter.ts").WorkerRuntimeAdapter
        : createPiRpcAdapter(root.client),
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read"], parent: "root" });
  store.updateWorker("child", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  child.setState({ isStreaming: true });

  await manager.directSteer("child", "hold the interface stable");
  // No immediate memo on dispatch; the receipt is queued (visible via passive topology).
  const peekQueued = manager.getTopologySnapshot("root", { acknowledgeMemos: false });
  assert.equal(peekQueued.pendingMemos, undefined);
  const childNode = peekQueued.nodes.find((n) => n.name === "child");
  assert.equal(childNode?.directSteerPhase, "queued");

  // Settle the first turn without a second turn_start -> merged report is queued as a pending memo.
  child.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ack" }], timestamp: 1_000, stopReason: "stop" } } as never);
  child.emit({ type: "agent_settled", aborted: false } as never);
  await waitForMicrotasks();
  const peek1 = manager.getTopologySnapshot("root", { acknowledgeMemos: false });
  const peek2 = manager.getTopologySnapshot("root", { acknowledgeMemos: false });
  assert.equal(peek1.pendingMemos?.length, 1);
  assert.match(peek1.pendingMemos![0]!, /\[Direct-Steer First-Turn Report\]/);
  assert.deepEqual(peek2.pendingMemos, peek1.pendingMemos, "peek must not consume memos");

  const ack = (await manager.dispatchIpc("root", "subtree", {})) as { pendingMemos?: string[] };
  assert.equal(ack.pendingMemos?.length, 1);
  assert.equal(manager.getTopologySnapshot("root", { acknowledgeMemos: false }).pendingMemos, undefined);
});

test("worker status is filtered by canObserve for descendant callers", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "a", cwd: "D:/tmp", tools: ["read"], parent: "root" });
  await manager.bind({ name: "b", cwd: "D:/tmp", tools: ["read"], parent: "root" });

  await assert.rejects(() => manager.status("b", { caller: "a" }), /cannot observe/);
  const lines = await manager.status(undefined, { caller: "a" });
  assert.ok(lines.some((line) => line.includes("a: binding=")));
  assert.equal(lines.some((line) => line.includes("b: binding=")), false);
});

test("IPC model get/list actions work and unknown taskId is rejected", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const got = (await manager.dispatchIpc("proxy", "model", { worker: "w1", action: "get" })) as { worker: string };
  assert.equal(got.worker, "w1");
  const listed = (await manager.dispatchIpc("proxy", "model", { worker: "w1", action: "list" })) as { models: unknown[] };
  assert.ok(Array.isArray(listed.models));
  await assert.rejects(
    () => manager.dispatchIpc("proxy", "status", { taskId: "T-NOPE" }),
    /Unknown task: T-NOPE/,
  );
});

test("heal anchor only suppresses transcript errors at or before heal time", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-ANCHOR", worker: "w1", goal: "anchor", acceptance: [], replyTo: "proxy" });
  store.updateWorker("w1", { status: "error", lastError: "OLD", stateUpdatedAt: Date.now() });
  mock.setState({ isStreaming: false });
  await manager.setWorkerModel("w1", { model: SYNTH_PREFERRED_MODEL, recover: true });
  assert.equal(store.getWorker("w1")?.lastError, undefined);

  // An error from before the heal stays suppressed.
  mock.setMessages([{ role: "assistant", stopReason: "error", errorMessage: "PRE_HEAL", timestamp: 1 }]);
  await manager.status("w1");
  assert.equal(store.getWorker("w1")?.lastError, undefined, "pre-heal transcript error must stay healed");

  // A genuinely new error after the heal must surface and drive status=error.
  mock.setMessages([
    {
      role: "assistant",
      stopReason: "error",
      errorMessage: "POST_HEAL",
      timestamp: Date.now() + 60_000,
    },
  ]);
  await manager.status("w1");
  assert.equal(store.getWorker("w1")?.lastError, "POST_HEAL", "new error must not be erased");
  assert.equal(store.getWorker("w1")?.status, "error", "new error must not be washed back to idle");
});

test("a real markError clears the heal anchor so later verification trusts new errors", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const errors: string[] = [];
  const manager = createManager(store, mock.client, {
    onWorkerError: (notice) => void errors.push(notice.errorMessage),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-MARK", worker: "w1", goal: "mark", acceptance: [], replyTo: "proxy" });
  store.updateWorker("w1", { status: "error", lastError: "OLD", stateUpdatedAt: Date.now() });
  await manager.setWorkerModel("w1", { model: SYNTH_PREFERRED_MODEL, recover: true });

  const anchors = (manager as unknown as { healedErrorAnchorByWorker: Map<string, number> })
    .healedErrorAnchorByWorker;
  assert.equal(anchors.has("w1"), true);

  // A genuine settlement error goes through markError and must drop the anchor.
  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: "REAL_ERR", timestamp: Date.now() + 1 },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(anchors.has("w1"), false, "markError must clear the heal anchor");
  assert.ok(errors.some((message) => message.includes("REAL_ERR")), "a real error notice must fire");
});

test("unbind removes the worker-keyed active task entry", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-UNBIND", worker: "w1", goal: "unbind", acceptance: [], replyTo: "proxy" });
  const activeTaskByWorker = (manager as unknown as { activeTaskByWorker: Map<string, string> }).activeTaskByWorker;
  assert.equal(activeTaskByWorker.get("w1"), "T-UNBIND");

  await manager.unbind("w1");
  assert.equal(activeTaskByWorker.has("w1"), false, "activeTaskByWorker is keyed by worker name");
});

test("abort flags are cleared on dispatch/steer/agent_start and never swallow a later settle", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const notices: string[] = [];
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => void notices.push(notice.text),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  const flags = manager as unknown as {
    explicitAbortPending: Set<string>;
    modelSwitchAbortByWorker: Set<string>;
  };

  // A stale model-switch flag must be consumed by agent_settled, not linger.
  flags.modelSwitchAbortByWorker.add("w1");
  mock.emit({ type: "agent_settled", aborted: true } as unknown as JsonAgentSessionEvent);
  assert.equal(flags.modelSwitchAbortByWorker.has("w1"), false);

  // A stale explicit-abort flag must be dropped when a fresh task is dispatched.
  flags.explicitAbortPending.add("w1");
  await manager.dispatch({ taskId: "T-FRESH", worker: "w1", goal: "fresh", acceptance: [], replyTo: "proxy" });
  assert.equal(flags.explicitAbortPending.has("w1"), false);
  settled(mock, 4_000, "fresh settle");
  await waitForMicrotasks();
  assert.ok(notices.some((text) => text.includes("fresh settle")), "fresh settlement must be delivered");
});

test("refreshAncestorsAfterSettle never idles a waiting_llm parent with its own task", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const child = createMockRpcClient();
  const manager = createManager(store, root.client, {
    createAdapter: (_options, name) => createPiRpcAdapter(name === "child" ? child.client : root.client),
  });
  await manager.bind({ name: "parent", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read"], parent: "parent" });
  await manager.dispatch({ taskId: "T-PARENT", worker: "parent", goal: "own task", acceptance: [], replyTo: "proxy" });
  await manager.dispatch({ taskId: "T-CHILD", worker: "child", goal: "child task", acceptance: [], replyTo: "proxy" });

  settled(child, 3_000, "child done");
  await waitForMicrotasks();

  assert.equal(store.getWorker("parent")?.status, "waiting_llm", "parent still running its own task");
  assert.notEqual(store.getTask("T-PARENT")?.status, "SETTLED", "parent task must not settle early");
});

test("filterHistoryEntries tail slices the newest entries in chronological order", () => {
  const entries = Array.from({ length: 25 }, (_, index) => ({
    index,
    id: `e${index}`,
    timestamp: index + 1,
    role: "assistant",
    text: `msg-${index}`,
    source: "online" as const,
  }));
  const tail = filterHistoryEntries(entries, { limit: 40, tail: true });
  assert.equal(tail.length, 25);
  assert.equal(tail[0]!.text, "msg-0");
  assert.equal(tail[24]!.text, "msg-24");

  const lastTen = filterHistoryEntries(entries, { limit: 10, tail: true });
  assert.equal(lastTen.length, 10);
  assert.equal(lastTen[0]!.text, "msg-15");
  assert.equal(lastTen[9]!.text, "msg-24");
});

test("aborted signal rejects pre-dispatch IPC delegate without creating task or blocking", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const child = createMockRpcClient();
  const manager = createManager(store, root.client, {
    createAdapter: (_options, name) =>
      createPiRpcAdapter(name === "child" ? child.client : root.client),
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read"], parent: "root" });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => manager.dispatchIpc("root", "delegate", { worker: "child", taskId: "T-ABORTED-SIGNAL", goal: "no" }, controller.signal),
    /aborted/,
  );
  assert.equal(store.getTask("T-ABORTED-SIGNAL"), undefined);

  const dispatched = (await manager.dispatchIpc(
    "root",
    "delegate",
    { worker: "child", taskId: "T-NONBLOCK", goal: "immediate return", acceptance: ["done"] },
  )) as { taskId: string; status: string };
  assert.equal(dispatched.taskId, "T-NONBLOCK");
  assert.equal(dispatched.status, "RUNNING");
});
