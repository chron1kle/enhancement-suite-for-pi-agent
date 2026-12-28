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
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { registerDelegationTools } from "../src/tools.ts";
import { createPiRpcAdapter, type RpcClientLike, type WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

function emitAssistantTurn(mock: MockClient, timestamp: number, text: string): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: "stop",
    },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false } as never);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function attachTrackers(
  mock: MockClient,
  options: {
    backend?: "pi-rpc" | "agy-cli";
    liveSteer?: boolean;
    steerCalls?: string[];
    abortCalls?: number[];
    switchSessionCalls?: string[];
    onSwitchSession?: (sessionPath: string) => Promise<{ cancelled: boolean }>;
  } = {},
): WorkerRuntimeAdapter {
  if (options.onSwitchSession || options.switchSessionCalls) {
    mock.client.switchSession = async (sessionPath: string) => {
      options.switchSessionCalls?.push(sessionPath);
      if (options.onSwitchSession) return options.onSwitchSession(sessionPath);
      return { cancelled: false };
    };
  }
  const base = createPiRpcAdapter(mock.client);
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    backend: options.backend ?? "pi-rpc",
    capabilities: {
      ...base.capabilities,
      liveSteer: options.liveSteer ?? (options.backend !== "agy-cli"),
    },
    steer: async (message: string) => {
      options.steerCalls?.push(message);
      return base.steer(message);
    },
    abort: async () => {
      options.abortCalls?.push(Date.now());
      return base.abort();
    },
  }) as WorkerRuntimeAdapter;
}

test("PiRpcAdapter.switchSession delegates to RpcClient and rejects cleanly when unsupported", async () => {
  const calls: string[] = [];
  const withSwitch = createMockRpcClient();
  withSwitch.client.switchSession = async (path: string) => {
    calls.push(path);
    return { cancelled: false };
  };
  const adapter1 = createPiRpcAdapter(withSwitch.client);
  assert.deepEqual(await adapter1.switchSession!("D:/tmp/s1.jsonl"), { cancelled: false });
  assert.deepEqual(calls, ["D:/tmp/s1.jsonl"]);

  const withoutSwitch = createMockRpcClient();
  const adapter2 = createPiRpcAdapter(withoutSwitch.client);
  await assert.rejects(() => adapter2.switchSession!("D:/tmp/s2.jsonl"), /does not support switchSession/);
});

