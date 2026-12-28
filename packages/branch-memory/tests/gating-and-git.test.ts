import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_HANDBOOK_TEMPLATE,
  getBranchMemoryPaths,
  getCompanionDir,
  getHeadCommitSha,
  isCompanionInitialized,
  readLeafMap,
  readMemoryIndex,
  runCompanionGit,
  shouldEnableBranchMemory,
} from "../src/index.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

describe("Process gating, Git isolation, session_tree rollback, fork & GC", () => {
  it("enforces pure capability process gating (independent root, enabled/light/disabled, options) with zero role env", () => {
    // 1) Independent foreground root session: no managed switches -> full mode enabled.
    assert.equal(shouldEnableBranchMemory({}), true);
    // 2) Explicit full-mode managed child switch.
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "1" }), true);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "1", PI_BRANCH_MEMORY_LIGHT_MODE: "0" }), true);
    // 3) Managed child disabled (ENABLED=0) + light-mode capability override.
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0" }), false);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" }), true);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "0" }), false);
    // 4) Explicit disable wins over every other switch.
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_DISABLED: "1" }), false);
    assert.equal(
      shouldEnableBranchMemory({
        PI_BRANCH_MEMORY_DISABLED: "1",
        PI_BRANCH_MEMORY_ENABLED: "1",
        PI_BRANCH_MEMORY_LIGHT_MODE: "1",
      }),
      false,
    );
    // 5) Option-level capability overrides when env switches are absent (env wins when present).
    assert.equal(shouldEnableBranchMemory({}, true, { enabled: false }), true);
    assert.equal(shouldEnableBranchMemory({}, false, { enabled: false }), false);
    assert.equal(shouldEnableBranchMemory({}, false, { enabled: true }), true);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0" }, false, { enabled: true }), false);

    const silentHarness = createBranchMemoryHarness({
      env: { PI_BRANCH_MEMORY_ENABLED: "0" },
    });
    assert.equal(silentHarness.tools.size, 0);
    assert.equal(silentHarness.commands.size, 0);
    assert.equal(silentHarness.handlers.size, 0);
    assert.equal(silentHarness.markdownTransformers.length, 0);

    const fullHarness = createBranchMemoryHarness({
      env: { PI_BRANCH_MEMORY_ENABLED: "1" },
    });
    assert.equal(fullHarness.tools.has("memory_query"), true);
    assert.equal(fullHarness.tools.has("handbook_update"), true);
    assert.equal(fullHarness.commands.has("handbook"), true);
    assert.equal(fullHarness.handlers.has("before_agent_start"), true);
    assert.equal(fullHarness.markdownTransformers.length, 1);
  });

  it("gracefully degrades when sessionManager has no sessionFile (--no-session) and stays lazy on empty startup", async () => {
    const tmp = makeTempDir();
    try {
      const memHarness = createBranchMemoryHarness({
        sessionManager: SessionManager.inMemory(tmp),
        resetBridge: true,
      });
      await memHarness.emitEvent("session_start", { reason: "startup" });
      memHarness.sm.appendMessage(makeUser("hello"));
      memHarness.sm.appendMessage(makeAssistantText("hi"));
      await memHarness.emitEvent("agent_settled", { aborted: false });
      const ctxRes = await memHarness.runContext([makeUser("hello")]);
      assert.equal(ctxRes.returned, undefined);
      const qRes = await memHarness.callTool("memory_query", { action: "index" });
      assert.match(qRes.content[0].text, /no persistent session file/i);
      const hRes = await memHarness.callTool("handbook_update", { action: "read" });
      assert.match(hRes.content[0].text, /no persistent session file/i);
      await memHarness.runCommand("handbook", "edit");
      await memHarness.runCommand("handbook", "path");
      assert.equal(memHarness.notifications.length, 2);

      // Persisted session stays lazy on empty startup / aborted empty settle
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const fileHarness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      await fileHarness.emitEvent("session_start", { reason: "startup" });
      await fileHarness.emitEvent("agent_settled", { aborted: true });
      const companionDir = getCompanionDir(sm.getSessionFile()!);
      assert.equal(existsSync(companionDir), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("isolates companion Git from host repository and inherited GIT_DIR/GIT_WORK_TREE env vars", async () => {
    const tmp = makeTempDir();
    const prevGitDir = process.env.GIT_DIR;
    const prevGitWorkTree = process.env.GIT_WORK_TREE;
    const prevGitIndex = process.env.GIT_INDEX_FILE;
    try {
      const hostRepo = join(tmp, "host-repo");
      mkdirSync(hostRepo, { recursive: true });
      execFileSync("git", ["init"], { cwd: hostRepo, windowsHide: true });
      execFileSync("git", ["config", "user.name", "Host User"], { cwd: hostRepo, windowsHide: true });
      execFileSync("git", ["config", "user.email", "host@local"], { cwd: hostRepo, windowsHide: true });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: hostRepo, windowsHide: true });
      writeFileSync(join(hostRepo, "README.md"), "host content\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: hostRepo, windowsHide: true });
      execFileSync("git", ["commit", "-m", "host init", "--no-verify"], { cwd: hostRepo, windowsHide: true });
      const hostHeadBefore = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: hostRepo,
        encoding: "utf8",
        windowsHide: true,
      }).trim();

      // Deliberately poison inherited git environment variables
      process.env.GIT_DIR = join(hostRepo, ".git");
      process.env.GIT_WORK_TREE = hostRepo;
      process.env.GIT_INDEX_FILE = join(hostRepo, ".git", "index");

      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(hostRepo, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });

      sm.appendMessage(makeUser("Check host git isolation"));
      sm.appendMessage(makeAssistantText("Isolated cleanly."));
      await harness.emitEvent("agent_settled", { aborted: false });

      const paths = getBranchMemoryPaths(sm.getSessionFile()!);
      assert.equal(isCompanionInitialized(paths.companionDir), true);
      assert.equal(runCompanionGit(paths.companionDir, ["config", "user.name"]), "pi-branch-memory");
      assert.equal(runCompanionGit(paths.companionDir, ["config", "user.email"]), "pi-branch-memory@local");
      assert.equal(runCompanionGit(paths.companionDir, ["config", "commit.gpgsign"]), "false");
      assert.equal(runCompanionGit(paths.companionDir, ["config", "core.autocrlf"]), "false");
      assert.equal(runCompanionGit(paths.companionDir, ["config", "core.quotepath"]), "false");
      assert.equal(runCompanionGit(paths.companionDir, ["status", "--short"]), "");

      // Host git repo must remain 100% untouched
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      delete process.env.GIT_INDEX_FILE;
      const hostStatus = execFileSync("git", ["status", "--short"], {
        cwd: hostRepo,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      const hostHeadAfter = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: hostRepo,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      assert.equal(hostStatus, "");
      assert.equal(hostHeadAfter, hostHeadBefore);
    } finally {
      if (prevGitDir !== undefined) process.env.GIT_DIR = prevGitDir;
      else delete process.env.GIT_DIR;
      if (prevGitWorkTree !== undefined) process.env.GIT_WORK_TREE = prevGitWorkTree;
      else delete process.env.GIT_WORK_TREE;
      if (prevGitIndex !== undefined) process.env.GIT_INDEX_FILE = prevGitIndex;
      else delete process.env.GIT_INDEX_FILE;
      cleanTempDir(tmp);
    }
  });

  it("rolls back HANDBOOK and MEMORY on session_tree, preserves dirty human edits, and restores blank template at root", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      // Turn 1 -> leaf1
      sm.appendMessage(makeUser("Turn 1: explore module A"));
      const leaf1 = sm.appendMessage(makeAssistantText("Explored A"));
      await harness.emitEvent("agent_settled", { aborted: false });
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "Branch-1 finding",
      });

      // Turn 2 -> leaf2
      sm.appendMessage(makeUser("Turn 2: explore module B"));
      const leaf2 = sm.appendMessage(makeAssistantText("Explored B"));
      await harness.emitEvent("agent_settled", { aborted: false });
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "Branch-2 finding",
      });

      assert.equal(readMemoryIndex(paths).interactions.length, 2);
      assert.equal(existsSync(join(paths.interactionsDir, "int-0002.json")), true);

      // Human manually edits HANDBOOK.md on disk before switching away from leaf2
      writeFileSync(
        paths.handbookPath,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\nHuman unsaved edit on leaf2\n`,
        "utf8",
      );

      // Switch tree back to leaf1
      sm.branch(leaf1);
      await harness.emitEvent("session_tree", { oldLeafId: leaf2, newLeafId: leaf1 });

      // int-0002 must be removed from worktree & index rolled back to leaf1
      assert.equal(readMemoryIndex(paths).interactions.length, 1);
      assert.equal(existsSync(join(paths.interactionsDir, "int-0002.json")), false);
      const handbookAtLeaf1 = runCompanionGit(paths.companionDir, ["show", "HEAD:HANDBOOK.md"]);
      assert.match(handbookAtLeaf1, /Branch-1 finding/);
      assert.doesNotMatch(handbookAtLeaf1, /Branch-2 finding/);
      assert.doesNotMatch(handbookAtLeaf1, /Human unsaved edit/);

      // Switch to root (null) -> empty template & 0 interactions
      sm.resetLeaf();
      await harness.emitEvent("session_tree", { oldLeafId: leaf1, newLeafId: null });
      assert.equal(readMemoryIndex(paths).interactions.length, 0);
      assert.equal(existsSync(join(paths.interactionsDir, "int-0001.json")), false);

      // Switch back to leaf2 -> dirty human edit that was auto-committed before tree switch is restored!
      sm.branch(leaf2);
      await harness.emitEvent("session_tree", { oldLeafId: null, newLeafId: leaf2 });
      assert.equal(readMemoryIndex(paths).interactions.length, 2);
      assert.equal(existsSync(join(paths.interactionsDir, "int-0002.json")), true);
      const restoredHandbook = runCompanionGit(paths.companionDir, ["show", "HEAD:HANDBOOK.md"]);
      assert.match(restoredHandbook, /Human unsaved edit on leaf2/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("inherits ancestor MEMORY and HANDBOOK across /fork into an independent companion Git repo", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness1 = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });

      const u1 = sm.appendMessage(makeUser("Turn 1"));
      const a1 = sm.appendMessage(makeAssistantText("Resp 1"));
      await harness1.emitEvent("agent_settled", { aborted: false });
      await harness1.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Keep fork clean",
      });

      const u2 = sm.appendMessage(makeUser("Turn 2"));
      sm.appendMessage(makeAssistantText("Resp 2"));
      await harness1.emitEvent("agent_settled", { aborted: false });

      // Simulate /fork before u2 (so target leaf is a1)
      await harness1.emitEvent("session_before_fork", { entryId: u2, position: "before" });
      const sourceFile = sm.getSessionFile()!;

      // Open a separate SessionManager just as AgentSessionRuntime does so `sm` stays on `sourceFile`
      const forkedPath = SessionManager.open(sourceFile, sessionDir).createBranchedSession(a1)!;
      assert.ok(forkedPath);
      const forkedSm = SessionManager.open(forkedPath, sessionDir);

      // Instantiate a fresh extension instance to prove module-level bridge survives factory reload
      const harness2 = createBranchMemoryHarness({ sessionManager: forkedSm, resetBridge: false });
      await harness2.emitEvent("session_start", {
        reason: "fork",
        previousSessionFile: sourceFile,
      });

      const forkedPaths = getBranchMemoryPaths(forkedPath);
      assert.equal(isCompanionInitialized(forkedPaths.companionDir), true);
      const forkedIndex = readMemoryIndex(forkedPaths);
      assert.equal(forkedIndex.interactions.length, 1);
      assert.equal(forkedIndex.interactions[0]!.interactionId, "int-0001");

      // Forked handbook preserves Turn 1 convention and does not leak Turn 2
      const forkedHandbook = await harness2.callTool("handbook_update", { action: "read" });
      assert.match(forkedHandbook.content[0].text, /Keep fork clean/);

      // Mutating forked handbook never affects source session
      await harness2.callTool("handbook_update", {
        action: "append_item",
        section: "Exploration Trail",
        content: "Fork-only note",
      });
      const sourceHandbook = await harness1.callTool("handbook_update", { action: "read" });
      assert.doesNotMatch(sourceHandbook.content[0].text, /Fork-only note/);
      assert.equal(u1 !== u2, true);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("preserves full offline MEMORY on in-place physical prune / compact resume and records compactedRange & tailIdMap", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      // Turn 1
      const u1 = sm.appendMessage(makeUser("Turn 1 setup"));
      const a1 = sm.appendMessage(makeAssistantText("Setup complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Turn 2 (will be compacted / physically pruned)
      const u2 = sm.appendMessage(makeUser("Turn 2 middle work"));
      const a2 = sm.appendMessage(makeAssistantText("Middle work complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Turn 3 (tail cloned with new IDs after compact)
      const u3 = sm.appendMessage(makeUser("Turn 3 tail work"));
      const a3 = sm.appendMessage(makeAssistantText("Tail work complete"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const headBefore = getHeadCommitSha(paths.companionDir);

      // Build pruned SessionManager where [u2, a2] are replaced by branch_summary and [u3, a3] are cloned
      const prunedSm = SessionManager.inMemory(tmp);
      const h1 = prunedSm.appendMessage(makeUser("Turn 1 setup"));
      const h2 = prunedSm.appendMessage(makeAssistantText("Setup complete"));
      // Remap initial entries or simulate in-place file replacement with branch_summary + cloned tail
      const bsId = prunedSm.branchWithSummary(h2, "Compacted middle range", {
        compactedRange: {
          startEntryId: u2,
          endEntryId: a2,
          entryCount: 2,
          tokensBefore: 500,
        },
        tailIdMap: {
          [u3]: "u3_cloned",
          [a3]: "a3_cloned",
        },
      });
      // Inject a synthetic cloned tail node with IDs matching tailIdMap via JSONL reload
      const clonedJsonl = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "sess-pruned",
          timestamp: new Date().toISOString(),
          cwd: tmp,
        }),
        JSON.stringify({
          type: "message",
          id: u1,
          parentId: null,
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 1 setup"),
        }),
        JSON.stringify({
          type: "message",
          id: a1,
          parentId: u1,
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Setup complete"),
        }),
        JSON.stringify({
          type: "branch_summary",
          id: bsId,
          parentId: a1,
          fromId: a1,
          timestamp: new Date().toISOString(),
          summary: "Compacted middle range",
          details: {
            compactedRange: {
              startEntryId: u2,
              endEntryId: a2,
              entryCount: 2,
            },
            tailIdMap: {
              [u3]: "u3_cloned",
              [a3]: "a3_cloned",
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "u3_cloned",
          parentId: bsId,
          timestamp: new Date().toISOString(),
          message: makeUser("Turn 3 tail work"),
        }),
        JSON.stringify({
          type: "message",
          id: "a3_cloned",
          parentId: "u3_cloned",
          timestamp: new Date().toISOString(),
          message: makeAssistantText("Tail work complete"),
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, clonedJsonl, "utf8");

      const reloadedSm = SessionManager.open(sessionFile, sessionDir);
      const reloadedHarness = createBranchMemoryHarness({
        sessionManager: reloadedSm,
        resetBridge: false,
      });
      await reloadedHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      // Must NOT roll back or erase int-0002 or int-0003!
      const indexAfter = readMemoryIndex(paths);
      assert.equal(indexAfter.interactions.length, 3);
      assert.equal(indexAfter.compactedRanges?.length, 1);
      assert.equal(indexAfter.compactedRanges?.[0]?.startEntryId, u2);
      assert.equal(indexAfter.compactedRanges?.[0]?.endEntryId, a2);

      const leafMapAfter = readLeafMap(paths);
      assert.equal(leafMapAfter.entryAliases["u3_cloned"], u3);
      assert.equal(leafMapAfter.entryAliases["a3_cloned"], a3);
      assert.ok(leafMapAfter.leafToCommit["a3_cloned"]);
      assert.ok(headBefore);
      assert.ok(h1);

      // Verify memory_query works both for pruned [u2..a2] and cloned alias a3_cloned
      const rangeRes = await reloadedHarness.callTool("memory_query", {
        action: "range",
        startId: u2,
        endId: a2,
      });
      assert.deepEqual(rangeRes.details.matchedIds, ["int-0002"]);

      const aliasGetRes = await reloadedHarness.callTool("memory_query", {
        action: "get",
        entryId: "a3_cloned",
      });
      assert.deepEqual(aliasGetRes.details.matchedIds, ["int-0003"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("supports /handbook gc preview and recursive orphan deletion", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });

      const liveJsonl = join(sessionDir, "live-session.jsonl");
      writeFileSync(
        liveJsonl,
        `${JSON.stringify({ type: "session", version: 3, id: "live-session", timestamp: new Date().toISOString(), cwd: tmp })}\n`,
        "utf8",
      );
      const liveCompanion = join(sessionDir, "live-session.branch-memory");
      mkdirSync(liveCompanion, { recursive: true });

      const orphan1 = join(sessionDir, "deleted-session-1.branch-memory");
      const orphan2 = join(sessionDir, "deleted-session-2.branch-memory");
      mkdirSync(join(orphan1, ".git"), { recursive: true });
      writeFileSync(join(orphan1, "HANDBOOK.md"), "orphan", "utf8");
      mkdirSync(orphan2, { recursive: true });

      const sm = SessionManager.open(liveJsonl, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });

      await harness.runCommand("handbook", "gc preview");
      assert.equal(existsSync(orphan1), true);
      assert.equal(existsSync(orphan2), true);
      assert.match(harness.notifications[0]!.message, /Preview: found 2 orphan/);

      await harness.runCommand("handbook", "gc");
      assert.equal(existsSync(orphan1), false);
      assert.equal(existsSync(orphan2), false);
      assert.equal(existsSync(liveCompanion), true);
      assert.match(harness.notifications[1]!.message, /Deleted 2\/2 orphan/);
    } finally {
      cleanTempDir(tmp);
    }
  });
});
