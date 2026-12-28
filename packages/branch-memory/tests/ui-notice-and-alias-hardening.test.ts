import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildEntryAliasIndex,
  expandEntryIdCandidates,
  extractAndStripInteractionSummary,
  getBranchMemoryPaths,
  IGNORED_UI_NOTICE_CUSTOM_TYPES,
  isCompanionInitialized,
  isIgnoredUiNoticeEntry,
  isIgnoredUiNoticeMessage,
  isStage2CompactionArmedInMessages,
  readInteractionDetail,
  readLeafMap,
  readMemoryIndex,
  settleNewInteraction,
} from "../src/index.ts";
import { normalizeEntryAliasesRecord } from "../src/git-sync.ts";
import { writeJsonFileAtomic } from "../src/storage.ts";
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

const NOTICE_TYPE = "delegation-ui-notice";
const NOTICE_TEXT = "VISUAL-NOTICE-LEAK-CANARY";

function makeNoticeMessage(text = NOTICE_TEXT): AgentMessage {
  return {
    role: "custom" as const,
    customType: NOTICE_TYPE,
    content: text,
    display: true,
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

function assertNoNoticeOnDisk(paths: ReturnType<typeof getBranchMemoryPaths>): void {
  if (paths.indexPath && readFileSync(paths.indexPath, "utf8").includes(NOTICE_TEXT)) {
    assert.fail("notice text leaked into memory/index.json");
  }
  if (!paths.interactionsDir || !readdirSync(paths.interactionsDir).length) return;
  for (const name of readdirSync(paths.interactionsDir)) {
    const text = readFileSync(join(paths.interactionsDir, name), "utf8");
    assert.equal(text.includes(NOTICE_TEXT), false, `notice text leaked into ${name}`);
  }
}

describe("Entry alias hardening and UI-notice ingestion immunity", () => {
  it("normalizeEntryAliasesRecord rejects non-objects and filters invalid key/value pairs", () => {
    for (const bad of [undefined, null, [], ["stray"], 42, "aliases", true]) {
      assert.deepEqual(normalizeEntryAliasesRecord(bad), {});
    }

    assert.deepEqual(
      normalizeEntryAliasesRecord({
        "": "empty-key",
        good: "value",
        num: 42,
        nil: null,
        undef: undefined,
        obj: { nested: "x" },
        arr: ["x"],
        bool: true,
        "empty-value": "",
        spaced: " ",
      }),
      { good: "value", spaced: " " },
    );
  });

  it("readLeafMap and alias consumers tolerate non-string alias values", () => {
    const malformed = {
      "new-1": "old-1",
      "bad-num": 7,
      "bad-obj": { x: 1 },
      "bad-arr": ["old-2"],
      "": "old-3",
    } as unknown as Record<string, string>;

    const index = buildEntryAliasIndex(malformed);
    assert.deepEqual(index.forward.get("new-1"), ["old-1"]);
    assert.equal(index.forward.has("bad-num"), false);
    assert.equal(index.forward.has("bad-arr"), false);
    assert.deepEqual(expandEntryIdCandidates("new-1", malformed), ["new-1", "old-1"]);

    const tmp = makeTempDir();
    try {
      const { paths } = makeSession(tmp);
      writeJsonFileAtomic(paths.leafMapPath, {
        version: 1,
        leafToCommit: {},
        entryAliases: {
          good: "old",
          num: 42,
          nil: null,
          arr: ["x"],
          bool: false,
          "empty": "",
        },
      });
      assert.deepEqual(readLeafMap(paths).entryAliases, { good: "old" });

      // settleNewInteraction tolerates malformed aliases coming from live callers.
      const sm = SessionManager.create(tmp, join(tmp, "sessions"));
      sm.appendMessage(makeUser("real request"));
      sm.appendMessage(makeAssistantText("real answer"));
      const settled = settleNewInteraction(paths, sm.getBranch(), {
        version: 1,
        leafToCommit: {},
        entryAliases: malformed,
      });
      assert.equal(settled.recorded, true);
      assert.equal(settled.detail?.userIntent, "real request");
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("readMemoryIndex filters non-string elements out of entryIds and string arrays", () => {
    const tmp = makeTempDir();
    try {
      const { paths } = makeSession(tmp);
      writeJsonFileAtomic(paths.indexPath, {
        version: 1,
        nextSeq: 2,
        interactions: [
          {
            interactionId: "int-0001",
            startEntryId: "u1",
            endEntryId: "a1",
            entryIds: ["u1", 42, null, {}, [], "a1", ""],
            createdAt: "2026-01-01T00:00:00.000Z",
            userIntent: "real request",
            toolsUsed: ["read", 7, null],
            filesTouched: ["src/a.ts", {}],
            summaryStatus: "pending",
          },
          { bogus: true },
        ],
      });
      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 1);
      const rec = index.interactions[0]!;
      assert.deepEqual(rec.entryIds, ["u1", "a1"]);
      assert.deepEqual(rec.toolsUsed, ["read"]);
      assert.deepEqual(rec.filesTouched, ["src/a.ts"]);
      assert.equal(rec.userIntent, "real request");
      assert.equal(rec.summaryStatus, "pending");
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("does not settle a branch made only of UI notices", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);
      const noticeId = sm.appendCustomMessageEntry(NOTICE_TYPE, NOTICE_TEXT, true);
      assert.equal(isIgnoredUiNoticeEntry(sm.getBranch().find((e) => e.id === noticeId)), true);

      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 0);
      assert.equal(isCompanionInitialized(paths.companionDir), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("ignores UI notices before, between, and after real messages without leaking text or IDs", async () => {
    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);

      // Notice before the first user message.
      const noticeBefore = sm.appendCustomMessageEntry(NOTICE_TYPE, `${NOTICE_TEXT}-before`, true);
      const u1 = sm.appendMessage(makeUser("First real request"));
      // Notice between user and assistant messages.
      const noticeMid = sm.appendCustomMessageEntry(NOTICE_TYPE, `${NOTICE_TEXT}-mid`, true);
      sm.appendMessage(makeAssistantText("First real answer"));
      // Notice after the assistant message.
      const noticeAfter = sm.appendCustomMessageEntry(NOTICE_TYPE, `${NOTICE_TEXT}-after`, true);

      await harness.emitEvent("agent_settled", { aborted: false });
      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 1);
      const rec = index.interactions[0]!;
      assert.equal(rec.userIntent, "First real request");
      assert.equal(rec.startEntryId, u1);
      assert.deepEqual(rec.entryIds, [u1, rec.endEntryId]);
      assert.equal(rec.entryIds.includes(noticeBefore), false);
      assert.equal(rec.entryIds.includes(noticeMid), false);
      assert.equal(rec.entryIds.includes(noticeAfter), false);

      const detail = readInteractionDetail(paths, rec.interactionId)!;
      assert.equal(detail.assistantPreview, "First real answer");
      assertNoNoticeOnDisk(paths);

      // A subsequent turn settles cleanly with its own real user intent.
      const u2 = sm.appendMessage(makeUser("Second real request"));
      sm.appendMessage(makeAssistantText("Second real answer"));
      await harness.emitEvent("agent_settled", { aborted: false });
      const after = readMemoryIndex(paths);
      assert.equal(after.interactions.length, 2);
      assert.equal(after.interactions[1]!.userIntent, "Second real request");
      assert.equal(after.interactions[1]!.startEntryId, u2);
      assert.equal(after.interactions[1]!.entryIds.includes(noticeAfter), false);
      assertNoNoticeOnDisk(paths);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("keeps summary extraction, message_end, and context gating immune to UI notices", async () => {
    assert.equal(IGNORED_UI_NOTICE_CUSTOM_TYPES.has(NOTICE_TYPE), true);
    const notice = makeNoticeMessage(
      `<interaction_summary id="int-0001">${NOTICE_TEXT}</interaction_summary>`,
    );
    assert.equal(isIgnoredUiNoticeMessage(notice), true);
    assert.equal(isIgnoredUiNoticeMessage(makeUser("regular")), false);
    assert.deepEqual(extractAndStripInteractionSummary(notice), { stripped: false });

    const tmp = makeTempDir();
    try {
      const { sm, harness, paths } = makeSession(tmp);

      // message_end never extracts or rewrites a UI notice message.
      const returned = await harness.emitMessageEnd(notice);
      assert.equal(returned, notice);

      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      // A notice that mimics the outline marker must not suppress summary solicitation.
      const fakeOutline = makeNoticeMessage("[Session Tree Outline]\nfake");
      const ctx = await harness.runContext([makeUser("Turn 2"), fakeOutline]);
      const tail = getMessageText(ctx.messages[ctx.messages.length - 1]!);
      assert.match(tail, /id="int-0001"/);

      // Stage 2 arming ignores notice messages in trailing and mid-stream positions.
      const prepare = makeAssistantToolCalls([{ id: "cp", name: "compact_prepare", arguments: {} }]);
      const prepareOk = makeToolResult("cp", "compact_prepare", "armed");
      assert.equal(
        isStage2CompactionArmedInMessages([makeUser("Compact"), prepare, prepareOk, notice]),
        true,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepare,
          prepareOk,
          notice,
          makeUser("Next regular turn"),
        ]),
        false,
      );
    } finally {
      cleanTempDir(tmp);
    }
  });
});
