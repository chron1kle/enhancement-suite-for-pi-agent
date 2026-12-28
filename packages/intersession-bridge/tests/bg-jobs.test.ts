import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { ManagedBackgroundManager } from "../src/bg-manager.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for background job state");
}

const nodeCommand = (script: string) => `"${process.execPath}" -e "${script}"`;

test("bg_run / bg_status / bg_stop use real short commands, log tails, and shutdown cleanup", async () => {
  const finished: string[] = [];
  const bg = new ManagedBackgroundManager({
    onJobFinished: (job) => void finished.push(job.id),
  });

  const short = bg.run(nodeCommand("process.stdout.write('hello-bg')"), "short");
  assert.equal(short.status, "running");
  assert.ok(short.logPath.includes("pi-bg-short"));
  await waitUntil(async () => (await bg.status(short.id, 0)).job?.status !== "running");
  const shortStatus = await bg.status(short.id, 10);
  assert.equal(shortStatus.job?.exitCode, 0);
  assert.ok(shortStatus.job?.tail?.some((line) => line.includes("hello-bg")));
  assert.deepEqual(finished, [short.id]);

  const long = bg.run(nodeCommand("setTimeout(() => {}, 10000)"), "long");
  assert.equal((await bg.status(undefined, 0)).activeJobs.length, 1);
  const stopped = bg.stop(long.id);
  assert.equal(stopped.status, "stopped");
  assert.equal((await bg.status(undefined, 0)).activeJobs.length, 0);
  assert.deepEqual(finished, [short.id]);

  const survivor = bg.run(nodeCommand("setTimeout(() => {}, 10000)"), "survivor");
  bg.shutdown();
  assert.equal(bg.status(survivor.id, 0) instanceof Promise, true);
  assert.equal((await bg.status(survivor.id, 0)).job?.status, "stopped");
  assert.deepEqual(finished, [short.id]);
});

test("agent_settled maps active managed jobs to pending_idle and back to idle", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => void notices.push(notice),
    allowedWorkerTools: ["bg_run", "bg_status"],
    defaultTools: ["bg_run", "bg_status"],
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["bg_run", "bg_status"] });
  await manager.dispatch({
    taskId: "T-BG",
    worker: "w1",
    goal: "Run a long build",
    acceptance: ["pending_idle then idle"],
    replyTo: "proxy",
  });

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-bg",
    toolName: "bg_run",
    args: { command: "npm run build" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg",
    toolName: "bg_run",
    result: {
      content: [{ type: "text", text: "started" }],
      details: {
        job: { id: "bg-1", label: "build", command: "npm run build", status: "running" },
        activeJobs: [{ id: "bg-1", label: "build", command: "npm run build", status: "running" }],
      },
      structuredContent: {
        activeJobs: [{ id: "bg-1", label: "build", command: "npm run build", status: "running" }],
      },
    },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Build is still running." }],
      timestamp: 1_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(store.getWorker("w1")?.status, "pending_idle");
  assert.equal(manager.getStatusSummary().pendingIdle, 1);
  assert.deepEqual(manager.getActiveBgJobs("w1").map((job) => job.id), ["bg-1"]);
  assert.equal(store.getTask("T-BG")?.workerState, "pending_idle");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0]?.pendingJobs?.map((job) => job.id), ["bg-1"]);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 1_000);

  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg-status",
    toolName: "bg_status",
    result: { details: { activeJobs: [], job: { id: "bg-1", status: "exited", exitCode: 0 } } },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Build finished." }],
      timestamp: 2_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(store.getWorker("w1")?.status, "idle");
  assert.equal(manager.getActiveBgJobs("w1").length, 0);
  assert.equal(notices.length, 2);
  assert.equal(notices[1]?.pendingJobs, undefined);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 2_000);
});

test("delegation-bg-state entries converge pending_idle to idle without a second SETTLED notice", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => void notices.push(notice),
    allowedWorkerTools: ["bg_run"],
    defaultTools: ["bg_run"],
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["bg_run"] });
  await manager.dispatch({
    taskId: "T-BG-STATE",
    worker: "w1",
    goal: "Run a background job and settle",
    acceptance: ["bg-state entry converges to idle"],
    replyTo: "proxy",
  });

  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bg",
    toolName: "bg_run",
    result: {
      details: {
        activeJobs: [{ id: "bg-9", status: "running", command: "long job" }],
      },
    },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "running" }], timestamp: 1_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getWorker("w1")?.status, "pending_idle");
  assert.equal(notices.length, 1);

  mock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-9", status: "exited", exitCode: 0 }] },
    },
  } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(store.getWorker("w1")?.status, "idle");
  assert.equal(manager.getActiveBgJobs("w1").length, 0);
  assert.equal(notices.length, 1, "CustomEntry must not create a second SETTLED notice");
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 1_000);
});
