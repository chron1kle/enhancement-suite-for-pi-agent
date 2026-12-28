import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  isContextPhaseControlEnabled,
  pruneSessionFile,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
} from "../src/prune.ts";
import { PSEUDO_COMPACT_CUSTOM_TYPE } from "../src/pseudo-compact.ts";
import enhancedTreeExtension from "../src/index.ts";

const execFileAsync = promisify(execFile);
const PRUNE_CLI_PATH = join(import.meta.dirname, "../src/prune-cli.ts");
const PHASE_STATE_CUSTOM_TYPE = "self-phase-state";
const IDMAP_CUSTOM_TYPE = "enhanced-tree-compaction-idmap";

function makeAssistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function readJsonlLines(file: string): Array<Record<string, any>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

/**
 * Build a session with 6 turns, an existing phase-replacement self-context-fold on turns 1..2,
 * two self-phase-state snapshots, and enhanced-tree-compaction-idmap entries.
 */
function buildPhaseFixtureSession(dir: string): {
  sessionFile: string;
  sm: SessionManager;
  foldRange: { startId: string; endId: string };
  idMapFixture: Record<string, string>;
} {
  const sessionFile = join(dir, "phase-session.jsonl");
  const sm = SessionManager.open(sessionFile);
  const ids: string[] = [];
  for (let turn = 1; turn <= 6; turn++) {
    ids.push(sm.appendMessage({ role: "user", content: `Turn ${turn} user request detail`, timestamp: Date.now() + turn * 10 }));
    ids.push(sm.appendMessage(makeAssistant(`Turn ${turn} assistant response detail`)));
  }
  // Custom state entries interleaved on the active path.
  sm.appendCustomEntry(PHASE_STATE_CUSTOM_TYPE, {
    version: 1,
    phase: "execute",
    updatedAt: new Date().toISOString(),
    turnCountAtUpdate: 2,
  });
  const idMapFixture: Record<string, string> = { [ids[0]!]: ids[2]!, [ids[1]!]: ids[3]! };
  sm.appendCustomEntry(IDMAP_CUSTOM_TYPE, {
    summaryEntryId: ids[0],
    compactedRange: { startEntryId: ids[0], endEntryId: ids[1], entryCount: 2 },
    idMap: idMapFixture,
  });
  const phaseFoldRange = {
    startId: ids[2]!, // Turn 2 user
    endId: ids[5]!,   // Turn 3 assistant
    summary:
      "[Phase Replacement Card] phase=execute | seq=1\nobjectiveOperations:\n- tools: read×2 (total 2)\n- files: src/sample.ts\nsessionRange: e1..e5",
    label: "phase-replacement:execute:1",
    originalEntryCount: 4,
    originalTokens: 500,
    summaryTokens: 40,
  };
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    version: 2,
    batchId: "phase-repl-batch-1",
    createdAt: new Date().toISOString(),
    induction: "Phase transition to execute",
    ranges: [phaseFoldRange],
  });
  sm.appendCustomEntry(PHASE_STATE_CUSTOM_TYPE, {
    version: 1,
    phase: "verify",
    updatedAt: new Date().toISOString(),
    turnCountAtUpdate: 3,
  });
  return { sessionFile, sm, foldRange: { startId: ids[2]!, endId: ids[5]! }, idMapFixture };
}

test("M10.7 Track 3/4: enhanced-tree isContextPhaseControlEnabled gate", () => {
  assert.equal(isContextPhaseControlEnabled({}), false);
  assert.equal(isContextPhaseControlEnabled({ PI_CONTEXT_PHASE_CONTROL: "0" }), false);
  assert.equal(isContextPhaseControlEnabled({ PI_CONTEXT_PHASE_CONTROL: "1" }), true);
});

