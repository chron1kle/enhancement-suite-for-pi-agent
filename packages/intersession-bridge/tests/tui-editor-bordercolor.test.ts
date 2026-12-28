import assert from "node:assert/strict";
import test from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import {
  createSessionFullscreenComponent,
  editorThemeFromHostTheme,
  type SessionFullscreenOptions,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import { getMessages } from "../src/i18n/index.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";

// All semantic foreground / background tokens declared by the host Theme.
const FOREGROUND_TOKENS = [
  "accent", "border", "borderAccent", "borderMuted", "success", "error", "warning",
  "muted", "dim", "text", "thinkingText", "scrollbarTrack", "scrollbarThumb",
  "searchMatchText", "userMessageText", "customMessageText", "customMessageLabel",
  "toolTitle", "toolOutput", "mdHeading", "mdLink", "mdLinkUrl", "mdCode",
  "mdCodeBlock", "mdCodeBlockBorder", "mdQuote", "mdQuoteBorder", "mdHr",
  "mdListBullet", "toolDiffAdded", "toolDiffRemoved", "toolDiffContext",
  "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable",
  "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation",
  "thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium", "thinkingHigh",
  "thinkingXhigh", "thinkingMax", "bashMode",
] as const;
const BACKGROUND_TOKENS = [
  "selectedBg", "searchMatchBg", "userMessageBg", "customMessageBg",
  "toolPendingBg", "toolSuccessBg", "toolErrorBg",
] as const;

function hexFor(index: number): string {
  return `#${(0x224466 + index * 0x010203).toString(16).padStart(6, "0")}`;
}

/** A genuine host `Theme` instance — no `borderColor` or `selectList` methods. */
function createHostTheme(): Theme {
  const fgColors = Object.fromEntries(
    FOREGROUND_TOKENS.map((token, index) => [token, hexFor(index)]),
  ) as ConstructorParameters<typeof Theme>[0];
  const bgColors = Object.fromEntries(
    BACKGROUND_TOKENS.map((token, index) => [token, hexFor(index + 64)]),
  ) as ConstructorParameters<typeof Theme>[1];
  return new Theme(fgColors, bgColors, "truecolor");
}

function createTui(rows = 40, cols = 120): TUI {
  return {
    requestRender: () => {},
    setFocus: () => {},
    terminalHeight: rows,
    terminal: { rows, cols },
  } as unknown as TUI;
}

const ROOT = "root-chief";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const CTRL_ALT_O = "\u001b\x0f";
const CTRL_C = "\x03";

function makeEntry(
  name: string,
  overrides: {
    parent?: string;
    depth?: number;
    status?: WorkerStatus;
    profile?: string;
    lines?: string[];
    taskId?: string;
  } = {},
): WorkerPanelEntry {
  const now = 1_700_000_000_000;
  const binding: WorkerBinding = {
    name,
    cwd: "/tmp/work",
    cliPath: "cli.js",
    profileDir: "/tmp/work",
    status: overrides.status ?? "running_tool",
    profile: overrides.profile ?? "builder-profile",
    backend: "pi-rpc",
    parent: overrides.parent ?? ROOT,
    depth: overrides.depth ?? 1,
    children: [],
    tools: ["read", "bash"],
    model: "synthetic/model",
    thinkingLevel: "medium",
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
      taskId: overrides.taskId ?? "T-1",
      activity: "working",
      lines: overrides.lines ?? [],
      updatedAt: now,
      runStartedAt: now - 1_000,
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

interface Harness {
  state: {
    rootActor: string;
    entries: WorkerPanelEntry[];
    activeTarget: string;
  };
  theme: Theme;
  tui: TUI;
  fullscreen: ReturnType<typeof createSessionFullscreenComponent>;
  emit: () => void;
  steers: Array<{ worker: string; text: string }>;
  aborts: string[];
  rootSwitches: number;
  closed: () => boolean;
}

function createHarness(initialTarget: string, entries: WorkerPanelEntry[], rootActor = ROOT): Harness {
  const theme = createHostTheme();
  const tui = createTui();
  const listeners = new Set<() => void>();
  const state = { rootActor, entries, activeTarget: initialTarget };
  const steers: Array<{ worker: string; text: string }> = [];
  const aborts: string[] = [];
  let rootSwitches = 0;
  let closed = false;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const getTreeData = () => ({
    summary: makeSummary(state.entries),
    workers: state.entries,
    expanded: true,
    tailLines: 5,
    rootActor: state.rootActor,
    rootBusy: false,
    activeSessionTarget: state.activeTarget,
    suppressed: false,
  });
  const options: SessionFullscreenOptions = {
    initialTarget,
    getRootActor: () => state.rootActor,
    getRootStatus: () => ({ busy: false, model: "synthetic/root", thinkingLevel: "medium" }),
    getEntries: () => state.entries,
    getTreeData,
    getActiveTarget: () => state.activeTarget,
    setActiveTarget: (target) => {
      state.activeTarget = target;
      emit();
    },
    onSwitchToRoot: () => {
      rootSwitches += 1;
      state.activeTarget = state.rootActor;
    },
    onReturnFocus: () => {},
    onDirectSteer: async (worker, text) => {
      steers.push({ worker, text });
      return {
        worker,
        instruction: text,
        at: Date.now(),
        recentLines: [],
        memoTargets: [],
        delivered: true,
      };
    },
    onAbort: async (taskId) => {
      aborts.push(taskId);
    },
    loadHistory: async () => [],
    subscribe,
  };
  const fullscreen = createSessionFullscreenComponent(
    tui,
    theme,
    () => {
      closed = true;
    },
    options,
  );
  return {
    state,
    theme,
    tui,
    fullscreen,
    emit,
    steers,
    aborts,
    get rootSwitches() {
      return rootSwitches;
    },
    closed: () => closed,
  };
}

function plain(lines: readonly string[]): string {
  return lines.map(stripTerminalSequences).join("\n");
}

function assertRowsWidth(lines: readonly string[], width: number, label: string): void {
  for (const [idx, line] of lines.entries()) {
    assert.equal(visibleWidth(line), width, `${label} row ${idx} must fit exact width ${width}`);
  }
}

function assertRealEditorBorder(lines: readonly string[], theme: Theme, width: number, label: string): void {
  assert.ok(
    lines.includes(theme.fg("borderMuted", "─".repeat(width))),
    `${label} must render a full border styled with Theme.fg("borderMuted", ...)`,
  );
}

test("real host Theme lacks borderColor; Theme->EditorTheme adapter drives real Editor.render(width)", () => {
  const theme = createHostTheme();
  assert.equal(
    typeof (theme as unknown as { borderColor?: unknown }).borderColor,
    "undefined",
    "real host Theme has no borderColor; the incident cannot be reproduced with a fake Theme carrying borderColor",
  );

  // Reproduce the original incident directly against the unadapted Theme.
  const brokenEditor = new Editor(createTui(), theme as unknown as EditorTheme);
  assert.throws(() => brokenEditor.render(80), /this\.borderColor is not a function/);

  const adapted = editorThemeFromHostTheme(theme);
  assert.equal(adapted.borderColor("─".repeat(10)), theme.fg("borderMuted", "─".repeat(10)));
  assert.equal(adapted.selectList.selectedPrefix("x"), theme.fg("accent", "x"));
  assert.equal(adapted.selectList.selectedText("x"), theme.fg("accent", "x"));
  assert.equal(adapted.selectList.description("x"), theme.fg("muted", "x"));
  assert.equal(adapted.selectList.scrollInfo("x"), theme.fg("muted", "x"));
  assert.equal(adapted.selectList.noMatch("x"), theme.fg("muted", "x"));

  const editor = new Editor(createTui(), adapted);
  assert.equal(typeof editor.borderColor, "function");
  editor.focused = true;
  editor.setText("real editor draft");

  for (const width of [80, 120, 40]) {
    const lines = editor.render(width);
    assert.ok(lines.length >= 3, `Editor.render(${width}) returns bordered rows`);
    assertRowsWidth(lines, width, `real Editor.render(${width})`);
    assertRealEditorBorder(lines, theme, width, `real Editor.render(${width})`);
    assert.ok(plain(lines).includes("real editor draft"), `draft rendered at width ${width}`);
    assert.ok(lines.join("\n").includes(CURSOR_MARKER), `focus marker rendered at width ${width}`);
  }
});

test("fullscreen child view renders real Editor across 80/120/40 when switching rootActor and child profiles", async () => {
  const entries = [
    makeEntry("builder-child", { profile: "builder-profile", status: "running_tool" }),
    makeEntry("research-child", { profile: "research-profile", status: "waiting_llm", parent: "builder-child", depth: 2 }),
  ];
  const h = createHarness("builder-child", entries, "dynamic-root");
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const width of [80, 120, 40]) {
      const lines = h.fullscreen.render!(width)!;
      assertRowsWidth(lines, width, `root->builder @${width}`);
      assertRealEditorBorder(lines, h.theme, width, `root->builder @${width}`);
      assert.ok(plain(lines).includes("Viewing / Input: builder-child"));
      if (width >= 80) {
        assert.ok(plain(lines).includes("Viewing / Input: builder-child [builder-profile]"));
        assert.ok(plain(lines).includes("dynamic-root › builder-child"), "dynamic rootActor breadcrumb");
      }
    }

    // DOWN moves tree cursor to research-child, ENTER switches fullscreen child view in place.
    h.fullscreen.handleInput!(DOWN);
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.state.activeTarget, "research-child");
    for (const width of [80, 120, 40]) {
      const lines = h.fullscreen.render!(width)!;
      assertRowsWidth(lines, width, `builder->research @${width}`);
      assertRealEditorBorder(lines, h.theme, width, `builder->research @${width}`);
      assert.ok(plain(lines).includes("Viewing / Input: research-child"));
      if (width >= 80) {
        assert.ok(plain(lines).includes("Viewing / Input: research-child [research-profile]"));
      }
    }
  } finally {
    h.fullscreen.dispose!();
  }
});

