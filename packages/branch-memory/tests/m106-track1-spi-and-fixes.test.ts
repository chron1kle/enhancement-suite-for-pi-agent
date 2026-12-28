import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  applyHandbookUpdate,
  BRANCH_MEMORY_SPI_SYMBOL,
  cloneCompanionForFork,
  COMPANION_GIT_TIMEOUT_MS,
  getBranchMemoryPaths,
  getMountedBranchMemorySpi,
  HandbookCache,
  isCompanionInitialized,
  normalizePathKey,
  readInteractionDetail,
  readMemoryIndex,
  resolveInteractionRangeIds,
} from "../src/index.ts";
import { createHandbookEditorOverlay } from "../src/handbook-editor-overlay.ts";
import { isSessionWritable, SESSION_LEASE_REGISTRY_SYMBOL } from "../src/session-lease-guard.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  createIdentityTheme,
  makeAssistantText,
  makeAssistantToolCalls,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

const tempDirs: string[] = [];
function makeTestDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function makeSessionPaths(dir: string, name = "active.jsonl"): {
  sessionDir: string;
  sessionFile: string;
  sm: SessionManager;
} {
  const sessionDir = join(dir, "sessions");
  const sessionFile = join(sessionDir, name);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(sessionFile, "");
  const sm = SessionManager.open(sessionFile, sessionDir);
  return { sessionDir, sessionFile, sm };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
  Reflect.deleteProperty(globalThis, BRANCH_MEMORY_SPI_SYMBOL);
  while (tempDirs.length > 0) {
    cleanTempDir(tempDirs.pop()!);
  }
});

