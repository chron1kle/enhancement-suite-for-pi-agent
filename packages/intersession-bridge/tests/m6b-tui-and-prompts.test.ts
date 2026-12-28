import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { PROXY_TOOLS } from "../src/index.ts";
import {
  buildInspectBlocks,
  buildVisibleTreeRows,
  canDirectSteerEntry,
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  type SessionFullscreenOptions,
  DEFAULT_TOOL_FOLD_LINES,
  formatDelegationFooterStatus,
  INSPECT_BLOCK_LABEL,
  shouldFocusTreeOnArrowDown,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";
import type { DelegationStatusSummary, WorkerBinding, WorkerStatus } from "../src/types.ts";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const PAGE_UP = "\u001b[5~";
const END = "\u001b[F";
const ESCAPE = "\u001b";
const ENTER = "\r";

function createTaggedTheme(): Theme {
  return {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  } as unknown as Theme;
}

/** Layout tests need zero-width styling so visibleWidth/truncateToWidth measure real columns. */
function createPlainTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function createFakeTui(height = 40): TUI {
  return {
    requestRender: () => {},
    setFocus: () => {},
    terminalHeight: height,
    terminal: { rows: height, cols: 100 },
  } as unknown as TUI;
}

function createFakeKeybindings(): KeybindingsManager {
  return {
    matches: () => false,
  } as unknown as KeybindingsManager;
}

function stripTags(text: string): string {
  return text.replace(/<\/?[a-z]+>/g, "");
}


/** TUI 3.0 fullscreen unit-test harness with a dynamic root actor (never hardcoded). */
const TEST_ROOT = "root-chief";

function makeFullscreen(
  getEntries: () => WorkerPanelEntry[],
  overrides: Partial<SessionFullscreenOptions> = {},
  tui: TUI = createFakeTui(),
): { component: ReturnType<typeof createSessionFullscreenComponent>; isClosed: () => boolean } {
  let closed = false;
  const base: SessionFullscreenOptions = {
    initialTarget: "active-worker",
    getRootActor: () => TEST_ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries,
    getTreeData: () => ({
      summary: makeSummary(getEntries()),
      workers: getEntries(),
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 6,
      rootActor: TEST_ROOT,
      rootBusy: false,
      activeSessionTarget: "active-worker",
      suppressed: false,
    }),
    getActiveTarget: () => "active-worker",
    setActiveTarget: () => {},
    onSwitchToRoot: () => {},
    onReturnFocus: () => {},
    onDirectSteer: async (worker, instruction) => ({
      worker,
      instruction,
      at: Date.now(),
      recentLines: [],
      memoTargets: [],
      delivered: true,
    }),
    onAbort: async () => {},
    loadHistory: async () => [],
    subscribe: () => () => {},
    ...overrides,
  };
  const component = createSessionFullscreenComponent(tui, createPlainTheme(), () => { closed = true; }, base);
  return { component, isClosed: () => closed };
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
    steerMode?: "live_and_idle" | "idle_only" | "unsupported";
    lines?: string[];
    activity?: string;
    lastError?: string;
    messageCount?: number;
    taskId?: string;
  } = {},
): WorkerPanelEntry {
  const now = 1_700_000_000_000;
  const binding: WorkerBinding = {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    status: overrides.status ?? "idle",
    ...(overrides.lifecycle ? { lifecycle: overrides.lifecycle } : {}),
    profile: overrides.profile ?? "worker",
    backend: overrides.backend ?? "pi-rpc",
    parent: overrides.parent ?? "proxy",
    depth: overrides.depth ?? 1,
    children: [],
    tools: ["read", "bash"],
    model: "example-provider/alpha-routed",
    thinkingLevel: "xhigh",
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: now,
    contextUsage: { usedTokens: 24_000, contextWindow: 1_000_000, percent: 2, updatedAt: now },
    messageCount: overrides.messageCount ?? 6,
    ...(overrides.lastError ? { lastError: overrides.lastError } : {}),
    ...(overrides.steerMode
      ? {
          capabilityBook: {
            profile: overrides.profile ?? "worker",
            backend: overrides.backend ?? "pi-rpc",
            availableParentActions: [],
            unavailableParentActions: [],
            steerMode: overrides.steerMode,
            modelSwitchMode: overrides.backend === "agy-cli" ? "next_turn_in_session" : "hot_in_session",
            verificationBasis: overrides.backend === "agy-cli" ? "artifact_and_history" : "objective_tool_telemetry",
            canSpawnSubworkers: overrides.profile === "orchestrator",
            selfCompaction: overrides.backend !== "agy-cli",
            effectiveWorkerTools: ["read", "bash"],
          },
        }
      : {}),
  };
  return {
    binding,
    live: {
      worker: name,
      taskId: overrides.taskId,
      activity: overrides.activity ?? (binding.status === "idle" ? "idle" : "working"),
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
  for (const item of entries) {
    switch (item.binding.status) {
      case "starting":
      case "waiting_llm":
      case "running_tool":
        active += 1;
        break;
      case "pending_idle":
      case "waiting_ask_tool":
        pendingIdle += 1;
        break;
      case "idle":
        completeIdle += 1;
        break;
      case "offline":
        offline += 1;
        break;
      case "error":
        error += 1;
        break;
    }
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

test("belowEditor unified Sessions Tree renders dynamic root row + all non-discarded children (including folded offline(suspended)) with bounded scrolling", () => {
  const entries: WorkerPanelEntry[] = [
    makeEntry("orch-a", { parent: TEST_ROOT, profile: "orchestrator", status: "pending_idle", depth: 1 }),
    makeEntry("w-1", { parent: "orch-a", status: "running_tool", depth: 2, lines: ["→ $ npm test"] }),
    makeEntry("w-2", { parent: "orch-a", status: "waiting_ask_tool", depth: 2 }),
    makeEntry("w-3", { parent: "orch-a", status: "error", depth: 2, activity: "HTTP 500" }),
    makeEntry("w-4", { parent: "orch-a", status: "idle", depth: 2 }),
    makeEntry("w-5", { parent: "orch-a", status: "waiting_llm", depth: 2 }),
    makeEntry("w-6", { parent: "orch-a", status: "idle", depth: 2 }),
    makeEntry("w-7", { parent: "orch-a", status: "idle", depth: 2 }),
    makeEntry("old-1", { parent: "orch-a", status: "offline", lifecycle: "suspended", depth: 2 }),
    makeEntry("old-2", { parent: "orch-a", status: "offline", lifecycle: "suspended", depth: 2 }),
  ];

  const { rows } = buildVisibleTreeRows(entries, TEST_ROOT);
  assert.equal(rows.length, 11, "root row + all non-discarded workers (including offline/suspended)");
  assert.equal(rows[0]!.isRoot, true);
  assert.equal(rows[0]!.name, TEST_ROOT);
  assert.equal(rows[0]!.treeGuide, "");
  assert.equal(rows[1]!.treeGuide, "└─ ", "only top-level child is also the last sibling");
  assert.equal(rows[2]!.treeGuide, "   ├─ ", "depth-2 child indents under its last parent");
  assert.equal(rows[10]!.treeGuide, "   └─ ", "last depth-2 child uses └─ with parent indentation");

  let selected: string | undefined;
  let returnedFocus = 0;
  const widget = createDelegationLiveWidget(
    createFakeTui(),
    createTaggedTheme(),
    () => ({
      summary: makeSummary(entries),
      workers: entries,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 4,
      rootActor: TEST_ROOT,
      rootBusy: false,
      activeSessionTarget: TEST_ROOT,
      suppressed: false,
    }),
    () => () => {},
    {
      onSelectSession: (name) => { selected = name; },
      onReturnFocus: () => { returnedFocus += 1; },
    },
  );

  const initialLines = widget.render(200);
  assert.equal(initialLines.length, 5, "header + 4 rows");
  assert.ok(initialLines[0]!.includes("[1-4/11]"));
  assert.ok(initialLines[1]!.includes(TEST_ROOT));
  assert.equal(initialLines.some((line) => line.includes("old-1") || line.includes("old-2")), false);
  assert.equal(initialLines.some((line) => line.includes("D:/tmp")), false, "no verbose cwd in rows");

  assert.equal(widget.focusFirst(), true);
  assert.equal(widget.getSelectedSession(), TEST_ROOT);
  assert.equal(widget.hasActiveNodes(), true);
  assert.equal(widget.hasVisibleNodes(), true);

  // Name-first selection: removing/adding siblings must not move the cursor off the named node.
  const shuffled = entries.filter((entry) => entry.binding.name !== "w-1");
  shuffled.push(makeEntry("w-0", { parent: "orch-a", status: "idle", depth: 2 }));
  const shuffledWidget = createDelegationLiveWidget(
    createFakeTui(),
    createTaggedTheme(),
    () => ({
      summary: makeSummary(shuffled),
      workers: shuffled,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 20,
      rootActor: TEST_ROOT,
      rootBusy: false,
      activeSessionTarget: TEST_ROOT,
      suppressed: false,
    }),
    () => () => {},
    {},
  );
  shuffledWidget.setSelectedSession("w-3");
  assert.equal(shuffledWidget.getSelectedSession(), "w-3");
  shuffledWidget.dispose();

  // Pressing Up at Row 0 returns focus to editor.
  widget.handleInput!(UP);
  assert.equal(returnedFocus, 1);
  assert.equal(widget.focused, false);

  widget.focusFirst();
  for (let i = 0; i < 5; i += 1) widget.handleInput!(DOWN);
  assert.equal(widget.getSelectedSession(), "w-4");
  const scrolledLines = widget.render(200);
  assert.ok(scrolledLines[0]!.includes("[3-6/11]"));
  assert.ok(scrolledLines.some((line) => line.includes("❯ ") && line.includes("w-4")));

  widget.handleInput!(ENTER);
  assert.equal(selected, "w-4");
  assert.equal(widget.focused, true, "Enter keeps keyboard focus in the Sessions Tree");

  widget.handleInput!(ESCAPE);
  assert.equal(returnedFocus, 2);
  assert.equal(widget.focused, false);
  widget.dispose();
});

test("Sessions Tree collapses to zero height when only discarded nodes remain and returns focus", () => {
  const discardedOnly = [makeEntry("gone", { status: "offline", lifecycle: "discarded" })];
  let returnedFocus = 0;
  const widget = createDelegationLiveWidget(
    createFakeTui(),
    createTaggedTheme(),
    () => ({
      summary: makeSummary(discardedOnly),
      workers: discardedOnly,
      expanded: true,
      tailLines: 5,
      rootActor: TEST_ROOT,
      rootBusy: false,
      activeSessionTarget: TEST_ROOT,
      suppressed: false,
    }),
    () => () => {},
    { onReturnFocus: () => { returnedFocus += 1; } },
  );

  assert.deepEqual(widget.render(200), []);
  assert.equal(widget.hasVisibleNodes(), false);
  assert.equal(widget.hasActiveNodes(), false);
  assert.equal(widget.focusFirst(), false);
  widget.focused = true;
  widget.handleInput!(DOWN);
  assert.equal(returnedFocus, 1);
  assert.equal(widget.focused, false);
  widget.dispose();
});

test("Option-A shouldFocusTreeOnArrowDown enforces all editor cursor, autocomplete, and history boundaries", () => {
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: [""],
      cursor: { line: 0, col: 0 },
    }),
    true,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: ["line 1", "line 2"],
      cursor: { line: 1, col: 6 },
    }),
    true,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: ["line 1", "line 2"],
      cursor: { line: 0, col: 6 },
    }),
    false,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: ["line 1", "line 2"],
      cursor: { line: 1, col: 3 },
    }),
    false,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: true,
      historyIndex: -1,
      lines: ["/del"],
      cursor: { line: 0, col: 4 },
    }),
    false,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: 0,
      lines: ["previous command"],
      cursor: { line: 0, col: 16 },
    }),
    false,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: DOWN,
      hasFocusableNodes: false,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: [""],
      cursor: { line: 0, col: 0 },
    }),
    false,
  );
  assert.equal(
    shouldFocusTreeOnArrowDown({
      data: UP,
      hasFocusableNodes: true,
      isShowingAutocomplete: false,
      historyIndex: -1,
      lines: [""],
      cursor: { line: 0, col: 0 },
    }),
    false,
  );
});

