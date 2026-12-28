import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DaemonPulseEngine,
  evaluateSilentDeadlockState,
  type DaemonPulseHostLike,
} from "../src/daemon-pulse.ts";
import {
  createDaemonSettlementHook,
  DaemonSettlementController,
  evaluateTurnSettlement,
} from "../src/daemon-runtime.ts";

describe("M10.4b Requirement 1: daemon-pulse & daemon-runtime stoppedWaiting exemptions", () => {
  it("evaluateSilentDeadlockState exempts stoppedWaiting workers (boolean and overlay object)", () => {
    const onlyStopped = evaluateSilentDeadlockState([
      {
        name: "worker-a",
        status: "idle",
        lifecycle: "active",
        hasNonTerminalTasks: true,
        stoppedWaiting: true,
      },
      {
        name: "worker-b",
        status: "pending_idle",
        lifecycle: "active",
        hasNonTerminalTasks: true,
        stoppedWaiting: { mode: "force", requestedAt: 1000 },
      },
    ]);
    assert.equal(onlyStopped.deadlocked, false);
    assert.equal(onlyStopped.reason, "all_stopped_waiting");
    assert.deepEqual(onlyStopped.nonTerminalWorkers, []);
    assert.deepEqual(onlyStopped.stoppedWaitingWorkers.sort(), ["worker-a", "worker-b"]);

    const mixed = evaluateSilentDeadlockState([
      {
        name: "worker-stopped",
        status: "idle",
        lifecycle: "active",
        hasNonTerminalTasks: true,
        stoppedWaiting: true,
      },
      {
        name: "worker-stuck",
        status: "pending_idle",
        lifecycle: "active",
        hasNonTerminalTasks: true,
      },
    ]);
    assert.equal(mixed.deadlocked, true);
    assert.deepEqual(mixed.nonTerminalWorkers, ["worker-stuck"]);
    assert.deepEqual(mixed.stoppedWaitingWorkers, ["worker-stopped"]);
  });

  it("DaemonPulseEngine.checkSilentDeadlock skips reconcile and alerts after >=15s for stoppedWaiting nodes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m104b-pulse-"));
    try {
      let nowMs = 1_000_000;
      let reconcileCalls = 0;
      let advisoryCalls = 0;
      const host: DaemonPulseHostLike = {
        getWorkersHealthSnapshot: () => [
          {
            name: "worker-stopped",
            profile: "worker",
            backend: "pi-rpc",
            status: "idle",
            lifecycle: "active",
            activeToolCount: 0,
            errorStreak: 0,
            retryStreak: 0,
            hasNonTerminalTasks: true,
            activeExecutionCount: 0,
            liveBgJobCount: 0,
            waitingAskCount: 0,
            stoppedWaiting: true,
          },
        ],
        reconcilePendingIdleTree: () => {
          reconcileCalls += 1;
        },
        deliverAdvisory: () => {
          advisoryCalls += 1;
        },
      };
      const engine = new DaemonPulseEngine({
        stateDir: dir,
        now: () => nowMs,
        host: () => host,
        deadlockThresholdMs: 15_000,
        enableSilentDeadlockWatch: false,
      });

      const first = await engine.checkSilentDeadlock();
      assert.equal(first.deadlocked, false);
      nowMs += 20_000;
      const second = await engine.checkSilentDeadlock();
      assert.equal(second.deadlocked, false);
      assert.equal(second.reconciled, false);
      assert.equal(second.alerted, false);
      assert.equal(reconcileCalls, 0);
      assert.equal(advisoryCalls, 0);

      engine.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluateTurnSettlement, DaemonSettlementController.settle, and createDaemonSettlementHook short-circuit stoppedWaiting", () => {
    const dir = mkdtempSync(join(tmpdir(), "m104b-settlement-"));
    try {
      const emptyTurnInput = {
        backend: "pi-rpc",
        profile: "worker",
        httpStatus: 200,
        toolCallCount: 0,
        outputTokens: 0,
        pendingAsk: false,
        pendingBackground: false,
        pendingSubtree: false,
      };
      // Sanity: without stoppedWaiting, empty turn hits soft_reject_empty_turn.
      const baseline = evaluateTurnSettlement(emptyTurnInput);
      assert.equal(baseline.action, "withhold_and_borrow");
      assert.equal(baseline.reason, "soft_reject_empty_turn");

      // With stoppedWaiting: pure settle / deliver, zero borrow mutation.
      const pureDecision = evaluateTurnSettlement({ ...emptyTurnInput, stoppedWaiting: true });
      assert.deepEqual(pureDecision, { action: "settle", reason: "stopped_waiting" });

      const controller = new DaemonSettlementController({
        stateDir: dir,
        selectNextModel: () => "openai/backup",
      });
      const ctrlDecision = controller.settle({ ...emptyTurnInput, stoppedWaiting: true });
      assert.deepEqual(ctrlDecision, { action: "settle", reason: "stopped_waiting" });
      assert.equal(controller.getState().activeBorrow, undefined);

      const hook = createDaemonSettlementHook(controller);
      assert.equal(
        hook({
          worker: "worker-a",
          backend: "pi-rpc",
          profile: "worker",
          httpStatus: 200,
          toolCallCount: 0,
          turnOutputTokens: 0,
          stoppedWaiting: true,
        } as any),
        "deliver",
      );
      assert.equal(
        hook({
          worker: "worker-a",
          backend: "pi-rpc",
          profile: "worker",
          httpStatus: 200,
          toolCallCount: 0,
          turnOutputTokens: 0,
          degenerationDetected: true,
          degenerationReason: "empty_loop",
          stoppedWaiting: true,
        } as any),
        "deliver",
      );
      assert.equal(controller.getState().activeBorrow, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