describe("M10.6: branch-memory SPI, P0 path guard and runtime blind-spot fixes", () => {
  it("resolveInteractionRangeIds reverse-looks-up a contiguous offline interaction range", () => {
    const index: any = {
      version: 1,
      nextSeq: 4,
      interactions: [
        { interactionId: "int-0001", startEntryId: "e1", endEntryId: "e2", entryIds: ["e1", "e2"], createdAt: "t", userIntent: "a", toolsUsed: [], filesTouched: [], summaryStatus: "complete" },
        { interactionId: "int-0002", startEntryId: "e3", endEntryId: "e4", entryIds: ["e3", "e4"], createdAt: "t", userIntent: "b", toolsUsed: [], filesTouched: [], summaryStatus: "pending" },
        { interactionId: "int-0003", startEntryId: "e5", endEntryId: "e6", entryIds: ["e5", "e6"], createdAt: "t", userIntent: "c", toolsUsed: [], filesTouched: [], summaryStatus: "pending" },
      ],
    };
    const range = resolveInteractionRangeIds(index, { startEntryId: "e1", endEntryId: "e4", entryIds: ["e1", "e2", "e3", "e4"] });
    assert.deepEqual(range.interactionIds, ["int-0001", "int-0002"]);
    assert.equal(range.startInteractionId, "int-0001");
    assert.equal(range.endInteractionId, "int-0002");
    assert.deepEqual(resolveInteractionRangeIds(index, { startEntryId: "missing", endEntryId: "missing" }), { interactionIds: [] });
  });

  it("mounts read-only SPI on session_start, resolves live offline memory, and cleans up on session_shutdown", async () => {
    const dir = makeTestDir("pi-bm-spi-");
    const { sessionFile, sm } = makeSessionPaths(dir);
    const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    await harness.emitEvent("session_start", { reason: "new" });
    assert.ok(getMountedBranchMemorySpi(), "SPI should be mounted after session_start");

    const u1 = sm.appendMessage(makeUser("Turn 1 intent"));
    const a1 = sm.appendMessage(makeAssistantText("Turn 1 reply"));
    await harness.emitEvent("agent_settled", { aborted: false });
    const u2 = sm.appendMessage(makeUser("Turn 2 intent"));
    const a2 = sm.appendMessage(makeAssistantText("Turn 2 reply"));
    await harness.emitEvent("agent_settled", { aborted: false });

    const paths = getBranchMemoryPaths(sessionFile);
    assert.equal(readMemoryIndex(paths).interactions.length, 2);

    const spi = getMountedBranchMemorySpi()!;
    const result = spi.resolveInteractionRange({ startEntryId: u1, endEntryId: a2, entryIds: [u1, a1, u2, a2] });
    assert.deepEqual(result.interactionIds, ["int-0001", "int-0002"]);
    assert.equal(result.startInteractionId, "int-0001");
    assert.equal(result.endInteractionId, "int-0002");
    assert.equal(result.count, 2);

    const single = spi.resolveInteractionRange({ startEntryId: a1, endEntryId: a1 });
    assert.deepEqual(single.interactionIds, ["int-0001"]);

    await harness.emitEvent("session_shutdown", {});
    assert.equal(getMountedBranchMemorySpi(), undefined);
    assert.equal((globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL], undefined);
  });

  it("P0: blocks same-directory companion clone without deleting the source companion repo", async () => {
    const dir = makeTestDir("pi-bm-clone-");
    const { sessionFile, sm } = makeSessionPaths(dir);
    const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    await harness.emitEvent("session_start", { reason: "new" });
    sm.appendMessage(makeUser("intent"));
    sm.appendMessage(makeAssistantText("reply"));
    await harness.emitEvent("agent_settled", { aborted: false });

    const paths = getBranchMemoryPaths(sessionFile);
    assert.equal(isCompanionInitialized(paths.companionDir), true);
    const handbookPath = paths.handbookPath;
    assert.equal(existsSync(handbookPath), true);

    const tail = paths.companionDir.split(/[\\/]/).filter(Boolean).pop()!;
    const aliasPaths = {
      ...paths,
      companionDir: join(paths.companionDir, ".", "..", tail),
    };
    assert.equal(normalizePathKey(aliasPaths.companionDir), normalizePathKey(paths.companionDir));

    const outcome = cloneCompanionForFork(paths, aliasPaths, []);
    assert.equal(outcome.inherited, false);
    assert.equal(existsSync(handbookPath), true, "source companion repo must survive");
    assert.equal(isCompanionInitialized(paths.companionDir), true);

    const sameSession = cloneCompanionForFork(paths, { ...paths }, []);
    assert.equal(sameSession.inherited, false);
    assert.equal(existsSync(handbookPath), true);
    assert.ok(COMPANION_GIT_TIMEOUT_MS > 0);
  });

  it("allows handbook_update read in read-only secondary mode and flags empty-SHA outcomes as errors", async () => {
    const dir = makeTestDir("pi-bm-ro-");
    const { sessionFile, sm } = makeSessionPaths(dir);
    const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    await harness.emitEvent("session_start", { reason: "new" });
    sm.appendMessage(makeUser("intent"));
    sm.appendMessage(makeAssistantText("reply"));
    await harness.emitEvent("agent_settled", { aborted: false });
    const paths = getBranchMemoryPaths(sessionFile);

    (globalThis as any)[SESSION_LEASE_REGISTRY_SYMBOL] = {
      isSessionWritable: () => false,
      getLeaseState: () => ({ role: "secondary", ownerPid: 1234, reason: "read-only" }),
    };
    try {
      const readOutcome = await harness.callTool("handbook_update", { action: "read" });
      assert.notEqual(readOutcome.isError, true);
      assert.match(readOutcome.content[0].text, /HANDBOOK\.md/);
      const writeOutcome = await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "blocked",
      });
      assert.equal(writeOutcome.isError, true);
      assert.match(writeOutcome.content[0].text, /Read-Only Secondary Mode/);
    } finally {
      Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    }

    // Writable at prepare time, unwritable at write time: empty SHA must be isError: true.
    let calls = 0;
    (globalThis as any)[SESSION_LEASE_REGISTRY_SYMBOL] = {
      isSessionWritable: () => {
        calls++;
        return calls <= 2;
      },
      getLeaseState: () => ({ role: "secondary", ownerPid: 1234 }),
    };
    try {
      const outcome = applyHandbookUpdate(
        paths,
        { action: "append_item", section: "Exploration Trail", content: "race" },
        null,
        new HandbookCache(),
      );
      assert.equal(outcome.ok, false);
      assert.equal(outcome.isError, true);
    } finally {
      Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    }
  });

  it("does not mark an interaction skipped on intermediate tool-calling assistant steps", async () => {
    const dir = makeTestDir("pi-bm-msgend-");
    const { sessionFile, sm } = makeSessionPaths(dir);
    const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    await harness.emitEvent("session_start", { reason: "new" });
    sm.appendMessage(makeUser("Turn 1 intent"));
    sm.appendMessage(makeAssistantText("Turn 1 reply"));
    await harness.emitEvent("agent_settled", { aborted: false });
    const paths = getBranchMemoryPaths(sessionFile);
    assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

    // Attempt 1: prompt, then miss.
    await harness.runContext([makeUser("Turn 2")]);
    await harness.emitMessageEnd(makeAssistantText("No summary attempt 1"));
    assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

    // Attempt 2: prompt, then an intermediate tool-calling assistant step must NOT mark skipped.
    await harness.runContext([makeUser("Turn 2")]);
    await harness.emitMessageEnd(
      makeAssistantToolCalls([{ id: "call-1", name: "read", arguments: { path: "/tmp/a" } }], "Working"),
    );
    assert.equal(
      readMemoryIndex(paths).interactions[0]!.summaryStatus,
      "pending",
      "tool-calling assistant step must not skip the pending interaction",
    );

    // The final non-tool assistant message exhausts the attempts and marks skipped.
    await harness.emitMessageEnd(makeAssistantText("No summary attempt 2"));
    assert.equal(readMemoryIndex(paths).interactions[0]!.summaryStatus, "skipped");
    assert.ok(readInteractionDetail(paths, "int-0001"));
  });

  it("supports /handbook help/--help/-h in normal and read-only modes", async () => {
    const harness = createBranchMemoryHarness({ resetBridge: true });
    for (const flag of ["help", "--help", "-h"]) {
      harness.notifications.length = 0;
      await harness.runCommand("handbook", flag);
      const msg = harness.notifications.at(-1)!.message;
      assert.match(msg, /Branch Handbook & Offline Memory \(\/handbook\)/);
      assert.match(msg, /Syntax: \/handbook/);
      assert.doesNotMatch(msg, /Unknown \/handbook subcommand/);
    }
    (globalThis as any)[SESSION_LEASE_REGISTRY_SYMBOL] = {
      isSessionWritable: () => false,
      getLeaseState: () => ({ role: "secondary", ownerPid: 1 }),
    };
    try {
      harness.notifications.length = 0;
      await harness.runCommand("handbook", "help");
      assert.match(harness.notifications.at(-1)!.message, /Branch Handbook & Offline Memory/);
    } finally {
      Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    }
  });

  it("HandbookEditorOverlay stays inside short terminal heights and keeps writable Focusable focused", () => {
    const makeOverlay = (rows: number) =>
      createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows, columns: 60 } } as any,
        theme: createIdentityTheme(),
        initialText: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
        maxChars: 1000,
        onSave: async () => {},
        done: () => {},
      });

    const shortOverlay = makeOverlay(8);
    shortOverlay.focused = true;
    assert.equal(shortOverlay.focused, true);
    const shortRows = shortOverlay.render(60);
    assert.ok(shortRows.length <= 8, `expected <= 8 rows, got ${shortRows.length}`);
    assert.ok(shortRows.length >= 7);
    shortOverlay.focused = false;
    assert.equal(shortOverlay.focused, false);

    const mediumRows = makeOverlay(10).render(60);
    assert.ok(mediumRows.length <= 10, `expected <= 10 rows, got ${mediumRows.length}`);
  });

  it("session lease guard fails closed when the registry throws", () => {
    (globalThis as any)[SESSION_LEASE_REGISTRY_SYMBOL] = {
      isSessionWritable: () => {
        throw new Error("lease registry failure");
      },
      getLeaseState: () => ({ role: "secondary", ownerPid: 1 }),
    };
    try {
      assert.equal(isSessionWritable("/tmp/any.jsonl"), false);
    } finally {
      Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    }
  });
});
