import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyFoldsToMessages,
  applyStubToolResults,
  createSelfCompactionExtension,
  estimateWorkingMemory,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  validateAndNormalizeCommitRanges,
} from "../src/index.ts";
import { extractAssistantToolCallIds, messageIdentitySignature } from "../src/message-identity.ts";

const BASE_TS = 1_700_000_000_000;

// M10.7.1 managed leaf sessions inject PI_CONTEXT_PHASE_CONTROL=1; legacy fold
// assertions assume the default-off phase-control baseline. Isolate per file.
let savedPhaseControlEnv: string | undefined;
before(() => {
  savedPhaseControlEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});
after(() => {
  if (savedPhaseControlEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
  else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseControlEnv;
});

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

function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  ts: number,
  text?: string,
  stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const c of calls) {
    content.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments });
  }
  return {
    role: "assistant",
    content,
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
    stopReason,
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

function makeCustomMessage(customType: string, content: string, ts: number): Parameters<SessionManager["appendMessage"]>[0] {
  return {
    role: "custom",
    customType,
    content,
    display: true,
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

/** Assert zero orphan toolResult and zero dangling toolCall among originally-paired callIds. */
function assertNoBrokenToolPairs(messages: AgentMessage[]): void {
  const assistantByCallId = new Map<string, number>();
  const resultsByCallId = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      for (const id of extractAssistantToolCallIds(msg)) assistantByCallId.set(id, i);
    } else if (msg.role === "toolResult") {
      const m = msg as unknown as Record<string, unknown>;
      if (typeof m.toolCallId === "string") {
        const list = resultsByCallId.get(m.toolCallId) ?? [];
        list.push(i);
        resultsByCallId.set(m.toolCallId, list);
      }
    }
  }
  for (const [callId, assistantIdx] of assistantByCallId) {
    const resultIndices = resultsByCallId.get(callId) ?? [];
    if (resultIndices.length === 0) continue;
    assert.ok(assistantIdx >= 0, `dangling toolCall ${callId}`);
    assert.equal(resultIndices.length, 1, `expected exactly one toolResult for ${callId}`);
  }
  for (const [callId, resultIndices] of resultsByCallId) {
    if (!assistantByCallId.has(callId)) continue;
    assert.equal(resultIndices.length, 1, `orphaned toolResult for ${callId}`);
  }
}

interface Harness {
  sm: SessionManager;
  tools: Map<string, any>;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
}

function createHarness(opts?: { protectedTailSteps?: number }): Harness {
  const sm = SessionManager.inMemory();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  createSelfCompactionExtension(
    opts?.protectedTailSteps !== undefined ? { protectedTailSteps: opts.protectedTailSteps } : {},
  )(pi);

  const makeCtx = () => ({
    sessionManager: sm,
    cwd: process.cwd(),
    mode: "rpc",
    hasUI: true,
    ui: { notify() {} },
  }) as any;

  return {
    sm,
    tools,
    handlers,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name}`);
      return await tool.execute("tc-p0", params, undefined, undefined, makeCtx());
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const visibleBase = overrideMessages ?? sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const event: any = { type: "context", messages: visibleBase.slice() };
      let current = event.messages as AgentMessage[];
      for (const h of handlers.get("context") ?? []) {
        const res = await h({ type: "context", messages: current }, makeCtx());
        if (res?.messages) current = res.messages;
      }
      return current;
    },
  };
}

describe("P0: fold-engine strong identity alignment & toolCallId pairing invariants", () => {
  it("reproduces the full production accident: filtered custom_message + tail synthetic user + 4 active folds + post-fold multi-step tool loop", async () => {
    const h = createHarness({ protectedTailSteps: 6 });
    let seq = 0;
    const nextTs = () => BASE_TS + ++seq * 100;

    h.sm.appendMessage(makeUser("[Task #T-ACCIDENT] Reproduce fold cursor drift", nextTs()));

    const foldedMarkers: string[] = [];
    const unfoldedMarkers: string[] = [];
    const ranges: Array<{ startId: string; endId: string; label: string; summary: string }> = [];
    let noticeId = "";

    for (let b = 1; b <= 4; b++) {
      const startId = h.sm.appendMessage(makeUser(`OLD_BLOCK_${b}_START`, nextTs()));
      for (let k = 0; k < 4; k++) {
        const callId = `old_call_${b}_${k}`;
        h.sm.appendMessage(
          makeAssistantToolCalls([{ id: callId, name: "read", arguments: { path: `old/${b}/${k}.ts` } }], nextTs()),
        );
        const marker = `OLD_BLOCK_${b}_STEP_${k}`;
        h.sm.appendMessage(makeToolResult(callId, "read", marker, nextTs()));
        foldedMarkers.push(marker);
      }
      const endId = h.sm.appendMessage(makeAssistantText(`OLD_BLOCK_${b}_END`, nextTs()));
      foldedMarkers.push(`OLD_BLOCK_${b}_START`, `OLD_BLOCK_${b}_END`);
      ranges.push({ startId, endId, label: `B${b}`, summary: `Historical block ${b} folded.` });

      // Unfolded canonical history between fold blocks (mirrors the 331~360 swallowed entries).
      const count = b === 2 ? 30 : 2;
      for (let u = 0; u < count; u++) {
        const marker = `UNFOLDED_KEEP_B${b}_${u}`;
        h.sm.appendMessage(makeUser(marker, nextTs()));
        h.sm.appendMessage(makeAssistantText(`${marker}_REPLY`, nextTs()));
        unfoldedMarkers.push(marker, `${marker}_REPLY`);
      }

      if (b === 2) {
        noticeId = h.sm.appendCustomMessageEntry(
          "delegation-ui-notice",
          "[Delegation UI Notice] task-2 status",
          true,
          { triggerTurn: false },
        );
        const notice = h.sm.getBranch().find((e) => e.id === noticeId) as any;
        notice.timestamp = new Date(nextTs()).toISOString();
      }
    }

    // Protected tail steps: 6 complete tool steps plus an in-flight unclosed call.
    for (let i = 0; i < 6; i++) {
      const callId = `protected_call_${i}`;
      h.sm.appendMessage(
        makeAssistantToolCalls([{ id: callId, name: "bash", arguments: { command: `step ${i}` } }], nextTs()),
      );
      h.sm.appendMessage(makeToolResult(callId, "bash", `PROTECTED_RESULT_${i}`, nextTs()));
    }
    h.sm.appendMessage(
      makeAssistantToolCalls([{ id: "in_flight_call", name: "compact_prepare", arguments: { induction: "fold 4 blocks" } }], nextTs()),
    );

    // Commit 4 genuine active fold ranges.
    const prep = await h.callTool("compact_prepare", { induction: "Fold 4 historical blocks" });
    assert.equal(prep.details.armed, true);
    const commit = await h.callTool("compact_commit", { ranges, allowFullFold: true });
    assert.equal(commit.isError, undefined);
    assert.equal(commit.details.committed, true);
    assert.equal(commit.details.ranges.length, 4);

    // New active turn: multi-step assistant(toolCall)/toolResult loop that must remain 100% visible.
    h.sm.appendMessage(makeUser("[Task #T-NEW] Continue with multi-step tool loop", nextTs()));
    const newCallIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const callId = `new_call_${i}`;
      newCallIds.push(callId);
      h.sm.appendMessage(
        makeAssistantToolCalls([{ id: callId, name: "bash", arguments: { command: `verify ${i}` } }], nextTs()),
      );
      h.sm.appendMessage(makeToolResult(callId, "bash", `NEW_TURN_RESULT_${i}`, nextTs()));
    }

    // Mid-flight custom messages arriving in the same turn.
    h.sm.appendCustomMessageEntry("delegation-advisory", "[delegation-advisory] consider edge case", true, { triggerTurn: false });
    h.sm.appendCustomMessageEntry("delegation-turn", "[delegation-turn] follow-up", true, { triggerTurn: false });

    // Build event.messages as a preceding context extension would:
    // 1) strip the delegation-ui-notice custom_message,
    // 2) mutate every toolResult payload in place (applyToolRetention / applyStubToolResults),
    // 3) inject live custom messages not present in the canonical tree,
    // 4) append synthetic runtime tail user messages.
    const visibleBase = h.sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const eventMessages: AgentMessage[] = [];
    for (const msg of visibleBase) {
      if (msg.role === "custom" && msg.customType === "delegation-ui-notice") continue;
      if (msg.role === "toolResult") {
        const callId = (msg as unknown as Record<string, unknown>).toolCallId;
        // Mutate folded/protected history payloads in place (as retention / stubbing does),
        // leaving the new-turn tool loop payloads intact so end-to-end visibility is asserted.
        const shouldStub = typeof callId === "string" && !callId.startsWith("new_call_");
        eventMessages.push(
          shouldStub
            ? ({
                ...msg,
                content: [{ type: "text", text: "[Stubbed Tool Result] in-place payload replacement" }],
              } as AgentMessage)
            : msg,
        );
      } else {
        eventMessages.push(msg);
      }
    }
    eventMessages.push({
      role: "custom",
      customType: "delegation-advisory",
      content: "[delegation-advisory] live steer received",
      display: true,
      timestamp: nextTs(),
    } as unknown as AgentMessage);
    eventMessages.push({
      role: "custom",
      customType: "delegation-turn",
      content: "[delegation-turn] live follow-up",
      display: true,
      timestamp: nextTs(),
    } as unknown as AgentMessage);
    const snapshotText = "[Delegation Control Snapshot] pending=2 active=1";
    const handbookText = "[Branch Handbook] rules";
    eventMessages.push(makeUser(snapshotText, nextTs()));
    eventMessages.push(makeUser(handbookText, nextTs()));

    const result = await h.runContext(eventMessages);
    const texts = result.map(getMessageText);
    const fullText = texts.join("\n");

    // 4 fold summaries emitted, zero folded originals leaked.
    assert.equal(texts.filter((t) => t.includes("[Compacted Context Block:")).length, 4);
    for (const marker of foldedMarkers) {
      assert.equal(fullText.includes(marker), false, `folded marker leaked: ${marker}`);
    }
    // Zero mis-swallowed unfolded canonical history.
    for (const marker of unfoldedMarkers) {
      assert.equal(fullText.includes(marker), true, `unfolded history swallowed: ${marker}`);
    }
    // New turn multi-step tool chain 100% intact, in original order.
    for (let i = 0; i < newCallIds.length; i++) {
      const callIdx = result.findIndex((m) =>
        m.role === "assistant" && extractAssistantToolCallIds(m).includes(newCallIds[i]),
      );
      const resultIdx = result.findIndex((m) =>
        m.role === "toolResult" && (m as unknown as Record<string, unknown>).toolCallId === newCallIds[i],
      );
      assert.ok(callIdx >= 0, `missing assistant toolCall ${newCallIds[i]}`);
      assert.ok(resultIdx > callIdx, `missing or misordered toolResult for ${newCallIds[i]}`);
      assert.equal(getMessageText(result[resultIdx]), `NEW_TURN_RESULT_${i}`);
    }
    assertNoBrokenToolPairs(result);
    // Runtime tail synthetic messages and live custom injections are never eaten.
    assert.ok(texts.indexOf(snapshotText) >= 0, "synthetic snapshot tail preserved");
    assert.ok(texts.indexOf(handbookText) > texts.indexOf(snapshotText), "handbook tail preserved in order");
    assert.match(texts.at(-1)!, /^\[Working Memory\]/);
    assert.equal(texts.filter((t) => t.includes("[delegation-advisory] live steer received")).length, 1);
    assert.equal(texts.filter((t) => t.includes("[delegation-turn] live follow-up")).length, 1);
    assert.equal(texts.filter((t) => t.includes("[Delegation UI Notice]")).length, 0);
    assert.equal(convertToLlm(result).length, result.filter((m) => m.role !== "system").length);

    // P0-3: objective HUD unfolded count matches actually retained canonical entries.
    const analysis = analyzeBranch(h.sm, undefined, { protectedTailSteps: 6 });
    const retainedSignatures = new Set(
      result.map((m) => messageIdentitySignature(m)).filter((sig): sig is string => sig !== undefined),
    );
    const isFolded = (idx: number) =>
      analysis.effectiveRanges.some((r) => idx >= r.startIndex && idx <= r.endIndex);
    let expectedUnfolded = 0;
    for (const slot of analysis.slots) {
      if (slot.isSystemEntry || slot.index >= analysis.protectedFromIndex || isFolded(slot.index)) continue;
      if (slot.visibleMessages.every((m) => retainedSignatures.has(messageIdentitySignature(m) ?? ""))) {
        expectedUnfolded++;
      }
    }
    const snapshot = estimateWorkingMemory(h.sm, analysis, 1_000_000, undefined, result);
    assert.equal(snapshot.activeFoldCount, 4);
    assert.equal(snapshot.unfoldedCount, expectedUnfolded);
    assert.ok(expectedUnfolded >= unfoldedMarkers.length, "every unfolded canonical entry survived");
  });

  it("never enters directAligned on front-deletion + tail-insertion of equal role counts, and advances cursor only on strong matches", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("external task", ++ts));
    sm.appendMessage(makeAssistantToolCalls([{ id: "c1", name: "read", arguments: {} }], ++ts));
    sm.appendMessage(makeToolResult("c1", "read", "payload", ++ts));
    sm.appendCustomMessageEntry("delegation-ui-notice", "FILTERED", true, { triggerTurn: false });
    const notice = sm.getBranch().at(-1) as any;
    notice.timestamp = new Date(++ts).toISOString();
    sm.appendCustomMessageEntry("delegation-advisory", "KEPT_ADVISORY", true, { triggerTurn: false });
    const advisory = sm.getBranch().at(-1) as any;
    advisory.timestamp = new Date(++ts).toISOString();
    sm.appendMessage(makeAssistantText("KEEP_ME", ++ts));

    const foldId = advisory.id;
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 1,
      batchId: "b-strong",
      createdAt: "2026-01-01T00:00:00.000Z",
      induction: "fold advisory",
      ranges: [{
        startId: foldId,
        endId: foldId,
        summary: "Advisory folded.",
        originalEntryCount: 1,
        originalTokens: 20,
        summaryTokens: 5,
      }],
    });
    // Fold was committed before the reply, so analysis.protectedFromIndex anchors on the reply.
    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    // Event messages: delete the notice, append a synthetic tail user of the same role count.
    const eventMessages = visible
      .filter((m) => !(m.role === "custom" && m.customType === "delegation-ui-notice"))
      .concat(makeUser("[Delegation Control Snapshot] pending=0", ++ts));

    const { messages, appliedCount } = applyFoldsToMessages(eventMessages, analysis);
    assert.equal(appliedCount, 1);
    const texts = messages.map(getMessageText);
    assert.equal(texts.some((t) => t.includes("Advisory folded.")), true);
    assert.equal(texts.some((t) => t.includes("KEPT_ADVISORY")), false);
    assert.equal(texts.some((t) => t.includes("KEEP_ME")), true);
    assert.equal(texts.some((t) => t.includes("[Delegation Control Snapshot]")), true);
    assert.equal(texts.some((t) => t.includes("FILTERED")), false);
    assertNoBrokenToolPairs(messages);
  });

  it("matches toolResult by role|toolCallId|timestamp regardless of replaced content, and non-toolResult by content fingerprint", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    const ts1 = BASE_TS + 1;
    sm.appendMessage(makeUser("SAME_ROLE_AND_TS_A", ts1));
    sm.appendMessage(makeUser("SAME_ROLE_AND_TS_B", ts1));
    const aCall = sm.appendMessage(makeAssistantToolCalls([{ id: "call_x", name: "read", arguments: {} }], BASE_TS + 2));
    const tResult = sm.appendMessage(makeToolResult("call_x", "read", "ORIGINAL_PAYLOAD", BASE_TS + 3));
    sm.appendMessage(makeAssistantText("ACTIVE_TAIL", BASE_TS + 4));

    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 1,
      batchId: "b-fp",
      createdAt: "2026-01-01T00:00:00.000Z",
      induction: "fold distinct text",
      ranges: [{
        startId: sm.getBranch()[1].id,
        endId: tResult,
        summary: "Distinct texts folded.",
        originalEntryCount: 4,
        originalTokens: 50,
        summaryTokens: 5,
      }],
    });
    const analysis = analyzeBranch(sm);
    assert.ok(aCall);
    const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    // Mutate toolResult payload (as retention/stubbing does) but keep role|toolCallId|timestamp.
    const eventMessages = visible.map((m) =>
      m.role === "toolResult"
        ? ({ ...m, content: [{ type: "text", text: "COMPLETELY_REPLACED_STUB" }] } as AgentMessage)
        : m,
    );
    const { messages, appliedCount } = applyFoldsToMessages(eventMessages, analysis);
    assert.equal(appliedCount, 1);
    const texts = messages.map(getMessageText);
    assert.equal(texts.some((t) => t.includes("Distinct texts folded.")), true);
    assert.equal(texts.some((t) => t.includes("ORIGINAL_PAYLOAD") || t.includes("COMPLETELY_REPLACED_STUB")), false);
    assert.equal(texts.some((t) => t.includes("ACTIVE_TAIL")), true);
  });

  it("detects atomic tool spans across non-dialog custom_message entries by toolCallId", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    sm.appendMessage(makeUser("Old turn", BASE_TS + 1));
    const a1 = sm.appendMessage(makeAssistantToolCalls([{ id: "call_cross", name: "read", arguments: {} }], BASE_TS + 2));
    sm.appendCustomMessageEntry("delegation-ui-notice", "PASSIVE_NOTICE", true, { triggerTurn: false });
    const notice = sm.getBranch().at(-1) as any;
    notice.timestamp = new Date(BASE_TS + 3).toISOString();
    const t1 = sm.appendMessage(makeToolResult("call_cross", "read", "OK", BASE_TS + 4));
    sm.appendMessage(makeUser("New dialog boundary", BASE_TS + 5));
    const a2 = sm.appendMessage(makeAssistantToolCalls([{ id: "call_unclosed", name: "read", arguments: {} }], BASE_TS + 6));
    sm.appendCustomMessageEntry("delegation-ui-notice", "PASSIVE_NOTICE_2", true, { triggerTurn: false });
    const notice2 = sm.getBranch().at(-1) as any;
    notice2.timestamp = new Date(BASE_TS + 7).toISOString();

    const analysis = analyzeBranch(sm);
    const span1 = analysis.atomicSpans.find((s) => s.assistantEntryId === a1);
    assert.ok(span1);
    assert.equal(span1.closed, true);
    assert.equal(span1.endIndex, analysis.indexById.get(t1));
    assert.equal(analysis.slots[analysis.indexById.get(notice.id)!].atomicSpan, span1);

    const span2 = analysis.atomicSpans.find((s) => s.assistantEntryId === a2);
    assert.ok(span2);
    assert.equal(span2.closed, false, "custom injection after user boundary must not close a later span");
    void notice2;
  });

  it("enforces toolCallId paired invariant after snapping in validateAndNormalizeCommitRanges", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    sm.appendMessage(makeUser("Old work", BASE_TS + 1));
    const a1 = sm.appendMessage(makeAssistantToolCalls([{ id: "call_pair", name: "read", arguments: {} }], BASE_TS + 2));
    // A dialog boundary between call and result prevents detectAtomicToolSpans from
    // pairing them, so the independent post-atomicSpan toolCallId invariant must close it.
    sm.appendMessage(makeUser("[Delegation Control Snapshot] injected between call and result", BASE_TS + 3));
    const t1 = sm.appendMessage(makeToolResult("call_pair", "read", "PAYLOAD", BASE_TS + 4));
    // Protected tail (last complete step) so a1..t1 stay foldable.
    const tailAssistant = sm.appendMessage(makeAssistantToolCalls([{ id: "call_tail", name: "bash", arguments: {} }], BASE_TS + 5));
    sm.appendMessage(makeToolResult("call_tail", "bash", "ok", BASE_TS + 6));
    sm.appendMessage(makeUser("Active", BASE_TS + 7));

    const baseAnalysis = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
    // Isolate the INDEPENDENT post-atomicSpan toolCallId pair invariant: remove the
    // atomicSpan for `call_pair` and set the protected tail boundary explicitly at the
    // following complete tool step, so a1..t1 are foldable purely by pair snapping.
    const analysis = {
      ...baseAnalysis,
      protectedFromIndex: baseAnalysis.indexById.get(tailAssistant)!,
      protectedFromEntryId: tailAssistant,
      atomicSpans: baseAnalysis.atomicSpans.filter((s) => s.assistantEntryId !== a1),
    };
    const idxA = analysis.indexById.get(a1)!;
    const idxT = analysis.indexById.get(t1)!;
    assert.ok(idxA < analysis.protectedFromIndex && idxT < analysis.protectedFromIndex);
    assert.equal(analysis.atomicSpans.find((s) => s.assistantEntryId === a1), undefined);

    // Selecting only the assistant half must snap outward to include its toolResult.
    const onlyAssistant = validateAndNormalizeCommitRanges(analysis, [
      { startId: a1, endId: a1, summary: "Read folded." },
    ]);
    assert.equal(onlyAssistant.ok, true);
    if (onlyAssistant.ok) {
      assert.equal(onlyAssistant.normalizedRanges[0].endId, t1);
      assert.ok(onlyAssistant.snappedNotes.some((s) => s.includes("toolCallId pair call_pair")));
    }
    // Selecting only the toolResult half must snap backward to its assistant.
    const onlyResult = validateAndNormalizeCommitRanges(analysis, [
      { startId: t1, endId: t1, summary: "Read folded." },
    ]);
    assert.equal(onlyResult.ok, true);
    if (onlyResult.ok) {
      assert.equal(onlyResult.normalizedRanges[0].startId, a1);
      assert.ok(onlyResult.snappedNotes.some((s) => s.includes("toolCallId pair call_pair")));
    }

    // Selecting one half of a pair whose other half is protected must be rejected clearly.
    const protectedAssistant = sm.appendMessage(
      makeAssistantToolCalls([{ id: "call_protected", name: "bash", arguments: {} }], BASE_TS + 8),
    );
    sm.appendMessage(makeToolResult("call_protected", "bash", "LIVE", BASE_TS + 9));
    const baseAnalysis2 = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
    const analysis2 = {
      ...baseAnalysis2,
      protectedFromIndex: baseAnalysis2.indexById.get(tailAssistant)!,
      protectedFromEntryId: tailAssistant,
      atomicSpans: baseAnalysis2.atomicSpans.filter((s) => s.assistantEntryId !== a1),
    };
    const bad = validateAndNormalizeCommitRanges(analysis2, [
      { startId: a1, endId: t1, summary: "Fold old." },
    ]);
    const badProtected = validateAndNormalizeCommitRanges(analysis2, [
      { startId: protectedAssistant, endId: protectedAssistant, summary: "Fold half." },
    ]);
    assert.equal(bad.ok, true);
    assert.equal(badProtected.ok, false);
    if (!badProtected.ok) {
      assert.match(badProtected.errors.join(" "), /touches protected entry/i);
    }
  });

  it("output-side guard safely degrades a fold range that would break a toolCallId pair", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    sm.appendMessage(makeUser("Old work", BASE_TS + 1));
    const a1 = sm.appendMessage(makeAssistantToolCalls([{ id: "call_guard", name: "read", arguments: {} }], BASE_TS + 2));
    const t1 = sm.appendMessage(makeToolResult("call_guard", "read", "PAYLOAD", BASE_TS + 3));
    sm.appendMessage(makeUser("Active", BASE_TS + 4));
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 1,
      batchId: "b-guard",
      createdAt: "2026-01-01T00:00:00.000Z",
      induction: "fold assistant only",
      ranges: [{
        startId: a1,
        endId: a1,
        summary: "Assistant only folded.",
        originalEntryCount: 1,
        originalTokens: 20,
        summaryTokens: 5,
      }],
    });
    const analysis = analyzeBranch(sm);
    const eventMessages = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    let result: ReturnType<typeof applyFoldsToMessages>;
    try {
      result = applyFoldsToMessages(eventMessages, analysis);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(result.appliedCount, 0, "anomalous half-pair range must be skipped");
    assert.equal(result.messages.length, eventMessages.length);
    assert.ok(warnings.some((w) => w.includes("Skipping fold range") && w.includes("toolCallId")));
    assertNoBrokenToolPairs(result.messages);
    assert.ok(t1);
  });

  describe("P1-1 negative regressions: duplicate signatures, anchor bounds, full-content hash", () => {
    function captureWarn<T>(fn: () => T): { result: T; warnings: string[] } {
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      try {
        return { result: fn(), warnings };
      } finally {
        console.warn = origWarn;
      }
    }

    /** Append K complete protected tail steps plus an in-flight call so earlier entries stay foldable. */
    function appendProtectedTail(sm: SessionManager, startTs: number): void {
      let ts = startTs;
      for (let i = 0; i < 4; i++) {
        const id = `tail_call_${i}`;
        sm.appendMessage(makeAssistantToolCalls([{ id, name: "bash", arguments: {} }], ts++));
        sm.appendMessage(makeToolResult(id, "bash", `tail ${i}`, ts++));
      }
      sm.appendMessage(makeAssistantToolCalls([{ id: "tail_in_flight", name: "bash", arguments: {} }], ts++));
    }

    function addFold(sm: SessionManager, startId: string, endId: string, summary: string): void {
      sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 1,
        batchId: `b-${startId}-${endId}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        induction: "fold duplicate test",
        ranges: [{
          startId,
          endId,
          summary,
          originalEntryCount: 1,
          originalTokens: 20,
          summaryTokens: 5,
        }],
      });
    }

    it("scenario A: filtered duplicate before a unique anchor never jumps across it to steal the successor", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      const dupTs = BASE_TS + 100;
      sm.appendMessage(makeUser("INIT", BASE_TS + 1));
      const c1 = sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      sm.appendMessage(makeUser("UNIQUE_ANCHOR", BASE_TS + 2));
      sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      appendProtectedTail(sm, BASE_TS + 10);
      addFold(sm, c1, c1, "Filtered duplicate folded.");

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      // Preceding extension filters the first duplicate copy (C1) and appends a synthetic tail.
      let removed = false;
      const eventMessages = visible.filter((m) => {
        if (!removed && m.role === "custom" && m.customType === "delegation-ui-notice") {
          removed = true;
          return false;
        }
        return true;
      });
      eventMessages.push(makeUser("[Delegation Control Snapshot] pending=0", BASE_TS + 999));

      const { result, warnings } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
      assert.equal(appliedCountOf(result), 0, "fold1 has 0 matched messages and must skip");
      const texts = result.messages.map(getMessageText);
      assert.equal(texts.some((t) => t.includes("UNIQUE_ANCHOR")), true);
      assert.equal(texts.filter((t) => t.includes("DUP_SIGNATURE")).length, 1, "successor copy survives");
      assert.equal(texts.some((t) => t.includes("[Delegation Control Snapshot]")), true);
      assert.ok(warnings.some((w) => w.includes("0 matched messages")));
      assertNoBrokenToolPairs(result.messages);
    });

    it("scenario B: adjacent duplicate straddling a fold boundary is conservative (0 mis-deletion + warn)", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      const dupTs = BASE_TS + 100;
      sm.appendMessage(makeUser("INIT", BASE_TS + 1));
      const c1 = sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      appendProtectedTail(sm, BASE_TS + 10);
      addFold(sm, c1, c1, "Ambiguous folded copy.");

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      let removed = false;
      const eventMessages = visible.filter((m) => {
        if (!removed && m.role === "custom" && m.customType === "delegation-ui-notice") {
          removed = true;
          return false;
        }
        return true;
      });

      const { result, warnings } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
      assert.equal(appliedCountOf(result), 0, "cross-boundary ambiguous fold must be skipped");
      assert.equal(result.messages.length, eventMessages.length);
      assert.equal(result.messages.map(getMessageText).filter((t) => t.includes("DUP_SIGNATURE")).length, 1);
      assert.ok(
        warnings.some((w) => w.includes("Ambiguous duplicate signature")),
        "ambiguity warning required",
      );
      assert.ok(warnings.some((w) => w.includes("Skipping fold range")));
    });

    it("safe control: duplicate copies sharing the same fold owner can consume remaining events", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      const dupTs = BASE_TS + 100;
      sm.appendMessage(makeUser("INIT", BASE_TS + 1));
      const c1 = sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      const c2 = sm.appendMessage(makeCustomMessage("delegation-ui-notice", "DUP_SIGNATURE", dupTs));
      appendProtectedTail(sm, BASE_TS + 10);
      // Both duplicate slots belong to the SAME fold range.
      addFold(sm, c1, c2, "Both duplicates folded.");

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      let removed = false;
      const eventMessages = visible.filter((m) => {
        if (!removed && m.role === "custom" && m.customType === "delegation-ui-notice") {
          removed = true;
          return false;
        }
        return true;
      });

      const { result } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
      assert.equal(appliedCountOf(result), 1);
      assert.equal(result.messages.map(getMessageText).filter((t) => t.includes("DUP_SIGNATURE")).length, 0);
      assert.equal(result.messages.map(getMessageText).some((t) => t.includes("Both duplicates folded.")), true);
    });

    it("full-content hash distinguishes equal-length messages sharing the first 160 characters", () => {
      const shared = "A".repeat(200);
      const tailA = `${"TAIL_AAA".padEnd(20, "x")}`;
      const tailB = `${"TAIL_BBB".padEnd(20, "x")}`;
      assert.equal((shared + tailA).length, (shared + tailB).length);
      assert.equal((shared + tailA).slice(0, 160), (shared + tailB).slice(0, 160));

      const sm = SessionManager.inMemory();
      sm.newSession();
      sm.appendMessage(makeUser("INIT", BASE_TS + 1));
      const c1 = sm.appendMessage(makeCustomMessage("hash-probe", shared + tailA, BASE_TS + 100));
      sm.appendMessage(makeCustomMessage("hash-probe", shared + tailB, BASE_TS + 100));
      appendProtectedTail(sm, BASE_TS + 10);
      addFold(sm, c1, c1, "Prefix-collision candidate folded.");

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const eventMessages = visible.filter((m) => !getMessageText(m).includes(tailA));

      const { result, warnings } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
      assert.equal(appliedCountOf(result), 0, "distinct full-content hashes must not collide");
      assert.equal(result.messages.map(getMessageText).some((t) => t.includes(tailB)), true);
      assert.ok(warnings.some((w) => w.includes("0 matched messages")));
    });

    it("P2-8: fold range with 0 event matches is skipped with an explicit warning", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      const u1 = sm.appendMessage(makeUser("FILTERED_AWAY", BASE_TS + 1));
      appendProtectedTail(sm, BASE_TS + 10);
      addFold(sm, u1, u1, "Filtered fold.");

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const eventMessages = sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system" && !getMessageText(m).includes("FILTERED_AWAY"));

      const { result, warnings } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
      assert.equal(appliedCountOf(result), 0);
      assert.equal(result.messages.length, eventMessages.length);
      assert.ok(warnings.some((w) => w.includes("0 matched messages") && w.includes("Skipping fold range")));
    });
  });

  describe("P2 HUD & stub-targeting regressions", () => {
    it("P2-1: filtered heavy toolResult reduces heavy_outputs and unfolded together", () => {
      const heavy = "x".repeat(26_000);
      const sm = SessionManager.inMemory();
      sm.newSession();
      sm.appendMessage(makeUser("Heavy turn", BASE_TS + 1));
      sm.appendMessage(makeAssistantToolCalls([{ id: "call_heavy", name: "bash", arguments: {} }], BASE_TS + 2));
      sm.appendMessage(makeToolResult("call_heavy", "bash", heavy, BASE_TS + 3));
      sm.appendMessage(makeAssistantText("Heavy done", BASE_TS + 4));
      sm.appendMessage(makeUser("Active", BASE_TS + 5));
      // Keep the heavy toolResult outside the protected tail.
      let ts = BASE_TS + 6;
      for (let i = 0; i < 2; i++) {
        const id = `tail_${i}`;
        sm.appendMessage(makeAssistantToolCalls([{ id, name: "bash", arguments: {} }], ts++));
        sm.appendMessage(makeToolResult(id, "bash", "ok", ts++));
      }
      sm.appendMessage(makeAssistantToolCalls([{ id: "in_flight", name: "bash", arguments: {} }], ts++));

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
      const allMessages = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const filteredMessages = allMessages.filter(
        (m) => !(m.role === "toolResult" && (m as unknown as Record<string, unknown>).toolCallId === "call_heavy"),
      );
      const before = estimateWorkingMemory(sm, analysis, 1_000_000, undefined, allMessages);
      const after = estimateWorkingMemory(sm, analysis, 1_000_000, undefined, filteredMessages);

      assert.equal(before.heavyOutputCount, 1);
      assert.equal(after.heavyOutputCount, 0, "filtered heavy toolResult must not be counted");
      assert.equal(after.heavyOutputTokens, 0);
      assert.equal(after.unfoldedCount, before.unfoldedCount - 1, "unfolded and heavy_outputs stay aligned");
    });

    it("P2-2: shared signature consumption prevents duplicate signatures inflating unfolded", () => {
      const dupTs = BASE_TS + 100;
      const sm = SessionManager.inMemory();
      sm.newSession();
      sm.appendMessage(makeUser("DUP_TURN", dupTs));
      sm.appendMessage(makeUser("DUP_TURN", dupTs));
      sm.appendMessage(makeAssistantText("Reply", BASE_TS + 2));
      let ts = BASE_TS + 10;
      for (let i = 0; i < 2; i++) {
        const id = `tail_${i}`;
        sm.appendMessage(makeAssistantToolCalls([{ id, name: "bash", arguments: {} }], ts++));
        sm.appendMessage(makeToolResult(id, "bash", "ok", ts++));
      }
      sm.appendMessage(makeAssistantToolCalls([{ id: "in_flight", name: "bash", arguments: {} }], ts++));

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
      const visible = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      let removed = false;
      const filtered = visible.filter((m) => {
        if (!removed && getMessageText(m) === "DUP_TURN") {
          removed = true;
          return false;
        }
        return true;
      });
      const baseline = estimateWorkingMemory(sm, analysis, 1_000_000, undefined, visible);
      const snapshot = estimateWorkingMemory(sm, analysis, 1_000_000, undefined, filtered);
      assert.equal(baseline.unfoldedCount, 5);
      assert.equal(snapshot.unfoldedCount, 4, "only one duplicate survives in eventMessages");
      assert.equal(baseline.taskTurns, 2);
      assert.equal(snapshot.taskTurns, 1, "only one external user turn survives");
    });

    it("P2-3: applyStubToolResults prefers strong identity over bare toolCallId", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      sm.appendMessage(makeUser("Old", BASE_TS + 1));
      const older = makeToolResult("shared_call", "read", "OLDER_PAYLOAD", BASE_TS + 2);
      const olderId = sm.appendMessage(older);
      sm.appendMessage(makeToolResult("shared_call", "read", "NEWER_PAYLOAD", BASE_TS + 3));
      sm.appendMessage(makeUser("Active", BASE_TS + 4));
      sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 2,
        batchId: "b-stub-strong",
        createdAt: "2026-01-01T00:00:00.000Z",
        induction: "stub older",
        ranges: [],
        stubToolResults: [{
          entryId: olderId,
          toolCallId: "shared_call",
          toolName: "read",
          summary: "Older payload stubbed",
          originalTokens: 20,
          summaryTokens: 5,
        }],
      });
      const analysis = analyzeBranch(sm);
      const eventMessages = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const { messages, appliedCount } = applyStubToolResults(eventMessages, analysis);
      assert.equal(appliedCount, 1);
      const stubbed = messages.filter((m) => m.role === "toolResult");
      assert.equal(getMessageText(stubbed[0]), "[Stubbed Tool Result]\nOlder payload stubbed");
      assert.equal(getMessageText(stubbed[1]), "NEWER_PAYLOAD", "newer same-callId result untouched");
    });
  });
});

function appliedCountOf(result: { messages: AgentMessage[]; appliedCount: number }): number {
  return result.appliedCount;
}
