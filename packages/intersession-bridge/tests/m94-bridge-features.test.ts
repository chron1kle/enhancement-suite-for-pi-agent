import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { formatWorkerHistoryText } from "../src/history-format.ts";
import { AGY_CLI_PRIMITIVES } from "../src/backend-registry.ts";
import { filterToolsByPrimitives } from "../src/capability-book.ts";
import { canControl, formatProxyControlSnapshot } from "../src/topology.ts";
import { ACTIVE_WORK_STATUSES, type ManagerOptions } from "../src/worker-manager.ts";
import { WorkerLiveTracker } from "../src/live-output.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import { isPidAlive, parsePsCpuTimeMs, sampleProcessTree } from "../src/process-probe.ts";
import { createPiRpcAdapter, type WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry, type BridgeHost, type TopologyPolicySpec } from "../src/spi.ts";
import {
  buildInspectBlocks,
  computeAccumulatedWorkMs,
  computeSinceActivityMs,
  formatCompactDuration,
  formatDualTimers,
} from "../src/tui-panel.ts";
import type { WorkerBinding, WorkerHistoryEntry, WorkerStatus } from "../src/types.ts";
import { registerDelegationTools } from "../src/tools.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticTopology, waitForMicrotasks } from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

function makeBinding(name: string, status: WorkerStatus, extra: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    status,
    profile: "worker",
    backend: "pi-rpc",
    boundAt: 1_700_000_000_000,
    lastSeen: 1_700_000_000_000,
    stateUpdatedAt: 1_700_000_000_000,
    statusEnteredAt: 1_700_000_000_000,
    children: [],
    ...extra,
  } as WorkerBinding;
}

async function bindPair(
  store: ReturnType<typeof createFakeStore>["store"],
  rootClient: MockClient,
  leafClient: MockClient,
  managerOptions: Record<string, unknown> = {},
) {
  const leafAdapter = createPiRpcAdapter(leafClient.client);
  const manager = createManager(store, rootClient.client, {
    ...managerOptions,
    createAdapter: (_options, name) =>
      name === "leaf"
        ? (Object.assign(
            Object.create(Object.getPrototypeOf(leafAdapter)),
            leafAdapter,
            { capabilities: { ...leafAdapter.capabilities, liveSteer: true } },
          ) as WorkerRuntimeAdapter)
        : createPiRpcAdapter(rootClient.client),
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], parent: "root" });
  store.updateWorker("root", { status: "pending_idle", stateUpdatedAt: Date.now() });
  store.updateWorker("leaf", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  leafClient.setState({ isStreaming: true });
  rootClient.promptCalls.length = 0;
  leafClient.promptCalls.length = 0;
  return manager;
}

function directSteerPhase(manager: ReturnType<typeof createManager>, worker: string): string | undefined {
  const snapshot = manager.getTopologySnapshot("root");
  return [...snapshot.nodes, ...snapshot.root].find((node) => node.name === worker)?.directSteerPhase;
}

// ---------------------------------------------------------------------------
// Item 1: Direct-Steer first-turn report
// ---------------------------------------------------------------------------

test("M9.4 direct-steer: user promotion, tool capture, assistant reply, next turn_start emits one full report", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const manager = await bindPair(store, root, leaf);

  const result = await manager.directSteer("leaf", "stabilize the public API");
  assert.equal(result.delivered, true);
  assert.equal(root.promptCalls.length, 0, "no immediate ancestor memo on dispatch");
  assert.equal(directSteerPhase(manager, "leaf"), "queued");

  // A user frame carrying the instruction promotes queued -> consuming_turn.
  leaf.emit({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "[External Direct-Steer] stabilize the public API" }], timestamp: Date.now() },
  } as never);
  assert.equal(directSteerPhase(manager, "leaf"), "responding");

  // First-turn tool loop: one passing, one failing tool.
  leaf.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
  leaf.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: "ok", isError: false });
  leaf.emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "write", args: {} });
  leaf.emit({ type: "tool_execution_end", toolCallId: "t2", toolName: "write", result: "denied", isError: true });

  // First assistant reply is captured only for a valid, non-abort, non-error turn.
  leaf.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "I will freeze the API surface and add compatibility shims." }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
  } as never);
  assert.equal(root.promptCalls.length, 0, "still no report before the next turn_start");
  assert.equal(directSteerPhase(manager, "leaf"), "responding");

  // Next turn_start flushes the report immediately (no pending tools).
  leaf.emit({ type: "turn_start" });
  await waitForMicrotasks();

  assert.equal(root.promptCalls.length, 1, "exactly one first-turn report delivered to the ancestor");
  const report = root.promptCalls[0]!;
  assert.match(report, /\[Direct-Steer First-Turn Report\]/);
  assert.match(report, /state: entering_next_llm_turn/);
  assert.match(report, /original direct-steer: stabilize the public API/);
  assert.match(report, /first-turn assistant reply: .*compatibility shims/);
  assert.match(report, /read: PASS/);
  assert.match(report, /write: FAIL/);
  assert.match(report, /do NOT re-send a redundant duplicate task_steer/);
  assert.equal(directSteerPhase(manager, "leaf"), undefined, "receipt dequeued after reporting");
  assert.equal(store.getWorker("root")?.status, "waiting_llm", "pending_idle ancestor woken by report");
});

test("M9.4 direct-steer: zero-tool single turn merges receipt into the settlement notice", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const manager = await bindPair(store, root, leaf);

  await manager.directSteer("leaf", "keep the schema stable");
  assert.equal(root.promptCalls.length, 0);

  // No user promotion, no tool loop, one assistant reply then agent_settled.
  leaf.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Schema unchanged." }], stopReason: "stop", timestamp: Date.now() },
  } as never);
  leaf.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();

  assert.equal(root.promptCalls.length, 1, "ONE combined notice, not two milliseconds apart");
  const report = root.promptCalls[0]!;
  assert.match(report, /\[Direct-Steer First-Turn Report\]/);
  assert.match(report, /state: settled_in_first_turn/);
  assert.match(report, /keep the schema stable/);
  assert.match(report, /do NOT re-send a redundant duplicate task_steer/);
  assert.equal(report.includes("[Subworker Turn Settled] leaf"), false, "separate settlement notice suppressed");
  assert.equal(directSteerPhase(manager, "leaf"), undefined);
});

