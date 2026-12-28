import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { initTheme, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isFocusable, stripTerminalSequences } from "@earendil-works/pi-tui";
import { EnhancedTreeSelectorComponent } from "../src/enhanced-tree-ui.ts";
import { DEFAULT_OVERWRITE_CUSTOM_TYPES } from "../src/prune.ts";
import {
  BRIDGE_ACTIVITY_SYMBOL,
  computePseudoCompactMarkers,
  extractPseudoCompactRecords,
  formatPendingPseudoCompactAboveEditor,
  hasUnsentDraft,
  PSEUDO_COMPACT_CUSTOM_TYPE,
  PSEUDO_COMPACT_DEBOUNCE_MS,
  readLinkedBridgeActivity,
  validatePseudoCompactSelection,
  type PendingPseudoCompactNotice,
  type PseudoCompactRecord,
} from "../src/pseudo-compact.ts";
import enhancedTreeExtension from "../src/index.ts";

function plainTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
}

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

function makeRecord(startId: string, endId: string, summary = "Summary A"): PseudoCompactRecord {
  return {
    startId,
    endId,
    summaryResult: { summary, readFiles: [], modifiedFiles: [] },
    createdAt: "2026-12-25T00:00:00.000Z",
  };
}

function readSessionJsonl(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for condition");
}

interface HarnessOptions {
  activityBusy?: () => boolean;
  draft?: () => string;
  bridgeOwnsAboveEditor?: boolean;
  sessionFile?: string;
  dir?: string;
  deferBridge?: boolean;
  onSubprocessCall?: (index: number) => void;
  cancelSubprocessCall?: (index: number) => boolean;
  failSubprocessCall?: (index: number) => boolean;
  holdQueuePending?: () => boolean;
  holdQueueCount?: () => number;
  withHoldQueueSpi?: boolean;
  strictNoticeWhitelist?: boolean;
}

