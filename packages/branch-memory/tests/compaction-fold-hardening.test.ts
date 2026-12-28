import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildEntryAliasIndex,
  ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
  expandEntryIdCandidates,
  findNearestBranchCommit,
  getBranchMemoryPaths,
  ingestBranchCompactionMetadata,
  isStage2CompactionArmedInMessages,
  queryMemory,
  readLeafMap,
  readInteractionDetail,
  readMemoryIndex,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  settleNewInteraction,
} from "../src/index.ts";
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

function sessionHeaderLine(id: string, cwd: string): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: new Date().toISOString(),
    cwd,
  });
}

function messageEntryLine(id: string, parentId: string | null, message: unknown): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message,
  });
}

function customEntryLine(
  id: string,
  parentId: string | null,
  customType: string,
  data: unknown,
): string {
  return JSON.stringify({
    type: "custom",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    customType,
    data,
  });
}

async function recordFourTurns() {
  const tmp = makeTempDir();
  const sessionDir = join(tmp, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const sm = SessionManager.create(tmp, sessionDir);
  const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
  const sessionFile = sm.getSessionFile()!;
  const paths = getBranchMemoryPaths(sessionFile);

  const turns: Array<{ u: string; a: string }> = [];
  for (let i = 1; i <= 4; i++) {
    const u = sm.appendMessage(makeUser(`Turn ${i} work`));
    const a = sm.appendMessage(makeAssistantText(`Turn ${i} done`));
    turns.push({ u, a });
    await harness.emitEvent("agent_settled", { aborted: false });
  }
  return { tmp, sessionDir, sm, harness, sessionFile, paths, turns };
}

describe("Same-turn multi-range folds, in-place stubbed tool results, and Stage 2 arming", () => {
  it("keeps distinct compactedRanges sharing one summaryEntryId and resolves multi-block compacted spans", async () => {
    const { tmp, sessionDir, sessionFile, paths, turns } = await recordFourTurns();
    try {
      const [t1, t2, t3, t4] = turns;
      const summaryId = "sum_multi_range";
      const jsonl =
        [
          sessionHeaderLine("sess-multi-range", tmp),
          messageEntryLine(t1!.u, null, makeUser("Turn 1 work")),
          messageEntryLine(t1!.a, t1!.u, makeAssistantText("Turn 1 done")),
          messageEntryLine(
            summaryId,
            t1!.a,
            makeUser(`[Compacted Context Block: ${t2!.u}..${t2!.a} | ${t3!.u}..${t3!.a}]\nFolded turns 2-3.`),
          ),
          customEntryLine("idmap_multi_1", summaryId, ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
            summaryEntryId: summaryId,
            compactedRange: { startEntryId: t2!.u, endEntryId: t2!.a, entryCount: 2 },
            idMap: { [t2!.u]: summaryId, [t2!.a]: summaryId },
          }),
          customEntryLine("idmap_multi_2", "idmap_multi_1", ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
            summaryEntryId: summaryId,
            compactedRange: { startEntryId: t3!.u, endEntryId: t3!.a, entryCount: 2 },
            idMap: {
              [t3!.u]: summaryId,
              [t3!.a]: summaryId,
              [t4!.u]: "u4_cloned",
              [t4!.a]: "a4_cloned",
            },
          }),
          messageEntryLine("u4_cloned", "idmap_multi_2", makeUser("Turn 4 work")),
          messageEntryLine("a4_cloned", "u4_cloned", makeAssistantText("Turn 4 done")),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 4);
      const ranges = index.compactedRanges ?? [];
      assert.deepEqual(
        ranges.map((r) => [r.summaryEntryId, r.startEntryId, r.endEntryId]),
        [
          [summaryId, t2!.u, t2!.a],
          [summaryId, t3!.u, t3!.a],
        ],
      );

      // Fan-in aliases keep a single representative and never create sibling edges.
      // JS object key enumeration puts numeric-like hex IDs first, so either collapsed
      // old ID may be chosen as the representative.
      const leafMap = readLeafMap(paths);
      assert.ok(
        leafMap.entryAliases[summaryId] === t2!.u || leafMap.entryAliases[summaryId] === t2!.a,
        `summary alias must point at one of the collapsed t2 entries, got ${leafMap.entryAliases[summaryId]}`,
      );
      assert.equal(leafMap.entryAliases[t2!.a], undefined);
      assert.equal(leafMap.entryAliases[t3!.u], undefined);
      assert.equal(leafMap.entryAliases[t3!.a], undefined);
      assert.equal(leafMap.entryAliases["u4_cloned"], t4!.u);
      assert.equal(leafMap.entryAliases["a4_cloned"], t4!.a);

      // Re-ingest is idempotent under the composite dedup key.
      const secondIngest = ingestBranchCompactionMetadata(
        paths,
        reloadedSm.getBranch(),
        readLeafMap(paths),
      );
      assert.equal(secondIngest.addedCompactedRanges, 0);
      assert.equal(readMemoryIndex(paths).compactedRanges?.length, 2);

      // range by summaryEntryId expands every span sharing that id.
      const bySummaryRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: summaryId,
      });
      assert.deepEqual(bySummaryRange.details.matchedIds, ["int-0002", "int-0003"]);

      // get by summaryEntryId resolves the multi-block summary message spans too.
      const bySummaryGet = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: summaryId,
      });
      assert.deepEqual(bySummaryGet.details.matchedIds, ["int-0002", "int-0003"]);

      // search combined with entryId stays traceable through the fold.
      const bySearch = await reloadedHarness.callTool("memory_query", {
        action: "search",
        entryId: summaryId,
        query: "turn 3",
      });
      assert.deepEqual(bySearch.details.matchedIds, ["int-0003"]);

      // Individual historical entry queries are not over-merged via fan-in siblings.
      const getU2 = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: t2!.u,
      });
      assert.deepEqual(getU2.details.matchedIds, ["int-0002"]);
      const getU3 = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: t3!.u,
      });
      assert.deepEqual(getU3.details.matchedIds, ["int-0003"]);

      // Cloned tail alias still resolves end-to-end.
      const getCloned = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: "a4_cloned",
      });
      assert.deepEqual(getCloned.details.matchedIds, ["int-0004"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("parses separate and pipe-listed [Compacted Context Block:] spans while keeping the legacy single span compatible", async () => {
    const { tmp, sessionDir, sessionFile, paths, turns } = await recordFourTurns();
    try {
      const [t1, t2, t3, t4] = turns;
      const blocksId = "sum_blocks";
      const legacyId = "sum_legacy";
      const jsonl =
        [
          sessionHeaderLine("sess-multi-block", tmp),
          messageEntryLine(t1!.u, null, makeUser("Turn 1 work")),
          messageEntryLine(t1!.a, t1!.u, makeAssistantText("Turn 1 done")),
          messageEntryLine(
            blocksId,
            t1!.a,
            makeUser(
              `[Compacted Context Block: ${t2!.u}..${t2!.a} | 2 turns folded]\n[Compacted Context Block: ${t3!.u}..${t3!.a}]\nFolded summary body.`,
            ),
          ),
          messageEntryLine(
            legacyId,
            blocksId,
            makeUser(
              `[Compacted Context Block: ${t2!.u}..${t2!.a} | 4 turns folded]\nLegacy single span summary.`,
            ),
          ),
          messageEntryLine("u4_keep", legacyId, makeUser("Turn 4 work")),
          messageEntryLine("a4_keep", "u4_keep", makeAssistantText("Turn 4 done")),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      assert.equal(readMemoryIndex(paths).interactions.length, 4);

      const byBlocksRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: blocksId,
      });
      assert.deepEqual(byBlocksRange.details.matchedIds, ["int-0002", "int-0003"]);

      const byBlocksGet = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: blocksId,
      });
      assert.deepEqual(byBlocksGet.details.matchedIds, ["int-0002", "int-0003"]);

      // Legacy single-span block still resolves identically to the previous behavior.
      const byLegacy = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: legacyId,
      });
      assert.deepEqual(byLegacy.details.matchedIds, ["int-0002"]);

      // Explicit range boundaries stay exact.
      const explicitRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: t3!.u,
        endId: t4!.a,
      });
      assert.deepEqual(explicitRange.details.matchedIds, ["int-0003", "int-0004"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("keeps fan-in idMap groups traceable without sibling alias edges when no compactedRange is provided", async () => {
    const { tmp, sessionDir, sessionFile, paths, turns } = await recordFourTurns();
    try {
      const [t1, t2, t3] = turns;
      const hubId = "fan_hub_no_range";
      const jsonl =
        [
          sessionHeaderLine("sess-fan-in-no-range", tmp),
          messageEntryLine(t1!.u, null, makeUser("Turn 1 work")),
          messageEntryLine(t1!.a, t1!.u, makeAssistantText("Turn 1 done")),
          customEntryLine("idmap_fan_no_range", t1!.a, ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
            idMap: { [t2!.u]: hubId, [t3!.u]: hubId },
          }),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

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
      assert.equal(leafMap.entryAliases[hubId], t2!.u);
      assert.equal(leafMap.entryAliases[t2!.u], undefined);
      assert.equal(leafMap.entryAliases[t3!.u], undefined);

      const index = readMemoryIndex(paths);
      const ranges = index.compactedRanges ?? [];
      assert.equal(ranges.length, 1);
      assert.equal(ranges[0]!.summaryEntryId, hubId);
      assert.equal(ranges[0]!.startEntryId, t2!.u);
      assert.equal(ranges[0]!.endEntryId, t3!.a);

      const byHub = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: hubId,
      });
      assert.deepEqual(byHub.details.matchedIds, ["int-0002", "int-0003"]);

      const getHub = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: hubId,
      });
      assert.deepEqual(getHub.details.matchedIds, ["int-0002", "int-0003"]);

      const getT2 = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: t2!.u,
      });
      assert.deepEqual(getT2.details.matchedIds, ["int-0002"]);
      const getT3 = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: t3!.u,
      });
      assert.deepEqual(getT3.details.matchedIds, ["int-0003"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("ingests in-place details.piStubbedToolResult markers idempotently and keeps memory_query traceable", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("Inspect src/app.ts"));
      const aCall = sm.appendMessage(
        makeAssistantToolCalls(
          [{ id: "tc-1", name: "read", arguments: { path: "src/app.ts" } }],
          "Reading.",
        ),
      );
      const tr1 = sm.appendMessage(makeToolResult("tc-1", "read", "huge file contents ".repeat(200)));
      const a1 = sm.appendMessage(makeAssistantText("Read src/app.ts completely."));
      await harness.emitEvent("agent_settled", { aborted: false });
      const u2 = sm.appendMessage(makeUser("Follow-up question"));
      const a2 = sm.appendMessage(makeAssistantText("Follow-up answered."));
      await harness.emitEvent("agent_settled", { aborted: false });

      const stubbedContent = "[Stubbed Tool Result...]\nRead src/app.ts (1 file, 1 read).";
      const stubDetails = {
        piStubbedToolResult: {
          batchId: "batch-stub-1",
          originalEntryId: tr1,
          label: "read src/app.ts",
          originalTokens: 4200,
          summaryTokens: 42,
        },
      };
      const foldData = {
        version: 2,
        batchId: "batch-stub-1",
        createdAt: new Date().toISOString(),
        induction: "stub large tool outputs",
        currentGoal: "keep context compact",
        ranges: [],
        stubToolResults: [
          {
            entryId: tr1,
            toolCallId: "tc-1",
            toolName: "read",
            summary: "Read src/app.ts (1 file, 1 read).",
            label: "read src/app.ts",
            originalTokens: 4200,
            summaryTokens: 42,
          },
        ],
      };

      const jsonl =
        [
          sessionHeaderLine("sess-stub-inplace", tmp),
          messageEntryLine(u1, null, makeUser("Inspect src/app.ts")),
          messageEntryLine(
            aCall,
            u1,
            makeAssistantToolCalls(
              [{ id: "tc-1", name: "read", arguments: { path: "src/app.ts" } }],
              "Reading.",
            ),
          ),
          messageEntryLine(tr1, aCall, {
            ...makeToolResult("tc-1", "read", stubbedContent),
            details: stubDetails,
          }),
          messageEntryLine(a1, tr1, makeAssistantText("Read src/app.ts completely.")),
          messageEntryLine(u2, a1, makeUser("Follow-up question")),
          messageEntryLine(a2, u2, makeAssistantText("Follow-up answered.")),
          customEntryLine("fold_entry_stub_1", a2, SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 2);
      assert.equal(index.stubbedToolResults?.length, 1);
      const stub = index.stubbedToolResults![0]!;
      assert.equal(stub.batchId, "batch-stub-1");
      assert.equal(stub.originalEntryId, tr1);
      assert.equal(stub.label, "read src/app.ts");
      assert.equal(stub.originalTokens, 4200);
      assert.equal(stub.summaryTokens, 42);

      // Re-ingest must not duplicate the stub record.
      const second = ingestBranchCompactionMetadata(
        paths,
        reloadedSm.getBranch(),
        readLeafMap(paths),
      );
      assert.equal(second.addedStubbedToolResults, 0);
      assert.equal(readMemoryIndex(paths).stubbedToolResults?.length, 1);

      // Settling after resume must not misread existing entryIds as a new interaction.
      await reloadedHarness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 2);

      const detailRes = await reloadedHarness.callTool("memory_query", {
        action: "get",
        interactionIds: ["int-0001"],
      });
      const detailText = detailRes.content[0].text as string;
      assert.match(detailText, /Stubbed Tool Results:/);
      assert.ok(detailText.includes(tr1));
      assert.match(detailText, /batch-stub-1/);
      assert.match(detailText, /4200->42/);
      assert.match(detailText, /read src\/app\.ts/);

      // Existing index/range/search queries keep working.
      const indexRes = await reloadedHarness.callTool("memory_query", { action: "index" });
      assert.deepEqual(indexRes.details.matchedIds, ["int-0001", "int-0002"]);
      const searchRes = await reloadedHarness.callTool("memory_query", {
        action: "search",
        query: "follow-up",
      });
      assert.deepEqual(searchRes.details.matchedIds, ["int-0002"]);
      const rangeRes = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: u1,
        endId: a1,
      });
      assert.deepEqual(rangeRes.details.matchedIds, ["int-0001"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("aggregates an open turn with in-turn fold metadata and stubbed tool results into one interaction without duplicate ids", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("Turn 1 warmup"));
      const a1 = sm.appendMessage(makeAssistantText("Turn 1 done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const u2 = "u2_open_turn";
      const aCall = "acall_open_turn";
      const tr2 = "tr2_open_turn";
      const foldId = "fold_open_turn_1";
      const a2 = "a2_open_turn";
      const jsonl =
        [
          sessionHeaderLine("sess-open-turn", tmp),
          messageEntryLine(u1, null, makeUser("Turn 1 warmup")),
          messageEntryLine(a1, u1, makeAssistantText("Turn 1 done")),
          messageEntryLine(u2, a1, makeUser("Turn 2 heavy inspection")),
          messageEntryLine(
            aCall,
            u2,
            makeAssistantToolCalls(
              [{ id: "tc-2", name: "read", arguments: { path: "src/big.ts" } }],
              "Reading big file.",
            ),
          ),
          messageEntryLine(tr2, aCall, {
            ...makeToolResult("tc-2", "read", "[Stubbed Tool Result...]\nRead src/big.ts."),
            details: {
              piStubbedToolResult: {
                batchId: "batch-open-1",
                originalEntryId: tr2,
                label: "src/big.ts",
                originalTokens: 5000,
                summaryTokens: 24,
              },
            },
          }),
          customEntryLine(foldId, tr2, SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
            version: 2,
            batchId: "batch-open-1",
            createdAt: new Date().toISOString(),
            induction: "folded heavy read output inside the open turn",
            currentGoal: "continue turn 2",
            ranges: [
              {
                startId: u2,
                endId: tr2,
                summary: "Heavy inspection folded.",
                label: "turn 2 read",
                originalEntryCount: 3,
                originalTokens: 9000,
                summaryTokens: 60,
              },
            ],
            stubToolResults: [
              {
                entryId: tr2,
                toolCallId: "tc-2",
                toolName: "read",
                summary: "Read src/big.ts.",
                label: "src/big.ts",
                originalTokens: 5000,
                summaryTokens: 24,
              },
            ],
          }),
          messageEntryLine(a2, foldId, makeAssistantText("Finished heavy inspection.")),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });

      // Settle directly (no resume pass) so live fold metadata drives interaction splitting.
      await reloadedHarness.emitEvent("agent_settled", { aborted: false });
      const indexAfterFirstSettle = readMemoryIndex(paths);
      assert.equal(indexAfterFirstSettle.interactions.length, 2);
      const int2 = indexAfterFirstSettle.interactions[1]!;
      assert.equal(int2.interactionId, "int-0002");
      assert.equal(int2.startEntryId, u2);
      assert.equal(int2.endEntryId, a2);
      assert.deepEqual(int2.entryIds, [u2, aCall, tr2, foldId, a2]);
      assert.equal(new Set(int2.entryIds).size, int2.entryIds.length);
      assert.ok(int2.toolsUsed.includes("read"));

      // Repeated settle is idempotent (no duplicate interaction IDs or entry IDs).
      await reloadedHarness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 2);

      // Resume ingest persists the fold range and stub metadata without creating a new interaction.
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });
      const indexAfterResume = readMemoryIndex(paths);
      assert.equal(indexAfterResume.interactions.length, 2);
      assert.equal(indexAfterResume.compactedRanges?.length, 1);
      assert.equal(indexAfterResume.compactedRanges?.[0]?.summaryEntryId, foldId);
      assert.equal(indexAfterResume.compactedRanges?.[0]?.startEntryId, u2);
      assert.equal(indexAfterResume.compactedRanges?.[0]?.endEntryId, tr2);
      assert.equal(indexAfterResume.stubbedToolResults?.length, 1);
      assert.equal(indexAfterResume.stubbedToolResults?.[0]?.originalEntryId, tr2);

      await reloadedHarness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 2);

      const detail = readInteractionDetail(paths, "int-0002")!;
      assert.deepEqual(detail.entryIds, [u2, aCall, tr2, foldId, a2]);

      const rangeByFold = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: foldId,
      });
      assert.deepEqual(rangeByFold.details.matchedIds, ["int-0002"]);

      const getByFold = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: foldId,
      });
      assert.deepEqual(getByFold.details.matchedIds, ["int-0002"]);
      assert.match(getByFold.content[0].text, /Stubbed Tool Results:/);
      assert.match(getByFold.content[0].text, /batch-open-1/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("keeps Stage 2 armed on single soft-reject and disarms only on a real commit or exhausted retries", async () => {
    const prepareCall = makeAssistantToolCalls([
      { id: "cp-1", name: "compact_prepare", arguments: { currentGoal: "Compact history" } },
    ]);
    const prepareOk = {
      ...makeToolResult("cp-1", "compact_prepare", "Armed Stage 2"),
      details: { armed: true },
    };
    const commitCall = makeAssistantToolCalls([
      { id: "cc-1", name: "compact_commit", arguments: { ranges: [] } },
    ]);

    const softRejected = {
      ...makeToolResult("cc-1", "compact_commit", "Soft rejected: range too large", false),
      details: { softRejected: true },
    };
    const keepArmed = {
      ...makeToolResult("cc-1", "compact_commit", "Rejected once; retry remaining", false),
      details: { keepArmed: true },
    };
    const stillArmedFlag = {
      ...makeToolResult("cc-1", "compact_commit", "Partial progress", false),
      details: { armed: true, disarmed: false },
    };
    const stillArmedByDisarmedFlag = {
      ...makeToolResult("cc-1", "compact_commit", "Committed batch 1 of 2", false),
      details: { disarmed: false },
    };
    const stubOnlyCommit = {
      ...makeToolResult("cc-1", "compact_commit", "Committed 2 stubbed tool results", false),
      details: { ranges: [], stubToolResults: 2, disarmed: true },
    };
    const stubOnlyCommitPlain = makeToolResult(
      "cc-1",
      "compact_commit",
      "Committed stubbed tool results only",
      false,
    );
    const retryableError = {
      ...makeToolResult("cc-1", "compact_commit", "Validation error; retry remaining", true),
      details: { disarmed: false },
    };
    const retryableErrorPlain = makeToolResult("cc-1", "compact_commit", "Validation error", true);
    const exhaustedDetails = {
      ...makeToolResult("cc-1", "compact_commit", "Max retries exceeded", true),
      details: { disarmed: true },
    };
    const exhaustedText = makeToolResult(
      "cc-1",
      "compact_commit",
      "Compaction automatically disarmed after validation failures.",
      true,
    );

    // Single soft-reject variants must keep Stage 2 armed even though they are not errors.
    for (const result of [softRejected, keepArmed, stillArmedFlag, stillArmedByDisarmedFlag]) {
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          result,
        ]),
        true,
      );
    }

    // Real commits (including stub-only commits with empty ranges) disarm Stage 2.
    for (const result of [stubOnlyCommit, stubOnlyCommitPlain]) {
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          result,
        ]),
        false,
      );
    }

    // Retryable errors keep Stage 2 armed until retries are exhausted.
    assert.equal(
      isStage2CompactionArmedInMessages([
        makeUser("Compact"),
        prepareCall,
        prepareOk,
        commitCall,
        retryableError,
      ]),
      true,
    );
    assert.equal(
      isStage2CompactionArmedInMessages([
        makeUser("Compact"),
        prepareCall,
        prepareOk,
        commitCall,
        retryableErrorPlain,
      ]),
      true,
    );

    // Exhausted retries / automatic disarm always end Stage 2 arming.
    assert.equal(
      isStage2CompactionArmedInMessages([
        makeUser("Compact"),
        prepareCall,
        prepareOk,
        commitCall,
        exhaustedDetails,
      ]),
      false,
    );
    assert.equal(
      isStage2CompactionArmedInMessages([
        makeUser("Compact"),
        prepareCall,
        prepareOk,
        commitCall,
        exhaustedText,
      ]),
      false,
    );

    // A new regular user turn ends the compact_commit window.
    assert.equal(
      isStage2CompactionArmedInMessages([
        makeUser("Compact"),
        prepareCall,
        prepareOk,
        commitCall,
        softRejected,
        makeUser("Next regular turn"),
      ]),
      false,
    );

    // End-to-end context hook: soft-reject suppresses summary prompt, stub-only commit resumes it.
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 complete"));
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      const softRejectCtx = await harness.runContext([
        makeUser("Turn 2"),
        prepareCall,
        prepareOk,
        commitCall,
        softRejected,
      ]);
      assert.ok(softRejectCtx.returned);
      const softRejectText = softRejectCtx.messages.map((m) => getMessageText(m)).join("\n");
      assert.match(softRejectText, /\[Branch Handbook\]/);
      assert.doesNotMatch(softRejectText, /<interaction_summary/);
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      const committedCtx = await harness.runContext([
        makeUser("Turn 2"),
        prepareCall,
        prepareOk,
        commitCall,
        stubOnlyCommit,
      ]);
      assert.ok(committedCtx.returned);
      assert.match(
        getMessageText(committedCtx.messages[committedCtx.messages.length - 1]!),
        /id="int-0001"/,
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("guards entryAliases against undefined/null/array inputs across leaf map readers and alias consumers", async () => {
    const { tmp, sm, paths, turns } = await recordFourTurns();
    try {
      const [t1] = turns;
      const badAliasInputs: unknown[] = [undefined, null, [], ["stray_alias"], 42, "aliases"];

      // buildEntryAliasIndex / expandEntryIdCandidates never throw on malformed alias tables.
      for (const bad of badAliasInputs) {
        const aliasIndex = buildEntryAliasIndex(bad as Record<string, string>);
        assert.equal(aliasIndex.forward.size, 0);
        assert.equal(aliasIndex.reverse.size, 0);
        assert.deepEqual(expandEntryIdCandidates("entry-1", bad as Record<string, string>), [
          "entry-1",
        ]);
      }

      // findNearestBranchCommit tolerates callers that bypass readLeafMap.
      for (const bad of badAliasInputs) {
        assert.deepEqual(
          findNearestBranchCommit(
            {
              version: 1,
              leafToCommit: {},
              entryAliases: bad as Record<string, string>,
              initialCommitSha: "root-sha",
            },
            ["entry-1"],
          ),
          { commitSha: "root-sha" },
        );
        assert.deepEqual(
          findNearestBranchCommit(
            {
              version: 1,
              leafToCommit: {
                "entry-2": { commitSha: "leaf-sha", updatedAt: new Date().toISOString() },
              },
              entryAliases: bad as Record<string, string>,
            },
            ["entry-1", "entry-2"],
          ),
          { commitSha: "leaf-sha", matchedEntryId: "entry-2" },
        );
      }

      // readLeafMap normalizes array / null / missing entryAliases to {}.
      for (const bad of [[], null, undefined] as unknown[]) {
        writeJsonFileAtomic(paths.leafMapPath, {
          version: 1,
          leafToCommit: {},
          ...(bad !== undefined ? { entryAliases: bad } : {}),
        });
        const leafMap = readLeafMap(paths);
        assert.deepEqual(leafMap.entryAliases, {});
        assert.deepEqual(leafMap.leafToCommit, {});
      }
      // Restore a well-formed leaf map before exercising the query/settle paths.
      writeJsonFileAtomic(paths.leafMapPath, readLeafMap(paths));

      const branchEntries = sm.getBranch();

      // queryMemory tolerates missing or non-object alias records.
      for (const bad of [undefined, null, []] as unknown[]) {
        const rangeRes = queryMemory(
          paths,
          { action: "range", startId: t1!.u, endId: t1!.a },
          branchEntries,
          bad as Record<string, string>,
        );
        assert.deepEqual(rangeRes.matchedIds, ["int-0001"]);
      }

      // settleNewInteraction / ingestBranchCompactionMetadata tolerate malformed leaf maps.
      const liveLeafMap = readLeafMap(paths);
      const settled = settleNewInteraction(paths, branchEntries, {
        version: 1,
        leafToCommit: liveLeafMap.leafToCommit,
        entryAliases: undefined as unknown as Record<string, string>,
      });
      assert.equal(settled.recorded, false);

      const ingested = ingestBranchCompactionMetadata(paths, branchEntries, {
        version: 1,
        leafToCommit: {},
        entryAliases: [] as unknown as Record<string, string>,
      });
      assert.equal(ingested.addedCompactedRanges, 0);
      assert.equal(ingested.addedStubbedToolResults, 0);
      assert.equal(readMemoryIndex(paths).interactions.length, 4);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("expands folded summary ids for action='range' when only entryId is provided", async () => {
    const { tmp, sessionDir, sessionFile, paths, turns } = await recordFourTurns();
    try {
      const [t1, t2, t3, t4] = turns;
      const summaryId = "sum_entry_only_range";
      const foldId = "fold_entry_only_range";
      const jsonl =
        [
          sessionHeaderLine("sess-entry-only-range", tmp),
          messageEntryLine(t1!.u, null, makeUser("Turn 1 work")),
          messageEntryLine(t1!.a, t1!.u, makeAssistantText("Turn 1 done")),
          messageEntryLine(
            summaryId,
            t1!.a,
            makeUser(
              `[Compacted Context Block: ${t2!.u}..${t2!.a} | ${t3!.u}..${t3!.a}]\nFolded turns 2-3.`,
            ),
          ),
          customEntryLine("idmap_eor_1", summaryId, ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
            summaryEntryId: summaryId,
            compactedRange: { startEntryId: t2!.u, endEntryId: t2!.a, entryCount: 2 },
            idMap: { [t2!.u]: summaryId, [t2!.a]: summaryId },
          }),
          customEntryLine("idmap_eor_2", "idmap_eor_1", ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, {
            summaryEntryId: summaryId,
            compactedRange: { startEntryId: t3!.u, endEntryId: t3!.a, entryCount: 2 },
            idMap: { [t3!.u]: summaryId, [t3!.a]: summaryId },
          }),
          messageEntryLine(t4!.u, "idmap_eor_2", makeUser("Turn 4 work")),
          messageEntryLine(t4!.a, t4!.u, makeAssistantText("Turn 4 done")),
          customEntryLine(foldId, t4!.a, SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
            version: 2,
            batchId: "batch-eor-1",
            createdAt: new Date().toISOString(),
            induction: "fold turn 1 for entryId-only range lookup",
            currentGoal: "keep entryId-only range expansion covered",
            ranges: [
              {
                startId: t1!.u,
                endId: t1!.a,
                summary: "Turn 1 folded.",
                label: "turn 1",
                originalEntryCount: 2,
                originalTokens: 1000,
                summaryTokens: 40,
              },
            ],
            stubToolResults: [],
          }),
        ].join("\n") + "\n";
      writeFileSync(sessionFile, jsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      assert.equal(readMemoryIndex(paths).interactions.length, 4);

      // entryId-only range on a multi-span fold summary expands every folded span.
      const bySummaryEntryId = await reloadedHarness.callTool("memory_query", {
        action: "range",
        entryId: summaryId,
      });
      assert.deepEqual(bySummaryEntryId.details.matchedIds, ["int-0002", "int-0003"]);

      // entryId-only range on a self-context-fold summary expands its recorded span.
      const byFoldEntryId = await reloadedHarness.callTool("memory_query", {
        action: "range",
        entryId: foldId,
      });
      assert.deepEqual(byFoldEntryId.details.matchedIds, ["int-0001"]);

      // Non-fold entry ids keep the exact single-entry range fallback.
      const plainEntry = await reloadedHarness.callTool("memory_query", {
        action: "range",
        entryId: t4!.u,
      });
      assert.deepEqual(plainEntry.details.matchedIds, ["int-0004"]);

      // Explicit startId/endId still take precedence over entryId.
      const explicitRange = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: t2!.u,
        endId: t4!.u,
        entryId: summaryId,
      });
      assert.deepEqual(explicitRange.details.matchedIds, ["int-0002", "int-0003", "int-0004"]);

      // Single-sided startId expansion is unchanged.
      const byStartId = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: summaryId,
      });
      assert.deepEqual(byStartId.details.matchedIds, ["int-0002", "int-0003"]);
    } finally {
      cleanTempDir(tmp);
    }
  });
});
