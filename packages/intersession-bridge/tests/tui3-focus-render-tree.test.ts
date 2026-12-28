import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  setKittyProtocolActive,
  VStack,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  buildVisibleTreeRows,
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  DEFAULT_TOOL_FOLD_LINES,
  matchesSessionTreeToggleKey,
  MessageStreamRowCache,
  shouldFocusTreeOnArrowDown,
  suspendInactiveHostRender,
  type DelegationPanelData,
  type SessionFullscreenOptions,
  type SuspendedHostRender,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";

const ROOT = "rootActor";
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";
const CTRL_ALT_O = "\u001b\u000f";
const CTRL_O = "\u000f";

function theme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

interface FakeTui extends TUI {
  renderCalls: number;
  renderRequests: Array<boolean | undefined>;
  focusedComponent?: unknown;
  children: Component[];
  layoutRoot?: Component;
  invalidateCalls: number;
}

function fakeTui(rows = 40, cols = 100): FakeTui {
  const tui = {
    requestRender: (force?: boolean) => { tui.renderRequests.push(force); },
    render: () => tui.children.flatMap((child) => child.render(100)),
    setFocus: (component: unknown) => { tui.focusedComponent = component; },
    invalidate: () => { tui.invalidateCalls += 1; },
    renderCalls: 0,
    renderRequests: [] as Array<boolean | undefined>,
    invalidateCalls: 0,
    children: [] as Component[],
    terminalHeight: rows,
    terminal: { rows, cols },
  } as unknown as FakeTui;
  return tui;
}

function makeEntry(
  name: string,
  overrides: {
    parent?: string;
    status?: WorkerStatus;
    lifecycle?: WorkerBinding["lifecycle"];
    profile?: string;
    lines?: string[];
    messageCount?: number;
    stateUpdatedAt?: number;
  } = {},
): WorkerPanelEntry {
  const now = 1_700_000_000_000;
  const binding: WorkerBinding = {
    name,
    cwd: "/tmp/work",
    cliPath: "cli.js",
    profileDir: "/tmp/work",
    status: overrides.status ?? "running_tool",
    ...(overrides.lifecycle ? { lifecycle: overrides.lifecycle } : {}),
    profile: overrides.profile ?? "builder",
    backend: "pi-rpc",
    parent: overrides.parent ?? ROOT,
    depth: 1,
    children: [],
    tools: ["read"],
    model: "mock-model",
    thinkingLevel: "high",
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: overrides.stateUpdatedAt ?? now,
    contextUsage: { usedTokens: 1000, contextWindow: 100_000, percent: 1, updatedAt: now },
    messageCount: overrides.messageCount ?? 2,
  };
  return {
    binding,
    live: {
      worker: name,
      taskId: "T-1",
      activity: "working",
      lines: overrides.lines ?? [],
      updatedAt: now,
      runStartedAt: now - 1000,
    },
  };
}

function makeSummary(entries: WorkerPanelEntry[]): DelegationStatusSummary {
  return {
    enabled: true,
    epoch: 1,
    deleted: false,
    active: entries.filter((e) => e.binding.status === "running_tool" || e.binding.status === "waiting_llm").length,
    pendingIdle: entries.filter((e) => e.binding.status === "pending_idle").length,
    completeIdle: entries.filter((e) => e.binding.status === "idle").length,
    ready: 0,
    offline: entries.filter((e) => e.binding.status === "offline").length,
    error: entries.filter((e) => e.binding.status === "error").length,
    totalWorkers: entries.length,
    latestUpdatedAt: 1_700_000_000_000,
  };
}

interface Harness {
  state: {
    entries: WorkerPanelEntry[];
    activeTarget: string;
    suppressed: boolean;
    maxVisibleRows: number;
  };
  listeners: Set<() => void>;
  emit: () => void;
  component: ReturnType<typeof createSessionFullscreenComponent>;
  closed: () => boolean;
  rootSwitches: number;
  focusReturns: number;
  selects: string[];
}