interface Harness {
  dir: string;
  sessionFile: string;
  pi: {
    appendEntry: (customType: string, data?: unknown) => void;
    handlers: Record<string, Array<(...args: any[]) => void>>;
    commands: Map<string, (args: string, ctx: any) => Promise<void>>;
  };
  ctx: any;
  notices: Array<{ message: string; level?: string }>;
  widgets: Map<string, { lines: string[] | undefined; placement?: string }>;
  statuses: Map<string, string | undefined>;
  switchSessionCalls: string[];
  startSession: () => void;
  fireEvent: (name: string, ...args: any[]) => void;
  attachBridgeSpi: () => any;
  resetSubprocessCalls: () => void;
  dispose: () => void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  initTheme("dark", false);
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "m1034-et-"));
  const sessionFile = options.sessionFile ?? join(dir, "session.jsonl");
  const sm = SessionManager.open(sessionFile);
  const notices: Array<{ message: string; level?: string }> = [];
  const widgets = new Map<string, { lines: string[] | undefined; placement?: string }>();
  const statuses = new Map<string, string | undefined>();
  const switchSessionCalls: string[] = [];
  const handlers: Record<string, Array<(...args: any[]) => void>> = {};
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  let draftText = "";
  let summaryCallCount = 0;
  let subprocessCallCount = 0;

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
    appendEntry: (customType: string, data?: unknown) => {
      sm.appendCustomEntry(customType, data);
    },
    handlers,
    commands,
  };

  const ctx: any = {
    sessionManager: sm,
    model: { id: "test-model", maxTokens: 1000 } as unknown as Model<Api>,
    modelRegistry: {
      complete: async () => ({
        content: [{ type: "text", text: `Pseudo-compact summary text #${++summaryCallCount}` }],
        stopReason: "stop",
        usage: { input: 10, output: 10, totalTokens: 20 },
      }),
    } as unknown as ModelRegistry,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    waitForIdle: async () => {},
    switchSession: async (path: string) => {
      switchSessionCalls.push(path);
      return { cancelled: false };
    },
    ui: {
      notify: (message: string, level?: string) => notices.push({ message, level }),
      select: async () => undefined,
      custom: async (factory: any) =>
        new Promise((resolve) => {
          const fakeTui = {
            terminal: { rows: 30, columns: 120 },
            requestRender() {},
            setFocus() {},
            on() {},
            off() {},
          };
          const index = ++subprocessCallCount;
          options.onSubprocessCall?.(index);
          const done = (outcome: any) => {
            if (options.cancelSubprocessCall?.(index)) {
              resolve({ status: "cancelled" });
              return;
            }
            if (options.failSubprocessCall?.(index)) {
              resolve({ status: "error", message: `Injected subprocess failure #${index}` });
              return;
            }
            resolve(outcome);
          };
          factory(fakeTui, plainTheme(), {}, done);
        }),
      setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
      setWidget: (key: string, lines: string[] | undefined, opts?: { placement?: string }) => {
        widgets.set(key, { lines, placement: opts?.placement });
      },
      getEditorText: () => (options.draft ? options.draft() : draftText),
      setEditorText: (text: string) => {
        draftText = text;
      },
      addAutocompleteProvider: () => {},
      theme: plainTheme(),
    },
  };

  // Thin bridge SPI via globalThis symbol (no direct package import).
  const g = globalThis as Record<symbol, unknown>;
  const previous = g[BRIDGE_ACTIVITY_SYMBOL];
  const listeners = new Set<() => void>();
  const holdQueueListeners = new Set<() => void>();
  const localSpi: Record<string, any> = {
    hasNonIdleOnlineWorkers: () => options.activityBusy?.() ?? false,
    getOnlineWorkersActivity: () => ({
      hasNonIdleOnlineWorkers: options.activityBusy?.() ?? false,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: options.activityBusy?.() ? 1 : 0,
      nonIdleWorkers: options.activityBusy?.() ? ["leaf"] : [],
    }),
    subscribeOnlineActivityChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listeners,
    hasAboveEditorStatusWidget: () => options.bridgeOwnsAboveEditor === true,
    noticeCalls: [] as PendingPseudoCompactNotice[],
    setPendingPseudoCompactNotice: (notice: PendingPseudoCompactNotice) => {
      // Record the exact received payload so tests can prove what was sent.
      (localSpi as any).noticeCalls.push({ ...notice });
      // Optionally simulate a strict field-whitelist BridgeSpiRegistry store that
      // only persists { pendingCount, deferredByDraft } (NOT a pass-through object).
      (localSpi as any).notice = options.strictNoticeWhitelist
        ? {
            pendingCount: notice.pendingCount,
            deferredByDraft: Boolean(notice.deferredByDraft),
          }
        : notice;
    },
    getPendingPseudoCompactNotice: (): PendingPseudoCompactNotice =>
      (localSpi as any).notice ?? { pendingCount: 0, deferredByDraft: false },
    subscribePendingPseudoCompactNotice: () => () => {},
    notice: { pendingCount: 0, deferredByDraft: false } as PendingPseudoCompactNotice,
  };
  if (options.withHoldQueueSpi) {
    localSpi.hasPendingHoldQueue = () => options.holdQueuePending?.() ?? false;
    localSpi.getHoldQueueCount = () =>
      options.holdQueueCount?.() ?? (options.holdQueuePending?.() ? 1 : 0);
    localSpi.subscribeHoldQueueChanged = (listener: () => void) => {
      holdQueueListeners.add(listener);
      return () => holdQueueListeners.delete(listener);
    };
    localSpi.holdQueueListeners = holdQueueListeners;
    localSpi.notifyHoldQueueChanged = () => {
      for (const listener of [...holdQueueListeners]) listener();
    };
  }
  if (!options.deferBridge) {
    g[BRIDGE_ACTIVITY_SYMBOL] = localSpi;
  }

  enhancedTreeExtension(pi as any);

  return {
    dir,
    sessionFile,
    pi,
    ctx,
    notices,
    widgets,
    statuses,
    switchSessionCalls,
    startSession: () => {
      for (const handler of handlers["session_start"] ?? []) handler({ reason: "start" }, ctx);
    },
    fireEvent: (name: string, ...args: any[]) => {
      for (const handler of handlers[name] ?? []) handler(...args);
    },
    attachBridgeSpi: () => {
      g[BRIDGE_ACTIVITY_SYMBOL] = localSpi;
      return localSpi;
    },
    resetSubprocessCalls: () => {
      subprocessCallCount = 0;
    },
    dispose: () => {
      for (const handler of handlers["session_shutdown"] ?? []) handler({ reason: "shutdown" }, ctx);
      if (previous === undefined) delete g[BRIDGE_ACTIVITY_SYMBOL];
      else g[BRIDGE_ACTIVITY_SYMBOL] = previous;
      if (!options.dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("M1034-E1: strict bypass-only selection, markers and notice formatting", () => {
  const branch = [
    { id: "e1", parentId: null },
    { id: "e2", parentId: "e1" },
    { id: "e3", parentId: "e2" },
    { id: "e4", parentId: "e3" },
    { id: "e5", parentId: "e4" },
    { id: "e6", parentId: "e5" },
    { id: "e7", parentId: "e6" },
    { id: "e8", parentId: "e7" },
  ] as unknown as SessionEntry[];
  const records = [makeRecord("e3", "e5", "A")];

  assert.equal(validatePseudoCompactSelection(records, branch, "e3", "e5").valid, false, "endpoint inside rejected");
  assert.equal(validatePseudoCompactSelection(records, branch, "e1", "e4").valid, false, "partial overlap rejected");
  assert.equal(validatePseudoCompactSelection(records, branch, "e4", "e7").valid, false, "partial overlap rejected");
  assert.equal(validatePseudoCompactSelection(records, branch, "e1", "e8").valid, false, "full containment rejected");
  assert.equal(validatePseudoCompactSelection(records, branch, "e1", "e2").valid, true, "before interval allowed");
  assert.equal(validatePseudoCompactSelection(records, branch, "e6", "e7").valid, true, "after interval allowed");

  const markers = computePseudoCompactMarkers([makeRecord("e4", "e4", "single")], branch);
  assert.deepEqual([...markers.coveredIds], ["e4"]);
  assert.deepEqual([...markers.startIds], ["e4"]);
  assert.deepEqual([...markers.endIds], ["e4"]);

  assert.equal(formatPendingPseudoCompactAboveEditor({ pendingCount: 0 }), undefined);
  assert.match(formatPendingPseudoCompactAboveEditor({ pendingCount: 2 })!, /Pending prune: 2/);
  assert.match(formatPendingPseudoCompactAboveEditor({ pendingCount: 2, deferredByDraft: true })!, /deferred/);
  assert.equal(hasUnsentDraft("   "), false);
  assert.equal(hasUnsentDraft("hello"), true);
});

test("M1034-E2: tree view renders strikethrough and [pseudo-compact start/end] markers with writable Focusable", () => {
  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 1"));
  const u2 = sm.appendMessage({ role: "user", content: "Middle", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 2"));
  const u3 = sm.appendMessage({ role: "user", content: "Recent", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 3"));
  const branch = sm.getBranch();
  const markers = computePseudoCompactMarkers([makeRecord(u2, u3, "Middle")], branch);

  const theme = plainTheme();
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    branch,
    30,
    theme,
    getKeybindings() as any,
    () => {},
    undefined,
    undefined,
    undefined,
    markers,
  );
  assert.equal(isFocusable(component), true);
  (component as any).focused = true;
  assert.equal((component as any).focused, true);
  (component as any).focused = false;

  const rendered = component.render(140);
  const plain = rendered.map((line) => stripTerminalSequences(line)).join("\n");
  assert.match(plain, /\[pseudo-compact start\]/);
  assert.match(plain, /\[pseudo-compact end\]/);
  assert.match(plain, /\[pending prune: 1\]/);
  assert.ok(rendered.some((line) => line.includes("\x1b[9m")), "covered rows must be strikethrough");
  for (const line of rendered) {
    assert.equal(line.includes("\x1b[?1000"), false, "no mouse DECSET added");
    assert.equal(line.includes("\x1b[?1002"), false, "no mouse DECSET added");
    assert.equal(line.includes("\x1b[?1006"), false, "no mouse DECSET added");
  }
  assert.ok(u1.length > 0);
});

test("M1034-E3: active workers reject direct prune and /enhanced-compact records append-only pseudo-compact across restart", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const u1 = h.ctx.sessionManager.appendMessage({ role: "user", content: "First", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("Reply first"));
    const u2 = h.ctx.sessionManager.appendMessage({ role: "user", content: "Second", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("Reply second"));
    h.startSession();

    const bytesBeforePrune = readFileSync(h.sessionFile, "utf8");
    await h.pi.commands.get("enhanced-tree")!("prune", h.ctx);
    assert.ok(
      h.notices.some((n) => n.message.includes("Active child agents") && n.message.includes("direct physical prune is disabled")),
      "direct prune must be rejected with clear notice",
    );
    assert.equal(readFileSync(h.sessionFile, "utf8"), bytesBeforePrune, "prune must not rewrite file");
    assert.equal(h.switchSessionCalls.length, 0);

    const branchMessagesBefore = h.ctx.sessionManager
      .getBranch()
      .filter((e: any) => e.type === "message")
      .map((e: any) => ({ id: e.id, message: e.message }));
    const entriesBefore = readSessionJsonl(h.sessionFile);
    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);
    assert.ok(
      h.notices.some((n) => n.message.includes("Active child agents") && n.message.includes("pseudo-compact")),
      "/enhanced-compact must warn at entry",
    );
    const entriesAfter = readSessionJsonl(h.sessionFile);
    assert.equal(entriesAfter.length, entriesBefore.length + 1, "append-only single custom marker");
    assert.deepEqual(entriesAfter.slice(0, entriesBefore.length), entriesBefore, "prefix bytes/lines untouched");
    assert.equal(entriesAfter.at(-1)!.customType, PSEUDO_COMPACT_CUSTOM_TYPE);
    assert.equal(
      entriesAfter.filter((e) => e.type === "compaction" || e.type === "branch_summary").length,
      0,
      "active period must not produce compaction/branch_summary entries",
    );
    assert.deepEqual(
      entriesAfter.filter((e) => e.type === "message").map((e) => e.message),
      entriesBefore.filter((e) => e.type === "message").map((e) => e.message),
      "all original message contents must be preserved verbatim",
    );
    assert.equal(h.switchSessionCalls.length, 0, "no switchSession during active period");
    assert.deepEqual(
      h.ctx.sessionManager
        .getBranch()
        .filter((e: any) => e.type === "message")
        .map((e: any) => ({ id: e.id, message: e.message })),
      branchMessagesBefore,
      "in-memory context projection must stay untouched",
    );
    assert.equal(
      h.ctx.sessionManager
        .getBranch()
        .filter((e: any) => e.type === "compaction" || e.type === "branch_summary" || e.type === "context_edit")
        .length,
      0,
      "active period must not install context replacement entries",
    );
    assert.equal(
      h.widgets.get("enhanced-tree-pending-prune")?.placement,
      "aboveEditor",
      "standalone aboveEditor reminder mounted when bridge does not own one",
    );
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 1/);

    // Restart: same session file restores unconverged queue, widget and status.
    const h2 = createHarness({ activityBusy: () => true, sessionFile: h.sessionFile, dir: h.dir });
    try {
      h2.startSession();
      assert.equal(
        extractPseudoCompactRecords(h2.ctx.sessionManager.getBranch()).length,
        1,
        "pending record restored from active branch",
      );
      assert.match(h2.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 1/);
    } finally {
      h2.dispose();
    }
  } finally {
    h.dispose();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("M1034-E4: strict bypass rule rejects endpoint/overlap/containment and allows independent intervals", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push(h.ctx.sessionManager.appendMessage({ role: "user", content: `Message ${i}`, timestamp: Date.now() }));
    }
    h.startSession();

    await h.pi.commands.get("enhanced-compact")!(`${ids[2]} ${ids[3]}`, h.ctx);
    assert.equal(extractPseudoCompactRecords(h.ctx.sessionManager.getBranch()).length, 1);

    for (const pair of [
      [ids[2], ids[3]],
      [ids[1], ids[2]],
      [ids[3], ids[5]],
      [ids[0], ids[7]],
    ]) {
      const before = readFileSync(h.sessionFile, "utf8");
      await h.pi.commands.get("enhanced-compact")!(`${pair[0]} ${pair[1]}`, h.ctx);
      assert.equal(readFileSync(h.sessionFile, "utf8"), before, `selection ${pair.join("..")} must be rejected`);
      assert.ok(h.notices.some((n) => n.message.includes("Pseudo-compact bypass rule")));
    }

    const beforeAllowed = readFileSync(h.sessionFile, "utf8");
    await h.pi.commands.get("enhanced-compact")!(`${ids[5]} ${ids[6]}`, h.ctx);
    assert.ok(readFileSync(h.sessionFile, "utf8").startsWith(beforeAllowed), "disjoint interval allowed");
    assert.equal(extractPseudoCompactRecords(h.ctx.sessionManager.getBranch()).length, 2);
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 2/);
  } finally {
    h.dispose();
  }
});

test("M1034-E5: all complete idle + main idle + 2s debounce auto compact+prune once (no side branches, latest delegation-state)", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const sm = h.ctx.sessionManager;
    const u1 = sm.appendMessage({ role: "user", content: "First premise", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("First reply"));
    const u2 = sm.appendMessage({ role: "user", content: "Middle work", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("Middle reply"));
    sm.appendMessage({ role: "user", content: "Recent work", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("Recent reply"));
    sm.appendCustomEntry(DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!, { generation: "old" });
    sm.appendCustomEntry(DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!, { generation: "latest" });
    h.startSession();

    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);
    assert.equal(extractPseudoCompactRecords(sm.getBranch()).length, 1);
    assert.equal(h.switchSessionCalls.length, 0);

    // Flip bridge to complete idle; debounce must be 2000ms.
    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    localSpi.hasNonIdleOnlineWorkers = () => false;
    localSpi.getOnlineWorkersActivity = () => ({
      hasNonIdleOnlineWorkers: false,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: 0,
      nonIdleWorkers: [],
    });
    for (const l of localSpi.listeners as Set<() => void>) l();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.switchSessionCalls.length, 0, "must wait 2s debounce");
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 20000);
    assert.equal(h.switchSessionCalls.length, 1, "single-flight physical compact+prune reload");
    assert.equal(h.switchSessionCalls[0], h.sessionFile);

    const lines = readSessionJsonl(h.sessionFile);
    assert.equal(
      lines.filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length,
      0,
      "converged marker entries must be cleaned",
    );
    const stateEntries = lines.filter((e) => e.customType === DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!);
    assert.equal(stateEntries.length, 1, "latest delegation-state retained, older deduped");
    assert.deepEqual(stateEntries[0]!.data, { generation: "latest" });
    assert.ok(lines.some((e) => e.type === "branch_summary" || e.type === "compaction"), "physical compaction applied");

    // Verify full tree closure / no side branches: every entry's parent is either null or another entry
    // and there is exactly one leaf.
    const byId = new Map(lines.filter((e) => typeof e.id === "string").map((e) => [e.id as string, e]));
    const children = new Set<string>();
    for (const e of lines) {
      if (typeof e.parentId === "string") {
        assert.ok(byId.has(e.parentId), `orphan entry parent ${e.parentId}`);
        children.add(e.parentId);
      }
    }
    const leaves = lines.filter(
      (e) => e.type !== "session" && typeof e.id === "string" && !children.has(e.id as string),
    );
    assert.equal(leaves.length, 1, "no side branches survive physical compact+prune");
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")?.lines, undefined, "aboveEditor reminder cleared");
    assert.equal(h.statuses.size, 0, "bottom status bar must never carry Pending prune");
    await waitUntil(
      () => h.notices.some((n) => n.message.includes("Pending prune: 0")),
      PSEUDO_COMPACT_DEBOUNCE_MS + 20000,
    );
    assert.ok(h.notices.some((n) => n.message.includes("Pending prune: 0")));
  } finally {
    h.dispose();
  }
});

test("M1034-E6: debounce cancelled by worker busy/main streaming; draft deferral auto-resumes after clear", async () => {
  let busy = true;
  let draft = "";
  let streaming = false;
  const h = createHarness({ activityBusy: () => busy, draft: () => draft });
  try {
    const u1 = h.ctx.sessionManager.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("A reply"));
    const u2 = h.ctx.sessionManager.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("B reply"));
    h.startSession();
    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);

    const listeners = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL]
      .listeners as Set<() => void>;
    const notifyActivity = () => {
      for (const l of listeners) l();
    };
    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    localSpi.hasNonIdleOnlineWorkers = () => busy;
    localSpi.getOnlineWorkersActivity = () => ({
      hasNonIdleOnlineWorkers: busy,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: busy ? 1 : 0,
      nonIdleWorkers: busy ? ["leaf"] : [],
    });

    // Idle -> start 2s debounce -> worker becomes busy mid-window -> cancel & postpone.
    busy = false;
    notifyActivity();
    await new Promise((r) => setTimeout(r, 600));
    busy = true;
    notifyActivity();
    await new Promise((r) => setTimeout(r, PSEUDO_COMPACT_DEBOUNCE_MS + 500));
    assert.equal(h.switchSessionCalls.length, 0, "debounce must cancel when worker becomes busy");

    // Satisfy workers + main idle, but leave non-empty draft -> deferredByDraft and no convergence.
    busy = false;
    draft = "do not lose this draft";
    notifyActivity();
    await new Promise((r) => setTimeout(r, PSEUDO_COMPACT_DEBOUNCE_MS + 400));
    assert.equal(h.switchSessionCalls.length, 0, "non-empty draft must defer auto convergence");
    assert.equal(localSpi.getPendingPseudoCompactNotice().deferredByDraft, true);
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /deferred/);

    // Main streaming also cancels any pending debounce.
    streaming = true;
    h.ctx.isIdle = () => !streaming;
    h.fireEvent("agent_start", {});
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.switchSessionCalls.length, 0);
    streaming = false;
    h.ctx.isIdle = () => !streaming;
    h.fireEvent("agent_end", {});

    // Clearing draft auto-resumes convergence without requiring a new event.
    draft = "";
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 20000);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M1034-E7: aboveEditor widget coordinates with bridge-owned status line and short terminal reminder budget", () => {
  const h = createHarness({ bridgeOwnsAboveEditor: true, activityBusy: () => true });
  try {
    h.ctx.sessionManager.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    h.startSession();
    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    localSpi.setPendingPseudoCompactNotice({ pendingCount: 3, deferredByDraft: false });
    // Bridge owns aboveEditor: enhanced-tree must not mount a second aboveEditor widget.
    assert.equal(h.widgets.has("enhanced-tree-pending-prune"), false);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 3);

    const line = formatPendingPseudoCompactAboveEditor({ pendingCount: 3, deferredByDraft: true })!;
    assert.match(line, /Pending prune: 3/);
    assert.match(line, /deferred/);
    assert.ok(line.length < 400, "single-line reminder stays compact");
  } finally {
    h.dispose();
  }
});