test("TUI 3.0 fullscreen session view: two-line header, unified tree, no ask_user reply entry", () => {
  const longError = `UPSTREAM_FAILURE ${"segment ".repeat(30)} TAIL_MARKER`;
  let entries: WorkerPanelEntry[] = [
    makeEntry("orch-a", { parent: TEST_ROOT, profile: "orchestrator", status: "idle" }),
    makeEntry("active-worker", {
      parent: "orch-a",
      profile: "orchestrator",
      status: "error",
      lastError: longError,
      taskId: "T-42",
      lines: ["✗ upstream failed"],
    }),
    makeEntry("idle-worker", { parent: "orch-a", status: "idle" }),
    makeEntry("ask-worker", { parent: "orch-a", status: "waiting_ask_tool" }),
  ];
  const { component } = makeFullscreen(() => entries);
  const rendered = stripTags(component.render!(140).join("\n"));
  assert.ok(rendered.includes(`${TEST_ROOT} › orch-a › active-worker`), "topology breadcrumb uses dynamic rootActor");
  assert.ok(rendered.includes("[orchestrator · pi-rpc]"), "profile · backend on header right");
  assert.ok(rendered.includes("alpha-routed (xhigh)"));
  assert.ok(rendered.includes("6 msgs") && rendered.includes("task=#T-42"));
  assert.ok(rendered.includes("error"), "error status word in header");
  assert.ok(rendered.includes("● Viewing / Input: active-worker [orchestrator]"), "identity bar adjacent to editor");
  assert.ok(rendered.includes(`${TEST_ROOT} idle`), "unified tree includes dynamic root row");
  assert.ok(rendered.includes("UPSTREAM_FAILURE") && rendered.includes("TAIL_MARKER"), "full soft-wrapped alert");
  assert.ok(rendered.includes("Ctrl+O") && rendered.includes("Ctrl+Alt+O") && rendered.includes("Follow: ON"));
  assert.equal(/worker_answer|answer ask_user/i.test(rendered), false);

  // Tab / Left / Right are deliberately inert, no session switching.
  for (const key of ["\t", "\u001b[Z", "\u001b[C", "\u001b[D"]) {
    component.handleInput!(key);
  }
  assert.equal(component.render!(140).join("\n").includes("Viewing / Input: active-worker"), true);

  // Waiting-ask state expands its own soft-wrapped alert.
  entries = entries.map((item) =>
    item.binding.name === "active-worker"
      ? { ...item, binding: { ...item.binding, status: "waiting_ask_tool" as const }, live: { ...item.live, lines: ["⏸ question text"] } }
      : item,
  );
  component.invalidate!();
  const askRender = stripTags(component.render!(140).join("\n"));
  assert.ok(askRender.includes("waiting-ask") && askRender.includes("question text"));

  component.dispose!();
});

