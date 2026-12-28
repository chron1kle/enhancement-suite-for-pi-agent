import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  extractAndStripInteractionSummary,
  getBranchMemoryPaths,
  isCompanionInitialized,
  isStage2CompactionArmedInMessages,
  MAX_GET_OUTPUT_CHARS,
  readInteractionDetail,
  readMemoryIndex,
  stripInteractionSummaryForDisplay,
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

describe("Offline MEMORY, <interaction_summary> gating/stripping, and memory_query", () => {
  it("extracts objective interaction skeletons on agent_settled and skips metadata-only turns", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });

      // Metadata-only entries must be skipped
      sm.appendModelChange("anthropic", "claude-sonnet-4-5");
      await harness.emitEvent("agent_settled", { aborted: false });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);
      assert.equal(readMemoryIndex(paths).interactions.length, 0);

      // Substantive turn with tool calls + filesTouched
      const u1 = sm.appendMessage(makeUser("Read src/app.ts and update src/config.ts"));
      sm.appendMessage(
        makeAssistantToolCalls(
          [
            { id: "t1", name: "read", arguments: { path: "src/app.ts" } },
            { id: "t2", name: "edit", arguments: { path: "src/config.ts" } },
          ],
          "Let me inspect and edit those files.",
        ),
      );
      sm.appendMessage(makeToolResult("t1", "read", "file contents"));
      sm.appendMessage(makeToolResult("t2", "edit", "updated"));
      const a2 = sm.appendMessage(makeAssistantText("Finished updating src/config.ts cleanly."));
      await harness.emitEvent("agent_settled", { aborted: false });

      const index = readMemoryIndex(paths);
      assert.equal(index.interactions.length, 1);
      const rec = index.interactions[0]!;
      assert.equal(rec.interactionId, "int-0001");
      assert.equal(rec.endEntryId, a2);
      assert.ok(rec.entryIds.includes(u1));
      assert.ok(rec.entryIds.includes(a2));
      assert.deepEqual(rec.toolsUsed, ["read", "edit"]);
      assert.deepEqual(rec.filesTouched, ["src/app.ts", "src/config.ts"]);
      assert.equal(rec.summaryStatus, "pending");

      const detail = readInteractionDetail(paths, "int-0001")!;
      assert.equal(detail.assistantPreview, "Finished updating src/config.ts cleanly.");
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("defers Turn 1 settlement across agent_end continuations until agent_settled fires once", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      assert.equal(harness.handlers.has("agent_end"), false);

      await harness.emitEvent("session_start", { reason: "startup" });

      // Simulate AgentSession Turn 1: agent_end fires BEFORE post-run compaction/continuation & agent_settled
      const u1 = sm.appendMessage(makeUser("Turn 1 long prompt"));
      const a1 = sm.appendMessage(makeAssistantText("Initial chunk before overflow continuation"));
      await harness.emitEvent("agent_end", {
        messages: [makeUser("Turn 1 long prompt"), makeAssistantText("Initial chunk before overflow continuation")],
      });

      // Must NOT settle or even initialize companion directory prematurely on agent_end
      assert.equal(isCompanionInitialized(paths.companionDir), false);
      assert.equal(readMemoryIndex(paths).interactions.length, 0);

      // Simulate post-agent_end continuation (e.g. _handlePostAgentRun / agent_before_settle)
      const aCont = sm.appendMessage(makeAssistantText("Final settled continuation answer"));
      await harness.emitEvent("agent_end", {
        messages: [makeAssistantText("Final settled continuation answer")],
      });
      assert.equal(isCompanionInitialized(paths.companionDir), false);

      // True settlement fires once -> records a single int-0001 covering u1..aCont
      await harness.emitEvent("agent_settled", { aborted: false });
      const indexAfterFirst = readMemoryIndex(paths);
      assert.equal(indexAfterFirst.interactions.length, 1);
      assert.equal(indexAfterFirst.interactions[0]!.interactionId, "int-0001");
      assert.equal(indexAfterFirst.interactions[0]!.startEntryId, u1);
      assert.equal(indexAfterFirst.interactions[0]!.endEntryId, aCont);
      assert.deepEqual(indexAfterFirst.interactions[0]!.entryIds, [u1, a1, aCont]);

      // Idempotent if agent_settled fires without new entries
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions.length, 1);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("strips <interaction_summary> during streaming with zero flicker and handles partial opening tags", () => {
    assert.equal(
      stripInteractionSummaryForDisplay("Normal chunk ", true),
      "Normal chunk ",
    );
    assert.equal(
      stripInteractionSummaryForDisplay("x < 5 and <div", true),
      "x < 5 and <div",
    );
    assert.equal(
      stripInteractionSummaryForDisplay("Final answer.\n\n<", true),
      "Final answer.",
    );
    assert.equal(
      stripInteractionSummaryForDisplay("Final answer.\n\n<interaction_s", true),
      "Final answer.",
    );
    assert.equal(
      stripInteractionSummaryForDisplay('Final answer.\n\n<interaction_summary id="int-0001"', true),
      "Final answer.",
    );
    assert.equal(
      stripInteractionSummaryForDisplay(
        'Final answer.\n\n<interaction_summary id="int-0001">Writing summary...',
        true,
      ),
      "Final answer.",
    );
    assert.equal(
      stripInteractionSummaryForDisplay(
        'Final answer.\n\n<interaction_summary id="int-0001">Full summary</interaction_summary>',
        false,
      ),
      "Final answer.",
    );
  });

  it("extracts and strips <interaction_summary> in message_end across plain, mixed toolCall, and tag-only edge cases", async () => {
    // 1. Plain text + tag
    const msg1 = makeAssistantText(
      'Implemented feature X.\n\n<interaction_summary id="int-0001">Implemented feature X in src/x.ts.</interaction_summary>',
    );
    const res1 = extractAndStripInteractionSummary(msg1);
    assert.equal(res1.stripped, true);
    assert.equal(res1.extracted?.interactionId, "int-0001");
    assert.equal(res1.extracted?.summary, "Implemented feature X in src/x.ts.");
    assert.deepEqual((res1.cleanedMessage as AssistantMessage).content, [
      { type: "text", text: "Implemented feature X." },
    ]);

    // 2. Mixed thinking + tag-only text + toolCall -> empty text block dropped, thinking & toolCall preserved
    const msg2: AssistantMessage = {
      ...makeAssistantText(""),
      content: [
        { type: "thinking", thinking: "Reasoning..." },
        { type: "text", text: '<interaction_summary id="int-0001">Summary only block.</interaction_summary>' },
        { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
      ],
    };
    const res2 = extractAndStripInteractionSummary(msg2);
    assert.equal(res2.stripped, true);
    assert.equal((res2.cleanedMessage as AssistantMessage).content.length, 2);
    assert.equal((res2.cleanedMessage as AssistantMessage).content[0]!.type, "thinking");
    assert.equal((res2.cleanedMessage as AssistantMessage).content[1]!.type, "toolCall");

    // 3. Tag-only assistant message -> never returns content: []
    const msg3 = makeAssistantText(
      '<interaction_summary id="int-0001">Only tag was output.</interaction_summary>',
    );
    const res3 = extractAndStripInteractionSummary(msg3);
    assert.equal(res3.stripped, true);
    assert.equal(res3.extracted?.summary, "Only tag was output.");
    assert.deepEqual((res3.cleanedMessage as AssistantMessage).content, [
      { type: "text", text: " " },
    ]);
  });

  it("gates summary solicitation against Stage 2 [Session Tree Outline], clears after extraction, and marks skipped after 2 misses", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Stage 2 [Session Tree Outline] must suppress summary prompt without consuming attempts,
      // while splicing single-line empty [Branch Handbook] before Outline
      const outlineCtx = await harness.runContext([
        makeUser("Compact"),
        makeUser("[Session Tree Outline]\nEntries..."),
      ]);
      assert.ok(outlineCtx.returned);
      assert.equal(outlineCtx.messages.length, 3);
      assert.match(getMessageText(outlineCtx.messages[1]!), /\[Branch Handbook\]/);
      assert.match(getMessageText(outlineCtx.messages[2]!), /\[Session Tree Outline\]/);
      const combinedText = outlineCtx.messages.map((m) => getMessageText(m)).join("\n");
      assert.doesNotMatch(combinedText, /<interaction_summary/);
      assert.doesNotMatch(combinedText, /\[Offline Memory Summary Request\]/);

      // Turn 2 Call 1 -> prompts for int-0001
      const ctx1 = await harness.runContext([makeUser("Turn 2")]);
      assert.ok(ctx1.returned);
      assert.match(getMessageText(ctx1.messages[ctx1.messages.length - 1]!), /id="int-0001"/);

      // Model answers with tag in message_end -> saved & cleared so Call 2 does NOT ask again
      const cleaned = (await harness.emitMessageEnd(
        makeAssistantText('Working on Turn 2.\n<interaction_summary id="int-0001">Turn 1 completed foo.</interaction_summary>'),
      )) as AssistantMessage;
      assert.equal(getMessageText(cleaned), "Working on Turn 2.");
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "complete");
      assert.equal(readInteractionDetail(paths, "int-0001")!.summary, "Turn 1 completed foo.");

      const ctx2After = await harness.runContext([makeUser("Turn 2"), cleaned]);
      assert.ok(ctx2After.returned);
      const ctx2AfterTail = getMessageText(ctx2After.messages[ctx2After.messages.length - 1]!);
      assert.match(ctx2AfterTail, /\[Branch Handbook\]/);
      assert.doesNotMatch(ctx2AfterTail, /<interaction_summary/);
      assert.doesNotMatch(ctx2AfterTail, /\[Offline Memory Summary Request\]/);

      // Now test 2-attempt miss cap on Turn 2 -> int-0002
      sm.appendMessage(makeUser("Turn 2"));
      sm.appendMessage(cleaned);
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions[1]!.interactionId, "int-0002");

      // Attempt 1 (missed)
      const miss1 = await harness.runContext([makeUser("Turn 3")]);
      assert.match(getMessageText(miss1.messages[miss1.messages.length - 1]!), /id="int-0002"/);
      await harness.emitMessageEnd(makeAssistantText("No tag attempt 1"));
      assert.equal(readMemoryIndex(paths).interactions[1]!.summaryStatus, "pending");

      // Attempt 2 (missed) -> marks skipped
      const miss2 = await harness.runContext([makeUser("Turn 3")]);
      assert.match(getMessageText(miss2.messages[miss2.messages.length - 1]!), /id="int-0002"/);
      await harness.emitMessageEnd(makeAssistantText("No tag attempt 2"));
      assert.equal(readMemoryIndex(paths).interactions[1]!.summaryStatus, "skipped");

      // Attempt 3 -> never loops (only empty [Branch Handbook] mounted, no summary request)
      const miss3 = await harness.runContext([makeUser("Turn 3")]);
      assert.ok(miss3.returned);
      const miss3Tail = getMessageText(miss3.messages[miss3.messages.length - 1]!);
      assert.match(miss3Tail, /\[Branch Handbook\]/);
      assert.doesNotMatch(miss3Tail, /<interaction_summary/);
      assert.doesNotMatch(miss3Tail, /\[Offline Memory Summary Request\]/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("supports two-step memory_query (index/range/search/get) including physical prune coordinate backtracking and 12k char cap", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;

      const turnIds: Array<{ u: string; a: string }> = [];
      for (let i = 1; i <= 7; i++) {
        const u = sm.appendMessage(makeUser(`Task ${i}: inspect module-${i}.ts`));
        sm.appendMessage(
          makeAssistantToolCalls(
            [{ id: `tc-${i}`, name: "read", arguments: { path: `src/module-${i}.ts` } }],
            "Reading...",
          ),
        );
        sm.appendMessage(makeToolResult(`tc-${i}`, "read", `content ${i}`));
        const a = sm.appendMessage(makeAssistantText(`Done task ${i} ` + "x".repeat(3200)));
        turnIds.push({ u, a });
        await harness.emitEvent("agent_settled", { aborted: false });
      }

      // 1. index
      const idxRes = await harness.callTool("memory_query", { action: "index", limit: 4 });
      assert.deepEqual(idxRes.details.matchedIds, ["int-0004", "int-0005", "int-0006", "int-0007"]);

      // 2. search
      const searchRes = await harness.callTool("memory_query", {
        action: "search",
        query: "MODULE-3.TS",
      });
      assert.deepEqual(searchRes.details.matchedIds, ["int-0003"]);

      // 3. Physical prune simulation (--bake-folds removes original nodes from JSONL)
      const bakedJsonl = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "sess-baked",
          timestamp: new Date().toISOString(),
          cwd: tmp,
        }),
        JSON.stringify({
          type: "message",
          id: "baked-1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: makeUser(
            `[Compacted Context Block: ${turnIds[1]!.u}..${turnIds[4]!.a} | 4 turns folded]\nSummary of tasks 2..5.`,
          ),
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, bakedJsonl, "utf8");
      const bakedSm = SessionManager.open(sessionFile, sessionDir);
      harness.setSessionManager(bakedSm);

      // Even though original nodes are gone from bakedSm.getBranch(), range still recovers int-0002..int-0005!
      const rangeRes = await harness.callTool("memory_query", {
        action: "range",
        startId: turnIds[1]!.u,
        endId: turnIds[4]!.a,
      });
      assert.deepEqual(rangeRes.details.matchedIds, [
        "int-0002",
        "int-0003",
        "int-0004",
        "int-0005",
      ]);

      // 4. get enforces max 5 IDs and <= 12,000 char hard output limit
      const getRes = await harness.callTool("memory_query", {
        action: "get",
        interactionIds: [
          "int-0001",
          "int-0002",
          "int-0003",
          "int-0004",
          "int-0005",
          "int-0006",
          "int-0007",
        ],
      });
      assert.equal(getRes.details.matchedIds.length, 5);
      assert.match(getRes.content[0].text, /capped at max 5/);
      assert.ok(getRes.content[0].text.length <= MAX_GET_OUTPUT_CHARS);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("detects Stage 2 compaction arming from current-turn toolResults before [Session Tree Outline] is appended and preserves promptAttempts", async () => {
    const tmp = makeTempDir();
    try {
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
      const retryableErr = {
        ...makeToolResult("cc-1", "compact_commit", "Validation error; retry remaining", true),
        details: { disarmed: false },
      };
      const disarmedByDetails = {
        ...makeToolResult("cc-1", "compact_commit", "Max retries exceeded", true),
        details: { disarmed: true },
      };
      const disarmedByText = makeToolResult(
        "cc-1",
        "compact_commit",
        "Compaction automatically disarmed after validation failures.",
        true,
      );
      const commitOk = makeToolResult("cc-1", "compact_commit", "Compaction committed", false);
      const commitCancel = {
        ...makeToolResult("cc-1", "compact_commit", "Compaction cancelled", false),
        details: { cancelled: true },
      };
      const snapshotTail = makeUser("[Delegation Control Snapshot]\nrole: main");
      const customTail = {
        role: "custom" as const,
        customType: "runtime-status",
        content: "[Working Memory]\nitems",
        display: false,
        timestamp: Date.now(),
      };

      // Direct detector checks
      assert.equal(
        isStage2CompactionArmedInMessages([makeUser("Compact"), prepareCall, prepareOk]),
        true,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          snapshotTail,
          customTail,
        ]),
        true,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          retryableErr,
          snapshotTail,
        ]),
        true,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          { ...makeToolResult("cp-1", "compact_prepare", "Refused", true), details: { armed: false } },
        ]),
        false,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          commitOk,
        ]),
        false,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          commitCancel,
        ]),
        false,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          disarmedByDetails,
        ]),
        false,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          commitCall,
          disarmedByText,
        ]),
        false,
      );
      assert.equal(
        isStage2CompactionArmedInMessages([
          makeUser("Compact"),
          prepareCall,
          prepareOk,
          makeUser("New regular user turn"),
          snapshotTail,
        ]),
        false,
      );

      // End-to-end context hook gating when branch-memory runs BEFORE self-compaction
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 complete"));
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      // 1. compact_prepare armed + trailing [Delegation Control Snapshot] (no Outline yet)
      //    -> suppresses <interaction_summary> while still mounting [Branch Handbook]
      const armedCtx = await harness.runContext([
        makeUser("Turn 2"),
        prepareCall,
        prepareOk,
        snapshotTail,
      ]);
      assert.ok(armedCtx.returned);
      const armedText = armedCtx.messages.map((m) => getMessageText(m)).join("\n");
      assert.match(armedText, /\[Branch Handbook\]/);
      assert.doesNotMatch(armedText, /<interaction_summary/);
      assert.doesNotMatch(armedText, /\[Offline Memory Summary Request\]/);

      // 2. compact_commit retryable error (disarmed: false) -> continues suppressing without consuming attempts
      const retryCtx = await harness.runContext([
        makeUser("Turn 2"),
        prepareCall,
        prepareOk,
        commitCall,
        retryableErr,
        snapshotTail,
      ]);
      assert.ok(retryCtx.returned);
      const retryText = retryCtx.messages.map((m) => getMessageText(m)).join("\n");
      assert.doesNotMatch(retryText, /<interaction_summary/);
      assert.doesNotMatch(retryText, /\[Offline Memory Summary Request\]/);

      // 3a. After compact_commit disarmed/succeeded, next context turn resumes prompting with full 2 attempts!
      const disarmedCtx = await harness.runContext([
        makeUser("Turn 2"),
        prepareCall,
        prepareOk,
        commitCall,
        disarmedByDetails,
      ]);
      assert.ok(disarmedCtx.returned);
      assert.match(
        getMessageText(disarmedCtx.messages[disarmedCtx.messages.length - 1]!),
        /id="int-0001"/,
      );
      await harness.emitMessageEnd(makeAssistantText("Missed attempt 1"));
      // Still pending (proving Stage 2 did not consume any attempt!)
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      // 3b. New real user turn after an unclosed historical compact_prepare also resumes normally (attempt 2 -> skipped if missed)
      const newUserTurnCtx = await harness.runContext([
        makeUser("Old turn"),
        prepareCall,
        prepareOk,
        makeUser("Turn 3 normal prompt"),
      ]);
      assert.ok(newUserTurnCtx.returned);
      assert.match(
        getMessageText(newUserTurnCtx.messages[newUserTurnCtx.messages.length - 1]!),
        /id="int-0001"/,
      );
      await harness.emitMessageEnd(makeAssistantText("Missed attempt 2"));
      assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "skipped");
    } finally {
      cleanTempDir(tmp);
    }
  });
});
