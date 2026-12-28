import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { TurnSettledNotice } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

/**
 * Helpers below mirror the shapes emitted by Pi's real RPC stdout protocol:
 * - tool_execution_start/end carry `toolCallId`, `toolName`, `args` / `result`, `isError`
 * - bash results put the exit status in `result.structuredContent.exit_code`
 * - `turn_start` fires once per LLM round-trip, including after every tool batch
 */
function emitEvent(mock: { emit: (event: JsonAgentSessionEvent) => void }, event: Record<string, unknown>): void {
  mock.emit(event as unknown as JsonAgentSessionEvent);
}

function emitAgentStart(mock: { emit: (event: JsonAgentSessionEvent) => void }): void {
  emitEvent(mock, { type: "agent_start" });
}

function emitTurnStart(mock: { emit: (event: JsonAgentSessionEvent) => void }, turnIndex: number): void {
  emitEvent(mock, { type: "turn_start", turnIndex, timestamp: Date.now() });
}

function emitToolStart(
  mock: { emit: (event: JsonAgentSessionEvent) => void },
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
): void {
  emitEvent(mock, { type: "tool_execution_start", toolCallId, toolName, args });
}

function emitBashEnd(
  mock: { emit: (event: JsonAgentSessionEvent) => void },
  toolCallId: string,
  textOutput: string,
  exitCode: number,
): void {
  emitEvent(mock, {
    type: "tool_execution_end",
    toolCallId,
    toolName: "bash",
    result: {
      content: [{ type: "text", text: textOutput }],
      details: {},
      structuredContent: {
        output: textOutput,
        truncated: false,
        exit_code: exitCode,
        wall_time_seconds: 0.2,
      },
    },
    isError: exitCode !== 0,
    durationMs: 200,
  });
}

function emitSettlement(
  mock: { emit: (event: JsonAgentSessionEvent) => void },
  text: string,
  timestamp: number,
): void {
  emitEvent(mock, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: "stop",
    },
  });
  emitEvent(mock, { type: "agent_settled", aborted: false });
}

async function bindAndDispatch(manager: import("../src/worker-manager.ts").WorkerManager): Promise<void> {
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read", "bash", "edit", "write", "ls"] });
  await manager.dispatch({
    taskId: "T-TELEMETRY",
    worker: "w1",
    goal: "Smoke test objective telemetry",
    acceptance: ["bash + file telemetry present in SETTLED notice"],
    replyTo: "proxy",
  });
}

test("real Pi RPC multi-turn run keeps bash telemetry from every tool round-trip until agent_settled", async () => {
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

  // Turn 0: first assistant asks for git status; bash fails with exit 128.
  emitAgentStart(mock);
  emitTurnStart(mock, 0);
  emitToolStart(mock, "tc-1", "bash", { command: "git status --short" });
  emitBashEnd(
    mock,
    "tc-1",
    "fatal: not a git repository (or any of the parent directories): .git\nCommand exited with code 128",
    128,
  );

  // Turn 1: Pi emits a new turn_start AFTER the tool batch; telemetry must survive.
  emitTurnStart(mock, 1);
  emitToolStart(mock, "tc-2", "ls", { path: "." });
  emitEvent(mock, {
    type: "tool_execution_end",
    toolCallId: "tc-2",
    toolName: "ls",
    result: { content: [{ type: "text", text: "node_modules/ package-lock.json" }] },
    isError: false,
  });

  // Turn 2: a successful bash command with exit_code 0 (no `isError` on the event).
  emitTurnStart(mock, 2);
  emitToolStart(mock, "tc-3", "bash", { command: "npm run typecheck" });
  emitBashEnd(mock, "tc-3", "> typecheck\n> tsc --noEmit\n0 errors", 0);

  // Turn 3: final assistant reply; NO tools in this turn (this used to wipe the buffer).
  emitTurnStart(mock, 3);
  emitSettlement(mock, "完成了检查。", 5_000);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(notices.length, 1);
  const telemetry = notices[0]!.telemetry;
  assert.deepEqual(
    telemetry.bash.map((bash) => ({ command: bash.command, exitCode: bash.exitCode, isError: bash.isError })),
    [
      { command: "git status --short", exitCode: 128, isError: true },
      { command: "npm run typecheck", exitCode: 0, isError: undefined },
    ],
  );
  assert.ok(telemetry.bash[0]!.keyOutput?.includes("not a git repository"));
  assert.ok(telemetry.bash[1]!.keyOutput?.includes("0 errors"));
  assert.equal(telemetry.tools.length, 3);
  assert.deepEqual(
    telemetry.tools.map((tool) => tool.toolName),
    ["bash", "ls", "bash"],
  );
  assert.equal(store.getWorker("w1")?.lastProcessedOutputAt, 5_000);
  assert.equal(store.getTask("T-TELEMETRY")?.status, "SETTLED");

  // Duplicate settlement must not produce a second delivery (watermark intact).
  emitSettlement(mock, "duplicate", 5_000);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, 1);
});

test("real Pi RPC edit/write telemetry records successful paths and drops failed edits", async () => {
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

  emitAgentStart(mock);
  emitTurnStart(mock, 0);

  // Real edit args: { path, edits: [...] }
  emitToolStart(mock, "tc-edit", "edit", {
    path: "src/a.ts",
    edits: [{ oldText: "old", newText: "new" }],
  });
  emitEvent(mock, {
    type: "tool_execution_end",
    toolCallId: "tc-edit",
    toolName: "edit",
    result: { content: [{ type: "text", text: "Updated src/a.ts" }], details: { patch: "***" } },
    isError: false,
  });

  // Real write args: { path, content }
  emitToolStart(mock, "tc-write", "write", { path: "src/b.ts", content: "export const b = 1;\n" });
  emitEvent(mock, {
    type: "tool_execution_end",
    toolCallId: "tc-write",
    toolName: "write",
    result: { content: [{ type: "text", text: "Wrote src/b.ts" }] },
    isError: false,
  });

  // Failed edit must NOT count as an observed file change.
  emitToolStart(mock, "tc-fail", "edit", {
    path: "src/missing.ts",
    edits: [{ oldText: "x", newText: "y" }],
  });
  emitEvent(mock, {
    type: "tool_execution_end",
    toolCallId: "tc-fail",
    toolName: "edit",
    result: { content: [{ type: "text", text: "File not found" }], isError: true },
    isError: true,
  });

  emitTurnStart(mock, 1);
  emitSettlement(mock, "文件已更新。", 6_000);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(notices.length, 1);
  const files = notices[0]!.telemetry.files;
  assert.deepEqual(
    files.map((file) => ({ path: file.path, action: file.action })),
    [
      { path: "src/a.ts", action: "edit" },
      { path: "src/b.ts", action: "write" },
    ],
  );
  assert.ok(!files.some((file) => file.path === "src/missing.ts"));
});
