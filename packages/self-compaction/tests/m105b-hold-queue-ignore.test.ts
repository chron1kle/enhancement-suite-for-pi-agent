import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyFoldsToMessages,
  applyThinkingEvaporation,
  buildSessionTreeOutlineText,
  estimateWorkingMemory,
  HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
  isIgnoredHoldQueueEntry,
  resolveActiveFolds,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  type ArmedState,
} from "../src/index.ts";
import {
  messageIdentitySignature,
} from "../src/message-identity.ts";
import { findActiveTaskStartMessageIndex } from "../src/thinking-evaporation.ts";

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

function makeAssistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  ts: number,
  text?: string,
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
    stopReason: "toolUse",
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

function captureWarn<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(" "));
  };
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = original;
  }
}

describe("M10.5b: hold-prepend-queue custom entries are ignored by self-compaction", () => {
  it("ignores mixed hold-prepend-queue entries in analyzeBranch, fold coordinates and directAligned projection", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;

    const holdIds: string[] = [];
    holdIds.push(
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: "HOLD-CANARY-before",
        at: 1,
      }),
    );
    const u1 = sm.appendMessage(makeUser("OLD_START", ++ts));
    holdIds.push(
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: "HOLD-CANARY-mid",
        at: 2,
      }),
    );
    const a1 = sm.appendMessage(
      makeAssistantToolCalls([{ id: "c1", name: "read", arguments: {} }], ++ts),
    );
    const t1 = sm.appendMessage(makeToolResult("c1", "read", "PAYLOAD", ++ts));
    holdIds.push(
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "pop",
        at: 3,
      }),
    );
    const a2 = sm.appendMessage(makeAssistantText("OLD_END", ++ts));
    const u2 = sm.appendMessage(makeUser("KEEP_START", ++ts));
    holdIds.push(
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: "HOLD-CANARY-after",
        at: 4,
      }),
    );
    const a3 = sm.appendMessage(makeAssistantText("KEEP_END", ++ts));

    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 1,
      batchId: "b-hold-ignore",
      createdAt: "2026-01-01T00:00:00.000Z",
      induction: "fold old block with hold entries mixed in",
      ranges: [
        {
          startId: u1,
          endId: a2,
          summary: "Folded old block.",
          originalEntryCount: 4,
          originalTokens: 100,
          summaryTokens: 10,
        },
      ],
    });

    const branch = sm.getBranch();
    for (const id of holdIds) {
      const entry = branch.find((e) => e.id === id);
      assert.equal(isIgnoredHoldQueueEntry(entry), true, `hold entry ${id} must be ignored`);
    }

    const analysis = analyzeBranch(sm);
    // Hold entries never become context slots or fold coordinates.
    for (const id of holdIds) {
      assert.equal(analysis.indexById.has(id), false, `hold entry ${id} must not map to a slot`);
    }
    assert.deepEqual(
      analysis.slots.map((slot) => slot.entry.id),
      [u1, a1, t1, a2, u2, a3],
      "slots must contain only real message entries",
    );
    assert.equal(analysis.protectedFromEntryId, a1, "protected tail aligns outward to the last complete tool span start");
    assert.equal(holdIds.includes(analysis.protectedFromEntryId!), false, "hold entry must never be a protected anchor");
    assert.equal(analysis.effectiveRanges.length, 1);
    assert.equal(analysis.effectiveRanges[0]!.startIndex, analysis.indexById.get(u1));
    assert.equal(analysis.effectiveRanges[0]!.endIndex, analysis.indexById.get(a2));

    // resolveActiveFolds ignores hold entries and keeps the exact same batch.
    const resolved = resolveActiveFolds(branch, analysis.indexById);
    assert.equal(resolved.activeBatches.length, 1);
    assert.equal(resolved.activeBatches[0]!.batchId, "b-hold-ignore");
    assert.equal(resolved.effectiveRanges.length, 1);
    assert.equal(resolved.effectiveRanges[0]!.startIndex, analysis.indexById.get(u1));
    assert.equal(resolved.effectiveRanges[0]!.endIndex, analysis.indexById.get(a2));

    // directAligned fast path: eventMessages match canonical messages 1:1 (custom entries project to no messages).
    const eventMessages = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const { result, warnings } = captureWarn(() => applyFoldsToMessages(eventMessages, analysis));
    assert.equal(result.appliedCount, 1);
    assert.deepEqual(warnings, [], "directAligned projection must not emit warnings");
    const texts = result.messages.map(getMessageText);
    assert.equal(texts.some((t) => t.includes("Folded old block.")), true);
    assert.equal(texts.some((t) => t.includes("OLD_START")), false);
    assert.equal(texts.some((t) => t.includes("OLD_END")), false);
    assert.equal(texts.some((t) => t.includes("PAYLOAD")), false);
    assert.equal(texts.some((t) => t.includes("KEEP_START")), true);
    assert.equal(texts.some((t) => t.includes("KEEP_END")), true);
    assert.equal(
      texts.some((t) => holdIds.some((id) => t.includes(id))),
      false,
      "hold entry IDs must never leak into projected messages",
    );
  });

  it("ignores hold-prepend-queue custom_message entries as slots and turn anchors", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    const u1 = sm.appendMessage(makeUser("TURN_ONE", ++ts));
    const a1 = sm.appendMessage(makeAssistantText("TURN_ONE_REPLY", ++ts));
    const holdCustomMessageId = sm.appendCustomMessageEntry(
      HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
      "HOLD-CUSTOM-MESSAGE-CANARY",
      false,
      { triggerTurn: true },
    );
    const holdEntry = sm.getBranch().find((e) => e.id === holdCustomMessageId) as any;
    holdEntry.timestamp = new Date(++ts).toISOString();
    const u2 = sm.appendMessage(makeUser("TURN_TWO", ++ts));
    const a2 = sm.appendMessage(makeAssistantText("TURN_TWO_REPLY", ++ts));

    assert.equal(isIgnoredHoldQueueEntry(holdEntry), true);

    const analysis = analyzeBranch(sm);
    assert.equal(analysis.indexById.has(holdCustomMessageId), false);
    assert.deepEqual(
      analysis.slots.map((slot) => slot.entry.id),
      [u1, a1, u2, a2],
      "custom_message hold entry must never become a slot",
    );
    assert.equal(
      analysis.protectedFromEntryId,
      u2,
      "hold custom_message must not act as a turn boundary or protected-tail anchor",
    );
  });

  it("produces identical slot coordinates and protected anchor with and without hold entries mixed in", () => {
    const build = (withHoldEntries: boolean) => {
      const sm = SessionManager.inMemory();
      sm.newSession();
      let ts = BASE_TS;
      const ids: Record<string, string> = {};
      if (withHoldEntries) {
        ids.holdBefore = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
          op: "push",
          text: "HOLD-A",
          at: 1,
        });
      }
      ids.u1 = sm.appendMessage(makeUser("A1", ++ts));
      if (withHoldEntries) {
        ids.holdMid = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
          op: "push",
          text: "HOLD-B",
          at: 2,
        });
      }
      ids.a1 = sm.appendMessage(makeAssistantText("A2", ++ts));
      ids.u2 = sm.appendMessage(makeUser("B1", ++ts));
      ids.a2 = sm.appendMessage(makeAssistantText("B2", ++ts));
      if (withHoldEntries) {
        ids.holdAfter = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
          op: "pop",
          at: 3,
        });
      }
      return { sm, ids };
    };

    const baseline = build(false);
    const mixed = build(true);
    const baseAnalysis = analyzeBranch(baseline.sm);
    const mixedAnalysis = analyzeBranch(mixed.sm);

    assert.equal(mixedAnalysis.slots.length, baseAnalysis.slots.length);
    assert.equal(
      mixedAnalysis.protectedFromIndex,
      baseAnalysis.protectedFromIndex,
      "hold entries must not shift the protected tail anchor index",
    );
    assert.deepEqual(
      mixedAnalysis.slots.map((slot) => slot.roleLabel),
      baseAnalysis.slots.map((slot) => slot.roleLabel),
    );
    assert.deepEqual(
      mixedAnalysis.slots.map((slot) => slot.entry.id),
      [mixed.ids.u1, mixed.ids.a1, mixed.ids.u2, mixed.ids.a2],
    );
    assert.equal(mixedAnalysis.protectedFromEntryId, mixed.ids.u2);
    assert.equal(baseAnalysis.protectedFromEntryId, baseline.ids.u2);
  });

  it("custom and custom_message hold forms stay invisible to fold projection, working memory and outline text", () => {
    for (const form of ["custom", "custom_message"] as const) {
      const build = (withHold: boolean) => {
        const sm = SessionManager.inMemory();
        sm.newSession();
        let ts = BASE_TS;
        let seq = 0;
        const holdIds: string[] = [];
        const pushHold = (label: string) => {
          if (!withHold) return;
          const text = `HOLD_CANARY_${form}_${label}`;
          const id =
            form === "custom"
              ? sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
                  op: "push",
                  text,
                  at: ++seq,
                })
              : sm.appendCustomMessageEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, text, false, {
                  triggerTurn: false,
                });
          holdIds.push(id);
        };
        pushHold("before");
        const u1 = sm.appendMessage(makeUser("OLD_U1", ++ts));
        pushHold("mid");
        const a1 = sm.appendMessage(makeAssistantText("OLD_A1", ++ts));
        pushHold("inside-span");
        const u2 = sm.appendMessage(makeUser("KEEP_U2", ++ts));
        const a2 = sm.appendMessage(makeAssistantText("KEEP_A2", ++ts));
        pushHold("after");

        sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
          version: 1,
          batchId: "b-forms",
          createdAt: "2026-01-01T00:00:00.000Z",
          induction: "fold OLD range",
          ranges: [
            {
              startId: u1,
              endId: a1,
              summary: "Summary of compacted early turn.",
              originalEntryCount: 2,
              originalTokens: 60,
              summaryTokens: 10,
            },
          ],
        });
        return { sm, ids: { u1, a1, u2, a2 }, holdIds };
      };

      const base = build(false);
      const mixed = build(true);
      const baseAnalysis = analyzeBranch(base.sm);
      const mixedAnalysis = analyzeBranch(mixed.sm);

      // Slot coordinates and protected tail anchor match baseline exactly.
      assert.equal(mixedAnalysis.slots.length, 4, `${form}: only 4 message slots exist`);
      assert.deepEqual(
        mixedAnalysis.slots.map((s) => s.entry.id),
        [mixed.ids.u1, mixed.ids.a1, mixed.ids.u2, mixed.ids.a2],
      );
      assert.equal(mixedAnalysis.protectedFromEntryId, mixed.ids.u2);
      for (const id of mixed.holdIds) {
        assert.equal(mixedAnalysis.indexById.has(id), false);
      }

      // Working memory estimation must be identical to a hold-free branch.
      const wmBase = estimateWorkingMemory(base.sm, baseAnalysis, 100_000);
      const wmMixed = estimateWorkingMemory(mixed.sm, mixedAnalysis, 100_000);
      assert.equal(wmMixed.estimatedTokens, wmBase.estimatedTokens, `${form}: estimatedTokens unchanged`);
      assert.equal(wmMixed.contextTokens, wmBase.contextTokens);
      assert.equal(wmMixed.projectedTokens, wmBase.projectedTokens);
      assert.equal(wmMixed.taskTurns, wmBase.taskTurns);
      assert.equal(wmMixed.unfoldedCount, wmBase.unfoldedCount);
      assert.equal(wmMixed.compressibleEntries, wmBase.compressibleEntries);
      assert.equal(wmMixed.entriesSinceLastFold, wmBase.entriesSinceLastFold);
      assert.equal(wmMixed.activeFoldCount, wmBase.activeFoldCount);

      // Outline projection must list identical slots and never mention hold IDs/text.
      const makeArmed = (protectedFromEntryId: string): ArmedState => ({
        armed: true,
        induction: "fold verification",
        protectedFromEntryId,
        remainingAttempts: 2,
        armedAt: "2026-01-01T00:00:00.000Z",
      });
      const normalizeOutlineIds = (text: string, analysis: typeof mixedAnalysis) => {
        let out = text;
        analysis.slots.forEach((slot, idx) => {
          out = out.split(slot.entry.id).join(`SLOT_${idx}`);
        });
        return out;
      };
      const outlineBase = buildSessionTreeOutlineText(
        baseAnalysis,
        makeArmed(baseAnalysis.protectedFromEntryId!),
      );
      const outlineMixed = buildSessionTreeOutlineText(
        mixedAnalysis,
        makeArmed(mixedAnalysis.protectedFromEntryId!),
      );
      assert.equal(
        normalizeOutlineIds(outlineMixed, mixedAnalysis),
        normalizeOutlineIds(outlineBase, baseAnalysis),
        `${form}: outline structure and coordinates match baseline`,
      );
      assert.doesNotMatch(outlineMixed, /HOLD_CANARY/);
      for (const id of mixed.holdIds) {
        assert.equal(outlineMixed.includes(id), false, `${form}: hold id ${id} must not appear in outline`);
      }

      // (a) eventMessages without hold messages (host filtered them) -> directAligned fast path.
      const cleanEventMessages = smMessagesWithoutHold(base.sm);
      const cleanFold = captureWarn(() => applyFoldsToMessages(cleanEventMessages, mixedAnalysis));
      assert.equal(cleanFold.result.appliedCount, 1, `${form}: clean eventMessages fold applied once`);
      assert.deepEqual(cleanFold.warnings, [], `${form}: clean eventMessages uses directAligned without warnings`);

      // (b) eventMessages including host-projected hold custom_message -> alignment still exact.
      const rawProjectionMessages = mixed.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
      const withHoldFold = captureWarn(() => applyFoldsToMessages(rawProjectionMessages, mixedAnalysis));
      assert.equal(withHoldFold.result.appliedCount, 1, `${form}: raw projection with hold messages folds once`);
      assert.deepEqual(withHoldFold.warnings, [], `${form}: no ambiguous/skipped range warnings`);
      const texts = withHoldFold.result.messages.map(getMessageText).join("\n");
      assert.match(texts, /Summary of compacted early turn\./);
      assert.doesNotMatch(texts, /OLD_U1|OLD_A1/);
      assert.match(texts, /KEEP_U2/);
      assert.match(texts, /KEEP_A2/);
    }
  });

  it("messageIdentitySignature and applyThinkingEvaporation ignore hold-prepend-queue Layer 1 task boundary", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    const u1 = sm.appendMessage(makeUser("FIRST_TASK_PROMPT", ++ts));
    const a1 = sm.appendMessage(makeAssistantThinking("FIRST_ANSWER", "THINKING_TURN_1", ++ts));
    const u2 = sm.appendMessage(makeUser("ACTIVE_TASK_PROMPT", ++ts));
    const a2 = sm.appendMessage(makeAssistantThinking("ACTIVE_REPLY", "THINKING_TURN_2", ++ts));
    // Hold entry with triggerTurn:true and newest position would hijack Layer 1 boundary if not ignored.
    sm.appendCustomMessageEntry(
      HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
      "HOLD_TRIGGER_TURN_SHOULD_BE_IGNORED",
      false,
      { triggerTurn: true },
    );
    const holdEntry = sm.getBranch().at(-1) as any;
    holdEntry.timestamp = new Date(++ts).toISOString();

    const analysis = analyzeBranch(sm);
    assert.equal(analysis.protectedFromEntryId, u2, "analyzeBranch protected anchor stays on active user turn");

    const projected = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const holdMsgInProjection = projected.find(
      (m) => (m as unknown as { customType?: string }).customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
    );
    assert.ok(holdMsgInProjection, "custom_message projects a role=custom message into raw projection");
    assert.equal(messageIdentitySignature(holdMsgInProjection!), undefined, "hold message signature must be undefined");

    assert.equal(findActiveTaskStartMessageIndex(projected), 2, "Layer 1 task start index is u2, not hold entry");
    const evapWithHold = applyThinkingEvaporation(projected, analysis);
    assert.equal(evapWithHold.activeTaskStartIndex, 2);

    const withoutHold = projected.filter((_, idx) => idx !== 4);
    const evapWithoutHold = applyThinkingEvaporation(withoutHold, analysis);
    assert.equal(evapWithoutHold.activeTaskStartIndex, 2);

    // Turn 1 thinking evaporated; active turn 2 thinking preserved in both variants.
    const findThinkingFlags = (messages: AgentMessage[]) =>
      messages
        .filter((m) => m.role === "assistant")
        .map((m) =>
          Array.isArray(m.content)
            ? m.content.some((b) => (b as { type?: string }).type === "thinking")
            : false,
        );
    assert.deepEqual(findThinkingFlags(evapWithHold.messages), [false, true]);
    assert.deepEqual(findThinkingFlags(evapWithoutHold.messages), [false, true]);
    assert.ok(a1 && u1 && a2 && u2);
  });
});

function smMessagesWithoutHold(sm: SessionManager): AgentMessage[] {
  return sm
    .buildSessionProjection()
    .messages.filter((m) => m.role !== "system")
    .filter((m) => messageIdentitySignature(m) !== undefined);
}

function makeAssistantThinking(text: string, thinking: string, ts: number): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking },
      { type: "text", text },
    ],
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