test("M1034-E17: root Pending prune reminder is a standalone aboveEditor line with no footer status writes", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const sm = h.ctx.sessionManager;
    const u1 = sm.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("A reply"));
    const u2 = sm.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    h.startSession();

    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);
    const widget = h.widgets.get("enhanced-tree-pending-prune");
    assert.equal(widget?.placement, "aboveEditor");
    assert.equal(widget?.lines?.length, 1, "pending notice occupies exactly one standalone aboveEditor line");
    assert.match(widget!.lines![0]!, /^⚠ Pending prune: 1 · /);
    assert.match(widget!.lines![0]!, /auto compact\+prune & reload on all complete idle/);
    assert.equal(h.statuses.size, 0, "no bottom global status bar write for Pending prune");

    // deferredByDraft variant keeps the same single-line slot and visual hierarchy.
    assert.match(
      formatPendingPseudoCompactAboveEditor({ pendingCount: 2, deferredByDraft: true })!,
      /deferred: unsent draft/,
    );
    assert.equal(formatPendingPseudoCompactAboveEditor({ pendingCount: 0 }), undefined, "zero pending -> 0 lines");
    assert.equal(h.statuses.size, 0, "still no footer status writes");
  } finally {
    h.dispose();
  }
});

test("M1034-E18: aboveEditor ownership switches both ways during debounce and convergenceBlocked without duplicate/lost lines", async () => {
  let busy = true;
  let failConvergence = false;
  const h = createHarness({
    activityBusy: () => busy,
    failSubprocessCall: () => failConvergence,
  });
  try {
    const u1 = h.ctx.sessionManager.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("A reply"));
    const u2 = h.ctx.sessionManager.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("B reply"));
    h.startSession();
    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);

    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    localSpi.hasNonIdleOnlineWorkers = () => busy;
    localSpi.getOnlineWorkersActivity = () => ({
      hasNonIdleOnlineWorkers: busy,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: busy ? 1 : 0,
      nonIdleWorkers: busy ? ["leaf"] : [],
    });
    const notifyActivity = () => {
      for (const l of localSpi.listeners as Set<() => void>) l();
    };
    let bridgeOwns = false;
    localSpi.hasAboveEditorStatusWidget = () => bridgeOwns;
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 1/);

    // 1) Idle debounce window: bridge takes ownership -> fallback unmounts immediately (< 2s debounce).
    failConvergence = true;
    busy = false;
    bridgeOwns = true;
    notifyActivity();
    await waitUntil(() => h.widgets.get("enhanced-tree-pending-prune")?.lines === undefined, 1000);
    assert.equal(h.switchSessionCalls.length, 0, "debounce still pending, no settlement");

    // 2) Bridge host.dispose() releases ownership while debounce is still armed -> fallback restored.
    bridgeOwns = false;
    await waitUntil(() => Boolean(h.widgets.get("enhanced-tree-pending-prune")?.lines), 1000);
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")!.lines!.length, 1, "never two lines");
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 1/);

    // 3) convergenceBlocked after 3 failures: ownership switches both ways before early return.
    await waitUntil(
      () => h.notices.some((n) => n.message.includes("auto-settlement paused after 3 failures")),
      PSEUDO_COMPACT_DEBOUNCE_MS * 30,
    );
    bridgeOwns = true;
    await waitUntil(() => h.widgets.get("enhanced-tree-pending-prune")?.lines === undefined, 1000);
    bridgeOwns = false;
    await waitUntil(() => Boolean(h.widgets.get("enhanced-tree-pending-prune")?.lines), 1000);
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")!.lines!.length, 1, "single fallback line restored");
    assert.equal(h.statuses.size, 0, "no bottom status bar writes");
  } finally {
    h.dispose();
  }
});

