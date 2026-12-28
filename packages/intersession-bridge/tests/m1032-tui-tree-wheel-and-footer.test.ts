import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  visibleWidth,
  truncateToWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  centerScrollOnIndex,
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  formatDelegationFooterStatus,
  formatPendingPseudoCompactAboveEditor,
  type DelegationLiveWidgetHandle,
  type DelegationPanelData,
  type SessionFullscreenOptions,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import { formatPauseBanner } from "../src/stw-pause.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry, type PauseStateSnapshot } from "../src/spi.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";

const ROOT = "rootActor";
const VIEWPORT_TUI_KEY = Symbol.for("@earendil-works/pi-tui/viewport");
const FAKE_CURSOR_START = "\u001b_pi:fc\u0007";

function theme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

interface FakeTui extends Omit<TUI, "terminal"> {
  writes: string[];
  renderRequests: number;
  invalidateCalls: number;
  terminal: { rows: number; cols: number; write(data: string): void };
}

function fakeTui(rows = 40, cols = 100): FakeTui {
  const tui = {
    writes: [] as string[],
    renderRequests: 0,
    invalidateCalls: 0,
    requestRender: () => { tui.renderRequests += 1; },
    setFocus: () => {},
    invalidate: () => { tui.invalidateCalls += 1; },
    terminalHeight: rows,
    terminal: {
      rows,
      cols,
      write: (data: string) => { tui.writes.push(data); },
    },
    [VIEWPORT_TUI_KEY]: true,
  } as unknown as FakeTui;
  return tui;
}

function makeEntry(
  name: string,
  overrides: { parent?: string; status?: WorkerStatus; lines?: string[] } = {},
): WorkerPanelEntry {
  const now = 1_700_000_000_000;
  const binding: WorkerBinding = {
    name,
    cwd: "/tmp/work",
    cliPath: "cli.js",
    profileDir: "/tmp/work",
    status: overrides.status ?? "running_tool",
    profile: "builder",
    backend: "pi-rpc",
    parent: overrides.parent ?? ROOT,
    depth: 1,
    children: [],
    tools: ["read"],
    model: "mock-model",
    thinkingLevel: "high",
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: now,
    contextUsage: { usedTokens: 1000, contextWindow: 100_000, percent: 1, updatedAt: now },
    messageCount: 2,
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
    active: entries.length,
    pendingIdle: 0,
    completeIdle: 0,
    ready: 0,
    offline: 0,
    error: 0,
    totalWorkers: entries.length,
    latestUpdatedAt: 1_700_000_000_000,
  };
}

function makePauseState(overrides: Partial<PauseStateSnapshot> = {}): PauseStateSnapshot {
  return {
    paused: true,
    epoch: 1,
    pausedOffsetMs: 0,
    staggerMs: 2500,
    inFlightCount: 0,
    frozenWaiterCount: 0,
    staggering: false,
    ...overrides,
  };
}

function wheelEvent(
  y: number,
  wheelDelta: number,
  type: TuiMouseEvent["type"] = "wheel",
): TuiMouseEvent {
  return {
    type,
    button: type === "wheel" ? "none" : "left",
    x: 5,
    y,
    screenX: 5,
    screenY: y,
    width: 100,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === "wheel" ? { wheelDelta } : {}),
  };
}

function rangeLabel(lines: string[]): string {
  const header = lines.find((line) => line.includes("Sessions (")) ?? "";
  const match = header.match(/\[(\d+-\d+\/\d+)\]/);
  assert.ok(match, `missing tree range label in ${JSON.stringify(header)}`);
  return match[0]!;
}

function expectedFooterLine(footer: string | undefined, width = 100): string {
  assert.ok(footer, "footer must be defined");
  const fitted = truncateToWidth(footer, width);
  const pad = width - visibleWidth(fitted);
  return pad > 0 ? fitted + " ".repeat(pad) : fitted;
}

function cursorRow(lines: string[], dataStart: number): string | undefined {
  return lines.slice(dataStart).find((line) => line.includes("❯"));
}

type FullscreenComponent = ReturnType<typeof createSessionFullscreenComponent>;

interface FullscreenHarness {
  tui: FakeTui;
  component: FullscreenComponent;
  state: {
    entries: WorkerPanelEntry[];
    summary: DelegationStatusSummary;
    pauseState?: PauseStateSnapshot;
    activeTarget: string;
  };
  listeners: Set<() => void>;
  emit: () => void;
  render: (width?: number) => string[];
  mouse: (
    y: number,
    wheelDelta: number,
    type?: TuiMouseEvent["type"],
  ) => TuiMouseEventResult | undefined;
}

