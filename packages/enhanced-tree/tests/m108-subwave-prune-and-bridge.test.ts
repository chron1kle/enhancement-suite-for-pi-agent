import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  pruneSessionEntries,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
} from "../src/prune.ts";
import {
  BRIDGE_ACTIVITY_SYMBOL,
  readLinkedBridgeActivity,
} from "../src/pseudo-compact.ts";

function makeUsage(totalTokens = 100): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeUser(text: string, ts = Date.now()): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function makeAssistantText(text: string, ts = Date.now()): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: ts,
  };
}

test("M10.8 Track 2b: readLinkedBridgeActivity weakly exposes getBridgeActivityCapabilities and getManagedNodeSnapshot", () => {
  const original = (globalThis as any)[BRIDGE_ACTIVITY_SYMBOL];
  try {
    (globalThis as any)[BRIDGE_ACTIVITY_SYMBOL] = {
      hasNonIdleOnlineWorkers: () => false,
      getBridgeActivityCapabilities: () => ({
        subwaveArchive: true,
        managedNodeSnapshot: true,
        selfPruneEligibility: true,
      }),
      getManagedNodeSnapshot: (worker?: string) => ({
        worker: worker ?? "worker-1",
        canSpawn: true,
        pendingIdle: true,
        settledSubtasks: [
          {
            taskId: "T-SUB1",
            worker: "worker-1",
            status: "completed",
            isTerminal: true,
          },
        ],
      }),
    };

    const linked = readLinkedBridgeActivity();
    assert.equal(linked.hasNonIdleOnlineWorkers(), false);
    assert.deepEqual(linked.getBridgeActivityCapabilities?.(), {
      subwaveArchive: true,
      managedNodeSnapshot: true,
      selfPruneEligibility: true,
    });
    const snapshot = linked.getManagedNodeSnapshot?.("worker-custom");
    assert.equal(snapshot?.worker, "worker-custom");
    assert.equal(snapshot?.pendingIdle, true);
    assert.equal(snapshot?.settledSubtasks[0]?.taskId, "T-SUB1");
  } finally {
    (globalThis as any)[BRIDGE_ACTIVITY_SYMBOL] = original;
  }
});

test("M10.8 Track 2b: prune.ts physically bakes subwave archive cards (version: 2 non-empty ranges, task-archive: label)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subwave-prune-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const e1Id = sm.appendMessage(makeUser("[TASK-PROMPT] Parent Task"));
    const e2Id = sm.appendMessage(makeAssistantText("Launching subwave"));
    const e3Id = sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-SUB1"));

    // Append a subwave task-archive fold entry (version: 2, non-empty ranges, not stubOnly)
    const foldData = {
      version: 2,
      batchId: "fold-subwave-1",
      createdAt: new Date().toISOString(),
      induction: "Structured task archive: T-SUB1",
      ranges: [
        {
          startId: e2Id,
          endId: e3Id,
          originalEntryCount: 2,
          originalTokens: 40,
          summaryTokens: 10,
          summary: "[Structured Task Archive Card]\ntaskId: T-SUB1 | status: completed\nartifacts:\n- /out/result.txt",
          label: "task-archive:T-SUB1",
        },
      ],
    };
    sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData);

    const e4Id = sm.appendMessage(makeAssistantText("Next active step"));

    const sessionFile = sm.getSessionFile()!;
    const parsed = parseSessionEntries(readFileSync(sessionFile, "utf8"));

    const result = pruneSessionEntries(parsed, {
      bakeFolds: true,
      currentLeafId: e4Id,
    });

    // e2 and e3 should be physically stripped and replaced by the baked fold card
    const bakedEntries = result.entries;
    const bakedIds = bakedEntries.map((e) => e.id);
    assert.ok(bakedIds.includes(e1Id), "Parent prompt preserved");
    assert.ok(!bakedIds.includes(e2Id), "Archived assistant stripped");
    assert.ok(!bakedIds.includes(e3Id), "Archived settlement wake-up stripped");
    assert.ok(bakedIds.includes(e4Id), "Trailing active turn preserved");

    const bakedFoldMessage = bakedEntries.find((e) => {
      if (e.type !== "message") return false;
      const msg = e.message as any;
      const text = typeof msg.content === "string" ? msg.content : msg.content?.[0]?.text;
      return typeof text === "string" && text.includes("[Compacted Context Block:") && text.includes("task-archive:T-SUB1");
    });
    assert.ok(bakedFoldMessage, "Baked fold message must be present");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