test("M1034-E19: headless context never claims aboveEditor widget ownership and session_start resets widget state", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const u1 = h.ctx.sessionManager.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("A reply"));
    const u2 = h.ctx.sessionManager.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("B reply"));
    delete h.ctx.ui.setWidget;
    h.startSession();
    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);
    assert.equal(h.widgets.size, 0, "headless must not attempt widget mount");
    assert.equal(h.statuses.size, 0, "headless must not write status bar");
    assert.equal(
      (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL].getPendingPseudoCompactNotice().pendingCount,
      1,
      "thin notice still published via SPI",
    );
    h.ctx.ui.setWidget = (key: string, lines: string[] | undefined, opts?: { placement?: string }) => {
      h.widgets.set(key, { lines, placement: opts?.placement });
    };
    h.ctx.sessionManager = SessionManager.open(h.sessionFile);
    h.startSession();
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")?.lines?.length, 1, "session_start state reset remounts once");
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")?.placement, "aboveEditor");
  } finally {
    h.dispose();
  }
});

test("M1034-E8: removeCustomTypes prunes converged markers without disturbing overwrite custom types", async () => {
  const { pruneSessionFile } = await import("../src/prune.ts");
  const dir = mkdtempSync(join(tmpdir(), "m1034-prune-"));
  try {
    const sessionFile = join(dir, "session.jsonl");
    const sm = SessionManager.open(sessionFile);
    const a = sm.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("A reply"));
    const b = sm.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    sm.appendCustomEntry("delegation-state", { v: 1 });
    sm.appendCustomEntry("delegation-state", { v: 2 });
    sm.appendCustomEntry(PSEUDO_COMPACT_CUSTOM_TYPE, { startId: a, endId: b });
    assert.ok(existsSync(sessionFile));

    const report = await pruneSessionFile(sessionFile, {
      allBranches: true,
      overwriteCustomTypes: DEFAULT_OVERWRITE_CUSTOM_TYPES,
      removeCustomTypes: [PSEUDO_COMPACT_CUSTOM_TYPE],
    });
    const lines = readSessionJsonl(sessionFile);
    assert.equal(lines.filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length, 0);
    const states = lines.filter((e) => e.customType === "delegation-state");
    assert.equal(states.length, 1);
    assert.deepEqual(states[0]!.data, { v: 2 });
    assert.ok(report.prunedEntryCount >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function assertMultiIntervalConvergence(reverseOrder: boolean): Promise<void> {
  let busy = true;
  const h = createHarness({ activityBusy: () => busy });
  try {
    const sm = h.ctx.sessionManager;
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      ids.push(sm.appendMessage({ role: "user", content: `Turn ${i} premise`, timestamp: Date.now() }));
      ids.push(sm.appendMessage(makeAssistant(`Turn ${i} reply`)));
    }
    sm.appendCustomEntry(DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!, { generation: "old" });
    sm.appendCustomEntry(DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!, { generation: "latest" });
    h.startSession();

    const [a1, , a2, , a3, , a4] = ids as [string, string, string, string, string, string, string, string];
    const intervals: Array<[string, string]> = [[a1, a2], [a3, a4]];
    if (reverseOrder) intervals.reverse();
    let expectedSummaryIndex = 0;
    for (const [startId, endId] of intervals) {
      await h.pi.commands.get("enhanced-compact")!(`${startId} ${endId}`, h.ctx);
      const marker = extractPseudoCompactRecords(sm.getBranch()).at(-1)!;
      assert.equal(marker.summaryResult.summary, `Pseudo-compact summary text #${++expectedSummaryIndex}`);
    }
    assert.equal(extractPseudoCompactRecords(sm.getBranch()).length, 2, "two markers recorded");
    assert.equal(h.switchSessionCalls.length, 0);

    busy = false;
    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    localSpi.hasNonIdleOnlineWorkers = () => busy;
    localSpi.getOnlineWorkersActivity = () => ({
      hasNonIdleOnlineWorkers: busy,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: busy ? 1 : 0,
      nonIdleWorkers: busy ? ["leaf"] : [],
    });
    for (const l of localSpi.listeners as Set<() => void>) l();

    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    assert.equal(h.switchSessionCalls.length, 1, "single physical reload");

    const lines = readSessionJsonl(h.sessionFile);
    assert.equal(lines.filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length, 0, "markers cleaned");
    assert.equal(
      lines.filter((e) => e.customType === "enhanced-tree-compaction-idmap").length >= 1,
      true,
      "idmap preserved for branch-memory coordinate recovery",
    );
    assert.equal(
      lines.filter((e) => e.type === "branch_summary" || e.type === "compaction").length,
      2,
      "both intervals physically compacted",
    );
    const summaries = lines
      .filter((e) => e.type === "branch_summary" || e.type === "compaction")
      .map((e) => String((e as any).summary ?? ""));
    assert.equal(summaries.length, 2);
    assert.ok(
      summaries.some((s) => s.includes("Pseudo-compact summary text #1")) &&
        summaries.some((s) => s.includes("Pseudo-compact summary text #2")),
      "both distinct summary texts preserved independently",
    );
    const states = lines.filter((e) => e.customType === DEFAULT_OVERWRITE_CUSTOM_TYPES[0]!);
    assert.equal(states.length, 1, "latest delegation-state retained");
    assert.deepEqual(states[0]!.data, { generation: "latest" });

    const byId = new Map(lines.filter((e) => typeof e.id === "string").map((e) => [e.id as string, e]));
    const children = new Set<string>();
    for (const e of lines) {
      if (typeof e.parentId === "string") {
        assert.ok(byId.has(e.parentId), `orphan parent ${e.parentId}`);
        children.add(e.parentId);
      }
    }
    const leaves = lines.filter(
      (e) => e.type !== "session" && typeof e.id === "string" && !children.has(e.id as string),
    );
    assert.equal(leaves.length, 1, "no side branches survive");
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")?.lines, undefined, "aboveEditor cleared");
    assert.equal(h.statuses.size, 0, "bottom status bar never carries Pending prune");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
    await waitUntil(
      () => h.notices.some((n) => n.message.includes("Pending prune: 0")),
      PSEUDO_COMPACT_DEBOUNCE_MS + 8000,
    );
    assert.ok(h.notices.some((n) => n.message.includes("Pending prune: 0")));
  } finally {
    h.dispose();
  }
}

test("M1034-E9: 2+ pseudo-compact intervals converge in forward order", async () => {
  await assertMultiIntervalConvergence(false);
});

test("M1034-E10: 2+ pseudo-compact intervals converge in reverse recording order", async () => {
  await assertMultiIntervalConvergence(true);
});

test("M1034-E11: loading order reversal (enhanced-tree before intersession-bridge SPI) works end-to-end", async () => {
  let busy = true;
  const h = createHarness({ activityBusy: () => busy, deferBridge: true });
  try {
    const u1 = h.ctx.sessionManager.appendMessage({ role: "user", content: "First", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("First reply"));
    const u2 = h.ctx.sessionManager.appendMessage({ role: "user", content: "Second", timestamp: Date.now() });
    h.ctx.sessionManager.appendMessage(makeAssistant("Second reply"));
    h.startSession();

    // Before bridge registration: no active child agents, no bridge-owned footer.
    const localSpi = h.attachBridgeSpi();
    localSpi.hasNonIdleOnlineWorkers = () => busy;
    localSpi.getOnlineWorkersActivity = () => ({
      hasNonIdleOnlineWorkers: busy,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: busy ? 1 : 0,
      nonIdleWorkers: busy ? ["leaf"] : [],
    });

    await h.pi.commands.get("enhanced-tree")!("prune", h.ctx);
    assert.ok(
      h.notices.some((n) => n.message.includes("Active child agents") && n.message.includes("direct physical prune is disabled")),
      "late-registered bridge must gate physical prune",
    );

    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);
    assert.equal(extractPseudoCompactRecords(h.ctx.sessionManager.getBranch()).length, 1);
    assert.equal(h.widgets.get("enhanced-tree-pending-prune")?.placement, "aboveEditor");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 1);

    busy = false;
    assert.ok(localSpi.listeners.size > 0, "bridge activity subscription must be attached on session_start");
    for (const l of localSpi.listeners as Set<() => void>) l();
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    assert.equal(h.switchSessionCalls.length, 1, "late-registered bridge activity triggers auto convergence");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M1034-E12: tool-span boundary snapping widening into an existing pseudo-compact interval is rejected", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const sm = h.ctx.sessionManager;
    const u1 = sm.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
    const a1 = sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a" } }],
      api: "openai-responses",
      provider: "test-provider",
      model: "test-model",
      usage: { input: 1, output: 1, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: Date.now(),
    } as any);
    const r1 = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-1",
      content: [{ type: "text", text: "tool output" }],
      isError: false,
      timestamp: Date.now(),
    } as any);
    const u2 = sm.appendMessage({ role: "user", content: "After tool", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("Final reply"));
    h.startSession();

    await h.pi.commands.get("enhanced-compact")!(`${u1} ${a1}`, h.ctx);
    assert.equal(extractPseudoCompactRecords(sm.getBranch()).length, 1);

    const before = readFileSync(h.sessionFile, "utf8");
    // Selection starts at r1 (outside the pseudo-compact interval), but snapping widens
    // upward to include a1(toolCall) inside it, so the second validation must reject.
    await h.pi.commands.get("enhanced-compact")!(`${r1} ${u2}`, h.ctx);
    assert.equal(readFileSync(h.sessionFile, "utf8"), before, "snapped overlap must not append a marker");
    assert.equal(extractPseudoCompactRecords(sm.getBranch()).length, 1);
    assert.ok(h.notices.some((n) => n.message.includes("Pseudo-compact bypass rule")));
  } finally {
    h.dispose();
  }
});

