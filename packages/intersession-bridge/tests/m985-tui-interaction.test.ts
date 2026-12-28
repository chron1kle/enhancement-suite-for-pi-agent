import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Editor,
  visibleWidth,
  type Component,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  applyUnfocusedGhostCursor,
  createSessionFullscreenComponent,
  DelegationCustomEditor,
  editorThemeFromHostTheme,
  matchesCtrlEnd,
  matchesCtrlHome,
  matchesShiftArrowFineScroll,
  MessageStreamRowCache,
  type DelegationPanelData,
  type SessionFullscreenOptions,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import {
  appendScrollbarColumns,
  computeScrollbarGeometry,
  computeVisibleTopLine,
  fitContentLine,
  renderScrollbarCell,
  SCROLLBAR_MIN_WIDTH,
  SCROLLBAR_THUMB_GLYPH,
  SCROLLBAR_TRACK_GLYPH,
  type ScrollbarGeometry,
} from "../src/tui-scrollbar.ts";
import {
  FOCUS_IN,
  FOCUS_OUT,
  FOCUS_REPORTING_DISABLE,
  FOCUS_REPORTING_ENABLE,
  MAX_PENDING_ESCAPE_LENGTH,
  parseSgrWheelChunks,
  parseSgrWheelFrame,
  stripFocusAndSgrMouseFrames,
  terminalFocusTracker,
  TerminalInputObserver,
  type InputEventEmitter,
} from "../src/terminal-input-observer.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";

const ROOT = "rootActor";
const VIEWPORT_TUI_KEY = Symbol.for("@earendil-works/pi-tui/viewport");
const FAKE_CURSOR_START = "\u001b_pi:fc\u0007";
const FAKE_CURSOR_END = "\u001b_pi:/fc\u0007";

function theme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

interface FakeTui extends Omit<TUI, "terminal"> {
  renderRequests: Array<boolean | undefined>;
  invalidateCalls: number;
  terminal: { rows: number; cols: number };
}

