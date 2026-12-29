import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  discoverAndLoadExtensions,
  SessionManager,
  type ContextEvent,
  type ContextEventResult,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import selfCompactionExtension, {
  analyzeBranch,
  applyStubToolResults,
  checkFullFoldGuard,
  createSelfCompactionExtension,
  DEFAULT_WORKING_MEMORY_OPTIONS,
  estimateMessageTokens,
  estimateTextTokens,
  estimateWorkingMemory,
  extractRealUsageTokens,
  formatStubbedToolResultText,
  formatWorkingMemoryLine,
  getCompressibleSlots,
  IMAGE_TOKEN_ESTIMATE,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_CONTEXT_UNFOLD_CUSTOM_TYPE,
  STAGE2_TOOL_GATE_REASON,
  STUBBED_TOOL_RESULT_MARKER_KEY,
  type SelfCompactionOptions,
  type WorkingMemorySnapshot,
  validateAndNormalizeCommitRanges,
} from "../src/index.ts";
import { getMessages } from "../src/i18n/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ENTRY = path.resolve(__dirname, "../src/index.ts");

// M10.7.1 managed leaf sessions inject PI_CONTEXT_PHASE_CONTROL=1; legacy tests
// assume the default-off phase-control baseline. Isolate per file.
let savedPhaseControlEnv: string | undefined;
before(() => {
  savedPhaseControlEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});
