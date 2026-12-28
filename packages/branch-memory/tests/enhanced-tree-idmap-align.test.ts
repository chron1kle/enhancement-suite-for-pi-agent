import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
  expandEntryIdCandidates,
  findNearestBranchCommit,
  getBranchMemoryPaths,
  getHeadCommitSha,
  readLeafMap,
  readMemoryIndex,
  runCompanionGit,
} from "../src/index.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

describe("Alignment with enhanced-tree-compaction-idmap & stacked chain recovery", () => {
  it("expands transitive entryAliases chains safely in both directions and guards against cycles", () => {
    const aliases = {
      new_1: "mid_1",
      mid_1: "old_1",
    };

    assert.deepEqual(expandEntryIdCandidates("new_1", aliases), ["new_1", "mid_1", "old_1"]);
    assert.deepEqual(expandEntryIdCandidates("old_1", aliases), ["old_1", "mid_1", "new_1"]);
    assert.deepEqual(expandEntryIdCandidates("mid_1", aliases), ["mid_1", "old_1", "new_1"]);

    const cyclic = {
      a: "b",
      b: "a",
    };
    assert.deepEqual(expandEntryIdCandidates("a", cyclic), ["a", "b"]);
  });

  it("consumes single enhanced-tree-compaction-idmap custom entries and recovers via newId, summaryEntryId, and original range", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("Turn 1 head"));
      const a1 = sm.appendMessage(makeAssistantText("Head complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u2 = sm.appendMessage(makeUser("Turn 2 compacted middle"));
      const a2 = sm.appendMessage(makeAssistantText("Middle complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u3 = sm.appendMessage(makeUser("Turn 3 cloned tail"));
      const a3 = sm.appendMessage(makeAssistantText("Tail complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const bsId = "bs_single_01";
      const customIdMapId = "custom_idmap_01";
      const jsonl = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "sess-single-idmap",
          timestamp: new Date().toISOString(),
          cwd: tmp,
        }),
        JSON.stringify({
          type: "message",
          id: u1,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 1 head"),
        }),
        JSON.stringify({
          type: "message",
          id: a1,
          parentId: u1,
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Head complete"),
        }),
        JSON.stringify({
          type: "branch_summary",
          id: bsId,
          parentId: a1,
          fromId: a1,
          timestamp: new Date().toISOString(),
          summary: "Compacted Turn 2",
          details: {
            compactedRange: {
              startEntryId: u2,
              endEntryId: a2,
              entryCount: 2,
              tokensBefore: 100,
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "u3_new",
          parentId: bsId,
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 3 cloned tail"),
        }),
        JSON.stringify({
          type: "message",
          id: "a3_new",
          parentId: "u3_new",
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Tail complete"),
        }),
        JSON.stringify({
          type: "custom",
          id: customIdMapId,
          parentId: "a3_new",
          timestamp: new Date().toISOString(),
          customType: ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
          data: {
            summaryEntryId: bsId,
            compactedRange: {
              startEntryId: u2,
              endEntryId: a2,
              entryCount: 2,
              tokensBefore: 100,
            },
            idMap: {
              [u3]: "u3_new",
              [a3]: "a3_new",
            },
          },
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      assert.equal(reloadedSm.getLeafId(), customIdMapId);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });

      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      const leafMap = readLeafMap(paths);
      assert.equal(leafMap.entryAliases["u3_new"], u3);
      assert.equal(leafMap.entryAliases["a3_new"], a3);
      assert.ok(leafMap.leafToCommit[customIdMapId]);

      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 3);
      assert.equal(index.compactedRanges?.length, 1);
      assert.equal(index.compactedRanges?.[0]?.summaryEntryId, bsId);

      // Query by cloned newId
      const byNewId = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: "a3_new",
      });
      assert.deepEqual(byNewId.details.matchedIds, ["int-0003"]);

      // Query by summaryEntryId (range + get)
      const bySummaryRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: bsId,
      });
      assert.deepEqual(bySummaryRange.details.matchedIds, ["int-0002"]);

      const bySummaryGet = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: bsId,
      });
      assert.deepEqual(bySummaryGet.details.matchedIds, ["int-0002"]);

      // Query by original startEntryId..endEntryId
      const byOrigRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: u2,
        endId: a2,
      });
      assert.deepEqual(byOrigRange.details.matchedIds, ["int-0002"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("resolves two-level stacked compaction chains (old -> mid -> new) back to original interactions and commitSha", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("Turn 1"));
      const a1 = sm.appendMessage(makeAssistantText("Resp 1"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u2 = sm.appendMessage(makeUser("Turn 2"));
      const a2 = sm.appendMessage(makeAssistantText("Resp 2"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u3 = sm.appendMessage(makeUser("Turn 3"));
      const a3 = sm.appendMessage(makeAssistantText("Resp 3"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u4 = sm.appendMessage(makeUser("Turn 4"));
      const a4 = sm.appendMessage(makeAssistantText("Resp 4"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const commitAtTurn4 = readLeafMap(paths).leafToCommit[a4]!.commitSha;
      assert.ok(commitAtTurn4);

      const bs1 = "bs_stack_1";
      const bs2 = "bs_stack_2";
      const stackedJsonl = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "sess-stacked-idmap",
          timestamp: new Date().toISOString(),
          cwd: tmp,
        }),
        JSON.stringify({
          type: "message",
          id: u1,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 1"),
        }),
        JSON.stringify({
          type: "message",
          id: a1,
          parentId: u1,
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Resp 1"),
        }),
        JSON.stringify({
          type: "branch_summary",
          id: bs1,
          parentId: a1,
          fromId: a1,
          timestamp: new Date().toISOString(),
          summary: "Compacted Turn 2",
          details: {
            compactedRange: { startEntryId: u2, endEntryId: a2, entryCount: 2 },
          },
        }),
        JSON.stringify({
          type: "branch_summary",
          id: bs2,
          parentId: bs1,
          fromId: bs1,
          timestamp: new Date().toISOString(),
          summary: "Compacted Turn 3 (previously cloned to mid)",
          details: {
            compactedRange: { startEntryId: "u3_mid", endEntryId: "a3_mid", entryCount: 2 },
          },
        }),
        JSON.stringify({
          type: "custom",
          id: "custom_idmap_mid",
          parentId: bs2,
          timestamp: new Date().toISOString(),
          customType: ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
          data: {
            summaryEntryId: bs1,
            compactedRange: { startEntryId: u2, endEntryId: a2, entryCount: 2 },
            idMap: {
              [u3]: "u3_mid",
              [a3]: "a3_mid",
              [u4]: "u4_mid",
              [a4]: "a4_mid",
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "u4_new",
          parentId: "custom_idmap_mid",
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 4"),
        }),
        JSON.stringify({
          type: "message",
          id: "a4_new",
          parentId: "u4_new",
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Resp 4"),
        }),
        JSON.stringify({
          type: "custom",
          id: "custom_idmap_new",
          parentId: "a4_new",
          timestamp: new Date().toISOString(),
          customType: ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
          data: {
            summaryEntryId: bs2,
            compactedRange: { startEntryId: "u3_mid", endEntryId: "a3_mid", entryCount: 2 },
            idMap: {
              u4_mid: "u4_new",
              a4_mid: "a4_new",
            },
          },
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, stackedJsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      const leafMap = readLeafMap(paths);
      assert.equal(leafMap.entryAliases["u4_new"], "u4_mid");
      assert.equal(leafMap.entryAliases["u4_mid"], u4);
      assert.equal(leafMap.entryAliases["a4_new"], "a4_mid");
      assert.equal(leafMap.entryAliases["a4_mid"], a4);

      const nearest = findNearestBranchCommit(leafMap, [u1, a1, bs1, bs2, "u4_new", "a4_new"]);
      assert.equal(nearest?.commitSha, commitAtTurn4);
      assert.equal(nearest?.matchedEntryId, a4);

      // Cloned new tail -> int-0004
      const getTail = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: "a4_new",
      });
      assert.deepEqual(getTail.details.matchedIds, ["int-0004"]);

      // Second compaction summary (whose range used u3_mid..a3_mid) -> int-0003
      const rangeBs2 = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: bs2,
      });
      assert.deepEqual(rangeBs2.details.matchedIds, ["int-0003"]);

      // Spanning from old Turn 2 to double-cloned Turn 4 -> int-0002..int-0004
      const spanAll = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: u2,
        endId: "a4_new",
      });
      assert.deepEqual(spanAll.details.matchedIds, ["int-0002", "int-0003", "int-0004"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("checks out cloned tail commit on session_tree when target leaf is enhanced-tree-compaction-idmap custom entry", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      // Common ancestor: Turn 1
      const u1 = sm.appendMessage(makeUser("Root turn"));
      const a1 = sm.appendMessage(makeAssistantText("Root done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Branch A: Turn 2 + Turn 3 + Branch A Handbook
      const u2 = sm.appendMessage(makeUser("Branch A middle"));
      const a2 = sm.appendMessage(makeAssistantText("Branch A middle done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u3 = sm.appendMessage(makeUser("Branch A tail"));
      const a3 = sm.appendMessage(makeAssistantText("Branch A tail done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "Branch A cloned tail handbook marker",
      });
      const commitBranchA = getHeadCommitSha(paths.companionDir);

      // Switch to Branch B at a1
      sm.branch(a1);
      await harness.emitEvent("session_tree", { oldLeafId: a3, newLeafId: a1 });
      const u4 = sm.appendMessage(makeUser("Branch B work"));
      const a4 = sm.appendMessage(makeAssistantText("Branch B done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "Branch B current marker",
      });
      const commitBranchB = getHeadCommitSha(paths.companionDir);
      assert.notEqual(commitBranchB, commitBranchA);

      // Now graft a compacted version of Branch A onto `a1` inside the same session tree,
      // with cloned tail `u3_cloned -> a3_cloned` and trailing custom entry `idmap_leaf_A`.
      sm.branch(a1);
      const bsA = sm.branchWithSummary(a1, "Compacted Branch A middle", {
        compactedRange: { startEntryId: u2, endEntryId: a2, entryCount: 2 },
      });
      const u3ClonedJson = sm.appendMessage(makeUser("Branch A tail"));
      const a3ClonedJson = sm.appendMessage(makeAssistantText("Branch A tail done"));
      const idMapLeafA = sm.appendCustomEntry(ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
        summaryEntryId: bsA,
        compactedRange: { startEntryId: u2, endEntryId: a2, entryCount: 2 },
        idMap: {
          [u3]: u3ClonedJson,
          [a3]: a3ClonedJson,
        },
      });

      // Keep active leaf on Branch B (`a4`) before triggering session_tree to `idMapLeafA`
      sm.branch(a4);
      assert.equal(readLeafMap(paths).entryAliases[a3ClonedJson], undefined);

      // Switch via session_tree directly to `idMapLeafA` (custom entry leaf!)
      sm.branch(idMapLeafA);
      await harness.emitEvent("session_tree", { oldLeafId: a4, newLeafId: idMapLeafA });

      assert.equal(getHeadCommitSha(paths.companionDir), commitBranchA);
      assert.equal(runCompanionGit(paths.companionDir, ["status", "--short"]), "");

      const handbookAfter = await harness.callTool("handbook_update", { action: "read" });
      assert.match(handbookAfter.content[0].text, /Branch A cloned tail handbook marker/);
      assert.doesNotMatch(handbookAfter.content[0].text, /Branch B current marker/);

      const indexAfter = readMemoryIndex(paths);
      assert.deepEqual(
        indexAfter.interactions.map((i) => i.interactionId),
        ["int-0001", "int-0002", "int-0003"],
      );
      assert.ok(u1 && u4);
    } finally {
      cleanTempDir(tmp);
    }
  });
});