test("TUI 3.0 fullscreen view folds long tool output beyond 8 lines and Ctrl+O toggles full expansion", () => {
  const toolLines = Array.from({ length: DEFAULT_TOOL_FOLD_LINES + 4 }, (_, i) => `→ $ tool-step-${i}`);
  const entry = makeEntry("active-worker", { status: "running_tool", lines: toolLines });
  const { component } = makeFullscreen(() => [entry]);

  const folded = stripTags(component.render!(140).join("\n"));
  const foldedBody = folded.split("● Viewing / Input:")[0] ?? folded;
  assert.ok(foldedBody.includes("⚙ Tool"));
  assert.ok(foldedBody.includes("... +4 lines (press Ctrl+O to expand)"));
  assert.ok(foldedBody.includes("tool-step-0"));
  assert.equal(foldedBody.includes("tool-step-11"), false, "tail lines folded by default");

  component.handleInput!("\x0f");
  const expanded = stripTags(component.render!(140).join("\n"));
  const expandedBody = expanded.split("● Viewing / Input:")[0] ?? expanded;
  assert.equal(expandedBody.includes("press Ctrl+O to expand"), false);
  assert.ok(expandedBody.includes("tool-step-11"), "all tool lines shown after toggle");

  component.dispose!();
});

test("TUI 3.0 fullscreen view uses ANSI-aware word wrap for long content lines", () => {
  const longLine = `✦ ${"wrappedWord ".repeat(30)}END`;
  const entry = makeEntry("active-worker", { status: "running_tool", lines: [longLine] });
  const { component } = makeFullscreen(() => [entry]);

  const lines = component.render!(60);
  const wrapped = lines.filter((line) => stripTags(line).includes("wrappedWord"));
  assert.ok(wrapped.length >= 2, "long line was soft-wrapped into multiple rendered rows");
  assert.ok(stripTags(lines.join("\n")).includes("END"), "no hard truncation of the tail");
  component.dispose!();
});

