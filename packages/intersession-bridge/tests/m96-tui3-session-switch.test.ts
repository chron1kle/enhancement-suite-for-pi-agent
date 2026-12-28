import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TUI } from "@earendil-works/pi-tui";
import {
  buildVisibleTreeRows,
  canDirectSteerEntry,
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  DEFAULT_TOOL_FOLD_LINES,
  hasExpandableSessions,
  renderSessionIdentityLine,
  shouldFocusTreeOnArrowDown,
  type DelegationPanelData,
  type SessionFullscreenOptions,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";
import { getMessages } from "../src/i18n/index.ts";

const ROOT = "chief-root";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const PAGE_UP = "\u001b[5~";
const PAGE_DOWN = "\u001b[6~";
const HOME = "\u001b[H";
const END = "\u001b[F";
const CTRL_HOME = "\u001b[1;5H";
const CTRL_END = "\u001b[1;5F";
const CTRL_ALT_O = "\u001b\x0f";
const CTRL_C = "\x03";
const CTRL_O = "\x0f";

function plainTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function fakeTui(rows = 40, cols = 100): TUI {
  return {
    requestRender: () => {},
    setFocus: () => {},
    terminalHeight: rows,
    terminal: { rows, cols },
  } as unknown as TUI;
}

function makeEntry(
  name: string,
  overrides: {
    parent?: string;
    depth?: number;
    status?: WorkerStatus;
    lifecycle?: WorkerBinding["lifecycle"];
    profile?: string;
    backend?: string;
    lines?: string[];
    taskId?: string;
    messageCount?: number;
    aborting?: boolean;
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
    backend: overrides.backend ?? "pi-rpc",
    parent: overrides.parent ?? ROOT,
    depth: overrides.depth ?? 1,
    children: [],
    tools: ["read", "bash"],
    model: "mock-model",
    thinkingLevel: "high",
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: now,
    contextUsage: { usedTokens: 12_000, contextWindow: 200_000, percent: 6, updatedAt: now },
    messageCount: overrides.messageCount ?? 4,
    ...(overrides.aborting ? { aborting: true } : {}),
  };
  return {
    binding,
    live: {
      worker: name,
      taskId: overrides.taskId ?? "T-1",
      activity: "working",
      lines: overrides.lines ?? [],
      updatedAt: now,
      runStartedAt: now - 5_000,
    },
  };
}

function makeSummary(entries: WorkerPanelEntry[]): DelegationStatusSummary {
  let active = 0;
  let pendingIdle = 0;
  let completeIdle = 0;
  let offline = 0;
  let error = 0;
  for (const entry of entries) {
    if (entry.binding.status === "offline") offline += 1;
    else if (entry.binding.status === "error") error += 1;
    else if (entry.binding.status === "pending_idle") pendingIdle += 1;
    else if (entry.binding.status === "idle") completeIdle += 1;
    else active += 1;
  }
  return {
    enabled: true,
    epoch: 1,
    deleted: false,
    active,
    pendingIdle,
    completeIdle,
    ready: 0,
    offline,
    error,
    totalWorkers: entries.length,
    latestUpdatedAt: 1_700_000_000_000,
  };
}

interface HarnessState {
  rootActor: string;
  rootBusy: boolean;
  rootModel: string;
  rootThinkingLevel: string;
  entries: WorkerPanelEntry[];
  activeTarget: string;
  expanded: boolean;
  suppressed: boolean;
  maxVisibleRows: number;
  historyWatermark: number;
}

interface Harness {
  state: HarnessState;
  listeners: Set<() => void>;
  emit: () => void;
  tree: ReturnType<typeof createDelegationLiveWidget>;
  fullscreen: ReturnType<typeof createSessionFullscreenComponent>;
  selects: string[];
  rootSwitches: number;
  focusReturns: number;
  steers: Array<{ worker: string; text: string }>;
  aborts: string[];
  historyCalls: string[];
  closed: () => boolean;
}

function createHarness(initialTarget: string, entries: WorkerPanelEntry[]): Harness {
  const state: HarnessState = {
    rootActor: ROOT,
    rootBusy: false,
    rootModel: "vendor/root-model",
    rootThinkingLevel: "high",
    entries,
    activeTarget: initialTarget,
    expanded: true,
    suppressed: false,
    maxVisibleRows: 6,
    historyWatermark: 0,
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const getData = (): DelegationPanelData => ({
    summary: makeSummary(state.entries),
    workers: state.entries,
    expanded: state.expanded,
    tailLines: 5,
    maxVisibleRows: state.maxVisibleRows,
    rootActor: state.rootActor,
    rootBusy: state.rootBusy,
    rootModel: state.rootModel,
    rootThinkingLevel: state.rootThinkingLevel,
    activeSessionTarget: state.activeTarget,
    suppressed: state.suppressed,
  });
  const selects: string[] = [];
  const steers: Array<{ worker: string; text: string }> = [];
  const aborts: string[] = [];
  const historyCalls: string[] = [];
  let rootSwitches = 0;
  let focusReturns = 0;
  let closed = false;
  const tui = fakeTui();

  const tree = createDelegationLiveWidget(tui, plainTheme(), getData, subscribe, {
    onSelectSession: (target) => {
      selects.push(target);
      state.activeTarget = target;
      if (target === ROOT) {
        rootSwitches += 1;
        tree.focusFirst(ROOT);
      }
      emit();
    },
    onReturnFocus: () => {
      focusReturns += 1;
      tree.blur();
    },
  });

  const options: SessionFullscreenOptions = {
    initialTarget,
    getRootActor: () => state.rootActor,
    getRootStatus: () => ({
      busy: state.rootBusy,
      model: state.rootModel,
      thinkingLevel: state.rootThinkingLevel,
    }),
    getEntries: () => state.entries,
    getTreeData: getData,
    getActiveTarget: () => state.activeTarget,
    setActiveTarget: (target) => {
      state.activeTarget = target;
      emit();
    },
    onSwitchToRoot: () => {
      rootSwitches += 1;
      state.activeTarget = ROOT;
      tree.focusFirst(ROOT);
    },
    onReturnFocus: () => {
      focusReturns += 1;
    },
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
      for (const entry of state.entries) {
        if (entry.live.taskId === taskId) entry.live.taskId = "";
        if (entry.activeTask?.taskId === taskId) delete entry.activeTask;
      }
    },
    loadHistory: async (worker) => {
      historyCalls.push(worker);
      return [];
    },
    subscribe,
  };
  const fullscreen = createSessionFullscreenComponent(
    tui,
    plainTheme(),
    () => {
      closed = true;
    },
    options,
  );
  return {
    state,
    listeners,
    emit,
    tree,
    fullscreen,
    selects,
    get rootSwitches() {
      return rootSwitches;
    },
    get focusReturns() {
      return focusReturns;
    },
    steers,
    aborts,
    historyCalls,
    closed: () => closed,
  };
}

// ---------------------------------------------------------------------------
// 1. Unified Sessions Tree: fixed root row, dynamic name, dual visual markers
// ---------------------------------------------------------------------------

test("TUI 3.0: Row 0 is the dynamic root session with live status/model/thinking and indented children", () => {
  const entries = [
    makeEntry("alpha", { status: "waiting_llm", depth: 1 }),
    makeEntry("beta", { status: "offline", lifecycle: "suspended", depth: 1 }),
    makeEntry("gone", { status: "offline", lifecycle: "discarded", depth: 1 }),
  ];
  const { rows } = buildVisibleTreeRows(entries, ROOT, {
    rootBusy: true,
    rootModel: "vendor/root-model",
    rootThinkingLevel: "xhigh",
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.isRoot, true);
  assert.equal(rows[0]!.name, ROOT);
  assert.equal(rows[0]!.badgeLabel, "streaming");
  assert.equal(rows[0]!.model, "vendor/root-model");
  assert.equal(rows[0]!.thinkingLevel, "xhigh");
  assert.equal(rows[1]!.name, "alpha");
  assert.equal(rows[1]!.isRoot, false);
  assert.ok(rows[1]!.treeGuide.startsWith("├") || rows[1]!.treeGuide.startsWith("└"));
  assert.equal(rows[2]!.name, "beta", "non-discarded offline(suspended) child stays visible and sorted last");
  assert.equal(rows.some((row) => row.name === "gone"), false, "discarded children are hidden");

  const { rows: idleRows } = buildVisibleTreeRows(entries, "another-root", { rootBusy: false });
  assert.equal(idleRows[0]!.name, "another-root", "root name follows topology.rootActor");
  assert.equal(idleRows[0]!.badgeLabel, "idle");
});

test("TUI 3.0: tree collapses to zero rows when only discarded children exist and root is viewed", () => {
  const entries = [makeEntry("ended", { status: "offline", lifecycle: "discarded" })];
  const { rows: collapsed } = buildVisibleTreeRows(entries, ROOT);
  assert.equal(hasExpandableSessions(
    { summary: { enabled: true }, rootActor: ROOT, activeSessionTarget: ROOT, suppressed: false } as never,
    collapsed,
  ), false);
  const rootWidget = createDelegationLiveWidget(
    fakeTui(),
    plainTheme(),
    () => ({
      summary: makeSummary(entries),
      workers: entries,
      expanded: true,
      tailLines: 5,
      rootActor: ROOT,
      rootBusy: false,
      activeSessionTarget: ROOT,
      suppressed: false,
    }),
    () => () => {},
  );
  assert.deepEqual(rootWidget.render(100), [], "zero tree height when collapsed");
  assert.equal(rootWidget.hasVisibleNodes(), false);
  const { rows: pinned } = buildVisibleTreeRows(entries, ROOT, { pinnedNames: new Set(["ended"]) });
  assert.equal(hasExpandableSessions(
    { summary: { enabled: true }, rootActor: ROOT, activeSessionTarget: "ended", suppressed: false } as never,
    pinned,
  ), true, "currently viewed offline child keeps the tree open until switched away");
  rootWidget.dispose();
});

test("TUI 3.0: constant viewing marker vs tree-only cursor highlight; Enter keeps focus in tree", () => {
  const entries = [makeEntry("alpha", { status: "running_tool" })];
  const widget = createDelegationLiveWidget(
    fakeTui(),
    plainTheme(),
    () => ({
      summary: makeSummary(entries),
      workers: entries,
      expanded: true,
      tailLines: 5,
      rootActor: ROOT,
      rootBusy: false,
      activeSessionTarget: "alpha",
      suppressed: false,
    }),
    () => () => {},
    { onSelectSession: () => {} },
  );
  try {
    const unfocused = widget.render(120).join("\n");
    assert.ok(unfocused.includes(`${ROOT} idle`), "root row renders dynamic name and status");
    assert.equal(
      unfocused.split("\n").find((line) => line.includes(ROOT))!.includes("[viewing]"),
      false,
      "root has no viewing marker while a child is displayed",
    );
    assert.ok(unfocused.includes("alpha running-tool [viewing]"), "viewing child marked [viewing]");
    assert.equal(unfocused.includes("❯"), false, "cursor highlight absent when tree is unfocused");

    assert.equal(widget.focusFirst("alpha"), true);
    const focused = widget.render(120).join("\n");
    assert.ok(focused.includes("❯ ● └─"), "cursor highlight appears only when tree is focused");
    assert.ok(focused.includes("alpha running-tool [viewing]"), "viewing marker remains while cursor is on another row");

    widget.handleInput(UP);
    assert.equal(widget.getSelectedSession(), ROOT, "cursor moves to root without switching view");
    widget.handleInput(ENTER);
    assert.equal(widget.focused, true, "Enter keeps keyboard focus inside the tree");
  } finally {
    widget.dispose();
  }
});

test("TUI 3.0: ArrowDown guard reuses completion/history/cursor checks", () => {
  const base = {
    data: DOWN,
    hasFocusableNodes: true,
    isShowingAutocomplete: false,
    historyIndex: -1,
    lines: ["hello"],
    cursor: { line: 0, col: 5 },
  };
  assert.equal(shouldFocusTreeOnArrowDown(base), true);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, isShowingAutocomplete: true }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, historyIndex: 0 }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, lines: ["a", "b"], cursor: { line: 0, col: 1 } }), false);
  assert.equal(shouldFocusTreeOnArrowDown({ ...base, cursor: { line: 0, col: 2 } }), false);
});