function createFullscreenHarness(
  initialTarget: string,
  entries: WorkerPanelEntry[],
  history: (worker: string) => string[] = () => [],
): Harness {
  const state = {
    entries,
    activeTarget: initialTarget,
    suppressed: false,
    maxVisibleRows: 8,
  };
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => { listeners.delete(l); };
  };
  const getData = (): DelegationPanelData => ({
    summary: makeSummary(state.entries),
    workers: state.entries,
    expanded: true,
    tailLines: 5,
    maxVisibleRows: state.maxVisibleRows,
    rootActor: ROOT,
    rootBusy: false,
    activeSessionTarget: state.activeTarget,
    suppressed: state.suppressed,
  });
  let closed = false;
  let rootSwitches = 0;
  let focusReturns = 0;
  const selects: string[] = [];
  const tui = fakeTui();
  const options: SessionFullscreenOptions = {
    initialTarget,
    getRootActor: () => ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries: () => state.entries,
    getTreeData: getData,
    getActiveTarget: () => state.activeTarget,
    setActiveTarget: (target) => { state.activeTarget = target; emit(); },
    onSwitchToRoot: () => { rootSwitches += 1; state.activeTarget = ROOT; },
    onReturnFocus: () => { focusReturns += 1; },
    onDirectSteer: async (worker, instruction) => ({
      worker, instruction, at: 0, recentLines: [], memoTargets: [], delivered: true,
    }),
    onAbort: async () => {},
    loadHistory: async (worker) => history(worker).map((text, index) => ({ role: "assistant", text, index, source: "file" as const })),
    subscribe,
  };
  const component = createSessionFullscreenComponent(tui, theme(), () => { closed = true; }, options);
  return {
    state,
    listeners,
    emit,
    component,
    closed: () => closed,
    get rootSwitches() { return rootSwitches; },
    get focusReturns() { return focusReturns; },
    selects,
  };
}

// ---------------------------------------------------------------------------
// P0-1: focus transfer, terminal key sequences, escape hatch to rootActor
// ---------------------------------------------------------------------------

test("P0-1 / P0-A: matchesSessionTreeToggleKey strictly requires Ctrl+Alt (modValue 7), never plain Ctrl (5)", () => {
  const variants = [
    CTRL_ALT_O,                 // legacy ESC + Ctrl+O (Windows ConPTY / VS Code)
    "\u001b[111;7u",            // Kitty/CSI-u lowercase o, Ctrl+Alt
    "\u001b[111;7:1u",          // CSI-u with press event
    "\u001b[79;7u",             // uppercase O codepoint (Windows / VS Code), Ctrl+Alt
    "\u001b[79;7:1u",
    "\u001b[27;7;111~",         // xterm modifyOtherKeys lowercase
    "\u001b[27;7;79~",          // xterm modifyOtherKeys uppercase
    "\u001b[111;71u",           // Ctrl+Alt + CapsLock(64)
    "\u001b[79;135u",           // Ctrl+Alt + NumLock(128)
    "\u001b[111;199u",          // Ctrl+Alt + CapsLock + NumLock
    "\u001b[27;71;111~",
  ];
  for (const data of variants) {
    assert.equal(matchesSessionTreeToggleKey(data), true, `toggle key should match ${JSON.stringify(data)}`);
  }
  assert.equal(matchesSessionTreeToggleKey(CTRL_ALT_O, "ctrl+alt+o"), true);
  assert.equal(matchesSessionTreeToggleKey("\u001b\u0002", "ctrl+alt+b"), true, "custom shortcut supported");
  const plainCtrlO = [
    CTRL_O,
    "\u001b[111;5u",            // plain Ctrl+O: must NOT be hijacked
    "\u001b[111;5:1u",
    "\u001b[79;5u",
    "\u001b[79;5:1u",
    "\u001b[27;5;111~",
    "\u001b[27;5;79~",
    "\r", ESC, "a", "\u001b[1;3o", "\u001b[A", "\u001b[111;3u",
  ];
  for (const data of plainCtrlO) {
    assert.equal(matchesSessionTreeToggleKey(data), false, `must not match ${JSON.stringify(data)}`);
  }
  // Kitty protocol active: legacy matchesKey would reject ESC+0x0f, but the toggle still works.
  setKittyProtocolActive(true);
  try {
    assert.equal(matchesSessionTreeToggleKey(CTRL_ALT_O), true, "legacy ESC-prefix still accepted with Kitty active");
    assert.equal(matchesSessionTreeToggleKey("\u001b[79;7u"), true);
    assert.equal(matchesSessionTreeToggleKey("\u001b[111;5u"), false, "plain Ctrl+O still not hijacked");
  } finally {
    setKittyProtocolActive(false);
  }
});

test("P0-1: shouldFocusTreeOnArrowDown handles empty, multiline and soft-wrapped draft cursor", () => {
  const base = {
    data: DOWN,
    hasFocusableNodes: true,
    isShowingAutocomplete: false,
    historyIndex: -1,
  };
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: [], cursor: { line: 0, col: 0 } }), true);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: [""], cursor: { line: 0, col: 0 } }), true);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["", ""], cursor: { line: 1, col: 0 } }), true);
  // Single logical line soft-wrapped across visual rows: cursor before end stays in editor.
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["x".repeat(200)], cursor: { line: 0, col: 120 } }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["x".repeat(200)], cursor: { line: 0, col: 200 } }), true);
  // Multi-line draft: only ArrowDown on last line at its end transfers focus.
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["a", "bc"], cursor: { line: 0, col: 1 } }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["a", "bc"], cursor: { line: 1, col: 1 } }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["a", "bc"], cursor: { line: 1, col: 2 } }), true);
});