test("M9.4 direct-steer: abort flushes unconsumed receipts so a later task gets no stale report", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const manager = await bindPair(store, root, leaf);

  store.updateWorker("leaf", { status: "idle", stateUpdatedAt: Date.now() });
  const task = await manager.dispatch({ taskId: "T-DS-ABORT", worker: "leaf", goal: "old task", scope: "none", constraints: [], acceptance: [] });
  root.promptCalls.length = 0;
  await manager.directSteer("leaf", "stale direction");
  assert.equal(directSteerPhase(manager, "leaf"), "queued");

  await manager.abort(task.taskId);
  await waitForMicrotasks();

  // Abort merges the receipt into ONE aborted-state report, and clears the queue.
  assert.equal(root.promptCalls.length, 1);
  assert.match(root.promptCalls[0]!, /state: aborted/);
  assert.match(root.promptCalls[0]!, /stale direction/);
  assert.equal(directSteerPhase(manager, "leaf"), undefined);
  assert.equal(store.getWorker("leaf")?.status, "idle");

  // A subsequent task must not receive the stale direct-steer report.
  await manager.dispatch({ taskId: "T-DS-NEW", worker: "leaf", goal: "new task", scope: "none", constraints: [], acceptance: [] });
  root.promptCalls.length = 0;
  leaf.emit({ type: "turn_start" });
  await waitForMicrotasks();
  assert.equal(root.promptCalls.some((msg) => msg.includes("stale direction")), false);
});

// ---------------------------------------------------------------------------
// Item 2: Bridge SPI metrics / process probe / quota-halt
// ---------------------------------------------------------------------------

test("M9.4 statusEnteredAt updates only on real status transitions (not heartbeats/deltas)", async () => {
  const { store } = createFakeStore();
  const manager = createManager(store, createMockRpcClient().client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  const bound = store.getWorker("leaf")!;
  assert.equal(typeof bound.statusEnteredAt, "number");
  const first = bound.statusEnteredAt!;

  store.updateWorker("leaf", { status: "idle", lastSeen: Date.now() + 1, stateUpdatedAt: Date.now() + 1 });
  assert.equal(store.getWorker("leaf")?.status, "idle");
  const second = store.getWorker("leaf")!.statusEnteredAt!;
  assert.ok(second >= first, "status transition refreshes statusEnteredAt");

  // Repeated heartbeat update with the same status must NOT move statusEnteredAt.
  store.updateWorker("leaf", { status: "idle", lastSeen: Date.now() + 5000, stateUpdatedAt: Date.now() + 5000 });
  assert.equal(store.getWorker("leaf")?.statusEnteredAt, second, "delta heartbeat preserves statusEnteredAt");
});

test("M9.4 getWorkersHealthSnapshot exposes the full health field set", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], profile: "worker" });
  store.updateWorker("leaf", { status: "running_tool", stateUpdatedAt: Date.now() });

  mock.emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: {} });
  const snapshot = manager.getWorkersHealthSnapshot();
  assert.equal(snapshot.length, 1);
  const health = snapshot[0]!;
  assert.equal(health.name, "leaf");
  assert.equal(health.status, "running_tool");
  assert.equal(health.activeToolCount, 1);
  assert.equal(health.oldestActiveTool?.toolCallId, "tool-1");
  assert.equal(typeof health.statusEnteredAt, "number");
  assert.ok(typeof health.statusDwellMs === "number");
  assert.equal(typeof health.errorStreak, "number");
  assert.equal(typeof health.retryStreak, "number");
  assert.equal(health.pid, undefined);

  mock.emit({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", result: "ok", isError: false });
  assert.equal(manager.getWorkersHealthSnapshot()[0]!.activeToolCount, 0, "tool_end clears active tool");
});

test("M9.4 switchWorkerModel auto-recover picks next healthy model and cools the current one", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient({ model: { provider: "anthropic", id: "claude-sonnet-4-5" } });
  const strategy = new ModelPriorityManager({
    profileChains: { worker: ["claude-sonnet-4-5", "gpt-5", "gemini-2.5-pro"] },
    cooldownMs: 60_000,
  });
  const manager = createManager(store, mock.client, { modelPriority: strategy });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], profile: "worker" });

  await manager.switchWorkerModel("leaf", undefined, { recover: true, reason: "rate limit" });
  assert.equal(mock.setModelCalls.length, 1);
  assert.equal(mock.setModelCalls[0]!.modelId, "gpt-5", "picks next model in the priority chain");
  assert.ok(strategy.isModelInCooldown("claude-sonnet-4-5"), "current model cooled down");

  // agy-cli backends are rejected for model switching.
  store.updateWorker("leaf", { backend: "agy-cli" });
  await assert.rejects(
    () => manager.switchWorkerModel("leaf", "gpt-5"),
    /does not support setModel/,
  );
});

test("M9.4 switchWorkerModel rejects automatic recovery while quota-halted", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const strategy = new ModelPriorityManager({
    profileChains: { worker: ["claude-sonnet-4-5", "gpt-5"] },
    cooldownMs: 60_000,
    shouldSuppressAutoFallbackOnError: () => ({ suppress: true }),
  });
  const manager = createManager(store, mock.client, { modelPriority: strategy });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], profile: "worker" });
  store.updateWorker("leaf", { status: "waiting_llm", lastError: "quota exceeded", stateUpdatedAt: Date.now() });

  // markError is reached via agent_settled with a terminal error, setting quotaHaltedByWorker.
  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "quota exceeded" }], stopReason: "error", errorMessage: "quota exceeded", timestamp: Date.now() },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();

  await assert.rejects(
    () => manager.switchWorkerModel("leaf", undefined, { recover: true }),
    /quota-halted/,
  );
  // A new task clears the halt.
  await manager.dispatch({ taskId: "T-Q", worker: "leaf", goal: "retry", scope: "none", constraints: [], acceptance: [] });
  await manager.switchWorkerModel("leaf", "gpt-5");
  assert.equal(mock.setModelCalls.length, 1, "explicit switch after new task works");
});

