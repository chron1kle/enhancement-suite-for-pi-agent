import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCurrentSystemMessage, getCurrentTools, type AssistantMessage, type JsonObject, type Usage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
  graftCompactedRange,
  resolveSnappedRange,
} from "../src/range-compaction.ts";
import { ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, pruneSessionEntries } from "../src/prune.ts";

function makeUsage(totalTokens: number, costTotal: number): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: {
      input: costTotal / 2,
      output: costTotal / 2,
      cacheRead: 0,
      cacheWrite: 0,
      total: costTotal,
    },
  };
}

function makeAssistantText(text: string, tokens = 1000, cost = 0.02): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(tokens, cost),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeAssistantToolCall(
  text: string,
  toolCallId: string,
  toolName: string,
  args: JsonObject,
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "toolCall" as const, id: toolCallId, name: toolName, arguments: args },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(1500, 0.03),
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

test("compacts a middle interval while preserving early premises, recent tail turns, and disk reload leaf", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-enhanced-tree-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({
      role: "system",
      content: "Base system prompt",
      toolsAdded: [{ name: "read", description: "Read", parameters: {} as never }],
      timestamp: Date.now(),
    });

    const premiseUser = sm.appendMessage({
      role: "user",
      content: "Premise: Keep our L0-L3 modular architecture invariant.",
      timestamp: Date.now(),
    });
    const premiseAsst = sm.appendMessage(
      makeAssistantText("Understood. All changes will follow L0-L3 boundaries."),
    );

    // Noisy middle exploration (turns 2 and 3)
    const midUser1 = sm.appendMessage({
      role: "user",
      content: "Inspect src/foo.ts and fix the parser.",
      timestamp: Date.now(),
    });
    sm.appendMessage(makeAssistantToolCall("Reading foo.ts", "call_1", "read", { path: "src/foo.ts" }));
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "const x = 1;\n".repeat(40) }],
      isError: false,
      timestamp: Date.now(),
    });
    sm.appendMessage(makeAssistantToolCall("Editing bar.ts", "call_2", "edit", { path: "src/bar.ts" }));
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "call_2",
      toolName: "edit",
      content: [{ type: "text", text: "Edited src/bar.ts" }],
      isError: false,
      timestamp: Date.now(),
    });
    const midEndAsst = sm.appendMessage(
      makeAssistantText("Parser updated in src/bar.ts after inspecting src/foo.ts."),
    );

    // Recent active tail
    const tailUser = sm.appendMessage({
      role: "user",
      content: "Now design the public API wrapper.",
      timestamp: Date.now(),
    });
    const tailAsst = sm.appendMessage(
      makeAssistantText("Here is the public API wrapper draft.", 12000, 0.15),
    );
    sm.appendLabelChange(tailUser, "recent-milestone");

    const range = resolveSnappedRange(sm.getBranch(), midUser1, midEndAsst);
    assert.equal(range.valid, true);
    if (!range.valid) return;

    assert.equal(range.branchParentId, premiseAsst);
    assert.deepEqual(range.readFiles, ["src/foo.ts"]);
    assert.deepEqual(range.modifiedFiles, ["src/bar.ts"]);

    const graft = graftCompactedRange(
      sm,
      range,
      {
        summary: "## Goal & Scope of This Segment\nUpdated parser in src/bar.ts.",
        readFiles: range.readFiles,
        modifiedFiles: range.modifiedFiles,
        usage: makeUsage(400, 0.01),
      },
      { label: "mid-compacted" },
    );

    assert.equal(graft.graftKind, "branch_summary");
    assert.equal(graft.clonedTailCount, 2);

    // Reopen from disk exactly as ctx.switchSession(sessionFile) does
    const sessionFile = sm.getSessionFile();
    assert.ok(sessionFile);
    const reloaded = SessionManager.open(sessionFile, dir);

    const activeContext = reloaded.buildSessionContext();
    const nonSystemMessages = activeContext.messages.filter((m) => m.role !== "system");

    // Expect: [premiseUser, premiseAsst, branchSummary, clonedTailUser, clonedTailAsst]
    assert.equal(nonSystemMessages.length, 5);
    assert.equal(nonSystemMessages[0]?.role, "user");
    assert.equal(nonSystemMessages[1]?.role, "assistant");
    assert.equal(nonSystemMessages[2]?.role, "branchSummary");
    if (nonSystemMessages[2]?.role === "branchSummary") {
      assert.match(nonSystemMessages[2].summary, /<read-files>\nsrc\/foo\.ts\n<\/read-files>/);
      assert.match(nonSystemMessages[2].summary, /<modified-files>\nsrc\/bar\.ts\n<\/modified-files>/);
    }
    assert.equal(nonSystemMessages[3]?.role, "user");
    assert.equal(nonSystemMessages[4]?.role, "assistant");

    // Cloned tail assistant usage must be zeroed so billing is not double-counted
    if (nonSystemMessages[4]?.role === "assistant") {
      assert.equal(nonSystemMessages[4].usage.totalTokens, 0);
      assert.equal(nonSystemMessages[4].usage.cost.total, 0);
    }

    // Labels on summary and cloned tail node are preserved
    assert.equal(reloaded.getLabel(graft.summaryEntryId), "mid-compacted");
    const clonedTailUserId = graft.idMap.get(tailUser);
    assert.ok(clonedTailUserId);
    assert.equal(reloaded.getLabel(clonedTailUserId), "recent-milestone");

    // Original uncompressed branch remains intact in the tree for rollback
    const oldBranch = reloaded.getBranch(tailAsst);
    assert.ok(oldBranch.some((entry) => entry.id === premiseUser));
    assert.ok(oldBranch.some((entry) => entry.id === midUser1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snaps range boundaries automatically so assistant(toolCall) and toolResult are never split", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({
    role: "system",
    content: "System init",
    timestamp: Date.now(),
  });
  sm.appendMessage({
    role: "user",
    content: "Premise turn",
    timestamp: Date.now(),
  });
  sm.appendMessage(makeAssistantText("Premise ack"));

  sm.appendMessage({
    role: "user",
    content: "Run two tools",
    timestamp: Date.now(),
  });
  const toolCallAsst = sm.appendMessage({
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc_a", name: "read", arguments: { path: "a.ts" } },
      { type: "toolCall", id: "tc_b", name: "read", arguments: { path: "b.ts" } },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(500, 0.01),
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
  const toolResA = sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc_a",
    toolName: "read",
    content: [{ type: "text", text: "A" }],
    isError: false,
    timestamp: Date.now(),
  });
  const toolResB = sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc_b",
    toolName: "read",
    content: [{ type: "text", text: "B" }],
    isError: false,
    timestamp: Date.now(),
  });
  sm.appendMessage(makeAssistantText("Both tools done"));

  // User tries to select only toolResA (splitting tc_a/tc_b from toolCallAsst and toolResB)
  const snapped = resolveSnappedRange(sm.getBranch(), toolResA, toolResA);
  assert.equal(snapped.valid, true);
  if (!snapped.valid) return;

  assert.equal(snapped.snapped, true);
  assert.equal(snapped.startEntryId, toolCallAsst);
  assert.equal(snapped.endEntryId, toolResB);
});