test("P0-1: full escape chain from child Editor -> bottom tree -> rootActor done()", async () => {
  const h = createFullscreenHarness("alpha", [
    makeEntry("alpha", { status: "running_tool" }),
    makeEntry("beta", { status: "idle", parent: "alpha" }),
  ]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.component.focused, false, "initial focus on tree");

    // Toggle to child Editor with a legacy ConPTY sequence.
    h.component.handleInput!(CTRL_ALT_O);
    assert.equal(h.component.focused, true, "child Editor owns focus");
    for (const ch of "draft") h.component.handleInput!(ch);
    assert.ok(h.component.render!(100).join("\n").includes("draft"), "draft is visible in child Editor");

    // ArrowDown at end of draft transfers focus to bottom tree (not swallowed by Editor).
    h.component.handleInput!(DOWN);
    assert.equal(h.component.focused, false, "ArrowDown at draft end reaches tree");
    assert.ok(h.component.render!(100).some((line) => line.includes("❯") && line.includes("alpha")));

    // Escape inside the tree is a direct escape hatch: calls done(), no editor bounce.
    h.component.handleInput!(ESC);
    assert.equal(h.closed(), true, "Esc in tree calls done()");
    assert.equal(h.rootSwitches, 1, "onSwitchToRoot invoked");
    assert.equal(h.state.activeTarget, ROOT, "active target restored to rootActor");
  } finally {
    h.component.dispose!();
  }
});

test("P0-1: Kitty uppercase-O sequence toggles focus, tree Up/Enter on root closes view", async () => {
  const h = createFullscreenHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.component.handleInput!("\u001b[79;7u");
    assert.equal(h.component.focused, true, "CSI-u Ctrl+Alt uppercase O toggles into child Editor");
    h.component.handleInput!(ESC);
    assert.equal(h.closed(), false, "Esc in child Editor does not exit (no conflict with Editor)");
    assert.equal(h.component.focused, true, "Esc keeps focus in child Editor");

    h.component.handleInput!("\u001b[111;7:1u");
    assert.equal(h.component.focused, false, "CSI-u Ctrl+Alt lowercase o toggles back to tree");
    h.component.handleInput!(UP);
    assert.ok(h.component.render!(100).some((line) => line.includes("❯") && line.includes(ROOT)));
    h.component.handleInput!(ENTER);
    assert.equal(h.closed(), true, "Enter over Row 0 calls done()");
    assert.equal(h.rootSwitches, 1);
    assert.equal(h.state.activeTarget, ROOT);
  } finally {
    h.component.dispose!();
  }
});

test("P0-1: ArrowDown mid-draft stays in child Editor, hint text reflects focus owner", async () => {
  const h = createFullscreenHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(h.component.render!(100).join("\n").includes("Esc → root"));
    h.component.handleInput!(CTRL_ALT_O);
    assert.equal(h.component.focused, true);
    assert.ok(h.component.render!(100).join("\n").includes("↓ tree"), "editor hint advertises ↓ to tree");

    for (const ch of "ab\ncd") h.component.handleInput!(ch);
    // Cursor at end of first logical line ("ab"), not the last -> ArrowDown moves inside Editor.
    h.component.handleInput!("\u001b[A");
    h.component.handleInput!(DOWN);
    assert.equal(h.component.focused, true, "ArrowDown before last line stays in Editor");
    assert.equal(h.closed(), false);

    h.component.handleInput!(DOWN);
    assert.equal(h.component.focused, false, "ArrowDown at end of last line focuses tree");
  } finally {
    h.component.dispose!();
  }
});

