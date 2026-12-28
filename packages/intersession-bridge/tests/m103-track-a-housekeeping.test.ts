import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import { createManager, createMockRpcClient, waitForMicrotasks } from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

interface Harness {
  dir: string;
  store: DelegationStateStore;
  ledgerFile: string;
  root: MockClient;
  leaf: MockClient;
  manager: WorkerManager;
  settled: TurnSettledNotice[];
  errors: WorkerErrorNotice[];
  pruneCalls: string[];
  abortCalls: string[];
  steerCalls: string[];
  releasePrune?: () => void;
  pruneStarted?: Promise<void>;
}

async function createHarness(opts: {
  housekeepingTimeoutMs?: number;
  holdPrune?: boolean;
  failPromptOnce?: boolean;
  promptHandler?: (message: string, callIndex: number) => Promise<void | "handled"> | void | "handled";
  onAbort?: (name: string) => Promise<void> | void;
} = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "m103-track-a-"));
  const sessionFile = join(dir, "leaf.jsonl");
  writeFileSync(sessionFile, "");
  const ledgerFile = join(dir, "ledger.jsonl");
  const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerFile);
  store.setMode({ enabled: true, epoch: 1 });
  const root = createMockRpcClient();
  const leaf = createMockRpcClient();
  leaf.setState({ sessionFile });
  (leaf.client as { switchSession?: (p: string) => Promise<{ cancelled: boolean }> }).switchSession =
    async () => ({ cancelled: false });
  const settled: TurnSettledNotice[] = [];
  const errors: WorkerErrorNotice[] = [];
  const pruneCalls: string[] = [];
  const abortCalls: string[] = [];
  const steerCalls: string[] = [];
  let releasePrune: (() => void) | undefined;
  let resolvePruneStarted: (() => void) | undefined;
  const pruneStarted = opts.holdPrune
    ? new Promise<void>((resolve) => {
        resolvePruneStarted = resolve;
      })
    : undefined;
  let failPromptOnce = opts.failPromptOnce === true;

  const { createManager } = await import("./helpers.ts");
  const manager = createManager(store, root.client, {
    housekeepingTimeoutMs: opts.housekeepingTimeoutMs,
    pruneCliPath: join(dir, "mock-prune.ts"),
    onTurnSettled: (notice) => {
      settled.push(notice);
    },
    onWorkerError: (notice) => {
      errors.push(notice);
    },
    createAdapter: (_options, name) => {
      const mock = name === "leaf" ? leaf : root;
      const adapter = createPiRpcAdapter(mock.client);
      const basePrompt = adapter.prompt.bind(adapter);
      let leafPromptCount = 0;
      adapter.prompt = async (message: string) => {
        if (name === "leaf") {
          const idx = leafPromptCount++;
          if (failPromptOnce) {
            failPromptOnce = false;
            throw new Error("simulated prompt failure");
          }
          if (opts.promptHandler) {
            const handled = await opts.promptHandler(message, idx);
            if (handled === "handled") {
              leaf.promptCalls.push(message);
              return "handled";
            }
          }
        }
        return basePrompt(message);
      };
      const baseAbort = adapter.abort.bind(adapter);
      adapter.abort = async () => {
        abortCalls.push(name);
        if (opts.onAbort) {
          await opts.onAbort(name);
        }
        return baseAbort();
      };
      const baseSteer = adapter.steer.bind(adapter);
      adapter.steer = async (message: string) => {
        steerCalls.push(`${name}:${message}`);
        return baseSteer(message);
      };
      return adapter;
    },
    physicalPruneRunner: async (_file, name) => {
      pruneCalls.push(name);
      if (opts.holdPrune) {
        resolvePruneStarted?.();
        await new Promise<void>((resolve) => {
          releasePrune = resolve;
        });
      }
      return { ok: true, prunedEntries: 1 };
    },
  });

  await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: dir, parent: "orch", profile: "worker" });

  return {
    dir,
    store,
    ledgerFile,
    root,
    leaf,
    manager,
    settled,
    errors,
    pruneCalls,
    abortCalls,
    steerCalls,
    get releasePrune() {
      return releasePrune;
    },
    pruneStarted,
  };
}

function readLedger(h: Harness): any[] {
  try {
    return readFileSync(h.ledgerFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function emitAssistantTurn(mock: MockClient, timestamp: number, text: string, error?: string): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: error ? "error" : "stop",
      ...(error ? { errorMessage: error } : {}),
    },
  } as never);
  mock.emit({ type: "agent_settled", aborted: false } as never);
}

const taskSpec = (taskId: string, goal = "Ship feature") => ({
  taskId,
  worker: "leaf",
  goal,
  scope: "minimal",
  constraints: [],
  acceptance: ["done"],
  replyTo: "orch",
});