test("TUI 3.0 fullscreen view smart follow pauses on upward scroll and resumes on End", () => {
  const entry = makeEntry("active-worker", {
    status: "running_tool",
    lines: Array.from({ length: 30 }, (_, i) => `✦ line-${i}`),
  });
  const { component } = makeFullscreen(() => [entry]);

  assert.ok(stripTags(component.render!(120).join("\n")).includes("Follow: ON"));
  component.handleInput!(PAGE_UP);
  assert.ok(stripTags(component.render!(120).join("\n")).includes("Follow: PAUSED"));
  component.handleInput!(PAGE_UP);
  assert.ok(stripTags(component.render!(120).join("\n")).includes("Follow: PAUSED"));
  component.handleInput!(END);
  assert.ok(stripTags(component.render!(120).join("\n")).includes("Follow: ON"));
  component.dispose!();
});

test("TUI 3.0 fullscreen view survives a running node going offline and renders offline (ended)", () => {
  let entry = makeEntry("active-worker", { status: "running_tool", lines: ["✦ reading"] });
  const { component, isClosed } = makeFullscreen(() => [entry]);

  assert.equal(stripTags(component.render!(120).join("\n")).includes("offline (ended)"), false);
  entry = { ...entry, binding: { ...entry.binding, status: "offline" } };
  component.invalidate!();
  const afterOffline = stripTags(component.render!(120).join("\n"));
  assert.ok(afterOffline.includes("offline (ended)"), "header and identity bar update smoothly to offline (ended)");
  assert.ok(afterOffline.includes("Viewing / Input: active-worker [worker] (offline (ended))"));
  assert.ok(afterOffline.includes("✦ reading"), "screen content preserved for reading");
  assert.equal(isClosed(), false, "fullscreen view does not flash-close when the node settles offline");
  component.dispose!();
});