test("tree <-> child Editor focus switching preserves per-target input drafts through real Editor.render", async () => {
  const entries = [
    makeEntry("child-a", { profile: "builder-profile" }),
    makeEntry("child-b", { profile: "research-profile" }),
  ];
  const h = createHarness("child-a", entries);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.fullscreen.focused, false, "initial focus is bottom tree");
    h.fullscreen.handleInput!(CTRL_ALT_O);
    assert.equal(h.fullscreen.focused, true);
    for (const ch of "draft-A") h.fullscreen.handleInput!(ch);
    assert.ok(plain(h.fullscreen.render!(80)!).includes("draft-A"));

    // Toggle back to tree, switch to child-b, then write a separate draft.
    h.fullscreen.handleInput!(CTRL_ALT_O);
    assert.equal(h.fullscreen.focused, false);
    h.fullscreen.handleInput!(DOWN);
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.state.activeTarget, "child-b");
    h.fullscreen.handleInput!(CTRL_ALT_O);
    for (const ch of "draft-B") h.fullscreen.handleInput!(ch);
    const bRendered = plain(h.fullscreen.render!(120)!);
    assert.ok(bRendered.includes("draft-B"));
    assert.equal(bRendered.includes("draft-A"), false);
    assert.ok(h.fullscreen.render!(120)!.join("\n").includes(CURSOR_MARKER), "focused child Editor renders cursor marker");

    // Switch back to child-a: its draft is restored and rendered.
    h.fullscreen.handleInput!(CTRL_ALT_O);
    h.fullscreen.handleInput!(UP);
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.state.activeTarget, "child-a");
    const aRendered = plain(h.fullscreen.render!(40)!);
    assert.ok(aRendered.includes("draft-A"), "draft restored for child-a");
    assert.equal(aRendered.includes("draft-B"), false);
    assertRealEditorBorder(h.fullscreen.render!(40)!, h.theme, 40, "focus switch @40");
  } finally {
    h.fullscreen.dispose!();
  }
});

