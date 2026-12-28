import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  sanitizeTerminalLine,
  WorkerLiveTracker,
} from "../src/live-output.ts";

test("strips ANSI escape sequences and control characters", () => {
  const cleaned = sanitizeTerminalLine("\u001b[32mPASS\u001b[0m tests/foo.test.ts\r");
  assert.equal(cleaned, "PASS tests/foo.test.ts");
});

test("tracks streaming tool calls, partial updates, and text deltas with tail limit", () => {
  const tracker = new WorkerLiveTracker(20);
  tracker.onTaskDispatched("code-worker", "T-1", "Inspect IPA signature");

  tracker.onEvent(
    "code-worker",
    {
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "python inspect_ipa.py" },
    } as unknown as JsonAgentSessionEvent,
    "T-1",
  );

  tracker.onEvent(
    "code-worker",
    {
      type: "tool_execution_update",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "python inspect_ipa.py" },
      partialResult: {
        content: [{ type: "text", text: "line 1\nline 2\nline 3" }],
        details: {},
      },
    } as unknown as JsonAgentSessionEvent,
    "T-1",
  );

  let snap = tracker.getSnapshot("code-worker", 4);
  assert.equal(snap.activity, "$ python inspect_ipa.py");
  assert.deepEqual(snap.lines, [
    "→ $ python inspect_ipa.py",
    "line 1",
    "line 2",
    "line 3",
  ]);

  tracker.onEvent(
    "code-worker",
    {
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      result: {
        content: [{ type: "text", text: "TeamID: ABC123\nType: Ad Hoc" }],
        details: {},
      },
      isError: false,
    } as unknown as JsonAgentSessionEvent,
    "T-1",
  );

  tracker.onEvent(
    "code-worker",
    {
      type: "message_update",
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Parsing done" },
    } as unknown as JsonAgentSessionEvent,
    "T-1",
  );

  snap = tracker.getSnapshot("code-worker", 3);
  assert.deepEqual(snap.lines, [
    "TeamID: ABC123",
    "Type: Ad Hoc",
    "Parsing done",
  ]);
});

test("captures HTTP/provider errors, retries, extension UI notices, compaction, and stderr", () => {
  const tracker = new WorkerLiveTracker(30);
  tracker.onTaskDispatched("w1", "T-2", "Call model");

  tracker.onEvent(
    "w1",
    {
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: "HTTP 429 rate limit",
    } as unknown as JsonAgentSessionEvent,
    "T-2",
  );
  tracker.onEvent(
    "w1",
    {
      type: "auto_retry_end",
      success: false,
      attempt: 3,
      finalError: "HTTP 429 rate limit exceeded",
    } as unknown as JsonAgentSessionEvent,
    "T-2",
  );
  tracker.onEvent(
    "w1",
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
      },
    } as unknown as JsonAgentSessionEvent,
    "T-2",
  );
  tracker.onEvent(
    "w1",
    { type: "agent_settled" } as unknown as JsonAgentSessionEvent,
    "T-2",
  );

  let snap = tracker.getSnapshot("w1", 10);
  assert.ok(snap.lines.some((l) => l.includes("Retrying (1/3)")));
  assert.ok(snap.lines.some((l) => l.includes("Retry failed")));
  assert.ok(snap.lines.some((l) => l.includes("Error: 429 Too Many Requests")));
  assert.ok(snap.activity.includes("429 Too Many Requests"));

  tracker.onEvent(
    "w1",
    {
      type: "extension_ui_request",
      method: "notify",
      notifyType: "warning",
      message: "Quota running low",
    } as unknown as JsonAgentSessionEvent,
  );
  tracker.ingestStderr("w1", "Unhandled warning on stderr\n");

  snap = tracker.getSnapshot("w1", 10);
  assert.ok(snap.lines.some((l) => l.includes("Quota running low")));
  assert.ok(snap.lines.some((l) => l.includes("[stderr] Unhandled warning on stderr")));
});