test("TUI 3.0 fullscreen view treats a GC-removed node as offline (ended) from the last snapshot", () => {
  let entries = [makeEntry("active-worker", { status: "running_tool", lines: ["✦ reading"] })];
  const { component } = makeFullscreen(() => entries);

  assert.equal(stripTags(component.render!(120).join("\n")).includes("offline (ended)"), false);
  entries = []; // worker removed from the store by GC
  component.invalidate!();
  const detached = stripTags(component.render!(120).join("\n"));
  assert.ok(detached.includes("offline (ended)"), "detached node renders offline (ended)");
  assert.ok(detached.includes("active-worker"), "last snapshot is still readable");
  component.dispose!();
});

test("TUI 3.0 fullscreen view re-pulls history when the message watermark changes", async () => {
  let entry = makeEntry("active-worker", { status: "running_tool", messageCount: 6 });
  let loadCount = 0;
  const listeners: Array<() => void> = [];
  const { component } = makeFullscreen(() => [entry], {
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {};
    },
    loadHistory: async () => {
      loadCount += 1;
      return [{ index: 0, role: "assistant", text: "history line", source: "online" as const }];
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(loadCount, 1, "initial history load");
  entry = { ...entry, binding: { ...entry.binding, messageCount: 9, stateUpdatedAt: 1_700_000_001_000 } };
  for (const listener of listeners) listener();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(loadCount, 2, "history cache refreshed on watermark change");
  assert.ok(stripTags(component.render!(120).join("\n")).includes("history line"));
  component.dispose!();
});

test("TUI 3.0 fullscreen view gates direct-steer and keeps the draft on refusal", async () => {
  const steerCalls: Array<{ worker: string; instruction: string }> = [];
  const active = makeEntry("active-worker", { status: "running_tool", lines: ["→ $ npm test"] });
  const { component, isClosed } = makeFullscreen(() => [active], {
    onDirectSteer: async (worker, instruction) => {
      steerCalls.push({ worker, instruction });
      return {
        worker,
        instruction,
        at: Date.now(),
        recentLines: ["→ $ npm test"],
        memoTargets: ["orch-a"],
        delivered: true,
      };
    },
  });

  assert.equal(canDirectSteerEntry(active).allowed, true);
  // Focus the editor from the default tree focus via Ctrl+Alt+O (legacy ESC+Ctrl-O).
  component.handleInput!("\x1b\x0f");
  for (const ch of "keep API") component.handleInput!(ch);
  component.handleInput!(ENTER);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(steerCalls, [{ worker: "active-worker", instruction: "keep API" }]);
  assert.ok(stripTags(component.render!(140).join("\n")).includes("Direct-steer delivered to active-worker; synced memos=[orch-a]"));
  assert.equal(isClosed(), false);
  component.dispose!();

  // Settled / ask / error / agy-cli states are refused with a visible reason.
  const refused = [
    makeEntry("idle-worker", { status: "idle" }),
    makeEntry("ask-worker", { status: "waiting_ask_tool" }),
    makeEntry("error-worker", { status: "error" }),
    makeEntry("agy-worker", { status: "waiting_llm", backend: "agy-cli", steerMode: "idle_only" }),
  ];
  assert.match(canDirectSteerEntry(refused[0]!).reason ?? "", /settled \(idle\)/i);
  assert.match(canDirectSteerEntry(refused[1]!).reason ?? "", /ask_user/i);
  assert.match(canDirectSteerEntry(refused[2]!).reason ?? "", /error/i);
  assert.match(canDirectSteerEntry(refused[3]!).reason ?? "", /agy-cli/i);

  const { component: idleView } = makeFullscreen(() => [refused[0]!], {
    initialTarget: "idle-worker",
    getActiveTarget: () => "idle-worker",
  });
  idleView.handleInput!("\x1b\x0f");
  idleView.handleInput!(ENTER);
  const idleRender = stripTags(idleView.render!(140).join("\n"));
  assert.ok(idleRender.includes("settled (idle)"), "reason shown adjacent to the editor");
  idleView.dispose!();
});

test("delegation footer hides the focus shortcut when every worker is discarded and shows it for suspended workers", () => {
  const discardedOnly: DelegationStatusSummary = {
    enabled: true,
    epoch: 1,
    deleted: false,
    active: 0,
    pendingIdle: 0,
    completeIdle: 0,
    ready: 0,
    offline: 2,
    suspended: 0,
    error: 0,
    totalWorkers: 2,
  };
  const suspendedOnly: DelegationStatusSummary = { ...discardedOnly, suspended: 2 };
  const withActive: DelegationStatusSummary = { ...discardedOnly, offline: 1, active: 1 };

  const discardedFooter = formatDelegationFooterStatus(discardedOnly, false, createPlainTheme()) ?? "";
  assert.equal(discardedFooter.includes("Ctrl+Alt+O"), false, "no focus shortcut when all workers are discarded");
  const suspendedFooter = formatDelegationFooterStatus(suspendedOnly, false, createPlainTheme()) ?? "";
  assert.ok(suspendedFooter.includes("Ctrl+Alt+O"), "focus shortcut shown when suspended workers remain visible");
  const activeFooter = formatDelegationFooterStatus(withActive, false, createPlainTheme()) ?? "";
  assert.ok(activeFooter.includes("Ctrl+Alt+O"), "focus shortcut shown when a worker is active");
});

test("TUI 3.0 Home scrolls to the first line even with a wrapped footer", () => {
  const entry = makeEntry("active-worker", {
    status: "running_tool",
    lines: Array.from({ length: 40 }, (_, i) => `✦ line-${i}`),
  });
  const { component } = makeFullscreen(() => [entry], {}, createFakeTui(10));

  component.handleInput!("\u001b[H"); // Home
  const top = stripTags(component.render!(70).join("\n"));
  assert.ok(top.includes("line-0"), "Home must reveal the first content line");
  component.dispose!();
});

test("TUI 3.0 keeps the last good history cache when a refresh fails", async () => {
  let entry = makeEntry("active-worker", { status: "running_tool", messageCount: 6 });
  let call = 0;
  const listeners: Array<() => void> = [];
  const { component } = makeFullscreen(() => [entry], {
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {};
    },
    loadHistory: async () => {
      call += 1;
      if (call > 1) throw new Error("rpc down");
      return [{ index: 0, role: "assistant", text: "cached line", source: "online" as const }];
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  entry = { ...entry, binding: { ...entry.binding, messageCount: 9, stateUpdatedAt: 1_700_000_001_000 } };
  for (const listener of listeners) listener();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(
    stripTags(component.render!(120).join("\n")).includes("cached line"),
    "a failed refresh must not clear the last good history cache",
  );
  component.dispose!();
});

test("TUI 3.0 renders ask_user and fold notices as structured lines", () => {
  const entry = makeEntry("active-worker", {
    status: "waiting_ask_tool",
    lines: ["? [ask_user] pick a path?", "↳ self-context-fold: saved ~100 tokens"],
  });
  const { component } = makeFullscreen(() => [entry]);
  const rendered = stripTags(component.render!(120).join("\n"));
  assert.ok(rendered.includes("pick a path?"), "ask_user live line is shown");
  assert.ok(rendered.includes("self-context-fold"), "fold notice line is shown");
  component.dispose!();
});

test("inspect overlay strictly distinguishes [Task], [Task Steer], [Direct-Steer], and [Direct-Steer Memo]", async () => {
  const history = [
    {
      index: 0,
      role: "user",
      text: "[Task #T-1] Initial delegated task\n\n- 任务目标：Implement feature\n- 说明：mentions [External Direct-Steer] and [Direct-Steer Memo] in prose",
      source: "online" as const,
    },
    { index: 1, role: "assistant", text: "Started implementing feature.", source: "online" as const },
    {
      index: 2,
      role: "user",
      text: "[Task #T-1] Legacy parent task_steer follow-up on same taskId",
      source: "online" as const,
    },
    { index: 3, role: "assistant", text: "Applied legacy steer.", source: "online" as const },
    {
      index: 4,
      role: "user",
      text: "[Task Steer #T-1] Explicit parent task_steer follow-up",
      source: "online" as const,
    },
    { index: 5, role: "assistant", text: "Applied explicit steer.", source: "online" as const },
    {
      index: 6,
      role: "user",
      text: "[External Direct-Steer]\nHuman intervened directly from TUI",
      source: "online" as const,
    },
    {
      index: 7,
      role: "user",
      text: "[Direct-Steer Memo]\ntarget: leaf-1 (direct child: leaf-1)\ninstruction:\nKeep API stable",
      source: "online" as const,
    },
  ];

  const liveLines = [
    "▶ [T-2] Fresh live task",
    "▶ [steer #T-2] Live parent steer",
    "↳ direct-steer: Live human steer",
    "> [Direct-Steer Memo] target: leaf-2",
  ];

  const blocks = buildInspectBlocks(history, liveLines);
  assert.deepEqual(
    blocks.map((block) => INSPECT_BLOCK_LABEL[block.kind]),
    [
      "[Task]",
      "✦ Assistant",
      "[Task Steer]",
      "✦ Assistant",
      "[Task Steer]",
      "✦ Assistant",
      "[Direct-Steer]",
      "[Direct-Steer Memo]",
      "[Task]",
      "[Task Steer]",
      "[Direct-Steer]",
      "[Direct-Steer Memo]",
    ],
  );

  // Verify rendered overlay text never displays the old ambiguous "[Task / Direct-Steer]" label
  // and keeps normal task / task_steer cleanly separated from human Direct-Steer.
  const entry = makeEntry("active-worker", { status: "running_tool", lines: ["▶ [steer #T-1] Add edge case"] });
  const { component } = makeFullscreen(() => [entry], {
    loadHistory: async () => history,
  }, createFakeTui(80));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const rendered = stripTags(component.render!(140).join("\n"));
  assert.equal(rendered.includes("[Task / Direct-Steer]"), false, "merged ambiguous header must be gone");
  assert.ok(rendered.includes("[Task]"), "renders [Task] header");
  assert.ok(rendered.includes("[Task Steer]"), "renders [Task Steer] header");
  assert.ok(rendered.includes("[Direct-Steer]"), "renders [Direct-Steer] header");
  assert.ok(rendered.includes("[Direct-Steer Memo]"), "renders [Direct-Steer Memo] header");
  component.dispose!();

  // Normal-only history (task + task_steer, zero human direct-steer) must NOT render any Direct-Steer block header.
  const normalOnly = buildInspectBlocks(
    [
      { index: 0, role: "user", text: "[Task #T-9] Build module", source: "online" },
      { index: 1, role: "user", text: "[Task #T-9] Parent follow-up", source: "online" },
      { index: 2, role: "user", text: "[Task Steer #T-9] Second parent follow-up", source: "online" },
    ],
    ["▶ [T-9] Build module", "▶ [steer #T-9] Live parent follow-up"],
  );
  assert.equal(
    normalOnly.some((b) => INSPECT_BLOCK_LABEL[b.kind].includes("Direct-Steer")),
    false,
    "normal task and task_steer must never be labeled Direct-Steer",
  );

  // Verify WorkerManager.steer() sends [Task Steer #<id>] for both streaming and idle steers.
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const steerPayloads: string[] = [];
  const promptPayloads: string[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, {
    ...mock.client,
    steer: async (msg: string) => {
      steerPayloads.push(msg);
      return "queued" as const;
    },
    prompt: async (msg: string) => {
      promptPayloads.push(msg);
      return "started" as const;
    },
  });
  await manager.bind({ name: "w-steer", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-STEER", worker: "w-steer", goal: "Initial goal", acceptance: ["ok"] });

  mock.setState({ isStreaming: true });
  await manager.steer("T-STEER", "Mid-flight adjustment");
  assert.equal(steerPayloads.at(-1), "[Task Steer #T-STEER] Mid-flight adjustment");
  assert.ok(
    manager.getLiveSnapshot("w-steer", 10).lines.some((line) => line.includes("▶ [steer #T-STEER] Mid-flight adjustment")),
  );

  mock.setState({ isStreaming: false });
  await manager.steer("T-STEER", "Post-idle follow-up");
  assert.equal(promptPayloads.at(-1), "[Task Steer #T-STEER] Post-idle follow-up");
});

test("PROXY_TOOLS allowlists compact_prepare and compact_commit", () => {
  assert.ok(PROXY_TOOLS.includes("compact_prepare"));
  assert.ok(PROXY_TOOLS.includes("compact_commit"));
});

test("Wave 2 source contract removes watch and wires Ctrl+Alt+O focus toggle and session_start resets", () => {
  const indexSrc = readFileSync(join(process.cwd(), "src/index.ts"), "utf8");
  const acSrc = readFileSync(join(process.cwd(), "src/autocomplete.ts"), "utf8");
  assert.equal(/case\s+"watch"/.test(indexSrc), false, "no /delegation watch dispatch");
  assert.equal(/\/delegation watch/.test(indexSrc), false);
  assert.equal(acSrc.includes('"watch"'), false, "no watch in autocomplete subcommands");
  assert.match(indexSrc, /hasActiveNodes\(\)/, "Ctrl+Alt+O checks non-offline nodes");
  assert.match(indexSrc, /widgetMountedForTui = false;\s*editorMountedForTui = false;/, "session_start resets editor mount flag");
  assert.match(indexSrc, /!autocompleteProviderMounted/, "autocomplete wrapper is idempotent");

  const readmeSrc = readFileSync(join(process.cwd(), "README.md"), "utf8");
  assert.equal(readmeSrc.includes("/delegation watch"), false);
});

test("schemas/mode-policy.schema.json exists cleanly and legacy schemas/worker-tool-policy.json is removed", () => {
  const modePolicySchemaPath = join(process.cwd(), "schemas/mode-policy.schema.json");
  const legacyPolicyPath = join(process.cwd(), "schemas/worker-tool-policy.json");
  assert.equal(existsSync(legacyPolicyPath), false, "schemas/worker-tool-policy.json must be deleted");
  assert.equal(existsSync(modePolicySchemaPath), true, "schemas/mode-policy.schema.json must exist");

  const schema = JSON.parse(readFileSync(modePolicySchemaPath, "utf8")) as Record<string, unknown>;
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  const props = schema.properties as Record<string, unknown>;
  assert.ok(props.commandName);
  assert.ok(props.topology);
  assert.ok(props.backends);
});