test("gate banners warning/error/success render alongside the real Editor", async () => {
  const h = createHarness("child-a", [
    makeEntry("child-a", { profile: "builder-profile", status: "running_tool", taskId: "T-9" }),
  ]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.fullscreen.handleInput!(CTRL_ALT_O);

    // error: slash command rejected
    for (const ch of "/delegation off") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(ENTER);
    const slashLines = h.fullscreen.render!(80)!;
    const slashMsg = getMessages().tuiBanner.slashDisabled(ROOT);
    assert.ok(
      slashLines.join("\n").includes(h.theme.fg("error", slashMsg)) ||
        plain(slashLines).replace(/\s+/g, " ").includes(slashMsg.replace(/\s+/g, " ")),
    );
    assertRealEditorBorder(slashLines, h.theme, 80, "slash error banner");
    assert.ok(plain(slashLines).includes("/delegation off"), "draft preserved");

    // success (info-level banner uses success color): valid direct-steer delivery
    h.fullscreen.handleInput!(CTRL_C); // clears draft
    for (const ch of "go ahead") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(ENTER);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.steers, [{ worker: "child-a", text: "go ahead" }]);
    const successLines = h.fullscreen.render!(120)!;
    assert.ok(successLines.join("\n").includes(h.theme.fg("success", "Direct-steer delivered to child-a; synced memos=[none]")));
    assertRealEditorBorder(successLines, h.theme, 120, "success banner");

    // warning: Ctrl+C aborts running task when draft is empty
    h.fullscreen.handleInput!(CTRL_C);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.aborts, ["T-9"]);
    const warningLines = h.fullscreen.render!(40)!;
    assert.ok(warningLines.join("\n").includes(h.theme.fg("warning", getMessages().tuiBanner.abortedTask("child-a"))));
    assertRealEditorBorder(warningLines, h.theme, 40, "warning banner");
    assertRowsWidth(warningLines, 40, "warning banner @40");
  } finally {
    h.fullscreen.dispose!();
  }
});

