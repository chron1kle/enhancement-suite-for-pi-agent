import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createSelfCompactionExtension,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
} from "../src/index.ts";

function makeUser(text: string, ts: number): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  ts: number,
): AssistantMessage {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.arguments })),
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: ts,
  };
}

function makeToolResult(id: string, name: string, text: string, ts: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}

function makeHarness() {
  const sm = SessionManager.inMemory();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const pi = {
    on() {
      return () => {};
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  createSelfCompactionExtension()(pi);
  const ctx = {
    sessionManager: sm,
    cwd: process.cwd(),
    mode: "rpc",
    hasUI: true,
    ui: { notify() {} },
  } as unknown as ExtensionContext;

  return {
    sm,
    async call(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool);
      return tool.execute("tc", params, undefined, undefined, ctx as ExtensionToolContext);
    },
  };
}

describe("M10.4a Req 4-C①: stubOnly marker on unarmed tail compact_commit", () => {
  it("sets stubOnly: true for unarmed tail stubToolResults without ranges and leaves it unset on armed range folds", async () => {
    const h = makeHarness();
    const u1 = h.sm.appendMessage(makeUser("Initial task", 1000));
    h.sm.appendMessage(makeAssistantToolCalls([{ id: "tc-1", name: "bash", arguments: { cmd: "ls" } }], 1010));
    h.sm.appendMessage(makeToolResult("tc-1", "bash", "BIG_OUTPUT ".repeat(80), 1011));
    h.sm.appendMessage(makeUser("Active turn", 1020));

    const tailCommit = await h.call("compact_commit", {
      stubToolResults: [{ tail: 1, summary: "trimmed tail output" }],
    });
    assert.equal(tailCommit.isError, undefined);
    assert.equal(tailCommit.details.stubOnly, true);

    const entriesAfterTail = h.sm
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any[];
    assert.equal(entriesAfterTail.length, 1);
    assert.equal(entriesAfterTail[0].data.stubOnly, true);
    assert.deepEqual(entriesAfterTail[0].data.ranges, []);

    const prep = await h.call("compact_prepare", { induction: "Archive old turn" });
    assert.equal(prep.details.armed, true);
    const rangeCommit = await h.call("compact_commit", {
      ranges: [{ startId: u1, endId: u1, summary: "archived initial task" }],
    });
    assert.equal(rangeCommit.isError, undefined);
    const entriesAfterRange = h.sm
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any[];
    assert.equal(entriesAfterRange.length, 2);
    assert.equal("stubOnly" in entriesAfterRange[1].data, false);
  });
});