function stagingFilesFor(sessionFile: string): string[] {
  const dir = dirname(sessionFile);
  const prefix = `${basename(sessionFile)}.m1034-staging-`;
  return (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.startsWith(prefix));
}

async function setupTwoIntervalHarness(options: {
  cancelSubprocessCall?: (index: number) => boolean;
  failSubprocessCall?: (index: number) => boolean;
  onSubprocessCall?: (index: number) => void;
  draft?: () => string;
  activityBusy?: () => boolean;
  withHoldQueueSpi?: boolean;
  holdQueuePending?: () => boolean;
} = {}): Promise<{ h: Harness; localSpi: any; setBusy: (value: boolean) => void; originalBytes: string }> {
  let busy = true;
  let convergenceArmed = false;
  const isBusy = () => (options.activityBusy ? options.activityBusy() : busy);
  const h = createHarness({
    activityBusy: isBusy,
    draft: options.draft,
    withHoldQueueSpi: options.withHoldQueueSpi,
    holdQueuePending: options.holdQueuePending,
    cancelSubprocessCall: options.cancelSubprocessCall
      ? (index) => convergenceArmed && Boolean(options.cancelSubprocessCall!(index))
      : undefined,
    failSubprocessCall: options.failSubprocessCall
      ? (index) => convergenceArmed && Boolean(options.failSubprocessCall!(index))
      : undefined,
    onSubprocessCall: options.onSubprocessCall
      ? (index) => {
          if (convergenceArmed) options.onSubprocessCall!(index);
        }
      : undefined,
  });
  const sm = h.ctx.sessionManager;
  const a1 = sm.appendMessage({ role: "user", content: "Turn 1", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 1"));
  const a2 = sm.appendMessage({ role: "user", content: "Turn 2", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 2"));
  const a3 = sm.appendMessage({ role: "user", content: "Turn 3", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 3"));
  const a4 = sm.appendMessage({ role: "user", content: "Turn 4", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply 4"));
  h.startSession();

  await h.pi.commands.get("enhanced-compact")!(`${a1} ${a2}`, h.ctx);
  await h.pi.commands.get("enhanced-compact")!(`${a3} ${a4}`, h.ctx);
  assert.equal(extractPseudoCompactRecords(sm.getBranch()).length, 2, "two markers staged");

  const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
  localSpi.hasNonIdleOnlineWorkers = isBusy;
  localSpi.getOnlineWorkersActivity = () => ({
    hasNonIdleOnlineWorkers: isBusy(),
    onlineWorkerCount: 1,
    nonIdleWorkerCount: isBusy() ? 1 : 0,
    nonIdleWorkers: isBusy() ? ["leaf"] : [],
  });
  const setBusy = (value: boolean) => {
    busy = value;
    for (const l of localSpi.listeners as Set<() => void>) l();
  };
  const originalBytes = readFileSync(h.sessionFile, "utf8");
  h.resetSubprocessCalls();
  convergenceArmed = true;
  return { h, localSpi, setBusy, originalBytes };
}

test("M1034-E13: P1-A staging aborts on 2nd compact round failure, leaves original session intact, and retries cleanly", async () => {
  let cancelRound2 = true;
  let round2Reached = false;
  const { h, localSpi, setBusy, originalBytes } = await setupTwoIntervalHarness({
    onSubprocessCall: (index) => {
      if (index === 2) round2Reached = true;
    },
    cancelSubprocessCall: (index) => cancelRound2 && index === 2,
  });
  try {
    setBusy(false);
    await waitUntil(() => round2Reached, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    await waitUntil(() => stagingFilesFor(h.sessionFile).length === 0, 5000);
    assert.equal(h.switchSessionCalls.length, 0, "no reload on aborted staging");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "original sessionFile untouched by failed 2nd round");
    assert.equal(extractPseudoCompactRecords(readSessionJsonl(h.sessionFile) as any).length, 2, "both markers preserved");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "no residual staging files");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 2, "Pending prune stays at 2");
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /Pending prune: 2/);

    // Restore normal operation and trigger a fresh state change so retry proceeds.
    cancelRound2 = false;
    setBusy(true);
    setBusy(false);
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    assert.equal(h.switchSessionCalls.length, 1, "retry converges in one shot");
    const lines = readSessionJsonl(h.sessionFile);
    assert.equal(lines.filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length, 0, "markers cleaned");
    assert.equal(lines.filter((e) => e.type === "branch_summary" || e.type === "compaction").length, 2, "both intervals compacted");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "staging consumed/cleaned");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M1034-E14: P1-A staging aborts before final commit on draft/busy, then converges after recovery", async () => {
  let draft = "";
  let injectDraftAtFinalPrune = true;
  let injectBusyAtFinalPrune = false;
  let busyInjected = false;
  const { h, localSpi, setBusy, originalBytes } = await setupTwoIntervalHarness({
    draft: () => draft,
    onSubprocessCall: (index) => {
      // The 3rd subprocess call is the final prune on staging.
      if (index === 3 && injectDraftAtFinalPrune) {
        draft = "unsent draft typed during settlement";
      }
      if (index === 3 && injectBusyAtFinalPrune) {
        busyInjected = true;
        setBusy(true);
      }
    },
  });
  try {
    setBusy(false);
    await waitUntil(
      () => localSpi.getPendingPseudoCompactNotice().deferredByDraft === true,
      PSEUDO_COMPACT_DEBOUNCE_MS + 10000,
    );
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(h.switchSessionCalls.length, 0, "no reload when draft appeared before commit");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "original sessionFile untouched");
    assert.equal(extractPseudoCompactRecords(readSessionJsonl(h.sessionFile) as any).length, 2, "both markers preserved");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "staging cleaned");
    assert.match(h.widgets.get("enhanced-tree-pending-prune")!.lines![0]!, /deferred/);

    // Phase 2: clear draft, reset call counter, then make workers busy at the final prune stage.
    draft = "";
    injectDraftAtFinalPrune = false;
    injectBusyAtFinalPrune = true;
    h.resetSubprocessCalls();
    setBusy(true);
    setBusy(false);
    await waitUntil(() => busyInjected, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    await waitUntil(() => stagingFilesFor(h.sessionFile).length === 0, 5000);
    assert.equal(localSpi.hasNonIdleOnlineWorkers(), true, "busy must be genuinely active at final prune");
    assert.equal(h.switchSessionCalls.length, 0, "busy transition never commits staging");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "original sessionFile still untouched");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "staging cleaned on busy abort");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 2, "Pending prune stays at 2");

    // Recover: clear busy/injections; convergence resumes automatically.
    injectBusyAtFinalPrune = false;
    setBusy(false);
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    assert.equal(h.switchSessionCalls.length, 1);
    const lines = readSessionJsonl(h.sessionFile);
    assert.equal(lines.filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length, 0);
    assert.equal(lines.filter((e) => e.type === "branch_summary" || e.type === "compaction").length, 2);
    assert.equal(stagingFilesFor(h.sessionFile).length, 0);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M1034-E15: P1-A staging catch/backoff on real subprocess error preserves original and retries", async () => {
  let failRound2 = true;
  const { h, localSpi, setBusy, originalBytes } = await setupTwoIntervalHarness({
    failSubprocessCall: (index) => failRound2 && index === 2,
  });
  try {
    setBusy(false);
    await waitUntil(
      () => h.notices.some((n) => n.message.includes("Pseudo-compact auto-settlement failed (1/3")),
      PSEUDO_COMPACT_DEBOUNCE_MS + 10000,
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(h.switchSessionCalls.length, 0, "no reload on error backoff");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "original sessionFile untouched by error");
    assert.equal(extractPseudoCompactRecords(readSessionJsonl(h.sessionFile) as any).length, 2, "both markers preserved");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "staging cleaned on error");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 2);

    failRound2 = false;
    setBusy(true);
    setBusy(false);
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    assert.equal(h.switchSessionCalls.length, 1);
    assert.equal(readSessionJsonl(h.sessionFile).filter((e) => e.customType === PSEUDO_COMPACT_CUSTOM_TYPE).length, 0);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M1034-E16: P1-2 cross-generation shutdown/new session_start makes in-flight convergence exit silently", async () => {
  let switched = false;
  const { h, localSpi, setBusy, originalBytes } = await setupTwoIntervalHarness({
    onSubprocessCall: (index) => {
      if (index === 2 && !switched) {
        switched = true;
        const statuses = new Map<string, string | undefined>();
        const widgets = new Map<string, string[] | undefined>();
        const newCtx = {
          ...h.ctx,
          sessionManager: SessionManager.open(h.sessionFile),
          ui: {
            ...h.ctx.ui,
            setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
            setWidget: (key: string, lines: string[] | undefined) => widgets.set(key, lines),
          },
        };
        h.fireEvent("session_shutdown", { reason: "shutdown" });
        h.fireEvent("session_start", { reason: "resume" }, newCtx);
        (h as any).newGenerationSnapshot = () => ({
          statuses: [...statuses.entries()],
          widgets: [...widgets.entries()],
          notices: h.notices.length,
        });
        (h as any).newCtx = newCtx;
      }
    },
  });
  try {
    setBusy(false);
    await waitUntil(() => switched, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    // Keep the new generation busy so only the stale in-flight run could possibly change state.
    setBusy(true);
    const snapshot = (h as any).newGenerationSnapshot();
    // Wait past the old run's remaining staging work + 2s debounce window.
    await new Promise((r) => setTimeout(r, PSEUDO_COMPACT_DEBOUNCE_MS + 2500));
    assert.deepEqual((h as any).newGenerationSnapshot(), snapshot, "stale run must not touch new generation UI state");
    assert.equal(h.switchSessionCalls.length, 0, "stale run must never reload");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "stale run must never alter session file");
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "stale run staging cleaned");
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 2, "pending notice stays untouched");
    assert.ok(
      !h.notices.some((n) => n.message.includes("Pseudo-compact auto-settlement failed")),
      "stale run must not emit error notices",
    );
  } finally {
    h.dispose();
  }
});

