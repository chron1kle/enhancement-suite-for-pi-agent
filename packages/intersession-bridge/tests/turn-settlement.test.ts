import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { DelegationStateStore } from "../src/state.ts";
import type { TurnSettledNotice, WorkerBinding } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

async function bindAndDispatch(manager: import("../src/worker-manager.ts").WorkerManager) {
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["edit", "write", "bash"] });
  await manager.dispatch({
    taskId: "T-500",
    worker: "w1",
    goal: "Refactor module",
    scope: "M1 boundary",
    acceptance: ["typecheck and tests pass"],
    replyTo: "lead-session",
  });
}

test("agent_settled delivers once with objective tool telemetry and persists the watermark", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => {
      notices.push(notice);
    },
  });
  await bindAndDispatch(manager);

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-edit",
    toolName: "edit",
    args: { path: "src/a.ts" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-edit",
    toolName: "edit",
    result: { content: [{ type: "text", text: "updated" }] },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-bash",
    toolName: "bash",
    args: { command: "npm run typecheck" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-bash",
    toolName: "bash",
    result: {
      content: [{ type: "text", text: "> tsc --noEmit\n0 errors" }],
      details: {},
      structuredContent: { output: "> tsc --noEmit\n0 errors", exit_code: 0 },
    },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "完成了重构，类型检查通过。" }],
      timestamp: 1_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(notices.length, 1);
  const notice = notices[0]!;
  assert.equal(notice.taskId, "T-500");
  assert.equal(notice.replyTo, "lead-session");
  assert.equal(notice.text, "完成了重构，类型检查通过。");
  assert.equal(notice.sourceTimestamp, 1_000);
  assert.equal(notice.telemetry.files[0]?.path, "src/a.ts");
  assert.equal(notice.telemetry.bash[0]?.command, "npm run typecheck");
  assert.equal(notice.telemetry.bash[0]?.exitCode, 0);
  assert.ok(notice.telemetry.bash[0]?.keyOutput?.includes("0 errors"));
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 1_000);
  assert.equal(store.getTask("T-500")?.status, "SETTLED");

  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "duplicate old turn" }],
      timestamp: 1_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, 1);
});

test("active status verification does not consume a later valid passive notification", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onTurnSettled: (notice) => {
      notices.push(notice);
    },
  });
  await bindAndDispatch(manager);

  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "first" }],
      timestamp: 2_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, 1);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 2_000);

  const before = store.getWorker("w1")?.lastProcessedOutputAt;
  await manager.status("w1");
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, before);

  await manager.dispatch({
    taskId: "T-501",
    worker: "w1",
    goal: "Second task",
    acceptance: ["settled"],
  });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "second" }],
      timestamp: 2_100,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, 2);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 2_100);
});

test("watermark survives state reload from branch entries", () => {
  const binding: WorkerBinding = {
    name: "w1",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
    lastProcessedOutputAt: 9_999,
  };
  const entries = [
    {
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 1, updatedAt: 10, deleted: false },
        workers: { w1: binding },
        tasks: {},
      },
    },
  ];
  const { store, context } = createFakeStore(entries);
  store.load(context);
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 9_999);
  const fresh = new DelegationStateStore({
    appendEntry: () => {},
  } as unknown as ExtensionAPI);
  fresh.load(context);
  assert.equal(fresh.getWorker("w1")?.lastProcessedOutputAt, 9_999);
});
