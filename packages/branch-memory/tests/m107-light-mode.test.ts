import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BRANCH_MEMORY_SPI_SYMBOL,
  createBranchMemoryExtension,
  getBranchMemoryPaths,
  getCompanionGitQueueFailures,
  getMountedBranchMemorySpi,
  isBranchMemoryLightMode,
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

const tempDirs: string[] = [];
const trackedHarnesses: Array<ReturnType<typeof createBranchMemoryHarness>> = [];
type HarnessOptions = Parameters<typeof createBranchMemoryHarness>[0];

function makeHarness(options: HarnessOptions = {}): ReturnType<typeof createBranchMemoryHarness> {
  const harness = createBranchMemoryHarness(options);
  trackedHarnesses.push(harness);
  return harness;
}

function makeTestDir(prefix = "pi-bm-light-"): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function makePersistedSession(dir: string, fileName: string): { sessionFile: string; sm: SessionManager } {
  const sessionDir = join(dir, "sessions");
  const sessionFile = join(sessionDir, fileName);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(sessionFile, "");
  const sm = SessionManager.open(sessionFile, sessionDir);
  return { sessionFile, sm };
}

afterEach(async () => {
  // Ensure every test session unregisters its SPI resolver and shuts down cleanly.
  while (trackedHarnesses.length > 0) {
    const harness = trackedHarnesses.pop()!;
    try {
      await harness.emitEvent("session_shutdown", {});
    } catch {
      // Best-effort test teardown.
    }
  }
  delete (globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL];
  while (tempDirs.length > 0) {
    cleanTempDir(tempDirs.pop()!);
  }
});