test("In-flight supervision executes zero periodic check-in wakeups or lease expiries and wakes parent strictly on terminal events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m7-zero-wakeup-"));
  let manager: WorkerManager | undefined;
  const realSetTimeout = globalThis.setTimeout;
  try {
    const ledgerPath = join(dir, "ledger.jsonl");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerPath);
    store.setMode({ enabled: true, epoch: 1 });
    const root = createMockRpcClient();
    const worker = createMockRpcClient();
    const abortCalls: number[] = [];
    const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];
    const settledNotices: TurnSettledNotice[] = [];

    manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read", "bash"],
      allowedWorkerTools: ["read", "bash"],
      allowRootLeafWorkers: true,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      createAdapter: (_opts, name) =>
        name === "worker"
          ? attachTrackers(worker, { abortCalls })
          : createPiRpcAdapter(root.client),
      onParentNotice: async (parent, text, kind) => {
        parentNotices.push({ parent, text, kind });
        await manager!.injectToWorker(parent, text);
      },
      onTurnSettled: async (notice) => {
        settledNotices.push(notice);
        await manager!.notifyParent(
          notice.worker,
          `[Subworker Turn Settled] ${notice.worker} #${notice.taskId ?? ""} ${notice.taskStatus}: ${notice.text}`,
          "settled",
        );
      },
    });
    await manager.bind({ name: "root", cwd: dir, tools: ["read"], profile: "orchestrator" });
    await manager.bind({ name: "worker", cwd: dir, tools: ["read", "bash"], parent: "root" });

    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    await manager.dispatch({
      taskId: "T-ROOT-WAIT",
      worker: "root",
      goal: "Supervise child without periodic wakeups",
      acceptance: ["done"],
      replyTo: "proxy",
    });

    worker.setState({ isStreaming: true });
    await manager.dispatch({
      taskId: "T-LONG-CHILD",
      worker: "worker",
      goal: "Long silent running task",
      acceptance: ["done"],
      replyTo: "root",
    });
    emitAssistantTurn(root, 900, "Waiting on worker.");
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    assert.equal(store.getWorker("root")?.status, "pending_idle");
    root.promptCalls.length = 0;

    // Advance virtual clock across 8m + 2h+ with zero status/steer calls:
    // neither check-ins nor lease expiries must occur.
    t.mock.timers.tick(480_000);
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    t.mock.timers.tick(7_200_000);
    await new Promise((resolve) => realSetTimeout(resolve, 20));

    assert.equal(parentNotices.length, 0, "in-flight parent must receive zero periodic wakeups");
    assert.equal(root.promptCalls.length, 0, "pending_idle parent must stay dormant until terminal event");
    assert.equal(abortCalls.length, 0, "worker must not be auto-aborted by any lease expiry");
    assert.equal(store.getTask("T-LONG-CHILD")?.status, "RUNNING");
    assert.equal("leaseExpiresAt" in (store.getTask("T-LONG-CHILD") ?? {}), false);

    // Terminal settlement wakes the parent orchestrator once.
    worker.setState({ isStreaming: false });
    emitAssistantTurn(worker, Date.now() + 1_000, "Long task completed cleanly.");
    await new Promise((resolve) => realSetTimeout(resolve, 30));

    assert.equal(store.getTask("T-LONG-CHILD")?.status, "SETTLED");
    assert.equal(parentNotices.length, 1);
    assert.equal(parentNotices[0]!.kind, "settled");
    assert.equal(root.promptCalls.length, 1);
    assert.match(root.promptCalls[0]!, /\[Subworker Turn Settled\] worker #T-LONG-CHILD SETTLED/);

    const ledgerLines = readFileSync(ledgerPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { event: string });
    assert.equal(ledgerLines.some((e) => e.event === "task_checkin"), false);
    assert.equal(ledgerLines.some((e) => e.event === "task_lease_expired"), false);
  } finally {
    t.mock.timers.reset();
    await manager?.stopAll();
    manager?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 4 Path 1: directSteer immediately wakes dormant pending_idle worker & ancestor orchestrator via prompt without premature settlement", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const sub = createMockRpcClient();
  const leaf = createMockRpcClient();
  const steers = { sub: [] as string[], leaf: [] as string[] };
  const notices: TurnSettledNotice[] = [];

  const manager = createManager(store, root.client, {
    allowedWorkerTools: ["read", "bg_run"],
    defaultTools: ["read", "bg_run"],
    createAdapter: (_opts, name) => {
      if (name === "leaf") return attachTrackers(leaf, { steerCalls: steers.leaf });
      if (name === "sub") return attachTrackers(sub, { steerCalls: steers.sub });
      return createPiRpcAdapter(root.client);
    },
    onTurnSettled: (n) => void notices.push(n),
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "sub", cwd: "D:/tmp", tools: ["read"], parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read", "bg_run"], parent: "sub" });

  // Dispatch to sub and leaf (async), leaf starts a bg_run job and settles to pending_idle; sub also settles to pending_idle.
  await manager.dispatch({ taskId: "T-SUB", worker: "sub", goal: "Coordinate", acceptance: ["done"], replyTo: "root" });
  await manager.dispatch({ taskId: "T-LEAF", worker: "leaf", goal: "Run bg", acceptance: ["done"], replyTo: "sub" });

  leaf.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg",
    toolName: "bg_run",
    result: { details: { activeJobs: [{ id: "bg-1", status: "running", command: "sleep 10" }] } },
    isError: false,
  } as never);
  emitAssistantTurn(leaf, 1_000, "Started background job.");
  emitAssistantTurn(sub, 1_100, "Delegated leaf; waiting.");
  await waitForMicrotasks();

  assert.equal(store.getWorker("leaf")?.status, "pending_idle");
  assert.equal(store.getWorker("sub")?.status, "pending_idle");
  assert.equal(notices.filter((n) => n.worker === "sub").length, 0);
  const leafInitialNotices = notices.filter((n) => n.worker === "leaf").length;
  leaf.promptCalls.length = 0;
  sub.promptCalls.length = 0;

  // Direct-steer leaf while both leaf and sub are dormant pending_idle & !isStreaming.
  const ds = await manager.directSteer("leaf", "Switch verification flags");
  assert.equal(ds.delivered, true);
  assert.deepEqual(steers.leaf, [], "pending_idle wake-up must use prompt(), not steer()");
  assert.deepEqual(steers.sub, [], "pending_idle ancestor orchestrator must wake via prompt(), not steer()");
  assert.equal(leaf.promptCalls.length, 1);
  assert.match(leaf.promptCalls[0]!, /\[External Direct-Steer\]\nSwitch verification flags/);
  // Ancestor memo is deferred to the first-turn report and merged into settlement; it is NOT pushed on dispatch.
  assert.equal(sub.promptCalls.length, 0, "ancestor memo deferred until first-turn report");
  const dsTopology = manager.getTopologySnapshot("leaf");
  assert.ok(
    dsTopology.nodes.some((n) => n.name === "leaf" && n.directSteerPhase === "queued"),
    "passive topology surfaces the queued direct-steer receipt",
  );
  assert.equal(store.getTask("T-LEAF")?.status, "RUNNING");
  assert.equal(store.getWorker("leaf")?.status, "waiting_llm");
  assert.equal(store.getTask("T-SUB")?.status, "RUNNING");
  assert.equal(store.getWorker("sub")?.status, "pending_idle", "ancestor not woken until the merged report");

  // Woken turn finishes while bg_run job & child are STILL active -> silently returns to pending_idle!
  // The first assistant turn_end with no second turn_start triggers the merged boundary fallback:
  // the ancestor receives ONE [Direct-Steer First-Turn Report] instead of a separate memo + settlement.
  emitAssistantTurn(leaf, 2_000, "Adjusted flags while bg job still runs.");
  await waitForMicrotasks();
  assert.equal(sub.promptCalls.length, 1, "ancestor receives the merged first-turn report");
  assert.match(sub.promptCalls[0]!, /\[Direct-Steer First-Turn Report\]/);
  assert.match(sub.promptCalls[0]!, /Switch verification flags/);
  assert.match(sub.promptCalls[0]!, /state: settled_in_first_turn/);
  assert.match(sub.promptCalls[0]!, /do NOT re-send a redundant duplicate task_steer/);
  emitAssistantTurn(sub, 2_100, "Acknowledged adjustment; waiting on leaf.");
  await waitForMicrotasks();

  assert.equal(store.getWorker("leaf")?.status, "pending_idle");
  assert.equal(store.getTask("T-LEAF")?.status, "RUNNING");
  assert.equal(
    notices.filter((n) => n.worker === "leaf").length,
    leafInitialNotices,
    "woken pending_idle leaf returning to pending_idle must not emit a premature SETTLED notice",
  );
  assert.equal(store.getWorker("sub")?.status, "pending_idle");
  assert.equal(store.getTask("T-SUB")?.status, "RUNNING");
  assert.equal(notices.filter((n) => n.worker === "sub").length, 0);

  // Now bg_run finishes and leaf settles cleanly -> leaf and sub converge to true idle / SETTLED.
  leaf.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg-done",
    toolName: "bg_status",
    result: { details: { activeJobs: [] } },
    isError: false,
  } as never);
  emitAssistantTurn(leaf, 3_000, "Leaf completely finished.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("leaf")?.status, "idle");
  assert.equal(store.getTask("T-LEAF")?.status, "SETTLED");
  assert.equal(store.getWorker("sub")?.status, "idle");
  assert.equal(store.getTask("T-SUB")?.status, "SETTLED");
});