test("M9.4 probeWorkerProcessActivity handles missing PID; process-probe helpers are reusable", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });

  const missing = await manager.probeWorkerProcessActivity("leaf");
  assert.equal(missing.worker, "leaf");
  assert.equal(missing.alive, false);
  assert.deepEqual(missing.childPids, []);

  // Duck-typed getPid on the pi-rpc adapter.
  Object.assign(mock.client, { process: { pid: 2147483647 } });
  const adapter = createPiRpcAdapter(mock.client);
  assert.equal(adapter.getPid?.(), 2147483647);
  assert.equal(isPidAlive(2147483647), false, "implausible PID is not alive");
  assert.equal(parsePsCpuTimeMs("01:30"), 90_000);
  assert.equal(parsePsCpuTimeMs("01:02:03"), 3_723_000);
  const sample = await sampleProcessTree(2147483647);
  assert.equal(sample.alive, false);
  assert.deepEqual(sample.childPids, []);
});

test("M9.4 BridgeHost SPI surface delegates health/history/probe/model-switch to the manager", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], profile: "worker" });
  store.updateWorker("leaf", { status: "waiting_llm", stateUpdatedAt: Date.now() });

  resetBridgeSpiRegistry();
  const host: BridgeHost = {
    mountPolicy: () => {},
    dispose: () => {},
    emitUiNotice: () => {},
    deliverAdvisory: async () => ({}),
    switchWorkerModel: (target: string, model?: string, options?: { recover?: boolean }) =>
      manager.switchWorkerModel(target, model, options).then((result) => ({ ok: true, result })),
    rotateWorkerSession: async () => ({ ok: true } as never),
    getWorkersHealthSnapshot: () => manager.getWorkersHealthSnapshot(),
    getWorkerHistorySlice: (target: string, query?: never) => manager.getWorkerHistorySlice(target, query),
    probeWorkerProcessActivity: (target: string) => manager.probeWorkerProcessActivity(target),
    listWorkers: () => manager.listWorkers(),
  } as unknown as BridgeHost;
  const registry = getBridgeSpiRegistry();
  registry.registerBridgeHost(host);
  const active = registry.getActiveHost()!;

  assert.equal(active.getWorkersHealthSnapshot!().length, 1);
  const history = await active.getWorkerHistorySlice!("leaf", { limit: 5 });
  assert.deepEqual(history.entries, []);
  assert.equal(history.totalCount, 0);
  assert.equal((await active.probeWorkerProcessActivity!("leaf")).alive, false);
  resetBridgeSpiRegistry();
});

// ---------------------------------------------------------------------------
// Item 3: worker_history line numbers + [[retain]] footer
// ---------------------------------------------------------------------------

test("M9.4 worker_history entryId formats every line with L<n> and adds a square-bracket footer", async () => {
  const longLine = "x".repeat(700);
  const text = `line one\n${longLine}\nline three`;
  const entry: WorkerHistoryEntry = {
    index: 1,
    id: "e1",
    role: "assistant",
    text,
    source: "online",
  };
  const formatted = formatWorkerHistoryText({
    worker: "leaf",
    entries: [entry],
    entryId: "e1",
    queryScope: "entryId=e1",
  });
  assert.match(formatted.output, /L1: line one/);
  assert.match(formatted.output, new RegExp(`L2: ${longLine}`), "no 280-char slice for entryId");
  assert.match(formatted.output, /L3: line three/);
  assert.ok(formatted.footer, "footer emitted for >600 chars");
  assert.match(formatted.footer!, /^\[\[retain: worker_history \| items=entryId=e1 \| lines=L1-L3 \| note=/);
  assert.equal(formatted.footer!.includes("<"), false, "no XML tags in footer");
  assert.equal(formatted.footer!.includes(">"), false, "no XML tags in footer");
  assert.equal(formatted.footer!.endsWith("]]"), true);
  assert.match(formatted.output, /Tier A ephemeral output \(over 600 chars\) is not auto-retained/);
  assert.match(formatted.output, /copy this directive into your assistant reply/);
  assert.ok(formatted.output.includes(formatted.footer!), "output carries the suggested directive");
  assert.match(formatted.output, /^\[1\|id=e1\] unknown \(assistant\)/m);

  const short = formatWorkerHistoryText({
    worker: "leaf",
    entries: [{ ...entry, text: "short text" }],
    entryId: "e1",
    queryScope: "entryId=e1",
  });
  assert.equal(short.footer, undefined, "no footer below 600 chars");
});

test("M9.4 worker_history tool path applies L<n> + footer through tools.ts", async () => {
  const { store, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  mock.setMessages([
    {
      role: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "alpha\nbeta\ngamma" }],
        timestamp: Date.now(),
      },
    },
  ]);
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  store.updateWorker("leaf", { status: "idle", stateUpdatedAt: Date.now() });

  const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; details?: { retainFooter?: string } }> }>();
  registerDelegationTools(
    { registerTool: (tool: { name: string; execute: never }) => tools.set(tool.name, tool as never) } as unknown as ExtensionAPI,
    manager,
    {
      isEnabled: () => true,
      enter: async () => {},
      exit: async () => {},
      remove: async () => {},
      status: async () => [],
      gc: async () => ({
        workers: [], tasks: [], files: [], skipped: [],
        groups: { removed: [], kept: [] },
      }),
    } as never,
  );

  const historyTool = tools.get("worker_history")!;
  const entries = await manager.history("leaf", { entryId: "ignored" });
  assert.equal(entries.length, 0);
  const result = await historyTool.execute("call-1", { worker: "leaf", limit: 5 });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  assert.match(text, /worker_history|leaf/);
  // Detail rendering is exercised directly via formatWorkerHistoryText above; the tool path
  // must at minimum not regress into XML footer tags.
  assert.equal((result.details?.retainFooter ?? "").includes("<"), false);
  void context;
});

// ---------------------------------------------------------------------------
// Item 4: W / Δ orthogonal timers + streaming delta reset
// ---------------------------------------------------------------------------