test("preserves intermediate system tool deltas, model/thinking changes, and custom extension state across graft", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({
    role: "system",
    content: "Base prompt",
    sections: { mode: "normal" },
    toolsAdded: [{ name: "read", description: "Read", parameters: {} as never }],
    timestamp: Date.now(),
  });
  sm.appendMessage({ role: "user", content: "Early setup", timestamp: Date.now() });
  sm.appendMessage(makeAssistantText("Setup ready"));

  // Middle range changes system tools, model, thinking level, and extension custom state
  const midStart = sm.appendMessage({ role: "user", content: "Enable delegation", timestamp: Date.now() });
  sm.appendMessage({
    role: "system",
    content: "",
    sections: { mode: "delegation" },
    toolsRemoved: [{ name: "read" }],
    toolsAdded: [{ name: "delegate_task", description: "Delegate", parameters: {} as never }],
    timestamp: Date.now(),
  });
  sm.appendModelChange("openai", "gpt-5");
  sm.appendThinkingLevelChange("high");
  sm.appendCustomEntry("delegation-state", { enabled: true, epoch: 3 });
  const midEnd = sm.appendMessage({
    ...makeAssistantText("Delegation enabled and intermediate task finished."),
    provider: "openai",
    model: "gpt-5",
  });

  // Kept tail (user prompt awaiting next model response)
  sm.appendMessage({ role: "user", content: "Final step", timestamp: Date.now() });

  const range = resolveSnappedRange(sm.getBranch(), midStart, midEnd);
  assert.equal(range.valid, true);
  if (!range.valid) return;

  graftCompactedRange(sm, range, {
    summary: "Enabled delegation and completed intermediate task.",
    readFiles: [],
    modifiedFiles: [],
  });

  const ctx = sm.buildSessionContext();
  assert.deepEqual(ctx.model, { provider: "openai", modelId: "gpt-5" });
  assert.equal(ctx.thinkingLevel, "high");

  const activeTools = getCurrentTools(ctx.messages).map((t) => t.name);
  assert.deepEqual(activeTools, ["delegate_task"]);
  const foldedSystem = getCurrentSystemMessage(ctx.messages);
  assert.equal(foldedSystem?.sections?.mode, "delegation");

  const branchCustom = sm
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === "delegation-state");
  assert.equal(branchCustom.length, 1);
  assert.deepEqual((branchCustom[0] as { data?: unknown }).data, { enabled: true, epoch: 3 });
});