test("M105b-E1: heldQueueCount syncs to BridgeSpiRegistry in real time (0->1, 1->2, count=0 anomaly, 1->0) even when bridge owns aboveEditor", async () => {
  let busy = true;
  let holdCount = 0;
  let anomalyZeroCount = false;
  const h = createHarness({
    activityBusy: () => busy,
    bridgeOwnsAboveEditor: true,
    withHoldQueueSpi: true,
    holdQueuePending: () => holdCount > 0,
    holdQueueCount: () => (anomalyZeroCount ? 0 : holdCount),
    // Mimic a strict BridgeSpiRegistry field whitelist: only { pendingCount, deferredByDraft }
    // are persisted by getPendingPseudoCompactNotice (NOT a pass-through object).
    strictNoticeWhitelist: true,
  });
  try {
    const sm = h.ctx.sessionManager;
    const u1 = sm.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("A reply"));
    const u2 = sm.appendMessage({ role: "user", content: "B", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("B reply"));
    h.startSession();
    await h.pi.commands.get("enhanced-compact")!(`${u1} ${u2}`, h.ctx);

    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    const notifyActivity = () => {
      for (const l of localSpi.listeners as Set<() => void>) l();
    };
    assert.equal(h.widgets.get("enhanced-tree-pending-prune"), undefined, "bridge owns aboveEditor so enhanced-tree mounts no own widget");

    // Workers become idle with an empty hold queue -> debounce begins.
    busy = false;
    notifyActivity();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.switchSessionCalls.length, 0);

    // 0 -> 1 while debounce is pending: hold-queue event alone must synchronously
    // publish a notice containing heldQueueCount: 1 and cancel the debounce.
    holdCount = 1;
    localSpi.noticeCalls.length = 0;
    localSpi.notifyHoldQueueChanged();
    assert.equal(localSpi.noticeCalls.length > 0, true, "hold queue change must synchronously sync notice");
    const notice1 = localSpi.noticeCalls[localSpi.noticeCalls.length - 1]!;
    assert.equal(notice1.deferredByDraft, true);
    assert.equal(notice1.heldQueueCount, 1, "setPendingPseudoCompactNotice payload must carry heldQueueCount=1");
    assert.match(formatPendingPseudoCompactAboveEditor(notice1)!, /deferred: held\/unsent draft/);
    assert.deepEqual(
      localSpi.getPendingPseudoCompactNotice(),
      { pendingCount: 1, deferredByDraft: true },
      "whitelist mock persists only { pendingCount, deferredByDraft } (not pass-through)",
    );

    // 1 -> 2 with deferredByDraft unchanged and pendingAboveEditorMounted=false:
    // only lastSyncedHeldQueueCount differs, which must still trigger syncPendingNotice.
    holdCount = 2;
    localSpi.noticeCalls.length = 0;
    localSpi.notifyHoldQueueChanged();
    assert.equal(localSpi.noticeCalls.length > 0, true, "heldQueueCount 1->2 alone must trigger setPendingPseudoCompactNotice");
    const notice2 = localSpi.noticeCalls[localSpi.noticeCalls.length - 1]!;
    assert.equal(notice2.deferredByDraft, true);
    assert.equal(notice2.heldQueueCount, 2);
    assert.match(formatPendingPseudoCompactAboveEditor(notice2)!, /deferred: held\/unsent draft/);

    // Anomalous SPI returning count=0 while hasPendingHoldQueue() is true must
    // still publish a held/unsent draft deferred notice.
    anomalyZeroCount = true;
    localSpi.noticeCalls.length = 0;
    localSpi.notifyHoldQueueChanged();
    assert.ok(localSpi.noticeCalls.length > 0, "anomalous count change must sync notice");
    const anomalyNotice = localSpi.noticeCalls[localSpi.noticeCalls.length - 1]!;
    assert.equal(anomalyNotice.deferredByDraft, true);
    assert.match(formatPendingPseudoCompactAboveEditor(anomalyNotice)!, /deferred: held\/unsent draft/);

    // Still blocked after a full debounce window -> no auto convergence happened.
    await new Promise((r) => setTimeout(r, PSEUDO_COMPACT_DEBOUNCE_MS + 400));
    assert.equal(h.switchSessionCalls.length, 0, "pending hold queue must block auto convergence past debounce");

    // 1 (or anomalous held) -> 0: queue cleared, sync fires immediately and convergence resumes.
    anomalyZeroCount = false;
    holdCount = 0;
    localSpi.noticeCalls.length = 0;
    localSpi.notifyHoldQueueChanged();
    assert.ok(localSpi.noticeCalls.length > 0);
    assert.equal(localSpi.noticeCalls[localSpi.noticeCalls.length - 1]!.deferredByDraft, false);
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M105b-E2: hold-queue SPI subscription lifecycle, duplicate start, bridge reload and non-function unsub handling", () => {
  const withSpi = createHarness({
    withHoldQueueSpi: true,
    holdQueuePending: () => true,
  });
  const g = globalThis as Record<symbol, unknown>;
  let holdSpi: any;
  try {
    holdSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    withSpi.startSession();
    withSpi.startSession(); // duplicate session_start must never double-subscribe
    assert.equal(holdSpi.holdQueueListeners.size, 1, "repeated session_start keeps exactly 1 hold listener");
    assert.equal(holdSpi.listeners.size, 1, "repeated session_start keeps exactly 1 activity listener");
  } finally {
    withSpi.dispose();
  }
  assert.equal(holdSpi.holdQueueListeners.size, 0, "session_shutdown unsubscribes hold queue listener");

  // Bridge unload & reload: replacing globalThis[BRIDGE_ACTIVITY_SYMBOL] must
  // move the linked subscription onto the new SPI and detach the stale SPI.
  const oldListeners = new Set<() => void>();
  const makeSpi = (listeners: Set<() => void>, value: () => boolean) => ({
    hasPendingHoldQueue: value,
    getHoldQueueCount: () => (value() ? 1 : 0),
    subscribeHoldQueueChanged: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  const oldSpi = makeSpi(oldListeners, () => true);
  g[BRIDGE_ACTIVITY_SYMBOL] = oldSpi;
  const linked = readLinkedBridgeActivity();
  let notifications = 0;
  try {
    const unsub = linked.subscribeHoldQueueChanged(() => {
      notifications++;
    });
    assert.equal(oldListeners.size, 1);

    // Unmount bridge (symbol removed) then remount a fresh BridgeSpiRegistry SPI.
    delete g[BRIDGE_ACTIVITY_SYMBOL];
    assert.equal(linked.hasPendingHoldQueue(), false);
    assert.equal(oldListeners.size, 0, "stale hold subscription detached when bridge unloads");

    const newListeners = new Set<() => void>();
    const newSpi = makeSpi(newListeners, () => true);
    g[BRIDGE_ACTIVITY_SYMBOL] = newSpi;
    assert.equal(linked.hasPendingHoldQueue(), true);
    assert.equal(newListeners.size, 1, "re-attaches to the newly mounted BridgeSpiRegistry");
    for (const fn of [...newListeners]) fn();
    assert.equal(notifications, 1, "new SPI notifications reach the subscriber");
    unsub();
    assert.equal(newListeners.size, 0, "unsubscribing cleans up new SPI registration");
  } finally {
    delete g[BRIDGE_ACTIVITY_SYMBOL];
  }

  // Non-function return from subscribeHoldQueueChanged: never cached as attached handle.
  let nonFnCalls = 0;
  g[BRIDGE_ACTIVITY_SYMBOL] = {
    hasPendingHoldQueue: () => false,
    subscribeHoldQueueChanged: (_fn: () => void) => {
      nonFnCalls++;
      return undefined as unknown as () => void;
    },
  };
  try {
    const linkedNonFn = readLinkedBridgeActivity();
    const unsubA = linkedNonFn.subscribeHoldQueueChanged(() => {});
    assert.equal(typeof unsubA, "function");
    assert.doesNotThrow(() => unsubA(), "non-function handle must never be invoked as a function");
    const unsubB = linkedNonFn.subscribeHoldQueueChanged(() => {});
    assert.equal(nonFnCalls, 2, "non-function return is not treated as an already-attached subscription");
    unsubB();
  } finally {
    delete g[BRIDGE_ACTIVITY_SYMBOL];
  }

  // Graceful degradation: bridge SPI without any optional hold-queue methods.
  const plain = createHarness({});
  try {
    plain.startSession();
    const bridge = readLinkedBridgeActivity();
    assert.equal(bridge.hasPendingHoldQueue(), false);
    assert.equal(bridge.getHoldQueueCount(), 0);
    const unsub = bridge.subscribeHoldQueueChanged(() => {});
    assert.equal(typeof unsub, "function");
    unsub();
  } finally {
    plain.dispose();
  }

  // Notice formatting distinguishes held-queue deferral while staying compatible with draft text.
  assert.match(
    formatPendingPseudoCompactAboveEditor({ pendingCount: 1, deferredByDraft: true, heldQueueCount: 2 })!,
    /deferred: held\/unsent draft/,
  );
  assert.match(
    formatPendingPseudoCompactAboveEditor({ pendingCount: 1, deferredByDraft: true, heldQueueCount: 0, deferredByHold: true })!,
    /deferred: held\/unsent draft/,
  );
  assert.match(
    formatPendingPseudoCompactAboveEditor({ pendingCount: 1, deferredByDraft: true })!,
    /deferred: unsent draft/,
  );
});

test("M105b-E3: convergenceStillSafe aborts mid-staging commit when hasPendingHoldQueue() flips true, then recovers", async () => {
  let holdPending = false;
  let injectHoldAtFinalPrune = true;
  let holdInjected = false;
  const { h, localSpi, setBusy, originalBytes } = await setupTwoIntervalHarness({
    withHoldQueueSpi: true,
    holdQueuePending: () => holdPending,
    onSubprocessCall: (index) => {
      // 3rd subprocess call = final prune on staging; hold appears right before commit.
      if (index === 3 && injectHoldAtFinalPrune) {
        holdInjected = true;
        holdPending = true;
      }
    },
  });
  try {
    setBusy(false);
    await waitUntil(() => holdInjected, PSEUDO_COMPACT_DEBOUNCE_MS + 10000);
    await waitUntil(() => localSpi.getPendingPseudoCompactNotice().deferredByDraft === true, 5000);
    await new Promise((r) => setTimeout(r, 300));

    assert.equal(h.switchSessionCalls.length, 0, "mid-staging hold queue must abort before commit");
    assert.equal(readFileSync(h.sessionFile, "utf8"), originalBytes, "original sessionFile untouched");
    assert.equal(
      extractPseudoCompactRecords(readSessionJsonl(h.sessionFile) as any).length,
      2,
      "both pseudo-compact markers preserved",
    );
    assert.equal(stagingFilesFor(h.sessionFile).length, 0, "staging file cleaned up after abort");
    const widgetLine = h.widgets.get("enhanced-tree-pending-prune")?.lines?.[0] ?? "";
    assert.match(widgetLine, /deferred: held\/unsent draft/);

    // Recovery: clear hold queue -> automatic convergence completes.
    injectHoldAtFinalPrune = false;
    holdPending = false;
    h.resetSubprocessCalls();
    localSpi.notifyHoldQueueChanged();
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    assert.equal(localSpi.getPendingPseudoCompactNotice().pendingCount, 0);
  } finally {
    h.dispose();
  }
});

test("M10.6: subtree deletion is blocked while online child agents are active", async () => {
  const h = createHarness({ activityBusy: () => true });
  try {
    const sm = h.ctx.sessionManager;
    const u1 = sm.appendMessage({ role: "user", content: "A", timestamp: Date.now() });
    sm.appendMessage(makeAssistant("A reply"));
    h.startSession();
    await h.pi.commands.get("enhanced-tree")!(`delete-subtree ${u1}`, h.ctx);
    assert.ok(
      h.notices.some((n) =>
        n.message.includes("Active child agents detected: deleting a subtree is disabled"),
      ),
      "online child gate must block subtree deletion",
    );
    assert.equal(h.switchSessionCalls.length, 0);
  } finally {
    h.dispose();
  }
});

test("M10.6: runAutoConvergence resets deferredByHold and preserves compaction idmap entries", async () => {
  let busy = true;
  let hold = false;
  const h = createHarness({
    activityBusy: () => busy,
    withHoldQueueSpi: true,
    holdQueuePending: () => hold,
    holdQueueCount: () => (hold ? 1 : 0),
  });
  try {
    const sm = h.ctx.sessionManager;
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      ids.push(sm.appendMessage({ role: "user", content: `Turn ${i} premise`, timestamp: Date.now() }));
      ids.push(sm.appendMessage(makeAssistant(`Turn ${i} reply`)));
    }
    h.startSession();
    await h.pi.commands.get("enhanced-compact")!(`${ids[0]} ${ids[2]}`, h.ctx);
    const localSpi = (globalThis as Record<symbol, any>)[BRIDGE_ACTIVITY_SYMBOL];
    busy = false;
    hold = true;
    localSpi.notifyHoldQueueChanged?.();
    await waitUntil(
      () => (localSpi.getPendingPseudoCompactNotice() as PendingPseudoCompactNotice).deferredByHold === true,
      5000,
    );
    hold = false;
    localSpi.notifyHoldQueueChanged?.();
    await waitUntil(() => h.switchSessionCalls.length === 1, PSEUDO_COMPACT_DEBOUNCE_MS + 12000);
    const notice = localSpi.getPendingPseudoCompactNotice() as PendingPseudoCompactNotice;
    assert.equal(notice.pendingCount, 0);
    assert.equal(notice.deferredByHold, undefined, "deferredByHold must be cleared after convergence");
    const lines = readSessionJsonl(h.sessionFile);
    assert.ok(
      lines.filter((e) => e.customType === "enhanced-tree-compaction-idmap").length >= 1,
      "idmap entries must survive automatic physical prune",
    );
  } finally {
    h.dispose();
  }
});

test("M10.6: bridge SPI proxy invokes subscribe methods with the SPI instance as this", () => {
  const g = globalThis as Record<symbol, unknown>;
  const previous = g[BRIDGE_ACTIVITY_SYMBOL];

  class StatefulBridgeSpi {
    private readonly onlineListeners = new Set<() => void>();
    private readonly holdListeners = new Set<() => void>();
    holdPending = false;

    hasNonIdleOnlineWorkers(): boolean {
      void this.onlineListeners;
      return false;
    }

    hasPendingHoldQueue(): boolean {
      void this.holdListeners;
      return this.holdPending;
    }

    subscribeOnlineActivityChanged(listener: () => void): () => void {
      this.onlineListeners.add(listener);
      return () => {
        this.onlineListeners.delete(listener);
      };
    }

    subscribeHoldQueueChanged(listener: () => void): () => void {
      this.holdListeners.add(listener);
      return () => {
        this.holdListeners.delete(listener);
      };
    }

    notifyOnline(): void {
      for (const l of [...this.onlineListeners]) l();
    }

    notifyHold(): void {
      for (const l of [...this.holdListeners]) l();
    }

    counts(): { online: number; hold: number } {
      return { online: this.onlineListeners.size, hold: this.holdListeners.size };
    }
  }

  const spi = new StatefulBridgeSpi();
  g[BRIDGE_ACTIVITY_SYMBOL] = spi;
  try {
    const linked = readLinkedBridgeActivity();
    let onlineNotified = 0;
    let holdNotified = 0;
    // Registering external listeners triggers ensureSubscribed/ensureHoldSubscribed,
    // which must invoke spi.subscribe* with `this === spi`.
    const unsubOnline = linked.subscribeOnlineActivityChanged(() => {
      onlineNotified++;
    });
    const unsubHold = linked.subscribeHoldQueueChanged(() => {
      holdNotified++;
    });
    assert.equal(linked.hasNonIdleOnlineWorkers(), false);
    assert.equal(linked.hasPendingHoldQueue(), false);
    assert.deepEqual(spi.counts(), { online: 1, hold: 1 }, "subscribe methods ran with this bound to spi");

    spi.notifyOnline();
    spi.notifyHold();
    assert.ok(onlineNotified >= 1);
    assert.ok(holdNotified >= 1);

    unsubOnline();
    unsubHold();
    assert.deepEqual(spi.counts(), { online: 0, hold: 0 }, "unsubscribe cleans up listeners on spi");
  } finally {
    if (previous === undefined) delete g[BRIDGE_ACTIVITY_SYMBOL];
    else g[BRIDGE_ACTIVITY_SYMBOL] = previous;
  }
});