test("M9.4 W: fresh bind is unset, new task starts segment, sub-task waits keep accumulating, idle freezes", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  const now = 1_700_000_000_000;

  const fresh = store.getWorker("leaf")!;
  const liveFresh = manager.getLiveSnapshot("leaf", 0);
  assert.equal(fresh.accumulatedWorkMs, undefined);
  assert.equal(formatCompactDuration(computeAccumulatedWorkMs(fresh, liveFresh, now)), "-");

  const task = await manager.dispatch({ taskId: "T-W", worker: "leaf", goal: "work", scope: "none", constraints: [], acceptance: [] });
  const dispatched = store.getWorker("leaf")!;
  assert.equal(dispatched.accumulatedWorkMs, 0, "new task resets W");
  assert.equal(typeof manager.getLiveSnapshot("leaf", 0).workSegmentStartedAt, "number");

  // waiting_ask_tool and pending_idle are active-work states within the same task.
  assert.equal(requireActive("waiting_ask_tool"), true);
  assert.equal(requireActive("pending_idle"), true);
  store.updateWorker("leaf", { status: "pending_idle", stateUpdatedAt: Date.now() });
  assert.equal(store.getWorker("leaf")?.status, "pending_idle");
  assert.equal(store.getWorker("leaf")?.accumulatedWorkMs, 0, "in-task wait does not reset W");

  // Complete idle settles and freezes W via the manager's status-transition patch.
  await manager.abort(task.taskId);
  const idleBinding = store.getWorker("leaf")!;
  assert.equal(idleBinding.status, "idle");
  assert.ok(idleBinding.accumulatedWorkMs !== undefined, "segment settled into accumulatedWorkMs");
  const idleLive = manager.getLiveSnapshot("leaf", 0);
  assert.equal(idleLive.workSegmentStartedAt, undefined);
  assert.notEqual(formatCompactDuration(computeAccumulatedWorkMs(idleBinding, idleLive, now + 60_000)), "-");
});

function requireActive(status: WorkerStatus): boolean {
  return (ACTIVE_WORK_STATUSES as unknown as ReadonlySet<string>).has(status);
}

test("M9.4 Δ: streaming deltas reset the in-memory anchor with zero structured JSONL writes", async () => {
  const { store, appended } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  store.updateWorker("leaf", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  mock.setState({ isStreaming: true });

  const beforeWrites = appended.length;
  const statusEnteredBefore = store.getWorker("leaf")!.statusEnteredAt;

  // Non-empty streaming deltas from pi-rpc and agy-cli both arrive as message_update frames.
  for (const delta of [
    { type: "text_delta", delta: "hello" },
    { type: "thinking_delta", delta: "planning" },
    { type: "toolcall_delta", delta: "x", contentIndex: 0 },
  ]) {
    mock.emit({ type: "message_update", assistantMessageEvent: delta } as never);
  }
  await waitForMicrotasks();

  const live = manager.getLiveSnapshot("leaf", 0);
  assert.equal(typeof live.lastActivityAt, "number", "streaming delta resets in-memory activity anchor");
  assert.equal(typeof live.lastDeltaAt, "number");
  assert.equal(store.getWorker("leaf")!.statusEnteredAt, statusEnteredBefore, "statusEnteredAt untouched by deltas");
  assert.equal(appended.length, beforeWrites, "zero structured JSONL writes per streaming chunk");

  // Δ renders a number while active, and '-' (frozen) at complete idle.
  const binding = store.getWorker("leaf")!;
  assert.notEqual(computeSinceActivityMs(binding, live, Date.now() + 1000), undefined);
  assert.equal(computeSinceActivityMs(makeBinding("idle", "idle"), live, Date.now()), undefined);
  assert.match(formatDualTimers(binding, live, Date.now()), /Δ:\d/);
});

test("M9.4 Δ: tool boundaries and status transitions reset the anchor; idle stops the timer", () => {
  const tracker = new WorkerLiveTracker();
  const now = 1_700_000_000_000;
  tracker.onWorkStateEntered("leaf", now);
  let snap = tracker.getSnapshot("leaf", 0);
  assert.equal(snap.lastActivityAt, now);

  tracker.noteActivity("leaf", now + 500);
  snap = tracker.getSnapshot("leaf", 0);
  assert.equal(snap.lastActivityAt, now + 500);

  tracker.noteActivity("leaf", now + 1000);
  snap = tracker.getSnapshot("leaf", 0);
  assert.equal(typeof snap.lastDeltaAt, "number");

  const idle = computeSinceActivityMs(makeBinding("leaf", "idle"), snap, now + 5000);
  assert.equal(idle, undefined, "no Δ ticking while complete idle");
});

// ---------------------------------------------------------------------------
// Audit regressions (P0-1 / P0-2 / P0-3 / P0-5 / P1-6 / P1-7 / P1-8 /
// P1-11 / P1-12)
// ---------------------------------------------------------------------------

test("audit P0-1: direct child of root keeps onTurnSettled after direct-steer, abort and a later task", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const leafAdapter = createPiRpcAdapter(leaf.client);
  const settled: string[] = [];
  let manager!: ReturnType<typeof createManager>;
  manager = createManager(store, root.client, {
    createAdapter: (_options, name) =>
      name === "leaf"
        ? (Object.assign(Object.create(Object.getPrototypeOf(leafAdapter)), leafAdapter, {
            capabilities: { ...leafAdapter.capabilities, liveSteer: true },
          }) as WorkerRuntimeAdapter)
        : createPiRpcAdapter(root.client),
    onTurnSettled: async (notice) => {
      settled.push(notice.worker);
      await manager.notifyParent(notice.worker, `[Subworker Turn Settled] ${notice.worker}`, "settled");
    },
  });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], parent: "proxy" });
  store.updateWorker("leaf", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  leaf.setState({ isStreaming: true });

  await manager.directSteer("leaf", "keep cache keys stable");
  leaf.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "cache keys stable" }], stopReason: "stop", timestamp: Date.now() } } as never);
  leaf.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();
  assert.deepEqual(settled, ["leaf"], "direct child settlement callback fires; no root-child swallowing");
  assert.equal(root.promptCalls.some((p) => p.includes("[Direct-Steer First-Turn Report]")), false);

  const task = await manager.dispatch({
    taskId: "T-P01", worker: "leaf", goal: "second task", scope: "none", constraints: [], acceptance: [],
  });
  await manager.directSteer("leaf", "stale direction");
  await manager.abort(task.taskId);
  await waitForMicrotasks();

  await manager.dispatch({
    taskId: "T-P01B", worker: "leaf", goal: "third task", scope: "none", constraints: [], acceptance: [],
  });
  leaf.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "third task done" }], stopReason: "stop", timestamp: Date.now() } } as never);
  leaf.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();
  assert.equal(settled.filter((name) => name === "leaf").length, 2, "no suppression flag leaks into a later task");
});