// ---------------------------------------------------------------------------
// 2. Adjacent identity bar: always shows active session name [profile]
// ---------------------------------------------------------------------------

test("TUI 3.0: root and child identity bars are symmetric and pinned above the input editor", async () => {
  const rootLine = renderSessionIdentityLine(ROOT, ROOT, "idle", plainTheme(), "root-model:high");
  assert.equal(
    rootLine,
    `● Viewing / Input: ${ROOT} [${ROOT}] (idle · root-model:high)`,
    "root widget uses dynamic rootActor twice, never a hardcoded name",
  );
  const h = createHarness("alpha", [makeEntry("alpha", { profile: "builder" })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = h.fullscreen.render!(100);
    const idx = lines.findIndex((line) => line.includes("Viewing / Input:"));
    assert.ok(idx > 0, "identity bar exists");
    assert.ok(
      lines[idx]!.includes(`● Viewing / Input: alpha [builder]`),
      "child identity bar shows name and profile",
    );
    // The identity bar sits directly above the editor (separator + identity + editor).
    const editorIdx = lines.findIndex((line) => line.includes("\u001b_pi:fc"));
    assert.equal(editorIdx, idx + 2, "identity bar is adjacent to editor area");
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: deep tree scroll occlusion never hides the active session name [profile] next to the input", async () => {
  const workers = Array.from({ length: 10 }, (_, i) =>
    makeEntry(`worker-${i}`, { status: "running_tool", profile: `profile-${i}` }),
  );
  // Viewing the deepest worker; tree viewport maxVisibleRows=3 so climbing with ↑ scrolls the tree.
  const h = createHarness("worker-9", workers);
  h.state.maxVisibleRows = 3;
  h.emit();
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = h.fullscreen.render!(100).join("\n");
    assert.ok(before.includes("● Viewing / Input: worker-9 [profile-9]"), "deep worker identity visible");

    // Move cursor upward out of the deep tree viewport to root; tree scrolls and occludes worker-9 row.
    for (let i = 0; i < 10; i += 1) {
      h.fullscreen.handleInput!(UP);
    }
    const occluded = h.fullscreen.render!(100).join("\n");
    assert.ok(
      occluded.split("\n").some((line) => line.includes("❯   ✓ ") && line.includes(ROOT)),
      "cursor reached root row",
    );
    const treeRows = occluded
      .split("\n")
      .filter((line) =>
        !line.includes("Viewing / Input:") &&
        (line.includes("├─") || line.includes("└─") || line.includes("✓") || line.includes("❯")),
      );
    assert.equal(
      treeRows.some((line) => line.includes("worker-9")),
      false,
      "deep row is scrolled out of the tree viewport",
    );
    assert.ok(
      occluded.includes("● Viewing / Input: worker-9 [profile-9]"),
      "identity bar adjacent to input still identifies the currently viewed session",
    );

    // ↑ at row 0 returns focus to the child editor; identity bar remains visible.
    h.fullscreen.handleInput!(UP);
    const editorFocused = h.fullscreen.render!(100).join("\n");
    assert.equal(h.fullscreen.focused, true, "root of tree returns focus to child Editor");
    assert.ok(editorFocused.includes("● Viewing / Input: worker-9 [profile-9]"));
  } finally {
    h.fullscreen.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 3. Enter switch keeps tree focus; ↑ over top / Ctrl+Alt+O returns to editor
// ---------------------------------------------------------------------------

test("TUI 3.0: Enter switches child A -> child B in place and keeps focus in the tree", async () => {
  const entries = [
    makeEntry("alpha", { status: "running_tool", profile: "builder" }),
    makeEntry("beta", { status: "waiting_llm", profile: "researcher", parent: "alpha", depth: 2 }),
  ];
  const h = createHarness("alpha", entries);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.fullscreen.focused, false, "initial focus is bottom tree");
    h.fullscreen.handleInput!(DOWN);
    assert.ok(
      h.fullscreen.render!(100).some((line) => line.includes("❯") && line.includes("beta")),
      "fullscreen tree cursor moved to beta",
    );
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.state.activeTarget, "beta", "switched in place to child B");
    assert.equal(h.closed(), false, "no custom component teardown on child-to-child switch");
    assert.equal(h.fullscreen.focused, false, "focus remains in the tree after Enter");
    assert.ok(
      h.fullscreen.render!(100).some((line) => line.includes("❯") && line.includes("beta")),
      "cursor stays on beta row after Enter",
    );
    const rendered = h.fullscreen.render!(100).join("\n");
    assert.ok(rendered.includes("● Viewing / Input: beta [researcher]"));
    assert.ok(rendered.split("\n").some((line) => line.includes("beta") && line.includes("[viewing]")));

    h.fullscreen.handleInput!(CTRL_ALT_O);
    assert.equal(h.fullscreen.focused, true, "Ctrl+Alt+O moves focus from tree to child Editor");
    assert.equal(
      h.fullscreen.render!(100).some((line) => line.includes("❯")),
      false,
      "tree cursor hidden while editor owns focus",
    );
    h.fullscreen.handleInput!(CTRL_ALT_O);
    assert.equal(h.fullscreen.focused, false, "Ctrl+Alt+O toggles back to tree");
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: Enter on root closes child view and restores host tree focus on root row", () => {
  const entries = [makeEntry("alpha", { status: "running_tool" })];
  const h = createHarness("alpha", entries);
  try {
    h.fullscreen.handleInput!(UP);
    assert.equal(h.tree.getSelectedSession(), ROOT, "cursor is on root row");
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.state.activeTarget, ROOT);
    assert.equal(h.rootSwitches, 1, "onSwitchToRoot invoked");
    assert.equal(h.closed(), true, "done() closes custom child fullscreen view");
    assert.equal(h.tree.focused, true, "host tree Row 0 is focused after returning to root");
  } finally {
    h.fullscreen.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 4. Direct-steer gating: /slash, waiting_ask_tool, non-steerable states
// ---------------------------------------------------------------------------

test("TUI 3.0: /slash input is rejected with adjacent banner and draft preserved", async () => {
  const h = createHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    h.fullscreen.handleInput!(CTRL_ALT_O); // focus child Editor
    for (const ch of "/delegation off") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(ENTER);
    const rendered = h.fullscreen.render!(100).join("\n");
    const bannerMsg = getMessages().tuiBanner.slashDisabled(ROOT);
    assert.ok(rendered.includes(bannerMsg), "banner next to input explains slash ban");
    assert.equal(h.steers.length, 0, "slash never triggers directSteer");
    assert.ok(rendered.includes("/delegation off"), "draft is preserved verbatim");

    // Next keystroke clears the banner automatically.
    h.fullscreen.handleInput!("x");
    assert.equal(h.fullscreen.render!(100).join("\n").includes(bannerMsg), false);
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: waiting_ask_tool never accepts editor direct-steer and preserves draft", () => {
  const entry = makeEntry("alpha", { status: "waiting_ask_tool" });
  const eligibility = canDirectSteerEntry(entry);
  assert.equal(eligibility.allowed, false);
  assert.ok(eligibility.reason?.includes("ask_user"));
  const h = createHarness("alpha", [entry]);
  try {
    h.fullscreen.handleInput!(CTRL_ALT_O);
    for (const ch of "yes proceed") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(ENTER);
    const rendered = h.fullscreen.render!(100).join("\n");
    assert.ok(rendered.includes("ask_user"), "explicit error banner explains ask_user escalation");
    assert.ok(rendered.includes("yes proceed"), "draft preserved on waiting_ask_tool rejection");
    assert.equal(h.steers.length, 0, "never answers ask_user from child input");
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: offline / error / aborting / agy-cli / settled-idle all preserve draft and explain why", () => {
  const cases: Array<{ status: WorkerStatus; overrides?: { backend?: string; aborting?: boolean } }> = [
    { status: "offline" },
    { status: "error" },
    { status: "running_tool", overrides: { aborting: true } },
    { status: "running_tool", overrides: { backend: "agy-cli" } },
    { status: "idle" },
  ];
  for (const item of cases) {
    const entry = makeEntry("alpha", { status: item.status, ...item.overrides });
    assert.equal(canDirectSteerEntry(entry).allowed, false, `${item.status} should gate direct-steer`);
    const h = createHarness("alpha", [entry]);
    try {
      h.fullscreen.handleInput!(CTRL_ALT_O);
      for (const ch of "keep me") h.fullscreen.handleInput!(ch);
      h.fullscreen.handleInput!(ENTER);
      const rendered = h.fullscreen.render!(100).join("\n");
      assert.ok(rendered.includes("keep me"), `draft preserved for ${item.status}`);
      assert.ok(rendered.includes("Direct-steer disabled"), `specific reason shown for ${item.status}`);
      assert.equal(h.steers.length, 0);
    } finally {
      h.fullscreen.dispose!();
    }
  }
});

test("TUI 3.0: valid directSteer clears the session draft and delivers text only", async () => {
  const h = createHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    h.fullscreen.handleInput!(CTRL_ALT_O);
    for (const ch of "please refine the plan") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(ENTER);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.steers, [{ worker: "alpha", text: "please refine the plan" }]);
    assert.equal(h.fullscreen.render!(100).join("\n").includes("please refine the plan"), false);
  } finally {
    h.fullscreen.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 5. Two-stage Ctrl+C arbitration and Ctrl+O tool expansion
// ---------------------------------------------------------------------------

test("TUI 3.0: two-stage Ctrl+C clears draft first, then aborts only the child task", async () => {
  const h = createHarness("alpha", [makeEntry("alpha", { status: "running_tool", taskId: "T-child" })]);
  try {
    h.fullscreen.handleInput!(CTRL_ALT_O);
    for (const ch of "draft text") h.fullscreen.handleInput!(ch);
    h.fullscreen.handleInput!(CTRL_C);
    assert.deepEqual(h.aborts, [], "first Ctrl+C only clears draft");
    assert.equal(h.fullscreen.render!(100).join("\n").includes(getMessages().tuiBanner.draftCleared), true);

    h.fullscreen.handleInput!(CTRL_C);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.aborts, ["T-child"], "second Ctrl+C aborts child task only");
    assert.equal(h.closed(), false, "never closes the host session");

    h.fullscreen.handleInput!(CTRL_C);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.aborts, ["T-child"], "no running task -> no second abort");
    assert.equal(h.fullscreen.render!(100).join("\n").includes(getMessages().tuiBanner.noRunningTask), true);
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: Ctrl+O toggles folded tool output and updates footer hint", async () => {
  const longTool = Array.from(
    { length: DEFAULT_TOOL_FOLD_LINES + 6 },
    (_, i) => `→ $ tool-line-${i}`,
  );
  const h = createHarness("alpha", [makeEntry("alpha", { lines: longTool })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = h.fullscreen.render!(100).join("\n");
    assert.ok(before.includes(`... +6 lines (press Ctrl+O to expand)`), "folded hint present");
    assert.ok(before.includes("Ctrl+O Expand"), "footer hint shows expand state");
    assert.equal(before.includes("tool-line-12"), false, "long tool body folded by default");

    h.fullscreen.handleInput!(CTRL_O);
    const after = h.fullscreen.render!(100).join("\n");
    assert.ok(after.includes("tool-line-12"), "Ctrl+O reveals full tool output");
    assert.equal(after.includes("press Ctrl+O to expand"), false);
    assert.ok(after.includes("Ctrl+O Fold"), "footer hint shows fold state");
  } finally {
    h.fullscreen.dispose!();
  }
});

// ---------------------------------------------------------------------------
// 6. Smooth offline keeping, scrolling, zero duplicate trees
// ---------------------------------------------------------------------------

test("TUI 3.0: viewed child turning offline or GC-removed stays open as offline (ended)", async () => {
  const entry = makeEntry("alpha", { status: "running_tool" });
  const h = createHarness("alpha", [entry]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    entry.binding.status = "offline";
    h.emit();
    let rendered = h.fullscreen.render!(100).join("\n");
    assert.equal(h.closed(), false, "no forced jump back to root");
    assert.ok(rendered.includes("offline (ended)"), "header and identity bar show ended");
    assert.ok(rendered.includes("◌ Viewing / Input: alpha [builder] (offline (ended))"));
    assert.ok(rendered.includes("alpha offline [viewing]"), "offline row temporarily pinned in tree");

    // GC removes the entry entirely: last snapshot remains visible as offline.
    h.state.entries = [];
    h.emit();
    rendered = h.fullscreen.render!(100).join("\n");
    assert.equal(h.closed(), false);
    assert.ok(rendered.includes("◌ Viewing / Input: alpha [builder] (offline (ended))"));

    // Switching to root in the tree exits cleanly.
    h.fullscreen.handleInput!(UP);
    h.fullscreen.handleInput!(ENTER);
    assert.equal(h.closed(), true);
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: zero duplicate tree/identity bar while child view is active", async () => {
  const h = createHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hostTree = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({
        summary: makeSummary(h.state.entries),
        workers: h.state.entries,
        expanded: true,
        tailLines: 5,
        rootActor: ROOT,
        rootBusy: false,
        activeSessionTarget: h.state.activeTarget,
        suppressed: true,
      }),
      () => () => {},
    );
    assert.deepEqual(hostTree.render(100), [], "outer belowEditor tree suppressed to zero rows");
    const lines = h.fullscreen.render!(100);
    assert.equal(lines.filter((line) => line.includes("Viewing / Input:")).length, 1, "exactly one identity bar");
    assert.equal(lines.filter((line) => line.startsWith("▾ Sessions") || line.startsWith("▸ Sessions")).length, 1, "exactly one tree");
    hostTree.dispose();
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: PgUp/PgDn and Home/End/Ctrl+Home/Ctrl+End scroll viewport and follow state", async () => {
  const lines = Array.from({ length: 60 }, (_, i) => `✦ line-${i}`);
  const h = createHarness("alpha", [makeEntry("alpha", { lines })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: ON"));

    h.fullscreen.handleInput!(PAGE_UP);
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: PAUSED"));
    h.fullscreen.handleInput!(PAGE_DOWN);
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: ON"), "scrolling to bottom restores Follow");

    // Tree focused: Home/End; editor focused: Ctrl+Home/Ctrl+End.
    h.fullscreen.handleInput!(HOME);
    const atTop = h.fullscreen.render!(100).join("\n");
    assert.ok(atTop.includes("Follow: PAUSED"));
    assert.ok(atTop.includes("line-0") || atTop.includes("✦ Assistant"), "Home jumps to top of viewport");
    h.fullscreen.handleInput!(END);
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: ON"));

    h.fullscreen.handleInput!(CTRL_ALT_O);
    h.fullscreen.handleInput!(CTRL_HOME);
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: PAUSED"));
    h.fullscreen.handleInput!(CTRL_END);
    assert.ok(h.fullscreen.render!(100).join("\n").includes("Follow: ON"));
  } finally {
    h.fullscreen.dispose!();
  }
});

test("TUI 3.0: History watermark refresh and shortcut key binding check", async () => {
  const h = createHarness("alpha", [makeEntry("alpha", { status: "running_tool" })]);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.historyCalls.length, 1, "initial history load");
    h.state.entries[0]!.binding.stateUpdatedAt += 1;
    h.state.historyWatermark += 1;
    h.emit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.historyCalls.length, 2, "watermark change refreshes incremental history");
    assert.equal(matchesKey(CTRL_ALT_O, "ctrl+alt+o"), true);
    assert.equal(matchesKey("\u001b[1;3o", "ctrl+alt+o"), false);
  } finally {
    h.fullscreen.dispose!();
  }
});