test("syncFromMessages reconstructs TUI tail across assistant text, tool errors, bash, and terminal errors", () => {
  const tracker = new WorkerLiveTracker(30);
  tracker.syncFromMessages("w2", [
    { role: "user", content: "Run tests" },
    {
      role: "bashExecution",
      command: "npm test",
      output: "FAIL foo.test.ts",
      exitCode: 1,
    },
    {
      role: "toolResult",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Command exited with code 1" }],
    },
    {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
  ]);

  const snap = tracker.getSnapshot("w2", 10);
  assert.ok(snap.lines.some((l) => l.includes("$ npm test")));
  assert.ok(snap.lines.some((l) => l.includes("✗ bash failed: Command exited with code 1")));
  assert.ok(snap.lines.some((l) => l.includes("Error: 503 Service Unavailable")));
});

test("tracks synthetic agy-cli tool calls, text_delta lastDeltaAt refresh, and message_end dedup", () => {
  const tracker = new WorkerLiveTracker(30);
  tracker.onTaskDispatched("agy-w", "T-AGY", "Inspect repo");

  tracker.onEvent(
    "agy-w",
    {
      type: "tool_execution_start",
      toolCallId: "agy-t1-step-2",
      toolName: "read_file",
      args: { AbsolutePath: "src/agy-adapter.ts", StartLine: 25 },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  let snap = tracker.getSnapshot("agy-w", 10);
  assert.equal(snap.activity, "read_file src/agy-adapter.ts:25");
  assert.ok(typeof snap.lastDeltaAt === "number");
  assert.ok(snap.lines.includes("→ read_file src/agy-adapter.ts:25"));

  tracker.onEvent(
    "agy-w",
    {
      type: "tool_execution_end",
      toolCallId: "agy-t1-step-2",
      toolName: "read_file",
      isError: false,
      durationMs: 450,
      result: { content: [{ type: "text", text: "export const DEFAULT_AGY_TIMEOUT = \"24h\";" }] },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  snap = tracker.getSnapshot("agy-w", 10);
  assert.equal(snap.activity, "running #T-AGY");
  assert.ok(snap.lines.some((l) => l.includes('DEFAULT_AGY_TIMEOUT = "24h"')));

  tracker.onEvent(
    "agy-w",
    {
      type: "tool_execution_start",
      toolCallId: "agy-t1-step-3",
      toolName: "run_command",
      args: { CommandLine: "npm test" },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  tracker.onEvent(
    "agy-w",
    {
      type: "tool_execution_end",
      toolCallId: "agy-t1-step-3",
      toolName: "run_command",
      isError: true,
      result: { error: { message: "exit code 1" } },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  snap = tracker.getSnapshot("agy-w", 10);
  assert.ok(snap.lines.includes("→ $ npm test"));
  assert.ok(snap.lines.includes("✗ run_command failed: exit code 1"));

  tracker.onEvent(
    "agy-w",
    {
      type: "message_update",
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Line A\nLine B" },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  snap = tracker.getSnapshot("agy-w", 10);
  assert.equal(snap.activity, "streaming response");
  assert.ok(typeof snap.lastDeltaAt === "number");
  assert.equal(snap.lines.at(-2), "Line A");
  assert.equal(snap.lines.at(-1), "Line B");

  tracker.onEvent(
    "agy-w",
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Line A\nLine B" }],
        stopReason: "stop",
      },
    } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  snap = tracker.getSnapshot("agy-w", 10);
  assert.equal(snap.lines.filter((l) => l === "Line A").length, 1);
  assert.equal(snap.lines.filter((l) => l === "Line B").length, 1);

  tracker.onEvent(
    "agy-w",
    { type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent,
    "T-AGY",
  );
  snap = tracker.getSnapshot("agy-w", 10);
  assert.equal(snap.activity, "settled");
  assert.equal(snap.lastDeltaAt, undefined);
});