describe("M10.7 Track 2: lightweight branch-memory mode (PI_BRANCH_MEMORY_LIGHT_MODE=1)", () => {
  it("1) capability switch short-circuits silent child bypass and registers only memory_query", () => {
    const leafEnv = {
      PI_BRANCH_MEMORY_ENABLED: "0",
      PI_BRANCH_MEMORY_LIGHT_MODE: "1",
    };
    assert.equal(isBranchMemoryLightMode({}, leafEnv), true);
    assert.equal(shouldEnableBranchMemory(leafEnv), true);
    assert.equal(shouldEnableBranchMemory(leafEnv, true), true);

    // Env takes precedence over the option; option works as fallback when env is unset.
    assert.equal(isBranchMemoryLightMode({ lightMode: false }, { PI_BRANCH_MEMORY_LIGHT_MODE: "1" }), true);
    assert.equal(isBranchMemoryLightMode({ lightMode: true }, { PI_BRANCH_MEMORY_LIGHT_MODE: "0" }), false);
    assert.equal(isBranchMemoryLightMode({ lightMode: true }, {}), true);
    assert.equal(isBranchMemoryLightMode({}, {}), false);

    const harness = makeHarness({ env: { ...leafEnv }, resetBridge: true });
    assert.equal(harness.tools.size, 1, "light mode registers exactly one tool");
    assert.ok(harness.tools.has("memory_query"));
    assert.equal(harness.tools.has("handbook_update"), false);
    assert.equal(harness.commands.has("handbook"), false);
    assert.equal(harness.commands.size, 0);
    assert.ok(harness.handlers.size > 0, "extension hooks remain active for offline recording");

    // Option-driven lightMode also works when env leaves the switch unset.
    const tools: string[] = [];
    const commands: string[] = [];
    const piStub = {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.push(tool.name),
      registerCommand: (name: string) => commands.push(name),
      registerMarkdownTransformer: () => {},
    } as unknown as ExtensionAPI;
    createBranchMemoryExtension({ lightMode: true, env: { PI_BRANCH_MEMORY_ENABLED: "0" } })(piStub);
    assert.deepEqual(tools, ["memory_query"]);
    assert.deepEqual(commands, []);
  });

  it("2) zero [Branch Handbook Protocol]/[Branch Handbook] injection and never creates HANDBOOK.md", async () => {
    const dir = makeTestDir();
    const { sessionFile, sm } = makePersistedSession(dir, "light-zero.jsonl");
    const harness = makeHarness({
      sessionManager: sm,
      env: { PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" },
      resetBridge: true,
    });
    await harness.emitEvent("session_start", { reason: "startup" });

    const before = await harness.emitEvent("before_agent_start", { systemPrompt: "BASE PROMPT" });
    assert.equal(before, undefined, "before_agent_start must not return modified systemPrompt");
    assert.equal(sm.getBranch().some((e: any) => JSON.stringify(e).includes("[Branch Handbook Protocol]")), false);

    sm.appendMessage(makeUser("First lightweight leaf request"));
    sm.appendMessage(makeAssistantText("First lightweight leaf answer"));
    await harness.emitEvent("agent_settled", { aborted: false });
    await harness.emitEvent("session_tree", { oldLeafId: null, newLeafId: sm.getLeafId() });

    const paths = getBranchMemoryPaths(sessionFile);
    assert.equal(isCompanionInitialized(paths.companionDir), true, "companion git repo still initialized");
    assert.equal(existsSync(paths.handbookPath), false, "HANDBOOK.md must never be created in light mode");
    assert.equal(existsSync(paths.indexPath), true, "memory/index.json must exist");
    const tracked = runCompanionGit(paths.companionDir, ["ls-files"]).split(/\r?\n/).filter(Boolean);
    assert.ok(tracked.some((f) => f.startsWith("memory/")), "memory files are tracked in companion git");
    assert.equal(tracked.includes("HANDBOOK.md"), false, "HANDBOOK.md must never be tracked by companion git");

    const ctxRes = await harness.runContext([makeUser("Second turn input")]);
    assert.equal(ctxRes.returned, undefined, "context hook appends no transient handbook or prompt tail");
    assert.equal(ctxRes.messages.length, 1);
    const serialized = JSON.stringify(ctxRes.messages);
    assert.equal(serialized.includes("[Branch Handbook]"), false);
    assert.equal(serialized.includes("[Patrol Hint]"), false);
    assert.equal(serialized.includes("HANDBOOK.md"), false);
    assert.equal(existsSync(paths.handbookPath), false, "still no HANDBOOK.md after context and tree hooks");
  });

  it("3) records int-* trajectories, supports two-step memory_query and read-only SPI resolveInteractionRange", async () => {
    const dir = makeTestDir();
    const { sessionFile, sm } = makePersistedSession(dir, "light-memory.jsonl");
    const harness = makeHarness({
      sessionManager: sm,
      env: { PI_BRANCH_MEMORY_LIGHT_MODE: "1" },
      resetBridge: true,
    });
    await harness.emitEvent("session_start", { reason: "startup" });
    const paths = getBranchMemoryPaths(sessionFile);

    const u1 = sm.appendMessage(makeUser("alpha lightweight trajectory goal"));
    const a1 = sm.appendMessage(makeAssistantText("alpha result details"));
    await harness.emitEvent("agent_settled", { aborted: false });
    const u2 = sm.appendMessage(makeUser("beta lightweight trajectory goal"));
    const a2 = sm.appendMessage(makeAssistantText("beta result details"));
    await harness.emitEvent("agent_settled", { aborted: false });

    const index = readMemoryIndex(paths);
    assert.deepEqual(
      index.interactions.map((item) => item.interactionId),
      ["int-0001", "int-0002"],
    );
    assert.ok(existsSync(join(paths.interactionsDir, "int-0001.json")));
    assert.ok(existsSync(join(paths.interactionsDir, "int-0002.json")));

    // Step 1: index / range / search; Step 2: get on <= 5 ids.
    const indexRes = await harness.callTool("memory_query", { action: "index" });
    assert.notEqual(indexRes.isError, true);
    assert.match(indexRes.content[0].text, /int-0001/);
    assert.match(indexRes.content[0].text, /int-0002/);

    const searchRes = await harness.callTool("memory_query", { action: "search", query: "beta" });
    assert.deepEqual(searchRes.details.matchedIds, ["int-0002"]);

    const rangeRes = await harness.callTool("memory_query", {
      action: "range",
      startId: u1,
      endId: a2,
    });
    assert.deepEqual(rangeRes.details.matchedIds, ["int-0001", "int-0002"]);

    const getRes = await harness.callTool("memory_query", {
      action: "get",
      interactionIds: rangeRes.details.matchedIds.slice(0, 5),
    });
    assert.notEqual(getRes.isError, true);
    assert.match(getRes.content[0].text, /alpha lightweight trajectory goal/);
    assert.match(getRes.content[0].text, /beta lightweight trajectory goal/);

    // Read-only SPI on the cross-package symbol works in light mode.
    const spi = (globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL];
    assert.ok(spi, "global branchMemory SPI must be mounted");
    assert.equal(typeof spi.resolveInteractionRange, "function");
    assert.equal(getMountedBranchMemorySpi(), spi);
    const resolved = spi.resolveInteractionRange({
      startEntryId: u1,
      endEntryId: a2,
      entryIds: [u1, a1, u2, a2],
    });
    assert.deepEqual(resolved.interactionIds, ["int-0001", "int-0002"]);
    assert.equal(resolved.startInteractionId, "int-0001");
    assert.equal(resolved.endInteractionId, "int-0002");

    await harness.emitEvent("session_shutdown", {});
    assert.equal((globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL], undefined);
  });

  it("4) concurrent multi-session .jsonl recordings are physically and queue isolated with independent SPI resolution", async () => {
    const dir = makeTestDir();
    const beforeFailures = getCompanionGitQueueFailures().length;
    const a = makePersistedSession(dir, "child-alpha.jsonl");
    const b = makePersistedSession(dir, "child-beta.jsonl");

    const ha = makeHarness({
      sessionManager: a.sm,
      env: { PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" },
      resetBridge: true,
    });
    const hb = makeHarness({
      sessionManager: b.sm,
      env: { PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" },
      resetBridge: false,
    });

    await Promise.all([
      ha.emitEvent("session_start", { reason: "startup" }),
      hb.emitEvent("session_start", { reason: "startup" }),
    ]);

    const pathsA = getBranchMemoryPaths(a.sessionFile);
    const pathsB = getBranchMemoryPaths(b.sessionFile);
    assert.notEqual(pathsA.companionDir, pathsB.companionDir);
    assert.ok(pathsA.companionDir.endsWith("child-alpha.branch-memory"));
    assert.ok(pathsB.companionDir.endsWith("child-beta.branch-memory"));

    // Round 1 settled concurrently in the same process (shared queue module, distinct repos).
    const a1u = a.sm.appendMessage(makeUser("alpha-child round 1"));
    const a1a = a.sm.appendMessage(makeAssistantText("alpha-child answer 1"));
    const b1u = b.sm.appendMessage(makeUser("beta-child round 1"));
    const b1a = b.sm.appendMessage(makeAssistantText("beta-child answer 1"));
    await Promise.all([
      ha.emitEvent("agent_settled", { aborted: false }),
      hb.emitEvent("agent_settled", { aborted: false }),
    ]);

    // Round 2 only on session B.
    const b2u = b.sm.appendMessage(makeUser("beta-child round 2 extra"));
    const b2a = b.sm.appendMessage(makeAssistantText("beta-child answer 2"));
    await hb.emitEvent("agent_settled", { aborted: false });

    // Round 3 on A and round 3 on B concurrently.
    a.sm.appendMessage(makeUser("alpha-child round 3"));
    a.sm.appendMessage(makeAssistantText("alpha-child answer 3"));
    b.sm.appendMessage(makeUser("beta-child round 3"));
    b.sm.appendMessage(makeAssistantText("beta-child answer 3"));
    await Promise.all([
      ha.emitEvent("agent_settled", { aborted: false }),
      hb.emitEvent("agent_settled", { aborted: false }),
    ]);

    const idxA = readMemoryIndex(pathsA);
    const idxB = readMemoryIndex(pathsB);
    assert.equal(idxA.interactions.length, 2);
    assert.equal(idxB.interactions.length, 3);
    assert.deepEqual(
      idxA.interactions.map((item) => item.userIntent),
      ["alpha-child round 1", "alpha-child round 3"],
    );
    assert.deepEqual(
      idxB.interactions.map((item) => item.userIntent),
      ["beta-child round 1", "beta-child round 2 extra", "beta-child round 3"],
    );
    assert.equal(existsSync(pathsA.handbookPath), false);
    assert.equal(existsSync(pathsB.handbookPath), false);
    assert.equal(readLeafMap(pathsA).lastSessionFile, a.sessionFile);
    assert.equal(readLeafMap(pathsB).lastSessionFile, b.sessionFile);

    // Both companion git repos committed cleanly and independently.
    assert.notEqual(runCompanionGit(pathsA.companionDir, ["rev-parse", "HEAD"]), "");
    assert.notEqual(runCompanionGit(pathsB.companionDir, ["rev-parse", "HEAD"]), "");
    assert.equal(
      runCompanionGit(pathsA.companionDir, ["status", "--porcelain", "--", "memory"]).trim(),
      "",
      "session A companion git worktree is clean",
    );
    assert.equal(
      runCompanionGit(pathsB.companionDir, ["status", "--porcelain", "--", "memory"]).trim(),
      "",
      "session B companion git worktree is clean",
    );
    assert.equal(getCompanionGitQueueFailures().length, beforeFailures, "zero companion git queue failures");

    // Read-only SPI resolves each session's entries against its own companion store.
    const spi = (globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL];
    assert.ok(spi);
    const resolvedA = spi.resolveInteractionRange({ startEntryId: a1u, endEntryId: a1a, entryIds: [a1u, a1a] });
    assert.deepEqual(resolvedA.interactionIds, ["int-0001"]);
    const resolvedB = spi.resolveInteractionRange({
      startEntryId: b1u,
      endEntryId: b.sm.getBranch().at(-1)!.id,
      entryIds: [b1u, b1a, b2u, b2a],
    });
    assert.deepEqual(resolvedB.interactionIds, ["int-0001", "int-0002", "int-0003"]);

    // Shutting down B must not unmount SPI needed by still-active A.
    await hb.emitEvent("session_shutdown", {});
    const spiAfterBShutdown = (globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL];
    assert.ok(spiAfterBShutdown, "SPI stays mounted while session A is still active");
    assert.deepEqual(
      spiAfterBShutdown.resolveInteractionRange({ startEntryId: a1u, endEntryId: a1a }).interactionIds,
      ["int-0001"],
    );

    await ha.emitEvent("session_shutdown", {});
    assert.equal((globalThis as any)[BRANCH_MEMORY_SPI_SYMBOL], undefined, "last session shutdown cleans global SPI");
  });

  it("5) without the light-mode switch, default behavior and registrations remain unchanged", async () => {
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0" }), false);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" }), true);
    assert.equal(shouldEnableBranchMemory({}), true);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_DISABLED: "1" }), false);

    const dir = makeTestDir();
    const { sessionFile, sm } = makePersistedSession(dir, "default-full.jsonl");
    const harness = makeHarness({
      sessionManager: sm,
      env: { PI_BRANCH_MEMORY_LIGHT_MODE: "0" },
      resetBridge: true,
    });
    assert.equal(harness.tools.has("memory_query"), true);
    assert.equal(harness.tools.has("handbook_update"), true);
    assert.equal(harness.commands.has("handbook"), true);

    await harness.emitEvent("session_start", { reason: "startup" });
    const before = await harness.emitEvent("before_agent_start", { systemPrompt: "BASE PROMPT" });
    assert.ok(before && typeof before.systemPrompt === "string");
    assert.match(before.systemPrompt, /\[Branch Handbook Protocol\]/);

    sm.appendMessage(makeUser("Default mode request"));
    sm.appendMessage(makeAssistantText("Default mode reply"));
    await harness.emitEvent("agent_settled", { aborted: false });

    const paths = getBranchMemoryPaths(sessionFile);
    assert.equal(existsSync(paths.handbookPath), true, "default mode still initializes HANDBOOK.md");
    const ctxRes = await harness.runContext([makeUser("Next turn")]);
    assert.ok(ctxRes.returned, "default context hook mounts [Branch Handbook]");
    assert.match(JSON.stringify(ctxRes.messages), /\[Branch Handbook\]/);
  });
});