test("P0-A: CSI-u plain Ctrl+O (modValue 5) folds/expands tools without switching focus", async () => {
  const longTool = Array.from({ length: DEFAULT_TOOL_FOLD_LINES + 6 }, (_, i) => `→ $ tool-line-${i}`);
  const h = createFullscreenHarness("alpha", [
    makeEntry("alpha", { status: "running_tool", lines: longTool }),
  ]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.component.focused, false, "initial focus on tree");
    const before = h.component.render!(100).join("\n");
    assert.ok(before.includes("Ctrl+O Expand"));
    assert.equal(before.includes("tool-line-12"), false);

    h.component.handleInput!("\u001b[111;5u");
    assert.equal(h.component.focused, false, "CSI-u plain Ctrl+O must not switch focus");
    const after = h.component.render!(100).join("\n");
    assert.ok(after.includes("tool-line-12"), "CSI-u plain Ctrl+O expands tools");
    assert.ok(after.includes("Ctrl+O Fold"));

    h.component.handleInput!("\u001b[79;5u");
    assert.equal(h.component.focused, false, "uppercase-O plain Ctrl+O must not switch focus");
    assert.equal(h.component.render!(100).join("\n").includes("tool-line-12"), false, "folds tools again");
  } finally {
    h.component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// P0-2: skip underlying rootActor history page during child view + row cache
// ---------------------------------------------------------------------------

interface HostLikeLayout {
  tui: FakeTui;
  counts: {
    chat: () => number;
    tree: () => number;
    active: () => number;
    footer: () => number;
  };
  bumpActive: () => void;
  hostEditor: Component;
  activeTreeWidget: Component;
  editorContainer: Container;
  widgetsBelow: Container;
  root: VStack;
  /** Top-level children for regular (non-layoutRoot) mode. */
  regularChildren: Component[];
}

/**
 * Faithful host shell: `fullscreenLayoutRoot` = VStack([transcript, dock]) where
 * transcript -> documentContainer -> chatContainer, and dock -> [pendingMessages,
 * status, widgetsAbove, editorContainer(hostEditor), widgetsBelow(activeTreeWidget),
 * footer]. Initially focusedComponent is activeTreeWidget (tree Enter -> openChildSessionView).
 */
function createHostLikeLayout(mode: "fullscreen" | "regular" = "fullscreen"): HostLikeLayout {
  const tui = fakeTui();
  let chatCalls = 0;
  let treeCalls = 0;
  let activeCalls = 0;
  let footerCalls = 0;
  const counting = (count: () => void, label: string): Component => ({
    render: (width: number) => { count(); return [label.padEnd(width, " ")]; },
    invalidate: () => {},
  });
  const chatContainer = new VStack([counting(() => { chatCalls += 1; }, "history-line")]);
  const documentContainer = new VStack([chatContainer]);
  const transcript = new Container();
  transcript.addChild(documentContainer);
  const pendingMessages = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  const hostEditor = counting(() => {}, "root-editor");
  const editorContainer = new Container();
  editorContainer.addChild(hostEditor);
  const activeTreeWidget = counting(() => { treeCalls += 1; }, "tree-row");
  const widgetsBelow = new Container();
  widgetsBelow.addChild(activeTreeWidget);
  const footer = counting(() => { footerCalls += 1; }, "footer");
  const dock = new VStack([pendingMessages, status, widgetsAbove, editorContainer, widgetsBelow, footer]);
  const root = new VStack([transcript, dock]);
  const regularChildren: Component[] = [
    documentContainer, pendingMessages, status, widgetsAbove, editorContainer, widgetsBelow, footer,
  ];
  if (mode === "fullscreen") {
    tui.layoutRoot = root;
    tui.children = [transcript, dock];
  } else {
    tui.children = regularChildren;
  }
  tui.focusedComponent = activeTreeWidget;
  return {
    tui,
    counts: {
      chat: () => chatCalls,
      tree: () => treeCalls,
      active: () => activeCalls,
      footer: () => footerCalls,
    },
    bumpActive: () => { activeCalls += 1; },
    hostEditor,
    activeTreeWidget,
    editorContainer,
    widgetsBelow,
    root,
    regularChildren,
  };
}

function fullscreenOptionsFor(host: HostLikeLayout, target: string): SessionFullscreenOptions {
  const entries = [makeEntry(target, { status: "running_tool", lines: ["✦ child message"] })];
  const listeners = new Set<() => void>();
  const getData = (): DelegationPanelData => ({
    summary: makeSummary(entries),
    workers: entries,
    expanded: true,
    tailLines: 5,
    maxVisibleRows: 8,
    rootActor: ROOT,
    rootBusy: false,
    activeSessionTarget: target,
    suppressed: false,
  });
  return {
    initialTarget: target,
    getRootActor: () => ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries: () => entries,
    getTreeData: getData,
    getActiveTarget: () => target,
    setActiveTarget: () => {},
    onSwitchToRoot: () => {},
    onReturnFocus: () => {},
    onDirectSteer: async (worker, instruction) => ({
      worker, instruction, at: 0, recentLines: [], memoTargets: [], delivered: true,
    }),
    onAbort: async () => {},
    loadHistory: async () => [],
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** Replicates InteractiveMode.showExtensionCustom: sync factory, microtask pushExtensionDialog. */
async function mountChildWithHostTiming(
  host: HostLikeLayout,
  suspension: SuspendedHostRender,
  done: () => void,
  target = "alpha",
): Promise<ReturnType<typeof createSessionFullscreenComponent>> {
  // Synchronous factory() inside showExtensionCustom; editorContainer still holds hostEditor.
  const child = createSessionFullscreenComponent(host.tui, theme(), done, {
    ...fullscreenOptionsFor(host, target),
    suspension,
  });
  const rawRender = child.render!;
  child.render = (width: number) => { host.bumpActive(); return rawRender(width); };
  await Promise.resolve().then(() => {
    host.editorContainer.clear();
    host.editorContainer.addChild(child);
    host.tui.focusedComponent = child;
  });
  return child;
}

test("P0-B: host async showExtensionCustom from bottom tree Enter never white-screens", async () => {
  const host = createHostLikeLayout("fullscreen");
  assert.equal(host.tui.focusedComponent, host.activeTreeWidget, "focus is on widgetsBelow tree when Enter fires");
  let closed = false;
  const suspension = suspendInactiveHostRender(host.tui, {
    anchorComponents: [host.hostEditor],
  });
  assert.ok(suspension.suspendedEntries > 0, "anchored on hostEditor suspends inactive host branches");
  const child = await mountChildWithHostTiming(host, suspension, () => {
    closed = true;
    suspension.restore();
  });
  try {
    for (let frame = 0; frame < 4; frame += 1) {
      const lines = host.root.render(100);
      assert.ok(host.counts.active() > 0, "child fullscreen component renders every frame");
      assert.ok(lines.some((line) => line.includes("Viewing / Input: alpha")), "child view content is visible");
      assert.ok(lines.some((line) => line.includes("Sessions")), "child view tree is visible");
      assert.ok(lines.some((line) => line.includes("Follow:")), "child view hint is visible");
    }
    assert.equal(host.counts.chat(), 0, "rootActor history page never re-rendered");
    assert.equal(host.counts.tree(), 0, "inactive bottom tree never re-rendered");
    assert.equal(host.counts.footer(), 0, "inactive footer never re-rendered");
  } finally {
    child.dispose!();
    if (!closed) suspension.restore();
  }
  // Simulate host restoreEditor3(): editorContainer gets the main editor back.
  host.editorContainer.clear();
  host.editorContainer.addChild(host.hostEditor);
  host.tui.focusedComponent = host.activeTreeWidget;
  const restoredFrame = host.root.render(100);
  assert.equal(host.counts.chat(), 1, "chatContainer renders again after restore");
  assert.equal(host.counts.tree(), 1, "bottom tree renders again after restore");
  assert.equal(restoredFrame.some((line) => line.includes("Viewing / Input: alpha")), false);
  assert.equal(host.tui.renderRequests.at(-1), true, "restore forces a main view repaint");
});

test("P0-B: deferred ensureSuspended anchors on mounted fullscreen component; no-anchor degrades safely", async () => {
  const host = createHostLikeLayout("fullscreen");
  // No hostEditor anchor passed: synchronous suspension must not hide anything.
  const suspension = suspendInactiveHostRender(host.tui, { anchorComponents: [] });
  assert.equal(suspension.suspendedEntries, 0, "no matching anchor -> hide nothing (no white screen)");
  const child = createSessionFullscreenComponent(host.tui, theme(), () => suspension.restore(), {
    ...fullscreenOptionsFor(host, "alpha"),
    suspension,
  });
  const rawRender = child.render!;
  child.render = (width: number) => { host.bumpActive(); return rawRender(width); };
  try {
    // Before mount, ensureSuspended with an unmounted component must still hide nothing.
    suspension.ensureSuspended(child);
    assert.equal(suspension.suspendedEntries, 0, "unmounted anchor -> still hide nothing");
    await Promise.resolve().then(() => {
      host.editorContainer.clear();
      host.editorContainer.addChild(child);
      host.tui.focusedComponent = child;
    });
    // First render triggers ensureSuspended(component) with the real mounted anchor.
    const frame = host.root.render(100);
    assert.ok(frame.some((line) => line.includes("Viewing / Input: alpha")), "child view visible on first frame");
    assert.equal(host.counts.active(), 1);
    assert.ok(suspension.suspendedEntries > 0, "deferred activation anchored on mounted child");
    const chatAfterFirstFrame = host.counts.chat();
    const treeAfterFirstFrame = host.counts.tree();
    host.root.render(100);
    host.root.render(100);
    assert.equal(host.counts.chat(), chatAfterFirstFrame, "history skipped on subsequent frames after deferred activation");
    assert.equal(host.counts.tree(), treeAfterFirstFrame, "bottom tree skipped on subsequent frames after deferred activation");
  } finally {
    child.dispose!();
    suspension.restore();
  }
  host.root.render(100);
  assert.equal(host.counts.chat(), 2, "restored after deferred suspension (first frame + restored frame)");
});

test("P0-B: regular mode suspends only non-anchor top-level children and restores exact array", async () => {
  const host = createHostLikeLayout("regular");
  const originalChildren = [...host.tui.children];
  const suspension = suspendInactiveHostRender(host.tui, {
    anchorComponents: [host.hostEditor],
  });
  assert.ok(suspension.suspendedEntries >= 5, "regular mode hides non-editorContainer siblings");
  const child = await mountChildWithHostTiming(host, suspension, () => suspension.restore());
  try {
    const frame = host.tui.render(100);
    assert.ok(frame.some((line) => line.includes("Viewing / Input: alpha")), "child view renders in regular mode");
    assert.equal(host.counts.chat(), 0, "documentContainer/chatContainer skipped");
    assert.equal(host.counts.tree(), 0, "widgetsBelow tree skipped");
  } finally {
    child.dispose!();
    suspension.restore();
  }
  assert.deepEqual(host.tui.children, originalChildren, "exact top-level children restored");
  (host.tui as unknown as { render: (w: number) => string[] }).render(100);
  assert.equal(host.counts.chat(), 1, "history renders again");
  assert.equal(host.counts.tree(), 1, "tree renders again");
});

test("P0-B: exception path, sync done() and nested suspension always restore visible state", async () => {
  const host = createHostLikeLayout("fullscreen");
  const originalVisibilities = new Map<unknown, unknown>();
  const collect = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const entries = (node as { entries?: Array<{ component: unknown; visible?: unknown }> }).entries;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        originalVisibilities.set(entry, "visible" in entry ? entry.visible : undefined);
        collect(entry.component);
      }
    }
    const children = (node as { children?: unknown[] }).children;
    if (Array.isArray(children)) for (const child of children) collect(child);
  };
  collect(host.tui.layoutRoot);

  assert.throws(() => {
    const suspension = suspendInactiveHostRender(host.tui, { anchorComponents: [host.hostEditor] });
    try {
      throw new Error("boom");
    } finally {
      suspension.restore();
    }
  }, /boom/);
  host.root.render(80);
  assert.equal(host.counts.chat(), 1, "exception path restores chatContainer");

  // Sync done() inside factory: try-finally still restores before any child renders.
  let syncClosed = false;
  const syncSuspension = suspendInactiveHostRender(host.tui, { anchorComponents: [host.hostEditor] });
  try {
    syncClosed = true;
  } finally {
    syncSuspension.restore();
  }
  assert.equal(syncClosed, true);
  host.root.render(80);
  assert.equal(host.counts.chat(), 2, "sync close path restores chatContainer");

  const outer = suspendInactiveHostRender(host.tui, { anchorComponents: [host.hostEditor] });
  const inner = suspendInactiveHostRender(host.tui, { anchorComponents: [host.hostEditor] });
  try {
    inner.restore();
    assert.equal(outer.suspendedEntries > 0, true, "outer suspension remains active");
    host.root.render(80);
    assert.equal(host.counts.chat(), 2, "history stays suspended while outer child active");
  } finally {
    outer.restore();
    inner.restore(); // idempotent
  }
  host.root.render(80);
  assert.equal(host.counts.chat(), 3, "outer restore re-enables history");
  for (const [entry, original] of originalVisibilities) {
    assert.equal((entry as { visible?: unknown }).visible, original, "exact original visible property restored");
  }
});

test("P0-2: MessageStreamRowCache reuses rows in O(1) on keystrokes and appends incrementally", () => {
  const cache = new MessageStreamRowCache();
  let factoryCalls = 0;
  const blocksFor = (lines: string[]) => lines.map((line) => ({ kind: "assistant" as const, lines: [line] }));
  const rowsA = cache.getRows("sig-1|80", () => {
    factoryCalls += 1;
    return blocksFor(["line-a", "line-b"]);
  }, 78, false, theme());
  assert.equal(factoryCalls, 1);
  assert.equal(cache.getStats().misses, 1);

  const rowsB = cache.getRows("sig-1|80", () => {
    factoryCalls += 1;
    return blocksFor(["line-a", "line-b"]);
  }, 78, false, theme());
  assert.equal(factoryCalls, 1, "unchanged signature + width never calls blocksFactory (O(1))");
  assert.equal(rowsB, rowsA, "same array identity reused");
  assert.equal(cache.getStats().hits, 1);

  const rowsC = cache.getRows("sig-2|80", () => {
    factoryCalls += 1;
    return blocksFor(["line-a", "line-b", "line-c"]);
  }, 78, false, theme());
  assert.equal(factoryCalls, 2);
  assert.equal(cache.getStats().incrementalAppends, 1, "only appended block rendered");
  assert.equal(rowsC.length, 6, "3 block labels + 3 lines");
  assert.ok(rowsC.includes("  line-c"));

  // Real buildInspectBlocks merges consecutive assistant lines into one block.
  cache.invalidate();
  const mergedBase = cache.getRows("sig-3|80", () => {
    factoryCalls += 1;
    return [{ kind: "assistant" as const, lines: ["line-a", "line-b", "line-c"] }];
  }, 78, false, theme());
  assert.equal(mergedBase.length, 4);
  const mergedGrown = cache.getRows("sig-4|80", () => {
    factoryCalls += 1;
    return [{ kind: "assistant" as const, lines: ["line-a", "line-b", "line-c", "line-d"] }];
  }, 78, false, theme());
  assert.equal(cache.getStats().incrementalAppends, 2, "appended lines inside last block are incremental");
  assert.equal(mergedGrown.length, 5);
  assert.ok(mergedGrown.includes("  line-d"));

  cache.getRows("sig-2|60", () => { factoryCalls += 1; return blocksFor(["line-a", "line-b", "line-c"]); }, 58, false, theme());
  assert.equal(cache.getStats().misses, 3, "width change invalidates cache");
  cache.getRows("sig-2|60", () => { factoryCalls += 1; return blocksFor(["line-a", "line-b", "line-c"]); }, 58, true, theme());
  assert.equal(cache.getStats().misses, 4, "toolsExpanded change invalidates cache");
});

test("P0-2: child Editor keystrokes reuse message rows and repaint only the editor", async () => {
  const h = createFullscreenHarness("alpha", [
    makeEntry("alpha", { status: "running_tool", lines: ["✦ first message", "✦ second message"] }),
  ], () => ["✦ historical assistant reply"]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const baseline = h.component.render!(100).join("\n");
    assert.ok(baseline.includes("historical assistant reply"));
    assert.ok(baseline.includes("second message"));
    assert.equal(h.component.messageRowCacheStats.misses, 1, "initial body render");

    h.component.handleInput!(CTRL_ALT_O);
    assert.equal(h.component.focused, true);
    for (const ch of "hello") {
      h.component.handleInput!(ch);
      h.component.render!(100);
    }
    assert.equal(h.component.editorInvalidations, 5, "each keystroke invalidates editor frame only");
    assert.equal(h.component.messageRowCacheStats.misses, 1, "message rows never rebuilt on keystrokes");
    const afterTyping = h.component.render!(100).join("\n");
    assert.ok(afterTyping.includes("hello"), "typed characters appear immediately (no stale frame cache)");
    assert.ok(afterTyping.includes("second message"), "message rows reused");
    assert.ok(h.component.messageRowCacheStats.hits >= 5, "O(1) cache hits on subsequent renders");

    // Streaming append only renders new blocks incrementally.
    const hitsBefore = h.component.messageRowCacheStats.hits;
    h.state.entries[0]!.live.lines.push("✦ third message");
    h.emit();
    const afterAppend = h.component.render!(100).join("\n");
    assert.ok(afterAppend.includes("third message"));
    assert.ok(h.component.messageRowCacheStats.incrementalAppends >= 1);
    assert.ok(h.component.messageRowCacheStats.hits >= hitsBefore);

    // Width change forces a full rebuild.
    const missesBefore = h.component.messageRowCacheStats.misses;
    h.component.render!(120);
    assert.ok(h.component.messageRowCacheStats.misses > missesBefore, "width change rebuilds rows");
  } finally {
    h.component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// Fix-3 + upstream steer: real parent topology, last-row connector, ancestor bars
// ---------------------------------------------------------------------------

test("Fix-3: top-level last child renders └─ and children are indented by true parent topology", () => {
  const entries = [
    makeEntry("a-resident", { status: "idle", parent: ROOT }),
    makeEntry("orchestrator", { status: "pending_idle", parent: ROOT }),
    makeEntry("child-1", { status: "waiting_llm", parent: "orchestrator" }),
    makeEntry("child-2", { status: "waiting_llm", parent: "orchestrator" }),
    makeEntry("child-3", { status: "waiting_llm", parent: "orchestrator" }),
  ];
  const { rows } = buildVisibleTreeRows(entries, ROOT);
  assert.deepEqual(
    rows.map((r) => [r.name, r.depth, r.treeGuide]),
    [
      [ROOT, 0, ""],
      ["orchestrator", 1, "├─ "],
      ["child-1", 2, "│  ├─ "],
      ["child-2", 2, "│  ├─ "],
      ["child-3", 2, "│  └─ "],
      ["a-resident", 1, "└─ "],
    ],
  );
  const widget = createDelegationLiveWidget(
    fakeTui(),
    theme(),
    (): DelegationPanelData => ({
      summary: makeSummary(entries),
      workers: entries,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 20,
      rootActor: ROOT,
      rootBusy: false,
      activeSessionTarget: ROOT,
      suppressed: false,
    }),
    () => () => {},
  );
  try {
    assert.equal(widget.focusFirst(ROOT), true);
    const lines = widget.render(120);
    const rowLines = lines.slice(1);
    assert.ok(rowLines.some((line) => line.includes("├─") && line.includes("orchestrator")), "active non-last top-level uses ├─");
    assert.ok(rowLines.some((line) => line.includes("└─") && line.includes("a-resident")), "idle last top-level uses └─");
    assert.ok(rowLines.some((line) => line.includes("│  └─") && line.includes("child-3")), "last nested child keeps ancestor continuation bar");
    assert.equal(
      rowLines.filter((line) => line.includes("├─") && line.includes("child-")).length,
      2,
      "non-last nested children use ├─",
    );
    // Cursor ↑/↓ and Enter strictly follow the rendered tree row order.
    const expectedOrder = rows.map((r) => r.name);
    for (let i = 0; i < expectedOrder.length - 1; i += 1) {
      widget.handleInput!(DOWN);
      assert.equal(widget.getSelectedSession(), expectedOrder[i + 1]);
    }
    widget.handleInput!(UP);
    assert.equal(widget.getSelectedSession(), "child-3");
  } finally {
    widget.dispose();
  }
});

test("Fix-3: multi-level ancestor continuation bars, discarded filtering and pinned orphans", () => {
  const entries = [
    makeEntry("a", { status: "idle", parent: ROOT }),
    makeEntry("b", { status: "pending_idle", parent: ROOT }),
    makeEntry("b1", { status: "running_tool", parent: "b" }),
    makeEntry("b2", { status: "running_tool", parent: "b" }),
    makeEntry("b2x", { status: "waiting_llm", parent: "b2" }),
    makeEntry("b2y", { status: "waiting_llm", parent: "b2" }),
    makeEntry("gone", { status: "offline", lifecycle: "discarded", parent: "b2" }),
    makeEntry("orphan", { status: "idle", parent: "missing-parent" }),
  ];
  const { rows } = buildVisibleTreeRows(entries, ROOT);
  assert.deepEqual(
    rows.map((r) => [r.name, r.depth, r.treeGuide]),
    [
      [ROOT, 0, ""],
      ["b", 1, "├─ "],
      ["b1", 2, "│  ├─ "],
      ["b2", 2, "│  └─ "],
      ["b2x", 3, "│     ├─ "],
      ["b2y", 3, "│     └─ "],
      ["a", 1, "├─ "],
      ["orphan", 1, "└─ "],
    ],
    "last visible sibling at every level uses └─; active precedes idle; discarded nodes excluded; orphan falls back to rootActor; non-last ancestors keep │ continuation",
  );
  // Pinning a discarded node keeps it attached to its nearest visible ancestor.
  const pinned = buildVisibleTreeRows(entries, ROOT, {
    pinnedNames: new Set(["b2y", "gone"]),
  }).rows;
  assert.deepEqual(
    pinned.map((r) => [r.name, r.treeGuide]),
    [
      [ROOT, ""],
      ["b", "├─ "],
      ["b1", "│  ├─ "],
      ["b2", "│  └─ "],
      ["b2x", "│     ├─ "],
      ["b2y", "│     ├─ "],
      ["gone", "│     └─ "],
      ["a", "├─ "],
      ["orphan", "└─ "],
    ],
    "pinned discarded node attaches to nearest visible ancestor; last visible sibling at root level uses └─",
  );

  // Ancestor continuation line ("│  ") when an earlier sibling has descendants.
  const continuing = [
    makeEntry("p1", { status: "idle", parent: ROOT }),
    makeEntry("p1c", { status: "idle", parent: "p1" }),
    makeEntry("p2", { status: "idle", parent: ROOT }),
  ];
  assert.deepEqual(
    buildVisibleTreeRows(continuing, ROOT).rows.map((r) => [r.name, r.treeGuide]),
    [
      [ROOT, ""],
      ["p1", "├─ "],
      ["p1c", "│  └─ "],
      ["p2", "└─ "],
    ],
  );
});

test("Fix-3: cyclic and self parent references never drop visible rows and stay cycle-safe", () => {
  const entries = [
    makeEntry("x", { status: "idle", parent: "y" }),
    makeEntry("y", { status: "idle", parent: "x" }),
    makeEntry("self", { status: "idle", parent: "self" }),
    makeEntry("normal", { status: "idle", parent: ROOT }),
  ];
  const { rows } = buildVisibleTreeRows(entries, ROOT);
  assert.equal(rows.length, entries.length + 1, "every visible entry is rendered exactly once");
  assert.equal(new Set(rows.map((r) => r.name)).size, rows.length, "no duplicate rows");
  const visibleNames = new Set(["x", "y", "self", "normal", ROOT]);
  for (const row of rows) {
    assert.ok(row.isRoot || visibleNames.has(row.name));
    assert.ok(row.isRoot || row.treeGuide.endsWith("├─ ") || row.treeGuide.endsWith("└─ "));
  }
  assert.ok(rows.at(-1)!.treeGuide.startsWith("└─ "), "final visible top-level row uses └─");
});
