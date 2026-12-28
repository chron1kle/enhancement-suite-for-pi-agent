import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { AssistantMessage, JsonObject, Usage } from "@earendil-works/pi-ai";
import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { PRUNE_CLI_PATH } from "../src/prune-runner.ts";
import {
  buildAtomicToolSpans,
  extractSelfContextFoldData,
  previewPruneModesFromSessionFile,
  pruneSessionEntries,
  pruneSessionFile,
  scanSessionSkeletonsStream,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_CONTEXT_UNFOLD_CUSTOM_TYPE,
  validateSessionTree,
} from "../src/prune.ts";
import { graftCompactedRange, resolveSnappedRange } from "../src/range-compaction.ts";

const execFileAsync = promisify(execFile);

function makeUsage(totalTokens = 200): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantText(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeAssistantToolCalls(
  text: string,
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls.map((c) => ({
        type: "toolCall" as const,
        id: c.id,
        name: c.name,
        arguments: c.arguments,
      })),
    ],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(),
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function getStubMarker(details: unknown): Record<string, unknown> | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  const marker = (details as Record<string, unknown>).piStubbedToolResult;
  if (typeof marker !== "object" || marker === null || Array.isArray(marker)) return undefined;
  return marker as Record<string, unknown>;
}

function assertToolCallPairingInvariant(entries: readonly SessionEntry[]): void {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) {
    byId.set(e.id, e);
  }
  const hasChildren = new Set<string>();
  for (const e of entries) {
    if (e.parentId !== null) hasChildren.add(e.parentId);
  }

  for (const e of entries) {
    if (hasChildren.has(e.id)) continue;
    const path: SessionEntry[] = [];
    const visited = new Set<string>();
    let curr: string | null = e.id;
    while (curr !== null) {
      assert.ok(!visited.has(curr), `Cycle detected at ${curr}`);
      visited.add(curr);
      const node = byId.get(curr);
      assert.ok(node, `Broken parent link to ${curr}`);
      path.push(node);
      curr = node.parentId;
    }
    path.reverse();

    const declaredCallIds = new Set<string>();
    const resolvedCallIds = new Set<string>();
    for (const node of path) {
      if (node.type !== "message") continue;
      if (node.message.role === "assistant" && Array.isArray(node.message.content)) {
        for (const block of node.message.content) {
          if (block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0) {
            declaredCallIds.add(block.id);
          }
        }
      } else if (node.message.role === "toolResult") {
        assert.ok(
          declaredCallIds.has(node.message.toolCallId),
          `Orphan toolResult "${node.id}" with toolCallId "${node.message.toolCallId}"`,
        );
        resolvedCallIds.add(node.message.toolCallId);
      }
    }
    for (const tcId of declaredCallIds) {
      assert.ok(resolvedCallIds.has(tcId), `Unclosed toolCall "${tcId}" on branch ending at "${e.id}"`);
    }
  }
}

test("buildAtomicToolSpans pairs parallel toolCalls strictly by toolCallId and handles unclosed/orphan/reused/empty IDs conservatively", () => {
  const result = buildAtomicToolSpans([
    { type: "message", role: "user" }, // 0
    { type: "message", role: "assistant", toolCallIds: ["tc_a", "tc_b", ""] }, // 1
    { type: "message", role: "toolResult", toolCallId: "tc_b" }, // 2 (out of order)
    { type: "custom" }, // 3 (interleaved metadata)
    { type: "message", role: "toolResult", toolCallId: "tc_a" }, // 4
    { type: "message", role: "assistant", toolCallIds: ["tc_unclosed"] }, // 5
    { type: "message", role: "toolResult", toolCallId: "tc_orphan" }, // 6
    { type: "message", role: "toolResult", toolCallId: "" }, // 7 (empty id -> orphan)
    { type: "message", role: "assistant", toolCallIds: ["tc_reused"] }, // 8
    { type: "message", role: "toolResult", toolCallId: "tc_reused" }, // 9
    { type: "message", role: "assistant", toolCallIds: ["tc_reused"] }, // 10
    { type: "message", role: "toolResult", toolCallId: "tc_reused" }, // 11
  ]);

  assert.deepEqual(
    result.spans.map((s) => ({
      start: s.start,
      end: s.end,
      kind: s.kind,
      isComplete: s.isComplete,
      toolCallIds: s.toolCallIds,
    })),
    [
      { start: 1, end: 4, kind: "paired", isComplete: true, toolCallIds: ["tc_a", "tc_b"] },
      { start: 5, end: 5, kind: "unclosed", isComplete: false, toolCallIds: ["tc_unclosed"] },
      { start: 6, end: 6, kind: "orphan", isComplete: false, toolCallIds: ["tc_orphan"] },
      { start: 7, end: 7, kind: "orphan", isComplete: false, toolCallIds: [] },
      { start: 8, end: 9, kind: "paired", isComplete: true, toolCallIds: ["tc_reused"] },
      { start: 10, end: 11, kind: "paired", isComplete: true, toolCallIds: ["tc_reused"] },
    ],
  );
  assert.equal(result.ownerIndexByResultIndex.get(2), 1);
  assert.equal(result.ownerIndexByResultIndex.get(4), 1);
  assert.equal(result.ownerIndexByResultIndex.get(5), undefined);
  assert.equal(result.ownerIndexByResultIndex.get(6), undefined);
  assert.equal(result.ownerIndexByResultIndex.get(9), 8);
  assert.equal(result.ownerIndexByResultIndex.get(11), 10);
});