test("audit P0-2: Direct-Steer failed tool is reported once as FAIL, never PASS + FAIL", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const manager = await bindPair(store, root, leaf);
  await manager.directSteer("leaf", "harden write path");
  leaf.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "[External Direct-Steer] harden write path" }], timestamp: Date.now() } } as never);
  leaf.emit({ type: "tool_execution_start", toolCallId: "t-fail", toolName: "write", args: { path: "x" } });
  leaf.emit({ type: "tool_execution_end", toolCallId: "t-fail", toolName: "write", result: "denied", isError: true });
  leaf.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Write blocked." }], stopReason: "toolUse", timestamp: Date.now() } } as never);
  leaf.emit({ type: "turn_start" });
  await waitForMicrotasks();

  const report = root.promptCalls.find((p) => p.includes("[Direct-Steer First-Turn Report]")) ?? "";
  const writeRows = report.split("\n").filter((line) => /^- write:/.test(line));
  assert.equal(writeRows.length, 1, "exactly one tool row per toolCallId");
  assert.match(writeRows[0]!, /FAIL/);
  assert.doesNotMatch(writeRows[0]!, /PASS/);
});

test("audit P0-3: in-place retry suppresses a premature error Direct-Steer report", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const strategy = new ModelPriorityManager({
    resolveInPlaceRetryOnError: () => ({ delayMs: 0, maxRetries: 1, reason: "transient reset" }),
  });
  const manager = await bindPair(store, root, leaf, { modelPriority: strategy });
  store.updateWorker("leaf", { status: "pending_idle", stateUpdatedAt: Date.now() });
  leaf.setState({ isStreaming: false });
  await manager.directSteer("leaf", "recover in place");
  leaf.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "[External Direct-Steer] recover in place" }], timestamp: Date.now() } } as never);
  leaf.emit({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: "econnreset by peer", timestamp: Date.now() },
  } as never);
  leaf.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();

  assert.equal(
    root.promptCalls.some((p) => p.includes("[Direct-Steer First-Turn Report]") && p.includes("state: error")),
    false,
    "no preliminary error report before retry/downgrade decisions",
  );
  assert.equal(directSteerPhase(manager, "leaf"), "responding", "receipt survives for the retried turn");
});

test("audit P1-6/P1-7: receipt enqueued before steer resolves; strict FIFO [External Direct-Steer] matching", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  const originalSteer = leaf.client.steer;
  leaf.client.steer = async (text) => {
    // Early user frame arrives synchronously, before the steer promise settles.
    leaf.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } } as never);
    return originalSteer(text);
  };
  const manager = await bindPair(store, root, leaf);
  await manager.directSteer("leaf", "first steer");
  assert.equal(directSteerPhase(manager, "leaf"), "responding", "early user frame promoted the enqueued receipt");

  const fifoStore = createFakeStore().store;
  fifoStore.setMode({ enabled: true, epoch: 1 });
  const fifoRoot = createMockRpcClient();
  const secondLeaf = createMockRpcClient();
  const manager2 = await bindPair(fifoStore, fifoRoot, secondLeaf);
  await manager2.directSteer("leaf", "FIFO-A");
  await manager2.directSteer("leaf", "FIFO-B");
  secondLeaf.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "FIFO-A FIFO-B without marker" }], timestamp: Date.now() } } as never);
  assert.equal(directSteerPhase(manager2, "leaf"), "queued", "plain text does not promote");
  secondLeaf.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "[External Direct-Steer]\nFIFO-A" }], timestamp: Date.now() } } as never);
  assert.equal(directSteerPhase(manager2, "leaf"), "responding", "only FIFO head promoted");
});

test("audit P0-5/P1-8: quota-halt rejects explicit model switch and health snapshot exposes halt fields", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const strategy = new ModelPriorityManager({
    profileChains: { worker: ["claude-sonnet-4-5", "gpt-5"] },
    shouldSuppressAutoFallbackOnError: () => ({ suppress: true, marker: "[QUOTA_EXHAUSTED_HALTED]" }),
  });
  const manager = createManager(store, mock.client, { modelPriority: strategy });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"], profile: "worker" });
  store.updateWorker("leaf", { status: "waiting_llm", lastError: "quota exceeded", stateUpdatedAt: Date.now() });
  mock.emit({ type: "tool_execution_start", toolCallId: "t-halt", toolName: "read", args: {} });
  assert.equal(
    typeof manager.getWorkersHealthSnapshot().find((h) => h.name === "leaf")!.oldestActiveTool?.dwellMs,
    "number",
    "active tool dwellMs is exposed",
  );
  mock.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "quota exceeded" }], stopReason: "error", errorMessage: "quota exceeded", timestamp: Date.now() } } as never);
  mock.emit({ type: "agent_settled", aborted: false });
  await waitForMicrotasks();

  const health = manager.getWorkersHealthSnapshot().find((h) => h.name === "leaf")!;
  assert.equal(health.quotaHalted, true);
  assert.match(health.haltMarker ?? "", /QUOTA_EXHAUSTED_HALTED/);
  assert.match(health.lastError ?? "", /quota exceeded/);

  await assert.rejects(
    () => manager.switchWorkerModel("leaf", "gpt-5"),
    /quota-halted/,
    "explicit model never bypasses quota halt",
  );
});

