import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  isPidAlive,
  killDescendantProcesses,
  killProcessTreeAsync,
} from "../src/process-probe.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { setActivePauseClock } from "../src/stw-pause.ts";
import { DEFAULT_RUNNING_TOOL_TIMEOUT_MS } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
} from "./helpers.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await delay(10);
  }
}

test("M10.6 running_tool watchdog: default is 20m, fires timeout meltdown with subtree kill before abort, and notifies parent", async () => {
  assert.equal(DEFAULT_RUNNING_TOOL_TIMEOUT_MS, 20 * 60 * 1000);

  const dir = mkdtempSync(join(tmpdir(), "pi-m106-tool-timeout-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  setActivePauseClock(undefined);
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sessionFile = join(dir, "leaf.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const callOrder: string[] = [];
    const abortedNotices: Array<{ taskId: string; worker: string; reason?: string }> = [];
    const mock = createMockRpcClient({ isStreaming: true });
    const origAbort = mock.client.abort.bind(mock.client);
    mock.client.abort = async () => {
      callOrder.push("adapter.abort");
      await origAbort();
    };
    const fakePid = process.pid + 10_000;
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      runningToolTimeoutMs: 60,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      killToolSubtree: async (pid, workerName) => {
        callOrder.push(`killToolSubtree:${workerName}:${pid}`);
        return { killedPids: [fakePid + 1, fakePid + 2], probeOk: true };
      },
      onTaskAborted: (notice) => {
        abortedNotices.push({ taskId: notice.taskId, worker: notice.worker, reason: notice.reason });
      },
      createAdapter: () => {
        const adapter = createPiRpcAdapter(mock.client);
        adapter.getPid = () => fakePid;
        return adapter;
      },
    });

    await manager.bind({ name: "leaf-1", cwd: dir, profile: "worker", sessionFile });
    await manager.dispatch({
      taskId: "T-HANG",
      worker: "leaf-1",
      goal: "run command",
      acceptance: ["done"],
    });
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-hang",
      toolName: "bash",
      args: { command: "find /" },
    } as unknown as JsonAgentSessionEvent);

    await waitUntil(() => store.getTask("T-HANG")?.status === "ABORTED", 2_000);
    assert.deepEqual(callOrder, [`killToolSubtree:leaf-1:${fakePid}`, "adapter.abort"]);
    assert.equal(store.getWorker("leaf-1")?.status, "idle");
    assert.match(store.getTask("T-HANG")?.lastError ?? "", /running_tool timeout exceeded.*bash.*tc-hang/i);
    assert.equal(abortedNotices.length, 1);
    assert.equal(abortedNotices[0]!.taskId, "T-HANG");

    await manager.stopAll();
  } finally {
    setActivePauseClock(undefined);
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 running_tool watchdog: /freeze pauses logical clock, tool_execution_end cancels timer, tool switch resets, ask_user exempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-tool-freeze-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  let paused = false;
  let offset = 0;
  let pausedStart = 0;
  setActivePauseClock({
    isPaused: () => paused,
    getPausedOffsetMs: (now) => {
      const ts = now ?? Date.now();
      return paused ? offset + Math.max(0, ts - pausedStart) : offset;
    },
  });
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sessionFile = join(dir, "leaf.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    let abortCalls = 0;
    const mock = createMockRpcClient({ isStreaming: true });
    mock.client.abort = async () => {
      abortCalls += 1;
    };
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      runningToolTimeoutMs: 80,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      createAdapter: () => createPiRpcAdapter(mock.client),
    });

    await manager.bind({ name: "leaf-f", cwd: dir, profile: "worker", sessionFile });
    await manager.dispatch({
      taskId: "T-FREEZE",
      worker: "leaf-f",
      goal: "tool lifecycle",
      acceptance: ["done"],
    });

    // 1. Normal tool completion cancels watchdog (0 aborts).
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-ok",
      toolName: "bash",
      args: { command: "echo ok" },
    } as unknown as JsonAgentSessionEvent);
    await delay(25);
    mock.emit({
      type: "tool_execution_end",
      toolCallId: "tc-ok",
      toolName: "bash",
      result: "ok",
      isError: false,
    } as unknown as JsonAgentSessionEvent);
    await delay(110);
    assert.equal(abortCalls, 0, "completed tool must cancel running_tool watchdog");

    // 2. ask_user must never trigger tool timeout.
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-ask",
      toolName: "ask_user",
      args: { question: "continue?" },
    } as unknown as JsonAgentSessionEvent);
    await delay(120);
    assert.equal(abortCalls, 0, "ask_user must be exempt from running_tool timeout");
    mock.emit({
      type: "tool_execution_end",
      toolCallId: "tc-ask",
      toolName: "ask_user",
      result: "yes",
      isError: false,
    } as unknown as JsonAgentSessionEvent);

    // 3. /freeze freezes logical clock so watchdog does NOT misfire while paused, then fires after unfreeze.
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-frz",
      toolName: "bash",
      args: { command: "sleep 10" },
    } as unknown as JsonAgentSessionEvent);
    await delay(25);
    paused = true;
    pausedStart = Date.now();
    await delay(180);
    assert.equal(abortCalls, 0, "watchdog must NOT misfire while /freeze is active");
    assert.equal(store.getTask("T-FREEZE")?.status, "RUNNING");

    offset += Math.max(0, Date.now() - pausedStart);
    paused = false;
    await waitUntil(() => store.getTask("T-FREEZE")?.status === "ABORTED", 2_000);
    assert.equal(abortCalls, 1);

    await manager.stopAll();
  } finally {
    setActivePauseClock(undefined);
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 running_tool watchdog: binding.timeout='0s' disables; stopWorker invokes killProcessTree before adapter.stop()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-tool-disable-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  setActivePauseClock(undefined);
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sessionFile = join(dir, "leaf.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const stopOrder: string[] = [];
    const mock = createMockRpcClient({ isStreaming: false });
    const origStop = mock.client.stop.bind(mock.client);
    mock.client.stop = async () => {
      stopOrder.push("adapter.stop");
      await origStop();
    };
    const fakePid = process.pid + 20_000;
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      runningToolTimeoutMs: 50,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      killProcessTree: async (pid, workerName) => {
        stopOrder.push(`killProcessTree:${workerName}:${pid}`);
      },
      createAdapter: () => {
        const adapter = createPiRpcAdapter(mock.client);
        adapter.getPid = () => fakePid;
        return adapter;
      },
    });

    await manager.bind({
      name: "leaf-off",
      cwd: dir,
      profile: "worker",
      sessionFile,
      timeout: "0s",
    });
    await manager.dispatch({
      taskId: "T-OFF",
      worker: "leaf-off",
      goal: "no timeout",
      acceptance: ["done"],
    });
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-off",
      toolName: "bash",
      args: { command: "long" },
    } as unknown as JsonAgentSessionEvent);
    await delay(110);
    assert.equal(store.getTask("T-OFF")?.status, "RUNNING", "timeout='0s' disables watchdog");

    await manager.unbind("leaf-off", { mode: "suspend" });
    assert.deepEqual(stopOrder, [`killProcessTree:leaf-off:${fakePid}`, "adapter.stop"]);
  } finally {
    setActivePauseClock(undefined);
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 running_tool watchdog: non-task stalled turn kills subtree, aborts, marks error, and notifies parent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-tool-nontask-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  setActivePauseClock(undefined);
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sessionFile = join(dir, "leaf.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const mock = createMockRpcClient({ isStreaming: true });
    let subtreeKilled = 0;
    let aborted = 0;
    const errorNotices: Array<{ worker: string; errorMessage: string; category?: string }> = [];
    mock.client.abort = async () => {
      aborted += 1;
    };
    const fakePid = process.pid + 30_000;
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      runningToolTimeoutMs: 50,
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      killToolSubtree: async () => {
        subtreeKilled += 1;
        return { killedPids: [fakePid + 1], probeOk: true };
      },
      onWorkerError: (notice) => {
        errorNotices.push({
          worker: notice.worker,
          errorMessage: notice.errorMessage,
          category: notice.classifiedError?.category,
        });
      },
      createAdapter: () => {
        const adapter = createPiRpcAdapter(mock.client);
        adapter.getPid = () => fakePid;
        return adapter;
      },
    });

    await manager.bind({ name: "leaf-nt", cwd: dir, profile: "worker", sessionFile });
    mock.emit({
      type: "tool_execution_start",
      toolCallId: "tc-nt",
      toolName: "bash",
      args: { command: "hang" },
    } as unknown as JsonAgentSessionEvent);

    await waitUntil(() => store.getWorker("leaf-nt")?.status === "error", 2_000);
    assert.equal(subtreeKilled, 1);
    assert.equal(aborted, 1);
    assert.equal(errorNotices.length, 1);
    assert.equal(errorNotices[0]!.category, "TIMEOUT");
    assert.match(errorNotices[0]!.errorMessage, /running_tool timeout exceeded/i);

    await manager.stopAll();
  } finally {
    setActivePauseClock(undefined);
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 process-probe tree kill: enforces PID safety guards, kills grandchildren deepest-first, and kills a real disposable child tree", async () => {
  // Safety guards: never kill invalid PID or host PID.
  assert.equal(await killProcessTreeAsync(0), false);
  assert.equal(await killProcessTreeAsync(-5), false);
  assert.equal(await killProcessTreeAsync(process.pid), false);
  assert.deepEqual(await killDescendantProcesses(0), { killedPids: [], probeOk: false });
  assert.deepEqual(await killDescendantProcesses(process.pid), { killedPids: [], probeOk: false });

  // Lineage filtering + reverse BFS ordering (grandchildren killed before parent shell).
  const killed: number[] = [];
  const res = await killDescendantProcesses(5000, {
    prober: async () => ({
      alive: true,
      childPids: [5000, process.pid, -1, 5001, 5002, 5001, 5003],
      cpuTimeMs: 0,
      ioBytes: 0,
      probeOk: true,
    }),
    killTree: async (pid) => {
      killed.push(pid);
    },
  });
  assert.deepEqual(killed, [5003, 5002, 5001]);
  assert.deepEqual(res, { killedPids: [5003, 5002, 5001], probeOk: true });

  // Real isolated disposable child process tree sanity check.
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore", windowsHide: true },
  );
  assert.ok(child.pid && child.pid > 0 && child.pid !== process.pid);
  try {
    assert.equal(isPidAlive(child.pid), true);
    const ok = await killProcessTreeAsync(child.pid);
    assert.equal(ok, true);
    await waitUntil(() => !isPidAlive(child.pid!), 3_000);
  } finally {
    if (child.pid && isPidAlive(child.pid)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already dead.
      }
    }
  }
});