test("extractSelfContextFoldData supports version 1, version 2, missing version, and ranges: [] with stubToolResults", () => {
  assert.ok(
    extractSelfContextFoldData({
      batchId: "b_no_ver",
      createdAt: "2026-01-01T00:00:00.000Z",
      ranges: [{ startId: "a", endId: "b", summary: "ok" }],
    }),
  );
  assert.ok(
    extractSelfContextFoldData({
      version: 1,
      batchId: "b_v1",
      createdAt: "2026-01-01T00:00:00.000Z",
      ranges: [{ startId: "a", endId: "b", summary: "ok" }],
    }),
  );
  const v2StubOnly = extractSelfContextFoldData({
    version: 2,
    batchId: "b_v2",
    createdAt: "2026-01-01T00:00:00.000Z",
    induction: "Trim large tool log",
    currentGoal: "Implement parser",
    ranges: [],
    stubToolResults: [
      {
        entryId: "tr_1",
        toolCallId: "tc_1",
        toolName: "read",
        summary: "Read config file",
        label: "cfg",
        originalTokens: 4200,
        summaryTokens: 18,
      },
      {
        entryId: "",
        summary: "bad empty entryId",
        originalTokens: 10,
        summaryTokens: 2,
      },
      {
        entryId: "tr_2",
        summary: "   ",
        originalTokens: 10,
        summaryTokens: 2,
      },
    ],
  });
  assert.ok(v2StubOnly);
  assert.equal(v2StubOnly.version, 2);
  assert.equal(v2StubOnly.ranges.length, 0);
  assert.equal(v2StubOnly.stubToolResults?.length, 1);
  assert.equal(v2StubOnly.stubToolResults?.[0]?.entryId, "tr_1");

  // Reject unsupported version and empty ranges without valid stubs
  assert.equal(
    extractSelfContextFoldData({
      version: 3,
      batchId: "b_bad_ver",
      createdAt: "2026-01-01T00:00:00.000Z",
      ranges: [{ startId: "a", endId: "b", summary: "ok" }],
    }),
    undefined,
  );
  assert.equal(
    extractSelfContextFoldData({
      version: 2,
      batchId: "b_empty",
      createdAt: "2026-01-01T00:00:00.000Z",
      ranges: [],
      stubToolResults: [],
    }),
    undefined,
  );
  assert.equal(
    extractSelfContextFoldData({
      version: 2,
      batchId: "b_bad_stubs_only",
      createdAt: "2026-01-01T00:00:00.000Z",
      ranges: [],
      stubToolResults: [{ entryId: "tr_x", summary: "  ", originalTokens: 5, summaryTokens: 1 }],
    }),
    undefined,
  );
});