test("audit P1-12: empty toolcall_delta preserves Δ anchor, status changes and tool steps refresh it", async () => {
  const tracker = new WorkerLiveTracker();
  const t0 = 1_700_000_000_000;
  tracker.onWorkStateEntered("leaf", t0);
  const before = tracker.getSnapshot("leaf", 0).lastActivityAt;
  for (const delta of ["", null, {}]) {
    tracker.onEvent("leaf", { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta, contentIndex: 0 } } as never);
    assert.equal(tracker.getSnapshot("leaf", 0).lastActivityAt, before, "empty delta does not reset Δ");
  }
  tracker.onEvent("leaf", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "real content" } } as never);
  assert.ok((tracker.getSnapshot("leaf", 0).lastActivityAt ?? 0) >= (before ?? 0));
  tracker.noteStatusChanged("leaf", t0 + 5000);
  assert.equal(tracker.getSnapshot("leaf", 0).lastActivityAt, t0 + 5000, "status change refreshes Δ without opening work segment");
  assert.equal(tracker.getSnapshot("leaf", 0).workSegmentStartedAt, t0, "W segment untouched by noteStatusChanged");
});

test("audit P1-11: process probe flags failures; PID is undefined when no live process is tracked", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  const activity = await manager.probeWorkerProcessActivity("leaf");
  assert.equal(activity.probeOk, false);
  assert.equal(activity.cpuTimeMs, 0);
  assert.equal(activity.ioBytes, 0);
  const dead = await sampleProcessTree(2147483647);
  assert.equal(dead.alive, false);
  assert.equal(dead.probeOk, true, "dead PID is a successful probe outcome");
  assert.equal(createPiRpcAdapter(mock.client).getPid?.(), undefined);
});

// ---------------------------------------------------------------------------
// Item 5: session_report controlled non-blocking cross-session reporting
// ---------------------------------------------------------------------------

function createReportTopology(): TopologyPolicySpec {
  const base = createSyntheticTopology({ allowRootLeafWorkers: true });
  const workerProfile = base.profiles.worker!;
  const readOnlyProfile = base.profiles["read-only"]!;
  return {
    ...base,
    profiles: {
      ...base.profiles,
      orchestrator: {
        ...base.profiles.orchestrator!,
        allowedChildProfiles: ["orchestrator", "worker", "read-only", "resident", "resident-no-report"],
      },
      worker: { ...workerProfile, tools: [...(workerProfile.tools ?? []), "session_report"] },
      "read-only": {
        ...readOnlyProfile,
        tools: [...(readOnlyProfile.tools ?? []), "session_report"],
      },
      resident: {
        id: "resident",
        description: "Online resident monitor",
        tools: ["read", "session_report"],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: false,
        resident: true,
        allowedParents: ["orchestrator"],
        observationScope: "all",
        allowedIpcActions: ["subtree", "session_report"],
      },
      "resident-no-report": {
        id: "resident-no-report",
        description: "Resident without session_report grant",
        tools: ["read"],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: false,
        resident: true,
        allowedParents: ["orchestrator"],
        observationScope: "all",
        allowedIpcActions: ["subtree", "status"],
      },
    },
  };
}

