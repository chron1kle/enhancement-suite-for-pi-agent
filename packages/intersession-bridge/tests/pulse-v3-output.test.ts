import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WorkerLiveTracker } from "../src/live-output.ts";
import type { WorkerOutputFrame } from "../src/spi.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

function event(value: Record<string, unknown>): JsonAgentSessionEvent {
  return value as unknown as JsonAgentSessionEvent;
}

test("live tracker assistant hooks emit closed lines, text_end tails and message_end tails exactly once", () => {
  const lines: string[] = [];
  const tracker = new WorkerLiveTracker(20, {
    onAssistantLine: (worker, line, taskId) => lines.push(`${worker}|${taskId ?? ""}|${line}`),
  });

  tracker.onEvent("w", event({ type: "message_start", message: { role: "assistant" } }), "T-1");
  tracker.onEvent("w", event({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "first\nsecond\npartial" },
  }), "T-1");
  tracker.onEvent("w", event({
    type: "message_update",
    assistantMessageEvent: { type: "text_end" },
  }), "T-1");

  assert.deepEqual(lines, ["w|T-1|first", "w|T-1|second", "w|T-1|partial"]);

  // A message_end after streamed deltas must not replay the same content.
  tracker.onEvent("w", event({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first\nsecond\npartial" }] },
  }), "T-1");
  assert.equal(lines.length, 3);
});

test("live tracker falls back to message_end content when no text_delta was streamed", () => {
  const lines: string[] = [];
  const tracker = new WorkerLiveTracker(20, { onAssistantLine: (_w, line) => lines.push(line) });

  tracker.onEvent("w", event({ type: "message_start", message: { role: "assistant" } }));
  tracker.onEvent("w", event({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "a\nb" }] },
  }));
  assert.deepEqual(lines, ["a", "b"]);

  // A new assistant message resets the streamed flag: fallback applies again.
  tracker.onEvent("w", event({ type: "message_start", message: { role: "assistant" } }));
  tracker.onEvent("w", event({
    type: "message_end",
    message: { role: "assistant", content: "c" },
  }));
  assert.deepEqual(lines, ["a", "b", "c"]);
});

test("live tracker stderr hook processes incremental closed lines and isolates hook failures", () => {
  const lines: string[] = [];
  const tracker = new WorkerLiveTracker(20, {
    onStderrLine: (worker, line) => {
      if (line === "boom") throw new Error("hook failure");
      lines.push(`${worker}:${line}`);
    },
  });

  tracker.ingestStderr("w", "boom\nwarn\n", "T-9");
  tracker.ingestStderr("w", "boom\nwarn\nmore\n", "T-9");
  assert.deepEqual(lines, ["w:warn", "w:more"]);

  // No hook configured: ingest still succeeds and returns normally.
  const plain = new WorkerLiveTracker(20);
  assert.equal(plain.ingestStderr("w", "x\n"), true);
});

test("manager emits zero output frames without an active watcher gate", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
    // hasActiveOutputWatchers deliberately absent
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  mock.emit(event({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } }));
  mock.emit(event({ type: "stderr_line", line: "noise" }));
  await waitForMicrotasks();
  assert.equal(frames.length, 0);

  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => false,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  mock.emit(event({ type: "stderr_line", line: "noise2" }));
  await waitForMicrotasks();
  assert.equal(frames.length, 0);
});

test("manager emits tool_call, tool_result and stderr frames with clean text and metadata", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  mock.emit(event({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "\u001b[32mecho hi\u001b[0m<interaction_summary>hidden</interaction_summary>" },
  }));
  mock.emit(event({
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "visible\n<interaction_summary>secret</interaction_summary>" }] },
    isError: true,
  }));
  mock.emit(event({ type: "stderr_line", line: "warn line" }));
  await waitForMicrotasks();

  assert.equal(frames.length, 3);
  const [call, result, stderr] = frames;
  assert.equal(call!.source, "tool_call");
  assert.equal(call!.toolName, "bash");
  assert.match(call!.text, /^bash .*echo hi/);
  assert.equal(call!.text.includes("hidden"), false);
  assert.equal(call!.worker, "w");
  assert.equal(call!.profile, "worker");
  assert.equal(call!.backend, "pi-rpc");
  assert.ok(typeof call!.at === "number");

  assert.equal(result!.source, "tool_result");
  assert.equal(result!.isError, true);
  assert.match(result!.text, /visible/);
  assert.equal(result!.text.includes("secret"), false);

  assert.equal(stderr!.source, "stderr");
  assert.equal(stderr!.isError, true);
  assert.equal(stderr!.text, "warn line");
});

test("manager skips output frames for resident and lifecycle-silent profiles", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.resident = { id: "resident", tools: ["read"], resident: true };
  topology.profiles.silent = { id: "silent", tools: ["read"], silentLifecycle: true };
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "r", cwd: "D:/tmp", profile: "resident", tools: ["read"] });
  await manager.bind({ name: "s", cwd: "D:/tmp", profile: "silent", tools: ["read"] });
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  for (const name of ["r", "s", "w"]) {
    mock.emit(event({ type: "stderr_line", line: `err-${name}` }));
  }
  await waitForMicrotasks();
  assert.equal(frames.length, 3);
  assert.deepEqual([...new Set(frames.map((f) => f.worker))], ["w"]);
});

test("manager output hook failures never disturb the stream reader", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: () => { throw new Error("observer failed"); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  mock.emit(event({ type: "stderr_line", line: "still processed" }));
  await waitForMicrotasks();
  assert.deepEqual(manager.listWorkerBindings().map((b) => b.name), ["w"]);
});