test("single user turn with 3 non-contiguous/adjacent ranges + stubToolResults: bakeFolds=false protection, bakeFolds=true rewiring & toolCallId pairing, and idempotent second prune-cli run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fold-multi-range-"));
  const backupsToClean = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const turnUser = sm.appendMessage({
      role: "user",
      content: "Investigate module and produce fix",
      timestamp: Date.now(),
    });

    // Range 1 (immediately followed by Range 2 — adjacent!)
    const r1Call = sm.appendMessage(
      makeAssistantToolCalls("Step 1", [{ id: "tc_1", name: "read", arguments: { path: "src/a.ts" } }]),
    );
    const r1Res = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_1",
      toolName: "read",
      content: [{ type: "text", text: "a content ".repeat(120) }],
      isError: false,
      timestamp: Date.now(),
    });

    // Range 2 (adjacent right after Range 1)
    const r2Call = sm.appendMessage(
      makeAssistantToolCalls("Step 2", [{ id: "tc_2", name: "read", arguments: { path: "src/b.ts" } }]),
    );
    const r2Res = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_2",
      toolName: "read",
      content: [{ type: "text", text: "b content ".repeat(120) }],
      isError: false,
      timestamp: Date.now(),
    });

    // Kept middle tool span where toolResult will be stubbed in-place
    const stubOwnerCall = sm.appendMessage(
      makeAssistantToolCalls("Step 3", [{ id: "tc_3", name: "read", arguments: { path: "src/huge.ts" } }]),
    );
    const stubTargetRes = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_3",
      toolName: "read",
      content: [{ type: "text", text: "HUGE_PAYLOAD_".repeat(400) }],
      details: { source: "unit-test", preservedFlag: true },
      isError: true,
      timestamp: Date.now(),
    });

    // Range 3 (separated from Range 2 by the kept stubOwnerCall -> stubTargetRes span)
    const r3Call = sm.appendMessage(
      makeAssistantToolCalls("Step 4", [{ id: "tc_4", name: "read", arguments: { path: "src/c.ts" } }]),
    );
    const r3Res = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_4",
      toolName: "read",
      content: [{ type: "text", text: "c content ".repeat(120) }],
      isError: false,
      timestamp: Date.now(),
    });

    // Intentionally pass Range 3 before Range 1 to exercise sorting/reordering safety
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "batch_mixed_turn",
      createdAt: "2026-02-01T00:00:00.000Z",
      induction: "Compact same-turn exploration",
      currentGoal: "Finalize implementation",
      ranges: [
        { startId: r3Call, endId: r3Res, summary: "Read src/c.ts helpers", label: "step-4", originalEntryCount: 2 },
        { startId: r1Call, endId: r1Res, summary: "Read src/a.ts types", label: "step-1", originalEntryCount: 2 },
        { startId: r2Call, endId: r2Res, summary: "Read src/b.ts logic", label: "step-2", originalEntryCount: 2 },
      ],
      stubToolResults: [
        {
          entryId: stubTargetRes,
          toolCallId: "tc_3",
          toolName: "read",
          summary: "src/huge.ts defines export foo() and bar().",
          label: "huge-read",
          originalTokens: 6400,
          summaryTokens: 16,
        },
      ],
    });

    const finalUser = sm.appendMessage({
      role: "user",
      content: "Continue with summary",
      timestamp: Date.now(),
    });

    const sessionFile = sm.getSessionFile()!;
    const rawEntries = parseSessionEntries(readFileSync(sessionFile, "utf8"));

    // 1. bakeFolds=false keeps control entry, protects stubTargetRes and stubOwnerCall, and validates cleanly
    const unbaked = pruneSessionEntries(rawEntries, {
      allBranches: true,
      bakeFolds: false,
      currentLeafId: finalUser,
    });
    const unbakedIds = new Set(unbaked.entries.map((e) => e.id));
    assert.ok(unbakedIds.has(stubTargetRes));
    assert.ok(unbakedIds.has(stubOwnerCall));
    assert.ok(unbakedIds.has(r1Call) && unbakedIds.has(r2Call) && unbakedIds.has(r3Call));
    assert.ok(
      unbaked.entries.some(
        (e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE,
      ),
    );
    const unbakedStub = unbaked.entries.find((e) => e.id === stubTargetRes);
    assert.ok(unbakedStub?.type === "message" && unbakedStub.message.role === "toolResult");
    assert.equal(getStubMarker(unbakedStub.message.details), undefined);
    validateSessionTree(unbaked.header, unbaked.entries, unbaked.report.persistedLeafId, {
      validateActiveFolds: true,
    });
    assertToolCallPairingInvariant(unbaked.entries);

    // Verify zero-payload skeleton preview matches in-memory bakeFolds=true stats
    const memBaked = pruneSessionEntries(rawEntries, {
      allBranches: true,
      bakeFolds: true,
      currentLeafId: finalUser,
    });
    validateSessionTree(memBaked.header, memBaked.entries, memBaked.report.persistedLeafId, {
      validateActiveFolds: true,
    });
    assertToolCallPairingInvariant(memBaked.entries);

    const previews = await previewPruneModesFromSessionFile(sessionFile, {
      currentLeafId: finalUser,
    });
    assert.equal(previews.allBranchesAndBakeFolds.bakedFoldCount, memBaked.report.bakedFoldCount);
    assert.equal(
      previews.allBranchesAndBakeFolds.bakedFoldEntryCount,
      memBaked.report.bakedFoldEntryCount,
    );
    assert.equal(previews.allBranchesAndBakeFolds.prunedEntryCount, memBaked.report.prunedEntryCount);

    // 2. Real CLI bakeFolds=true run
    const run1 = await execFileAsync(process.execPath, [
      PRUNE_CLI_PATH,
      "prune",
      sessionFile,
      "--all-branches",
      "--bake-folds",
      "--json",
    ]);
    const payload1 = JSON.parse(run1.stdout) as { ok: boolean; result: { backupPath?: string; bakedFoldCount: number; prunedBytes: number } };
    assert.equal(payload1.ok, true);
    if (payload1.result.backupPath) backupsToClean.add(payload1.result.backupPath);
    assert.equal(payload1.result.bakedFoldCount, 3);

    const bytesAfterRun1 = readFileSync(sessionFile);
    const parsedAfterRun1 = parseSessionEntries(bytesAfterRun1.toString("utf8"));
    const header1 = parsedAfterRun1.find((e) => e.type === "session")!;
    const entries1 = parsedAfterRun1.filter((e): e is SessionEntry => e.type !== "session");
    assert.equal(header1.type, "session");
    validateSessionTree(header1, entries1, finalUser, { validateActiveFolds: true });
    assertToolCallPairingInvariant(entries1);

    // Confirm no folded original entries and no control entries remain
    const ids1 = new Set(entries1.map((e) => e.id));
    for (const removedId of [r1Call, r1Res, r2Call, r2Res, r3Call, r3Res]) {
      assert.ok(!ids1.has(removedId), `Folded entry ${removedId} should be removed`);
    }
    assert.ok(
      !entries1.some((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE),
    );

    // Confirm linear parent chain continuity from turnUser through summaries, stubbed span, and finalUser
    const byId1 = new Map(entries1.map((e) => [e.id, e]));
    assert.equal(byId1.get(stubTargetRes)?.parentId, stubOwnerCall);
    const origStubEntry = rawEntries.find(
      (e): e is Extract<SessionEntry, { type: "message" }> => e.type !== "session" && e.id === stubTargetRes,
    )!;
    const stubEntry1 = byId1.get(stubTargetRes)!;
    assert.equal(stubEntry1.type, "message");
    assert.equal(stubEntry1.id, origStubEntry.id);
    assert.equal(stubEntry1.parentId, origStubEntry.parentId);
    assert.equal(stubEntry1.timestamp, origStubEntry.timestamp);
    if (stubEntry1.type === "message" && stubEntry1.message.role === "toolResult") {
      assert.equal(stubEntry1.message.role, "toolResult");
      assert.equal(stubEntry1.message.toolCallId, "tc_3");
      assert.equal(stubEntry1.message.toolName, "read");
      assert.equal(stubEntry1.message.isError, true);
      assert.deepEqual(stubEntry1.message.content, [
        {
          type: "text",
          text: "[Stubbed Tool Result (huge-read)]\nsrc/huge.ts defines export foo() and bar().",
        },
      ]);
      assert.deepEqual(stubEntry1.message.details, {
        source: "unit-test",
        preservedFlag: true,
        piStubbedToolResult: {
          batchId: "batch_mixed_turn",
          originalEntryId: stubTargetRes,
          label: "huge-read",
          originalTokens: 6400,
          summaryTokens: 16,
        },
      });
    }

    // Confirm redundant intermediate model_change was NOT emitted for Range 1 and Range 2 (only one net model_change survives after Range 3)
    const modelChanges = entries1.filter((e) => e.type === "model_change");
    assert.equal(modelChanges.length, 1);
    assert.ok(byId1.get(turnUser));

    // Confirm all 3 baked summaries exist in strict chronological order along the active path
    const summaryTexts = entries1
      .filter(
        (e): e is Extract<SessionEntry, { type: "message" }> =>
          e.type === "message" &&
          e.message.role === "user" &&
          Array.isArray(e.message.content) &&
          e.message.content.some((b) => b.type === "text" && b.text.includes("[Compacted Context Block:")),
      )
      .map((e) => {
        const msg = e.message;
        if (msg.role === "user" && Array.isArray(msg.content) && msg.content[0]?.type === "text") {
          return msg.content[0].text;
        }
        return "";
      });
    assert.equal(summaryTexts.length, 3);
    assert.match(summaryTexts[0]!, /Read src\/a\.ts types/);
    assert.match(summaryTexts[1]!, /Read src\/b\.ts logic/);
    assert.match(summaryTexts[2]!, /Read src\/c\.ts helpers/);

    // 3. Second CLI run must be completely idempotent (byte-for-byte identical, zero errors, zero edits)
    const run2 = await execFileAsync(process.execPath, [
      PRUNE_CLI_PATH,
      "prune",
      sessionFile,
      "--all-branches",
      "--bake-folds",
      "--json",
    ]);
    const payload2 = JSON.parse(run2.stdout) as {
      ok: boolean;
      result: { backupPath?: string; bakedFoldCount: number; bakedFoldEntryCount: number; reparentedCount: number };
    };
    assert.equal(payload2.ok, true);
    if (payload2.result.backupPath) backupsToClean.add(payload2.result.backupPath);
    assert.equal(payload2.result.bakedFoldCount, 0);
    assert.equal(payload2.result.bakedFoldEntryCount, 0);
    assert.equal(payload2.result.reparentedCount, 0);
    assert.equal(Buffer.compare(readFileSync(sessionFile), bytesAfterRun1), 0);

    // Reloading via SessionManager.open succeeds cleanly
    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), finalUser);
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stub-only self-context-fold (ranges: []): unfold cancels unbaked stub, bakeFolds=true rewrites in-place, and pre-existing piStubbedToolResult skips rewrite byte-for-byte", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fold-stub-only-"));
  const backupsToClean = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Inspect two files", timestamp: Date.now() });

    // Tool result 1 will be stubbed via batch_active (ranges: [])
    const call1 = sm.appendMessage(
      makeAssistantToolCalls("Call 1", [{ id: "tc_s1", name: "read", arguments: { path: "src/one.ts" } }]),
    );
    const res1 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_s1",
      toolName: "read",
      content: [{ type: "text", text: "ONE_VERBOSE_".repeat(200) }],
      isError: false,
      timestamp: Date.now(),
    });

    // Tool result 2 will be targeted by batch_unfolded, then unfolded before bake
    sm.appendMessage(
      makeAssistantToolCalls("Call 2", [{ id: "tc_s2", name: "read", arguments: { path: "src/two.ts" } }]),
    );
    const res2OriginalText = "TWO_KEEP_VERBATIM_".repeat(100);
    const res2 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_s2",
      toolName: "read",
      content: [{ type: "text", text: res2OriginalText }],
      isError: false,
      timestamp: Date.now(),
    });

    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "batch_active",
      createdAt: "2026-02-02T00:00:00.000Z",
      ranges: [],
      stubToolResults: [
        {
          entryId: res1,
          toolCallId: "tc_s1",
          toolName: "read",
          summary: "Summary for one.ts",
          originalTokens: 1200,
          summaryTokens: 6,
        },
      ],
    });
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "batch_unfolded",
      createdAt: "2026-02-02T00:01:00.000Z",
      ranges: [],
      stubToolResults: [
        {
          entryId: res2,
          toolCallId: "tc_s2",
          toolName: "read",
          summary: "Should NOT be applied",
          label: "revoked",
          originalTokens: 800,
          summaryTokens: 5,
        },
      ],
    });
    sm.appendCustomEntry(SELF_CONTEXT_UNFOLD_CUSTOM_TYPE, {
      version: 1,
      createdAt: "2026-02-02T00:02:00.000Z",
      target: "batch_unfolded",
      unfoldedBatchIds: ["batch_unfolded"],
    });
    const leaf = sm.appendMessage(makeAssistantText("Done"));

    const sessionFile = sm.getSessionFile()!;
    const scan = await scanSessionSkeletonsStream(sessionFile);
    const foldSkels = scan.skeletons.filter((s) => s.foldData);
    assert.equal(foldSkels.length, 2);
    assert.equal(foldSkels[0]!.foldData?.ranges.length, 0);
    assert.equal(foldSkels[0]!.foldData?.stubToolResults?.length, 1);

    // Run bakeFolds=true
    const report1 = await pruneSessionFile(sessionFile, {
      allBranches: true,
      bakeFolds: true,
      currentLeafId: leaf,
    });
    if (report1.backupPath) backupsToClean.add(report1.backupPath);
    assert.equal(report1.bakedFoldCount, 1);

    const parsed1 = parseSessionEntries(readFileSync(sessionFile, "utf8"));
    const header1 = parsed1.find((e) => e.type === "session")!;
    const entries1 = parsed1.filter((e): e is SessionEntry => e.type !== "session");
    validateSessionTree(header1, entries1, leaf, { validateActiveFolds: true });
    assertToolCallPairingInvariant(entries1);

    const eRes1 = entries1.find((e) => e.id === res1);
    assert.ok(eRes1?.type === "message" && eRes1.message.role === "toolResult");
    assert.equal(eRes1.parentId, call1);
    assert.deepEqual(eRes1.message.content, [
      { type: "text", text: "[Stubbed Tool Result]\nSummary for one.ts" },
    ]);
    assert.deepEqual(eRes1.message.details, {
      piStubbedToolResult: {
        batchId: "batch_active",
        originalEntryId: res1,
        originalTokens: 1200,
        summaryTokens: 6,
      },
    });
    assert.equal("label" in (getStubMarker(eRes1.message.details) ?? {}), false);

    // res2 must remain completely untouched because batch_unfolded was unfolded
    const eRes2 = entries1.find((e) => e.id === res2);
    assert.ok(eRes2?.type === "message" && eRes2.message.role === "toolResult");
    assert.deepEqual(eRes2.message.content, [{ type: "text", text: res2OriginalText }]);
    assert.equal(getStubMarker(eRes2.message.details), undefined);

    // Control entries removed after bake
    assert.ok(
      !entries1.some(
        (e) =>
          e.type === "custom" &&
          (e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE ||
            e.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE),
      ),
    );

    // Append another self-context-fold targeting the ALREADY stubbed res1 with non-canonical formatting,
    // verify secondary bake skips rewriting res1 byte-for-byte and removes the redundant control entry!
    const rawLines = readFileSync(sessionFile, "utf8").trimEnd().split("\n");
    let customRawRes1Line = "";
    const rewrittenLines = rawLines.map((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.id === res1) {
        customRawRes1Line = `  ${line}`;
        return customRawRes1Line;
      }
      return line;
    });
    const redundantFold: SessionEntry = {
      type: "custom",
      customType: SELF_CONTEXT_FOLD_CUSTOM_TYPE,
      id: "fold_dup",
      parentId: leaf,
      timestamp: "2026-02-02T00:03:00.000Z",
      data: {
        version: 2,
        batchId: "batch_dup",
        createdAt: "2026-02-02T00:03:00.000Z",
        ranges: [],
        stubToolResults: [
          {
            entryId: res1,
            toolCallId: "tc_s1",
            summary: "Different summary that must NOT overwrite existing stub",
            label: "should-skip",
            originalTokens: 9999,
            summaryTokens: 9,
          },
        ],
      },
    };
    const nextLeaf: SessionEntry = {
      type: "message",
      id: "leaf_after_dup",
      parentId: "fold_dup",
      timestamp: "2026-02-02T00:04:00.000Z",
      message: makeAssistantText("After dup fold"),
    };
    writeFileSync(
      sessionFile,
      `${rewrittenLines.join("\n")}\n${JSON.stringify(redundantFold)}\n${JSON.stringify(nextLeaf)}\n`,
      "utf8",
    );

    const reportDup = await pruneSessionFile(sessionFile, {
      allBranches: true,
      bakeFolds: true,
      currentLeafId: "leaf_after_dup",
    });
    if (reportDup.backupPath) backupsToClean.add(reportDup.backupPath);

    const afterDupRaw = readFileSync(sessionFile, "utf8");
    assert.ok(
      afterDupRaw.split("\n").includes(customRawRes1Line),
      "Already stubbed toolResult must pass through untouched byte-for-byte",
    );
    const afterDupEntries = parseSessionEntries(afterDupRaw).filter(
      (e): e is SessionEntry => e.type !== "session",
    );
    assert.ok(!afterDupEntries.some((e) => e.id === "fold_dup"));
    const afterDupRes1 = afterDupEntries.find((e) => e.id === res1);
    assert.ok(afterDupRes1?.type === "message" && afterDupRes1.message.role === "toolResult");
    assert.deepEqual(afterDupRes1.message.content, [
      { type: "text", text: "[Stubbed Tool Result]\nSummary for one.ts" },
    ]);
    assert.equal(
      getStubMarker(afterDupRes1.message.details)?.batchId,
      "batch_active",
    );
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parallel toolCalls from one assistant: stubbing only one huge toolResult leaves sibling toolResults intact verbatim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fold-parallel-stub-"));
  const backupsToClean = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Read 3 files in parallel", timestamp: Date.now() });

    const parallelCall = sm.appendMessage(
      makeAssistantToolCalls("Reading 3 files", [
        { id: "tc_p1", name: "read", arguments: { path: "src/small-1.ts" } },
        { id: "tc_p2", name: "read", arguments: { path: "src/huge-2.ts" } },
        { id: "tc_p3", name: "read", arguments: { path: "src/small-3.ts" } },
      ]),
    );
    const small1Text = "export const small1 = 1;";
    const small3Text = "export const small3 = 3;";
    const res1 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_p1",
      toolName: "read",
      content: [{ type: "text", text: small1Text }],
      isError: false,
      timestamp: Date.now(),
    });
    const res2 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_p2",
      toolName: "read",
      content: [{ type: "text", text: "HUGE_PARALLEL_DATA_".repeat(500) }],
      isError: false,
      timestamp: Date.now(),
    });
    const res3 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_p3",
      toolName: "read",
      content: [{ type: "text", text: small3Text }],
      isError: false,
      timestamp: Date.now(),
    });
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "batch_parallel_stub",
      createdAt: "2026-02-03T00:00:00.000Z",
      ranges: [],
      stubToolResults: [
        {
          entryId: res2,
          toolCallId: "tc_p2",
          toolName: "read",
          summary: "huge-2.ts contains generated table (500 rows).",
          label: "generated",
          originalTokens: 4500,
          summaryTokens: 12,
        },
      ],
    });
    const leaf = sm.appendMessage(makeAssistantText("All 3 files analyzed."));

    const sessionFile = sm.getSessionFile()!;
    const rawBefore = readFileSync(sessionFile, "utf8").trimEnd().split("\n");
    const rawRes1Line = rawBefore.find((line) => (JSON.parse(line) as { id?: string }).id === res1)!;
    const rawRes3Line = rawBefore.find((line) => (JSON.parse(line) as { id?: string }).id === res3)!;
    assert.ok(rawRes1Line && rawRes3Line);

    const report = await pruneSessionFile(sessionFile, {
      allBranches: true,
      bakeFolds: true,
      currentLeafId: leaf,
    });
    if (report.backupPath) backupsToClean.add(report.backupPath);

    const afterRaw = readFileSync(sessionFile, "utf8");
    const afterLines = afterRaw.trimEnd().split("\n");
    // Sibling toolResults must pass through untouched verbatim!
    assert.ok(afterLines.includes(rawRes1Line), "Sibling toolResult res1 must remain byte-for-byte intact");
    assert.ok(afterLines.includes(rawRes3Line), "Sibling toolResult res3 must remain byte-for-byte intact");

    const parsed = parseSessionEntries(afterRaw);
    const header = parsed.find((e) => e.type === "session")!;
    const entries = parsed.filter((e): e is SessionEntry => e.type !== "session");
    assert.equal(header.type, "session");
    validateSessionTree(header, entries, leaf, { validateActiveFolds: true });
    assertToolCallPairingInvariant(entries);

    const byId = new Map(entries.map((e) => [e.id, e]));
    assert.ok(byId.has(parallelCall));
    assert.equal(byId.get(res1)?.parentId, parallelCall);
    assert.equal(byId.get(res2)?.parentId, res1);
    assert.equal(byId.get(res3)?.parentId, res2);

    const eRes2 = byId.get(res2)!;
    assert.ok(eRes2.type === "message" && eRes2.message.role === "toolResult");
    assert.equal(eRes2.message.toolCallId, "tc_p2");
    assert.deepEqual(eRes2.message.content, [
      {
        type: "text",
        text: "[Stubbed Tool Result (generated)]\nhuge-2.ts contains generated table (500 rows).",
      },
    ]);
    assert.deepEqual(eRes2.message.details, {
      piStubbedToolResult: {
        batchId: "batch_parallel_stub",
        originalEntryId: res2,
        label: "generated",
        originalTokens: 4500,
        summaryTokens: 12,
      },
    });
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bakeFolds=true remaps surviving side-branch stubToolResults endpoints, retains unresolved stub control entries, and fixes mappedTail chain when chainTail is deduped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fold-remap-edge-"));
  const backupsToClean = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Shared root", timestamp: Date.now() });

    const sharedCall = sm.appendMessage(
      makeAssistantToolCalls("Shared read", [{ id: "tc_sh", name: "read", arguments: { path: "src/shared.ts" } }]),
    );
    const sharedRes = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_sh",
      toolName: "read",
      content: [{ type: "text", text: "shared payload ".repeat(60) }],
      isError: false,
      timestamp: Date.now(),
    });
    const sharedDs = sm.appendCustomEntry("delegation-state", { seq: 1 });

    // Bookmarked side branch with stub-only self-context-fold pointing to sharedRes (which will be baked on active path!)
    sm.appendMessage({ role: "user", content: "Side branch start", timestamp: Date.now() });
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "side_stub_batch",
      createdAt: "2026-02-04T00:00:00.000Z",
      ranges: [],
      stubToolResults: [
        {
          entryId: sharedRes,
          toolCallId: "tc_sh",
          summary: "Shared stub on side branch",
          originalTokens: 400,
          summaryTokens: 8,
        },
      ],
    });
    const sideLeaf = sm.appendMessage(makeAssistantText("Side leaf"));
    sm.appendLabelChange(sideLeaf, "keep-side");

    // Active branch folds [sharedCall .. sharedDs], where chainTail is sharedDs (which gets deduped by activeDs!)
    sm.branch(sharedDs);
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "active_range_batch",
      createdAt: "2026-02-04T00:01:00.000Z",
      ranges: [
        {
          startId: sharedCall,
          endId: sharedDs,
          summary: "Baked shared prefix",
          originalEntryCount: 3,
        },
      ],
    });
    // Also add an unresolved stub control entry (wrong toolCallId) to confirm it is retained without corrupting res
    const activeCall = sm.appendMessage(
      makeAssistantToolCalls("Active read", [{ id: "tc_act", name: "read", arguments: { path: "src/act.ts" } }]),
    );
    const activeRes = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_act",
      toolName: "read",
      content: [{ type: "text", text: "keep untouched" }],
      isError: false,
      timestamp: Date.now(),
    });
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "active_unresolved_stub",
      createdAt: "2026-02-04T00:02:00.000Z",
      ranges: [],
      stubToolResults: [
        {
          entryId: activeRes,
          toolCallId: "tc_wrong_id",
          summary: "Must not corrupt activeRes",
          originalTokens: 100,
          summaryTokens: 5,
        },
      ],
    });
    sm.appendCustomEntry("delegation-state", { seq: 2 }); // supersedes sharedDs!
    const activeLeaf = sm.appendMessage(makeAssistantText("Active leaf"));

    const sessionFile = sm.getSessionFile()!;
    const rawEntries = parseSessionEntries(readFileSync(sessionFile, "utf8"));

    // Verify in-memory and skeleton paths agree
    const mem = pruneSessionEntries(rawEntries, {
      allBranches: false,
      bakeFolds: true,
      currentLeafId: activeLeaf,
    });
    validateSessionTree(mem.header, mem.entries, mem.report.persistedLeafId, {
      validateActiveFolds: true,
    });

    const live = await pruneSessionFile(sessionFile, {
      allBranches: false,
      bakeFolds: true,
      currentLeafId: activeLeaf,
    });
    if (live.backupPath) backupsToClean.add(live.backupPath);

    const parsed = parseSessionEntries(readFileSync(sessionFile, "utf8"));
    const header = parsed.find((e) => e.type === "session")!;
    const entries = parsed.filter((e): e is SessionEntry => e.type !== "session");
    assert.equal(header.type, "session");
    validateSessionTree(header, entries, live.persistedLeafId, {
      validateActiveFolds: true,
    });
    assertToolCallPairingInvariant(entries);

    // Side branch must attach to the baked summary entry (NOT bypass it back to "Shared root"!)
    const summaryEntry = entries.find(
      (e) =>
        e.type === "message" &&
        e.message.role === "user" &&
        Array.isArray(e.message.content) &&
        e.message.content.some((b) => b.type === "text" && b.text.includes("Baked shared prefix")),
    );
    assert.ok(summaryEntry, "Expected baked summary entry");
    const sideStartEntry = entries.find(
      (e) => e.type === "message" && e.message.role === "user" && e.message.content === "Side branch start",
    );
    assert.equal(sideStartEntry?.parentId, summaryEntry.id);

    // Side branch's stubToolResults endpoint must be remapped to summaryEntry.id
    const sideFold = entries.find(
      (e): e is Extract<SessionEntry, { type: "custom" }> =>
        e.type === "custom" &&
        e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
        (e.data as { batchId?: string }).batchId === "side_stub_batch",
    );
    assert.ok(sideFold);
    assert.equal(
      (sideFold.data as { stubToolResults: Array<{ entryId: string }> }).stubToolResults[0]?.entryId,
      summaryEntry.id,
    );

    // Unresolved stub control entry must stay retained and activeRes must stay untouched
    const unresolvedFold = entries.find(
      (e): e is Extract<SessionEntry, { type: "custom" }> =>
        e.type === "custom" &&
        e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
        (e.data as { batchId?: string }).batchId === "active_unresolved_stub",
    );
    assert.ok(unresolvedFold);
    const eActiveRes = entries.find((e) => e.id === activeRes);
    assert.ok(eActiveRes?.type === "message" && eActiveRes.message.role === "toolResult");
    assert.equal(eActiveRes.parentId, activeCall);
    assert.deepEqual(eActiveRes.message.content, [{ type: "text", text: "keep untouched" }]);
    assert.equal(getStubMarker(eActiveRes.message.details), undefined);
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graftCompactedRange drops absorbed stubToolResults and remaps surviving stub-only self-context-fold entries", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
  const headCall = sm.appendMessage(
    makeAssistantToolCalls("Head call", [{ id: "tc_h", name: "read", arguments: { path: "src/h.ts" } }]),
  );
  const headRes = sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc_h",
    toolName: "read",
    content: [{ type: "text", text: "head result" }],
    isError: false,
    timestamp: Date.now(),
  });
  const midCall = sm.appendMessage(
    makeAssistantToolCalls("Mid call", [{ id: "tc_m", name: "read", arguments: { path: "src/m.ts" } }]),
  );
  const midRes = sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc_m",
    toolName: "read",
    content: [{ type: "text", text: "mid result" }],
    isError: false,
    timestamp: Date.now(),
  });
  const tailCall = sm.appendMessage(
    makeAssistantToolCalls("Tail call", [{ id: "tc_t", name: "read", arguments: { path: "src/t.ts" } }]),
  );
  const tailRes = sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc_t",
    toolName: "read",
    content: [{ type: "text", text: "tail result" }],
    isError: false,
    timestamp: Date.now(),
  });
  // Fold 1: absorbed completely (stub targets midRes)
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    version: 2,
    batchId: "b_mid_stub",
    createdAt: "2026-02-05T00:00:00.000Z",
    ranges: [],
    stubToolResults: [
      { entryId: midRes, toolCallId: "tc_m", summary: "Mid stub", originalTokens: 50, summaryTokens: 5 },
    ],
  });
  // Fold 2: survives with remapped tailRes and unchanged headRes
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    version: 2,
    batchId: "b_keep_stub",
    createdAt: "2026-02-05T00:01:00.000Z",
    ranges: [],
    stubToolResults: [
      { entryId: headRes, toolCallId: "tc_h", summary: "Head stub", originalTokens: 40, summaryTokens: 4 },
      { entryId: midRes, toolCallId: "tc_m", summary: "Drop me", originalTokens: 50, summaryTokens: 5 },
      { entryId: tailRes, toolCallId: "tc_t", summary: "Tail stub", originalTokens: 60, summaryTokens: 6 },
    ],
  });
  sm.appendMessage(makeAssistantText("Final"));

  const range = resolveSnappedRange(sm.getBranch(), midCall, midRes);
  assert.equal(range.valid, true);
  if (!range.valid) return;
  const graft = graftCompactedRange(sm, range, {
    summary: "Compacted middle",
    readFiles: [],
    modifiedFiles: [],
  });

  const folds = sm
    .getBranch()
    .filter(
      (e): e is Extract<SessionEntry, { type: "custom" }> =>
        e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE,
    );
  assert.equal(folds.length, 1);
  const keptData = folds[0]!.data as {
    batchId: string;
    stubToolResults: Array<{ entryId: string }>;
  };
  assert.equal(keptData.batchId, "b_keep_stub");
  assert.deepEqual(
    keptData.stubToolResults.map((s) => s.entryId),
    [headRes, graft.idMap.get(tailRes)],
  );
  void headCall;
  void tailCall;
});
