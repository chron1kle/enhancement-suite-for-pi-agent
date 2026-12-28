import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyStubToolResults,
  applyThinkingEvaporation,
  buildSessionTreeOutlineText,
  createSelfCompactionExtension,
  estimateWorkingMemory,
  findActiveTaskStartMessageIndex,
  formatStubbedToolResultText,
  HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX,
  isExternalUserMessage,
  isSyntheticUserMessage,
  isT1HousekeepingPreparation,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SYNTHETIC_USER_PREFIXES,
  validateAndNormalizeCommitRanges,
  type SelfCompactionOptions,
} from "../src/index.ts";
import { findActiveTaskStartSlotIndex } from "../src/tree-analysis.ts";
import { getMessages } from "../src/i18n/index.ts";

function makeUser(text: string, ts = Date.now()): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistantText(text: string, ts = Date.now()): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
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
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  ts = Date.now(),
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

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  ts = Date.now(),
  isError = false,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: ts,
  };
}

function getMessageText(msg: AgentMessage): string {
  const m = msg as unknown as Record<string, unknown>;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

interface Harness {
  sm: SessionManager;
  tools: Map<string, ToolDefinition<any, any, any>>;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  checkToolCall(toolName: string, input?: Record<string, unknown>): Promise<{ block?: boolean; reason?: string } | undefined>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
  runCommand(name: string, args: string): Promise<void>;
}

function createHarness(opts?: { extOptions?: SelfCompactionOptions }): Harness {
  const sm = SessionManager.inMemory();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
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
    registerCommand(name: string, commandOpts: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, commandOpts);
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  createSelfCompactionExtension(opts?.extOptions)(pi);

  const makeCtx = (): ExtensionContext =>
    ({
      sessionManager: sm,
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      ui: { notify() {} },
    }) as unknown as ExtensionContext;

  return {
    sm,
    tools,
    handlers,
    commands,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name}`);
      return await tool.execute("tc-test", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async checkToolCall(toolName: string, input: Record<string, unknown> = {}) {
      for (const h of handlers.get("tool_call") ?? []) {
        const res = await h({ type: "tool_call", toolCallId: "tc-gate", toolName, input }, makeCtx());
        if (res?.block) return res;
      }
      return undefined;
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const visibleBase = overrideMessages ?? sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      let current = visibleBase.slice();
      for (const h of handlers.get("context") ?? []) {
        const res = (await h({ type: "context", messages: current }, makeCtx())) as { messages?: AgentMessage[] } | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
    async runCommand(name: string, args: string) {
      const cmd = commands.get(name);
      assert.ok(cmd);
      await cmd.handler(args, makeCtx() as ExtensionCommandContext);
    },
  };
}

function appendClosedToolStep(
  sm: SessionManager,
  index: number,
  toolName: string,
  payload: string,
  ts: number,
  toolCallId = `tc-${index}`,
): string {
  sm.appendMessage(makeAssistantToolCalls([{ id: toolCallId, name: toolName, arguments: { index } }], ts));
  return sm.appendMessage(makeToolResult(toolCallId, toolName, payload, ts + 1));
}

describe("M10.3 Track B: B1 tail stubs, housekeeping prefixes and t1 Next receipt", () => {
  describe("1. B1 unarmed tail light stub fast path (0 prefix KV-cache breakage)", () => {
    it("stubs the newest closed toolResult inside protectedTailSteps=4 via tail: 1 without compact_prepare or Stage 2 lock, and never writes thinkingEvaporation", async () => {
      const h = createHarness();
      h.sm.appendMessage({ role: "system", content: "Root system prompt", timestamp: 100 } as SystemMessage);
      h.sm.appendMessage(makeUser("Task prompt [TASK-PROMPT] do work", 1000));

      const ids: string[] = [];
      let ts = 1100;
      for (let i = 0; i < 5; i++) {
        ids.push(appendClosedToolStep(h.sm, i, i === 2 ? "read" : "bash", `PAYLOAD_${i} `.repeat(120), ts));
        ts += 4;
      }

      const analysis = analyzeBranch(h.sm);
      assert.ok(analysis.indexById.get(ids[4]!)! >= analysis.protectedFromIndex, "tail:1 target lies inside protected tail");

      const commit = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 1, toolName: "bash", summary: "Last bash output trimmed", label: "tail" }],
      });

      assert.equal(commit.isError, undefined);
      assert.equal(commit.details.committed, true);
      assert.equal(commit.details.fastPath, "tail-stub");
      assert.equal(commit.details.armed, false);
      assert.equal(commit.details.ranges.length, 0);
      assert.equal(commit.details.stubToolResults.length, 1);
      assert.equal(commit.details.stubToolResults[0].entryId, ids[4]);

      const foldEntry = h.sm
        .getBranch()
        .filter((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any[];
      assert.equal(foldEntry.length, 1);
      assert.equal(foldEntry[0].data.version, 2);
      assert.deepEqual(foldEntry[0].data.ranges, []);
      assert.equal(foldEntry[0].data.stubToolResults[0].entryId, ids[4]);
      assert.equal("thinkingEvaporation" in foldEntry[0].data, false, "KV-cache red line: no thinkingEvaporation field");
      assert.equal("thinkingEvaporation" in commit.details, false);

      // Stage 2 never engaged: other business tools remain callable in the same turn.
      assert.equal(await h.checkToolCall("bash", { command: "echo ok" }), undefined);
      assert.equal(await h.checkToolCall("read", { path: "a.ts" }), undefined);
      const ctx = await h.runContext();
      assert.equal(ctx.some((m) => getMessageText(m).includes("[Session Tree Outline]")), false);

      const stubMsg = ctx.find((m) => m.role === "toolResult" && (m as any).toolCallId === "tc-4")!;
      assert.ok(stubMsg);
      assert.equal(getMessageText(stubMsg), formatStubbedToolResultText("Last bash output trimmed", "tail"));
      assert.equal((stubMsg as any).toolName, "bash");
      assert.equal((stubMsg as any).details.piStubbedToolResult.originalEntryId, ids[4]);

      // Underlying session entry is untouched; unfold restores original payload.
      const original = h.sm.getBranch().find((e) => e.id === ids[4]) as any;
      assert.ok(getMessageText(original.message).includes("PAYLOAD_4"));
      await h.runCommand("self-compact", "unfold last");
      const restored = await h.runContext();
      assert.equal(restored.some((m) => getMessageText(m).includes("PAYLOAD_4")), true);
    });

    it("supports toolCallId and entryId locators, tail: N ordinal order, and toolName mismatch rejection", async () => {
      const h = createHarness();
      h.sm.appendMessage(makeUser("Start", 1000));
      let ts = 1100;
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        ids.push(appendClosedToolStep(h.sm, i, i % 2 === 0 ? "read" : "bash", `BIG_${i} `.repeat(80), ts));
        ts += 4;
      }

      // tail: 2 -> second-newest eligible closed toolResult (ids[2]), not the newest (ids[3]).
      const byTail = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 2, summary: "Second newest trimmed" }],
      });
      assert.equal(byTail.isError, undefined);
      assert.equal(byTail.details.stubToolResults[0].entryId, ids[2]);

      // toolCallId locator targets a protected-tail closed result exactly; toolName guard passes.
      const byCallId = await h.callTool("compact_commit", {
        stubToolResults: [{ toolCallId: "tc-3", toolName: "bash", summary: "Exact call trimmed" }],
      });
      assert.equal(byCallId.isError, undefined);
      assert.equal(byCallId.details.stubToolResults[0].entryId, ids[3]);

      // toolName mismatch must be rejected without mutating context or arming.
      const mismatch = await h.callTool("compact_commit", {
        stubToolResults: [{ toolCallId: "tc-1", toolName: "read", summary: "Wrong guard" }],
      });
      assert.equal(mismatch.isError, true);
      assert.equal(mismatch.details.armed, false);
      assert.match(mismatch.content[0].text, /toolName/i);

      // Classic entryId locator still works.
      const byEntryId = await h.callTool("compact_commit", {
        stubToolResults: [{ entryId: ids[1], summary: "By entry id" }],
      });
      assert.equal(byEntryId.isError, undefined);
      assert.equal(byEntryId.details.stubToolResults[0].entryId, ids[1]);

      const projected = await h.runContext();
      const results = projected.filter((m) => m.role === "toolResult");
      assert.equal(getMessageText(results[0]!), `BIG_0 `.repeat(80), "ids[0] untouched");
      assert.equal(getMessageText(results[1]!), formatStubbedToolResultText("By entry id"));
      assert.equal(getMessageText(results[2]!), formatStubbedToolResultText("Second newest trimmed"));
      assert.equal(getMessageText(results[3]!), formatStubbedToolResultText("Exact call trimmed"));
    });

    it("rejects missing locators, empty summary, out-of-range tail, unknown toolCallId, compact_* control outputs, unclosed toolCall and duplicate stubs", async () => {
      const h = createHarness();
      h.sm.appendMessage(makeUser("Start", 1000));
      const t0 = appendClosedToolStep(h.sm, 0, "read", "OLD_PAYLOAD ".repeat(30), 1100);
      appendClosedToolStep(h.sm, 1, "bash", "NEWER_PAYLOAD ".repeat(30), 1110);
      appendClosedToolStep(h.sm, 2, "compact_commit", "CONTROL_OUTPUT", 1120, "tc-control");
      h.sm.appendMessage(makeAssistantToolCalls([{ id: "tc-open", name: "bash", arguments: {} }], 1130));

      const noLocator = await h.callTool("compact_commit", {
        stubToolResults: [{ summary: "no locator" }],
      });
      assert.equal(noLocator.isError, true);
      assert.match(noLocator.content[0].text, /at least one of entryId, toolCallId, or tail/i);

      const emptySummary = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 1, summary: "   " }],
      });
      assert.equal(emptySummary.isError, true);
      assert.match(emptySummary.content[0].text, /summary must be non-empty/i);

      const outOfRange = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 99, summary: "too far" }],
      });
      assert.equal(outOfRange.isError, true);
      assert.match(outOfRange.content[0].text, /out of range/i);

      const unknownCall = await h.callTool("compact_commit", {
        stubToolResults: [{ toolCallId: "tc-open", summary: "unclosed in-flight tool call" }],
      });
      assert.equal(unknownCall.isError, true);
      assert.match(unknownCall.content[0].text, /unclosed in-flight|eligible closed/i);

      const controlTool = await h.callTool("compact_commit", {
        stubToolResults: [{ toolCallId: "tc-control", summary: "control output" }],
      });
      assert.equal(controlTool.isError, true);
      assert.match(controlTool.content[0].text, /compact_\*/);

      // tail: 1 must skip the compact_* control output and land on the newest regular closed result tc-1.
      const valid = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 1, summary: "Regular tail trimmed" }],
      });
      assert.equal(valid.isError, undefined);
      assert.equal(valid.details.stubToolResults[0].toolCallId, "tc-1");

      // Duplicate stub in active batch is rejected.
      const dup = await h.callTool("compact_commit", {
        stubToolResults: [{ toolCallId: "tc-1", summary: "again" }],
      });
      assert.equal(dup.isError, true);
      assert.match(dup.content[0].text, /already stubbed/i);

      // Duplicate locator inside the same batch is rejected.
      const sameBatchDup = await h.callTool("compact_commit", {
        stubToolResults: [
          { tail: 2, summary: "first" },
          { toolCallId: "tc-0", summary: "same target" },
        ],
      });
      assert.equal(sameBatchDup.isError, true);
      assert.match(sameBatchDup.content[0].text, /duplicate stub/i);

      // System entry referenced by entryId is never stubbed.
      const h2 = createHarness();
      const sysId = h2.sm.appendMessage({ role: "system", content: "System", timestamp: 100 } as SystemMessage);
      const sysStub = await h2.callTool("compact_commit", {
        stubToolResults: [{ entryId: sysId, summary: "system" }],
      });
      assert.equal(sysStub.isError, true);
      assert.match(sysStub.content[0].text, /protected|not a toolResult/i);
      assert.ok(t0);
    });

    it("keeps not_armed for non-empty ranges and preserves Stage 2 behavior when armed", async () => {
      const h = createHarness();
      const u1 = h.sm.appendMessage(makeUser("Old turn", 1000));
      h.sm.appendMessage(makeAssistantText("Old reply", 1001));
      const t1 = appendClosedToolStep(h.sm, 9, "read", "PAYLOAD ".repeat(40), 1100);
      h.sm.appendMessage(makeUser("Active", 2000));

      const badRanges = await h.callTool("compact_commit", {
        ranges: [{ startId: u1, endId: u1, summary: "fold" }],
      });
      assert.equal(badRanges.isError, true);
      assert.equal(badRanges.details.reason, "not_armed");

      // Unarmed tail stub does NOT arm, so ranges still fail afterwards.
      const fast = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 1, summary: "tail trimmed" }],
      });
      assert.equal(fast.details.committed, true);
      assert.equal(fast.details.armed, false);
      const stillNotArmed = await h.callTool("compact_commit", {
        ranges: [{ startId: u1, endId: u1, summary: "fold" }],
      });
      assert.equal(stillNotArmed.isError, true);
      assert.equal(stillNotArmed.details.reason, "not_armed");

      // Once armed via compact_prepare, Stage 2 gate applies as before.
      const prep = await h.callTool("compact_prepare", { induction: "Armed flow" });
      assert.equal(prep.details.armed, true);
      assert.ok((await h.checkToolCall("bash", {}))?.block, "Stage 2 gate active");
      const commit = await h.callTool("compact_commit", {
        ranges: [{ startId: u1, endId: u1, summary: "Old turn archived." }],
      });
      assert.equal(commit.details.committed, true);
      assert.equal(await h.checkToolCall("bash", {}), undefined);
      assert.ok(t1);
    });

    it("documents both compact_commit modes in tool description and promptSnippet", () => {
      const h = createHarness();
      const tool = h.tools.get("compact_commit")!;
      assert.match(tool.description, /compact_prepare/);
      assert.match(tool.description, /tail/);
      assert.match(tool.description, /toolCallId/);
      assert.match(tool.description, /thinkingEvaporation/);
      assert.match(tool.promptSnippet ?? "", /compact_prepare/);
      assert.match(tool.promptSnippet ?? "", /tail/);
      const stubSchema = (tool.parameters as any).properties.stubToolResults.items;
      assert.equal(stubSchema.required.includes("entryId"), false);
      assert.ok(stubSchema.properties.tail);
      assert.ok(stubSchema.properties.toolCallId);
      assert.ok(stubSchema.properties.toolName);
    });

    it("exposes allowTailStubs option on validateAndNormalizeCommitRanges and enforces toolName guard", () => {
      const sm = SessionManager.inMemory();
      sm.appendMessage(makeUser("Start", 1000));
      const t1 = appendClosedToolStep(sm, 0, "read", "PAYLOAD ".repeat(50), 1100);
      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      assert.equal(analysis.indexById.get(t1)! >= analysis.protectedFromIndex, true);

      const withoutOption = validateAndNormalizeCommitRanges(analysis, [], [{ entryId: t1, summary: "x" }]);
      assert.equal(withoutOption.ok, false, "legacy armed validation still rejects protected tail");

      const withOption = validateAndNormalizeCommitRanges(
        analysis,
        [],
        [{ tail: 1, toolName: "read", summary: "x" }],
        { allowTailStubs: true },
      );
      assert.equal(withOption.ok, true);
      assert.equal(withOption.normalizedStubs[0].entryId, t1);

      const badGuard = validateAndNormalizeCommitRanges(
        analysis,
        [],
        [{ toolCallId: "tc-0", toolName: "bash", summary: "x" }],
        { allowTailStubs: true },
      );
      assert.equal(badGuard.ok, false);

      // P2-6: mixing multiple locators on the same stub entry must be rejected.
      for (const mixed of [
        { entryId: t1, tail: 1, summary: "x" },
        { entryId: t1, toolCallId: "tc-0", summary: "x" },
        { toolCallId: "tc-0", tail: 1, summary: "x" },
        { entryId: t1, toolCallId: "tc-0", tail: 1, summary: "x" },
      ]) {
        const res = validateAndNormalizeCommitRanges(analysis, [], [mixed], { allowTailStubs: true });
        assert.equal(res.ok, false, `expected mixed locator rejection for ${JSON.stringify(mixed)}`);
        assert.match(res.errors.join("\n"), /exactly one locator/i);
      }

      const stubbed = applyStubToolResults(
        sm.buildSessionProjection().messages.filter((m) => m.role !== "system"),
        { ...analysis, activeStubToolResults: withOption.normalizedStubs },
      );
      assert.equal(stubbed.appliedCount, 1);
      assert.equal(getMessageText(stubbed.messages.find((m) => m.role === "toolResult")!), formatStubbedToolResultText("x"));
    });
  });

  describe("2. Housekeeping synthetic user prefixes & hot cache protection", () => {
    const HOUSEKEEPING_HEADERS = [
      "[Housekeeping Context Guidance] settlement preparation",
      "[Housekeeping Context Guidance from parent] quiet archive",
      "[Advisory Context Guidance from parent] non-mandatory",
      "[Advisory Context Guidance] disposable: prior logs",
    ];

    it("registers t1 housekeeping prefixes as synthetic, never external user turns", () => {
      assert.ok(SYNTHETIC_USER_PREFIXES.includes(HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX));
      assert.ok(SYNTHETIC_USER_PREFIXES.includes("[Housekeeping Context Guidance"));
      assert.ok(SYNTHETIC_USER_PREFIXES.includes("[Advisory Context Guidance"));
      for (const header of HOUSEKEEPING_HEADERS) {
        assert.equal(isSyntheticUserMessage(makeUser(header)), true, header);
        assert.equal(isExternalUserMessage(makeUser(header)), false, header);
        assert.equal(
          isExternalUserMessage({ role: "user", content: header, timestamp: 1 } as unknown as AgentMessage),
          false,
          header,
        );
      }
      assert.equal(isExternalUserMessage(makeUser("[Task #T-9] Real task")), true);
    });

    it("does not advance activeTaskStartIndex or taskTurns and keeps Layer 1 hot KV-cache intact", () => {
      const sm = SessionManager.inMemory();
      sm.appendMessage(makeUser("[Task #T-7] Older task", 900));
      sm.appendMessage({
        ...makeAssistantText("Older settled reply", 901),
        content: [
          { type: "thinking" as const, thinking: "older reasoning eligible for Layer 1 evaporation" },
          { type: "text" as const, text: "Older settled reply" },
        ],
      });
      const settledUser = sm.appendMessage(makeUser("[Task #T-8] Settled previous task", 1000));
      const settledAssistant = sm.appendMessage({
        ...makeAssistantText("SETTLED | previous work complete", 1001),
        content: [
          { type: "thinking" as const, thinking: "settled reasoning must stay for hot KV-cache" },
          { type: "text" as const, text: "SETTLED | previous work complete" },
        ],
      });
      sm.appendMessage(makeUser("[Housekeeping Context Guidance] settle quietly", 1100));
      sm.appendMessage(makeUser("[Advisory Context Guidance from parent] optional", 1101));

      const messages = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const taskStart = findActiveTaskStartMessageIndex(messages);
      assert.equal(taskStart, 2, "Layer 1 boundary stays on the settled external task prompt");
      assert.equal(getMessageText(messages[taskStart]!).includes("[Task #T-8]"), true);

      const analysis = analyzeBranch(sm);
      assert.equal(analysis.slots[findActiveTaskStartSlotIndex(analysis.slots)]!.entry.id, settledUser);

      const snapshot = estimateWorkingMemory(sm, analysis, 1_000_000, undefined, messages);
      assert.equal(snapshot.taskTurns, 2, "housekeeping notices must not inflate taskTurns");

      const evap = applyThinkingEvaporation(messages, analysis);
      assert.equal(evap.activeTaskStartIndex, 2);
      assert.equal(hasThinking(evap.messages[1]!), false, "thinking strictly before the settled task boundary is still evaporated");
      assert.equal(hasThinking(evap.messages[3]!), true, "just-settled task thinking stays intact for hot KV-cache");
      assert.equal(getMessageText(evap.messages[3]!), "SETTLED | previous work complete");
      assert.ok(settledAssistant);
    });
  });

  describe("3. t1 differentiated Next receipt & outline", () => {
    it("tells housekeeping turn to finish quietly to idle, both in outline and compact_commit brief (fast path and armed path)", async () => {
      const h = createHarness();
      h.sm.appendMessage(makeUser("[Task #T-8] Previous task", 1000));
      h.sm.appendMessage(makeAssistantText("SETTLED", 1001));
      const uOld = h.sm.appendMessage(makeUser("Old housekeeping history", 1050));
      let ts = 1100;
      for (let i = 0; i < 4; i++) {
        appendClosedToolStep(h.sm, i, "read", `LAST_HEAVY_PAYLOAD_${i} `.repeat(60), ts);
        ts += 4;
      }
      h.sm.appendMessage(makeUser("[Housekeeping Context Guidance] quiet settlement", 1200));

      const analysis = analyzeBranch(h.sm);
      assert.equal(isT1HousekeepingPreparation(analysis, null), true);

      const fast = await h.callTool("compact_commit", {
        stubToolResults: [{ tail: 1, summary: "Housekeeping tail stub" }],
      });
      assert.equal(fast.details.committed, true);
      assert.equal(fast.details.housekeeping, true);
      const fastNext = fast.content[0].text.split("\n").find((l: string) => l.startsWith("- Next:"))!;
      assert.match(fastNext, /housekeeping|内务整备/i);
      assert.match(fastNext, /idle/i);
      assert.doesNotMatch(fastNext, /continue executing your current task/i);

      // Armed housekeeping path: outline and brief both use the quiet-idle wording.
      const prep = await h.callTool("compact_prepare", {
        induction: "Housekeeping settlement preparation",
        currentGoal: "内务整备",
      });
      assert.equal(prep.details.armed, true);
      const armedAnalysis = analyzeBranch(h.sm);
      const outline = buildSessionTreeOutlineText(armedAnalysis, {
        armed: true,
        induction: "Housekeeping settlement preparation",
        currentGoal: "内务整备",
        protectedFromEntryId: armedAnalysis.protectedFromEntryId!,
        remainingAttempts: 2,
        armedAt: new Date().toISOString(),
      });
      assert.match(outline, /结单内务整备|Housekeeping/i);
      assert.match(outline, /idle/i);
      assert.doesNotMatch(outline, /continue executing your original task in the same turn/i);

      const commit = await h.callTool("compact_commit", {
        ranges: [{ startId: uOld, endId: uOld, summary: "Housekeeping archived." }],
      });
      assert.equal(commit.details.committed, true);
      assert.equal(commit.details.housekeeping, true);
      const next = commit.content[0].text.split("\n").find((l: string) => l.startsWith("- Next:"))!;
      assert.match(next, /housekeeping|内务整备/i);
      assert.match(next, /idle/i);
      assert.match(next, /Do NOT continue old business actions|请勿继续执行旧业务/);
      assert.doesNotMatch(next, /Continue executing .* immediately/);
      assert.ok(uOld);
    });

    it("keeps the original continue-immediately wording for regular mid-task folds and t2 intake trims", async () => {
      const h = createHarness();
      const u1 = h.sm.appendMessage(makeUser("[Task #T-9] Fix parser bug", 1000));
      h.sm.appendMessage(makeAssistantText("Working", 1001));
      const u2 = h.sm.appendMessage(makeUser("Active step", 2000));

      await h.callTool("compact_prepare", { induction: "Fold old work", currentGoal: "Fix parser bug and run tests" });
      const armedAnalysis = analyzeBranch(h.sm);
      const outline = buildSessionTreeOutlineText(armedAnalysis, {
        armed: true,
        induction: "Fold old work",
        currentGoal: "Fix parser bug and run tests",
        protectedFromEntryId: armedAnalysis.protectedFromEntryId!,
        remainingAttempts: 2,
        armedAt: new Date().toISOString(),
      });
      assert.match(outline, /continue executing your original task in the same turn|请立即在同一轮继续执行原任务/);
      assert.doesNotMatch(outline, /结单内务整备/);

      const commit = await h.callTool("compact_commit", {
        ranges: [{ startId: u1, endId: u1, summary: "Task intake archived." }],
      });
      assert.equal(commit.details.committed, true);
      assert.equal(commit.details.housekeeping, false);
      const next = commit.content[0].text.split("\n").find((l: string) => l.startsWith("- Next:"))!;
      assert.equal(next, getMessages().receiptRegularContinue("Fix parser bug and run tests"));
      assert.match(next, /立即继续执行|Continue executing/);
      assert.doesNotMatch(next, /安静结束本轮|回到 idle|quietly end this turn|return to idle/i);
      assert.ok(u2);
    });

    it("detects housekeeping via latest real/housekeeping user prefix (skipping other synthetic user messages) and tightened semantics", () => {
      const sm = SessionManager.inMemory();
      sm.appendMessage(makeUser("[Task #T-1] Regular work", 1000));
      const regular = analyzeBranch(sm);
      assert.equal(isT1HousekeepingPreparation(regular, null), false);
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "Trim old logs", currentGoal: "Continue task" }),
        false,
      );
      // P2-4: generic English "housekeeping" must NOT trigger t1 quiet-idle semantics.
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "housekeeping of old logs", currentGoal: "Fix bug" }),
        false,
      );
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "Housekeeping preparation" }),
        false,
      );
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "t1 housekeeping prep" }),
        true,
      );
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "settlement housekeeping" }),
        true,
      );
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "Trim", currentGoal: "结单内务整备" }),
        true,
      );
      assert.equal(
        isT1HousekeepingPreparation(regular, { induction: "静默内务清理" }),
        true,
      );

      // P2-5: synthetic non-housekeeping user message after [Housekeeping Context Guidance] is skipped.
      sm.appendMessage(makeUser("[Housekeeping Context Guidance] quiet", 1100));
      assert.equal(isT1HousekeepingPreparation(analyzeBranch(sm), null), true);
      sm.appendMessage(makeUser("[Advisory Context Guidance from parent] note", 1150));
      assert.equal(
        isT1HousekeepingPreparation(analyzeBranch(sm), null),
        true,
        "advisory synthetic message must not shadow housekeeping prefix",
      );
      // A subsequent real external user message ends the housekeeping window.
      sm.appendMessage(makeUser("[Task #T-2] New task", 1200));
      assert.equal(isT1HousekeepingPreparation(analyzeBranch(sm), null), false);
    });
  });
});

function hasThinking(msg: AgentMessage): boolean {
  const content = (msg as unknown as Record<string, unknown>).content;
  if (!Array.isArray(content)) return false;
  return content.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "thinking");
}
