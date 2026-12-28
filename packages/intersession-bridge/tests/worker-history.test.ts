import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

test("worker_history reads online messages and supports filters", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: [
      { role: "user", content: { text: "Start" }, timestamp: 1_000 },
      {
        role: "assistant",
        content: [{ type: "text", text: "First answer" }],
        stopReason: "stop",
        timestamp: 2_000,
      },
      {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "exit 1" }],
        isError: true,
        timestamp: 3_000,
      },
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "HTTP 500",
        timestamp: 4_000,
      },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const normal = await manager.history("w1", { limit: 20 });
  assert.deepEqual(
    normal.map((entry) => entry.role),
    ["user", "assistant", "assistant"],
  );
  assert.ok(normal.every((entry) => entry.source === "online"));

  const withTools = await manager.history("w1", { limit: 20, includeTools: true });
  assert.equal(withTools.length, 4);

  const errors = await manager.history("w1", { limit: 20, onlyErrors: true, includeTools: true });
  assert.equal(errors.length, 2);
  assert.ok(errors.some((entry) => entry.text.includes("HTTP 500")));
  assert.ok(errors.some((entry) => entry.toolName === "bash"));

  const sinceTime = await manager.history("w1", { since: 3_000, includeTools: true, limit: 20 });
  assert.deepEqual(
    sinceTime.map((entry) => entry.timestamp),
    [3_000, 4_000],
  );

  const offset = await manager.history("w1", { offset: 1, limit: 2 });
  assert.equal(offset[0]?.text, "First answer");
});

test("worker_history falls back to persisted JSONL when offline", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const sessionFile = join(process.cwd(), "tests", "fixtures", "worker-history.jsonl");
  store.setWorker("offline-worker", {
    name: "offline-worker",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "offline",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
    sessionFile,
  });

  const manager = createManager(store, createMockRpcClient().client);
  const entries = await manager.history("offline-worker", {
    limit: 20,
    includeTools: true,
    role: "all",
  });

  assert.ok(entries.length >= 4);
  assert.ok(entries.every((entry) => entry.source === "file"));
  assert.ok(entries.some((entry) => entry.text.includes("Done: fixed the bug.")));
  assert.ok(entries.some((entry) => entry.isError === true));

  const errors = await manager.history("offline-worker", {
    limit: 20,
    onlyErrors: true,
    includeTools: true,
  });
  assert.equal(errors.length, 1);
  assert.ok(errors[0]!.text.includes("HTTP 500"));
});

test("worker_history since accepts numeric milliseconds, ISO strings and entry ids online", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const timestamps = [1_000, 2_000, 3_000, 4_000];
  const messages = [
    { role: "user", content: "start", timestamp: timestamps[0] },
    { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop", timestamp: timestamps[1] },
    { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "second" }], timestamp: timestamps[2] },
    { role: "assistant", content: [{ type: "text", text: "third" }], stopReason: "stop", timestamp: timestamps[3] },
  ];
  const mock = createMockRpcClient({
    messages,
    entries: messages.map((message, index) => ({
      id: `e${index + 1}`,
      type: "message",
      timestamp: new Date(timestamps[index]!).toISOString(),
      message,
    })),
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const byNumber = await manager.history("w1", { since: 3_000, includeTools: true, limit: 20 });
  assert.deepEqual(byNumber.map((entry) => entry.timestamp), [3_000, 4_000]);

  const byDigitString = await manager.history("w1", { since: "3000", includeTools: true, limit: 20 });
  assert.deepEqual(byDigitString.map((entry) => entry.timestamp), [3_000, 4_000]);

  const byIso = await manager.history("w1", {
    since: "1970-01-01T00:00:03.000Z",
    includeTools: true,
    limit: 20,
  });
  assert.deepEqual(byIso.map((entry) => entry.timestamp), [3_000, 4_000]);

  const byEntryId = await manager.history("w1", { since: "e2", includeTools: true, limit: 20 });
  assert.deepEqual(byEntryId.map((entry) => entry.id), ["e3", "e4"]);
});

test("worker_history since truncates offline JSONL by timestamp and entry id", async () => {
  const { store } = createFakeStore();
  const sessionFile = join(process.cwd(), "tests", "fixtures", "worker-history.jsonl");
  store.setWorker("offline-worker", {
    name: "offline-worker",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "offline",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
    sessionFile,
  });
  const manager = createManager(store, createMockRpcClient().client);

  const byNumber = await manager.history("offline-worker", {
    since: Date.parse("2026-01-01T00:00:03.000Z"),
    includeTools: true,
    limit: 20,
  });
  assert.deepEqual(byNumber.map((entry) => entry.id), ["e3", "e4", "e5"]);

  const byIso = await manager.history("offline-worker", {
    since: "2026-01-01T00:00:03.000Z",
    includeTools: true,
    limit: 20,
  });
  assert.deepEqual(byIso.map((entry) => entry.id), ["e3", "e4", "e5"]);

  const byEntryId = await manager.history("offline-worker", {
    since: "e3",
    includeTools: true,
    limit: 20,
  });
  assert.deepEqual(byEntryId.map((entry) => entry.id), ["e4", "e5"]);
});