test("offline holding state keeps fullscreen view and real Editor renderable at every width", async () => {
  const entry = makeEntry("child-a", { profile: "builder-profile" });
  const h = createHarness("child-a", [entry]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.fullscreen.handleInput!(CTRL_ALT_O);
    for (const ch of "keep this draft") h.fullscreen.handleInput!(ch);

    entry.binding.status = "offline";
    h.emit();
    for (const width of [80, 120, 40]) {
      const lines = h.fullscreen.render!(width)!;
      assertRowsWidth(lines, width, `offline @${width}`);
      assertRealEditorBorder(lines, h.theme, width, `offline @${width}`);
      if (width >= 80) {
        assert.ok(plain(lines).includes("offline (ended)"));
      } else {
        assert.ok(plain(lines).includes("◌ Viewing / Input: child-a"), "offline dot at narrow width");
      }
      assert.ok(plain(lines).includes("keep this draft"));
      assert.equal(h.closed(), false, "never force-close on offline");
    }

    // GC removes the entry: detached snapshot still renders offline safely.
    h.state.entries = [];
    h.emit();
    assert.ok(plain(h.fullscreen.render!(80)!).includes("offline (ended)"));
    assertRealEditorBorder(h.fullscreen.render!(80)!, h.theme, 80, "detached offline");

    // Switching back to root exits the child view cleanly.
    h.fullscreen.handleInput!(CTRL_ALT_O);
    h.fullscreen.handleInput!(UP);
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.rootSwitches, 1);
    assert.equal(h.closed(), true);
  } finally {
    h.fullscreen.dispose!();
  }
});