test("M10.3 A-1: dispatch() flushes non-wake context_guidance memos into the next task prompt and rolls back on prompt failure", async () => {
  const h = await createHarness({ failPromptOnce: true });
  try {
    const guided = (await h.manager.dispatchIpc("orch", "context_guidance", {
      worker: "leaf",
      disposable: "old scratch logs",
      retain: "API contract",
      note: "advisory only",
    })) as { delivered: boolean; mode: string };
    assert.equal(guided.delivered, true);
    assert.equal(guided.mode, "memo", "wakeIdle omitted keeps legacy memo behavior on idle worker");
    assert.equal(h.leaf.promptCalls.length, 0, "memo must not wake the model");

    await assert.rejects(
      () => h.manager.dispatch(taskSpec("T-FAIL")),
      /simulated prompt failure/,
    );
    assert.equal(h.store.getTask("T-FAIL")?.status, "FAILED");

    // The memo was rolled back to the head of the queue, so the next dispatch receives it.
    const record = await h.manager.dispatch(taskSpec("T-OK"));
    assert.equal(record.status, "RUNNING");
    assert.equal(h.leaf.promptCalls.length, 1);
    const prompt = h.leaf.promptCalls[0]!;
    assert.match(prompt, /\[Advisory Context Guidance from orch\]/);
    assert.match(prompt, /old scratch logs/);
    assert.match(prompt, /\[Task #T-OK\] Ship feature/);
    assert.ok(prompt.indexOf("[Advisory Context Guidance") < prompt.indexOf("[Task #T-OK]"));
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-2: context_guidance wakeIdle wakes only eligible idle workers, with housekeeping prefix, no TaskRecord and no direct-steer wake", async () => {
  const h = await createHarness();
  try {
    const wake = (await h.manager.dispatchIpc("orch", "context_guidance", {
      worker: "leaf",
      wakeIdle: true,
      disposable: "prior phase logs",
      retain: "keep contract",
      note: "quiet prep",
    })) as { delivered: boolean; mode: string; worker: string; caller: string };
    assert.equal(wake.delivered, true);
    assert.equal(wake.mode, "wake");
    assert.equal(wake.worker, "leaf");
    assert.equal(wake.caller, "orch");
    assert.equal(h.leaf.promptCalls.length, 1);
    assert.match(h.leaf.promptCalls[0]!, /^\[Housekeeping Context Guidance from orch\]/);
    assert.match(h.leaf.promptCalls[0]!, /t1 (结单内务整备|settlement housekeeping)/);
    assert.match(h.leaf.promptCalls[0]!, /prior phase logs/);
    assert.match(h.leaf.promptCalls[0]!, /keep contract/);
    assert.match(h.leaf.promptCalls[0]!, /idle/);
    assert.equal(h.store.listTasks().length, 0, "housekeeping must not create a TaskRecord");
    assert.equal(h.store.getWorker("leaf")?.status, "waiting_llm");
    assert.equal(
      (h.manager as unknown as { directSteerWokenPendingIdle: Set<string> }).directSteerWokenPendingIdle.has("leaf"),
      false,
      "must not set directSteerWokenPendingIdle",
    );
    assert.ok(
      readLedger(h).some((entry) => entry.event === "context_guidance" && entry.mode === "wake" && entry.housekeeping === true),
      "housekeeping ledger audit recorded",
    );

    // Running / starting / pending_idle states keep existing steer / memo behavior.
    h.leaf.setState({ isStreaming: true });
    const whileStreaming = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "mid-turn",
    })) as { mode: string };
    assert.equal(whileStreaming.mode, "steer");
    assert.equal(steerCalls(h).length, 1);

    h.leaf.setState({ isStreaming: false });
    h.store.updateWorker("leaf", { status: "pending_idle", stateUpdatedAt: Date.now() });
    const whilePendingIdle = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "pending",
    })) as { mode: string };
    assert.equal(whilePendingIdle.mode, "memo");

    // Offline and agy-cli targets are still rejected.
    h.store.updateWorker("leaf", { status: "idle", stateUpdatedAt: Date.now() });
    h.manager.unbind("leaf");
    const offline = (await h.manager.dispatchIpc("orch", "context_guidance", {
      worker: "leaf",
      wakeIdle: true,
      note: "offline",
    })) as { delivered: boolean; mode: string };
    assert.equal(offline.delivered, false);
    assert.equal(offline.mode, "rejected");

    await h.manager.bind({ name: "agy-leaf", cwd: h.dir, parent: "orch", profile: "worker", backend: "agy-cli" });
    const agy = (await h.manager.dispatchIpc("orch", "context_guidance", {
      worker: "agy-leaf",
      wakeIdle: true,
      note: "agy",
    })) as { delivered: boolean; mode: string; reason?: string };
    assert.equal(agy.delivered, false);
    assert.equal(agy.mode, "rejected");
    assert.match(agy.reason ?? "", /agy-cli/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

function steerCalls(h: Harness): string[] {
  return h.steerCalls;
}

test("M10.3 A-3: parent pending_idle exemption, zero SETTLED echo and physical prune still completes on clean housekeeping settle", async () => {
  const h = await createHarness();
  try {
    // Parent owns an active task and has the housekeeping leaf as its only descendant.
    await h.manager.dispatch({
      ...taskSpec("T-PARENT", "Parent active task"),
      worker: "orch",
      replyTo: h.manager.getRootActor(),
    });
    const wake = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      disposable: "settled logs",
    })) as { mode: string };
    assert.equal(wake.mode, "wake");

    // Housekeeping status is waiting_llm, but no non-terminal TaskRecord exists for leaf:
    // parent must NOT remain pending_idle.
    assert.equal(h.manager.hasNonTerminalChildTasks("orch"), false);
    assert.equal(
      (h.manager as unknown as { subtreeHasPending: (w: string) => boolean }).subtreeHasPending("orch"),
      false,
    );
    h.store.updateWorker("orch", {
      status: "pending_idle",
      stateUpdatedAt: Date.now(),
    });
    const recon = h.manager.reconcilePendingIdleTree();
    assert.ok(recon.converged.includes("orch"), "parent pending_idle converges despite housekeeping leaf");
    assert.equal(h.store.getWorker("orch")?.status, "idle");

    // Arm physical prune on leaf via self-context-fold event, then settle housekeeping cleanly.
    h.leaf.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b-hk", ranges: [] } },
    } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();
    emitAssistantTurn(h.leaf, Date.now(), "Housekeeping complete, returning to idle.");
    // Wait for drainQueuedHousekeepingTask() to clear the marker, which must happen
    // strictly AFTER deliverTurnSettled and physical prune finish.
    await waitUntil(
      () =>
        !(h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
    );

    assert.ok(h.pruneCalls.includes("leaf"), "physical prune ran before clearing housekeeping marker");
    assert.ok(
      readLedger(h).some((entry) => entry.event === "worker_physical_prune" && entry.worker === "leaf"),
      "physical prune ledger recorded before clearing housekeeping marker",
    );
    assert.equal(h.settled.length, 0, "zero SETTLED echo to parent on clean housekeeping");
    assert.equal(h.store.getWorker("leaf")?.status, "idle");
    assert.equal(
      (h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
      false,
      "housekeeping marker cleared",
    );
    assert.ok(
      readLedger(h).some(
        (entry) => entry.event === "turn_settled_delivered" && entry.housekeeping === true,
      ),
      "housekeeping settlement audit recorded",
    );
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-4: housekeeping error settlement routes through markError -> emitRoutedError and fails queued task", async () => {
  const h = await createHarness();
  try {
    const wake = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "prep",
    })) as { mode: string };
    assert.equal(wake.mode, "wake");
    const queued = await h.manager.dispatch(taskSpec("T-QUEUED-ERR"));
    assert.equal(queued.status, "DISPATCHED");

    emitAssistantTurn(h.leaf, Date.now(), "housekeeping failed", "simulated housekeeping error");
    await waitUntil(() => h.errors.length > 0);
    await waitUntil(() => h.store.getTask("T-QUEUED-ERR")?.status === "FAILED");

    assert.equal(h.store.getWorker("leaf")?.status, "error");
    assert.match(h.errors[0]?.errorMessage ?? "", /simulated housekeeping error/);
    assert.equal(h.settled.length, 0);
    assert.equal(
      (h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
      false,
    );
    assert.equal(
      (h.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.has("leaf"),
      false,
    );
    assert.ok(
      h.root.promptCalls.some((p) => p.includes("[Subworker Error]") && p.includes("T-QUEUED-ERR")),
      "queued task failure notified to parent",
    );
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-5: Queue-Ahead enqueues DISPATCHED task without calling prompt, keeps parent pending_idle, and drains after physical prune completes", async () => {
  const h = await createHarness({ holdPrune: true });
  try {
    await h.manager.dispatch({
      ...taskSpec("T-PARENT", "Parent active task"),
      worker: "orch",
      replyTo: h.manager.getRootActor(),
    });
    const wake = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      disposable: "fold old logs",
    })) as { mode: string };
    assert.equal(wake.mode, "wake");
    const housekeepingPrompt = h.leaf.promptCalls.at(-1)!;

    const record = await h.manager.dispatch(taskSpec("T-NEXT", "New business task"));
    assert.equal(record.status, "DISPATCHED");
    assert.equal(h.leaf.promptCalls.length, 1, "Queue-Ahead must not call adapter.prompt");
    assert.equal(h.leaf.promptCalls[0], housekeepingPrompt);
    assert.equal(h.store.getTask("T-NEXT")?.status, "DISPATCHED");
    assert.equal(
      (h.manager as unknown as { activeTaskByWorker: Map<string, string> }).activeTaskByWorker.has("leaf"),
      false,
      "must not occupy activeTaskByWorker",
    );
    assert.equal(
      (h.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.has("leaf"),
      true,
    );
    assert.equal(h.manager.hasNonTerminalChildTasks("orch"), true, "DISPATCHED task keeps parent pending_idle");

    // Arm physical prune and settle housekeeping; drain must wait until prune releases.
    h.leaf.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b-drain", ranges: [] } },
    } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();
    emitAssistantTurn(h.leaf, Date.now(), "Housekeeping done.");
    await waitUntil(() => Boolean(h.releasePrune));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.leaf.promptCalls.length, 1, "queued task must wait for physical prune completion");

    h.releasePrune?.();
    await waitUntil(() => h.leaf.promptCalls.length === 2);
    const drainedPrompt = h.leaf.promptCalls[1]!;
    assert.match(drainedPrompt, /\[Task #T-NEXT\] New business task/);
    assert.equal(h.store.getTask("T-NEXT")?.status, "RUNNING");
    assert.equal(
      (h.manager as unknown as { activeTaskByWorker: Map<string, string> }).activeTaskByWorker.get("leaf"),
      "T-NEXT",
    );
    assert.equal(h.settled.length, 0, "zero SETTLED echo for housekeeping");
    assert.ok(h.pruneCalls.includes("leaf"));
  } finally {
    if (h.releasePrune) h.releasePrune();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-6: boundary 1+2+3 — second dispatch rejected, task_abort(queuedId) does not kill housekeeping, task_steer(queuedId) is buffered and merged", async () => {
  const h = await createHarness();
  try {
    await h.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep" });
    const first = await h.manager.dispatch(taskSpec("T-Q1", "Queued business task"));
    assert.equal(first.status, "DISPATCHED");

    // Boundary 1: second delegate_task rejected with busy error, queue slot untouched.
    await assert.rejects(() => h.manager.dispatch(taskSpec("T-Q2")), /busy with queued task T-Q1/);
    assert.equal(
      (h.manager as unknown as { queuedTaskByWorker: Map<string, { record: { taskId: string } }> })
        .queuedTaskByWorker.get("leaf")?.record.taskId,
      "T-Q1",
    );

    // Boundary 3: task_steer(queuedId) buffered; adapter.steer must not be called.
    await h.manager.steer("T-Q1", "please preserve the ledger schema");
    assert.equal(h.steerCalls.length, 0, "steer must never be sent to the housekeeping turn");
    assert.equal(h.leaf.promptCalls.length, 1);

    // Clean housekeeping settle drains queued task with buffered steer.
    emitAssistantTurn(h.leaf, Date.now(), "Housekeeping done.");
    await waitUntil(() => h.leaf.promptCalls.length === 2);
    assert.match(h.leaf.promptCalls[1]!, /\[Task Steer #T-Q1\] please preserve the ledger schema/);
    assert.match(h.leaf.promptCalls[1]!, /\[Task #T-Q1\] Queued business task/);
    assert.equal(h.store.getTask("T-Q1")?.status, "RUNNING");

    // Settle the drained task before starting a second housekeeping turn.
    emitAssistantTurn(h.leaf, Date.now(), "Queued task done.");
    await waitUntil(() => h.store.getTask("T-Q1")?.status === "SETTLED" && h.store.getWorker("leaf")?.status === "idle");
    const wake2 = (await h.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep 2" })) as { mode: string };
    assert.equal(wake2.mode, "wake");
    const second = await h.manager.dispatch(taskSpec("T-Q3", "Abort me"));
    assert.equal(second.status, "DISPATCHED");
    const prompBeforeAbort = h.leaf.promptCalls.length;
    await h.manager.abort("T-Q3", { reason: "cancelled before launch" });
    assert.equal(h.abortCalls.length, 0, "task_abort(queuedId) must never kill housekeeping");
    assert.equal(h.leaf.promptCalls.length, prompBeforeAbort);
    assert.equal(h.store.getTask("T-Q3")?.status, "ABORTED");
    assert.equal(
      (h.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.has("leaf"),
      false,
    );
    assert.ok(
      readLedger(h).some((entry) => entry.event === "task_aborted" && entry.taskId === "T-Q3"),
    );
    emitAssistantTurn(h.leaf, Date.now(), "Housekeeping 2 done.");
    await waitUntil(() =>
      (h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.size === 0,
    );
    assert.equal(h.leaf.promptCalls.length, prompBeforeAbort, "aborted queued task never launched");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-7: boundary 4 — unconverged housekeeping timeout abort fails queued task safely without overlapping prompt", async () => {
  const h = await createHarness({ housekeepingTimeoutMs: 60 });
  try {
    const wake = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "prep with timeout",
    })) as { mode: string };
    assert.equal(wake.mode, "wake");
    const queued = await h.manager.dispatch(taskSpec("T-AFTER-TIMEOUT", "Launch after timeout"));
    assert.equal(queued.status, "DISPATCHED");

    await waitUntil(() => h.abortCalls.length > 0, 2_000);
    // Secondary fallback expires without agent_settled -> fail queued task, never call prompt while unconverged.
    await waitUntil(() => h.store.getTask("T-AFTER-TIMEOUT")?.status === "FAILED", 2_000);
    assert.equal(h.leaf.promptCalls.length, 1, "must not launch queued task without converged abort");
    assert.equal(
      (h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
      false,
      "timeout fallback cleaned housekeeping marker",
    );
    assert.equal(
      (h.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.has("leaf"),
      false,
      "timeout fallback drained queued slot; no dangling DISPATCHED",
    );
    assert.equal(
      (h.manager as unknown as { explicitAbortPending: Set<string> }).explicitAbortPending.has("leaf"),
      false,
      "explicitAbortPending cleared after fallback convergence",
    );
    assert.ok(
      h.root.promptCalls.some((p) => p.includes("[Subworker Error]") && p.includes("T-AFTER-TIMEOUT")),
      "parent notified of safe queued-task failure",
    );
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-8: P1-1 — delayed agent_settled after timeout abort delays queued launch and does not mis-terminate new task", async () => {
  const h = await createHarness({ housekeepingTimeoutMs: 60 });
  try {
    const wake = (await h.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "slow abort prep",
    })) as { mode: string };
    assert.equal(wake.mode, "wake");
    const queued = await h.manager.dispatch(taskSpec("T-DELAYED-OK", "Run after abort settles"));
    assert.equal(queued.status, "DISPATCHED");

    await waitUntil(() => h.abortCalls.length === 1, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Old housekeeping abort has not emitted agent_settled yet: queued task must NOT launch.
    assert.equal(h.leaf.promptCalls.length, 1, "queued task must wait for aborted turn agent_settled");
    assert.equal(h.store.getTask("T-DELAYED-OK")?.status, "DISPATCHED");
    assert.equal(
      (h.manager as unknown as { explicitAbortPending: Set<string> }).explicitAbortPending.has("leaf"),
      true,
      "explicitAbortPending preserved until agent_settled arrives",
    );

    // Emit late agent_settled for the aborted housekeeping turn.
    h.leaf.emit({ type: "agent_settled", aborted: true } as never);
    await waitUntil(() => h.store.getTask("T-DELAYED-OK")?.status === "RUNNING", 2_000);
    assert.equal(h.leaf.promptCalls.length, 2);
    assert.match(h.leaf.promptCalls[1]!, /\[Task #T-DELAYED-OK\] Run after abort settles/);
    assert.equal(
      (h.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
      false,
    );

    // Wait past the secondary fallback window to prove it was cancelled and cannot touch the new task.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.store.getTask("T-DELAYED-OK")?.status, "RUNNING");

    // Settle the new task cleanly.
    emitAssistantTurn(h.leaf, Date.now(), "Delayed queued task succeeded.");
    await waitUntil(() => h.store.getTask("T-DELAYED-OK")?.status === "SETTLED", 2_000);
    assert.equal(h.store.getWorker("leaf")?.status, "idle");
    assert.equal(h.settled.length, 1);
    assert.equal(h.settled[0]?.taskId, "T-DELAYED-OK");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-9: P1-2 — unbind(discard), unbind(suspend), and dispose() clean housekeeping timers and never overwrite ABORTED", async () => {
  // 1. unbind(discard)
  const hDiscard = await createHarness({ housekeepingTimeoutMs: 60 });
  try {
    await hDiscard.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep discard" });
    await hDiscard.manager.dispatch(taskSpec("T-DISC", "Discard queued"));
    await hDiscard.manager.unbind("leaf", { caller: "orch", mode: "discard" });

    assert.equal(hDiscard.store.getTask("T-DISC")?.status, "ABORTED");
    assert.equal(
      (hDiscard.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.size,
      0,
    );
    assert.equal(
      (hDiscard.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.size,
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(hDiscard.abortCalls.length, 0, "discard cancelled housekeeping timer");
    assert.equal(hDiscard.store.getTask("T-DISC")?.status, "ABORTED", "ABORTED never overwritten to FAILED");
    assert.equal(
      hDiscard.root.promptCalls.some((p) => p.includes("[Subworker Error]") && p.includes("T-DISC")),
      false,
    );
  } finally {
    rmSync(hDiscard.dir, { recursive: true, force: true });
  }

  // 2. unbind(suspend)
  const hSuspend = await createHarness({ housekeepingTimeoutMs: 60 });
  try {
    await hSuspend.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep suspend" });
    await hSuspend.manager.dispatch(taskSpec("T-SUSP", "Suspend queued"));
    await hSuspend.manager.unbind("leaf", { caller: "orch", mode: "suspend" });

    assert.equal(hSuspend.store.getTask("T-SUSP")?.status, "ABORTED");
    assert.equal(
      (hSuspend.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.size,
      0,
    );
    assert.equal(
      (hSuspend.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.size,
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(hSuspend.abortCalls.length, 0, "suspend cancelled housekeeping timer");
  } finally {
    rmSync(hSuspend.dir, { recursive: true, force: true });
  }

  // 3. dispose() / shutdownSilently()
  const hDispose = await createHarness({ housekeepingTimeoutMs: 50 });
  try {
    await hDispose.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep dispose" });
    await hDispose.manager.dispatch(taskSpec("T-DISP", "Dispose queued"));
    hDispose.manager.dispose();
    assert.equal(
      (hDispose.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.size,
      0,
    );
    assert.equal(
      (hDispose.manager as unknown as { queuedTaskByWorker: Map<string, unknown> }).queuedTaskByWorker.size,
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(hDispose.abortCalls.length, 0, "dispose cancelled housekeeping timer");
    assert.equal(hDispose.store.getTask("T-DISP")?.status, "DISPATCHED");
  } finally {
    rmSync(hDispose.dir, { recursive: true, force: true });
  }

  // 4. failQueuedHousekeepingTask guard ignores terminal tasks
  const hGuard = await createHarness();
  try {
    const task = {
      taskId: "T-TERM",
      worker: "leaf",
      spec: taskSpec("T-TERM"),
      status: "ABORTED" as const,
      workerState: "offline" as const,
      stateUpdatedAt: Date.now(),
      dispatchedAt: Date.now(),
      settledAt: Date.now(),
    };
    hGuard.store.setTask(task);
    await (
      hGuard.manager as unknown as {
        failQueuedHousekeepingTask: (w: string, q: { record: typeof task; spec: typeof task.spec; pendingSteers: string[] }, r: string) => Promise<void>;
      }
    ).failQueuedHousekeepingTask("leaf", { record: task, spec: task.spec, pendingSteers: [] }, "late failure");
    assert.equal(hGuard.store.getTask("T-TERM")?.status, "ABORTED");
    assert.equal(hGuard.root.promptCalls.length, 0);
  } finally {
    rmSync(hGuard.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-10: P2-1/P2-2/P2-3 — error status preserved, concurrent wakeIdle/dispatch serialized, prompt 'handled' rolls back", async () => {
  // P2-3: adapter.prompt returns "handled" -> housekeeping rolled back immediately.
  const hHandled = await createHarness({
    housekeepingTimeoutMs: 50,
    promptHandler: () => "handled",
  });
  try {
    const res = (await hHandled.manager.contextGuidance("orch", "leaf", {
      wakeIdle: true,
      note: "handled prompt",
    })) as { delivered: boolean; mode: string; reason?: string };
    assert.equal(res.delivered, false);
    assert.equal(res.mode, "rejected");
    assert.match(res.reason ?? "", /handled/i);
    assert.equal(
      (hHandled.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.size,
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(hHandled.abortCalls.length, 0, "timer cancelled on handled rollback");
  } finally {
    rmSync(hHandled.dir, { recursive: true, force: true });
  }

  // P2-2: concurrent contextGuidance({ wakeIdle: true }) + dispatch() serialize cleanly (no dual prompt).
  const hRace = await createHarness();
  try {
    const [wakeRes, dispatchRes] = await Promise.all([
      hRace.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "race prep" }) as Promise<{ mode: string }>,
      hRace.manager.dispatch(taskSpec("T-RACE", "Concurrent task")),
    ]);
    assert.ok(
      wakeRes.mode === "wake" || wakeRes.mode === "memo" || wakeRes.mode === "steer",
      `unexpected mode ${wakeRes.mode}`,
    );
    if (wakeRes.mode === "wake") {
      assert.equal(dispatchRes.status, "DISPATCHED", "dispatch must queue behind housekeeping");
      assert.equal(hRace.leaf.promptCalls.length, 1, "only housekeeping prompt sent");
    } else {
      assert.equal(dispatchRes.status, "RUNNING", "dispatch won the slot");
      assert.equal(hRace.leaf.promptCalls.length, 1, "only task prompt sent");
    }
  } finally {
    rmSync(hRace.dir, { recursive: true, force: true });
  }

  // P2-1: housekeeping error with blocking bg job keeps worker status "error" (not "pending_idle")
  // and invokes settleAndMaybePrune only once.
  const hErr = await createHarness();
  try {
    await hErr.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "err with bg" });
    hErr.leaf.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "delegation-bg-state",
        data: {
          activeJobs: [{ id: "bg-1", jobId: "bg-1", command: "sleep 30", status: "running", pid: process.pid }],
        },
      },
    } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();
    let settleCalls = 0;
    const origSettle = (hErr.manager as unknown as { settleAndMaybePrune: (w: string) => Promise<void> }).settleAndMaybePrune.bind(hErr.manager);
    (hErr.manager as unknown as { settleAndMaybePrune: (w: string) => Promise<void> }).settleAndMaybePrune = (w: string) => {
      settleCalls += 1;
      return origSettle(w);
    };

    emitAssistantTurn(hErr.leaf, Date.now(), "boom", "simulated error with live bg");
    await waitUntil(() => hErr.errors.length > 0, 2_000);
    await waitUntil(
      () => !(hErr.manager as unknown as { housekeepingWorkers: Map<string, unknown> }).housekeepingWorkers.has("leaf"),
      2_000,
    );
    assert.equal(hErr.store.getWorker("leaf")?.status, "error", "error status must not be overwritten to pending_idle");
    assert.equal(settleCalls, 1, "settleAndMaybePrune must run only once on error settlement");
  } finally {
    rmSync(hErr.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-11: P1-NEW — concurrent runDetourProbeBack (suspended at getAdapterState) and dispatch() do not deadlock and preserve P2-2", async () => {
  const withDeadlockTimeout = <T>(promise: Promise<T>, label: string, timeoutMs = 2_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Deadlock timeout waiting for ${label}`)), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });

  // 1. Direct ABBA check: runDetourProbeBack holds pendingModelOpByWorker while suspended in getAdapterState;
  //    concurrent dispatch() must not hold housekeepingGateByWorker while waiting on pendingModelOpByWorker.
  const h = await createHarness();
  try {
    const internal = h.manager as unknown as {
      detourStateByWorker: Map<string, Record<string, unknown>>;
      pendingModelOpByWorker: Map<string, Promise<void>>;
      housekeepingGateByWorker: Map<string, Promise<void>>;
      runDetourProbeBack: (workerName: string) => Promise<void>;
    };
    internal.detourStateByWorker.set("leaf", {
      originalModel: "anthropic/claude-sonnet-4-5",
      detourModel: "openai/gpt-5",
      probeBackAfterMs: 60_000,
      probeBackPending: false,
      observationPendingStart: false,
      observationWindowMs: 300_000,
      excludedModels: new Set<string>(),
    });

    const origGetState = h.leaf.client.getState.bind(h.leaf.client);
    let releaseGetState!: () => void;
    let resolveGetStateEntered!: () => void;
    let gateFirstCall = true;
    const getStateEntered = new Promise<void>((resolve) => {
      resolveGetStateEntered = resolve;
    });
    const getStateGate = new Promise<void>((resolve) => {
      releaseGetState = resolve;
    });
    h.leaf.client.getState = async () => {
      if (gateFirstCall) {
        gateFirstCall = false;
        resolveGetStateEntered();
        await getStateGate;
      }
      return origGetState();
    };

    const probePromise = internal.runDetourProbeBack("leaf");
    await withDeadlockTimeout(getStateEntered, "runDetourProbeBack getAdapterState entry");
    assert.equal(internal.pendingModelOpByWorker.has("leaf"), true, "probe-back holds pendingModelOpByWorker");

    const dispatchPromise = h.manager.dispatch(taskSpec("T-NO-DEADLOCK", "Launch without deadlock"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      internal.housekeepingGateByWorker.has("leaf"),
      false,
      "dispatch must not hold housekeepingGateByWorker while waiting on pendingModelOpByWorker",
    );

    releaseGetState();
    const [, dispatchRecord] = await withDeadlockTimeout(
      Promise.all([probePromise, dispatchPromise]),
      "probe-back and dispatch completion",
    );
    assert.equal(dispatchRecord.status, "RUNNING");
    assert.equal(h.store.getTask("T-NO-DEADLOCK")?.status, "RUNNING");
    assert.ok(h.leaf.promptCalls.some((p) => p.includes("[Task #T-NO-DEADLOCK] Launch without deadlock")));
    assert.ok(
      h.leaf.setModelCalls.some((c) => c.provider === "anthropic" && c.modelId === "claude-sonnet-4-5"),
      "probe-back completed model restoration",
    );
    assert.equal(internal.pendingModelOpByWorker.size, 0);
    assert.equal(internal.housekeepingGateByWorker.size, 0);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }

  // 2. P2-2 preservation: while dispatch() waits on pendingModelOpByWorker outside serializeHousekeeping,
  //    a concurrent contextGuidance({ wakeIdle: true }) starts housekeeping without deadlock and dispatch()
  //    re-checks housekeepingWorkers and queues ahead instead of sending a second prompt.
  const hRace = await createHarness();
  try {
    const internal = hRace.manager as unknown as {
      detourStateByWorker: Map<string, Record<string, unknown>>;
      pendingModelOpByWorker: Map<string, Promise<void>>;
      housekeepingGateByWorker: Map<string, Promise<void>>;
      runDetourProbeBack: (workerName: string) => Promise<void>;
    };
    internal.detourStateByWorker.set("leaf", {
      originalModel: "anthropic/claude-sonnet-4-5",
      detourModel: "openai/gpt-5",
      probeBackAfterMs: 60_000,
      probeBackPending: false,
      observationPendingStart: false,
      observationWindowMs: 300_000,
      excludedModels: new Set<string>(),
    });

    const origGetState = hRace.leaf.client.getState.bind(hRace.leaf.client);
    let releaseGetState!: () => void;
    let resolveProbeEntered!: () => void;
    let gateProbeCall = true;
    const probeEntered = new Promise<void>((resolve) => {
      resolveProbeEntered = resolve;
    });
    const getStateGate = new Promise<void>((resolve) => {
      releaseGetState = resolve;
    });
    hRace.leaf.client.getState = async () => {
      if (gateProbeCall && internal.pendingModelOpByWorker.has("leaf")) {
        gateProbeCall = false;
        resolveProbeEntered();
        await getStateGate;
      }
      return origGetState();
    };

    const probePromise = internal.runDetourProbeBack("leaf");
    await withDeadlockTimeout(probeEntered, "race probe-back getAdapterState entry");
    const dispatchPromise = hRace.manager.dispatch(taskSpec("T-QUEUE-AFTER-PROBE", "Queue behind housekeeping"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(internal.housekeepingGateByWorker.has("leaf"), false);

    const wakeRes = (await withDeadlockTimeout(
      hRace.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "during probe" }),
      "concurrent wakeIdle contextGuidance",
    )) as { mode: string };
    assert.equal(wakeRes.mode, "wake");

    releaseGetState();
    const [, dispatchRecord] = await withDeadlockTimeout(
      Promise.all([probePromise, dispatchPromise]),
      "race probe-back and queued dispatch completion",
    );
    assert.equal(dispatchRecord.status, "DISPATCHED", "dispatch must queue behind housekeeping after re-check");
    assert.equal(hRace.leaf.promptCalls.length, 1, "only housekeeping prompt sent; no dual prompt");
    assert.equal(internal.pendingModelOpByWorker.size, 0);
    assert.equal(internal.housekeepingGateByWorker.size, 0);
  } finally {
    rmSync(hRace.dir, { recursive: true, force: true });
  }
});

test("M10.3 A-12: unbind(suspend) aborting a queued housekeeping task converges pending_idle parent", async () => {
  const h = await createHarness({ housekeepingTimeoutMs: 60 });
  try {
    await h.manager.dispatch({
      ...taskSpec("T-PARENT-SUSP", "Parent waiting on queued child"),
      worker: "orch",
      replyTo: h.manager.getRootActor(),
    });
    await h.manager.contextGuidance("orch", "leaf", { wakeIdle: true, note: "prep suspend settle" });
    await h.manager.dispatch(taskSpec("T-CHILD-SUSP", "Queued child aborted on suspend"));
    h.store.updateWorker("orch", { status: "pending_idle", stateUpdatedAt: Date.now() });

    await h.manager.unbind("leaf", { caller: "orch", mode: "suspend" });
    assert.equal(h.store.getTask("T-CHILD-SUSP")?.status, "ABORTED");
    assert.equal(h.store.getWorker("orch")?.status, "idle", "pending_idle parent converges immediately");
    assert.equal(h.store.getTask("T-PARENT-SUSP")?.status, "SETTLED");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});