test("Arch A: directSteer on live child immediately wakes pending_idle parent orchestrator with [Direct-Steer Memo] without killing child", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const orch = createMockRpcClient();
  const child = createMockRpcClient();
  const childSteers: string[] = [];
  const childAborts: number[] = [];

  const manager = createManager(store, root.client, {
    allowedWorkerTools: ["read", "ask_user"],
    defaultTools: ["read", "ask_user"],
    createAdapter: (_opts, name) => {
      if (name === "orch") return attachTrackers(orch);
      if (name === "child") return attachTrackers(child, { steerCalls: childSteers, abortCalls: childAborts });
      return createPiRpcAdapter(root.client);
    },
    onTurnSettled: async (notice) => {
      await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker} #${notice.taskId ?? ""}: ${notice.text}`,
        "settled",
      );
    },
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
  await manager.bind({ name: "orch", cwd: "D:/tmp", tools: ["read"], parent: "root", profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", tools: ["read", "ask_user"], parent: "orch" });

  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "Coordinate child", acceptance: ["done"], replyTo: "root" });
  await manager.dispatchIpc("orch", "delegate", {
    worker: "child",
    taskId: "T-CHILD-LIVE",
    goal: "Run long child task",
    acceptance: ["done"],
  });
  emitAssistantTurn(orch, 900, "Waiting on child.");
  await waitForMicrotasks();
  assert.equal(store.getWorker("orch")?.status, "pending_idle");
  orch.promptCalls.length = 0;

  child.setState({ isStreaming: true });
  store.updateWorker("child", { status: "running_tool", stateUpdatedAt: Date.now() });

  const ds = await manager.directSteer("child", "Pivot verification flags");
  assert.equal(ds.delivered, true);
  assert.equal(childAborts.length, 0, "directSteer must not abort downstream child");
  assert.match(childSteers.at(-1) ?? "", /\[External Direct-Steer\]\nPivot verification flags/);
  // The ancestor memo is deferred to the first-turn report; the pending_idle parent is NOT woken on dispatch.
  assert.equal(store.getWorker("orch")?.status, "pending_idle");
  assert.equal(orch.promptCalls.length, 0);
  const childTopology = manager.getTopologySnapshot("child");
  assert.ok(
    childTopology.nodes.some((n) => n.name === "child" && n.directSteerPhase === "queued"),
    "passive topology reports the queued direct-steer",
  );

  // Child's first assistant turn settles without a second turn_start -> merged boundary fallback
  // delivers ONE [Direct-Steer First-Turn Report] to the parent and wakes it via prompt.
  emitAssistantTurn(child, 1_500, "Child finished with pivoted flags.");
  await waitForMicrotasks();
  assert.equal(store.getTask("T-CHILD-LIVE")?.status, "SETTLED");
  assert.equal(orch.promptCalls.length, 1);
  assert.match(orch.promptCalls[0]!, /\[Direct-Steer First-Turn Report\]/);
  assert.match(orch.promptCalls[0]!, /Pivot verification flags/);
});

