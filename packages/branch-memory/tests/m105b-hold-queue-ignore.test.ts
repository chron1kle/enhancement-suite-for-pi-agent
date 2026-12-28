import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  extractAndStripInteractionSummary,
  getBranchMemoryPaths,
  HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
  isCompanionInitialized,
  isIgnoredHoldQueueEntry,
  isIgnoredHoldQueueMessage,
  isIgnoredMemoryEntry,
  isIgnoredMemoryMessage,
  isStage2CompactionArmedInMessages,
  readInteractionDetail,
  readMemoryIndex,
  settleNewInteraction,
} from "../src/index.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  getMessageText,
  makeAssistantText,
  makeAssistantToolCalls,
  makeTempDir,
  makeToolResult,
  makeUser,
} from "./test-harness.ts";

const HOLD_TEXT_CANARY = "HOLD-QUEUE-CANARY";

function makeHoldMessage(text = HOLD_TEXT_CANARY): AgentMessage {
  return {
    role: "custom" as const,
    customType: HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
    content: text,
    display: false,
    timestamp: Date.now(),
  };
}

function makeSession(tmp: string) {
  const sessionDir = join(tmp, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const sm = SessionManager.create(tmp, sessionDir);
  const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
  const paths = getBranchMemoryPaths(sm.getSessionFile()!);
  return { sm, harness, paths };
}

describe("M10.5b: hold-prepend-queue custom entries are ignored by branch memory", () => {
  it("ignores hold-prepend-queue entries before/between/after real messages without polluting index or intent", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);
      const holdBefore = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-before`,
        at: 1,
      });
      const u1 = sm.appendMessage(makeUser("First real request"));
      const holdMid = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-mid`,
        at: 2,
      });
      sm.appendMessage(makeAssistantText("First real answer"));
      const holdAfter = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "pop",
        at: 3,
      });

      assert.equal(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, "hold-prepend-queue");
      for (const id of [holdBefore, holdMid, holdAfter]) {
        const entry = sm.getBranch().find((e) => e.id === id);
        assert.equal(isIgnoredHoldQueueEntry(entry), true);
        assert.equal(isIgnoredMemoryEntry(entry), true);
      }

      await harness.emitEvent("agent_settled", { aborted: false });
      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 1);
      const rec = index.interactions[0]!;
      assert.equal(rec.userIntent, "First real request");
      assert.equal(rec.startEntryId, u1);
      assert.equal(rec.entryIds.includes(holdBefore), false);
      assert.equal(rec.entryIds.includes(holdMid), false);
      assert.equal(rec.entryIds.includes(holdAfter), false);
      assert.deepEqual(rec.entryIds, [u1, rec.endEntryId]);

      const detail = readInteractionDetail(paths, rec.interactionId)!;
      assert.equal(detail.assistantPreview, "First real answer");
      assert.equal(readFileSync(paths.indexPath, "utf8").includes(HOLD_TEXT_CANARY), false);
      for (const name of readdirSync(paths.interactionsDir)) {
        assert.equal(
          readFileSync(join(paths.interactionsDir, name), "utf8").includes(HOLD_TEXT_CANARY),
          false,
          `hold queue text leaked into ${name}`,
        );
      }

      // A later turn still settles cleanly with its own real intent and no hold entry IDs.
      const u2 = sm.appendMessage(makeUser("Second real request"));
      sm.appendMessage(makeAssistantText("Second real answer"));
      const holdAfterTurn2 = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-turn2`,
        at: 4,
      });
      await harness.emitEvent("agent_settled", { aborted: false });
      const after = readMemoryIndex(paths);
      assert.equal(after.interactions.length, 2);
      assert.equal(after.interactions[1]!.userIntent, "Second real request");
      assert.equal(after.interactions[1]!.startEntryId, u2);
      assert.equal(after.interactions[1]!.entryIds.includes(holdAfterTurn2), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("does not settle, initialize, or trigger summary solicitation on a branch made only of hold-prepend-queue entries", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-only-1`,
        at: 1,
      });
      sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-only-2`,
        at: 2,
      });

      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 0);
      assert.equal(isCompanionInitialized(paths.companionDir), false);

      const settled = settleNewInteraction(paths, sm.getBranch(), {
        version: 1,
        leafToCommit: {},
        entryAliases: {},
      });
      assert.equal(settled.recorded, false);

      // No pending interaction => no <interaction_summary> solicitation mounted in context.
      const ctx = await harness.runContext([makeUser("Regular prompt")]);
      const tail = ctx.messages
        .map((m) => {
          const rec = m as unknown as { content?: unknown };
          if (typeof rec.content === "string") return rec.content;
          if (Array.isArray(rec.content)) {
            return rec.content
              .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
              .map((b) => b.text)
              .join("\n");
          }
          return "";
        })
        .join("\n");
      assert.doesNotMatch(tail, /<interaction_summary/);
      assert.doesNotMatch(tail, /Offline Memory Summary Request/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("ignores custom_message form of hold-prepend-queue in settlement, index and intent", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);
      const cmBefore = sm.appendCustomMessageEntry(
        HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
        `${HOLD_TEXT_CANARY}-cm-before`,
        false,
      );
      const u1 = sm.appendMessage(makeUser("custom_message turn intent"));
      const cmMid = sm.appendCustomMessageEntry(
        HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
        `${HOLD_TEXT_CANARY}-cm-mid`,
        false,
      );
      sm.appendMessage(makeAssistantText("custom_message turn reply"));
      const cCustom = sm.appendCustomEntry(HOLD_PREPEND_QUEUE_CUSTOM_TYPE, {
        op: "push",
        text: `${HOLD_TEXT_CANARY}-custom-after`,
        at: 9,
      });

      for (const id of [cmBefore, cmMid, cCustom]) {
        const entry = sm.getBranch().find((e) => e.id === id);
        assert.equal(isIgnoredHoldQueueEntry(entry), true);
        assert.equal(isIgnoredMemoryEntry(entry), true);
      }

      await harness.emitEvent("agent_settled", { aborted: false });
      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 1);
      assert.equal(index.interactions[0]!.userIntent, "custom_message turn intent");
      assert.equal(index.interactions[0]!.startEntryId, u1);
      for (const id of [cmBefore, cmMid, cCustom]) {
        assert.equal(index.interactions[0]!.entryIds.includes(id), false);
      }
      assert.equal(readFileSync(paths.indexPath, "utf8").includes(HOLD_TEXT_CANARY), false);
      for (const name of readdirSync(paths.interactionsDir)) {
        assert.equal(
          readFileSync(join(paths.interactionsDir, name), "utf8").includes(HOLD_TEXT_CANARY),
          false,
        );
      }
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("keeps message_end extraction and summary stripping immune to hold-prepend-queue custom messages", async () => {
    const holdMessage = makeHoldMessage(
      `<interaction_summary id="int-0001">${HOLD_TEXT_CANARY}</interaction_summary>`,
    );
    assert.equal(isIgnoredHoldQueueMessage(holdMessage), true);
    assert.equal(isIgnoredMemoryMessage(holdMessage), true);
    assert.equal(isIgnoredHoldQueueMessage(makeUser("regular")), false);
    assert.deepEqual(extractAndStripInteractionSummary(holdMessage), { stripped: false });

    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);
      // Turn 1 must be settled and recorded as pending FIRST, so a stray summary in
      // the hold message would actually corrupt a real interaction if not filtered.
      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      const pendingBefore = readMemoryIndex(paths).interactions[0]!;
      assert.equal(pendingBefore.summaryStatus, "pending");

      // Now emit the hold message AFTER Turn 1 is pending: must be a pure no-op.
      const returned = await harness.emitMessageEnd(holdMessage);
      assert.equal(returned, holdMessage, "message_end must return hold message untouched");

      const after = readMemoryIndex(paths).interactions[0]!;
      assert.equal(after.summaryStatus, "pending", "hold summary tag must not complete Turn 1");
      assert.equal(after.shortSummary, undefined);
      assert.equal(readFileSync(paths.indexPath, "utf8").includes(HOLD_TEXT_CANARY), false);
      assert.equal(
        readFileSync(
          join(paths.interactionsDir, `${after.interactionId}.json`),
          "utf8",
        ).includes(HOLD_TEXT_CANARY),
        false,
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("context helper predicates skip hold-prepend-queue messages (outline placement, HUD detection, Stage 2 arming)", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness } = makeSession(tmp);
      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // 1) A hold message masquerading as an outline must NOT be seen as a real outline:
      // summary solicitation must still be mounted (stage2Armed false).
      const fakeOutlineHold = makeHoldMessage("[Session Tree Outline]\nfake outline in hold queue");
      const ctxFakeOutline = await harness.runContext([makeUser("Turn 2"), fakeOutlineHold]);
      const joinedFake = ctxFakeOutline.messages.map(getMessageText).join("\n");
      assert.match(joinedFake, /<interaction_summary/, "fake outline inside hold message must not suppress summary prompt");

      // 2) A real trailing [Session Tree Outline] followed by a hold message: hold message
      // must be skipped by hasTrailingSessionTreeOutline / isTrailingHudMessage, so
      // stage2Armed stays true and summary solicitation is suppressed.
      const realOutline: AgentMessage = {
        role: "user",
        content: [{ type: "text", text: "[Session Tree Outline]\n- real outline" }],
        timestamp: Date.now(),
      } as AgentMessage;
      const trailingHold = makeHoldMessage("held draft preview");
      const ctxRealOutline = await harness.runContext([makeUser("Turn 2"), realOutline, trailingHold]);
      const joinedReal = ctxRealOutline.messages.map(getMessageText).join("\n");
      assert.doesNotMatch(joinedReal, /Offline Memory Summary Request/, "hold tail must not hide a real trailing Stage 2 outline");

      // 3) isTrailingTransientTailMessage / isStage2CompactionArmedInMessages:
      const prepare = makeAssistantToolCalls([{ id: "cp-hold", name: "compact_prepare", arguments: {} }]);
      const prepareOk = makeToolResult("cp-hold", "compact_prepare", "armed");
      assert.equal(
        isStage2CompactionArmedInMessages([makeUser("Compact"), prepare, prepareOk, fakeOutlineHold]),
        true,
        "trailing hold message is transient and skipped when scanning Stage 2 state",
      );
      assert.equal(
        isStage2CompactionArmedInMessages([makeUser("Compact"), prepare, fakeOutlineHold, prepareOk]),
        true,
        "hold message between assistant and toolResult is skipped",
      );
    } finally {
      cleanTempDir(tmp);
    }
  });
});