test("supports stacked middle-range compactions across multiple intervals on the same session", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
  sm.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
  sm.appendMessage(makeAssistantText("Premise ok"));

  const seg1Start = sm.appendMessage({ role: "user", content: "Segment 1", timestamp: Date.now() });
  const seg1End = sm.appendMessage(makeAssistantText("Segment 1 done"));

  sm.appendMessage({ role: "user", content: "Bridge", timestamp: Date.now() });
  sm.appendMessage(makeAssistantText("Bridge ok"));

  const seg2Start = sm.appendMessage({ role: "user", content: "Segment 2", timestamp: Date.now() });
  const seg2End = sm.appendMessage(makeAssistantText("Segment 2 done"));

  sm.appendMessage({ role: "user", content: "Latest", timestamp: Date.now() });
  sm.appendMessage(makeAssistantText("Latest ok"));

  // First compact Segment 1
  const r1 = resolveSnappedRange(sm.getBranch(), seg1Start, seg1End);
  assert.equal(r1.valid, true);
  if (!r1.valid) return;
  const g1 = graftCompactedRange(sm, r1, {
    summary: "Summary of Segment 1",
    readFiles: [],
    modifiedFiles: [],
  });

  // Then compact Segment 2 (using its remapped IDs on the new active branch)
  const newSeg2Start = g1.idMap.get(seg2Start)!;
  const newSeg2End = g1.idMap.get(seg2End)!;
  const r2 = resolveSnappedRange(sm.getBranch(), newSeg2Start, newSeg2End);
  assert.equal(r2.valid, true);
  if (!r2.valid) return;
  graftCompactedRange(sm, r2, {
    summary: "Summary of Segment 2",
    readFiles: [],
    modifiedFiles: [],
  });

  const roles = sm
    .buildSessionContext()
    .messages.filter((m) => m.role !== "system")
    .map((m) => m.role);
  assert.deepEqual(roles, [
    "user",
    "assistant",
    "branchSummary",
    "user",
    "assistant",
    "branchSummary",
    "user",
    "assistant",
  ]);
});

test("graftCompactedRange remaps self-context-fold and self-context-unfold IDs in cloned tail entries (A3-4)", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
  const headU = sm.appendMessage({ role: "user", content: "Head premise", timestamp: Date.now() });
  const headA = sm.appendMessage(makeAssistantText("Head ack"));

  // Middle interval to compact
  const midU = sm.appendMessage({ role: "user", content: "Mid exploration", timestamp: Date.now() });
  const midA = sm.appendMessage(makeAssistantText("Mid done"));

  // Tail turns that have their own self-context-fold & self-context-unfold
  const tailU1 = sm.appendMessage({ role: "user", content: "Tail 1", timestamp: Date.now() });
  const tailA1 = sm.appendMessage(makeAssistantText("Tail 1 reply"));
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "tail_batch_1",
    createdAt: new Date().toISOString(),
    induction: "Fold tail 1 and head",
    ranges: [
      {
        startId: headU,
        endId: headA,
        summary: "Head fold",
        originalEntryCount: 2,
        originalTokens: 50,
        summaryTokens: 10,
      },
      {
        startId: midU,
        endId: midA,
        summary: "Absorbed mid fold",
        originalEntryCount: 2,
        originalTokens: 50,
        summaryTokens: 10,
      },
      {
        startId: tailU1,
        endId: tailA1,
        summary: "Tail 1 fold",
        originalEntryCount: 2,
        originalTokens: 80,
        summaryTokens: 12,
      },
    ],
  });
  sm.appendCustomEntry("self-context-unfold", {
    version: 1,
    createdAt: new Date().toISOString(),
    target: "tail_batch_1",
    unfoldedBatchIds: ["tail_batch_1"],
  });
  sm.appendMessage({ role: "user", content: "Latest tail", timestamp: Date.now() });

  const range = resolveSnappedRange(sm.getBranch(), midU, midA);
  assert.equal(range.valid, true);
  if (!range.valid) return;

  const graft = graftCompactedRange(sm, range, {
    summary: "Compacted middle",
    readFiles: [],
    modifiedFiles: [],
  });

  const newTailU1 = graft.idMap.get(tailU1);
  const newTailA1 = graft.idMap.get(tailA1);
  assert.ok(newTailU1 && newTailU1 !== tailU1);
  assert.ok(newTailA1 && newTailA1 !== tailA1);

  const foldEntry = sm
    .getBranch()
    .find((e) => e.type === "custom" && e.customType === "self-context-fold") as
    | { data?: { ranges?: Array<{ startId: string; endId: string; summary: string }> } }
    | undefined;
  assert.ok(foldEntry?.data?.ranges);
  // Mid range was absorbed and dropped; head range kept original IDs; tail range remapped to cloned IDs
  assert.equal(foldEntry.data.ranges.length, 2);
  assert.deepEqual(
    foldEntry.data.ranges.map((r) => [r.startId, r.endId]),
    [
      [headU, headA],
      [newTailU1, newTailA1],
    ],
  );
});

