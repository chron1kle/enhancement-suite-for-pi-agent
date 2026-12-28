import assert from "node:assert/strict";
import test from "node:test";
import { createMockRpcClient } from "./helpers.ts";
import { PiRpcAdapter } from "../src/runtime-adapter.ts";

test("PiRpcAdapter exposes pi-rpc capabilities and delegates runtime operations", async () => {
  const mock = createMockRpcClient();
  const adapter = new PiRpcAdapter(mock.client);

  assert.equal(adapter.backend, "pi-rpc");
  assert.deepEqual(adapter.capabilities, {
    persistentProcess: true,
    liveSteer: true,
    hotModelSwitch: true,
    nativeToolTelemetry: true,
    interactiveAsk: true,
  });

  assert.equal(await adapter.prompt("task"), "started");
  assert.equal(await adapter.steer("correction"), "queued");
  assert.equal(await adapter.followUp("continue"), "queued");
  await adapter.abort();
  assert.equal((await adapter.getState()).isStreaming, false);
});

test("PiRpcAdapter maps live RPC entries into filtered history", async () => {
  const messages = [
    { role: "user", content: "go", timestamp: 1_000 },
    { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2_000 },
    { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "failed" }], isError: true, timestamp: 3_000 },
  ];
  const mock = createMockRpcClient({
    messages,
    entries: [
      { id: "e1", type: "message", timestamp: 1_000, message: messages[0] },
      {
        id: "e2",
        type: "message",
        timestamp: 2_000,
        message: messages[1],
      },
      {
        id: "e3",
        type: "message",
        timestamp: 3_000,
        message: messages[2],
      },
    ],
  });
  const adapter = new PiRpcAdapter(mock.client);

  const afterCursor = await adapter.getHistory({ since: "e1", includeTools: true, limit: 20 });
  assert.deepEqual(
    afterCursor.map((entry) => entry.id),
    ["e2", "e3"],
  );

  const assistants = await adapter.getHistory({ role: "assistant", limit: 20 });
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0]?.text, "ok");
  assert.equal(assistants[0]?.source, "online");

  const withTools = await adapter.getHistory({ includeTools: true, limit: 20 });
  assert.equal(withTools.length, 3);
});

test("PiRpcAdapter responds to native UI requests through RPC stdin", async () => {
  const written: string[] = [];
  const mock = createMockRpcClient();
  const client = {
    ...mock.client,
    respondToUi: undefined,
    process: {
      stdin: {
        writable: true,
        destroyed: false,
        write: (line: string, callback: (error?: Error | null) => void) => {
          written.push(line);
          callback();
        },
      },
    },
  };
  const adapter = new PiRpcAdapter(client as any);

  await adapter.respondToUi("req-42", { value: "yes" });
  await adapter.respondToUi("req-43", { cancelled: true });

  assert.deepEqual(
    written.map((line) => JSON.parse(line.trim())),
    [
      { type: "extension_ui_response", id: "req-42", value: "yes" },
      { type: "extension_ui_response", id: "req-43", cancelled: true },
    ],
  );
});