function createFullscreenHarness(options: {
  rows?: number;
  cols?: number;
  childCount?: number;
  historyLines?: string[];
  pauseState?: PauseStateSnapshot;
  viewportTui?: boolean;
} = {}): FullscreenHarness {
  const tui = fakeTui(options.rows ?? 40, options.cols ?? 100);
  const th = theme();
  const listeners = new Set<() => void>();
  const state = {
    entries: Array.from(
      { length: options.childCount ?? 12 },
      (_, i) => makeEntry(`child-${String(i + 1).padStart(2, "0")}`),
    ),
    summary: makeSummary(
      Array.from({ length: options.childCount ?? 12 }, (_, i) => makeEntry(`child-${i}`)),
    ),
    pauseState: options.pauseState,
    activeTarget: "child-01",
  };
  const historyLines = options.historyLines ?? Array.from(
    { length: 40 },
    (_, i) => `message-body-${String(i).padStart(3, "0")}`,
  );
  const getTreeData = (): DelegationPanelData => ({
    summary: state.summary,
    workers: state.entries,
    expanded: true,
    tailLines: 5,
    rootActor: ROOT,
    activeSessionTarget: state.activeTarget,
    suppressed: false,
    pauseState: state.pauseState,
  });
  const opts: SessionFullscreenOptions = {
    initialTarget: "child-01",
    getRootActor: () => ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries: () => state.entries,
    getTreeData,
    getActiveTarget: () => state.activeTarget,
    setActiveTarget: (target) => { state.activeTarget = target; },
    onSwitchToRoot: () => { state.activeTarget = ROOT; },
    onReturnFocus: () => {},
    onDirectSteer: async (worker, instruction) => ({
      worker,
      instruction,
      at: 1_700_000_000_000,
      recentLines: [],
      memoTargets: [],
      delivered: true,
    }),
    onAbort: async () => {},
    loadHistory: async () => historyLines.map((text, index) => ({
      index,
      role: "assistant",
      text,
      timestamp: 1_700_000_000_000,
      source: "file" as const,
    })),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    passiveWheelStdin: undefined,
  };
  const component = createSessionFullscreenComponent(tui as unknown as TUI, th, () => {}, opts);
  const render = (width = 100) => component.render!(width) as string[];
  return {
    tui,
    component,
    state,
    listeners,
    emit: () => { for (const listener of listeners) listener(); },
    render,
    mouse: (y, wheelDelta, type = "wheel") => component.handleMouse?.(wheelEvent(y, wheelDelta, type)),
  };
}

interface RootWidgetHarness {
  tui: FakeTui;
  widget: DelegationLiveWidgetHandle;
  state: {
    entries: WorkerPanelEntry[];
    summary: DelegationStatusSummary;
    pauseState?: PauseStateSnapshot;
    expanded: boolean;
    selectedTargets: string[];
  };
  listeners: Set<() => void>;
  emit: () => void;
  render: (width?: number) => string[];
  mouse: (
    y: number,
    wheelDelta: number,
    type?: TuiMouseEvent["type"],
  ) => TuiMouseEventResult | undefined;
}

function createRootWidgetHarness(options: {
  childCount?: number;
  maxVisibleRows?: number;
  pauseState?: PauseStateSnapshot;
} = {}): RootWidgetHarness {
  const tui = fakeTui(40, 100);
  const th = theme();
  const listeners = new Set<() => void>();
  const state = {
    entries: Array.from(
      { length: options.childCount ?? 12 },
      (_, i) => makeEntry(`child-${String(i + 1).padStart(2, "0")}`),
    ),
    summary: makeSummary(
      Array.from({ length: options.childCount ?? 12 }, (_, i) => makeEntry(`child-${i}`)),
    ),
    pauseState: options.pauseState,
    expanded: true,
    selectedTargets: [] as string[],
  };
  const getData = (): DelegationPanelData => ({
    summary: state.summary,
    workers: state.entries,
    expanded: state.expanded,
    tailLines: 5,
    maxVisibleRows: options.maxVisibleRows ?? 6,
    rootActor: ROOT,
    activeSessionTarget: ROOT,
    suppressed: false,
    pauseState: state.pauseState,
  });
  const widget = createDelegationLiveWidget(
    tui as unknown as TUI,
    th,
    getData,
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    { onSelectSession: (target) => { state.selectedTargets.push(target); } },
  );
  const render = (width = 100) => widget.render(width) as string[];
  return {
    tui,
    widget,
    state,
    listeners,
    emit: () => { for (const listener of listeners) listener(); },
    render,
    mouse: (y, wheelDelta, type = "wheel") => widget.handleMouse?.(wheelEvent(y, wheelDelta, type)),
  };
}

