import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ContextEventResult,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import selfCompactionExtension, {
  analyzeBranch,
  estimateWorkingMemory,
  findArchivableTasks,
  formatWorkingMemoryLine,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
} from "../src/index.ts";

const BASE_TS = 1_700_000_000_000;

function makeUser(text: string, ts: number): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistantText(text: string, ts: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeToolResult(toolCallId: string, toolName: string, text: string, ts: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}

function getMessageText(msg: AgentMessage): string {
  const m = msg as unknown as Record<string, unknown>;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .filter(
        (b): b is { type: "text"; text: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
      )
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

interface ArchiveHarness {
  sm: SessionManager;
  notifications: Array<{ message: string; type: string }>;
  commands: Map<string, any>;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  checkToolCall(toolName: string): Promise<{ block?: boolean; reason?: string } | undefined>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
  runCommand(name: string, args: string): Promise<void>;
}

function createHarness(sm?: SessionManager): ArchiveHarness {
  const sessionManager = sm ?? buildTaskBranch();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const notifications: Array<{ message: string; type: string }> = [];

  const pi = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, spec: any) {
      commands.set(name, spec);
    },
    appendEntry(customType: string, data?: unknown) {
      sessionManager.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  selfCompactionExtension(pi);

  const makeCtx = (): ExtensionContext =>
    ({
      sessionManager,
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      ui: {
        notify(message: string, type = "info") {
          notifications.push({ message, type });
        },
      },
    }) as unknown as ExtensionContext;

  return {
    sm: sessionManager,
    notifications,
    commands,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name} to be registered`);
      return await tool.execute("tc-test", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async checkToolCall(toolName: string) {
      for (const h of handlers.get("tool_call") ?? []) {
        const res = await h({ type: "tool_call", toolCallId: "tc-gate", toolName, input: {} }, makeCtx());
        if (res?.block) return res;
      }
      return undefined;
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const base =
        overrideMessages ??
        sessionManager
          .buildSessionProjection()
          .messages.filter((m) => m.role !== "system");
      let current = base.slice();
      for (const h of handlers.get("context") ?? []) {
        const res = (await h({ type: "context", messages: current }, makeCtx())) as ContextEventResult | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
    async runCommand(name: string, args: string) {
      const cmd = commands.get(name);
      assert.ok(cmd, `Expected command ${name} to be registered`);
      await cmd.handler(args, makeCtx() as ExtensionCommandContext);
    },
  };
}

function buildTaskBranch(): SessionManager {
  const sm = SessionManager.inMemory();
  sm.newSession();
  sm.appendMessage(makeUser("[Task #T-ARCH1] Build feature one", BASE_TS + 1));
  sm.appendMessage(makeAssistantText("Feature one complete.", BASE_TS + 2));
  sm.appendMessage(makeUser("[Task #T-ARCH2] Build feature two", BASE_TS + 3));
  sm.appendMessage(makeAssistantText("Feature two complete.", BASE_TS + 4));
  sm.appendMessage(makeUser("[Task #T-ARCH3] Build feature three", BASE_TS + 5));
  sm.appendMessage(makeAssistantText("Feature three complete.", BASE_TS + 6));
  sm.appendMessage(makeUser("[Task #T-ACTIVE] Current active task", BASE_TS + 7));
  sm.appendMessage(makeAssistantText("Working on the active task.", BASE_TS + 8));
  return sm;
}

function getFoldEntries(sm: SessionManager): Array<{ data: any }> {
  return sm
    .getBranch()
    .filter((e: any) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any[];
}

describe("M10.6 Track 1: structured task archive HUD and archiveTasks fast path", () => {
  it("scans unfolded terminal [Task #id] tasks and lists archivable tasks in the Working Memory HUD", () => {
    const sm = buildTaskBranch();
    const analysis = analyzeBranch(sm);
    const snapshot = estimateWorkingMemory(sm, analysis, 1_000_000);

    assert.equal(snapshot.unfoldedClosedTasks, 3);
    assert.deepEqual(
      snapshot.archivableTasks.map((t) => t.taskId),
      ["T-ARCH1", "T-ARCH2", "T-ARCH3"],
    );
    for (const task of snapshot.archivableTasks) {
      assert.ok(task.estimatedTokens > 0);
      assert.ok(task.startEntryId.length > 0);
      assert.ok(task.endEntryId.length > 0);
    }

    const line = formatWorkingMemoryLine(snapshot)!;
    assert.match(
      line,
      /archivable=\[#T-ARCH1\(~\d+(\.\d+)?k?\), #T-ARCH2\(~\d+(\.\d+)?k?\), #T-ARCH3\(~\d+(\.\d+)?k?\)\]/,
    );

    // Below the default count threshold (2 closed tasks) the HUD omits archivable.
    const sm2 = SessionManager.inMemory();
    sm2.newSession();
    sm2.appendMessage(makeUser("[Task #T-A] one", BASE_TS + 1));
    sm2.appendMessage(makeAssistantText("done a", BASE_TS + 2));
    sm2.appendMessage(makeUser("[Task #T-B] two", BASE_TS + 3));
    sm2.appendMessage(makeAssistantText("done b", BASE_TS + 4));
    sm2.appendMessage(makeUser("[Task #T-ACT] active", BASE_TS + 5));
    sm2.appendMessage(makeAssistantText("working", BASE_TS + 6));
    const snap2 = estimateWorkingMemory(sm2, analyzeBranch(sm2), 1_000_000);
    assert.equal(snap2.unfoldedClosedTasks, 2);
    assert.doesNotMatch(formatWorkingMemoryLine(snap2)!, /archivable=/);
    // Custom count threshold surfaces them.
    assert.match(
      formatWorkingMemoryLine(snap2, { archivableTaskCountThreshold: 2 })!,
      /archivable=\[#T-A\(~[^)]+\), #T-B\(~[^)]+\)\]/,
    );

    // Context-token threshold (>=180k) surfaces archivable tasks even with a single closed task.
    const bigSnapshot = {
      ...snap2,
      estimatedTokens: 190_000,
      contextWindow: 1_000_000,
      percent: 19,
      unfoldedClosedTasks: 1,
      archivableTasks: [snap2.archivableTasks[0]!],
    };
    assert.match(formatWorkingMemoryLine(bigSnapshot)!, /archivable=\[#T-A\(~[^)]+\)\]/);
  });

  it("archives terminal historical tasks via compact_commit({ archiveTasks }) without compact_prepare or Stage 2 lock", async () => {
    const sm = buildTaskBranch();
    const h = createHarness(sm);

    const res = await h.callTool("compact_commit", {
      archiveTasks: [
        {
          taskId: "T-ARCH1",
          status: "completed",
          artifacts: ["/tmp/feature-one.md"],
          keyDecisions: ["Kept the public API stable"],
          residualRisks: ["Docs still pending"],
        },
      ],
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.details.committed, true);
    assert.equal(res.details.fastPath, "archive-tasks");

    // No Stage 2 lock engaged: other tools stay callable in the same turn.
    assert.equal(await h.checkToolCall("delegate_task"), undefined);

    // Never armed: a ranges-only commit still requires compact_prepare.
    const armedAttempt = await h.callTool("compact_commit", {
      ranges: [{ startId: sm.getBranch()[0]!.id, endId: sm.getBranch()[1]!.id, summary: "x" }],
    });
    assert.equal(armedAttempt.isError, true);
    assert.equal(armedAttempt.details.reason, "not_armed");

    const folds = getFoldEntries(sm);
    assert.equal(folds.length, 1);
    const data = folds[0]!.data;
    assert.equal(data.version, 2);
    assert.equal(data.stubOnly, undefined);
    assert.equal(data.ranges.length, 1);
    assert.equal(data.ranges[0].label, "task-archive:T-ARCH1");
    assert.match(data.ranges[0].summary, /\[Structured Task Archive Card\]/);
    assert.match(data.ranges[0].summary, /taskId: T-ARCH1 \| status: completed/);
    assert.match(data.ranges[0].summary, /artifacts:\n- \/tmp\/feature-one\.md/);
    assert.match(data.ranges[0].summary, /keyDecisions:\n- Kept the public API stable/);
    assert.match(data.ranges[0].summary, /residualRisks:\n- Docs still pending/);

    // Context projection replaces the archived task with the archive card and keeps the active task.
    const projected = await h.runContext();
    const joined = projected.map(getMessageText).join("\n");
    assert.match(joined, /\[Compacted Context Block:/);
    assert.match(joined, /\[Structured Task Archive Card\]/);
    assert.match(joined, /\[Task #T-ACTIVE\] Current active task/);
    assert.doesNotMatch(joined, /Feature one complete\./);

    // Active task and unknown task IDs are rejected without writing folds.
    const activeRes = await h.callTool("compact_commit", {
      archiveTasks: [{ taskId: "T-ACTIVE", artifacts: [] }],
    });
    assert.equal(activeRes.isError, true);
    assert.equal(activeRes.details.committed, false);
    const unknownRes = await h.callTool("compact_commit", {
      archiveTasks: [{ taskId: "T-NOPE", artifacts: [] }],
    });
    assert.equal(unknownRes.isError, true);
    assert.equal(getFoldEntries(sm).length, 1);
  });

  it("welds session, offline branch-memory and bridge subworker indexes into the archive card", async () => {
    const branchMemorySymbol = Symbol.for("pi.branchMemory.spi.v1");
    const bridgeSymbol = Symbol.for("pi.intersession.bridge.v1");
    const sm = buildTaskBranch();
    const h = createHarness(sm);
    const calls: any[] = [];
    (globalThis as any)[branchMemorySymbol] = {
      resolveInteractionRange(input: any) {
        calls.push(input);
        return {
          interactionIds: ["int-0001", "int-0002"],
          startInteractionId: "int-0001",
          endInteractionId: "int-0002",
          count: 2,
        };
      },
    };
    (globalThis as any)[bridgeSymbol] = {
      getTaskArchiveMetadata(taskId: string) {
        if (taskId !== "T-ARCH2") return null;
        return {
          taskId,
          isTerminal: true,
          status: "done",
          goal: "Build feature two",
          subworkers: [
            {
              worker: "sub-a",
              taskId: "T-ARCH2-1",
              status: "done",
              sessionFile: "/tmp/sub-a.jsonl",
              artifactPath: "/tmp/sub-a.md",
            },
          ],
        };
      },
    };
    try {
      const res = await h.callTool("compact_commit", {
        archiveTasks: [{ taskId: "T-ARCH2", artifacts: ["/tmp/two.md"] }],
      });
      assert.equal(res.isError, undefined);
      const folds = getFoldEntries(sm);
      const summary: string = folds[0]!.data.ranges[0].summary;
      assert.match(summary, /branchMemory: int-0001\.\.int-0002 \(2 interactions\)/);
      assert.match(
        summary,
        /subworkers:\n- sub-a \| taskId=T-ARCH2-1 \| status=done \| session=\/tmp\/sub-a\.jsonl \| artifact=\/tmp\/sub-a\.md/,
      );
      assert.match(summary, /goal: Build feature two/);
      assert.ok(calls.length >= 1);
      assert.equal(calls[0].startEntryId, folds[0]!.data.ranges[0].startId);
      assert.ok(Array.isArray(calls[0].entryIds) && calls[0].entryIds.length > 0);
    } finally {
      delete (globalThis as any)[branchMemorySymbol];
      delete (globalThis as any)[bridgeSymbol];
    }

    // Graceful degradation when both SPIs are absent.
    const sm2 = buildTaskBranch();
    const h2 = createHarness(sm2);
    const res2 = await h2.callTool("compact_commit", {
      archiveTasks: [{ taskId: "T-ARCH1", artifacts: ["/tmp/one.md"] }],
    });
    assert.equal(res2.isError, undefined);
    const summary2: string = getFoldEntries(sm2)[0]!.data.ranges[0].summary;
    assert.doesNotMatch(summary2, /branchMemory:/);
    assert.doesNotMatch(summary2, /subworkers:/);
  });

  it("uses bridge isTerminal metadata as secondary confirmation and folds historical implicit task-instruction anchors", async () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    const anchorUser = sm.appendMessage(makeUser("[Task #T-ANCHOR] 拍板：采用方案 A", BASE_TS + 1));
    sm.appendMessage(makeAssistantText("Applied plan A.", BASE_TS + 2));
    sm.appendMessage(makeUser("[Task #T-ACTIVE] Current task", BASE_TS + 3));
    sm.appendMessage(makeAssistantText("Working.", BASE_TS + 4));

    const analysis = analyzeBranch(sm);
    const anchorSlots = analysis.slots.filter((s) => s.anchorKind === "task-instruction");
    assert.equal(anchorSlots.length, 1);
    assert.equal(anchorSlots[0]!.entry.id, anchorUser);

    const bridgeSymbol = Symbol.for("pi.intersession.bridge.v1");
    (globalThis as any)[bridgeSymbol] = {
      getTaskArchiveMetadata: (taskId: string) =>
        taskId === "T-ANCHOR"
          ? { taskId, isTerminal: false, status: "RUNNING", subworkers: [] }
          : null,
    };
    try {
      const hBlocked = createHarness(sm);
      const blocked = await hBlocked.callTool("compact_commit", {
        archiveTasks: [{ taskId: "T-ANCHOR", artifacts: [] }],
      });
      assert.equal(blocked.isError, true);
      assert.equal(getFoldEntries(sm).length, 0);
    } finally {
      delete (globalThis as any)[bridgeSymbol];
    }

    // Without the bridge SPI the local structural terminal judgment applies and the
    // archive range covers the historical task even with an implicit anchor inside it.
    const h = createHarness(sm);
    const res = await h.callTool("compact_commit", {
      archiveTasks: [{ taskId: "T-ANCHOR", artifacts: ["/tmp/plan.md"] }],
    });
    assert.equal(res.isError, undefined);
    const projected = await h.runContext();
    const joined = projected.map(getMessageText).join("\n");
    assert.match(joined, /\[Compacted Context Block: [^\]]+\| task-archive:T-ANCHOR \| 2 entries folded\]/);
    assert.doesNotMatch(joined, /拍板：采用方案 A/);
    const after = analyzeBranch(sm);
    assert.equal(after.anchorEntryIds.includes(anchorUser), false);
  });

  it("does not treat a historical task containing an unclosed tool span as terminal", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    sm.appendMessage(makeUser("[Task #T-OPEN] Started task with open tool call", BASE_TS + 1));
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-open", name: "read", arguments: {} }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: BASE_TS + 2,
    } as AssistantMessage);
    sm.appendMessage(makeUser("[Task #T-ACTIVE] Current task", BASE_TS + 3));
    sm.appendMessage(makeAssistantText("Working.", BASE_TS + 4));
    const analysis = analyzeBranch(sm);
    const archivable = findArchivableTasks(analysis);
    assert.equal(archivable.some((t) => t.taskId === "T-OPEN"), false);
  });

  it("supports /self-compact help/--help/-h and argument completions", async () => {
    const h = createHarness();
    await h.runCommand("self-compact", "help");
    const help = h.notifications.at(-1)!.message;
    assert.match(help, /Self-Compaction \(\/self-compact\)/);
    assert.match(help, /Syntax: \/self-compact|语法：\/self-compact/);
    for (const flag of ["--help", "-h"]) {
      h.notifications.length = 0;
      await h.runCommand("self-compact", flag);
      assert.match(h.notifications.at(-1)!.message, /Self-Compaction \(\/self-compact\)/);
    }
    const cmd = h.commands.get("self-compact")!;
    assert.ok(cmd.getArgumentCompletions);
    const all = await cmd.getArgumentCompletions("");
    const values = (all ?? []).map((c: any) => c.value);
    assert.ok(values.includes("status"));
    assert.ok(values.includes("unfold"));
    assert.ok(values.includes("help"));
    assert.ok(values.includes("--help"));
    assert.ok(values.includes("-h"));
    const unfoldAll = await cmd.getArgumentCompletions("unfold ");
    assert.ok((unfoldAll ?? []).some((c: any) => c.value === "unfold all"));
    const unfoldLast = await cmd.getArgumentCompletions("unfold l");
    assert.ok((unfoldLast ?? []).some((c: any) => c.value === "unfold last"));
  });
});
