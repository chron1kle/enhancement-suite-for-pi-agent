import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { TurnSettledNotice, WorkerAskNotice } from "../src/types.ts";
import { formatAskUserTitle } from "../src/worker-tools.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

async function bindAndDispatch(manager: ReturnType<typeof createManager>) {
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({
    taskId: "T-ASK",
    worker: "w1",
    goal: "Need a human decision",
    acceptance: ["answer resumed the run"],
    replyTo: "proxy",
  });
}

function askEvent(
  requestId: string,
  title: string,
  options?: string[],
  method = "select",
): JsonAgentSessionEvent {
  return {
    type: "extension_ui_request",
    id: requestId,
    method,
    title,
    ...(options ? { options } : {}),
  } as unknown as JsonAgentSessionEvent;
}

test("ask_user request suspends the worker and worker_answer resumes it through RPC", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const asks: WorkerAskNotice[] = [];
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onWorkerAsk: (ask) => void asks.push(ask),
    onTurnSettled: (notice) => void notices.push(notice),
  });
  await bindAndDispatch(manager);

  mock.emit(
    askEvent(
      "req-1",
      formatAskUserTitle("Use plan A or B?", { urgency: "high", allowFreeText: true }),
      ["A", "B"],
    ),
  );

  assert.equal(store.getWorker("w1")?.status, "waiting_ask_tool");
  assert.equal(manager.getStatusSummary().pendingIdle, 1);
  assert.equal(asks.length, 1);
  assert.deepEqual(
    {
      requestId: asks[0]?.requestId,
      taskId: asks[0]?.taskId,
      question: asks[0]?.question,
      urgency: asks[0]?.urgency,
      method: asks[0]?.method,
      source: asks[0]?.source,
      options: asks[0]?.options,
    },
    {
      requestId: "req-1",
      taskId: "T-ASK",
      question: "Use plan A or B?",
      urgency: "high",
      method: "select",
      source: "ask_user",
      options: ["A", "B"],
    },
  );

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-ask",
    toolName: "ask_user",
    args: { question: "Use plan A or B?" },
  } as unknown as JsonAgentSessionEvent);
  const answered = await manager.answerAsk("w1", { answer: "B, with a small change", requestId: "req-1" });
  assert.equal(answered.requestId, "req-1");
  assert.deepEqual(mock.uiResponses, [
    { requestId: "req-1", payload: { value: "B, with a small change" } },
  ]);
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");
  assert.equal(manager.getPendingAsks("w1").length, 0);

  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-ask",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "B, with a small change" }] },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Proceeding with B." }],
      timestamp: 1_000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.text, "Proceeding with B.");
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 1_000);
});

test("unexpected blocking UI requests are recorded, cancellable, and need requestId when ambiguous", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const asks: WorkerAskNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onWorkerAsk: (ask) => void asks.push(ask),
  });
  await bindAndDispatch(manager);

  mock.emit(askEvent("req-a", "Delete file?", undefined, "confirm"));
  mock.emit(askEvent("req-b", "Which port?", ["3000", "4000"], "select"));
  assert.equal(store.getWorker("w1")?.status, "waiting_ask_tool");
  assert.equal(asks.length, 2);
  assert.equal(asks[0]?.source, "ui-fallback");
  assert.equal(asks[0]?.question, "Delete file?");

  await assert.rejects(manager.answerAsk("w1", { answer: "yes" }), /supply requestId/);
  const cancelled = await manager.answerAsk("w1", { requestId: "req-a", cancel: true });
  assert.equal(cancelled.requestId, "req-a");
  assert.deepEqual(mock.uiResponses[0], { requestId: "req-a", payload: { cancelled: true } });
  assert.equal(manager.getPendingAsks("w1").length, 1);

  await manager.answerAsk("w1", { answer: "3000" });
  assert.deepEqual(mock.uiResponses[1], { requestId: "req-b", payload: { value: "3000" } });
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");
  assert.equal(manager.getPendingAsks("w1").length, 0);
});

test("non-dialog UI requests do not suspend the worker", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await bindAndDispatch(manager);
  mock.emit({
    type: "extension_ui_request",
    id: "notify-1",
    method: "notify",
    message: "working",
  } as unknown as JsonAgentSessionEvent);
  assert.equal(manager.getPendingAsks().length, 0);
  assert.notEqual(store.getWorker("w1")?.status, "waiting_ask_tool");
});

test("confirm UI requests receive protocol-correct boolean responses", async () => {
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await bindAndDispatch(manager);

  mock.emit(askEvent("confirm-1", "Apply the migration?", undefined, "confirm"));
  await manager.answerAsk("w1", { answer: "yes", requestId: "confirm-1" });
  assert.deepEqual(mock.uiResponses[0], { requestId: "confirm-1", payload: { confirmed: true } });

  mock.emit(askEvent("confirm-2", "Overwrite?", undefined, "confirm"));
  await manager.answerAsk("w1", { answer: "no", requestId: "confirm-2" });
  assert.deepEqual(mock.uiResponses[1], { requestId: "confirm-2", payload: { confirmed: false } });

  mock.emit(askEvent("confirm-3", "Proceed?", undefined, "confirm"));
  await assert.rejects(
    manager.answerAsk("w1", { answer: "maybe", requestId: "confirm-3" }),
    /boolean answer/,
  );
  assert.equal(manager.getPendingAsks("w1").length, 1);
  await manager.answerAsk("w1", { requestId: "confirm-3", cancel: true });
  assert.deepEqual(mock.uiResponses[2], { requestId: "confirm-3", payload: { cancelled: true } });
});