// ---------------------------------------------------------------------------
// M10.3.2 Patch 1: decoupled cursor / 1-line hover wheel / re-focus centering
// ---------------------------------------------------------------------------

test("M10.3.2 centerScrollOnIndex: pure clamp, in-view preservation, centering", () => {
  assert.equal(centerScrollOnIndex(5, 0, 0, 10), 0);
  assert.equal(centerScrollOnIndex(5, 0, 10, 10), 0);
  assert.equal(centerScrollOnIndex(5, 0, 12, 10), 0);
  // Already visible -> keep current offset unchanged.
  assert.equal(centerScrollOnIndex(4, 2, 6, 13), 2);
  assert.equal(centerScrollOnIndex(7, 2, 6, 13), 2);
  // Out of view -> center, clamped to [0, maxScroll].
  assert.equal(centerScrollOnIndex(12, 0, 6, 13), 7);
  assert.equal(centerScrollOnIndex(0, 7, 6, 13), 0);
  assert.equal(centerScrollOnIndex(5, 7, 6, 13), 2);
  // Out-of-range currentOffset is clamped first.
  assert.equal(centerScrollOnIndex(4, 99, 6, 13), 1);
});

test("M10.3.2 child fullscreen: tree hover wheel scrolls viewport 1 row without moving cursor, clamped [0, maxScroll]", async () => {
  const h = createFullscreenHarness({ childCount: 12 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = h.render(100);
    const tree = h.component.renderRanges.treeRange!;
    const firstDataRow = tree.start + 1; // headerRowCount = 1 (no pause banner)
    assert.equal(rangeLabel(lines), "[1-6/13]");
    assert.match(cursorRow(lines, firstDataRow)!, /❯.*child-01/);
    assert.equal(h.component.focused, false, "initial focus is tree");

    // Hover wheel in tree data row scrolls viewport by exactly 1 row, cursor fixed.
    assert.deepEqual(h.mouse(firstDataRow, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    assert.equal(h.component.selectedTreeSession, "child-01");
    assert.equal(h.state.activeTarget, "child-01");
    assert.match(h.render(100).at(-2)!, /Follow: ON/, "message viewport untouched");

    // Clamp at maxScroll = 13 - 6 = 7; boundary wheel is consumed with render: false.
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(h.mouse(firstDataRow, 1), { handled: true, render: i < 6 });
    }
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    assert.equal(h.component.selectedTreeSession, "child-01");

    // Back to top, clamped at 0.
    for (let i = 0; i < 10; i += 1) h.mouse(firstDataRow, -1);
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");

    // Focus in editor: hover wheel still scrolls tree viewport only.
    h.component.handleInput!("\u001b\u000f");
    assert.equal(h.component.focused, true);
    assert.deepEqual(h.mouse(firstDataRow, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    assert.equal(h.component.selectedTreeSession, "child-01");
    assert.match(h.render(100).at(-2)!, /Follow: ON/);

    // Focus in message flow (viewport wheel): still 1-line scroll + Follow: PAUSED.
    const viewport = h.component.renderRanges.viewportRange!;
    assert.deepEqual(h.mouse(viewport.start, -1), { handled: true, render: true });
    assert.match(h.render(100).at(-2)!, /Follow: PAUSED \(↑1 lines · Ctrl\+End bottom\)/);
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]", "message wheel does not move tree viewport");
    assert.deepEqual(h.mouse(viewport.start, 1), { handled: true, render: true });
    assert.match(h.render(100).at(-2)!, /Follow: ON/);
  } finally {
    h.component.dispose!();
  }
});

test("M10.3.2 root widget handleMouse (TuiAltScreen): hover wheel in data rows, passthrough elsewhere", async () => {
  const h = createRootWidgetHarness({ childCount: 12 });
  try {
    const lines = h.render(100);
    const headerRowCount = 1;
    assert.equal(rangeLabel(lines), "[1-6/13]");
    assert.equal(h.widget.focused, false);

    // Blurred tree: data-row wheel scrolls viewport 1 row, cursor fixed.
    assert.deepEqual(h.mouse(headerRowCount, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    assert.equal(h.widget.getSelectedSession(), "rootActor");
    assert.deepEqual(h.mouse(headerRowCount, -1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(h.widget.getSelectedSession(), "rootActor");
    assert.deepEqual(h.mouse(headerRowCount, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");

    // Focused tree: same behavior (focus does not gate hover wheel).
    // Focusing also centers the out-of-view root cursor back to offset 0.
    h.widget.focused = true;
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.deepEqual(h.mouse(headerRowCount, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    assert.deepEqual(h.mouse(headerRowCount, -1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.deepEqual(h.mouse(headerRowCount, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    assert.equal(h.widget.getSelectedSession(), "rootActor");

    // Exact lastRenderedLineCount boundary and root scrollOffset clamp at 0 / maxScroll.
    const rendered = h.render(100);
    const lastRenderedLineCount = rendered.length;
    const lastDataRow = lastRenderedLineCount - 1;
    while (h.widget.scrollViewport(-1)) { /* reset to 0 */ }
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(h.widget.scrollViewport(-1), false, "scrollOffset clamped at 0");
    assert.deepEqual(
      h.mouse(lastDataRow, -1),
      { handled: true, render: false },
      "y = lastRenderedLineCount - 1 is the last data row; top boundary consumed",
    );
    assert.equal(h.mouse(lastRenderedLineCount, -1), undefined, "y = lastRenderedLineCount passes through");
    for (let i = 0; i < 10; i += 1) assert.equal(h.widget.scrollViewport(1), i < 7);
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    assert.equal(h.widget.scrollViewport(1), false, "scrollOffset clamped at maxScroll");
    assert.deepEqual(
      h.mouse(lastDataRow, 1),
      { handled: true, render: false },
      "bottom boundary consumed",
    );
    assert.equal(h.mouse(lastRenderedLineCount, 1), undefined, "y = lastRenderedLineCount passes through");

    // Header row, below tree, and non-wheel events pass through as undefined.
    assert.equal(h.mouse(0, -1), undefined, "header row passes through");
    assert.equal(h.mouse(99, -1), undefined, "outside tree passes through");
    assert.equal(h.mouse(-1, -1), undefined, "negative y passes through");
    for (const type of ["press", "release", "click", "move", "drag"] as const) {
      assert.equal(h.mouse(headerRowCount, -1, type), undefined, `${type} passes through`);
    }
    assert.equal(h.widget.handleMouse?.(wheelEvent(headerRowCount, 0)), undefined, "zero wheelDelta ignored");

    // Collapsed tree passes every wheel through.
    h.state.expanded = false;
    h.emit();
    assert.equal(h.render(100).length, 1);
    assert.equal(h.mouse(0, -1), undefined, "collapsed tree passes through");

    // Pause banner adds a second header row that also passes through.
    h.state.expanded = true;
    h.state.pauseState = makePauseState();
    h.emit();
    while (h.widget.scrollViewport(-1)) { /* reset to top */ }
    const pausedLines = h.render(100);
    assert.equal(rangeLabel(pausedLines), "[1-6/13]");
    assert.ok(pausedLines[1]!.includes("❄ FROZEN"), "pause banner rendered on row 1");
    assert.equal(h.mouse(0, -1), undefined, "tree header passes through");
    assert.equal(h.mouse(1, -1), undefined, "pause banner passes through");
    assert.deepEqual(h.mouse(2, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
  } finally {
    h.widget.dispose();
  }
});

test("M10.3.2 re-focus and tree navigation center an out-of-view cursor; in-view keys scroll naturally", async () => {
  const h = createRootWidgetHarness({ childCount: 12 });
  try {
    h.render(100);
    // Cursor decoupled: set cursor to child-12 while scrollOffset stays 0.
    h.widget.setSelectedSession("child-12");
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]", "cursor out of view does not drag viewport");

    // focusFirst(target) centers an out-of-view cursor (index 12, maxRows 6, maxScroll 7 -> offset 7).
    assert.equal(h.widget.focusFirst("child-12"), true);
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    assert.match(cursorRow(h.render(100), 1)!, /❯.*child-12/);

    // focused false->true centers a genuinely out-of-view cursor (offset stays 7).
    h.widget.blur();
    h.widget.setSelectedSession("child-01");
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]", "scrollOffset stays 7");
    assert.equal(cursorRow(h.render(100), 1), undefined, "child-01 cursor out of view before re-focus");
    h.widget.focused = true;
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]", "focused = true centers index 1 -> offset 0");
    assert.match(cursorRow(h.render(100), 1)!, /❯.*child-01/);

    // Tree keys while cursor is out of view: ↓ / ↑ / Enter / Home / End center immediately.
    for (let i = 0; i < 7; i += 1) assert.equal(h.widget.scrollViewport(1), true);
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    h.widget.handleInput("\u001b[B"); // ↓ from child-01 -> child-02, center index 2 -> offset 0
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(h.widget.getSelectedSession(), "child-02");

    h.widget.setSelectedSession("child-06"); // index 6
    for (let i = 0; i < 7; i += 1) h.widget.scrollViewport(1);
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    h.widget.handleInput("\u001b[A"); // ↑ -> index 5, center -> offset 2
    assert.equal(rangeLabel(h.render(100)), "[3-8/13]");
    assert.equal(h.widget.getSelectedSession(), "child-05");

    h.widget.setSelectedSession("child-10"); // index 10, out of view at offset 0
    for (let i = 0; i < 7; i += 1) h.widget.scrollViewport(-1);
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    h.widget.handleInput("\r"); // Enter centers index 10 -> offset 7
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    assert.deepEqual(h.state.selectedTargets, ["child-10"]);

    // Home with cursor genuinely out of view: center on target index 0 -> offset 0.
    h.widget.setSelectedSession("child-10");
    while (h.widget.scrollViewport(-1)) { /* reset to top */ }
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(cursorRow(h.render(100), 1), undefined, "child-10 cursor out of view before Home");
    h.widget.handleInput("\u001b[H"); // Home -> target 0 (rootActor), offset 0
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(h.widget.getSelectedSession(), "rootActor");

    // End with cursor genuinely out of view: center on index 12 -> offset 7.
    for (let i = 0; i < 4; i += 1) assert.equal(h.widget.scrollViewport(1), true);
    assert.equal(rangeLabel(h.render(100)), "[5-10/13]");
    assert.equal(cursorRow(h.render(100), 1), undefined, "rootActor cursor out of view before End");
    h.widget.handleInput("\u001b[F"); // End -> center index 12 -> offset 7
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    assert.equal(h.widget.getSelectedSession(), "child-12");

    // In-view navigation keeps natural 1-row edge push (never jumps to center).
    h.widget.handleInput("\u001b[H"); // back to offset 0, cursor rootActor
    for (let i = 0; i < 6; i += 1) h.widget.handleInput("\u001b[B");
    assert.equal(h.widget.getSelectedSession(), "child-06");
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]", "bottom edge pushed exactly 1 row");
    h.widget.setSelectedSession("child-01");
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");
    h.widget.handleInput("\u001b[A");
    assert.equal(h.widget.getSelectedSession(), "rootActor");
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]", "top edge pushed exactly 1 row");
  } finally {
    h.widget.dispose();
  }
});

test("M10.3.2 P2-1/P2-2: last-row out-of-view ↓ re-centers; dynamic shrink clamp invalidates", () => {
  const h = createRootWidgetHarness({ childCount: 12 });
  try {
    h.render(100);
    h.widget.focusFirst("child-12"); // last row (index 12), offset 7
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    while (h.widget.scrollViewport(-1)) { /* scroll to top */ }
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.equal(cursorRow(h.render(100), 1), undefined, "last-row cursor out of view");
    // P2-1: ↓ at last row with out-of-view cursor centers back instead of no-op.
    h.widget.handleInput("\u001b[B");
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]", "↓ re-centered last-row cursor");
    assert.equal(h.widget.getSelectedSession(), "child-12");
    assert.match(cursorRow(h.render(100), 1)!, /❯.*child-12/);
    // Row 0 ↑ still leaves the tree (unchanged contract).
    h.widget.focusFirst("rootActor");
    assert.equal(h.widget.focused, true);
    h.widget.handleInput("\u001b[A");
    assert.equal(h.widget.focused, false, "Row 0 ↑ leaves tree");

    // P2-2: dynamic shrink clamps scrollOffset during getVisibleState();
    // scrollViewport must detect final != prevOffset and still invalidate/requestRender.
    for (let i = 0; i < 7; i += 1) assert.equal(h.widget.scrollViewport(1), true);
    assert.equal(rangeLabel(h.render(100)), "[8-13/13]");
    h.state.entries = h.state.entries.slice(0, 8); // 9 rows total, maxScroll = 3
    h.state.summary = makeSummary(h.state.entries);
    const renderRequestsBefore = h.tui.renderRequests;
    assert.equal(h.widget.scrollViewport(1), true, "clamp from 7 to 3 is a real viewport change");
    assert.ok(h.tui.renderRequests > renderRequestsBefore, "invalidate + requestRender emitted");
    assert.equal(rangeLabel(h.render(100)), "[4-9/9]", "cached frame invalidated after shrink");
  } finally {
    h.widget.dispose();
  }
});

test("M10.3.2 zero DECSET mouse mode writes and non-tree wheel passthrough", async () => {
  const h = createFullscreenHarness({ childCount: 12 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = h.render(100);
    const tree = h.component.renderRanges.treeRange!;
    const viewport = h.component.renderRanges.viewportRange!;
    assert.deepEqual(h.mouse(viewport.start, -1), { handled: true, render: true });
    assert.match(h.render(100).at(-2)!, /Follow: PAUSED \(↑1 lines/);
    assert.deepEqual(h.mouse(viewport.start, 1), { handled: true, render: true });
    assert.match(h.render(100).at(-2)!, /Follow: ON/);
    for (const y of [0, 1, 2, h.component.renderRanges.editorRange!.start, lines.length - 2, lines.length - 1]) {
      assert.deepEqual(h.mouse(y, -1), { handled: true, render: false }, `non-tree y=${y} swallowed`);
    }
    assert.equal(rangeLabel(h.render(100)), "[1-6/13]");
    assert.match(h.render(100).at(-2)!, /Follow: ON/);
    assert.equal(h.mouse(tree.start + 1, -1, "click"), undefined, "non-wheel passes through");

    const written = h.tui.writes.join("");
    for (const decset of ["?1000h", "?1002h", "?1003h", "?1006h"]) {
      assert.equal(written.includes(decset), false, `must never write ${decset}`);
    }
  } finally {
    h.component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// M10.3.2 Patch 2: shared footer status line permanent in all session views
// ---------------------------------------------------------------------------

test("M10.3.2 shared footer status: root and child fullscreen are 100% consistent, live updates + /freeze", async () => {
  const pauseState = makePauseState({ inFlightCount: 1, frozenWaiterCount: 2 });
  const h = createFullscreenHarness({ childCount: 12, pauseState });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const th = theme();
    const rootFooter = formatDelegationFooterStatus(h.state.summary, true, th, pauseState);
    assert.ok(rootFooter, "enabled delegation always has a footer line");
    const banner = formatPauseBanner(pauseState);
    assert.ok(banner, "/freeze banner present");
    assert.ok(banner.includes("❄ FROZEN"));
    assert.ok(rootFooter.includes(banner), "shared footer includes /freeze banner");
    for (const field of [
      "delegation ON (e1)",
      `active: ${h.state.summary.active}`,
      "pending-idle: 0",
      "idle: 0",
      "updated: ",
      "[Ctrl+Alt+O ▾]",
    ]) {
      assert.ok(rootFooter.includes(field), `footer includes ${field}`);
    }

    const lines = h.render(100);
    assert.equal(lines.at(-1), expectedFooterLine(rootFooter), "child fullscreen bottom row matches root footer exactly");
    assert.equal(visibleWidth(lines.at(-1)!), 100);
    assert.match(lines.at(-2)!, /Follow: ON/, "hint line sits directly above global status");
    // Pause banner adds a second tree header row; wheel on banner is swallowed, on data row scrolls.
    const tree = h.component.renderRanges.treeRange!;
    assert.ok(lines[tree.start + 1]!.includes("❄ FROZEN"), "pause banner is tree header row 2");
    assert.deepEqual(h.mouse(tree.start, 1), { handled: true, render: false }, "tree header consumed");
    assert.deepEqual(h.mouse(tree.start + 1, 1), { handled: true, render: false }, "pause banner row is not data");
    assert.deepEqual(h.mouse(tree.start + 2, 1), { handled: true, render: true });
    assert.equal(rangeLabel(h.render(100)), "[2-7/13]");

    // Live snapshot refresh updates the bottom status row in place.
    h.state.summary = {
      ...h.state.summary,
      epoch: 2,
      active: 4,
      pendingIdle: 3,
      completeIdle: 2,
      ready: 1,
      error: 1,
      latestUpdatedAt: 1_700_000_009_000,
    };
    h.emit();
    const expected = formatDelegationFooterStatus(h.state.summary, true, th, pauseState);
    assert.equal(h.render(100).at(-1), expectedFooterLine(expected));
    assert.ok(expected!.includes("error: 1") && expected!.includes("ready: 1"));
    assert.ok(expected!.includes("delegation ON (e2)"));

    // pauseBanner carried directly on summary (backwards-compatible signature) is preserved.
    const summaryWithBanner = { ...h.state.summary, pauseBanner: "❄ FROZEN (custom)" };
    assert.ok(formatDelegationFooterStatus(summaryWithBanner, false, th)!.includes("❄ FROZEN (custom)"));
    assert.ok(formatDelegationFooterStatus(summaryWithBanner, false, th)!.includes("[Ctrl+Alt+O ▸]"));

    // Dynamic pauseState true -> false: header rows 2 -> 1, wheel hit shifts by exactly 1 row,
    // and the global status line drops the /freeze banner in sync.
    h.state.pauseState = makePauseState({ paused: false, staggering: false });
    h.emit();
    const unpausedLines = h.render(100);
    const unpausedTree = h.component.renderRanges.treeRange!;
    assert.equal(unpausedLines[unpausedTree.start + 1]!.includes("❄ FROZEN"), false, "pause banner removed");
    assert.equal(rangeLabel(unpausedLines), "[2-7/13]");
    assert.equal(
      unpausedLines.at(-1),
      expectedFooterLine(formatDelegationFooterStatus(h.state.summary, true, th, h.state.pauseState)),
      "global status drops freeze banner",
    );
    assert.deepEqual(h.mouse(unpausedTree.start, 1), { handled: true, render: false }, "single header row consumed");
    assert.deepEqual(h.mouse(unpausedTree.start + 1, 1), { handled: true, render: true }, "first data row scrolls now");
    assert.equal(rangeLabel(h.render(100)), "[3-8/13]");
  } finally {
    h.component.dispose!();
  }
});

test("M10.3.2 child fullscreen height budget: bottom status permanent, rows <= terminal.rows - 1, ranges exact", () => {
  for (const rows of [5, 8, 10, 12, 13, 16, 24, 40, 50]) {
    const h = createFullscreenHarness({ rows, childCount: 12 });
    try {
      const lines = h.render(100);
      const limit = Math.max(1, rows - 1);
      assert.ok(lines.length <= limit, `rows=${rows}: ${lines.length} > ${limit}`);
      assert.equal(lines.at(-1), expectedFooterLine(formatDelegationFooterStatus(h.state.summary, true, theme())), "bottom status pinned");
      for (const line of lines) assert.equal(visibleWidth(line), 100, `rows=${rows}: exact width`);

      const ranges = h.component.renderRanges;
      assert.ok(ranges.headerRange!.start === 0, `rows=${rows}: header starts at 0`);
      assert.ok(ranges.headerRange!.end < lines.length, `rows=${rows}: headerRange in bounds`);
      assert.ok(ranges.viewportRange!.start === ranges.headerRange!.end + 2, `rows=${rows}: separator between header and body`);
      assert.ok(ranges.viewportRange!.end < lines.length, `rows=${rows}: viewportRange in bounds`);
      if (ranges.editorRange) {
        assert.ok(
          ranges.editorRange.start >= ranges.viewportRange!.end + 2 &&
            ranges.editorRange.start <= ranges.viewportRange!.end + 3,
          `rows=${rows}: banner+identity above editor`,
        );
        assert.ok(lines[ranges.editorRange.start - 1]!.includes("Viewing / Input:"), `rows=${rows}: identity above editor`);
        assert.ok(ranges.editorRange.end < lines.length);
      }
      if (ranges.treeRange) {
        assert.equal(ranges.treeRange.start, ranges.editorRange!.end + 1, `rows=${rows}: tree follows editor`);
        assert.ok(ranges.treeRange.end < lines.length);
      }
    } finally {
      h.component.dispose!();
    }
  }

  // P1-1: short terminals must keep the real Editor input/cursor line, never a lone border.
  for (const [rows, pauseState] of [[10, undefined], [12, makePauseState()]] as const) {
    const h = createFullscreenHarness({ rows, childCount: 12, pauseState });
    try {
      h.component.handleInput!("\u001b\u000f"); // focus editor
      h.component.handleInput!("helloM1032");
      const lines = h.render(100);
      assert.ok(lines.length <= Math.max(1, rows - 1), `rows=${rows}: height guard`);
      const editorRange = h.component.renderRanges.editorRange;
      assert.ok(editorRange, `rows=${rows}: editorRange survives`);
      const editorText = lines.slice(editorRange!.start, editorRange!.end + 1).join("\n");
      assert.ok(editorText.includes("helloM1032"), `rows=${rows}: input text survives`);
      assert.ok(
        editorText.includes(FAKE_CURSOR_START) || editorText.includes(CURSOR_MARKER),
        `rows=${rows}: cursor survives`,
      );
      assert.equal(editorText.includes("────"), false, `rows=${rows}: no horizontal border`);
      assert.equal(
        lines.at(-1),
        expectedFooterLine(formatDelegationFooterStatus(h.state.summary, true, theme(), pauseState)),
        `rows=${rows}: global status pinned`,
      );
    } finally {
      h.component.dispose!();
    }
  }
});

test("M10.3.2 Pending prune aboveEditor row: exact baseFixedRows budget on short/narrow terminals and 0 height at zero", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();
    registry.setPendingPseudoCompactNotice({ pendingCount: 4, deferredByDraft: false });
    for (const [rows, cols, pauseState] of [
      [5, 100, undefined],
      [8, 100, undefined],
      [10, 100, undefined],
      [12, 100, makePauseState()],
      [13, 100, undefined],
      [16, 60, undefined],
      [24, 40, undefined],
      [40, 100, undefined],
      [50, 100, undefined],
    ] as const) {
      const h = createFullscreenHarness({ rows, cols, childCount: 12, pauseState });
      try {
        const th = theme();
        const lines = h.render(cols);
        const limit = Math.max(1, rows - 1);
        assert.ok(lines.length <= limit, `rows=${rows}: ${lines.length} > ${limit}`);
        const ranges = h.component.renderRanges;
        const editorRange = ranges.editorRange;
        if (rows < 10) {
          assert.equal(lines.at(-1), expectedFooterLine(formatDelegationFooterStatus(h.state.summary, true, th, pauseState), cols));
          assert.equal(lines.at(-1)!.includes("Pending prune"), false);
          registry.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
          registry.setPendingPseudoCompactNotice({ pendingCount: 4, deferredByDraft: false });
          continue;
        }
        assert.ok(editorRange, `rows=${rows}: editorRange survives`);
        const noticeLine = lines[editorRange!.start - 1]!;
        const fullNotice = formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), th)!;
        if (cols >= visibleWidth(fullNotice)) {
          assert.equal(noticeLine.trimEnd(), fullNotice, `rows=${rows}: dedicated pending line above Editor`);
        } else {
          assert.match(noticeLine.replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""), /^⚠ Pending prune: 4 · /);
        }
        assert.match(noticeLine, /Pending prune: 4/);
        assert.match(lines[editorRange!.start - 2]!, /Viewing \/ Input:/, "identity bar on its own line");
        assert.equal(
          lines.at(-1),
          expectedFooterLine(formatDelegationFooterStatus(h.state.summary, true, th, pauseState), cols),
          `rows=${rows}: bottom status pinned without Pending prune`,
        );
        assert.equal(lines.at(-1)!.includes("Pending prune"), false);
        for (const line of lines) assert.equal(visibleWidth(line), cols, `rows=${rows}, cols=${cols}: exact width`);

        // deferredByDraft variant keeps a single line and exact height budget.
        registry.setPendingPseudoCompactNotice({ pendingCount: 4, deferredByDraft: true });
        const deferred = h.render(cols);
        assert.ok(deferred.length <= limit, `rows=${rows}: deferred budget`);
        const deferredLine = deferred[h.component.renderRanges.editorRange!.start - 1]!;
        assert.match(deferredLine, /Pending prune: 4/);
        const deferredFull = formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), th)!;
        if (cols >= visibleWidth(deferredFull)) {
          assert.match(deferredLine, /deferred: unsent draft/, `rows=${rows}: deferredByDraft text rendered`);
        }

        // pendingCount === 0 -> 0 line height for the notice (identity directly precedes Editor).
        registry.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
        const zero = h.render(cols);
        assert.ok(zero.length <= limit, `rows=${rows}: zero pending budget`);
        assert.match(zero[h.component.renderRanges.editorRange!.start - 1]!, /Viewing \/ Input:/);
        assert.equal(zero.some((line) => line.includes("Pending prune")), false);
        registry.setPendingPseudoCompactNotice({ pendingCount: 4, deferredByDraft: true });

        // rows=10/12 with pendingCount > 0: real Editor input/cursor survive (M10.3.2 border-shed contract).
        if (rows === 10 || rows === 12) {
          h.component.handleInput!("\u001b\u000f"); // focus editor
          h.component.handleInput!("helloM1035");
          const typed = h.render(cols);
          const typedRange = h.component.renderRanges.editorRange!;
          assert.ok(typedRange, `rows=${rows}: editorRange survives typing with pending notice`);
          const editorText = typed.slice(typedRange.start, typedRange.end + 1).join("\n");
          assert.ok(editorText.includes("helloM1035"), `rows=${rows}: typed input survives`);
          assert.ok(
            editorText.includes(FAKE_CURSOR_START) || editorText.includes(CURSOR_MARKER),
            `rows=${rows}: cursor survives`,
          );
          assert.equal(editorText.includes("────"), false, `rows=${rows}: no horizontal border`);
          assert.match(typed[typedRange.start - 1]!, /Pending prune: 4/, `rows=${rows}: notice above Editor`);
          assert.ok(typed.length <= limit, `rows=${rows}: typed render fits budget`);
        }
        registry.setPendingPseudoCompactNotice({ pendingCount: 4, deferredByDraft: false });
      } finally {
        h.component.dispose!();
      }
    }
  } finally {
    resetBridgeSpiRegistry();
  }
});