test("M10.7: bakeFolds=true physically bakes phase-replacement:* folds while preserving compaction-idmap and self-phase-state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m107-prune-bake-"));
  try {
    const fx = buildPhaseFixtureSession(dir);
    const beforeLines = readJsonlLines(fx.sessionFile);
    assert.ok(beforeLines.some((l) => l.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE));
    assert.ok(beforeLines.some((l) => l.customType === IDMAP_CUSTOM_TYPE));

    const report = await pruneSessionFile(fx.sessionFile, {
      allBranches: true,
      bakeFolds: true,
      dryRun: false,
    });
    assert.ok(report.prunedEntryCount >= 1, "physical prune removed baked entries");

    const afterLines = readJsonlLines(fx.sessionFile);
    assert.equal(
      afterLines.filter((l) => l.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE).length,
      0,
      "self-context-fold control entries removed after baking",
    );
    const idmaps = afterLines.filter((l) => l.customType === IDMAP_CUSTOM_TYPE);
    assert.ok(idmaps.length >= 1, "enhanced-tree-compaction-idmap entries survive bakeFolds=true");
    assert.deepEqual(idmaps.at(-1)!.data.idMap, fx.idMapFixture);

    const phaseStates = afterLines.filter((l) => l.customType === PHASE_STATE_CUSTOM_TYPE);
    assert.ok(phaseStates.length >= 1, "latest self-phase-state survives bakeFolds=true");
    const reopened = SessionManager.open(fx.sessionFile);
    // Latest phase on reopened branch is still verify (or whatever latest state precedes tail).
    const lastState = [...reopened.getBranch()]
      .reverse()
      .find((e) => e.type === "custom" && e.customType === PHASE_STATE_CUSTOM_TYPE) as any;
    assert.ok(lastState, "self-phase-state entry readable from reopened branch");
    assert.equal(lastState.data.phase, "verify");

    const texts = reopened
      .getBranch()
      .filter((e) => e.type === "message")
      .map((e: any) =>
        typeof e.message.content === "string"
          ? e.message.content
          : e.message.content.map((b: any) => b.text ?? "").join(" "),
      );
    assert.ok(
      texts.some((t: string) => t.includes("[Compacted Context Block:") && t.includes("[Phase Replacement Card]")),
      "baked summary message carries replacement card text and pointer",
    );
    assert.equal(
      texts.some((t: string) => t.includes("Turn 2 user request detail")),
      false,
      "folded historical Turn 2 physically stripped from session",
    );
    assert.ok(texts.some((t: string) => t.includes("Turn 6 assistant response detail")), "active tail turn kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.7: idle physical-prune CLI args (prune <file> --all-branches --bake-folds --json) bake phase folds cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m107-prune-cli-"));
  try {
    const fx = buildPhaseFixtureSession(dir);
    const { stdout } = await execFileAsync(process.execPath, [
      PRUNE_CLI_PATH,
      "prune",
      fx.sessionFile,
      "--all-branches",
      "--bake-folds",
      "--json",
    ], { timeout: 60_000 });
    const parsed = JSON.parse(stdout) as any;
    assert.equal(parsed.ok, true, "prune-cli JSON reports ok: true");
    assert.equal(parsed.result.bakeFolds, true);

    const lines = readJsonlLines(fx.sessionFile);
    assert.equal(lines.filter((l) => l.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE).length, 0);
    assert.ok(lines.filter((l) => l.customType === IDMAP_CUSTOM_TYPE).length >= 1);
    const reopened = SessionManager.open(fx.sessionFile);
    const branch = reopened.getBranch();
    const lastPhase = [...branch].reverse().find((e) => e.type === "custom" && e.customType === PHASE_STATE_CUSTOM_TYPE) as any;
    assert.equal(lastPhase.data.phase, "verify");
    const hasBakedCard = branch.some((e: any) => {
      if (e.type !== "message") return false;
      const c = e.message.content;
      const text = typeof c === "string" ? c : c.map((b: any) => b.text ?? "").join(" ");
      return text.includes("phase-replacement") || text.includes("[Phase Replacement Card]");
    });
    assert.equal(hasBakedCard, true, "replacement card summary baked into session tree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

function createRpcHarness(options: { activityBusy: () => boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "m107-auto-conv-"));
  const sessionFile = join(dir, "session.jsonl");
  const sm = SessionManager.open(sessionFile);
  const handlers: Record<string, Array<(...args: any[]) => void>> = {};
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  const switchSessionCalls: string[] = [];
  const notices: Array<{ message: string; level?: string }> = [];

  const pi = {
    on: (name: string, handler: (...args: any[]) => void) => {
      (handlers[name] ??= []).push(handler);
    },
    registerCommand: (name: string, spec: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, spec.handler);
    },
    registerShortcut: () => {},
    getSettings: () => ({}),
    setLabel: () => {},
    appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data),
  };

  const ctx: any = {
    sessionManager: sm,
    model: { id: "test-model", maxTokens: 1000 } as unknown as Model<Api>,
    modelRegistry: {
      complete: async () => ({
        content: [{ type: "text", text: "Pseudo compact summary body" }],
        stopReason: "stop",
        usage: { input: 10, output: 10, totalTokens: 20 },
      }),
    } as unknown as ModelRegistry,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    waitForIdle: async () => {},
    switchSession: async (path: string) => {
      switchSessionCalls.push(path);
      return { cancelled: false };
    },
    ui: {
      notify: (message: string, level?: string) => notices.push({ message, level }),
      getEditorText: () => "",
      setWidget: () => {},
    },
  };

  const g = globalThis as Record<symbol, unknown>;
  const symbol = Symbol.for("pi.intersession.bridge.v1");
  const previous = g[symbol];
  const listeners = new Set<() => void>();
  const localSpi: Record<string, any> = {
    hasNonIdleOnlineWorkers: () => options.activityBusy(),
    subscribeOnlineActivityChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hasAboveEditorStatusWidget: () => false,
    setPendingPseudoCompactNotice: () => {},
    getPendingPseudoCompactNotice: () => ({ pendingCount: 0, deferredByDraft: false }),
  };
  g[symbol] = localSpi;

  enhancedTreeExtension(pi as any);

  return {
    dir,
    sessionFile,
    sm,
    ctx,
    notices,
    switchSessionCalls,
    startSession: () => {
      for (const h of handlers["session_start"] ?? []) h({ reason: "start" }, ctx);
    },
    notifyBusyChanged: () => {
      for (const l of listeners) l();
    },
    runCommand: async (name: string, args: string) => {
      await commands.get(name)!(args, ctx);
    },
    dispose: () => {
      for (const h of handlers["session_shutdown"] ?? []) h({ reason: "shutdown" }, ctx);
      if (previous === undefined) delete g[symbol];
      else g[symbol] = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("M10.7: runAutoConvergence bakes self-context-fold only when PI_CONTEXT_PHASE_CONTROL=1 and preserves idmap/state", async () => {
  const savedEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
  try {
    // Case A: switch enabled -> final idle prune uses bakeFolds: true.
    process.env.PI_CONTEXT_PHASE_CONTROL = "1";
    let busy = true;
    const h = createRpcHarness({ activityBusy: () => busy });
    try {
      const ids: string[] = [];
      for (let turn = 1; turn <= 8; turn++) {
        ids.push(h.sm.appendMessage({ role: "user", content: `Turn ${turn} user`, timestamp: Date.now() + turn }));
        ids.push(h.sm.appendMessage(makeAssistant(`Turn ${turn} assistant`)));
      }
      // Pre-existing phase-replacement fold covering turns 5..6 (outside pseudo-compact interval 1..2).
      h.sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 2,
        batchId: "phase-existing-1",
        createdAt: new Date().toISOString(),
        induction: "Phase transition to execute",
        ranges: [{
          startId: ids[8]!,
          endId: ids[11]!,
          summary: "Phase replacement card summary text",
          label: "phase-replacement:execute:1",
          originalEntryCount: 4,
          originalTokens: 200,
          summaryTokens: 20,
        }],
      });
      h.sm.appendCustomEntry(IDMAP_CUSTOM_TYPE, { idMap: { legacyA: ids[14]! } });
      h.sm.appendCustomEntry(PHASE_STATE_CUSTOM_TYPE, {
        version: 1,
        phase: "verify",
        updatedAt: new Date().toISOString(),
        turnCountAtUpdate: 4,
      });
      h.startSession();

      // Record pseudo-compact for turns 1..2 while child agents are active.
      await h.runCommand("enhanced-compact", `${ids[0]} ${ids[3]}`);
      assert.equal(h.switchSessionCalls.length, 0, "no immediate reload while active");

      busy = false;
      h.notifyBusyChanged();
      await waitUntil(() => h.switchSessionCalls.length === 1, 30_000);

      const lines = readJsonlLines(h.sessionFile);
      assert.equal(
        lines.filter((l) => l.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length,
        0,
        "pseudo-compact markers cleaned",
      );
      assert.equal(
        lines.filter((l) => l.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE).length,
        0,
        "phase-replacement self-context-fold physically baked and removed",
      );
      assert.ok(lines.filter((l) => l.customType === IDMAP_CUSTOM_TYPE).length >= 1, "compaction-idmap preserved");
      assert.ok(lines.filter((l) => l.customType === PHASE_STATE_CUSTOM_TYPE).length >= 1, "self-phase-state preserved");
    } finally {
      h.dispose();
    }

    // Case B: switch NOT enabled -> runAutoConvergence preserves bakeFolds: false (folds stay unbaked).
    delete process.env.PI_CONTEXT_PHASE_CONTROL;
    busy = true;
    const hOff = createRpcHarness({ activityBusy: () => busy });
    try {
      const ids: string[] = [];
      for (let turn = 1; turn <= 8; turn++) {
        ids.push(hOff.sm.appendMessage({ role: "user", content: `Turn ${turn} user`, timestamp: Date.now() + turn }));
        ids.push(hOff.sm.appendMessage(makeAssistant(`Turn ${turn} assistant`)));
      }
      hOff.sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 2,
        batchId: "phase-existing-off",
        createdAt: new Date().toISOString(),
        induction: "Keep logical fold",
        ranges: [{
          startId: ids[8]!,
          endId: ids[11]!,
          summary: "Logical fold summary kept when flag off",
          label: "phase-replacement:execute:1",
          originalEntryCount: 4,
          originalTokens: 200,
          summaryTokens: 20,
        }],
      });
      hOff.startSession();
      await hOff.runCommand("enhanced-compact", `${ids[0]} ${ids[3]}`);
      busy = false;
      hOff.notifyBusyChanged();
      await waitUntil(() => hOff.switchSessionCalls.length === 1, 30_000);

      const offLines = readJsonlLines(hOff.sessionFile);
      assert.ok(
        offLines.filter((l) => l.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE).length >= 1,
        "with PI_CONTEXT_PHASE_CONTROL unset, unbaked self-context-fold remains logical (zero behavior change)",
      );
      assert.equal(existsSync(hOff.sessionFile), true);
    } finally {
      hOff.dispose();
    }
  } finally {
    if (savedEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
    else process.env.PI_CONTEXT_PHASE_CONTROL = savedEnv;
  }
});