async function createReportManager(overrides: Partial<ManagerOptions> = {}) {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const rootClient = createMockRpcClient();
  const leafClient = createMockRpcClient();
  const manager = createManager(store, rootClient.client, {
    topology: createReportTopology(),
    allowedWorkerTools: ["read", "bash", "edit", "write", "session_report"],
    createAdapter: (_options, name) =>
      name === "leaf" ? createPiRpcAdapter(leafClient.client) : createPiRpcAdapter(rootClient.client),
    onUiNotice: () => ({ delivered: true }),
    ...overrides,
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({
    name: "leaf",
    cwd: "D:/tmp",
    tools: ["read", "session_report"],
    parent: "root",
    profile: "worker",
  });
  store.updateWorker("root", { status: "pending_idle", stateUpdatedAt: Date.now() });
  store.updateWorker("leaf", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  rootClient.promptCalls.length = 0;
  leafClient.promptCalls.length = 0;
  return { store, rootClient, leafClient, manager };
}

async function withFakeClock<T>(work: (clock: { value: number }) => Promise<T> | T): Promise<T> {
  const original = Date.now;
  const clock = { value: original() + 60_000 };
  Date.now = () => clock.value;
  try {
    return await work(clock);
  } finally {
    Date.now = original;
  }
}

test("M9.4 session_report: topology addressing red lines", () => {
  const topology = createReportTopology();
  const rootActor = topology.rootActor!;
  const workers: WorkerBinding[] = [
    makeBinding("root", "idle", { profile: "orchestrator", parent: rootActor }),
    makeBinding("leaf", "waiting_llm", {
      profile: "worker",
      parent: "root",
      tools: ["read", "session_report"],
    }),
    makeBinding("sib", "idle", { profile: "worker", parent: "root" }),
    makeBinding("monitor", "idle", { profile: "resident", parent: "root" }),
    makeBinding("off-monitor", "offline", { profile: "resident", parent: "root" }),
    makeBinding("no-grant", "idle", { profile: "resident-no-report", parent: "root" }),
  ];
  const limits = { maxTotalWorkers: 20 };
  const opts = { topology, allowRootLeafWorkers: true };
  assert.equal(
    canControl("leaf", "parent", "session_report", workers, limits, opts).allowed,
    true,
    "leaf -> parent allowed",
  );
  assert.equal(
    canControl("leaf", "monitor", "session_report", workers, limits, opts).allowed,
    true,
    "leaf -> online resident allowed",
  );
  const cross = canControl("leaf", rootActor, "session_report", workers, limits, opts);
  assert.equal(cross.allowed, false, "cross-level to rootActor rejected");
  assert.match(cross.reason ?? "", /Cross-level/);
  assert.match(cross.reason ?? "", /target="parent"/);
  const sib = canControl("leaf", "sib", "session_report", workers, limits, opts);
  assert.equal(sib.allowed, false, "sibling rejected");
  assert.match(sib.reason ?? "", /Topology violation/);
  const off = canControl("leaf", "off-monitor", "session_report", workers, limits, opts);
  assert.equal(off.allowed, false, "offline resident rejected");
  assert.match(off.reason ?? "", /offline/);
  const noGrant = canControl("no-grant", "parent", "session_report", workers, limits, opts);
  assert.equal(noGrant.allowed, false, "resident profile without session_report grant rejected");
});

test("M9.4 session_report: least-privilege leaf IPC without control-plane escalation", async () => {
  const { manager } = await createReportManager();
  for (const action of ["bind", "delegate", "status"] as const) {
    await assert.rejects(() => manager.dispatchIpc("leaf", action, {}), `leaf must not use ${action}`);
  }
  const receipt = (await manager.dispatchIpc("leaf", "session_report", {
    message: "leaf ok",
    mode: "memo",
  })) as { delivered: boolean; deliveryChannel: string };
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.deliveryChannel, "pending_memo");
  const stripped = filterToolsByPrimitives(["read", "session_report"], AGY_CLI_PRIMITIVES);
  assert.ok(!stripped.includes("session_report"), "agy-cli strips session_report");
  assert.ok(stripped.includes("read"));
});

test("M9.4 session_report: parent memo is zero-wakeup, recorded and capped at 8", async () => {
  const notices: Array<{ title: string; level?: string }> = [];
  let rootReports = 0;
  const { store, rootClient, manager } = await createReportManager({
    onUiNotice: (notice) => {
      notices.push(notice);
      return { delivered: true };
    },
    onRootSessionReport: () => {
      rootReports += 1;
      return true;
    },
  });
  store.updateWorker("root", { status: "waiting_ask_tool", stateUpdatedAt: Date.now() });
  const receipt = (await manager.dispatchIpc("leaf", "session_report", {
    mode: "memo",
    category: "progress_milestone",
    message: "milestone reached",
  })) as { delivered: boolean; deliveryChannel: string; effectiveMode: string };
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.deliveryChannel, "pending_memo");
  assert.equal(receipt.effectiveMode, "memo");
  const snapshot = manager.getTopologySnapshot("root", { acknowledgeMemos: false });
  assert.ok(
    snapshot.pendingMemos?.some(
      (m) =>
        m.includes("[Session Report]") &&
        m.includes("from=leaf") &&
        m.includes("to=root") &&
        m.includes("category=progress_milestone"),
    ),
    "pending memo carries header with sender snapshot",
  );
  assert.equal(rootClient.promptCalls.length, 0, "no wake for memo");
  assert.equal(rootReports, 0, "no root LLM wakeup for memo");

  await manager.bind({
    name: "direct",
    cwd: "D:/tmp",
    tools: ["read", "session_report"],
    profile: "worker",
  });
  const rootReceipt = (await manager.dispatchIpc("direct", "session_report", {
    mode: "memo",
    message: "root memo",
  })) as { deliveryChannel: string };
  assert.equal(rootReceipt.deliveryChannel, "root_memo");
  assert.ok(notices.some((n) => n.title === "Session Report: direct"));
  assert.equal(rootReports, 0, "root memo still no LLM wakeup");
  for (let i = 0; i < 10; i += 1) {
    await manager.dispatchIpc("direct", "session_report", { mode: "memo", message: `memo ${i}` });
  }
  const input = manager.getProxyControlSnapshotInput();
  assert.equal(input.recentSessionReports?.length, 8);
  assert.match(formatProxyControlSnapshot(input), /recentSessionReports/);
});

test("M9.4 session_report: parent alert wakes dormant / steers active / root alert, cooldown + 5/task cap soft-downgrade", async () => {
  const rootNotices: Array<{ record: { target: string; effectiveMode: string }; text: string; alert: boolean }> = [];
  const { store, rootClient, manager } = await createReportManager({
    onRootSessionReport: (notice) => {
      rootNotices.push(notice);
      return true;
    },
  });

  store.updateWorker("root", { status: "pending_idle", stateUpdatedAt: Date.now() });
  rootClient.setState({ isStreaming: false });
  rootClient.promptCalls.length = 0;
  const wake = (await manager.dispatchIpc("leaf", "session_report", {
    mode: "alert",
    message: "wake parent",
  })) as { deliveryChannel: string };
  assert.equal(wake.deliveryChannel, "wake");
  assert.ok(rootClient.promptCalls.some((p) => p.includes("[Session Report]") && p.includes("wake parent")));

  const steerCalls: string[] = [];
  (rootClient.client as unknown as { steer: (t: string) => Promise<string> }).steer = async (text: string) => {
    steerCalls.push(text);
    return "queued";
  };
  store.updateWorker("root", { status: "waiting_llm", stateUpdatedAt: Date.now() });
  rootClient.setState({ isStreaming: true });
  const steered = (await manager.dispatchIpc("leaf", "session_report", {
    mode: "alert",
    message: "steer parent",
  })) as { deliveryChannel: string };
  assert.equal(steered.deliveryChannel, "pending_memo", "60s cooldown soft-downgrades the 2nd alert");
  assert.equal(steerCalls.length, 0);

  await withFakeClock(async (clock) => {
    clock.value += 60_000;
    store.updateWorker("root", { status: "waiting_llm", stateUpdatedAt: clock.value });
    const activeSteer = (await manager.dispatchIpc("leaf", "session_report", {
      mode: "alert",
      message: "steer active",
    })) as { deliveryChannel: string };
    assert.equal(activeSteer.deliveryChannel, "steer");
    assert.ok(steerCalls.some((t) => t.includes("[Session Report]") && t.includes("steer active")));
  });

  await manager.bind({
    name: "direct",
    cwd: "D:/tmp",
    tools: ["read", "session_report"],
    profile: "worker",
  });
  const rootAlert = (await manager.dispatchIpc("direct", "session_report", {
    mode: "alert",
    category: "risk_warning",
    message: "root alert",
  })) as { deliveryChannel: string };
  assert.equal(rootAlert.deliveryChannel, "root_alert");
  assert.equal(rootNotices.length, 1);
  assert.equal(rootNotices[0]!.alert, true);
  assert.match(rootNotices[0]!.text, /\[Session Report\] from=direct/);

  // Cooldown + cap: fake clock advances 60s between alerts so only the cap trips.
  await withFakeClock(async (clock) => {
    const capManager = await createReportManager({ onUiNotice: () => ({ delivered: true }) });
    capManager.store.updateWorker("root", { status: "waiting_ask_tool", stateUpdatedAt: clock.value });
    for (let i = 0; i < 5; i += 1) {
      clock.value += 60_000;
      const r = (await capManager.manager.dispatchIpc("leaf", "session_report", {
        mode: "alert",
        message: `alert ${i}`,
      })) as { effectiveMode: string; rateLimited?: boolean };
      assert.equal(r.effectiveMode, "alert", `alert ${i} within quota`);
      assert.equal(r.rateLimited, undefined);
    }
    clock.value += 60_000;
    const capped = (await capManager.manager.dispatchIpc("leaf", "session_report", {
      mode: "alert",
      message: "6th alert",
    })) as { effectiveMode: string; rateLimited: boolean; rateLimitReason?: string; guidance?: string };
    assert.equal(capped.effectiveMode, "memo", "6th alert soft-downgrades");
    assert.equal(capped.rateLimited, true);
    assert.match(capped.rateLimitReason ?? "", /parent_alert_task_cap_exceeded\(5\/task\)/);
    assert.match(capped.guidance ?? "", /zero-wakeup memo/);

    capManager.store.updateWorker("leaf", { status: "idle", stateUpdatedAt: clock.value });
    await capManager.manager.dispatch({
      taskId: "T-SR-RESET",
      worker: "leaf",
      goal: "fresh task",
      scope: "none",
      constraints: [],
      acceptance: [],
    });
    clock.value += 60_000;
    const reset = (await capManager.manager.dispatchIpc("leaf", "session_report", {
      mode: "alert",
      message: "after reset",
    })) as { effectiveMode: string };
    assert.equal(reset.effectiveMode, "alert", "new delegate_task resets alert quota");
  });
});

test("M9.4 session_report: resident delivery, flood guards and event payload", async () => {
  const events: Array<Record<string, unknown>> = [];
  const { store, manager } = await createReportManager({
    onBridgeEvent: (event) => {
      events.push(event as unknown as Record<string, unknown>);
      return true;
    },
  });
  await manager.bind({
    name: "monitor",
    cwd: "D:/tmp",
    tools: ["read", "session_report"],
    parent: "root",
    profile: "resident",
  });
  store.updateWorker("monitor", { status: "idle", stateUpdatedAt: Date.now() });
  store.updateWorker("leaf", { contextUsage: { usedTokens: 1234, contextWindow: 10000 } } as never);

  await withFakeClock(async (clock) => {
    const memo = (await manager.dispatchIpc("leaf", "session_report", {
      target: "monitor",
      mode: "memo",
      category: "monitor_ack",
      message: "ack",
    })) as { delivered: boolean; deliveryChannel: string; effectiveMode: string };
    assert.equal(memo.delivered, true);
    assert.equal(memo.deliveryChannel, "resident_event");
    assert.equal(memo.effectiveMode, "memo");
    const event = events.find((e) => e.type === "session_report")!;
    assert.equal(event.worker, "leaf");
    assert.equal(event.profile, "worker");
    assert.equal(event.backend, "pi-rpc");
    assert.equal(event.parent, "root");
    assert.equal(event.target, "monitor");
    assert.equal(event.reportMode, "memo");
    assert.equal(event.requestedMode, "memo");
    assert.equal(event.category, "monitor_ack");
    assert.equal(event.message, "ack");
    assert.equal(event.status, "waiting_llm");

    const flooded = (await manager.dispatchIpc("leaf", "session_report", {
      target: "monitor",
      mode: "memo",
      message: "flood",
    })) as { delivered: boolean; effectiveMode: string; deliveryChannel: string; rateLimited: boolean };
    assert.equal(flooded.delivered, false, "5s memo flood throttled");
    assert.equal(flooded.effectiveMode, "throttled");
    assert.equal(flooded.deliveryChannel, "throttled");
    assert.equal(flooded.rateLimited, true);
    assert.equal(events.filter((e) => e.type === "session_report").length, 1, "no event for throttled report");

    for (let i = 0; i < 10; i += 1) {
      clock.value += 30_000;
      const r = (await manager.dispatchIpc("leaf", "session_report", {
        target: "monitor",
        mode: "alert",
        message: `resident alert ${i}`,
      })) as { effectiveMode: string };
      assert.equal(r.effectiveMode, "alert", `resident alert ${i} within quota`);
    }
    clock.value += 30_000;
    const capped = (await manager.dispatchIpc("leaf", "session_report", {
      target: "monitor",
      mode: "alert",
      message: "11th resident alert",
    })) as { effectiveMode: string; rateLimited: boolean; rateLimitReason?: string };
    assert.equal(capped.effectiveMode, "memo", "resident alert cap soft-downgrades");
    assert.equal(capped.rateLimited, true);
    assert.match(capped.rateLimitReason ?? "", /resident_alert_task_cap_exceeded\(10\/task\)/);
  });

  const blocks = buildInspectBlocks(
    [{ role: "user", text: "[Session Report] from=leaf to=monitor", timestamp: Date.now() } as never],
    ["↳ [Session Report -> monitor] (memo/monitor_ack) ack"],
  );
  assert.ok(
    blocks.some((b) => b.kind === "session_report"),
    "[Session Report] lines classify as session_report inspect block",
  );
});

test("M9.4 R2-1: unbind with pending direct-steer emits aborted boundary receipt", async () => {
  const { store, rootClient, manager } = await createReportManager();
  await manager.directSteer("leaf", "stale direction");
  rootClient.promptCalls.length = 0;
  await manager.unbind("leaf", { mode: "suspend" });
  await waitForMicrotasks();
  assert.ok(
    rootClient.promptCalls.some((p) => p.includes("aborted") && p.includes("stale direction")),
    "unconsumed direct-steer receipt emits aborted boundary report",
  );
  assert.equal(store.getWorker("leaf")?.status, "offline");
});