after(() => {
  if (savedPhaseControlEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
  else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseControlEnv;
});

function makeUser(text: string, ts = Date.now()): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function makeAssistantText(
  text: string,
  ts = Date.now(),
  usageOverride?: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  const input = usageOverride?.input ?? 100;
  const output = usageOverride?.output ?? 50;
  const cacheRead = usageOverride?.cacheRead ?? 0;
  const cacheWrite = usageOverride?.cacheWrite ?? 0;
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  text?: string,
  ts = Date.now(),
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) {
    content.push({ type: "text", text });
  }
  for (const c of calls) {
    content.push({
      type: "toolCall",
      id: c.id,
      name: c.name,
      arguments: c.arguments,
    });
  }
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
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
  isError = false,
  ts = Date.now(),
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

interface TestHarness {
  sm: SessionManager;
  tools: Map<string, ToolDefinition<any, any, any>>;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  notifications: Array<{ message: string; type: string }>;
  setActiveToolsCalls: string[][];
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  checkToolCall(toolName: string, input?: Record<string, unknown>): Promise<{ block?: boolean; reason?: string } | undefined>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
  emitEvent(eventName: string, eventPayload?: Record<string, unknown>): Promise<void>;
  runCommand(name: string, args: string): Promise<void>;
}

function createHarness(opts?: { extOptions?: SelfCompactionOptions; contextWindow?: number }): TestHarness {
  const sm = SessionManager.inMemory();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: string }> = [];
  const setActiveToolsCalls: string[][] = [];

  const pi = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, opts);
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools(names: string[]) {
      setActiveToolsCalls.push(names);
    },
  } as unknown as ExtensionAPI;

  if (opts?.extOptions) {
    createSelfCompactionExtension(opts.extOptions)(pi);
  } else {
    selfCompactionExtension(pi);
  }

  const makeCtx = (): ExtensionContext =>
    ({
      sessionManager: sm,
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      ...(opts?.contextWindow !== undefined ? { model: { contextWindow: opts.contextWindow } } : {}),
      ui: {
        notify(message: string, type = "info") {
          notifications.push({ message, type });
        },
      },
    }) as unknown as ExtensionContext;

  return {
    sm,
    tools,
    handlers,
    commands,
    notifications,
    setActiveToolsCalls,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name} to be registered`);
      return await tool.execute("tc-test", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async checkToolCall(toolName: string, input: Record<string, unknown> = {}) {
      const list = handlers.get("tool_call") ?? [];
      for (const h of list) {
        const res = await h({ type: "tool_call", toolCallId: "tc-gate", toolName, input }, makeCtx());
        if (res?.block) return res;
      }
      return undefined;
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const visibleBase =
        overrideMessages ??
        sm
          .buildSessionProjection()
          .messages.filter((m) => m.role !== "system");
      const event: ContextEvent = { type: "context", messages: visibleBase.slice() };
      const ctxHandlers = handlers.get("context") ?? [];
      let current = event.messages;
      for (const h of ctxHandlers) {
        const res = (await h({ type: "context", messages: current }, makeCtx())) as ContextEventResult | undefined;
        if (res?.messages) {
          current = res.messages;
        }
      }
      return current;
    },
    async emitEvent(eventName: string, eventPayload: Record<string, unknown> = {}) {
      const list = handlers.get(eventName) ?? [];
      for (const h of list) {
        await h({ type: eventName, ...eventPayload }, makeCtx());
      }
    },
    async runCommand(name: string, args: string) {
      const cmd = commands.get(name);
      assert.ok(cmd, `Expected command ${name} to be registered`);
      await cmd.handler(args, makeCtx() as ExtensionCommandContext);
    },
  };
}

describe("pi-self-compaction-extension", () => {
  it("rejects compact_commit when called before compact_prepare", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Turn 1 question", 1000));
    h.sm.appendMessage(makeAssistantText("Turn 1 answer", 1001));
    h.sm.appendMessage(makeUser("Turn 2 question", 1002));

    const res = await h.callTool("compact_commit", {
      ranges: [{ startId: "x", endId: "y", summary: "test" }],
    });

    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /compact_prepare/i);
    const foldEntries = h.sm
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE);
    assert.equal(foldEntries.length, 0);
  });

  it("does not arm or mount empty outline when no complete turn can be folded", async () => {
    const h = createHarness();
    h.sm.appendMessage({
      role: "system",
      content: "You are Pi.",
      timestamp: 900,
    } as SystemMessage);
    // No tool step in the tail: the last complete Q&A turn is protected, leaving nothing foldable.
    h.sm.appendMessage(makeUser("Only active turn question", 1000));

    const emptyInduction = await h.callTool("compact_prepare", { induction: "   " });
    assert.equal(emptyInduction.isError, true);
    assert.equal(emptyInduction.details.reason, "empty_induction");

    const prep = await h.callTool("compact_prepare", {
      induction: "Try to compact something",
    });

    assert.equal(prep.isError, undefined);
    assert.equal(prep.details.armed, false);
    assert.match(prep.content[0].text, /No compressible historical entries/i);

    const nextMessages = await h.runContext();
    assert.equal(
      nextMessages.some((m) => getMessageText(m).includes("[Session Tree Outline]")),
      false,
    );
  });

  it("executes full 2-stage flow: prepare -> temporary outline (not on disk) -> multi-range commit -> projected replacement", async () => {
    const h = createHarness();

    const sysId = h.sm.appendMessage({
      role: "system",
      content: "System prompt init",
      timestamp: 100,
    } as SystemMessage);
    const u1 = h.sm.appendMessage(makeUser("Phase 1: investigate build error", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Huge failing stack trace ".repeat(40), 1001));
    const a1Done = h.sm.appendMessage(makeAssistantText("Found root cause: missing tsconfig flag.", 1003));

    const keepMidU = h.sm.appendMessage(makeUser("Keep this middle milestone question", 2000));
    const keepMidA = h.sm.appendMessage(makeAssistantText("Keep this middle milestone answer", 2001));

    const u2 = h.sm.appendMessage(makeUser("Phase 2: run lint and inspect logs", 3000));
    const a2 = h.sm.appendMessage(makeAssistantText("Lint logs were noisy; fixed 3 unused imports.", 3001));

    const activeU = h.sm.appendMessage(makeUser("Now implement feature X", 4000));
    const activeA = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-prep", name: "compact_prepare", arguments: { induction: "compact phases 1 & 2" } }], undefined, 4001),
    );
    assert.ok(sysId && keepMidU && keepMidA && activeA);

    // Stage 1: compact_prepare
    const prep = await h.callTool("compact_prepare", {
      induction: "Fold Phase 1 build error investigation and Phase 2 lint noise; keep middle milestone.",
      currentGoal: "Implement feature X cleanly",
    });
    assert.equal(prep.isError, undefined);
    assert.equal(prep.details.armed, true);
    // Tail K-step protection anchors on the in-flight tool call, not the last user message.
    assert.equal(prep.details.protectedFromEntryId, activeA);

    // Next context call mounts [Session Tree Outline] temporarily at tail
    const ctxAfterPrepare = await h.runContext();
    const lastMsg = ctxAfterPrepare[ctxAfterPrepare.length - 1];
    assert.equal(lastMsg.role, "user");
    const outlineText = getMessageText(lastMsg);
    assert.match(outlineText, /\[Session Tree Outline\]/);
    assert.match(outlineText, new RegExp(`id=${u1}`));
    assert.match(outlineText, new RegExp(`atomicSpan: ${activeA}`));
    assert.match(outlineText, /Fold Phase 1 build error investigation/);
    assert.match(outlineText, /Implement feature X cleanly/);

    // Verify outline was NEVER persisted to session entries
    const serializedBranch = JSON.stringify(h.sm.getEntries());
    assert.equal(serializedBranch.includes("[Session Tree Outline]"), false);

    // Stage 2: compact_commit with TWO non-overlapping ranges (one intentionally reversed to test auto-swap)
    const commit = await h.callTool("compact_commit", {
      ranges: [
        {
          startId: a1Done,
          endId: u1,
          label: "Phase 1 Build Debug",
          summary: "Investigated build failure; root cause was missing tsconfig flag.",
        },
        {
          startId: u2,
          endId: a2,
          label: "Phase 2 Lint Cleanup",
          summary: "Fixed 3 unused imports from lint output.",
        },
      ],
    });
    assert.equal(commit.isError, undefined);
    assert.equal(commit.details.committed, true);
    assert.equal(commit.details.ranges.length, 2);
    assert.equal(commit.details.ranges[0].startId, u1);
    assert.equal(commit.details.ranges[0].endId, a1Done);
    assert.equal(commit.details.totalOriginalEntries, 5);
    assert.ok(commit.details.estimatedSavedTokens > 0);

    // Next context call: outline is unmounted AND both folded ranges are replaced cleanly
    const ctxAfterCommit = await h.runContext();
    assert.equal(
      ctxAfterCommit.some((m) => getMessageText(m).includes("[Session Tree Outline]")),
      false,
    );

    const texts = ctxAfterCommit.map(getMessageText);
    assert.equal(texts.some((t) => t.includes("Huge failing stack trace")), false);
    assert.equal(texts.some((t) => t.includes("Lint logs were noisy")), false);
    assert.equal(texts.some((t) => t.includes("[Compacted Context Block:") && t.includes("Phase 1 Build Debug")), true);
    assert.equal(texts.some((t) => t.includes("[Compacted Context Block:") && t.includes("Phase 2 Lint Cleanup")), true);
    assert.equal(texts.some((t) => t.includes("Keep this middle milestone question")), true);
    assert.equal(texts.some((t) => t.includes("Keep this middle milestone answer")), true);
    assert.equal(texts.some((t) => t.includes("Now implement feature X")), true);

    // Verify convertToLlm accepts the projected messages cleanly
    const llmMsgs = convertToLlm(ctxAfterCommit);
    assert.equal(llmMsgs.length, ctxAfterCommit.length);
  });

  it("safety-snaps partial tool-call spans outward to prevent orphaned toolCall/toolResult", async () => {
    // One protected tail step keeps the later span protected, so the earlier span is foldable.
    const h = createHarness({ extOptions: { protectedTailSteps: 1 } });
    const u0 = h.sm.appendMessage(makeUser("Earlier setup", 900));
    const a0 = h.sm.appendMessage(
      makeAssistantToolCalls(
        [
          { id: "tc-a", name: "read", arguments: { path: "a.ts" } },
          { id: "tc-b", name: "read", arguments: { path: "b.ts" } },
        ],
        undefined,
        901,
      ),
    );
    const t0 = h.sm.appendMessage(makeToolResult("tc-a", "read", "content of a.ts", false, 902));
    const t0b = h.sm.appendMessage(makeToolResult("tc-b", "read", "content of b.ts", false, 903));
    h.sm.appendMessage(makeUser("Inspect logs", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-next", name: "bash", arguments: { command: "ls" } }], undefined, 1001),
    );
    h.sm.appendMessage(makeToolResult("tc-next", "bash", "file1.ts", false, 1002));
    const activeU = h.sm.appendMessage(makeUser("Current active task", 2000));
    assert.ok(u0 && activeU);

    await h.callTool("compact_prepare", { induction: "Fold file reads" });

    // Slice inside atomicSpan a0..t0b; snapping must expand to the whole tool-call group.
    const commit = await h.callTool("compact_commit", {
      ranges: [
        {
          startId: t0,
          endId: t0,
          summary: "Read a.ts and b.ts via parallel tool calls.",
        },
      ],
    });

    assert.equal(commit.isError, undefined);
    assert.equal(commit.details.committed, true);
    assert.equal(commit.details.ranges[0].startId, a0);
    assert.equal(commit.details.ranges[0].endId, t0b);
    assert.ok(commit.details.snappedNotes.length > 0);

    const projected = await h.runContext();
    assert.equal(projected.some((m) => m.role === "toolResult" && (m as any).toolCallId === "tc-a"), false);
    assert.match(getMessageText(projected[0]), /Earlier setup/);
    assert.match(getMessageText(projected[1]), /\[Compacted Context Block:/);
    assert.match(projected.map(getMessageText).join("\n"), /Current active task/);
    assert.match(getMessageText(projected.at(-1)!), /^\[Working Memory\]/);
  });

  it("blocks touching leading system entries and protected active-turn tail", async () => {
    const h = createHarness();
    const sysId = h.sm.appendMessage({ role: "system", content: "Root system prompt", timestamp: 100 } as SystemMessage);
    const u1 = h.sm.appendMessage(makeUser("Old turn", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Old reply", 1001));
    const activeU = h.sm.appendMessage(makeUser("Active turn", 2000));

    await h.callTool("compact_prepare", { induction: "Try bad ranges" });

    // Attempt 1: touch leading system entry -> error, 1 attempt left
    const res1 = await h.callTool("compact_commit", {
      ranges: [{ startId: sysId, endId: a1, summary: "bad" }],
    });
    assert.equal(res1.isError, true);
    assert.equal(res1.details.disarmed, false);
    assert.equal(res1.details.remainingAttempts, 1);

    // Attempt 2: touch protected active turn -> error & auto-disarm
    const res2 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: activeU, summary: "bad" }],
    });
    assert.equal(res2.isError, true);
    assert.equal(res2.details.disarmed, true);
    assert.equal(res2.details.remainingAttempts, 0);

    // Confirm outline is unmounted after auto-disarm
    const ctxAfter = await h.runContext();
    assert.equal(
      ctxAfter.some((m) => getMessageText(m).includes("[Session Tree Outline]")),
      false,
    );
  });

  it("rejects overlapping ranges with 1 retry chance and auto-disarms after limit", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Step 1", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Result 1", 1001));
    const u2 = h.sm.appendMessage(makeUser("Step 2", 1002));
    const a2 = h.sm.appendMessage(makeAssistantText("Result 2", 1003));
    h.sm.appendMessage(makeUser("Active turn", 2000));

    await h.callTool("compact_prepare", { induction: "Fold steps 1 and 2" });

    // Overlapping ranges: u1..u2 and a1..a2
    const errRes = await h.callTool("compact_commit", {
      ranges: [
        { startId: u1, endId: u2, summary: "Part A" },
        { startId: a1, endId: a2, summary: "Part B" },
      ],
    });
    assert.equal(errRes.isError, true);
    assert.match(errRes.content[0].text, /Overlapping ranges/i);
    assert.equal(errRes.details.remainingAttempts, 1);

    // Still armed on retry
    const ctxRetry = await h.runContext();
    assert.equal(
      ctxRetry.some((m) => getMessageText(m).includes(getMessages().outlineRemainingAttempts(1))),
      true,
    );

    // Retry with valid non-overlapping ranges succeeds!
    const okRes = await h.callTool("compact_commit", {
      ranges: [
        { startId: u1, endId: a1, summary: "Step 1 done" },
        { startId: u2, endId: a2, summary: "Step 2 done" },
      ],
    });
    assert.equal(okRes.isError, undefined);
    assert.equal(okRes.details.committed, true);
  });

  it("unmounts outline on cancel:true and on agent_settled / session_tree / session_before_switch", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Old", 1000));
    h.sm.appendMessage(makeAssistantText("Old reply", 1001));
    h.sm.appendMessage(makeUser("Active", 2000));

    // Cancel path
    await h.callTool("compact_prepare", { induction: "Will cancel" });
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), true);

    const cancelRes = await h.callTool("compact_commit", { cancel: true });
    assert.equal(cancelRes.isError, undefined);
    assert.equal(cancelRes.details.cancelled, true);
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), false);

    // agent_settled cleanup
    await h.callTool("compact_prepare", { induction: "Will abort before commit" });
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), true);
    await h.emitEvent("agent_settled", { aborted: true });
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), false);

    // session_tree cleanup
    await h.callTool("compact_prepare", { induction: "Will jump tree" });
    await h.emitEvent("session_tree", { newLeafId: null, oldLeafId: null });
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), false);

    // session_before_switch cleanup
    await h.callTool("compact_prepare", { induction: "Will switch session" });
    await h.emitEvent("session_before_switch", { reason: "resume" });
    assert.equal((await h.runContext()).some((m) => getMessageText(m).includes("[Session Tree Outline]")), false);
  });

  it("supports multi-round stacked compaction, branch rollback recovery, and /self-compact status & unfold", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Round 1 user", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Round 1 assistant", 1001));
    const u2 = h.sm.appendMessage(makeUser("Round 2 user", 2000));
    const a2 = h.sm.appendMessage(makeAssistantText("Round 2 assistant", 2001));
    const preFoldLeaf = h.sm.appendMessage(makeUser("Turn 3 prompt", 3000));

    // Compaction Round 1: fold u1..a1
    await h.callTool("compact_prepare", { induction: "Fold round 1" });
    const c1 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, label: "R1", summary: "Round 1 summary." }],
    });
    assert.equal(c1.details.committed, true);
    const batch1Id = c1.details.batchId as string;

    // Continue conversation
    h.sm.appendMessage(makeAssistantText("Turn 3 reply", 3001));
    h.sm.appendMessage(makeUser("Turn 4 prompt", 4000));

    // Compaction Round 2: outline should show [FOLDED u1..a1], and we merge u1..a2 into a wider fold!
    await h.callTool("compact_prepare", { induction: "Merge R1 and R2" });
    const outlineCtx = await h.runContext();
    const outlineText = getMessageText(outlineCtx[outlineCtx.length - 1]);
    assert.match(outlineText, new RegExp(`\\[FOLDED ${u1}\\.\\.${a1}\\]`));

    const c2 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a2, label: "R1+R2", summary: "Merged Round 1 & 2 summary." }],
    });
    assert.equal(c2.details.committed, true);
    const batch2Id = c2.details.batchId as string;
    assert.notEqual(batch1Id, batch2Id);

    const afterR2 = await h.runContext();
    assert.equal(afterR2.some((m) => getMessageText(m).includes("Merged Round 1 & 2 summary.")), true);
    assert.equal(afterR2.some((m) => getMessageText(m).includes("Round 1 user")), false);
    assert.equal(afterR2.some((m) => getMessageText(m).includes("Round 2 assistant")), false);

    // /self-compact status
    await h.runCommand("self-compact", "status");
    const statusMsg = h.notifications[h.notifications.length - 1]?.message ?? "";
    assert.ok(statusMsg.includes(getMessages().statusActiveBatches(2)));
    assert.ok(statusMsg.includes(getMessages().statusEffectiveFolds(1)));

    // /self-compact unfold last -> undoes Round 2, automatically re-exposing Round 1's fold!
    await h.runCommand("self-compact", "unfold last");
    const afterUnfoldLast = await h.runContext();
    assert.equal(afterUnfoldLast.some((m) => getMessageText(m).includes("Round 1 summary.")), true);
    assert.equal(afterUnfoldLast.some((m) => getMessageText(m).includes("Round 2 user")), true);
    assert.equal(afterUnfoldLast.some((m) => getMessageText(m).includes("Round 2 assistant")), true);

    // /self-compact unfold all -> restores everything
    await h.runCommand("self-compact", "unfold all");
    const afterUnfoldAll = await h.runContext();
    assert.equal(afterUnfoldAll.some((m) => getMessageText(m).includes("Round 1 user")), true);
    assert.equal(afterUnfoldAll.some((m) => getMessageText(m).includes("Round 1 assistant")), true);
    assert.equal(afterUnfoldAll.some((m) => getMessageText(m).includes("[Compacted Context Block:")), false);

    const unfoldEntries = h.sm
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE);
    assert.equal(unfoldEntries.length, 2);

    // Branch rollback test: navigate back to preFoldLeaf (before Round 1 fold entry)
    h.sm.branch(preFoldLeaf);
    const afterRollback = await h.runContext();
    assert.equal(afterRollback.some((m) => getMessageText(m).includes("Round 1 user")), true);
    assert.equal(afterRollback.some((m) => getMessageText(m).includes("Round 2 assistant")), true);
    assert.equal(afterRollback.some((m) => getMessageText(m).includes("[Compacted Context Block:")), false);
  });

  it("detects post-snap overlap when two ranges split the same atomic tool span", async () => {
    const h = createHarness({ extOptions: { protectedTailSteps: 1 } });
    const u0 = h.sm.appendMessage(makeUser("Start", 900));
    const a0 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-snap", name: "bash", arguments: { command: "ls" } }], undefined, 901),
    );
    const t0 = h.sm.appendMessage(makeToolResult("tc-snap", "bash", "file1.ts", false, 902));
    const u1 = h.sm.appendMessage(makeUser("Next step", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-next", name: "bash", arguments: { command: "pwd" } }], undefined, 1001),
    );
    h.sm.appendMessage(makeToolResult("tc-next", "bash", "/repo", false, 1002));
    h.sm.appendMessage(makeUser("Active turn", 2000));

    await h.callTool("compact_prepare", { induction: "Fold earlier work" });

    // Disjoint raw IDs (u0..a0 and t0..t0), but both snap across atomicSpan a0..t0 -> overlap.
    const res = await h.callTool("compact_commit", {
      ranges: [
        { startId: u0, endId: a0, summary: "Part 1" },
        { startId: t0, endId: t0, summary: "Part 2" },
      ],
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Overlapping ranges/i);
  });

  it("supports /self-compact unfold <specificBatchId> without affecting other active batches", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Block 1 user", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Block 1 assistant", 1001));
    const u2 = h.sm.appendMessage(makeUser("Block 2 user", 2000));
    const a2 = h.sm.appendMessage(makeAssistantText("Block 2 assistant", 2001));
    h.sm.appendMessage(makeUser("Active turn", 3000));

    await h.callTool("compact_prepare", { induction: "Fold block 1" });
    const c1 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, summary: "Summary B1" }],
    });
    const batch1Id = c1.details.batchId as string;

    await h.callTool("compact_prepare", { induction: "Fold block 2" });
    const c2 = await h.callTool("compact_commit", {
      ranges: [{ startId: u2, endId: a2, summary: "Summary B2" }],
    });
    assert.equal(c2.details.committed, true);

    await h.runCommand("self-compact", `unfold ${batch1Id}`);
    const projected = await h.runContext();
    const texts = projected.map(getMessageText);
    assert.equal(texts.some((t) => t.includes("Block 1 user")), true);
    assert.equal(texts.some((t) => t.includes("Summary B1")), false);
    assert.equal(texts.some((t) => t.includes("Summary B2")), true);
    assert.equal(texts.some((t) => t.includes("Block 2 user")), false);
  });

  it("loads cleanly via Pi discoverAndLoadExtensions with 0 errors and exposes only compact_prepare + compact_commit", async () => {
    const result = await discoverAndLoadExtensions([EXTENSION_ENTRY], process.cwd());
    assert.equal(result.errors.length, 0, `Unexpected loader errors: ${JSON.stringify(result.errors)}`);
    assert.equal(result.extensions.length, 1);

    const ext = result.extensions[0];
    const toolNames = Array.from(ext.tools.keys()).sort();
    assert.deepEqual(toolNames, ["compact_commit", "compact_prepare"]);
    assert.equal(ext.commands.has("self-compact"), true);
    assert.equal(ext.handlers.has("context"), true);
    assert.equal(ext.handlers.has("tool_call"), true);
    assert.equal(ext.handlers.has("agent_settled"), true);
    assert.equal(ext.handlers.has("session_start"), true);
    assert.equal(ext.handlers.has("session_tree"), true);
    assert.equal(ext.handlers.has("session_before_switch"), true);
    assert.equal(ext.handlers.has("session_shutdown"), true);
  });

  it("enforces Stage 2 tool_call hard gate (including same-batch parallel calls) and unlocks tools after [Self-Compaction Brief]", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });
    const u1 = h.sm.appendMessage(makeUser("Phase 1 logs", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Verbose build output ".repeat(40), 1001, { input: 20_000, output: 1_000 }));
    h.sm.appendMessage(makeUser("Now fix parser bug", 2000));

    // Before Stage 1: regular tools are unrestricted
    assert.equal(await h.checkToolCall("bash", { command: "npm test" }), undefined);
    assert.equal(await h.checkToolCall("compact_prepare", { induction: "fold" }), undefined);

    // Simulate a mistaken same-batch parallel call: [compact_prepare, bash]
    const prep = await h.callTool("compact_prepare", {
      induction: "Fold Phase 1 verbose logs",
      currentGoal: "Fix parser bug and run tests",
    });
    assert.equal(prep.details.armed, true);
    // Never mutates top-level active tools (KV Cache preserved)
    assert.equal(h.setActiveToolsCalls.length, 0);

    // Immediate subsequent bash/read/compact_prepare calls are hard-blocked
    const blockedBash = await h.checkToolCall("bash", { command: "npm test" });
    assert.equal(blockedBash?.block, true);
    assert.equal(blockedBash?.reason, STAGE2_TOOL_GATE_REASON);

    const blockedRead = await h.checkToolCall("read", { path: "src/index.ts" });
    assert.equal(blockedRead?.block, true);

    const blockedPrep = await h.checkToolCall("compact_prepare", { induction: "again" });
    assert.equal(blockedPrep?.block, true);

    // compact_commit IS allowed in Stage 2
    assert.equal(await h.checkToolCall("compact_commit", { ranges: [] }), undefined);

    // Outline explicitly reminds about Stage 2 lock and seamless continuation
    const outlineCtx = await h.runContext();
    const outlineText = getMessageText(outlineCtx[outlineCtx.length - 1]);
    assert.match(outlineText, /STRICT STAGE 2 GATE|严格 Stage 2 门禁/);
    assert.match(outlineText, /\[Self-Compaction Brief\]/);

    // Stage 2 commit returns concise 4-line [Self-Compaction Brief] and unlocks all tools in the same loop
    const commit = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, label: "Phase 1", summary: "Phase 1 build logs archived." }],
    });
    assert.equal(commit.isError, undefined);
    const briefText = commit.content[0].text as string;
    const briefLines = briefText.split("\n");
    assert.equal(briefLines.length, 4);
    assert.match(briefLines[0], /^\[Self-Compaction Brief\] batch=fold-/);
    assert.match(briefLines[1], new RegExp(`^- Folded: 1 range\\(s\\) \\(${u1}\\.\\.${a1}\\), 2 entries -> 1 summary block\\(s\\)$`));
    assert.match(briefLines[2], /^- Context: ~\d+ -> ~\d+ tokens \(freed ~\d+ tokens\)$/);
    assert.equal(
      briefLines[3],
      getMessages().receiptRegularContinue("Fix parser bug and run tests"),
    );

    // Immediately unlocked in the same loop without settling
    assert.equal(await h.checkToolCall("bash", { command: "npm test" }), undefined);
    assert.equal(await h.checkToolCall("read", { path: "src/index.ts" }), undefined);
    assert.equal(h.setActiveToolsCalls.length, 0);
  });

  it("mounts the objective single-line [Working Memory] HUD at every level with zero imperative nudges and never persists to disk", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });

    const u1 = h.sm.appendMessage(makeUser("Short turn 1", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Short reply 1", 1001, { input: 100, output: 50 }));
    h.sm.appendMessage(makeUser("Active short turn", 1002));
    const shortCtx = await h.runContext();
    const shortTail = getMessageText(shortCtx[shortCtx.length - 1]);
    assert.match(shortTail, /^\[Working Memory\] ctx=~\d+(?:\.\d+)?k?\/1000k \(\d+\.\d+%\) \| unfolded=\d+ \(tasks=\d+\) \| heavy_outputs=0 \(~0k tok\) \| folds=0$/);
    assert.doesNotMatch(shortTail, /warning=|consider|compact|Elevated|建议|请/i);

    // Low/medium water (48k / 1000k = 4.8%) is still pure objective telemetry.
    h.sm.appendMessage(makeAssistantText("Medium reply", 2000, { input: 40_000, cacheRead: 7_000, output: 1_000 }));
    h.sm.appendMessage(makeUser("Next turn", 2001));
    const regCtx = await h.runContext();
    const regTail = getMessageText(regCtx[regCtx.length - 1]);
    assert.match(regTail, /^\[Working Memory\] ctx=~48k\/1000k \(4\.8%\) \| unfolded=4 \(tasks=2\) \| heavy_outputs=0 \(~0k tok\) \| folds=0$/);
    assert.doesNotMatch(regTail, /warning=|consider|compact|Elevated|建议|请/i);

    // 275k / 1000k = 27.5% — no warning, no nudge.
    h.sm.appendMessage(makeAssistantText("Heavy analysis", 3000, { input: 200_000, cacheRead: 70_000, cacheWrite: 3_000, output: 2_000 }));
    h.sm.appendMessage(makeUser("Continue heavy task", 3001));
    const highCtx = await h.runContext();
    const highTail = getMessageText(highCtx[highCtx.length - 1]);
    assert.match(highTail, /^\[Working Memory\] ctx=~275k\/1000k \(27\.5%\) \| unfolded=6 \(tasks=3\) \| heavy_outputs=0 \(~0k tok\) \| folds=0 \| /);
    assert.ok(highTail.endsWith(getMessages().workingMemoryHighWaterZeroHeavy));
    assert.doesNotMatch(highTail, /warning=|consider|compact|Elevated|建议|请/i);

    // While armed (Stage 2), [Session Tree Outline] is shown instead of [Working Memory]
    await h.callTool("compact_prepare", { induction: "Fold early turns" });
    const armedCtx = await h.runContext();
    assert.equal(armedCtx.some((m) => getMessageText(m).includes("[Session Tree Outline]")), true);
    assert.equal(armedCtx.some((m) => getMessageText(m).includes("[Working Memory]")), false);

    // After commit, folds=1 is reflected and [Working Memory] is still never written to session entries
    await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, summary: "Short turn 1 folded." }],
    });
    const afterFoldCtx = await h.runContext();
    const afterFoldTail = getMessageText(afterFoldCtx[afterFoldCtx.length - 1]);
    assert.match(afterFoldTail, /\[Working Memory\].*\| unfolded=4 \(tasks=2\) \| heavy_outputs=0 \(~0k tok\) \| folds=1/);

    const serializedEntries = JSON.stringify(h.sm.getEntries());
    assert.equal(serializedEntries.includes("[Working Memory]"), false);
    assert.equal(serializedEntries.includes("[Session Tree Outline]"), false);
  });

  it("adds restored tokens back into estimateWorkingMemory after self-context-unfold (single, stacked, and same-window cancel-out)", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });
    const now = Date.now();
    const u1 = h.sm.appendMessage(makeUser("Phase 1 verbose logs ".repeat(120), now - 50_000));
    const a1 = h.sm.appendMessage(makeAssistantText("Phase 1 detailed output ".repeat(120), now - 49_000, { input: 20_000, output: 1_000 }));
    const u2 = h.sm.appendMessage(makeUser("Phase 2 verbose logs ".repeat(120), now - 40_000));
    const a2 = h.sm.appendMessage(makeAssistantText("Phase 2 detailed output ".repeat(120), now - 39_000, { input: 35_000, output: 1_000 }));
    h.sm.appendMessage(makeUser("Active turn 3", now - 30_000));

    // Round 1 fold: u1..a1
    await h.callTool("compact_prepare", { induction: "Fold phase 1" });
    const c1 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, label: "P1", summary: "P1 done." }],
    });
    assert.equal(c1.details.committed, true);
    const saved1 = c1.details.estimatedSavedTokens as number;
    assert.ok(saved1 > 0);

    // Round 2 stacked fold: u1..a2
    await h.callTool("compact_prepare", { induction: "Merge phase 1 and 2" });
    const c2 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a2, label: "P1+P2", summary: "P1 and P2 done." }],
    });
    assert.equal(c2.details.committed, true);
    const saved2 = c2.details.estimatedSavedTokens as number;
    assert.ok(saved2 > 0);

    // Post-fold assistant response with real provider usage reflecting both folds
    const postFoldTs = Date.now() + 5_000;
    h.sm.appendMessage(makeAssistantText("Post-fold reply", postFoldTs, { input: 10_000, output: 500 }));

    const beforeUnfold = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(beforeUnfold.usedProviderUsage, true);
    assert.equal(beforeUnfold.estimatedTokens, 10_500);
    assert.equal(beforeUnfold.activeFoldCount, 1);

    // Unfold last (removes Round 2, re-exposes Round 1) -> adds back saved2
    await h.runCommand("self-compact", "unfold last");
    const afterUnfoldLast = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(afterUnfoldLast.usedProviderUsage, true);
    assert.equal(afterUnfoldLast.activeFoldCount, 1);
    assert.equal(afterUnfoldLast.estimatedTokens, 10_500 + saved2);

    // Unfold all (removes Round 1 too) -> adds back saved1 as well
    await h.runCommand("self-compact", "unfold all");
    const afterUnfoldAll = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(afterUnfoldAll.usedProviderUsage, true);
    assert.equal(afterUnfoldAll.activeFoldCount, 0);
    assert.equal(afterUnfoldAll.estimatedTokens, 10_500 + saved2 + saved1);

    // Fold and unfold both occurring AFTER latestUsageIndex -> net delta cancels out to 0
    await h.callTool("compact_prepare", { induction: "Temporary fold" });
    const c3 = await h.callTool("compact_commit", {
      ranges: [{ startId: u2, endId: a2, summary: "Temp fold." }],
    });
    assert.equal(c3.details.committed, true);
    await h.runCommand("self-compact", "unfold last");
    const afterRoundTrip = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(afterRoundTrip.estimatedTokens, afterUnfoldAll.estimatedTokens);
  });

  it("protects post-fold token estimates from msgTs === 0, missing timestamp, and pre-fold usage penetrating fold boundaries", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });
    const u1 = h.sm.appendMessage(makeUser("Old verbose turn ".repeat(80), 0));
    const a1 = h.sm.appendMessage(makeAssistantText("Old huge output ".repeat(80), 0, { input: 240_000, output: 1_000 }));
    h.sm.appendMessage(makeUser("Current task", 0));

    await h.callTool("compact_prepare", { induction: "Fold old huge turn" });
    const commit = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, summary: "Old turn folded." }],
    });
    assert.equal(commit.details.committed, true);

    // Case 1: Assistant message after fold with msgTs === 0 and huge stale usage must be ignored,
    // and the estimate is extrapolated from the last pre-fold usage via the fold ratio (~est).
    h.sm.appendMessage(makeAssistantText("Zero-ts stale reply", 0, { input: 250_000, output: 1_000 }));
    const snapZeroTs = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(snapZeroTs.usedProviderUsage, false);
    assert.equal(snapZeroTs.isEstimatedAfterFold, true);
    assert.ok(snapZeroTs.estimatedTokens > 5_000 && snapZeroTs.estimatedTokens < 50_000, `Expected extrapolated estimate, got ${snapZeroTs.estimatedTokens}`);

    // Case 2: Assistant message after fold with missing timestamp (undefined) must also be ignored
    const missingTsMsg = makeAssistantText("Missing-ts stale reply", Date.now(), { input: 260_000, output: 1_000 });
    delete (missingTsMsg as unknown as Record<string, unknown>).timestamp;
    h.sm.appendMessage(missingTsMsg);
    const snapMissingTs = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(snapMissingTs.usedProviderUsage, false);
    assert.equal(snapMissingTs.isEstimatedAfterFold, true);
    assert.ok(snapMissingTs.estimatedTokens > 5_000 && snapMissingTs.estimatedTokens < 50_000);

    // Case 3: Assistant message after fold with msgTs < foldTs (older than fold creation) must be ignored
    const stalePreFoldTs = Date.now() - 60_000;
    h.sm.appendMessage(makeAssistantText("Pre-fold-ts stale reply", stalePreFoldTs, { input: 270_000, output: 1_000 }));
    const snapPreFoldTs = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(snapPreFoldTs.usedProviderUsage, false);
    assert.equal(snapPreFoldTs.isEstimatedAfterFold, true);
    assert.ok(snapPreFoldTs.estimatedTokens > 5_000 && snapPreFoldTs.estimatedTokens < 50_000);

    // Case 4: Valid post-fold assistant message (msgTs >= foldTs) IS accepted as provider usage
    const freshPostFoldTs = Date.now() + 5_000;
    h.sm.appendMessage(makeAssistantText("Fresh post-fold reply", freshPostFoldTs, { input: 12_000, output: 500 }));
    const snapFresh = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(snapFresh.usedProviderUsage, true);
    assert.equal(snapFresh.estimatedTokens, 12_500);
  });

  it("applies tail K-step protection over legacy turn boundaries and keeps passive custom_message fallback", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Initial user prompt", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Initial assistant answer", 1001));

    // Delegated / orchestrated turn started by custom_message (triggerTurn: true)
    const cmTrigger = h.sm.appendCustomMessageEntry(
      "orchestrator-dispatch",
      "Execute delegated subtask #42",
      true,
      { triggerTurn: true },
    );
    const a2 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-delegated", name: "compact_prepare", arguments: { induction: "fold initial" } }], undefined, 2001),
    );

    const analysis1 = analyzeBranch(h.sm);
    assert.ok(cmTrigger);
    // The unclosed tool call is the protected tail step; the custom turn boundary is no longer the anchor.
    assert.equal(analysis1.protectedFromEntryId, a2);

    const prep = await h.callTool("compact_prepare", { induction: "Fold initial user turn" });
    assert.equal(prep.details.armed, true);
    assert.equal(prep.details.protectedFromEntryId, a2);

    // Everything before the in-flight tool call is now foldable, including the custom turn entry.
    const okCommit = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: cmTrigger, summary: "Initial turn folded." }],
    });
    assert.equal(okCommit.isError, undefined);
    assert.equal(okCommit.details.committed, true);
    assert.ok(a2);

    // Passive custom_message fallback (no tool span in the tail) uses the last genuine turn boundary.
    const h2 = createHarness();
    h2.sm.appendMessage(makeUser("Older user turn", 2500));
    h2.sm.appendMessage(makeAssistantText("Older answer", 2501));
    const u2 = h2.sm.appendMessage(makeUser("Next regular user turn", 3000));
    h2.sm.appendMessage(makeAssistantText("Working on it", 3001));
    h2.sm.appendCustomMessageEntry("status-note", "Background context note", false, { triggerTurn: false });
    h2.sm.appendMessage(makeAssistantText("Still in u2 turn", 3003));

    const analysis2 = analyzeBranch(h2.sm);
    assert.equal(analysis2.protectedFromEntryId, u2);

    // Default custom_message without explicit triggerTurn flag (as persisted by pi-coding-agent) still protects the active turn
    const cmDefault = h2.sm.appendCustomMessageEntry("subagent-followup", "Continue delegated workflow", true);
    h2.sm.appendMessage(makeAssistantText("Handling followup", 4001));
    const analysis3 = analyzeBranch(h2.sm);
    assert.equal(analysis3.protectedFromEntryId, cmDefault);
  });

  it("keeps the in-flight tool call as the protected tail across a hidden custom_message", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Old turn question", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Old turn answer", 1001));
    const activeU = h.sm.appendMessage(makeUser("Current active user turn", 2000));

    // pi-coding-agent persists the before_agent_start injection immediately after the
    // user entry: display === false and details === undefined (delegation-mode-context).
    const injected = h.sm.appendCustomMessageEntry(
      "delegation-mode-context",
      "Delegation mode enabled for this turn",
      false,
      undefined,
    );
    const activeA = h.sm.appendMessage(
      makeAssistantToolCalls(
        [{ id: "tc-prep", name: "compact_prepare", arguments: { induction: "fold old turn" } }],
        undefined,
        2001,
      ),
    );
    assert.ok(injected && activeA);

    const analysis = analyzeBranch(h.sm);
    assert.equal(
      analysis.protectedFromEntryId,
      activeA,
      "the protected tail anchors on the in-flight tool call, not the earlier user message",
    );

    const prep = await h.callTool("compact_prepare", { induction: "Fold old turn" });
    assert.equal(prep.details.armed, true);
    assert.equal(prep.details.protectedFromEntryId, activeA);

    const outlineText = getMessageText((await h.runContext()).at(-1)!);
    assert.match(outlineText, new RegExp(`id=${activeA}.*\\[PROTECTED - DO NOT SELECT\\]`));
    assert.match(outlineText, new RegExp(`id=${u1}`));

    // The injection and preceding user are before the protected tool-call step, so foldable.
    const okFold = await h.callTool("compact_commit", {
      ranges: [{ startId: activeU, endId: injected, summary: "Injection folded." }],
    });
    assert.equal(okFold.isError, undefined);
    assert.equal(okFold.details.committed, true);

    // Folding only the completed old turn still succeeds in a fresh armed cycle.
    await h.callTool("compact_prepare", { induction: "Fold old turn again" });
    const okCommit = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, summary: "Old turn folded." }],
    });
    assert.equal(okCommit.isError, undefined);
    assert.equal(okCommit.details.committed, true);
  });

  it("still treats genuinely turn-triggering custom_message as the active turn boundary", async () => {
    // A custom_message after an assistant reply with display !== false and no triggerTurn
    // flag is a real turn start; it must remain protected (no preceding user in the same turn).
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Earlier user", 1000));
    const a1 = h.sm.appendMessage(makeAssistantText("Earlier assistant reply", 1001));
    const cmVisible = h.sm.appendCustomMessageEntry(
      "orchestrator-dispatch",
      "Dispatch delegated subtask",
      true,
      undefined,
    );
    h.sm.appendMessage(makeAssistantText("Handling dispatched turn", 2001));

    const analysis = analyzeBranch(h.sm);
    assert.equal(analysis.protectedFromEntryId, cmVisible);
    assert.ok(u1 && a1);

    // A hidden injection with an explicit triggerTurn === true is also a real turn start,
    // but when a user message directly precedes it (no assistant/toolResult in between)
    // the whole same-turn slice is protected from that user message.
    const h2 = createHarness();
    const oldU = h2.sm.appendMessage(makeUser("Completed turn", 1000));
    h2.sm.appendMessage(makeAssistantText("Completed reply", 1001));
    const activeU2 = h2.sm.appendMessage(makeUser("Active user turn", 2000));
    const explicitTrigger = h2.sm.appendCustomMessageEntry(
      "system-injected-trigger",
      "Explicitly triggered follow-up",
      false,
      { triggerTurn: true },
    );
    h2.sm.appendMessage(makeAssistantText("Working on explicit trigger", 2001));

    const analysis2 = analyzeBranch(h2.sm);
    assert.equal(analysis2.protectedFromEntryId, activeU2);
    assert.ok(explicitTrigger && oldU);
  });

  it("does not add tokens back for an inner fold still covered by an active outer merged fold", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });
    const now = Date.now();
    const u1 = h.sm.appendMessage(makeUser("Phase 1 verbose logs ".repeat(120), now - 50_000));
    const a1 = h.sm.appendMessage(
      makeAssistantText("Phase 1 detailed output ".repeat(120), now - 49_000, { input: 20_000, output: 1_000 }),
    );
    const u2 = h.sm.appendMessage(makeUser("Phase 2 verbose logs ".repeat(120), now - 40_000));
    const a2 = h.sm.appendMessage(
      makeAssistantText("Phase 2 detailed output ".repeat(120), now - 39_000, { input: 35_000, output: 1_000 }),
    );
    h.sm.appendMessage(makeUser("Active turn", now - 30_000));

    // Inner fold: u1..a1
    await h.callTool("compact_prepare", { induction: "Fold phase 1" });
    const c1 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a1, label: "P1", summary: "P1 done." }],
    });
    assert.equal(c1.details.committed, true);
    const innerBatchId = c1.details.batchId as string;

    // Outer merged fold: u1..a2 supersedes the inner fold in effectiveRanges.
    await h.callTool("compact_prepare", { induction: "Merge phases 1 and 2" });
    const c2 = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: a2, label: "P1+P2", summary: "P1 and P2 done." }],
    });
    assert.equal(c2.details.committed, true);

    // Provider usage observed while the outer fold is active.
    h.sm.appendMessage(
      makeAssistantText("Post-fold reply", Date.now() + 5_000, { input: 10_000, output: 500 }),
    );

    const before = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(before.usedProviderUsage, true);
    assert.equal(before.estimatedTokens, 10_500);
    assert.equal(before.activeFoldCount, 1);

    // Individually unfold the inner batch while the outer merged fold stays active.
    await h.runCommand("self-compact", `unfold ${innerBatchId}`);
    const after = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(after.usedProviderUsage, true);
    assert.equal(after.activeFoldCount, 1, "the outer merged fold must remain effective");
    assert.equal(
      after.estimatedTokens,
      before.estimatedTokens,
      "unfolding an inner batch already covered by the outer fold must not add tokens back",
    );

    const projected = await h.runContext();
    assert.equal(projected.some((m) => getMessageText(m).includes("P1 and P2 done.")), true);
    assert.equal(projected.some((m) => getMessageText(m).includes("Phase 1 verbose logs")), false);
    assert.equal(projected.some((m) => getMessageText(m).includes("P1 done.")), false);
  });


describe("dual-track self-compaction upgrades", () => {
  it("keeps only the tail K tool steps protected so a 1-user/200-toolCall turn is foldable", async () => {
    const h = createHarness();
    const u1 = h.sm.appendMessage(makeUser("Implement the whole feature", 1000));
    const callIds: string[] = [];
    let ts = 1001;
    for (let i = 0; i < 200; i++) {
      const id = `tc-${i}`;
      callIds.push(id);
      h.sm.appendMessage(
        makeAssistantToolCalls([{ id, name: "bash", arguments: { command: `step ${i}` } }], undefined, ts++),
      );
      h.sm.appendMessage(makeToolResult(id, "bash", `output ${i}`, false, ts++));
    }
    // In-flight unclosed call: the current Stage-1 tool invocation.
    const activeCall = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-active", name: "compact_prepare", arguments: { induction: "fold" } }], undefined, ts++),
    );

    const analysis = analyzeBranch(h.sm);
    assert.ok(analysis.protectedFromIndex > analysis.indexById.get(u1)!, "early history must be foldable");
    const protectedSpan = analysis.atomicSpans.find(
      (sp) => sp.startIndex === analysis.protectedFromIndex,
    );
    assert.ok(protectedSpan, "protected boundary must align to a whole atomic span");

    const prep = await h.callTool("compact_prepare", { induction: "Fold the 200 earlier tool steps" });
    assert.equal(prep.details.armed, true);
    assert.equal(prep.details.protectedFromEntryId, analysis.protectedFromEntryId);
    assert.ok(analysis.indexById.get(activeCall)! >= analysis.protectedFromIndex, "in-flight call is protected");
    assert.ok(prep.details.compressibleCount >= 390);

    const earlyAssistant = h.sm.getBranch().find(
      (e) => e.type === "message" && (e.message as any).content?.some?.((b: any) => b.id === "tc-0"),
    );
    assert.ok(earlyAssistant);
    const commit = await h.callTool("compact_commit", {
      ranges: [{ startId: u1, endId: earlyAssistant!.id, summary: "All 200 tool steps archived." }],
    });
    // Mass-fold guard may soft-reject; override explicitly to verify the long-turn fold mechanics.
    if (commit.details.softRejected) {
      const forced = await h.callTool("compact_commit", {
        ranges: [{ startId: u1, endId: earlyAssistant!.id, summary: "All 200 tool steps archived." }],
        allowFullFold: true,
      });
      assert.equal(forced.details.committed, true);
    } else {
      assert.equal(commit.details.committed, true);
    }
  });

  it("protects only the latest active [TASK-PROMPT] plus explicit [ANCHOR] entries, leaving settled history foldable", async () => {
    const h = createHarness();
    const firstTask = h.sm.appendMessage(makeUser("[TASK-PROMPT] [Task #1] Old settled task", 1000));
    const firstReply = h.sm.appendMessage(makeAssistantText("old reply", 1001));
    const explicit = h.sm.appendMessage(makeUser("[ANCHOR] Keep this boundary decision", 1002));
    h.sm.appendMessage(makeAssistantText("reply", 1003));
    const ordinary = h.sm.appendMessage(makeUser("looks good, continue", 1004));
    h.sm.appendMessage(makeAssistantText("reply", 1005));
    const activeTask = h.sm.appendMessage(makeUser("[TASK-PROMPT] [Task #2] Active task", 1006));
    h.sm.appendMessage(makeAssistantText("reply", 1007));
    // Tail with no tool step: protected from last user.
    h.sm.appendMessage(makeUser("Current task", 2000));

    const analysis = analyzeBranch(h.sm);
    assert.deepEqual(analysis.anchorEntryIds, [explicit, activeTask]);
    assert.equal(analysis.anchorEntryIds.includes(firstTask), false);
    assert.equal(analysis.anchorEntryIds.includes(ordinary), false);

    // Settled historical [TASK-PROMPT] can be folded on the first shot without soft rejection.
    await h.callTool("compact_prepare", { induction: "Fold settled old task" });
    const foldOld = await h.callTool("compact_commit", {
      ranges: [{ startId: firstTask, endId: firstReply, summary: "Old task settled." }],
    });
    assert.equal(foldOld.isError, undefined);
    assert.equal(foldOld.details.committed, true);

    // Stage 2 outline marks only the active anchor with [ANCHOR] [TASK-PROMPT].
    await h.callTool("compact_prepare", { induction: "Inspect anchors" });
    const outline = getMessageText((await h.runContext()).at(-1)!);
    assert.match(outline, /\[ANCHOR\] \[TASK-PROMPT\]/);
    assert.match(outline, /Active task/);
    assert.equal(outline.includes("Old settled task"), false, "folded old [TASK-PROMPT] is replaced by its summary");
  });

  it("protects only the latest real [Task #<id>] header amid synthetic user injections", async () => {
    const h = createHarness();
    const oldTask = h.sm.appendMessage(makeUser("[Task #T-1] Implement phase one", 1000));
    const oldReply = h.sm.appendMessage(makeAssistantText("Phase one done.", 1001));
    h.sm.appendMessage(makeUser("[Subworker Turn Settled] worker-1 #T-1 SETTLED: done", 1002));
    h.sm.appendMessage(makeUser("[Task Steer #T-1] adjust scope", 1003));
    h.sm.appendMessage(makeUser("[External Direct-Steer] urgent note", 1004));
    h.sm.appendMessage(makeUser("↳ [Session Report -> lead] (memo) status ok", 1005));
    const activeTask = h.sm.appendMessage(makeUser("[Task #T-2] Implement phase two", 1006));
    h.sm.appendMessage(makeAssistantText("Working on phase two.", 1007));
    h.sm.appendMessage(makeUser("Current active turn", 2000));

    const analysis = analyzeBranch(h.sm);
    assert.deepEqual(analysis.anchorEntryIds, [activeTask], "only the latest real [Task #<id>] is an anchor");
    assert.equal(analysis.anchorEntryIds.includes(oldTask), false);

    // Historical [Task #T-1] folds on the first shot without soft rejection.
    await h.callTool("compact_prepare", { induction: "Fold settled task" });
    const foldOld = await h.callTool("compact_commit", {
      ranges: [{ startId: oldTask, endId: oldReply, summary: "Phase one archived." }],
    });
    assert.equal(foldOld.isError, undefined);
    assert.equal(foldOld.details.committed, true);

    // Stage 2 outline flags the active [Task #T-2] entry specifically.
    await h.callTool("compact_prepare", { induction: "Inspect active task anchor" });
    const outline = getMessageText((await h.runContext()).at(-1)!);
    const activeLine = outline.split("\n").find((l) => l.includes("[Task #T-2] Implement phase two"));
    assert.ok(activeLine);
    assert.match(activeLine, /\[ANCHOR\] \[TASK-PROMPT\]/);
  });

  it("formats a zero-subjectivity [Working Memory] HUD and appends only a neutral overflow note at 65%+", () => {
    const base: WorkingMemorySnapshot = {
      estimatedTokens: 60_000,
      contextWindow: 200_000,
      percent: 30,
      usedProviderUsage: true,
      isEstimatedAfterFold: false,
      unfoldedCount: 20,
      taskTurns: 4,
      heavyOutputCount: 2,
      heavyOutputTokens: 52_000,
      activeFoldCount: 0,
      compressibleEntries: 12,
      compressibleEstimatedTokens: 50_000,
      entriesSinceLastFold: 20,
      unfoldedClosedTasks: 0,
      archivableTasks: [],
    };
    const line = formatWorkingMemoryLine(base)!;
    assert.match(line, /^\[Working Memory\] ctx=~60k\/200k \(30\.0%\) \| unfolded=20 \(tasks=4\) \| heavy_outputs=2 \(~52k tok\) \| folds=0$/);
    assert.doesNotMatch(line, /warning=|consider|compact|Elevated|建议|请/i);

    assert.equal(formatWorkingMemoryLine({ ...base, percent: 64.9 })!.includes("warning="), false);
    assert.equal(formatWorkingMemoryLine({ ...base, percent: 65 })!.includes("warning="), true);
    assert.doesNotMatch(formatWorkingMemoryLine({ ...base, percent: 65 })!, /consider|compact|should|建议|请/i);
    assert.equal(formatWorkingMemoryLine(base, { enabled: false }), undefined);
    assert.equal(formatWorkingMemoryLine(base, { overflowWarningPercent: 80 })!.includes("warning="), false);

    // No window metadata: ctx omits /<window>k (<pct>%), neutral warning only at >=500k tok.
    const noWindow: WorkingMemorySnapshot = { ...base, contextWindow: undefined, percent: undefined };
    const noWindowLine = formatWorkingMemoryLine(noWindow)!;
    assert.match(noWindowLine, /^\[Working Memory\] ctx=~60k \| unfolded=20 \(tasks=4\) \| heavy_outputs=2 \(~52k tok\) \| folds=0$/);
    assert.doesNotMatch(noWindowLine, /warning=/);
    assert.ok(formatWorkingMemoryLine({ ...noWindow, estimatedTokens: 500_000 })!.endsWith(getMessages().workingMemoryWarning));
    assert.doesNotMatch(formatWorkingMemoryLine({ ...noWindow, estimatedTokens: 499_999 })!, /warning=/);

    assert.equal(DEFAULT_WORKING_MEMORY_OPTIONS.overflowWarningPercent, 65);
    assert.equal(DEFAULT_WORKING_MEMORY_OPTIONS.overflowWarningTokens, 500_000);
  });

  it("reports objective snapshot fields and omits ~est from the HUD", async () => {
    const h = createHarness({ contextWindow: 1_000_000 });
    // ts=0 keeps pre-fold usage from being treated as a fresh post-fold usage anchor.
    const u1 = h.sm.appendMessage(makeUser("Old verbose turn ".repeat(60), 0));
    const a1 = h.sm.appendMessage(
      makeAssistantText("Old huge output ".repeat(60), 0, { input: 20_000, output: 1_000 }),
    );
    h.sm.appendMessage(makeUser("Active", 2000));
    const before = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.ok(before.compressibleEntries >= 2);
    assert.ok(before.compressibleEstimatedTokens > 0);
    assert.ok(before.entriesSinceLastFold >= 3);
    assert.equal(before.taskTurns, 1, "protected active tail is outside the unfolded range");

    await h.callTool("compact_prepare", { induction: "Fold old turn" });
    await h.callTool("compact_commit", { ranges: [{ startId: u1, endId: a1, summary: "Archived." }] });
    h.sm.appendMessage(makeAssistantText("New turn with no usage", 3000));
    const after = estimateWorkingMemory(h.sm, analyzeBranch(h.sm), 1_000_000);
    assert.equal(after.usedProviderUsage, false);
    assert.equal(after.isEstimatedAfterFold, true);
    assert.ok(after.entriesSinceLastFold >= 1);
    const line = formatWorkingMemoryLine({ ...after, unfoldedCount: 16, estimatedTokens: 60_000 })!;
    assert.doesNotMatch(line, /~est/);
    assert.match(line, /unfolded=16 \(tasks=\d+\) \| heavy_outputs=\d+ \(~\d+(?:\.\d+)?k tok\) \| folds=1$/);
  });

  it("strips thinking from assistant previews and emits compact tool args plus utility flags", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("[Task #7] Inspect files", 1000));
    h.sm.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "THINKING_SHOULD_NOT_DOMINATE ".repeat(40) },
        { type: "text", text: "Reading the requested files now." },
        { type: "toolCall", id: "tc-r", name: "read", arguments: { path: "src/a.ts", offset: 10, limit: 5 } },
        { type: "toolCall", id: "tc-b", name: "bash", arguments: { command: "npm test -- --verbose" } },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
      stopReason: "toolUse",
      timestamp: 1001,
    } as any);
    h.sm.appendMessage(makeToolResult("tc-r", "read", "ERROR_PAYLOAD", true, 1002));
    h.sm.appendMessage(makeToolResult("tc-b", "bash", "x".repeat(8000), false, 1003));
    h.sm.appendMessage(makeAssistantText("done", 1004));
    h.sm.appendMessage(makeUser("Current active task", 2000));

    await h.callTool("compact_prepare", { induction: "Fold history" });
    const outline = getMessageText((await h.runContext()).at(-1)!);
    assert.equal(outline.includes("THINKING_SHOULD_NOT_DOMINATE"), false, "thinking must not dominate preview");
    assert.match(outline, /read\(src\/a\.ts L10-14\)/);
    assert.match(outline, /bash\(npm test -- --verbose\)/);
    const taskLine = outline.split("\n").find((l) => l.includes("[Task #7] Inspect files"));
    assert.ok(taskLine, "the real [Task #7] entry must appear in the outline");
    assert.match(taskLine, /\[ANCHOR\] \[TASK-PROMPT\]/, "real [Task #<id>] header must carry active anchor flags");
    assert.match(outline, /\[ERROR\]/);
    assert.match(outline, /\[LARGE-OUTPUT\]/);
  });

  it("marks a file probe as SUPERSEDED when a later slot touches the same path", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Old work", 1000));
    h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-1", name: "read", arguments: { path: "src/same.ts" } }], undefined, 1001),
    );
    h.sm.appendMessage(makeToolResult("tc-1", "read", "old content", false, 1002));
    h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-2", name: "edit", arguments: { path: "src/same.ts" } }], undefined, 1003),
    );
    h.sm.appendMessage(makeToolResult("tc-2", "edit", "ok", false, 1004));
    h.sm.appendMessage(makeUser("Active", 2000));

    await h.callTool("compact_prepare", { induction: "Fold history" });
    const outline = getMessageText((await h.runContext()).at(-1)!);
    assert.match(outline, /\[SUPERSEDED by/);
  });

  it("calibrates token estimates for symbols, dense base64 runs, CJK and images", () => {
    const plain = "a".repeat(400);
    const dense = "aB3xY9qW".repeat(50);
    assert.ok(estimateTextTokens(dense) > estimateTextTokens(plain));
    const jsonish = '{"key":"value","n":123}'.repeat(20);
    assert.ok(estimateTextTokens(jsonish) > estimateTextTokens("key value n 123 ".repeat(20)));
    assert.equal(estimateTextTokens("中文测试"), 3);
    const img = {
      role: "user",
      content: [{ type: "text", text: "x" }, { type: "image" }],
      timestamp: 0,
    } as any;
    const imgTokens = estimateMessageTokens(img);
    assert.ok(imgTokens >= IMAGE_TOKEN_ESTIMATE && imgTokens <= IMAGE_TOKEN_ESTIMATE + 5);
  });

  it("trusts plausible totalTokens, avoids cache double-counting, and ignores invalid parts", () => {
    const mk = (usage: any) => ({ type: "message", message: { role: "assistant", usage } } as any);
    // input already includes caches -> naive sum 1600, provider total 1100 is authoritative.
    assert.equal(
      extractRealUsageTokens(mk({ input: 1000, cacheRead: 500, output: 100, totalTokens: 1100 })),
      1100,
    );
    // No reported total -> non-negative parts sum.
    assert.equal(
      extractRealUsageTokens(mk({ input: 1000, cacheRead: 500, output: 100 })),
      1600,
    );
    // Invalid total -> parts sum; negative/NaN parts ignored.
    assert.equal(
      extractRealUsageTokens(mk({ input: -5, cacheRead: NaN, output: 100, totalTokens: Number.NaN })),
      100,
    );
    assert.equal(extractRealUsageTokens(mk({ input: 0, output: 0, totalTokens: -1 })), undefined);
  });

  it("pairs atomic spans by toolCallId and never swallows unrelated toolResults", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Old work", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls(
        [
          { id: "tc-a", name: "read", arguments: { path: "a.ts" } },
          { id: "tc-b", name: "read", arguments: { path: "b.ts" } },
        ],
        undefined,
        1001,
      ),
    );
    h.sm.appendMessage(makeToolResult("tc-a", "read", "A", false, 1002));
    const t2 = h.sm.appendMessage(makeToolResult("tc-b", "read", "B", false, 1003));
    const orphan = h.sm.appendMessage(makeToolResult("tc-orphan", "read", "ORPHAN", false, 1004));
    h.sm.appendMessage(makeAssistantText("done", 1005));
    h.sm.appendMessage(makeUser("Active", 2000));

    const analysis = analyzeBranch(h.sm);
    const span = analysis.atomicSpans.find((sp) => sp.assistantEntryId === a1)!;
    assert.ok(span);
    assert.equal(span.closed, true);
    assert.equal(span.endIndex, analysis.indexById.get(t2), "span ends at last matching toolResult");
    assert.equal(analysis.slots[analysis.indexById.get(orphan)!].atomicSpan, undefined);

    await h.callTool("compact_prepare", { induction: "Fold old work" });
    const prep = await h.callTool("compact_commit", {
      ranges: [{ startId: span.assistantEntryId, endId: span.lastEntryId, summary: "Paired span folded." }],
    });
    if (prep.details.softRejected) return;
    const projected = await h.runContext();
    assert.equal(projected.some((m) => getMessageText(m).includes("ORPHAN")), true);
  });

  it("stubs a toolResult in place with version 2 payload, preserved shell and unfold restore", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Old work", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-s", name: "read", arguments: { path: "a.ts" } }], undefined, 1001),
    );
    const t1 = h.sm.appendMessage(makeToolResult("tc-s", "read", "HUGE_PAYLOAD ".repeat(200), false, 1002));
    // Four later tool steps occupy the protected tail, keeping t1 stub-eligible.
    let tailTs = 1003;
    for (let i = 0; i < 4; i++) {
      const id = `tc-tail-${i}`;
      h.sm.appendMessage(
        makeAssistantToolCalls([{ id, name: "bash", arguments: { command: `step ${i}` } }], undefined, tailTs++),
      );
      h.sm.appendMessage(makeToolResult(id, "bash", "ok", false, tailTs++));
    }
    h.sm.appendMessage(makeUser("Active", 2000));
    assert.ok(a1);

    await h.callTool("compact_prepare", { induction: "Stub large tool result" });
    const commit = await h.callTool("compact_commit", {
      ranges: [],
      stubToolResults: [{ entryId: t1, summary: "a.ts inspected", label: "source" }],
    });
    assert.equal(commit.isError, undefined);
    assert.equal(commit.details.committed, true);

    const foldEntry = h.sm
      .getBranch()
      .find((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any;
    assert.equal(foldEntry.data.version, 2);
    assert.deepEqual(foldEntry.data.ranges, []);
    assert.equal(foldEntry.data.stubToolResults[0].entryId, t1);
    assert.equal(foldEntry.data.stubToolResults[0].toolCallId, "tc-s");
    assert.equal(foldEntry.data.stubToolResults[0].summary, "a.ts inspected");

    const projected = await h.runContext();
    const stubMsg = projected.find((m) => m.role === "toolResult" && (m as any).toolCallId === "tc-s")!;
    assert.ok(stubMsg);
    assert.equal(getMessageText(stubMsg), formatStubbedToolResultText("a.ts inspected", "source"));
    assert.equal((stubMsg as any).toolName, "read");
    assert.equal((stubMsg as any).isError, false);
    assert.equal((stubMsg as any).details.piStubbedToolResult.originalEntryId, t1);

    const original = h.sm.getBranch().find((e) => e.id === t1) as any;
    assert.ok(getMessageText(original.message).includes("HUGE_PAYLOAD"), "session entry tree unchanged");

    await h.runCommand("self-compact", "unfold last");
    const restored = await h.runContext();
    assert.equal(restored.some((m) => getMessageText(m).includes("HUGE_PAYLOAD")), true);
  });

  it("combines ranges with stubs and rejects overlap, duplicates and non-toolResult stubs", async () => {
    const h = createHarness({ extOptions: { protectedTailSteps: 1 } });
    const u0 = h.sm.appendMessage(makeUser("Foldable block", 900));
    const a0 = h.sm.appendMessage(makeAssistantText("old answer", 901));
    const u1 = h.sm.appendMessage(makeUser("Stub block", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-s", name: "read", arguments: { path: "b.ts" } }], undefined, 1001),
    );
    const t1 = h.sm.appendMessage(makeToolResult("tc-s", "read", "PAYLOAD ".repeat(100), false, 1002));
    const u2 = h.sm.appendMessage(makeUser("Next", 1100));
    const a2 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-n", name: "bash", arguments: { command: "ls" } }], undefined, 1101),
    );
    h.sm.appendMessage(makeToolResult("tc-n", "bash", "ok", false, 1102));
    h.sm.appendMessage(makeUser("Active", 2000));

    await h.callTool("compact_prepare", { induction: "Fold and stub" });
    const combined = await h.callTool("compact_commit", {
      ranges: [{ startId: u0, endId: a0, summary: "Old block." }],
      stubToolResults: [{ entryId: t1, summary: "b.ts inspected" }],
    });
    assert.equal(combined.isError, undefined);
    assert.equal(combined.details.ranges.length, 1);
    assert.equal(combined.details.stubToolResults.length, 1);
    assert.equal(combined.details.stubSavedTokens > 0, true);

    // A fresh armed cycle for validation errors.
    await h.callTool("compact_prepare", { induction: "Bad stubs" });
    const overlap = await h.callTool("compact_commit", {
      stubToolResults: [{ entryId: t1, summary: "duplicate stub of already-stubbed entry" }],
    });
    assert.equal(overlap.isError, true);
    assert.match(overlap.content[0].text, /already stubbed/i);

    // Validation errors consume attempts, so re-arm for the next check.
    await h.callTool("compact_prepare", { induction: "Bad role stub" });
    const badRole = await h.callTool("compact_commit", {
      stubToolResults: [{ entryId: u1, summary: "not a toolResult" }],
    });
    assert.equal(badRole.isError, true);
    assert.match(badRole.content[0].text, /toolResult/i);

    await h.callTool("compact_prepare", { induction: "Duplicate stubs" });
    const dup = await h.callTool("compact_commit", {
      stubToolResults: [
        { entryId: a2, summary: "same" },
        { entryId: a2, summary: "same again" },
      ],
    });
    assert.equal(dup.isError, true);
    assert.match(dup.content[0].text, /duplicate/i);
  });

  it("soft-rejects a mass fold once without disarming and allows an explicit override", async () => {
    const h = createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(h.sm.appendMessage(makeUser(`Phase ${i}`, 1000 + i * 2)));
      ids.push(h.sm.appendMessage(makeAssistantText(`Reply ${i}`, 1001 + i * 2)));
    }
    h.sm.appendMessage(makeUser("Active", 3000));

    await h.callTool("compact_prepare", { induction: "Fold everything" });
    const soft = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[ids.length - 2], summary: "Everything archived." }],
    });
    assert.equal(soft.isError, true);
    assert.equal(soft.details.softRejected, true);
    assert.equal(soft.details.remainingAttempts, 2, "soft rejection consumes no attempt");
    assert.match(soft.content[0].text, /\[ANCHOR\]/);
    assert.match(
      soft.content[0].text,
      /would fold .*% of .* entries \(leaving only .*%; threshold >85%\)/,
      "coverage text must state folded share and remaining share accurately",
    );
    const stillArmed = await h.runContext();
    assert.equal(stillArmed.some((m) => getMessageText(m).includes("[Session Tree Outline]")), true);

    // Second attempt with explicit override is allowed (no deadlock).
    const forced = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[ids.length - 2], summary: "Everything archived." }],
      allowFullFold: true,
    });
    assert.equal(forced.isError, undefined);
    assert.equal(forced.details.committed, true);
  });

  it("blocks double-range splitting that would bypass the 85% coverage guard", async () => {
    const h = createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(h.sm.appendMessage(makeUser(`Phase ${i}`, 1000 + i * 2)));
      ids.push(h.sm.appendMessage(makeAssistantText(`Reply ${i}`, 1001 + i * 2)));
    }
    h.sm.appendMessage(makeUser("Active", 3000));

    await h.callTool("compact_prepare", { induction: "Fold in two ranges" });
    const res = await h.callTool("compact_commit", {
      ranges: [
        { startId: ids[0], endId: ids[39], summary: "Part A" },
        { startId: ids[40], endId: ids[79], summary: "Part B" },
      ],
    });
    assert.equal(res.isError, true);
    assert.equal(res.details.softRejected, true);
    assert.ok(res.details.coveragePercent > 85);
    assert.equal(res.details.remainingAttempts, 2);

    // Soft-reject is one-shot: a subsequent commit passes without override.
    const again = await h.callTool("compact_commit", {
      ranges: [
        { startId: ids[0], endId: ids[39], summary: "Part A" },
        { startId: ids[40], endId: ids[79], summary: "Part B" },
      ],
    });
    assert.equal(again.details.committed, true);
  });

  it("soft-rejects when every active anchor would be folded even below the coverage threshold, and allowFullFold overrides", async () => {
    const h = createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(h.sm.appendMessage(makeUser(i === 0 ? "[TASK-PROMPT] [Task #active] Latest active task" : `Phase ${i}`, 1000 + i * 2)));
      ids.push(h.sm.appendMessage(makeAssistantText(`Reply ${i}`, 1001 + i * 2)));
    }
    h.sm.appendMessage(makeUser("Active", 3000));

    await h.callTool("compact_prepare", { induction: "Fold early" });
    const res = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[20], summary: "Early phases." }],
    });
    assert.equal(res.isError, true);
    assert.equal(res.details.reason, "all-anchors-folded");
    assert.ok((res.details.suggestedAnchorIds as string[]).length === 0);

    const forced = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[20], summary: "Early phases." }],
      allowFullFold: true,
    });
    assert.equal(forced.isError, undefined);
    assert.equal(forced.details.committed, true);
  });

  it("historical settled [TASK-PROMPT] entries never trigger the all-anchors-folded guard", async () => {
    const h = createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(h.sm.appendMessage(makeUser(`[TASK-PROMPT] [Task #${i}] Settled task ${i}`, 1000 + i * 2)));
      ids.push(h.sm.appendMessage(makeAssistantText(`Reply ${i}`, 1001 + i * 2)));
    }
    h.sm.appendMessage(makeUser("Active", 3000));

    const analysis = analyzeBranch(h.sm);
    assert.deepEqual(analysis.anchorEntryIds, [ids[78]], "only the latest [TASK-PROMPT] is an anchor");

    await h.callTool("compact_prepare", { induction: "Fold settled tasks" });
    const res = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[20], summary: "Settled tasks archived." }],
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.details.committed, true);
  });

  it("does not count stub shells toward coverage and rejects re-stubbing a baked result", async () => {
    const h = createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push(h.sm.appendMessage(makeUser(`Phase ${i}`, 1000 + i)));
      ids.push(h.sm.appendMessage(makeAssistantText(`Reply ${i}`, 2000 + i)));
    }
    h.sm.appendMessage(makeUser("Active", 3000));
    const analysis = analyzeBranch(h.sm);
    const check = checkFullFoldGuard(analysis, [], false);
    assert.equal(check.triggered, false, "pure stubs keep shells and do not reduce coverage");

    // A physically baked toolResult carries the marker and must be refused by
    // validateAndNormalizeCommitRanges itself, not merely by the coverage guard.
    const h2 = createHarness({ extOptions: { protectedTailSteps: 1 } });
    h2.sm.appendMessage(makeUser("Old", 1000));
    const baked = makeToolResult("tc-baked", "read", "already stubbed", false, 1001);
    (baked as any).details = {
      [STUBBED_TOOL_RESULT_MARKER_KEY]: {
        batchId: "b0",
        originalEntryId: "baked-source",
        originalTokens: 100,
        summaryTokens: 10,
      },
    };
    const bakedId = h2.sm.appendMessage(baked);
    h2.sm.appendMessage(makeUser("Active", 2000));
    const analysis2 = analyzeBranch(h2.sm);
    assert.equal(analysis2.slots[analysis2.indexById.get(bakedId)!].isBakedStub, true);
    const reStub = validateAndNormalizeCommitRanges(analysis2, [], [
      { entryId: bakedId, summary: "stub it again" },
    ]);
    if (reStub.ok) assert.fail("re-stubbing a baked toolResult must be rejected");
    assert.match(reStub.errors.join(" "), /already stubbed/i);
  });

  it("charges a covering range at stub summary cost so savings are not double counted", async () => {
    const h = createHarness({ extOptions: { protectedTailSteps: 2 } });
    h.sm.appendMessage(makeUser("Old turn", 1000));
    const a1 = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-s", name: "read", arguments: { path: "a.ts" } }], undefined, 1001),
    );
    const t1 = h.sm.appendMessage(
      makeToolResult("tc-s", "read", "HUGE_PAYLOAD ".repeat(300), false, 1002),
    );
    const a2 = h.sm.appendMessage(makeAssistantText("intermediate answer", 1003));
    // Two complete tool steps occupy the protected tail so a1..a2 stay foldable.
    let ts = 1004;
    for (let i = 0; i < 2; i++) {
      const id = `tc-tail-${i}`;
      h.sm.appendMessage(
        makeAssistantToolCalls([{ id, name: "bash", arguments: { command: `step ${i}` } }], undefined, ts++),
      );
      h.sm.appendMessage(makeToolResult(id, "bash", "ok", false, ts++));
    }
    h.sm.appendMessage(makeUser("Active", 2000));

    await h.callTool("compact_prepare", { induction: "Stub the oversized result" });
    const stubCommit = await h.callTool("compact_commit", {
      ranges: [],
      stubToolResults: [{ entryId: t1, summary: "a.ts inspected" }],
    });
    assert.equal(stubCommit.details.committed, true);
    const stub = stubCommit.details.stubToolResults[0] as {
      originalTokens: number;
      summaryTokens: number;
    };
    assert.ok(stub.originalTokens > stub.summaryTokens * 5);

    const analysis = analyzeBranch(h.sm, undefined, { protectedTailSteps: 2 });
    const validation = validateAndNormalizeCommitRanges(analysis, [
      { startId: a1, endId: a2, summary: "Fold the stubbed step and its answer." },
    ]);
    if (!validation.ok) assert.fail(validation.errors.join(" "));
    assert.equal(validation.normalizedRanges.length, 1);
    const range = validation.normalizedRanges[0];
    assert.ok(
      range.originalTokens < stub.originalTokens / 2,
      `covering range must charge the logical stub at summary cost, got ${range.originalTokens} vs original ${stub.originalTokens}`,
    );
    assert.ok(range.originalTokens >= stub.summaryTokens);

    const snapshot = estimateWorkingMemory(h.sm, analysis, 1_000_000);
    assert.ok(
      snapshot.compressibleEstimatedTokens < stub.originalTokens / 2,
      "the compact gate must not re-inflate a logical stub to its original payload",
    );
  });

  it("lets a stub-only batch through when existing folds already exceed 85% coverage", async () => {
    const h = createHarness({ extOptions: { protectedTailSteps: 1 } });
    const ids: string[] = [];
    let ts = 1000;
    for (let i = 0; i < 20; i++) {
      const callId = `tc-${i}`;
      ids.push(h.sm.appendMessage(makeUser(`Phase ${i}`, ts++)));
      ids.push(
        h.sm.appendMessage(
          makeAssistantToolCalls([{ id: callId, name: "read", arguments: { path: `f${i}.ts` } }], undefined, ts++),
        ),
      );
      ids.push(h.sm.appendMessage(makeToolResult(callId, "read", `payload ${i}`, false, ts++)));
    }
    h.sm.appendMessage(makeUser("Active", 5000));

    await h.callTool("compact_prepare", { induction: "Fold the bulk" });
    const bulk = await h.callTool("compact_commit", {
      ranges: [{ startId: ids[0], endId: ids[56], summary: "Bulk archived." }],
      allowFullFold: true,
    });
    assert.equal(bulk.details.committed, true);

    const guardAnalysis = analyzeBranch(h.sm);
    const compressible = getCompressibleSlots(guardAnalysis);
    const covered = new Set<number>();
    for (const r of guardAnalysis.effectiveRanges) {
      for (let i = r.startIndex; i <= r.endIndex; i++) covered.add(i);
    }
    const folded = compressible.filter((s) => covered.has(s.index)).length;
    assert.ok(compressible.length >= 30);
    assert.ok(folded / compressible.length > 0.85, "precondition: existing fold alone exceeds the threshold");

    await h.callTool("compact_prepare", { induction: "Stub one result" });
    const stubOnly = await h.callTool("compact_commit", {
      ranges: [],
      stubToolResults: [{ entryId: ids[2], summary: "payload 0 summarized" }],
    });
    assert.equal(stubOnly.isError, undefined);
    assert.equal(stubOnly.details.softRejected, undefined);
    assert.equal(stubOnly.details.committed, true);
  });

  it("does not let an unclosed call consume a protected complete-step slot", async () => {
    const h = createHarness({ extOptions: { protectedTailSteps: 1 } });
    const firstUser = h.sm.appendMessage(makeUser("Old turn", 1000));
    const closedCall = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-done", name: "read", arguments: { path: "a.ts" } }], undefined, 1001),
    );
    h.sm.appendMessage(makeToolResult("tc-done", "read", "ok", false, 1002));
    const inFlight = h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "tc-live", name: "bash", arguments: { command: "running" } }], undefined, 1003),
    );

    const analysis = analyzeBranch(h.sm);
    assert.equal(
      analysis.protectedFromEntryId,
      closedCall,
      "with K=1 the single closed tool step is protected in addition to the unclosed call",
    );
    assert.ok(analysis.indexById.get(inFlight)! >= analysis.protectedFromIndex);
    assert.equal(analysis.atomicSpans.find((s) => s.assistantEntryId === inFlight)?.closed, false);

    await h.callTool("compact_prepare", { induction: "Fold the completed step" });
    const commit = await h.callTool("compact_commit", {
      ranges: [{ startId: firstUser, endId: firstUser, summary: "Old turn archived." }],
    });
    assert.equal(commit.details.committed, true);
  });

  it("does not mark a span closed when a duplicate toolResult masks a missing one", async () => {
    const build = (withMissingResult: boolean) => {
      const h = createHarness();
      h.sm.appendMessage(makeUser("Old", 1000));
      const assistant = h.sm.appendMessage(
        makeAssistantToolCalls(
          [
            { id: "tc-a", name: "read", arguments: { path: "a.ts" } },
            { id: "tc-b", name: "read", arguments: { path: "b.ts" } },
          ],
          undefined,
          1001,
        ),
      );
      h.sm.appendMessage(makeToolResult("tc-a", "read", "A", false, 1002));
      h.sm.appendMessage(makeToolResult("tc-a", "read", "A again", false, 1003));
      if (!withMissingResult) h.sm.appendMessage(makeToolResult("tc-b", "read", "B", false, 1004));
      h.sm.appendMessage(makeUser("Active", 2000));
      return { analysis: analyzeBranch(h.sm), assistant };
    };

    const missing = build(true);
    const span = missing.analysis.atomicSpans.find((s) => s.assistantEntryId === missing.assistant)!;
    assert.ok(span);
    assert.equal(span.closed, false, "two results for tc-a must not satisfy the missing tc-b result");

    const complete = build(false);
    const span2 = complete.analysis.atomicSpans.find((s) => s.assistantEntryId === complete.assistant)!;
    assert.equal(span2.closed, true, "a duplicate plus the genuine result still closes the span");
  });
});

});