function fakeTui(rows = 40, cols = 100, viewportTui = true): FakeTui {
  const tui = {
    requestRender: (force?: boolean) => { tui.renderRequests.push(force); },
    setFocus: () => {},
    invalidate: () => { tui.invalidateCalls += 1; },
    renderRequests: [] as Array<boolean | undefined>,
    invalidateCalls: 0,
    terminalHeight: rows,
    terminal: { rows, cols },
    ...(viewportTui ? { [VIEWPORT_TUI_KEY]: true } : {}),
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

type FakeStdin = EventEmitter;

function fakeStdin(): FakeStdin {
  return new EventEmitter() as FakeStdin;
}

interface RecordingStdout {
  writes: string[];
  isTTY?: boolean;
  write(data: string): void;
}

function recordingStdout(isTTY = true): RecordingStdout {
  return {
    writes: [],
    isTTY,
    write(data: string) { this.writes.push(data); },
  };
}

interface Harness {
  state: { entries: WorkerPanelEntry[]; activeTarget: string };
  listeners: Set<() => void>;
  emit: () => void;
  tui: FakeTui;
  stdin: FakeStdin;
  component: ReturnType<typeof createSessionFullscreenComponent>;
  rootSwitches: number;
  render: (width?: number) => string[];
  hint: (width?: number) => string;
  mouse: (
    y: number,
    wheelDelta: number,
    type?: TuiMouseEvent["type"],
  ) => TuiMouseEventResult | undefined;
}

function createHarness(options: {
  viewportTui?: boolean;
  historyLines?: string[];
  entries?: WorkerPanelEntry[];
  rows?: number;
  cols?: number;
  injectStdin?: boolean;
} = {}): Harness {
  const viewportTui = options.viewportTui ?? true;
  const tui = fakeTui(options.rows ?? 40, options.cols ?? 100, viewportTui);
  const stdin = fakeStdin();
  const state = {
    entries: options.entries ?? [
      makeEntry("child-1", { status: "running_tool" }),
      makeEntry("child-2", { status: "idle" }),
      makeEntry("child-3", { status: "waiting_llm" }),
    ],
    activeTarget: "child-1",
  };
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  let rootSwitches = 0;
  const historyLines = options.historyLines ?? Array.from(
    { length: 60 },
    (_, i) => `line-${String(i).padStart(3, "0")} message body`,
  );
  const getTreeData = (): DelegationPanelData => ({
    summary: makeSummary(state.entries),
    workers: state.entries,
    expanded: true,
    tailLines: 5,
    rootActor: ROOT,
    activeSessionTarget: state.activeTarget,
    suppressed: false,
  });
  const opts: SessionFullscreenOptions = {
    initialTarget: "child-1",
    getRootActor: () => ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries: () => state.entries,
    getTreeData,
    getActiveTarget: () => state.activeTarget,
    setActiveTarget: (target) => { state.activeTarget = target; },
    onSwitchToRoot: () => { rootSwitches += 1; state.activeTarget = ROOT; },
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
    passiveWheelStdin: options.injectStdin === false ? undefined : stdin,
  };
  const component = createSessionFullscreenComponent(tui as unknown as TUI, theme(), () => {}, opts);
  const render = (width = 100) => {
    const lines = component.render!(width) as string[];
    return lines;
  };
  const mouse = (
    y: number,
    wheelDelta: number,
    type: TuiMouseEvent["type"] = "wheel",
  ): TuiMouseEventResult | undefined => component.handleMouse?.({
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
  });
  return {
    state,
    listeners,
    emit,
    tui,
    stdin,
    component,
    rootSwitches,
    render,
    hint: (width = 100) => render(width).at(-2) ?? "",
    mouse,
  };
}

function wheelEvent(y: number, wheelDelta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 5,
    y,
    screenX: 5,
    screenY: y,
    width: 100,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  };
}

// ---------------------------------------------------------------------------
// 1B: pure visual right-side scrollbar
// ---------------------------------------------------------------------------

test("1B: scrollbar geometry: top/middle/bottom, min 1-line thumb, silent when unoverflowed, hidden <16", () => {
  const th = theme();
  const totalLines = 200;
  const viewportHeight = 20;
  const top = computeScrollbarGeometry(100, viewportHeight, totalLines, totalLines - viewportHeight);
  assert.equal(top.enabled, true);
  assert.equal(top.contentWidth, 98);
  assert.equal(top.separatorColumn, 98);
  assert.equal(top.scrollbarColumn, 99);
  assert.equal(top.thumbHeight, 2);
  assert.equal(top.thumbTop, 0);
  assert.equal(top.topLine, 0);
  assert.equal(computeVisibleTopLine(totalLines, viewportHeight, totalLines - viewportHeight), 0);

  const bottom = computeScrollbarGeometry(100, viewportHeight, totalLines, 0);
  assert.equal(bottom.thumbTop, viewportHeight - bottom.thumbHeight);
  assert.equal(bottom.topLine, totalLines - viewportHeight);

  const middle = computeScrollbarGeometry(100, viewportHeight, totalLines, 90);
  assert.equal(middle.topLine, 90);
  assert.equal(middle.thumbTop, Math.round((90 / (totalLines - viewportHeight)) * (viewportHeight - middle.thumbHeight)));

  const huge = computeScrollbarGeometry(100, 20, 10_000, 0);
  assert.equal(huge.thumbHeight, 1, "thumb never shrinks below 1 row");
  assert.equal(huge.thumbTop, 19);

  const silent = computeScrollbarGeometry(100, 20, 10, 0);
  assert.equal(silent.thumbHeight, 0);
  for (let row = 0; row < 20; row += 1) {
    assert.equal(renderScrollbarCell(silent, row, th), " ", "no visual noise when content fits");
  }

  const narrow = computeScrollbarGeometry(SCROLLBAR_MIN_WIDTH - 1, 20, 200, 0);
  assert.equal(narrow.enabled, false);
  assert.equal(narrow.contentWidth, 15, "no 2-column reservation on narrow screens");
  assert.equal(narrow.scrollbarColumn, -1);
  assert.equal(renderScrollbarCell(narrow, 0, th), " ");
  assert.equal(appendScrollbarColumns("abc", narrow, 0, th), "abc".padEnd(15, " "));

  const exactMin = computeScrollbarGeometry(SCROLLBAR_MIN_WIDTH, 20, 200, 0);
  assert.equal(exactMin.enabled, true);
  assert.equal(exactMin.contentWidth, 14);
  assert.equal(exactMin.scrollbarColumn, 15);
});

test("1B: rendered viewport reserves exact isolation gap + scrollbar and never wraps body into them", async () => {
  const h = createHarness({
    historyLines: Array.from({ length: 50 }, (_, i) => `${"X".repeat(120)} row-${i}`),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const width = 100;
    const lines = h.render(width);
    const geom = computeScrollbarGeometry(width, 1, 1, 0);
    assert.ok(lines.every((line) => visibleWidth(line) === width), "every row matches exact terminal width");

    const range = h.component.renderRanges.viewportRange!;
    assert.ok(range.end > range.start);
    let thumbRows = 0;
    for (let i = range.start; i <= range.end; i += 1) {
      const line = lines[i]!;
      assert.equal(line[line.length - 2], " ", "1-column isolation gap stays blank");
      assert.ok(
        line[line.length - 1] === SCROLLBAR_TRACK_GLYPH || line[line.length - 1] === SCROLLBAR_THUMB_GLYPH,
        "last column is track or thumb",
      );
      if (line[line.length - 1] === SCROLLBAR_THUMB_GLYPH) thumbRows += 1;
      const body = line.slice(0, geom.contentWidth);
      assert.equal(visibleWidth(body), geom.contentWidth, "body line never crosses into gap/scrollbar");
      assert.ok(!body.includes(SCROLLBAR_THUMB_GLYPH), "body text never contains thumb glyph");
    }
    assert.ok(thumbRows >= 1, "thumb visible when content overflows");
    assert.equal(
      lines[range.end]![lines[range.end]!.length - 1],
      SCROLLBAR_THUMB_GLYPH,
      "Follow: ON renders thumb at the very bottom",
    );

    // Scroll to top: thumbTop === 0 and bottom row is track only.
    h.component.handleInput!("\u001b[1;5H");
    const topLines = h.render(width);
    assert.equal(topLines[range.start]![topLines[range.start]!.length - 1], SCROLLBAR_THUMB_GLYPH);
    assert.ok(topLines.at(-2)!.includes("Follow: PAUSED"));
    assert.match(topLines.at(-2)!, /Follow: PAUSED \(↑\d+ lines/);

    // Width change invalidates MessageStreamRowCache width key and re-wraps body exactly.
    const missesBefore = h.component.messageRowCacheStats.misses;
    const narrowLines = h.render(80);
    assert.ok(h.component.messageRowCacheStats.misses > missesBefore, "width key change rebuilds cache");
    const narrowGeometry = computeScrollbarGeometry(80, 1, 1, 0);
    assert.ok(narrowLines.every((line) => visibleWidth(line) === 80));
    for (let i = h.component.renderRanges.viewportRange!.start; i <= h.component.renderRanges.viewportRange!.end; i += 1) {
      assert.equal(visibleWidth(narrowLines[i]!.slice(0, narrowGeometry.contentWidth)), narrowGeometry.contentWidth);
    }
  } finally {
    h.component.dispose!();
  }
});

test("1B: no-overflow silent scrollbar, narrow <16 graceful degradation, cache width alignment", async () => {
  const h = createHarness({ historyLines: ["short one", "short two"] });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = h.render(100);
    const range = h.component.renderRanges.viewportRange!;
    for (let i = range.start; i <= range.end; i += 1) {
      assert.equal(lines[i]!.slice(-2), "  ", "silent blank columns when content fits");
    }
    assert.ok(!h.hint().includes("PAUSED"), "Follow: ON at bottom");

    const narrow = h.render(12);
    assert.ok(narrow.every((line) => visibleWidth(line) === 12), "narrow render never exceeds width");
    assert.ok(!narrow.some((line) => line.includes(SCROLLBAR_THUMB_GLYPH) || line.includes(SCROLLBAR_TRACK_GLYPH)));
    assert.equal(visibleWidth(fitContentLine("abcdefghijklmnop", 12)), 12);

    const cache = new MessageStreamRowCache();
    const rows = cache.getRows("sig|98", () => [{ kind: "assistant", lines: ["hello"] }], 96, false, theme());
    assert.equal(rows.length, 2);
    assert.equal(cache.getStats().misses, 1);
    cache.getRows("sig|98", () => [{ kind: "assistant", lines: ["hello"] }], 96, false, theme());
    assert.equal(cache.getStats().hits, 1, "stable contentWidth key reuses rows");
    cache.getRows("sig|88", () => [{ kind: "assistant", lines: ["hello"] }], 86, false, theme());
    assert.equal(cache.getStats().misses, 2, "changed contentWidth key rebuilds rows");
  } finally {
    h.component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 2A-1 line: wheel zoning, keyboard navigation, dynamic follow hint
// ---------------------------------------------------------------------------

test("2A-1: handleMouse wheel is strictly 1 line per zone and non-wheel events pass through for selection", async () => {
  const h = createHarness();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.render(100);
    const ranges = h.component.renderRanges;
    const v = ranges.viewportRange!;
    const t = ranges.treeRange!;
    const e = ranges.editorRange!;
    const header = ranges.headerRange!;

    // All non-wheel left events MUST return undefined (host native copy-on-select).
    for (const type of ["press", "drag", "release", "click", "move"] as const) {
      for (const y of [header.start, v.start, e.start, t.start, 99]) {
        assert.equal(h.mouse(y, 0, type), undefined, `${type} at y=${y} must pass through`);
      }
    }
    assert.equal(h.component.handleMouse!(wheelEvent(v.start, 0)), undefined, "zero wheelDelta is ignored");

    // Viewport wheel: direction only, fixed 1 line regardless of magnitude.
    const upResult = h.mouse(v.start, -99);
    assert.deepEqual(upResult, { handled: true, render: true });
    // Initial tree focus: dynamic hint advertises `End bottom`.
    assert.match(h.hint(), /Follow: PAUSED \(↑1 lines · End bottom\)/);
    assert.deepEqual(h.mouse(v.start, -3), { handled: true, render: true });
    assert.match(h.hint(), /Follow: PAUSED \(↑2 lines/);
    assert.deepEqual(h.mouse(v.start, 99), { handled: true, render: true });
    assert.match(h.hint(), /Follow: PAUSED \(↑1 lines/);
    assert.deepEqual(h.mouse(v.start, 1), { handled: true, render: true });
    assert.match(h.hint(), /Follow: ON/);

    // Editor focus: dynamic hint advertises `Ctrl+End bottom`.
    h.component.handleInput!("\u001b\u000f");
    assert.equal(h.component.focused, true);
    assert.deepEqual(h.mouse(v.start, -1), { handled: true, render: true });
    assert.match(h.hint(), /Follow: PAUSED \(↑1 lines · Ctrl\+End bottom\)/);
    assert.deepEqual(h.mouse(v.start, 1), { handled: true, render: true });
    assert.match(h.hint(), /Follow: ON/);

    // Tree data-row wheel scrolls the viewport 1 row without moving cursor or switching view.
    const beforeTree = h.component.selectedTreeSession;
    assert.equal(beforeTree, "child-1");
    const firstTreeDataRow = t.start + 1;
    assert.deepEqual(h.mouse(firstTreeDataRow, 1), { handled: true, render: false }, "tree fits: boundary consumed");
    assert.equal(h.component.selectedTreeSession, "child-1", "tree cursor fixed");
    assert.equal(h.state.activeTarget, "child-1", "no viewport switch");
    assert.equal(h.rootSwitches, 0);
    assert.match(h.hint(), /Follow: ON/, "message viewport untouched by tree wheel");

    // Tree header row is not a tree data row: consumed without scrolling cursor or messages.
    assert.deepEqual(h.mouse(t.start, -50), { handled: true, render: false });
    assert.equal(h.component.selectedTreeSession, "child-1");
    assert.match(h.hint(), /Follow: ON/, "messages unchanged");

    // Editor / header / hint zones swallow wheel without scrolling or moving tree cursor.
    const treeSelection = h.component.selectedTreeSession;
    assert.deepEqual(h.mouse(e.start, -50), { handled: true, render: false });
    assert.deepEqual(h.mouse(header.start, -50), { handled: true, render: false });
    assert.deepEqual(h.mouse(h.render(100).length - 1, -50), { handled: true, render: false });
    assert.equal(h.component.selectedTreeSession, treeSelection, "tree unchanged");
    assert.match(h.hint(), /Follow: ON/, "messages unchanged");
  } finally {
    h.component.dispose!();
  }
});

test("2A-1: split SGR wheel chunks, altScreen no-double-scroll, mainScreen passive fallback", async () => {
  assert.deepEqual(
    parseSgrWheelChunks(["\u001b[<64;1", ";8M", "\u001b[<65;12;8M", "\u001b[<35;3;4M"]),
    [
      { direction: "up", x: 0, y: 7 },
      { direction: "down", x: 11, y: 7 },
    ],
  );
  assert.deepEqual(parseSgrWheelFrame("\u001b[<68;2;3M"), { direction: "up", x: 1, y: 2 });
  assert.equal(parseSgrWheelFrame("\u001b[<35;2;3M"), undefined);
  assert.equal(parseSgrWheelFrame("\u001b[<0;2;3M"), undefined);

  // altScreen: wheel goes exclusively through handleMouse; passive stdin callback is inert.
  const alt = createHarness({ viewportTui: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = alt.render(100);
    const viewportY = alt.component.renderRanges.viewportRange!.start + 1;
    const row = viewportY + 1; // SGR rows are 1-based
    alt.stdin.emit("data", `\u001b[<64;5;${String(row).slice(0, 1)}`);
    alt.stdin.emit("data", `${String(row).slice(1)}M`);
    assert.match(alt.hint(), /Follow: ON/, "no passive wheel double-scroll under altScreen");
    assert.equal(lines.length, alt.render(100).length);
    alt.component.handleMouse!(wheelEvent(viewportY, -1));
    assert.match(alt.hint(), /Follow: PAUSED \(↑1 lines/, "handleMouse remains active");
  } finally {
    alt.component.dispose!();
    assert.equal(alt.stdin.listenerCount("data"), 0);
  }

  // mainScreen: passive stdin SGR wheel decodes split chunks and scrolls exactly 1 line.
  const main = createHarness({ viewportTui: false });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    main.render(100);
    const viewportY = main.component.renderRanges.viewportRange!.start;
    const row = viewportY + 1;
    const frame = `\u001b[<64;5;${row}M`;
    main.stdin.emit("data", frame.slice(0, 8));
    main.stdin.emit("data", frame.slice(8));
    assert.match(main.hint(), /Follow: PAUSED \(↑1 lines/, "passive fallback scrolls 1 line");
    main.stdin.emit("data", `\u001b[<65;5;${row}M`);
    assert.match(main.hint(), /Follow: ON/, "down wheel restores Follow: ON");
  } finally {
    main.component.dispose!();
    assert.equal(main.stdin.listenerCount("data"), 0, "passive listener 100% removed on dispose");
  }
});

test("2A-1: full-focus keyboard navigation (PgUp/PgDn, Shift+arrows, Ctrl+End/Home, tree Home/End)", async () => {
  assert.equal(matchesShiftArrowFineScroll("\u001b[A"), undefined);
  assert.equal(matchesShiftArrowFineScroll("\u001b[B"), undefined);
  for (const seq of ["\u001b[1;2A", "\u001b[1;2:1A", "\u001b[a"]) {
    assert.equal(matchesShiftArrowFineScroll(seq), "up", seq);
  }
  for (const seq of ["\u001b[1;2B", "\u001b[1;2:1B", "\u001b[b"]) {
    assert.equal(matchesShiftArrowFineScroll(seq), "down", seq);
  }
  // Printable uppercase A/B encodings must NEVER be hijacked as Shift+arrow.
  for (const seq of ["\u001b[65;2u", "\u001b[65;2:1u", "\u001b[27;2;65~", "A"]) {
    assert.equal(matchesShiftArrowFineScroll(seq), undefined, seq);
  }
  for (const seq of ["\u001b[66;2u", "\u001b[66;2:1u", "\u001b[27;2;66~", "B"]) {
    assert.equal(matchesShiftArrowFineScroll(seq), undefined, seq);
  }
  for (const seq of ["\u001b[1;5F", "\u001b[1;5:1F", "\u001b[4;5~"]) assert.equal(matchesCtrlEnd(seq), true, seq);
  for (const seq of ["\u001b[1;5H", "\u001b[1;5:1H", "\u001b[1;5~"]) assert.equal(matchesCtrlHome(seq), true, seq);
  assert.equal(matchesCtrlEnd("\u001b[F"), false);
  assert.equal(matchesCtrlHome("\u001b[H"), false);

  const h = createHarness();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.render(100);
    // Toggle focus from initial tree to editor.
    h.component.handleInput!("\u001b\u000f");
    assert.equal(h.component.focused, true);

    // Plain arrows must remain editor keys, never message scroll.
    h.component.handleInput!("\u001b[A");
    h.component.handleInput!("\u001b[B");
    assert.match(h.hint(), /Follow: ON/);
    // ArrowDown on an empty editor legitimately transfers focus to the tree.
    if (!h.component.focused) h.component.handleInput!("\u001b\u000f");
    assert.equal(h.component.focused, true);

    // Shift+↑/↓: 1 line each across CSI and rxvt variants.
    h.component.handleInput!("\u001b[1;2A");
    assert.match(h.hint(), /Follow: PAUSED \(↑1 lines · Ctrl\+End bottom\)/);
    h.component.handleInput!("\u001b[1;2:1A");
    assert.match(h.hint(), /Follow: PAUSED \(↑2 lines/);
    h.component.handleInput!("\u001b[b");
    assert.match(h.hint(), /Follow: PAUSED \(↑1 lines/);
    h.component.handleInput!("\u001b[1;2B");
    assert.match(h.hint(), /Follow: ON/);

    // P1-1: uppercase A/B encodings reach the child editor and never scroll.
    for (const seq of ["\u001b[65;2u", "\u001b[27;2;65~", "\u001b[66;2u", "\u001b[27;2;66~", "A", "B"]) {
      h.component.handleInput!(seq);
    }
    assert.match(h.hint(), /Follow: ON/, "uppercase A/B never scroll");
    const editorLines = h.render(100).slice(
      h.component.renderRanges.editorRange!.start,
      h.component.renderRanges.editorRange!.end + 1,
    ).join("\n");
    assert.ok(editorLines.includes("AABBAB"), "uppercase A/B inserted into SessionChildEditor");

    // PgUp/PgDn in editor focus.
    h.component.handleInput!("\u001b[5~");
    assert.match(h.hint(), /Follow: PAUSED \(↑10 lines/);
    h.component.handleInput!("\u001b[6~");
    assert.match(h.hint(), /Follow: ON/);

    // Ctrl+Home from editor focus jumps to top with PAUSED hint.
    h.component.handleInput!("\u001b[1;5H");
    assert.match(h.hint(), /Follow: PAUSED \(↑\d+ lines · Ctrl\+End bottom\)/);
    const topThumb = h.component.renderRanges.viewportRange!;
    assert.equal(
      h.render(100)[topThumb.start]![h.render(100)[topThumb.start]!.length - 1],
      SCROLLBAR_THUMB_GLYPH,
    );

    // Plain End / Home in editor focus must NOT hijack line-end/line-start keys.
    h.component.handleInput!("\u001b[F");
    assert.match(h.hint(), /Follow: PAUSED \(↑\d+ lines/);
    h.component.handleInput!("\u001b[H");
    assert.match(h.hint(), /Follow: PAUSED \(↑\d+ lines/);

    // Ctrl+End restores Follow: ON across variants.
    h.component.handleInput!("\u001b[4;5~");
    assert.match(h.hint(), /Follow: ON/);
    assert.ok(!h.hint().includes("PAUSED"));

    // Tree focus: Home/End also jump; hint uses `End bottom` (no Ctrl).
    h.component.handleInput!("\u001b\u000f");
    assert.equal(h.component.focused, false);
    h.component.handleInput!("\u001b[H");
    assert.match(h.hint(), /Follow: PAUSED \(↑\d+ lines · End bottom\)/);
    h.component.handleInput!("\u001b[F");
    assert.match(h.hint(), /Follow: ON/);
    h.component.handleInput!("\u001b[5~");
    assert.match(h.hint(), /Follow: PAUSED \(↑10 lines/);
    h.component.handleInput!("\u001b[1;5:1F");
    assert.match(h.hint(), /Follow: ON/);
  } finally {
    h.component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 3A: terminal focus observer, ghost cursor, dim border, lifecycle
// ---------------------------------------------------------------------------

test("3A: cross-chunk focus frames, SGR mouse frames never self-heal, real keys self-heal", () => {
  const stdin = fakeStdin();
  const stdout = recordingStdout(false);
  const changes: boolean[] = [];
  const observer = new TerminalInputObserver({
    stdin,
    stdout,
    enablePassiveWheel: true,
    onFocusChange: (focused) => changes.push(focused),
  });
  try {
    assert.equal(observer.isFocused, true);
    assert.equal(stdout.writes.length, 0, "default mode writes zero DECSET");

    // Split \x1b + [O across chunks.
    observer.observe("\u001b");
    observer.observe("[O");
    assert.equal(observer.isFocused, false);
    assert.deepEqual(changes, [false]);

    // Split SGR motion/wheel frames must NEVER self-heal focus.
    observer.observe("\u001b[<35;12;8");
    observer.observe("M");
    observer.observe("\u001b[<35;12;8m");
    observer.observe("\u001b[<64;1;2M");
    assert.equal(observer.isFocused, false, "SGR mouse frames do not trigger self-heal");
    assert.deepEqual(changes, [false]);

    // Split \x1b[ + I restores focus.
    observer.observe("\u001b[");
    observer.observe("I");
    assert.equal(observer.isFocused, true);
    assert.deepEqual(changes, [false, true]);

    // Real key while blurred immediately self-heals (split CSI-u variant).
    observer.observe(FOCUS_OUT);
    assert.equal(observer.isFocused, false);
    observer.observe("\u001b[65;2");
    observer.observe("u");
    assert.equal(observer.isFocused, true);
    assert.deepEqual(changes, [false, true, false, true]);

    // Bounded residue on malformed ESC flood.
    observer.observe(FOCUS_OUT);
    observer.observe("\u001b[" + "1".repeat(MAX_PENDING_ESCAPE_LENGTH * 3));
    assert.equal(observer.isFocused, true, "malformed escape flood self-heals and cannot accumulate forever");
    observer.observe(FOCUS_OUT);
    assert.equal(observer.isFocused, false, "observer remains functional after residue flush");
  } finally {
    observer.dispose();
  }
  assert.equal(stdin.listenerCount("data"), 0);
  assert.equal(stdout.writes.length, 0);
});

test("3A: manageFocusReporting DECSET only for mainScreen TTY, idempotent dispose, focus frame consumption", () => {
  const stdin = fakeStdin();
  const stdout = recordingStdout(true);
  const observer = new TerminalInputObserver({
    stdin,
    stdout,
    manageFocusReporting: true,
  });
  try {
    assert.deepEqual(stdout.writes, [FOCUS_REPORTING_ENABLE]);
    assert.deepEqual(observer.consumeFocusFrame(FOCUS_IN), { consume: true });
    assert.deepEqual(observer.consumeFocusFrame(FOCUS_OUT), { consume: true });
    assert.equal(observer.consumeFocusFrame("x"), undefined);
    assert.equal(observer.consumeFocusFrame("\u001b[A"), undefined);
    assert.equal(
      stripFocusAndSgrMouseFrames(`${FOCUS_OUT}\u001b[<35;1;2Mabc${FOCUS_IN}`),
      "abc",
    );
  } finally {
    observer.dispose();
    observer.dispose();
  }
  assert.deepEqual(stdout.writes, [FOCUS_REPORTING_ENABLE, FOCUS_REPORTING_DISABLE], "idempotent ?1004l");
  assert.equal(stdin.listenerCount("data"), 0);
  assert.ok(!stdout.writes.some((w) => /\?100[0236]h/.test(w)), "never enables button/motion mouse reporting");
});

test("3A: pure ghost-cursor transform preserves display width, blank lines, trailing spaces, wide chars", () => {
  const wide = CJK_TEXT;
  const cases = [
    `${CURSOR_MARKER}${FAKE_CURSOR_START}X${FAKE_CURSOR_END}`,
    `${FAKE_CURSOR_START}${wide}${FAKE_CURSOR_END} tail`,
    `${FAKE_CURSOR_START}ab`,
    "",
    "   ",
    `${FAKE_CURSOR_START}   ${FAKE_CURSOR_END}`,
  ];
  const out = applyUnfocusedGhostCursor(cases);
  for (let i = 0; i < cases.length; i += 1) {
    const resolvedBefore = (cases[i]!.includes(FAKE_CURSOR_START) ? cases[i]!.replaceAll(FAKE_CURSOR_START, "").replaceAll(FAKE_CURSOR_END, "") : cases[i]!);
    assert.equal(visibleWidth(out[i]!), visibleWidth(resolvedBefore!), `display width preserved at case ${i}`);
    assert.ok(!out[i]!.includes(CURSOR_MARKER));
    assert.ok(!out[i]!.includes(FAKE_CURSOR_START));
    assert.ok(!out[i]!.includes("\u001b[7m"));
  }
  assert.equal(out[0], "\u001b[4m\u001b[2mX\u001b[24m\u001b[22m");
  assert.ok(out[1]!.includes("\u001b[4m\u001b[2m" + wide + "\u001b[24m\u001b[22m tail"));
  assert.ok(out[2]!.includes("\u001b[4m\u001b[2mab\u001b[24m\u001b[22m"));
  assert.equal(out[3], "");
  assert.equal(out[4], "   ");
  assert.ok(out[5]!.includes("\u001b[4m\u001b[2m   \u001b[24m\u001b[22m"), "trailing spaces kept");
});

const CJK_TEXT = "中文";

test("3A: both editors render dim underlined ghost cursor + dim border when unfocused, restore on focus", async () => {
  const tui = fakeTui();
  terminalFocusTracker.setFocused(true);
  const editorTheme = editorThemeFromHostTheme(theme());
  const keybindings = { matches: () => false } as unknown as KeybindingsManager;
  const hostEditor = new DelegationCustomEditor(tui as unknown as TUI, editorTheme, keybindings, {
    canFocusTree: () => false,
    focusTree: () => {},
  });
  const h = createHarness();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    hostEditor.focused = true;
    hostEditor.setText("draft");
    const focusedHost = hostEditor.render(60).join("\n");
    assert.ok(!focusedHost.includes("\u001b[4m\u001b[2m"), "focused host editor has no ghost cursor");

    terminalFocusTracker.setFocused(false);
    const blurredHost = hostEditor.render(60).join("\n");
    assert.ok(blurredHost.includes("\u001b[2m"), "dim border / ghost cursor active");
    assert.ok(blurredHost.includes("\u001b[4m\u001b[2m"), "underline + dim fake cursor active");
    assert.ok(!blurredHost.includes("\u001b[7m"), "no inverse-video cursor while unfocused");
    assert.equal(hostEditor.borderColor, editorTheme.borderColor, "borderColor restored by try/finally");

    // Child editor inside fullscreen view shares the exact same focus state.
    terminalFocusTracker.setFocused(true);
    h.component.handleInput!("\u001b\u000f"); // editor focus
    assert.equal(h.component.focused, true);
    const focusedChildEditor = h.render(100).slice(
      h.component.renderRanges.editorRange!.start,
      h.component.renderRanges.editorRange!.end + 1,
    ).join("\n");
    assert.ok(!focusedChildEditor.includes("\u001b[4m\u001b[2m"), "focused child editor has no ghost cursor");

    terminalFocusTracker.setFocused(false);
    const blurredChildEditor = h.render(100).slice(
      h.component.renderRanges.editorRange!.start,
      h.component.renderRanges.editorRange!.end + 1,
    ).join("\n");
    assert.ok(blurredChildEditor.includes("\u001b[4m\u001b[2m"), "child editor renders underlined dim ghost cursor");
    assert.ok(blurredChildEditor.includes("\u001b[2m"), "child editor dims its border");
    assert.ok(!blurredChildEditor.includes("\u001b[7m"), "child editor has no inverse cursor while blurred");

    terminalFocusTracker.setFocused(true);
    assert.equal(
      h.render(100).slice(
        h.component.renderRanges.editorRange!.start,
        h.component.renderRanges.editorRange!.end + 1,
      ).join("\n"),
      focusedChildEditor,
      "focus-in restores child editor rendering",
    );

    terminalFocusTracker.setFocused(true);
    assert.equal(hostEditor.render(60).join("\n"), focusedHost, "focus-in restores root editor rendering");

    // Focus-tracker subscriptions trigger redraw requests.
    const requestsBefore = tui.renderRequests.length;
    terminalFocusTracker.setFocused(false);
    assert.ok(tui.renderRequests.length > requestsBefore, "focus change triggers requestRender");
    assert.equal(terminalFocusTracker.listenerCount >= 3, true, "editors and fullscreen view subscribe");
  } finally {
    terminalFocusTracker.setFocused(true);
    h.component.dispose!();
    hostEditor.dispose();
  }
  assert.ok(terminalFocusTracker.listenerCount <= 1, "no listener leak after dispose (test harness residual only)");
});

test("3A: repeated mount/dispose cycles leave zero stdin, focus subscription, or observer leaks", async () => {
  const stdin = fakeStdin();
  const stdout = recordingStdout(true);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const observer = new TerminalInputObserver({ stdin, stdout, manageFocusReporting: true });
    const h = createHarness({ viewportTui: false, injectStdin: false });
    try {
      observer.observe(FOCUS_OUT);
      assert.equal(observer.isFocused, false);
      h.render(100);
      h.component.handleInput!("\u001b\u000f");
      assert.equal(h.component.focused, true);
    } finally {
      h.component.dispose!();
      observer.dispose();
    }
    assert.equal(stdin.listenerCount("data"), 0, `cycle ${cycle} stdin listener cleaned`);
  }
  assert.equal(stdout.writes.filter((w) => w === FOCUS_REPORTING_ENABLE).length, 3);
  assert.equal(stdout.writes.filter((w) => w === FOCUS_REPORTING_DISABLE).length, 3);
  assert.equal(terminalFocusTracker.listenerCount, 0, "zero focus subscriptions remain");
});

// ---------------------------------------------------------------------------
// M9.85 NO-GO remediation: P1-1..P1-4 + P2-1..P2-5 regressions
// ---------------------------------------------------------------------------

test("P1-1: printable uppercase A/B encodings insert into child editor without scrolling", async () => {
  const h = createHarness();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.render(100);
    h.component.handleInput!("\u001b\u000f"); // editor focus
    assert.equal(h.component.focused, true);

    const encodings = ["\u001b[65;2u", "\u001b[27;2;65~", "\u001b[66;2u", "\u001b[27;2;66~", "A", "B"];
    for (const seq of encodings) {
      h.component.handleInput!(seq);
      assert.match(h.hint(), /Follow: ON/, `${JSON.stringify(seq)} must not scroll`);
    }
    const editorLines = h.render(100).slice(
      h.component.renderRanges.editorRange!.start,
      h.component.renderRanges.editorRange!.end + 1,
    ).join("\n");
    assert.ok(editorLines.includes("AABBAB"), "all uppercase A/B bytes reach SessionChildEditor");
    assert.equal(h.component.messageRowCacheStats.misses, 1, "message rows untouched by typing");
  } finally {
    h.component.dispose!();
  }
});

test("P1-2: capturesViewportInput lets real TuiAltScreen viewport gate defer to component", async () => {
  const h = createHarness({ viewportTui: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.render(100);
    assert.equal(h.component.capturesViewportInput, true);

    // Invoke the actual installed host gate method with a minimal alt-screen receiver.
    const { TuiAltScreen } = await import("@earendil-works/pi-tui");
    const hostReceiver = {
      getFocusedComponent: () => h.component,
      isOverlayFocused: () => false,
      activeSearch: undefined,
    };
    const gate = (TuiAltScreen.prototype as unknown as { shouldDeferViewportInput: (this: unknown) => boolean }).shouldDeferViewportInput;
    assert.equal(
      gate.call(hostReceiver),
      true,
      "host alt-screen defers PgUp/PgDn/Ctrl+Home/Ctrl+End",
    );

    // Once deferred, the component handles all four keys itself.
    h.component.handleInput!("\u001b[5~");
    assert.match(h.hint(), /Follow: PAUSED \(↑10 lines/);
    h.component.handleInput!("\u001b[6~");
    assert.match(h.hint(), /Follow: ON/);
    h.component.handleInput!("\u001b[1;5H");
    assert.match(h.hint(), /Follow: PAUSED \(↑\d+ lines/);
    h.component.handleInput!("\u001b[1;5F");
    assert.match(h.hint(), /Follow: ON/);
  } finally {
    h.component.dispose!();
  }
});

test("P1-3: isolated ESC boundary, unref idle flush, X10/SGR mouse frames never self-heal", async () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // Focused: isolated ESC followed by FOCUS_OUT (same chunk or later chunk) must not lose FOCUS_OUT.
  for (const chunks of [["\u001b", "\u001b[O"], ["\u001b\u001b[O"]]) {
    const observer = new TerminalInputObserver({ stdin: fakeStdin(), escapeTimeoutMs: 30 });
    try {
      for (const chunk of chunks) observer.observe(chunk);
      assert.equal(observer.isFocused, false, `FOCUS_OUT preserved after ${JSON.stringify(chunks)}`);
    } finally {
      observer.dispose();
    }
  }

  // Blurred: bare ESC self-heals via escapeTimeoutMs (unref'd timer).
  {
    const observer = new TerminalInputObserver({ stdin: fakeStdin(), escapeTimeoutMs: 20 });
    try {
      observer.observe(FOCUS_OUT);
      assert.equal(observer.isFocused, false);
      observer.observe("\u001b");
      assert.equal(observer.isFocused, false, "incomplete ESC waits for boundary/timeout");
      await wait(45);
      assert.equal(observer.isFocused, true, "idle ESC residue flushed as real input -> self-heal");
    } finally {
      observer.dispose();
    }
  }

  // Blurred: SGR motion and 6-byte X10 mouse frames (split) never self-heal.
  {
    const observer = new TerminalInputObserver({ stdin: fakeStdin(), escapeTimeoutMs: 30 });
    try {
      observer.observe(FOCUS_OUT);
      observer.observe("\u001b[<35;10;20M");
      observer.observe("\u001b[M  ");
      observer.observe(" ");
      await wait(45);
      assert.equal(observer.isFocused, false, "SGR + X10 mouse frames do not self-heal");
    } finally {
      observer.dispose();
    }
  }

  // dispose() clears pending timer (no lingering handle / no post-dispose callback).
  {
    const observer = new TerminalInputObserver({ stdin: fakeStdin(), escapeTimeoutMs: 10_000 });
    observer.observe(FOCUS_OUT);
    observer.observe("\u001b[");
    observer.dispose();
    assert.equal(observer.isFocused, true, "dispose restores focus tracking");
    await wait(25);
    assert.equal(observer.isFocused, true);
  }
});

test("P1-4: tree wheel immediately invalidates component-level cached render rows", async () => {
  const h = createHarness();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 4; i <= 10; i += 1) {
      h.state.entries.push(makeEntry(`child-${i}`, { status: "idle" }));
    }
    h.emit();
    const before = h.render(100);
    const tree = h.component.renderRanges.treeRange!;
    const firstDataRow = tree.start + 1;
    assert.match(before.slice(firstDataRow, tree.end + 1).join("\n"), /❯.*child-1/);
    assert.match(before[tree.start]!, /\[1-6\/11\]/);

    assert.deepEqual(h.mouse(firstDataRow, 1), { handled: true, render: true });
    const after = h.render(100);
    assert.notDeepEqual(after.slice(tree.start, tree.end + 1), before.slice(tree.start, tree.end + 1));
    assert.match(after[tree.start]!, /\[2-7\/11\]/, "viewport advanced exactly 1 row");
    assert.match(after.slice(firstDataRow, tree.end + 1).join("\n"), /❯.*child-1/, "cursor fixed on child-1");
    assert.equal(h.component.selectedTreeSession, "child-1");
    assert.equal(h.state.activeTarget, "child-1");
    assert.match(h.hint(), /Follow: ON/);

    assert.deepEqual(h.mouse(firstDataRow, -1), { handled: true, render: true });
    assert.deepEqual(h.render(100), before, "reverse wheel restores exact frame");
  } finally {
    h.component.dispose!();
  }
});

test("P2-1 & P2-2: headerRange inclusive boundary, no-overflow up-scroll keeps Follow: ON", async () => {
  const h = createHarness({ historyLines: ["one short line", "two short lines"] });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = h.render(100);
    const ranges = h.component.renderRanges;
    assert.equal(ranges.headerRange!.end, ranges.viewportRange!.start - 2, "separator sits between ranges");
    assert.ok(ranges.headerRange!.end >= ranges.headerRange!.start, "inclusive header contract");
    assert.match(h.hint(), /Follow: ON/);

    h.component.handleInput!("\u001b[1;2A"); // Shift+↑ with no overflow
    assert.match(h.hint(), /Follow: ON/, "no false PAUSED when content fits");
    assert.ok(!h.hint().includes("PAUSED"));

    assert.deepEqual(h.mouse(ranges.viewportRange!.start, -1), { handled: true, render: true });
    assert.match(h.hint(), /Follow: ON/, "viewport up wheel with no overflow keeps Follow: ON");

    h.component.handleInput!("\u001b[1;5H"); // Ctrl+Home with no overflow
    assert.match(h.hint(), /Follow: ON/);
    assert.equal(lines.length, h.render(100).length);
  } finally {
    h.component.dispose!();
  }
});

test("P2-5: ANSI-colored CJK double-width long lines keep exact visibleWidth with scrollbar", async () => {
  const cjkLine = "\u001b[31m" + "中文长消息".repeat(30) + "\u001b[0m";
  const h = createHarness({ historyLines: Array.from({ length: 25 }, (_, i) => `${cjkLine}-${i}`) });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const width of [16, 40, 100]) {
      const lines = h.render(width);
      assert.ok(lines.every((line) => visibleWidth(line) === width), `every line exactly ${width} columns`);
      const range = h.component.renderRanges.viewportRange!;
      if (width >= 16) {
        for (let i = range.start; i <= range.end; i += 1) {
          assert.equal(lines[i]![lines[i]!.length - 2], " ");
          assert.ok(lines[i]!.endsWith(SCROLLBAR_TRACK_GLYPH) || lines[i]!.endsWith(SCROLLBAR_THUMB_GLYPH));
        }
      }
    }
  } finally {
    h.component.dispose!();
  }
});