test("P1-4: graftCompactedRange replays middle & tail self-context-fold/unfold as an ordered ledger without popping surviving Head folds via target=last", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });

  // Head entries + Head fold batch `b_head1`
  const h1 = sm.appendMessage({ role: "user", content: "Head 1", timestamp: Date.now() });
  const h2 = sm.appendMessage(makeAssistantText("Head 1 ack"));
  const h3 = sm.appendMessage({ role: "user", content: "Head 2", timestamp: Date.now() });
  const h4 = sm.appendMessage(makeAssistantText("Head 2 ack"));
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "b_head1",
    createdAt: "2026-01-01T00:00:00.000Z",
    induction: "Fold Head 1",
    ranges: [{ startId: h1, endId: h2, summary: "Head 1 folded", originalEntryCount: 2, originalTokens: 50, summaryTokens: 10 }],
  });

  // Middle interval: has TWO folds (`b_head2` targeting Head, and `b_mid` targeting Middle) + `unfold(target: "last")` that originally popped `b_mid`!
  const m1 = sm.appendMessage({ role: "user", content: "Mid 1", timestamp: Date.now() });
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "b_head2",
    createdAt: "2026-01-01T00:01:00.000Z",
    induction: "Fold Head 2",
    ranges: [{ startId: h3, endId: h4, summary: "Head 2 folded", originalEntryCount: 2, originalTokens: 50, summaryTokens: 10 }],
  });
  const m2 = sm.appendMessage(makeAssistantText("Mid 1 reply"));
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "b_mid",
    createdAt: "2026-01-01T00:02:00.000Z",
    induction: "Fold Mid",
    ranges: [{ startId: m1, endId: m2, summary: "Mid folded", originalEntryCount: 2, originalTokens: 50, summaryTokens: 10 }],
  });
  sm.appendCustomEntry("self-context-unfold", {
    version: 1,
    createdAt: "2026-01-01T00:03:00.000Z",
    target: "last",
    unfoldedBatchIds: ["b_mid"],
  });
  const m3 = sm.appendMessage(makeAssistantText("Mid end"));

  // Tail: folds tail turn (`b_tail`), then also does a partial-hit unfold targeting both `b_head2` and already-dropped `b_mid`
  const t1 = sm.appendMessage({ role: "user", content: "Tail 1", timestamp: Date.now() });
  const t2 = sm.appendMessage(makeAssistantText("Tail 1 reply"));
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "b_tail",
    createdAt: "2026-01-01T00:04:00.000Z",
    induction: "Fold Tail 1",
    ranges: [{ startId: t1, endId: t2, summary: "Tail 1 folded", originalEntryCount: 2, originalTokens: 50, summaryTokens: 10 }],
  });
  // Another mid-only fold in tail followed by `unfold(target: "last")` with NO unfoldedBatchIds — must be skipped and NOT pop `b_tail` or `b_head1`!
  sm.appendCustomEntry("self-context-fold", {
    version: 1,
    batchId: "b_mid_tail",
    createdAt: "2026-01-01T00:04:30.000Z",
    induction: "Fold absorbed mid again",
    ranges: [{ startId: m1, endId: m3, summary: "Absorbed mid", originalEntryCount: 3, originalTokens: 60, summaryTokens: 10 }],
  });
  sm.appendCustomEntry("self-context-unfold", {
    version: 1,
    createdAt: "2026-01-01T00:04:40.000Z",
    target: "last",
  });
  // Partial-hit unfold targeting `b_head2` (surviving) and `b_mid` (dropped)
  sm.appendCustomEntry("self-context-unfold", {
    version: 1,
    createdAt: "2026-01-01T00:05:00.000Z",
    target: "b_mid",
    unfoldedBatchIds: ["b_head2", "b_mid"],
  });
  sm.appendMessage({ role: "user", content: "Final tail", timestamp: Date.now() });

  const range = resolveSnappedRange(sm.getBranch(), m1, m3);
  assert.equal(range.valid, true);
  if (!range.valid) return;

  const graft = graftCompactedRange(sm, range, {
    summary: "Compacted middle range",
    readFiles: [],
    modifiedFiles: [],
  });

  // Replay exact pi-self-compaction-extension resolveActiveFolds semantics on the grafted branch
  const graftedBranch = sm.getBranch();
  const branchIdSet = new Set(graftedBranch.map((e) => e.id));
  const activeBatches: Array<{ batchId: string; ranges: Array<{ startId: string; endId: string }> }> = [];

  for (const entry of graftedBranch) {
    if (entry.type !== "custom") continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (!data) continue;
    if (entry.customType === "self-context-fold" && typeof data.batchId === "string" && Array.isArray(data.ranges)) {
      activeBatches.push({
        batchId: data.batchId,
        ranges: data.ranges as Array<{ startId: string; endId: string }>,
      });
    } else if (entry.customType === "self-context-unfold") {
      if (data.target === "all") {
        activeBatches.length = 0;
      } else if (data.target === "last") {
        activeBatches.pop();
      } else if (Array.isArray(data.unfoldedBatchIds) && data.unfoldedBatchIds.length > 0) {
        const removeSet = new Set(data.unfoldedBatchIds as string[]);
        for (let i = activeBatches.length - 1; i >= 0; i--) {
          if (removeSet.has(activeBatches[i]!.batchId)) activeBatches.splice(i, 1);
        }
      } else if (typeof data.target === "string") {
        const idx = activeBatches.findIndex((b) => b.batchId === data.target);
        if (idx >= 0) activeBatches.splice(idx, 1);
      }
    }
  }

  // Expect ONLY `b_head1` and `b_tail` active (`b_head2` was unfolded by the partial-hit unfold; `b_head1` & `b_tail` were NEVER popped by target="last"!)
  assert.deepEqual(
    activeBatches.map((b) => b.batchId),
    ["b_head1", "b_tail"],
  );
  assert.deepEqual(activeBatches[0]!.ranges, [{ startId: h1, endId: h2, summary: "Head 1 folded", originalEntryCount: 2, originalTokens: 50, summaryTokens: 10 }]);
  assert.equal(activeBatches[1]!.ranges[0]!.startId, graft.idMap.get(t1));
  assert.equal(activeBatches[1]!.ranges[0]!.endId, graft.idMap.get(t2));
  for (const batch of activeBatches) {
    for (const r of batch.ranges) {
      assert.ok(branchIdSet.has(r.startId));
      assert.ok(branchIdSet.has(r.endId));
    }
  }
});