test("Module 6: background pi-rpc sub-agent runs real prune-cli.ts + switchSession in idle window (not mid-turn)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m62-prune-real-"));
  try {
    const ledgerPath = join(dir, "ledger.jsonl");
    const fakePi = { appendEntry: () => {} } as never;
    const store = new DelegationStateStore(fakePi, ledgerPath);
    store.setMode({ enabled: true, epoch: 1 });

    // Build a real session JSONL file with a side branch + folded entries + active self-context-fold.
    const sm = SessionManager.create(dir, dir);
    const rootMsg = sm.appendMessage({ role: "user", content: "Initial task prompt", timestamp: 1_000 });
    sm.branch(rootMsg);
    sm.appendMessage({ role: "user", content: "Abandoned side branch", timestamp: 1_100 });
    sm.branch(rootMsg);
    const foldStart = sm.appendMessage({ role: "user", content: "Folded noisy log start", timestamp: 1_200 });
    const foldEnd = sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Folded noisy log end" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 1_300,
    });
    const foldData = {
      version: 1,
      batchId: "batch-real-1",
      createdAt: new Date(1_400).toISOString(),
      ranges: [
        {
          startId: foldStart,
          endId: foldEnd,
          summary: "Baked summary of noisy logs",
          originalEntryCount: 2,
          originalTokens: 50_000,
          summaryTokens: 1_000,
        },
      ],
    };
    sm.appendCustomEntry("self-context-fold", foldData);
    sm.appendMessage({ role: "user", content: "Final turn user", timestamp: 1_500 });
    const sessionFile = sm.getSessionFile()!;
    const beforeLines = readFileSync(sessionFile, "utf8").trim().split(/\r?\n/);

    const root = createMockRpcClient();
    const worker = createMockRpcClient();
    worker.setState({ sessionFile });
    const switchCalls: string[] = [];
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: (_opts, name) =>
        name === "w1"
          ? attachTrackers(worker, {
              switchSessionCalls: switchCalls,
              onSwitchSession: async (filePath) => {
                const reloaded = readFileSync(filePath, "utf8")
                  .trim()
                  .split(/\r?\n/)
                  .map((l) => JSON.parse(l) as { type?: string; message?: unknown })
                  .filter((e) => e.type === "message" && e.message)
                  .map((e) => e.message);
                worker.setMessages(reloaded);
                return { cancelled: false };
              },
            })
          : createPiRpcAdapter(root.client),
    });

    await manager.bind({ name: "w1", cwd: dir, tools: ["read"], sessionFile });
    await manager.dispatch({ taskId: "T-PRUNE", worker: "w1", goal: "Compact", acceptance: ["done"], replyTo: "proxy" });

    worker.setState({ isStreaming: true });
    worker.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "working" }],
        usage: { input: 90_000, output: 1_000 },
        timestamp: 2_000,
        stopReason: "toolUse",
      },
    } as never);
    worker.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: foldData },
    } as never);
    await waitForMicrotasks();

    assert.equal(switchCalls.length, 0, "physical prune must not execute mid-turn while streaming");

    // Settle turn into idle window -> prune-cli.ts + switchSession must execute.
    worker.setState({ isStreaming: false });
    emitAssistantTurn(worker, 2_500, "Done after self-compact.");

    // Real prune subprocess startup can be slow under full-suite parallel load; the
    // subprocess itself has a 60s budget, so keep this wait bounded but less tight.
    await waitUntil(() => switchCalls.length === 1, 30_000);
    assert.equal(switchCalls[0], sessionFile);
    const afterText = readFileSync(sessionFile, "utf8");
    const afterLines = afterText.trim().split(/\r?\n/);
    assert.ok(afterLines.length < beforeLines.length, "prune-cli.ts should reduce session lines on disk");
    assert.match(afterText, /Baked summary of noisy logs/);
    assert.equal(afterText.includes("Abandoned side branch"), false);
    assert.equal(afterText.includes("Folded noisy log start"), false);

    // Unfold after physical bake must not restore stale fold savings (foldSavingsByWorker was cleared).
    const usageAfterPrune = store.getWorker("w1")?.contextUsage?.usedTokens ?? 0;
    worker.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-unfold", data: { target: "all" } },
    } as never);
    await waitForMicrotasks();
    assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, usageAfterPrune);

    const liveLines = manager.getLiveSnapshot("w1", 20).lines.join("\n");
    assert.match(liveLines, /physical-prune: compacted session & reloaded/);
    await waitUntil(() => {
      try {
        return readFileSync(ledgerPath, "utf8").includes("worker_physical_prune");
      } catch {
        return false;
      }
    }, 5_000);
    const ledger = readFileSync(ledgerPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(ledger.some((e) => e.event === "worker_physical_prune" && e.worker === "w1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 6: physical prune mutex serializes dispatch / steer / answerAsk / directSteer / setWorkerModel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m62-mutex-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hi", timestamp: 1_000 });
    const sessionFile = sm.getSessionFile()!;

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const root = createMockRpcClient();
    const worker = createMockRpcClient();
    worker.setState({ sessionFile });
    const switchCalls: string[] = [];
    const order: string[] = [];
    let releasePrune!: () => void;
    let pruneStarted!: () => void;
    const pruneStartedPromise = new Promise<void>((r) => {
      pruneStarted = r;
    });

    const manager = createManager(store, root.client, {
      createAdapter: (_opts, name) => {
        if (name !== "w1") return createPiRpcAdapter(root.client);
        const adapter = attachTrackers(worker, {
          switchSessionCalls: switchCalls,
          onSwitchSession: async (file) => {
            order.push(`switchSession:${file}`);
            return { cancelled: false };
          },
        });
        const origPrompt = adapter.prompt.bind(adapter);
        adapter.prompt = async (msg) => {
          order.push(`prompt:${msg.slice(0, 20)}`);
          return origPrompt(msg);
        };
        const origSetModel = adapter.setModel!.bind(adapter);
        adapter.setModel = async (p, id) => {
          order.push(`setModel:${p}/${id}`);
          return origSetModel(p, id);
        };
        return adapter;
      },
      physicalPruneRunner: async () => {
        order.push("prune-start");
        pruneStarted();
        await new Promise<void>((resolve) => {
          releasePrune = resolve;
        });
        order.push("prune-end");
        return { ok: true, prunedEntries: 3 };
      },
    });

    await manager.bind({ name: "w1", cwd: dir, tools: ["read"], sessionFile });
    await manager.dispatch({ taskId: "T-MUTEX", worker: "w1", goal: "Task 1", acceptance: ["done"], replyTo: "proxy" });
    order.length = 0;

    worker.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "self-context-fold",
        data: { batchId: "b1", ranges: [{ originalTokens: 1000, summaryTokens: 100 }] },
      },
    } as never);
    worker.setState({ isStreaming: false });
    emitAssistantTurn(worker, 2_000, "Turn 1 done.");
    await pruneStartedPromise;

    // Start dispatch AND setWorkerModel while prune is paused in-flight.
    const nextDispatch = manager.dispatch({
      taskId: "T-NEXT",
      worker: "w1",
      goal: "Task 2",
      acceptance: ["done"],
      replyTo: "proxy",
    });
    const modelChange = manager.setWorkerModel("w1", {
      model: "example-provider/beta-routed",
    });
    await waitForMicrotasks();

    // Neither prompt nor setModel may run before prune + switchSession finishes!
    assert.deepEqual(order, ["prune-start"]);
    releasePrune();
    await Promise.all([nextDispatch, modelChange]);

    const switchIdx = order.findIndex((x) => x.startsWith("switchSession:"));
    const promptIdx = order.findIndex((x) => x.startsWith("prompt:"));
    const modelIdx = order.findIndex((x) => x.startsWith("setModel:"));
    assert.ok(switchIdx > order.indexOf("prune-end"));
    assert.ok(promptIdx > switchIdx, `prompt must wait for switchSession (${order.join(" -> ")})`);
    assert.ok(modelIdx > switchIdx, `setWorkerModel must wait for switchSession (${order.join(" -> ")})`);

    // Also verify steer(), answerAsk(), and directSteer() (pending_idle prompt path) wait for physical prune mutex.
    order.length = 0;
    let releasePrune2!: () => void;
    let pruneStarted2!: () => void;
    const pruneStartedPromise2 = new Promise<void>((r) => {
      pruneStarted2 = r;
    });
    const manager2Store = createFakeStore();
    manager2Store.store.setMode({ enabled: true, epoch: 1 });
    const w2 = createMockRpcClient();
    w2.setState({ sessionFile });
    const root2 = createMockRpcClient();
    const order2: string[] = [];
    const manager2 = createManager(manager2Store.store, root2.client, {
      allowedWorkerTools: ["read", "bg_run", "ask_user"],
      defaultTools: ["read", "bg_run", "ask_user"],
      createAdapter: (_opts, name) => {
        if (name !== "w2") return createPiRpcAdapter(root2.client);
        const adapter = attachTrackers(w2, {
          switchSessionCalls: [],
          onSwitchSession: async () => {
            order2.push("switchSession");
            return { cancelled: false };
          },
        });
        const origPrompt = adapter.prompt.bind(adapter);
        adapter.prompt = async (msg) => {
          order2.push(`prompt:${msg.slice(0, 18)}`);
          return origPrompt(msg);
        };
        const origRespond = adapter.respondToUi.bind(adapter);
        adapter.respondToUi = async (reqId, payload) => {
          order2.push(`respondToUi:${reqId}`);
          return origRespond(reqId, payload);
        };
        return adapter;
      },
      physicalPruneRunner: async () => {
        order2.push("prune-start");
        pruneStarted2();
        await new Promise<void>((resolve) => {
          releasePrune2 = resolve;
        });
        order2.push("prune-end");
        return { ok: true, prunedEntries: 2 };
      },
    });
    await manager2.bind({ name: "w2", cwd: dir, tools: ["read", "bg_run", "ask_user"], sessionFile });
    await manager2.dispatch({ taskId: "T-M2", worker: "w2", goal: "Mutex 2", acceptance: ["done"], replyTo: "proxy" });
    order2.length = 0;

    w2.emit({
      type: "tool_execution_end",
      toolCallId: "tc-bg",
      toolName: "bg_run",
      result: { details: { activeJobs: [{ id: "bg-m2", status: "running", command: "sleep 1" }] } },
      isError: false,
    } as never);
    w2.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b2", ranges: [] } },
    } as never);
    w2.setState({ isStreaming: false });
    emitAssistantTurn(w2, 2_000, "Entering pending_idle.");
    await pruneStartedPromise2;

    const dsWake = manager2.directSteer("w2", "wake after prune");
    const steerCall = manager2.steer("T-M2", "steer after prune");
    await waitForMicrotasks();
    assert.deepEqual(order2, ["prune-start"], "directSteer and steer must wait for in-flight physical prune");
    releasePrune2();
    await Promise.all([dsWake, steerCall]);
    const sw2 = order2.indexOf("switchSession");
    const firstPrompt2 = order2.findIndex((x) => x.startsWith("prompt:"));
    assert.ok(sw2 > order2.indexOf("prune-end"));
    assert.ok(firstPrompt2 > sw2, `directSteer/steer prompt must wait for switchSession (${order2.join(" -> ")})`);

    // Verify answerAsk also awaits pending physical prune.
    order2.length = 0;
    let releasePrune3!: () => void;
    let pruneStarted3!: () => void;
    const pruneStartedPromise3 = new Promise<void>((r) => {
      pruneStarted3 = r;
    });
    const manager3Store = createFakeStore();
    manager3Store.store.setMode({ enabled: true, epoch: 1 });
    const w3 = createMockRpcClient();
    w3.setState({ sessionFile });
    const root3 = createMockRpcClient();
    const order3: string[] = [];
    const manager3 = createManager(manager3Store.store, root3.client, {
      allowedWorkerTools: ["read", "ask_user"],
      defaultTools: ["read", "ask_user"],
      createAdapter: (_opts, name) => {
        if (name !== "w3") return createPiRpcAdapter(root3.client);
        const adapter = attachTrackers(w3, {
          switchSessionCalls: [],
          onSwitchSession: async () => {
            order3.push("switchSession");
            return { cancelled: false };
          },
        });
        const origRespond = adapter.respondToUi.bind(adapter);
        adapter.respondToUi = async (reqId, payload) => {
          order3.push(`respondToUi:${reqId}`);
          return origRespond(reqId, payload);
        };
        return adapter;
      },
      physicalPruneRunner: async () => {
        order3.push("prune-start");
        pruneStarted3();
        await new Promise<void>((resolve) => {
          releasePrune3 = resolve;
        });
        order3.push("prune-end");
        return { ok: true, prunedEntries: 1 };
      },
    });
    await manager3.bind({ name: "w3", cwd: dir, tools: ["read", "ask_user"], sessionFile });
    await manager3.dispatch({ taskId: "T-M3", worker: "w3", goal: "Mutex 3", acceptance: ["done"], replyTo: "proxy" });
    w3.emit({ type: "entry_appended", entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b3", ranges: [] } } } as never);
    w3.setState({ isStreaming: false });
    emitAssistantTurn(w3, 2_000, "Done");
    await pruneStartedPromise3;
    w3.emit({ type: "extension_ui_request", method: "input", id: "ASK-M3", title: "Wait?" } as never);
    const ansCall = manager3.answerAsk("w3", { answer: "yes", requestId: "ASK-M3" });
    await waitForMicrotasks();
    assert.deepEqual(order3, ["prune-start"], "answerAsk must wait for in-flight physical prune");
    releasePrune3();
    await ansCall;
    assert.ok(order3.indexOf("respondToUi:ASK-M3") > order3.indexOf("switchSession"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Module 6: excludes agy-cli & foreground proxy and handles missing/failing prune-cli gracefully", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m62-fallback-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hi", timestamp: 1_000 });
    const sessionFile = sm.getSessionFile()!;

    // 1. agy-cli & proxy exclusion
    const ledger1 = join(dir, "ledger1.jsonl");
    const store1 = new DelegationStateStore({ appendEntry: () => {} } as never, ledger1);
    store1.setMode({ enabled: true, epoch: 1 });
    const root1 = createMockRpcClient();
    const agy = createMockRpcClient();
    agy.setState({ sessionFile });
    const runnerCalls: string[] = [];
    const agySwitches: string[] = [];
    const manager1 = new WorkerManager(store1, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: (_opts, name) =>
        name === "agy-w"
          ? attachTrackers(agy, { backend: "agy-cli", switchSessionCalls: agySwitches })
          : createPiRpcAdapter(root1.client),
      physicalPruneRunner: async (file, worker) => {
        runnerCalls.push(`${worker}:${file}`);
        return { ok: true, prunedEntries: 1 };
      },
    });
    await manager1.bind({ name: "agy-w", cwd: dir, tools: ["read"], backend: "agy-cli", sessionFile });
    await manager1.dispatch({ taskId: "T-AGY", worker: "agy-w", goal: "Agy run", acceptance: ["done"], replyTo: "proxy" });
    agy.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b", ranges: [] } },
    } as never);
    // Direct event on "proxy" must also be ignored cleanly.
    (manager1 as unknown as { handleAppendedEntry: (w: string, e: Record<string, unknown>) => void }).handleAppendedEntry(
      "proxy",
      { entry: { customType: "self-context-fold", data: { batchId: "p", ranges: [] } } },
    );
    emitAssistantTurn(agy, 1_500, "Agy settled.");
    await waitForMicrotasks();
    assert.deepEqual(runnerCalls, [], "agy-cli and foreground proxy must never trigger physical prune");
    assert.deepEqual(agySwitches, []);

    // 2. Missing prune-cli.ts emits graceful warning + ledger skip without failing worker task
    const ledger2 = join(dir, "ledger2.jsonl");
    const store2 = new DelegationStateStore({ appendEntry: () => {} } as never, ledger2);
    store2.setMode({ enabled: true, epoch: 1 });
    const missingSwitches: string[] = [];
    const wMissing = createMockRpcClient();
    wMissing.setState({ sessionFile });
    const manager2 = new WorkerManager(store2, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      pruneCliPath: join(dir, "does-not-exist-prune-cli.ts"),
      createAdapter: () => attachTrackers(wMissing, { switchSessionCalls: missingSwitches }),
    });
    await manager2.bind({ name: "w-miss", cwd: dir, tools: ["read"], sessionFile });
    await manager2.dispatch({ taskId: "T-MISS", worker: "w-miss", goal: "Missing cli", acceptance: ["done"], replyTo: "proxy" });
    wMissing.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b2", ranges: [] } },
    } as never);
    emitAssistantTurn(wMissing, 2_000, "Still settled.");
    await waitUntil(() =>
      manager2.getLiveSnapshot("w-miss", 20).lines.some((l) => l.includes("physical prune skipped")),
    );
    assert.equal(store2.getTask("T-MISS")?.status, "SETTLED");
    assert.equal(store2.getWorker("w-miss")?.status, "idle");
    assert.equal(missingSwitches.length, 0);
    await waitUntil(() => {
      try {
        return readFileSync(ledger2, "utf8").includes("worker_physical_prune_skipped");
      } catch {
        return false;
      }
    }, 5_000);
    const ledger2Entries = readFileSync(ledger2, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string });
    assert.ok(ledger2Entries.some((e) => e.event === "worker_physical_prune_skipped"));

    // 3. Failing runner / switchSession logs warning + ledger failure without failing settled task
    const ledger3 = join(dir, "ledger3.jsonl");
    const store3 = new DelegationStateStore({ appendEntry: () => {} } as never, ledger3);
    store3.setMode({ enabled: true, epoch: 1 });
    const wFail = createMockRpcClient();
    wFail.setState({ sessionFile });
    const manager3 = new WorkerManager(store3, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: () => attachTrackers(wFail, { switchSessionCalls: [] }),
      physicalPruneRunner: async () => {
        throw new Error("simulated prune crash");
      },
    });
    await manager3.bind({ name: "w-fail", cwd: dir, tools: ["read"], sessionFile });
    await manager3.dispatch({ taskId: "T-PFAIL", worker: "w-fail", goal: "Fail prune", acceptance: ["done"], replyTo: "proxy" });
    wFail.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b3", ranges: [] } },
    } as never);
    emitAssistantTurn(wFail, 3_000, "Task succeeded despite prune error.");
    await waitUntil(() =>
      manager3.getLiveSnapshot("w-fail", 20).lines.some((l) => l.includes("physical prune failed")),
    );
    assert.equal(store3.getTask("T-PFAIL")?.status, "SETTLED");
    assert.equal(store3.getWorker("w-fail")?.status, "idle");
    await waitUntil(() => {
      try {
        return readFileSync(ledger3, "utf8").includes("worker_physical_prune_failed");
      } catch {
        return false;
      }
    }, 5_000);
    const ledger3Entries = readFileSync(ledger3, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string });
    assert.ok(ledger3Entries.some((e) => e.event === "worker_physical_prune_failed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 #1: concurrent injectToWorker into pending_idle parent serializes cleanly and notifyParent restores pendingMemos on false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m62-p1-1-"));
  let manager: WorkerManager | undefined;
  let managerFail: WorkerManager | undefined;
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });

    const root = createMockRpcClient();
    const orch = createMockRpcClient();
    const c1 = createMockRpcClient();
    const c2 = createMockRpcClient();

    const orchFollowUps: string[] = [];
    let orchStreaming = false;
    orch.client.getState = async () =>
      ({
        isStreaming: orchStreaming,
        isCompacting: false,
        pendingMessageCount: 0,
        messageCount: 0,
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        thinkingLevel: "medium",
        sessionFile: join(dir, "orch.jsonl"),
      }) as never;
    orch.client.prompt = async (message: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (orchStreaming) {
        throw new Error("Agent is already processing");
      }
      orchStreaming = true;
      orch.promptCalls.push(message);
      return "started";
    };
    orch.client.followUp = async (message: string) => {
      orchFollowUps.push(message);
      return "queued";
    };

    manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: (_opts, name) => {
        if (name === "orch") return createPiRpcAdapter(orch.client);
        if (name === "c1") return createPiRpcAdapter(c1.client);
        if (name === "c2") return createPiRpcAdapter(c2.client);
        return createPiRpcAdapter(root.client);
      },
      onParentNotice: (parent, text) => manager!.injectToWorker(parent, text),
    });

    await manager.bind({ name: "orch", cwd: dir, tools: ["read"], profile: "orchestrator" });
    await manager.bind({ name: "c1", cwd: dir, tools: ["read"], parent: "orch" });
    await manager.bind({ name: "c2", cwd: dir, tools: ["read"], parent: "orch" });

    await manager.dispatch({
      taskId: "T-ORCH",
      worker: "orch",
      goal: "Coordinate children",
      acceptance: ["done"],
      replyTo: "proxy",
    });
    await manager.dispatch({
      taskId: "T-C1",
      worker: "c1",
      goal: "Child 1",
      acceptance: ["done"],
      replyTo: "orch",
    });
    await manager.dispatch({
      taskId: "T-C2",
      worker: "c2",
      goal: "Child 2",
      acceptance: ["done"],
      replyTo: "orch",
    });

    orchStreaming = false;
    emitAssistantTurn(orch, 1_000, "Waiting on c1 and c2.");
    await waitForMicrotasks();
    assert.equal(store.getWorker("orch")?.status, "pending_idle");
    orch.promptCalls.length = 0;

    // 1. Concurrent notifications to pending_idle parent serialize without throwing or reverting status.
    const [r1, r2] = await Promise.all([
      manager.notifyParent("c1", "[Subworker Turn Settled] c1 #T-C1 SETTLED", "settled"),
      manager.notifyParent("c2", "[Subworker Turn Settled] c2 #T-C2 SETTLED", "settled"),
    ]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(orch.promptCalls.length, 1);
    assert.equal(orchFollowUps.length, 1);
    assert.equal(store.getWorker("orch")?.status, "waiting_llm");
    assert.match(orch.promptCalls[0]!, /c1 #T-C1/);
    assert.match(orchFollowUps[0]!, /c2 #T-C2/);

    // 2. Concurrent streaming started via another path (e.g. directSteer) right before prompt()
    // falls back cleanly to followUp without reverting waiting_llm.
    orchStreaming = false;
    emitAssistantTurn(orch, 2_000, "Back to pending_idle.");
    await waitForMicrotasks();
    assert.equal(store.getWorker("orch")?.status, "pending_idle");
    orch.promptCalls.length = 0;
    orchFollowUps.length = 0;

    orch.client.prompt = async () => {
      orchStreaming = true;
      throw new Error("Agent is already processing");
    };
    const raceOk = await manager.injectToWorker("orch", "concurrent check-in");
    assert.equal(raceOk, true);
    assert.deepEqual(orchFollowUps, ["concurrent check-in"]);
    assert.equal(store.getWorker("orch")?.status, "waiting_llm");

    // 3. notifyParent returning false from onParentNotice restores flushed pendingMemos in order.
    const storeFail = createFakeStore().store;
    storeFail.setMode({ enabled: true, epoch: 1 });
    const orchFail = createMockRpcClient();
    const childFail = createMockRpcClient();
    managerFail = new WorkerManager(storeFail, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: (_opts, name) =>
        createPiRpcAdapter(name === "child" ? childFail.client : orchFail.client),
      onParentNotice: async () => false,
    });
    await managerFail.bind({ name: "orch", cwd: dir, tools: ["read"], profile: "orchestrator" });
    await managerFail.bind({ name: "child", cwd: dir, tools: ["read"], parent: "orch" });
    const internal = managerFail as unknown as {
      queuePendingMemo: (worker: string, memo: string) => void;
    };
    internal.queuePendingMemo("orch", "[Direct-Steer Memo] #1");
    internal.queuePendingMemo("orch", "[Direct-Steer Memo] #2");

    const routed = await managerFail.notifyParent("child", "[Subworker Turn Settled] child", "settled");
    assert.equal(routed, false);
    const snap = managerFail.getTopologySnapshot("orch", { acknowledgeMemos: false });
    assert.deepEqual(snap.pendingMemos, ["[Direct-Steer Memo] #1", "[Direct-Steer Memo] #2"]);
  } finally {
    await manager?.stopAll();
    manager?.dispose();
    await managerFail?.stopAll();
    managerFail?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 #2: WorkerManager.dispatch() allows in-place continuation on online non-streaming error worker preserving agy-cli -r resume", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m62-p1-2-"));
  const realSetTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let manager: WorkerManager | undefined;
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const seenArgs: string[][] = [];
    let attempt = 0;

    manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(dir, "sessions"),
      parentSessionId: "main-p1-2",
      allowedWorkerTools: ["read"],
      defaultTools: ["read"],
      agyRunner: async (req) => {
        attempt += 1;
        seenArgs.push([...req.args]);
        if (attempt <= 4) {
          req.onStdoutLine?.(
            JSON.stringify({ event: "init", conversation_id: "conv-err-resume-1" }),
          );
          return {
            exitCode: 1,
            stdout: "",
            stderr: "upstream 502 Bad Gateway",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-err-resume-1",
              status: "SUCCESS",
              response: "Recovered via in-place dispatch",
            },
          }),
          stderr: "",
        };
      },
    });

    await manager.bind({
      name: "agy-err",
      cwd: dir,
      backend: "agy-cli",
      tools: ["read"],
    });

    await manager.dispatch({
      taskId: "T-ERR-1",
      worker: "agy-err",
      goal: "Turn 1 hits error after 3 retries",
      acceptance: ["done"],
    });

    const waitRealUntil = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      assert.ok(predicate(), "Timed out waiting for async agy-cli progression");
    };

    for (const [retryNum, delay] of [
      [1, 3_000],
      [2, 6_000],
      [3, 12_000],
    ] as const) {
      await waitRealUntil(() =>
        manager!.getLiveSnapshot("agy-err", 10).lines.some((l) => l.includes(`(${retryNum}/3)`)),
      );
      t.mock.timers.tick(delay);
    }

    await waitRealUntil(() => store.getTask("T-ERR-1")?.status === "FAILED");
    assert.equal(attempt, 4);
    assert.equal(store.getWorker("agy-err")?.status, "error");
    assert.ok(store.getWorker("agy-err")?.lastError);

    // Continue directly in place via dispatch() on the online error worker -> must succeed & pass -r!
    const t2 = await manager.dispatch({
      taskId: "T-ERR-2",
      worker: "agy-err",
      goal: "Continue in place after error",
      acceptance: ["done"],
    });
    assert.equal(t2.status, "RUNNING");

    await waitRealUntil(() => store.getTask("T-ERR-2")?.status === "SETTLED");
    assert.equal(attempt, 5);
    const resumeIdx = seenArgs[4]!.indexOf("-r");
    assert.ok(resumeIdx >= 0, "in-place dispatch must preserve -r <conversation_id>");
    assert.equal(seenArgs[4]![resumeIdx + 1], "conv-err-resume-1");
    assert.equal(store.getWorker("agy-err")?.status, "idle");
    assert.equal(store.getWorker("agy-err")?.lastError, undefined);

    // Guardrails: still reject non-idle / active-task / offline error workers.
    store.setTask({
      taskId: "T-ACTIVE-ERR",
      worker: "agy-err",
      spec: { taskId: "T-ACTIVE-ERR", worker: "agy-err", goal: "g", acceptance: ["a"] },
      status: "RUNNING",
      dispatchedAt: Date.now(),
    });
    store.updateWorker("agy-err", { status: "error", lastError: "still active" });
    await assert.rejects(
      () =>
        manager!.dispatch({
          taskId: "T-REJECT-ACTIVE",
          worker: "agy-err",
          goal: "should reject",
          acceptance: ["done"],
        }),
      /Active task #T-ACTIVE-ERR hit an error/,
    );
    store.updateTask("T-ACTIVE-ERR", { status: "FAILED", settledAt: Date.now() });

    await manager.unbind("agy-err", { mode: "suspend" });
    store.updateWorker("agy-err", { status: "error", lastError: "offline error" });
    await assert.rejects(
      () =>
        manager!.dispatch({
          taskId: "T-REJECT-OFFLINE",
          worker: "agy-err",
          goal: "should reject offline",
          acceptance: ["done"],
        }),
      /Worker is not ready: agy-err \(error\)/,
    );
  } finally {
    t.mock.timers.reset();
    await manager?.stopAll();
    manager?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M7: root-parented worker keeps zero periodic foreground pushes across extended simulated runtime and settles only on terminal event", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m7-fg-zero-"));
  const fakeCliPath = join(dir, "fake-rpc-cli.mjs");
  writeFileSync(
    fakeCliPath,
    [
      'import readline from "node:readline";',
      `const sessionFile = ${JSON.stringify(join(dir, "orch.jsonl"))};`,
      "let isStreaming = false;",
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const cmd = JSON.parse(line);",
      '  if (cmd.type === "get_state") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming, isCompacting: false, pendingMessageCount: 0, messageCount: 0, model: { provider: "anthropic", id: "claude-sonnet-4-5" }, thinkingLevel: "medium", sessionFile } }) + "\\n");',
      '  } else if (cmd.type === "get_available_models") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: [{ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200000 }] } }) + "\\n");',
      '  } else if (cmd.type === "get_available_thinking_levels") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_available_thinking_levels", success: true, data: { levels: ["off", "low", "medium", "high"] } }) + "\\n");',
      '  } else if (cmd.type === "set_model") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "set_model", success: true, data: { provider: cmd.provider, id: cmd.modelId } }) + "\\n");',
      '  } else if (cmd.type === "get_last_assistant_text") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_last_assistant_text", success: true, data: { text: null } }) + "\\n");',
      '  } else if (cmd.type === "get_entries") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } }) + "\\n");',
      '  } else if (cmd.type === "get_messages") {',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages: [] } }) + "\\n");',
      '  } else if (cmd.type === "prompt") {',
      "    isStreaming = true;",
      '    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: {} }) + "\\n");',
      '  } else if (cmd.type === "abort") {',
      "    isStreaming = false;",
      '    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "abort", success: true, data: {} }) + "\\n");',
      "  } else {",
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
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      addAutocompleteProvider() {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;

  resetBridgeSpiRegistry();
  delegationPolicyExtension(pi);
  getBridgeSpiRegistry().registerPolicy(
    createSyntheticModePolicy({
      profileDir: dir,
      sessionsRoot: join(dir, "sessions"),
      backends: {
        "pi-rpc": {},
      },
    }),
  );
  try {
    for (const h of handlers.get("session_start") ?? []) {
      await h({}, ctx);
    }

    const controlTool = tools.get("delegation_control")!;
    const bindTool = tools.get("worker_bind")!;
    const delegateTool = tools.get("delegate_task")!;
    const statusTool = tools.get("task_status")!;
    const abortTool = tools.get("task_abort")!;

    const onRes = await controlTool.execute("tc-on", { action: "on" }, undefined, undefined, ctx);
    assert.notEqual(onRes.isError, true);
    const bindRes = await bindTool.execute(
      "tc-bind",
      { name: "top-orch", cwd: dir, profile: "orchestrator", tools: "read" },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(bindRes.isError, true, bindRes.content?.[0]?.text);

    const realSetTimeout = globalThis.setTimeout;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const delRes = await delegateTool.execute(
      "tc-del",
      {
        worker: "top-orch",
        taskId: "T-TOP-ORCH",
        goal: "Top-level orchestrator task",
        acceptance: ["done"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(delRes.isError, true, delRes.content?.[0]?.text);

    // Advance 8m + 2h+ with status checks: zero periodic check-in or lease-expiry pushes.
    t.mock.timers.tick(480_000);
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    await controlTool.execute("tc-ctrl-status", { action: "status" }, undefined, undefined, ctx);
    await statusTool.execute("tc-task-status", { worker: "top-orch" }, undefined, undefined, ctx);
    t.mock.timers.tick(8_000_000);
    await new Promise((resolve) => realSetTimeout(resolve, 40));

    assert.equal(sentMessages.length, 0, "foreground proxy must receive zero periodic check-in or lease-expiry pushes");

    // Proxy-initiated task_abort still aborts cleanly without emitting spurious delegation-abort.
    await abortTool.execute("tc-abort", { taskId: "T-TOP-ORCH" }, undefined, undefined, ctx);
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    assert.equal(
      sentMessages.some((m) => m.message.customType === "delegation-abort"),
      false,
      "proxy's own task_abort must not double-notify proxy",
    );
  } finally {
    t.mock.timers.reset();
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({}, ctx);
    }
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
