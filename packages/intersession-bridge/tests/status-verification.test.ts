import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { WorkerBinding } from "../src/types.ts";
import {
  createDelegationLiveWidget,
  formatDelegationFooterStatus,
} from "../src/tui-panel.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

function createFakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function workerBinding(name: string, status: WorkerBinding["status"]): WorkerBinding {
  const now = Date.now();
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read", "bash"],
    backend: "pi-rpc",
    profile: "worker",
    status,
    children: [],
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: now - 1_000,
  };
}

test("verifyWorkers reconciles offline drift when the state table has no live runtime", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  store.setWorker("ghost-worker", workerBinding("ghost-worker", "waiting_llm"));

  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  const results = await manager.verifyWorkers();

  assert.equal(results.length, 1);
  assert.equal(results[0]!.previousStatus, "waiting_llm");
  assert.equal(results[0]!.status, "offline");
  assert.equal(results[0]!.reconciled, true);
  assert.equal(store.getWorker("ghost-worker")?.status, "offline");
});

test("tracks waiting_llm -> running_tool -> waiting_llm -> idle from native events", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const mock = createMockRpcClient({ isStreaming: true });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read", "bash"] });
  await manager.dispatch({
    taskId: "T-100",
    worker: "w1",
    goal: "Run checks",
    acceptance: ["checks pass"],
    replyTo: "proxy",
  });

  assert.equal(store.getWorker("w1")?.status, "waiting_llm");

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "bash",
    args: { command: "npm test" },
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("w1")?.status, "running_tool");

  let verified = await manager.verifyWorkers("w1");
  assert.equal(verified[0]!.status, "running_tool");
  assert.ok(verified[0]!.rpcStatus.includes("running_tool"));

  mock.emit({
    type: "tool_execution_end",
    toolCallId: "tc-1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } },
    isError: false,
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");

  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getWorker("w1")?.status, "idle");

  const summary = manager.getStatusSummary();
  assert.equal(summary.completeIdle, 1);
  const footer = formatDelegationFooterStatus(summary, false, createFakeTheme());
  assert.ok(footer?.includes("idle: 1"));
  assert.ok(footer?.includes("updated:"));
});

test("surfaces provider errors as objective error state", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({
    taskId: "T-300",
    worker: "w1",
    goal: "Analyze logs",
    acceptance: ["error surfaced"],
    replyTo: "proxy",
  });

  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      timestamp: 1_000,
      stopReason: "error",
      errorMessage: "429 Too Many Requests",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(store.getWorker("w1")?.status, "error");
  assert.equal(store.getWorker("w1")?.lastError, "Error: 429 Too Many Requests");
});

test("live widget renders collapsed summary and expanded tail output", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const mock = createMockRpcClient({ isStreaming: true });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read", "bash"] });
  await manager.dispatch({
    taskId: "T-200",
    worker: "w1",
    goal: "Check test suite",
    acceptance: ["tests pass"],
    replyTo: "proxy",
  });

  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "bash",
    args: { command: "npm test" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "tool_execution_update",
    toolCallId: "tc-1",
    toolName: "bash",
    args: { command: "npm test" },
    partialResult: { content: [{ type: "text", text: "running 1/5\nrunning 2/5" }] },
  } as unknown as JsonAgentSessionEvent);

  let expanded = false;
  let notify: (() => void) | undefined;
  const fakeTui = { requestRender: () => {} } as unknown as TUI;
  const widget = createDelegationLiveWidget(
    fakeTui,
    createFakeTheme(),
    () => ({
      summary: manager.getStatusSummary(),
      workers: manager.getPanelEntries(5),
      expanded,
      tailLines: 5,
      rootActor: manager.getRootActor(),
      rootBusy: false,
      activeSessionTarget: manager.getRootActor(),
      suppressed: false,
    }),
    (listener) => {
      notify = listener;
      return () => {};
    },
  );

  const collapsedLines = widget.render(120);
  assert.equal(collapsedLines.length, 1);
  assert.ok(collapsedLines[0]!.includes("1 active, 0 pending-idle, 0 idle"));
  assert.ok(collapsedLines[0]!.includes("Ctrl+Alt+O expand"));

  expanded = true;
  notify?.();
  const expandedLines = widget.render(160);
  assert.equal(expandedLines.length, 3);
  assert.ok(expandedLines[0]!.includes("[1-2/2]"));
  assert.ok(expandedLines[1]!.includes(manager.getRootActor()));
  assert.ok(expandedLines[2]!.includes("w1"));
  assert.ok(expandedLines[2]!.includes("running-tool"));
  assert.ok(expandedLines[2]!.includes("running 2/5"));

  widget.dispose();
  await manager.stopAll();
});