test("persists enhanced-tree-compaction-idmap across SessionManager.open, stacked compaction, and prune without polluting LLM context", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-enhanced-tree-idmap-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({
      role: "system",
      content: "Base system",
      timestamp: Date.now(),
    });
    const headU = sm.appendMessage({
      role: "user",
      content: "Head premise",
      timestamp: Date.now(),
    });
    sm.appendMessage(makeAssistantText("Head ack"));

    const mid1U = sm.appendMessage({
      role: "user",
      content: "Middle segment 1",
      timestamp: Date.now(),
    });
    const mid1A = sm.appendMessage(makeAssistantText("Middle 1 done"));

    const tailU1 = sm.appendMessage({
      role: "user",
      content: "Tail 1",
      timestamp: Date.now(),
    });
    const tailA1 = sm.appendMessage(makeAssistantText("Tail 1 done"));
    const tailU2 = sm.appendMessage({
      role: "user",
      content: "Tail 2",
      timestamp: Date.now(),
    });
    const tailA2 = sm.appendMessage(makeAssistantText("Tail 2 done"));

    const r1 = resolveSnappedRange(sm.getBranch(), mid1U, mid1A);
    assert.equal(r1.valid, true);
    if (!r1.valid) return;

    const g1 = graftCompactedRange(sm, r1, {
      summary: "Summary 1",
      readFiles: [],
      modifiedFiles: [],
    });
    assert.equal(g1.graftKind, "branch_summary");
    assert.ok(g1.idMap.size > 0);

    // Reload from disk and verify persisted idMap entry
    const sessionFile = sm.getSessionFile();
    assert.ok(sessionFile);
    const reloaded = SessionManager.open(sessionFile, dir);

    const idMapEntries = reloaded
      .getBranch()
      .filter(
        (e): e is Extract<typeof e, { type: "custom" }> =>
          e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
      );
    assert.equal(idMapEntries.length, 1);

    const data1 = idMapEntries[0]!.data as {
      summaryEntryId: string;
      compactedRange: {
        startEntryId: string;
        endEntryId: string;
        entryCount: number;
        tokensBefore: number;
      };
      idMap: Record<string, string>;
    };
    assert.equal(data1.summaryEntryId, g1.summaryEntryId);
    assert.equal(data1.compactedRange.startEntryId, r1.startEntryId);
    assert.equal(data1.compactedRange.endEntryId, r1.endEntryId);
    assert.equal(data1.compactedRange.entryCount, r1.rangeEntries.length);
    assert.equal(data1.compactedRange.tokensBefore, r1.estimatedTokens);
    assert.deepEqual(data1.idMap, Object.fromEntries(g1.idMap));
    assert.equal(data1.idMap[tailU1], g1.idMap.get(tailU1));
    assert.equal(data1.idMap[tailA1], g1.idMap.get(tailA1));
    assert.equal(data1.idMap[tailU2], g1.idMap.get(tailU2));
    assert.equal(data1.idMap[tailA2], g1.idMap.get(tailA2));

    // buildSessionContext() must NOT contain any extra LLM message noise
    const ctxRoles = reloaded
      .buildSessionContext()
      .messages.filter((m) => m.role !== "system")
      .map((m) => m.role);
    assert.deepEqual(ctxRoles, [
      "user",
      "assistant",
      "branchSummary",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    assert.ok(reloaded.getBranch().some((e) => e.id === headU));

    // Prune with default options must preserve the idMap custom entry
    const pruned = pruneSessionEntries(
      [reloaded.getHeader()!, ...reloaded.getEntries()],
      { currentLeafId: reloaded.getLeafId() },
    );
    const prunedIdMapEntries = pruned.entries.filter(
      (e) => e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
    );
    assert.equal(prunedIdMapEntries.length, 1);

    // Second (stacked) compaction covering [tailU1..tailA1] on the new branch preserves first idMap and emits a second one
    const newTailU1 = g1.idMap.get(tailU1)!;
    const newTailA1 = g1.idMap.get(tailA1)!;
    const r2 = resolveSnappedRange(reloaded.getBranch(), newTailU1, newTailA1);
    assert.equal(r2.valid, true);
    if (!r2.valid) return;

    const g2 = graftCompactedRange(reloaded, r2, {
      summary: "Summary 2",
      readFiles: [],
      modifiedFiles: [],
    });
    assert.ok(g2.idMap.size > 0);

    const reloaded2 = SessionManager.open(sessionFile, dir);
    const idMapEntries2 = reloaded2
      .getBranch()
      .filter(
        (e): e is Extract<typeof e, { type: "custom" }> =>
          e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
      );
    assert.equal(idMapEntries2.length, 2);
    assert.equal((idMapEntries2[0]!.data as { summaryEntryId: string }).summaryEntryId, g1.summaryEntryId);
    assert.equal((idMapEntries2[1]!.data as { summaryEntryId: string }).summaryEntryId, g2.summaryEntryId);
    assert.deepEqual(
      (idMapEntries2[1]!.data as { idMap: Record<string, string> }).idMap,
      Object.fromEntries(g2.idMap),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graftCompactedRange emits idmap even on empty tail, records middle clones, preserves non-overwrite custom chronologically, skips stale leaf anchor, and rejects tool-span crossing firstKeptIdx", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-range-boundary-"));
  try {
    // 1. Empty tail (selecting up to leaf) + multiple middle non-overwrite custom entries + stale tail anchor vs protected anchor
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Head", timestamp: Date.now() });
    sm.appendMessage(makeAssistantText("Head ack"));

    const midU = sm.appendMessage({ role: "user", content: "Mid start", timestamp: Date.now() });
    const c1 = sm.appendCustomEntry("audit-log", { step: 1 });
    const c2 = sm.appendCustomEntry("audit-log", { step: 2 });
    const c3 = sm.appendCustomEntry("metric-tag", { k: "v" });
    const dsOld = sm.appendCustomEntry("delegation-state", { seq: 1 });
    const dsLatest = sm.appendCustomEntry("delegation-state", { seq: 2 });
    const midLeaf = sm.appendMessage(makeAssistantText("Mid end at leaf"));

    // Bidirectional selection equivalence: (midU, midLeaf) vs (midLeaf, midU)
    const forward = resolveSnappedRange(sm.getBranch(), midU, midLeaf);
    const reverse = resolveSnappedRange(sm.getBranch(), midLeaf, midU);
    assert.equal(forward.valid, true);
    assert.equal(reverse.valid, true);
    if (!forward.valid || !reverse.valid) return;
    assert.equal(forward.startEntryId, reverse.startEntryId);
    assert.equal(forward.endEntryId, reverse.endEntryId);
    assert.equal(forward.rangeEntries.length, reverse.rangeEntries.length);
    assert.equal(forward.tailEntries.length, 0);

    const graft = graftCompactedRange(sm, forward, {
      summary: "Compacted to leaf",
      readFiles: [],
      modifiedFiles: [],
    });
    assert.equal(graft.clonedTailCount, 0);

    // Empty tail still writes enhanced-tree-compaction-idmap and maps cloned middle custom entries
    const branch = sm.getBranch();
    const idMapEntry = branch.find(
      (e): e is Extract<typeof e, { type: "custom" }> =>
        e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
    );
    assert.ok(idMapEntry);
    const mapped = (idMapEntry.data as { idMap: Record<string, string> }).idMap;
    assert.ok(mapped[c1]);
    assert.ok(mapped[c2]);
    assert.ok(mapped[c3]);
    assert.ok(mapped[dsLatest]);
    assert.equal(mapped[dsOld], undefined);

    // Both audit-log entries + metric-tag preserved in chronological order; only latest delegation-state kept
    const auditLogs = branch
      .filter((e): e is Extract<typeof e, { type: "custom" }> => e.type === "custom" && e.customType === "audit-log")
      .map((e) => (e.data as { step: number }).step);
    assert.deepEqual(auditLogs, [1, 2]);
    assert.equal(
      branch.filter((e) => e.type === "custom" && e.customType === "metric-tag").length,
      1,
    );
    assert.equal(
      branch.filter((e) => e.type === "custom" && e.customType === "delegation-state").length,
      1,
    );

    // 2. Non-empty tail with same customType non-overwrite custom AND stale vs fold-protected leaf anchors
    const sm2 = SessionManager.create(dir, dir);
    sm2.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    sm2.appendMessage({ role: "user", content: "Head", timestamp: Date.now() });
    const mStart = sm2.appendMessage({ role: "user", content: "Mid", timestamp: Date.now() });
    const mCustom1 = sm2.appendCustomEntry("plugin-trace", { seq: 1 });
    const mCustom2 = sm2.appendCustomEntry("plugin-trace", { seq: 2 });
    const mEnd = sm2.appendMessage(makeAssistantText("Mid ack"));

    const tUser = sm2.appendMessage({ role: "user", content: "Tail", timestamp: Date.now() });
    sm2.appendCustomEntry("plugin-trace", { seq: 3 });
    sm2.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, { targetLeafId: tUser }); // stale unreferenced anchor
    const protectedAnchor = sm2.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, { targetLeafId: tUser });
    const tAsst = sm2.appendMessage(makeAssistantText("Tail ack"));
    sm2.appendCustomEntry("self-context-fold", {
      batchId: "b_keep_anchor",
      createdAt: new Date().toISOString(),
      ranges: [{ startId: protectedAnchor, endId: tAsst, summary: "Fold anchor", originalEntryCount: 2 }],
    });

    const r2 = resolveSnappedRange(sm2.getBranch(), mStart, mEnd);
    assert.equal(r2.valid, true);
    if (!r2.valid) return;
    const g2 = graftCompactedRange(sm2, r2, {
      summary: "Compacted mid",
      readFiles: [],
      modifiedFiles: [],
    });
    const b2 = sm2.getBranch();
    const traces = b2
      .filter((e): e is Extract<typeof e, { type: "custom" }> => e.type === "custom" && e.customType === "plugin-trace")
      .map((e) => (e.data as { seq: number }).seq);
    assert.deepEqual(traces, [1, 2, 3]);
    assert.ok(g2.idMap.get(mCustom1) && g2.idMap.get(mCustom2));

    // Stale unreferenced anchor was skipped; fold-protected anchor was preserved & remapped
    const clonedAnchors = b2.filter(
      (e) => e.type === "custom" && e.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
    );
    assert.equal(clonedAnchors.length, 1);
    assert.equal(clonedAnchors[0]!.id, g2.idMap.get(protectedAnchor));

    // 3. snapRangeBoundaries clamps tool-span leftward expansion to firstKeptIdx (never crosses left), while allowing prefix_compaction starting AT firstKeptIdx
    const sm3 = SessionManager.inMemory("/project");
    sm3.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    const preCompCall = sm3.appendMessage(
      makeAssistantToolCall("Old call", "tc_cross", "read", { path: "x.ts" }),
    );
    const firstKeptRes = sm3.appendMessage({
      role: "toolResult",
      toolCallId: "tc_cross",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: Date.now(),
    });
    const midKept = sm3.appendMessage({ role: "user", content: "After firstKept", timestamp: Date.now() });
    const comp = sm3.appendCompaction("Old compaction", firstKeptRes, 1000);
    const postU = sm3.appendMessage({ role: "user", content: "Post", timestamp: Date.now() });
    const postA = sm3.appendMessage(makeAssistantText("Post ack"));

    // Selecting midKept..postU straddles comp -> snaps to firstKeptRes..postU, and tool span [preCompCall..firstKeptRes] MUST NOT expand left of firstKeptIdx!
    const crossTool = resolveSnappedRange(sm3.getBranch(), midKept, postU);
    assert.equal(crossTool.valid, true);
    if (crossTool.valid) {
      assert.equal(crossTool.graftKind, "prefix_compaction");
      assert.equal(crossTool.startEntryId, firstKeptRes);
      assert.equal(crossTool.endEntryId, postU);
      assert.equal(crossTool.clampedToCompactionBoundary, true);
      assert.match(crossTool.notice ?? "", /Auto-aligned range start to latest compaction boundary/);
      assert.equal(crossTool.rangeEntryIds.has(preCompCall), false);
    }
    void comp;

    // Whereas selecting postU..postA (without crossing tool call before firstKeptIdx) is valid and unclamped
    const validPost = resolveSnappedRange(sm3.getBranch(), postU, postA);
    assert.equal(validPost.valid, true);
    if (validPost.valid) {
      assert.equal(validPost.clampedToCompactionBoundary, undefined);
      assert.equal(validPost.notice, undefined);
    }

    // Cross-boundary selection (start < firstKeptIdx && end >= firstKeptIdx) auto-clamps to firstKeptIdx
    const sm4 = SessionManager.inMemory("/project");
    sm4.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    const oldOutU = sm4.appendMessage({ role: "user", content: "Old compacted out", timestamp: Date.now() });
    const oldOutA = sm4.appendMessage(makeAssistantText("Old compacted out reply"));
    const keptU = sm4.appendMessage({ role: "user", content: "First kept", timestamp: Date.now() });
    const keptA = sm4.appendMessage(makeAssistantText("Kept ack"));
    const comp4 = sm4.appendCompaction("Comp", keptU, 1000);
    const endU = sm4.appendMessage({ role: "user", content: "Later", timestamp: Date.now() });

    // 4a. Prefix compaction straddling comp4 from oldOutU..endU clamps to keptU..endU
    const clampedPrefix = resolveSnappedRange(sm4.getBranch(), oldOutU, endU);
    assert.equal(clampedPrefix.valid, true);
    if (clampedPrefix.valid) {
      assert.equal(clampedPrefix.graftKind, "prefix_compaction");
      assert.equal(clampedPrefix.startEntryId, keptU);
      assert.equal(clampedPrefix.endEntryId, endU);
      assert.equal(clampedPrefix.snapped, true);
      assert.equal(clampedPrefix.clampedToCompactionBoundary, true);
      assert.match(clampedPrefix.notice ?? "", /Auto-aligned range start to latest compaction boundary/);
      assert.equal(clampedPrefix.rangeEntryIds.has(oldOutU), false);
    }

    // 4b. Branch summary starting before firstKeptIdx and ending before comp4 clamps to keptU..keptA
    const clampedBranch = resolveSnappedRange(sm4.getBranch(), oldOutU, keptA);
    assert.equal(clampedBranch.valid, true);
    if (clampedBranch.valid) {
      assert.equal(clampedBranch.graftKind, "branch_summary");
      assert.equal(clampedBranch.startEntryId, keptU);
      assert.equal(clampedBranch.endEntryId, keptA);
      assert.equal(clampedBranch.snapped, true);
      assert.equal(clampedBranch.clampedToCompactionBoundary, true);
      assert.match(clampedBranch.notice ?? "", /Auto-aligned range start to latest compaction boundary/);
    }

    // 4c. Entire range strictly before firstKeptIdx returns invalid with Prune guidance
    const allBefore = resolveSnappedRange(sm4.getBranch(), oldOutU, oldOutA);
    assert.equal(allBefore.valid, false);
    if (!allBefore.valid) {
      assert.match(allBefore.reason, /compaction boundary/i);
      assert.match(allBefore.reason, /Prune/i);
    }

    // 4d. Selecting comp4..endU directly starts cleanly at keptU without needing clamping notice
    const prefixOk = resolveSnappedRange(sm4.getBranch(), comp4, endU);
    assert.equal(prefixOk.valid, true);
    if (prefixOk.valid) {
      assert.equal(prefixOk.graftKind, "prefix_compaction");
      assert.equal(prefixOk.startEntryId, keptU);
      assert.equal(prefixOk.clampedToCompactionBoundary, undefined);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