test("output frames truncate oversized tool text without dropping the tail", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  const big = "x".repeat(20_000);
  mock.emit(event({ type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: big }));
  mock.emit(event({ type: "tool_execution_end", toolCallId: "t", toolName: "bash", result: big }));
  await waitForMicrotasks();

  assert.equal(frames.length, 2);
  assert.ok(frames[0]!.text.length < 9_000);
  assert.match(frames[0]!.text, /\.\.\[truncated\]$/);
  assert.match(frames[1]!.text, /\[truncated \d+ chars\]/);
  assert.ok(frames[1]!.text.endsWith(big.slice(-100)));

  manager.dispose();
});

test("agent stderr line runner emits stderr_line events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-v3-stderr-"));
  try {
    const { defaultAgyProcessRunner } = await import("../src/agy-adapter.ts");
    const lines: string[] = [];
    const result = await defaultAgyProcessRunner({
      command: process.execPath,
      args: ["-e", "process.stderr.write('alpha\\nbeta\\ngamma-without-newline')"],
      cwd: dir,
      env: {},
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onStderrLine: (line) => lines.push(line),
    });
    assert.deepEqual(lines, ["alpha", "beta", "gamma-without-newline"]);
    assert.match(result.stderr, /alpha/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spi dispose hook is idempotent and swallows observer errors", async () => {
  const { disposeModePolicy } = await import("../src/spi.ts");
  let calls = 0;
  const policy = createSyntheticModePolicy({
    dispose: () => {
      calls += 1;
      throw new Error("teardown failure");
    },
  });
  disposeModePolicy(policy);
  disposeModePolicy(policy);
  assert.equal(calls, 1);
  disposeModePolicy(undefined);
  assert.equal(calls, 1);
});

test("live tracker merges stderr half-lines across chunks and flushes the unterminated tail at settle", () => {
  const lines: string[] = [];
  const tracker = new WorkerLiveTracker(20, {
    onStderrLine: (_worker, line) => lines.push(line),
  });

  tracker.ingestStderr("w", "partial ", "T-1");
  assert.deepEqual(lines, []);
  assert.ok(tracker.getSnapshot("w", 10).lines.some((line) => line.includes("partial")), "buffered stderr must be visible in the snapshot");

  tracker.ingestStderr("w", "partial failure\n", "T-1");
  assert.deepEqual(lines, ["partial failure"]);
  tracker.ingestStderr("w", "partial failure\nsecond\n", "T-1");
  assert.deepEqual(lines, ["partial failure", "second"]);

  tracker.ingestStderr("w", "partial failure\nsecond\ntrailing without newline", "T-1");
  assert.equal(lines.length, 2);
  tracker.onEvent("w", event({ type: "agent_settled" }), "T-1");
  assert.deepEqual(lines, ["partial failure", "second", "trailing without newline"]);
});

test("live tracker re-emits the same stderr line in later turns instead of swallowing it", () => {
  const lines: string[] = [];
  const tracker = new WorkerLiveTracker(20, {
    onStderrLine: (_worker, line) => lines.push(line),
  });

  tracker.ingestStderr("w", "same error\n", "T-1");
  tracker.onEvent("w", event({ type: "agent_settled" }), "T-1");
  tracker.onEvent("w", event({ type: "message_start", message: { role: "assistant" } }), "T-2");
  tracker.ingestStderr("w", "same error\nsame error\nfresh error\n", "T-2");
  assert.deepEqual(lines, ["same error", "same error", "fresh error"]);
});

test("manager emits streaming assistant tails at tool boundaries exactly once", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  mock.emit(event({ type: "message_start", message: { role: "assistant" } }));
  mock.emit(event({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "partial tail" },
  }));
  mock.emit(event({
    type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" },
  }));
  await waitForMicrotasks();

  const assistants = frames.filter((frame) => frame.source === "assistant");
  assert.deepEqual(assistants.map((frame) => frame.text), ["partial tail"]);

  mock.emit(event({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "partial tail" }] },
  }));
  await waitForMicrotasks();
  assert.equal(frames.filter((frame) => frame.source === "assistant").length, 1);
  manager.dispose();
});

test("manager watcher gate failures are isolated and suppress assistant frames", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => { throw new Error("watcher probe failed"); },
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  mock.emit(event({ type: "message_start", message: { role: "assistant" } }));
  mock.emit(event({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "hidden line" },
  }));
  mock.emit(event({ type: "stderr_line", line: "hidden stderr" }));
  await waitForMicrotasks();
  assert.equal(frames.length, 0);
  assert.deepEqual(manager.listWorkerBindings().map((binding) => binding.name), ["w"]);
  manager.dispose();
});

test("tool_call frames never exceed 8192 characters even with an oversized tool name", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const frames: WorkerOutputFrame[] = [];
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  const manager = createManager(store, mock.client, { topology });
  manager.applyPolicy(createSyntheticModePolicy({
    topology,
    hasActiveOutputWatchers: () => true,
    onWorkerOutputFrame: (frame) => { frames.push(frame); },
  }));
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  const toolName = "t".repeat(9_000);
  mock.emit(event({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName,
    args: { command: "x".repeat(100) },
  }));
  await waitForMicrotasks();

  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.toolName, toolName);
  assert.ok(frames[0]!.text.length <= 8_192, `frame length ${frames[0]!.text.length}`);
  assert.match(frames[0]!.text, /\.\.\[truncated\]$/);
  manager.dispose();
});
