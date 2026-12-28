import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { computeDelegationStateFingerprint, DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE, DelegationStateStore } from "../src/state.ts";
import { classifyResumeEligibility, countActiveWorkers } from "../src/topology.ts";
import {
  buildVisibleTreeRows,
  createDelegationLiveWidget,
  formatDelegationFooterStatus,
  formatPendingPseudoCompactAboveEditor,
  hasExpandableSessions,
  matchesHoldQueueKey,
  type DelegationPanelData,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import type { WorkerBinding, WorkerStatus } from "../src/types.ts";
import {
  DEFAULT_LEAF_IDLE_SUSPEND_MS,
  sanitizeMessagePreview,
  WorkerManager,
} from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

function makeTheme(): Theme {
  return {
    fg: (_c: string, s: string) => s,
    bg: (_c: string, s: string) => s,
    bold: (s: string) => s,
    dim: (s: string) => s,
  } as unknown as Theme;
}

import { BRIDGE_SPI_SYMBOL, type BridgeHost } from "../src/spi.ts";

function makeFakeTui(rows = 12, cols = 100): TUI & {
  emitInput: (data: string) => { consume?: boolean } | undefined;
  listenerCount: () => number;
} {
  const inputListeners = new Set<(data: string) => { consume?: boolean } | undefined>();
  return {
    terminalHeight: rows,
    terminal: { rows, cols },
    requestRender() {},
    setFocus() {},
    invalidate() {},
    start() {},
    stop() {},
    addInputListener(fn: (data: string) => { consume?: boolean } | undefined) {
      inputListeners.add(fn);
      return () => {
        inputListeners.delete(fn);
      };
    },
    emitInput(data: string) {
      for (const fn of [...inputListeners]) {
        const res = fn(data);
        if (res?.consume) return res;
      }
      return undefined;
    },
    listenerCount: () => inputListeners.size,
  } as unknown as TUI & {
    emitInput: (data: string) => { consume?: boolean } | undefined;
    listenerCount: () => number;
  };
}

function makeBinding(name: string, overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    lifecycle: "active",
    children: [],
    depth: 1,
    boundAt: 1,
    lastSeen: 1,
    stateUpdatedAt: 1,
    ...overrides,
  };
}

function makePanelEntry(name: string, status: WorkerStatus, overrides: Partial<WorkerBinding> = {}): WorkerPanelEntry {
  return {
    binding: makeBinding(name, { status, ...overrides }),
    live: { worker: name, activity: status === "offline" ? "offline" : "working", lines: [], updatedAt: 1 },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeExtensionHarness(
  branchEntries: Array<{ type: string; customType?: string; data?: unknown }>,
  sessionFile: string,
  dir: string,
  options: { idle?: boolean; mode?: "tui" | "headless" } = {},
) {
  let idle = options.idle ?? true;
  let editorText = "";
  const notifications: Array<{ msg: string; level?: string }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const shortcuts = new Map<string, { handler: (ctx: ExtensionContext) => Promise<void> | void }>();
  const widgets = new Map<string, unknown>();

  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, spec);
    },
    registerShortcut(key: string, spec: { handler: (ctx: ExtensionContext) => Promise<void> | void }) {
      shortcuts.set(key, spec);
    },
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: dir,
    hasUI: true,
    mode: options.mode ?? "tui",
    isIdle: () => idle,
    ui: {
      theme: makeTheme(),
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setStatus() {},
      setWidget(id: string, widget: unknown) {
        if (widget === undefined) widgets.delete(id);
        else widgets.set(id, widget);
      },
      setEditorComponent() {},
      addAutocompleteProvider() {},
      getEditorText: () => editorText,
      setEditorText: (next: string) => {
        editorText = next;
      },
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => "sess-m105b",
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    handlers,
    commands,
    shortcuts,
    notifications,
    widgets,
    setIdle: (v: boolean) => {
      idle = v;
    },
    getEditorText: () => editorText,
    setEditorText: (v: string) => {
      editorText = v;
    },
  };
}

test("Track 1 Trap A: idle_timeout parent never archives lifecycle children and offline(suspended) is excluded from countActiveWorkers", () => {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: false });
  const parent = makeBinding("orch-sleep", {
    profile: "orchestrator",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "idle_timeout",
    children: ["child-life", "child-idle"],
    depth: 1,
  });
  const childLifecycle = makeBinding("child-life", {
    parent: "orch-sleep",
    profile: "worker",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "lifecycle",
    depth: 2,
  });
  const childIdle = makeBinding("child-idle", {
    parent: "orch-sleep",
    profile: "worker",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "idle_timeout",
    depth: 2,
  });
  const manualParent = makeBinding("orch-manual", {
    profile: "orchestrator",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "manual",
    children: ["child-under-manual"],
    depth: 1,
  });
  const childUnderManual = makeBinding("child-under-manual", {
    parent: "orch-manual",
    profile: "worker",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    suspendReason: "lifecycle",
    depth: 2,
  });

  const classified = classifyResumeEligibility(
    [parent, childLifecycle, childIdle, manualParent, childUnderManual],
    {
      limits: { maxTotalWorkers: 24 },
      allowRootLeafWorkers: false,
      topology,
    },
  );
  assert.deepEqual(classified.eligible.map((w) => w.name), ["child-life"]);
  assert.deepEqual(classified.idleSuspended?.map((w) => w.name), ["orch-sleep", "child-idle"]);
  assert.deepEqual(classified.manualSuspended.map((w) => w.name), ["orch-manual"]);
  assert.deepEqual(classified.archived.map((w) => w.name), ["child-under-manual"]);

  // countActiveWorkers excludes offline(suspended) and discarded nodes.
  assert.equal(
    countActiveWorkers([
      parent,
      childLifecycle,
      makeBinding("live-1", { status: "idle" }),
      makeBinding("live-2", { status: "waiting_llm" }),
      makeBinding("disc-1", { status: "offline", lifecycle: "discarded" }),
    ]),
    2,
  );
});

test("Track 1 Trap B + 3m threshold: non-resident orchestrator defaults to 180_000ms, exempts descendant housekeeping/prune/rotation/error, and notifyParent wakes idle_timeout parent chain", async () => {
  assert.equal(DEFAULT_LEAF_IDLE_SUSPEND_MS, 180_000);
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-t1-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.leafIdleSuspendMs = 60;
    const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];
    const mock = createMockRpcClient();
    const sessionsRoot = join(dir, "sessions");
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-m105b",
      parentSessionFile: mainFile,
      topology,
      onParentNotice: async (parent, text, kind) => {
        parentNotices.push({ parent, text, kind });
        return true;
      },
      createAdapter: (rpcOptions) => {
        const args = rpcOptions.args ?? [];
        const idx = args.indexOf("--session");
        const passed = idx >= 0 ? args[idx + 1] : undefined;
        const childMock = createMockRpcClient();
        if (passed) childMock.setState({ sessionFile: passed });
        return createPiRpcAdapter(childMock.client);
      },
    });

    await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator" });
    await manager.bind({ name: "leaf", cwd: dir, parent: "orch", profile: "worker" });

    const internal = manager as unknown as {
      housekeepingWorkers: Map<string, unknown>;
      pendingPhysicalPrune: Set<string>;
      physicalPruneInFlight: Map<string, unknown>;
      rotationInFlight: Map<string, unknown>;
      syncLeafIdleSuspendTimer: (name: string) => void;
    };

    // Descendant housekeeping / prune / rotation / taskless error must exempt parent orch.
    for (const [label, apply, clear] of [
      ["housekeeping", () => internal.housekeepingWorkers.set("leaf", {}), () => internal.housekeepingWorkers.delete("leaf")],
      ["pendingPhysicalPrune", () => internal.pendingPhysicalPrune.add("leaf"), () => internal.pendingPhysicalPrune.delete("leaf")],
      ["physicalPruneInFlight", () => internal.physicalPruneInFlight.set("leaf", Promise.resolve()), () => internal.physicalPruneInFlight.delete("leaf")],
      ["rotationInFlight", () => internal.rotationInFlight.set("leaf", Promise.resolve()), () => internal.rotationInFlight.delete("leaf")],
      ["taskless error", () => store.updateWorker("leaf", { status: "error" }), () => store.updateWorker("leaf", { status: "idle" })],
    ] as const) {
      apply();
      assert.equal(
        manager.hasNonTerminalChildTasks("orch", { includeHousekeepingAndMaintenance: true }),
        true,
        `${label} must exempt parent from auto-suspend`,
      );
      internal.syncLeafIdleSuspendTimer("orch");
      await new Promise((resolve) => setTimeout(resolve, 110));
      assert.equal(store.getWorker("orch")?.status, "idle", `${label} must prevent parent idle_timeout`);
      clear();
      internal.syncLeafIdleSuspendTimer("orch");
      internal.syncLeafIdleSuspendTimer("leaf");
    }

    // Once subtree is completely quiet, non-resident orchestrator auto-suspends cleanly.
    await waitUntil(() => store.getWorker("orch")?.suspendReason === "idle_timeout");
    await waitUntil(() => store.getWorker("leaf")?.suspendReason === "idle_timeout");

    // context_guidance to offline node remains rejected (never wakes).
    const rejected = await manager.contextGuidance("proxy", "orch", { note: "stay asleep" });
    assert.equal(rejected.mode, "rejected");
    assert.equal(rejected.delivered, false);
    assert.equal(store.getWorker("orch")?.status, "offline");

    // notifyParent wakes idle_timeout parent and delivers full notice text without dropping it.
    const delivered = await manager.notifyParent("leaf", "Child report body: all checks green", "settled");
    assert.equal(delivered, true);
    assert.equal(store.getWorker("orch")?.status, "idle");
    assert.equal(parentNotices.length, 1);
    assert.equal(parentNotices[0]!.parent, "orch");
    assert.equal(parentNotices[0]!.text, "Child report body: all checks green");

    await manager.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: lastMessagePreview sanitizes ANSI/newlines <=120, is masked in fingerprint, and Agents Tree shows non-discarded sorted with single-line folded offline rows", () => {
  const dirty = "\u001b[32mLine 1\u001b[0m\r\n   Line 2\t\t" + "x".repeat(160);
  const cleaned = sanitizeMessagePreview(dirty)!;
  assert.ok(cleaned.length <= 120);
  assert.equal(/\u001b|[\r\n]/.test(cleaned), false);
  assert.ok(cleaned.startsWith("Line 1 Line 2 "));

  // Fingerprint masks lastMessagePreview and lastMessageAt to prevent write amplification.
  const stateA = {
    mode: { enabled: true, epoch: 1, updatedAt: 1 },
    workers: { w1: makeBinding("w1", { lastMessagePreview: "old", lastMessageAt: 1 }) },
    tasks: {},
  };
  const stateB = {
    mode: { enabled: true, epoch: 1, updatedAt: 1 },
    workers: { w1: makeBinding("w1", { lastMessagePreview: "new", lastMessageAt: 999 }) },
    tasks: {},
  };
  assert.equal(
    computeDelegationStateFingerprint(stateA),
    computeDelegationStateFingerprint(stateB),
  );

  // buildVisibleTreeRows includes offline(suspended), filters only discarded/retired,
  // and sorts siblings: active/waiting > idle > error > offline(suspended), then name.
  const entries: WorkerPanelEntry[] = [
    makePanelEntry("z-sleep", "offline", {
      lifecycle: "suspended",
      offlineReason: "suspended",
      suspendReason: "idle_timeout",
      lastMessagePreview: "final summary before sleep",
    }),
    makePanelEntry("d-gone", "offline", { lifecycle: "discarded", offlineReason: "discarded" }),
    makePanelEntry("r-old", "offline", { lifecycle: "retired" as WorkerBinding["lifecycle"] }),
    makePanelEntry("e-err", "error"),
    makePanelEntry("i-idle", "idle"),
    makePanelEntry("w-wait", "waiting_llm"),
    makePanelEntry("a-run", "running_tool"),
    makePanelEntry("p-pend", "pending_idle"),
  ];
  const { rows } = buildVisibleTreeRows(entries, "proxy");
  assert.deepEqual(
    rows.map((r) => r.name),
    ["proxy", "a-run", "p-pend", "w-wait", "i-idle", "e-err", "z-sleep"],
  );

  const summary = {
    enabled: true,
    epoch: 1,
    deleted: false,
    active: 2,
    pendingIdle: 1,
    completeIdle: 1,
    ready: 0,
    offline: 3,
    suspended: 1,
    error: 1,
    totalWorkers: 8,
  };
  const panelData: DelegationPanelData = {
    summary,
    workers: entries,
    expanded: true,
    tailLines: 3,
    maxVisibleRows: 6,
    rootActor: "proxy",
    rootBusy: false,
    activeSessionTarget: "proxy",
    suppressed: false,
  };
  assert.equal(hasExpandableSessions(panelData, rows), true);
  assert.match(formatDelegationFooterStatus(summary, false, makeTheme()) ?? "", /Ctrl\+Alt\+O/);

  // Only offline(suspended) still keeps the tree expandable and footer toggle visible.
  const onlySleepRows = buildVisibleTreeRows([entries[0]!], "proxy").rows;
  const onlySleepData: DelegationPanelData = {
    ...panelData,
    summary: { ...summary, active: 0, pendingIdle: 0, completeIdle: 0, error: 0, offline: 1, suspended: 1, totalWorkers: 1 },
    workers: [entries[0]!],
  };
  assert.equal(hasExpandableSessions(onlySleepData, onlySleepRows), true);
  assert.match(formatDelegationFooterStatus(onlySleepData.summary, false, makeTheme()) ?? "", /Ctrl\+Alt\+O/);

  // Single-line folded rendering uses lastMessagePreview with zero spinner timer for offline(suspended).
  const origSetInterval = globalThis.setInterval;
  let intervalCount = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalCount += 1;
    return origSetInterval(...args);
  }) as typeof setInterval;
  try {
    const widget = createDelegationLiveWidget(makeFakeTui(12, 100), makeTheme(), () => onlySleepData, () => () => {});
    const lines = widget.render(90);
    assert.equal(lines.length, 3); // header + root + 1 folded offline row
    assert.match(lines[2]!, /z-sleep/);
    assert.match(lines[2]!, /final summary before sleep/);
    assert.equal(intervalCount, 0, "offline(suspended) must never start a spinnerTimer");
    widget.dispose();
  } finally {
    globalThis.setInterval = origSetInterval;
  }

  // Tall list in short viewport honors maxVisibleRows and keeps active rows ahead of sleeping rows.
  const widget2 = createDelegationLiveWidget(makeFakeTui(10, 100), makeTheme(), () => ({ ...panelData, maxVisibleRows: 4 }), () => () => {});
  const capped = widget2.render(90);
  assert.equal(capped.length, 5); // header + 4 rows
  assert.match(capped[1]!, /proxy/);
  assert.match(capped[2]!, /a-run/);
  widget2.dispose();
});

test("Track 3: alt+shift+q + /hold [pop|clear|list], input transform, branch replay, and BridgeSpiRegistry hold SPI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-t3-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");

    // Key matcher covers ConPTY/legacy/CSI-u/modifyOtherKeys alt+shift+q and ignores plain q / alt+q.
    assert.equal(matchesHoldQueueKey("\u001bQ"), true);
    assert.equal(matchesHoldQueueKey("\u001b[113;4u"), true);
    assert.equal(matchesHoldQueueKey("\u001b[27;4;113~"), true);
    assert.equal(matchesHoldQueueKey("q"), false);
    assert.equal(matchesHoldQueueKey("\u001bq"), false);

    resetBridgeSpiRegistry();
    const branchEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    const h = makeExtensionHarness(branchEntries, mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    const spi = getBridgeSpiRegistry();
    let spiEvents = 0;
    const unsub = spi.subscribeHoldQueueChanged(() => {
      spiEvents += 1;
    });
    assert.equal(spi.hasPendingHoldQueue(), false);
    assert.equal(spi.getHoldQueueCount(), 0);
    // alt+q must NOT be registered (collides with Windows built-in app.message.dequeue).
    assert.equal(h.shortcuts.has("alt+q"), false);
    assert.equal(h.shortcuts.has("alt+shift+q"), true);

    const holdWidgetFactory = h.widgets.get("delegation-hold-queue") as (
      tui: TUI,
      theme: Theme,
    ) => { render: (w: number) => string[] };
    assert.ok(holdWidgetFactory, "delegation-hold-queue widget mounts even with delegation off");
    const holdWidget = holdWidgetFactory(makeFakeTui(), makeTheme());
    assert.deepEqual(holdWidget.render(80), [], "empty hold queue renders 0 lines");

    // Works while delegationModeEnabled === false.
    h.setEditorText("First held constraint");
    await h.shortcuts.get("alt+shift+q")!.handler(h.ctx);
    assert.equal(h.getEditorText(), "");
    assert.equal(spi.hasPendingHoldQueue(), true);
    assert.equal(spi.getHoldQueueCount(), 1);
    assert.ok(spiEvents >= 1);
    assert.ok(holdWidget.render(80).length >= 2);

    // Free-text /hold pushes without touching the editor draft.
    h.setEditorText("unsent");
    await h.commands.get("hold")!.handler("Second held note", h.ctx);
    assert.equal(h.getEditorText(), "unsent");
    assert.equal(spi.getHoldQueueCount(), 2);

    // /hold pop refuses to overwrite an existing draft.
    await h.commands.get("hold")!.handler("pop", h.ctx);
    assert.equal(h.getEditorText(), "unsent");
    assert.equal(spi.getHoldQueueCount(), 2);
    assert.ok(h.notifications.some((n) => /already contains a draft/i.test(n.msg)));

    // Clearing editor allows /hold pop to restore the last entry.
    h.setEditorText("");
    await h.commands.get("hold")!.handler("pop", h.ctx);
    assert.equal(h.getEditorText(), "Second held note");
    assert.equal(spi.getHoldQueueCount(), 1);

    // Streaming (!isIdle) blocks enqueue and preserves draft.
    h.setIdle(false);
    await h.shortcuts.get("alt+shift+q")!.handler(h.ctx);
    assert.equal(h.getEditorText(), "Second held note");
    assert.equal(spi.getHoldQueueCount(), 1);
    h.setIdle(true);

    // /hold list shows summary.
    await h.commands.get("hold")!.handler("list", h.ctx);
    assert.ok(h.notifications.some((n) => n.msg.includes("First held constraint")));

    // input hook skips slash commands, bang commands, and non-interactive sources.
    const inputHandler = h.handlers.get("input")![0]!;
    assert.deepEqual(inputHandler({ source: "interactive", text: "  /status" }, h.ctx), { action: "continue" });
    assert.deepEqual(inputHandler({ source: "interactive", text: "!ls" }, h.ctx), { action: "continue" });
    assert.deepEqual(inputHandler({ source: "extension", text: "synthetic" }, h.ctx), { action: "continue" });
    assert.equal(spi.getHoldQueueCount(), 1);

    // Re-add second item and simulate /reload branch replay.
    await h.commands.get("hold")!.handler("Second replay item", h.ctx);
    assert.equal(spi.getHoldQueueCount(), 2);
    resetBridgeSpiRegistry();
    const h2 = makeExtensionHarness(branchEntries, mainFile, dir, { idle: true });
    delegationPolicyExtension(h2.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of h2.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, h2.ctx);
    const spi2 = getBridgeSpiRegistry();
    assert.equal(spi2.getHoldQueueCount(), 2, "hold queue must restore across /reload via hold-prepend-queue entries");

    // Track 3 two-phase commit: `input` transforms and stages only; matching `before_agent_start` commits.
    const inputHandler2 = h2.handlers.get("input")![0]!;
    const transformed = inputHandler2({ source: "interactive", text: "Final question" }, h2.ctx);
    assert.deepEqual(transformed, {
      action: "transform",
      text: "First held constraint\n\nSecond replay item\n\nFinal question",
    });
    assert.equal(spi2.hasPendingHoldQueue(), true, "input() alone must not clear hold queue before before_agent_start");
    assert.equal(spi2.getHoldQueueCount(), 2);

    const beforeAgentStart2 = h2.handlers.get("before_agent_start")![0]!;
    await beforeAgentStart2(
      {
        messageType: "user",
        prompt: "First held constraint\n\nSecond replay item\n\nFinal question",
        systemPrompt: "",
      },
      h2.ctx,
    );
    assert.equal(spi2.hasPendingHoldQueue(), false);
    assert.equal(spi2.getHoldQueueCount(), 0);
    unsub();

    // Verify /hold clear persists across session_tree replay.
    await h2.commands.get("hold")!.handler("To clear", h2.ctx);
    assert.equal(spi2.getHoldQueueCount(), 1);
    await h2.commands.get("hold")!.handler("clear", h2.ctx);
    assert.equal(spi2.getHoldQueueCount(), 0);
    for (const fn of h2.handlers.get("session_tree") ?? []) await fn({}, h2.ctx);
    assert.equal(spi2.getHoldQueueCount(), 0);

    // Shutdown unmounts the hold widget cleanly.
    for (const fn of h2.handlers.get("session_shutdown") ?? []) await fn({ reason: "quit" }, h2.ctx);
    assert.equal(h2.widgets.has("delegation-hold-queue"), false);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.5b rework P1-1: index.ts host falls back to 180_000ms when policy omits leafIdleSuspendMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-p1-1-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  const origApplyPolicy = WorkerManager.prototype.applyPolicy;
  let capturedMs: number | undefined;
  WorkerManager.prototype.applyPolicy = function (policy) {
    origApplyPolicy.call(this, policy);
    capturedMs = (this as unknown as { leafIdleSuspendMs: number }).leafIdleSuspendMs;
  };
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const policy = createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") });
    delete policy.topology.leafIdleSuspendMs;
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness([], mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(policy);
    assert.equal(capturedMs, 180_000, "omitted leafIdleSuspendMs must default to 180_000ms through index.ts");
  } finally {
    WorkerManager.prototype.applyPolicy = origApplyPolicy;
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.5b rework P1-2: root TUI addInputListener dispatches \\x1bQ and CSI-u without double enqueue, ignores \\x1bq/q, and unsubscribes on dispose", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-p1-2-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness([], mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    const tui = makeFakeTui();
    const holdFactory = h.widgets.get("delegation-hold-queue") as (
      t: TUI,
      th: Theme,
    ) => { render: (w: number) => string[]; dispose: () => void };
    const holdWidget = holdFactory(tui, makeTheme());
    assert.equal(tui.listenerCount(), 1);
    const spi = getBridgeSpiRegistry();

    const simulateDispatch = async (seq: string) => {
      const res = tui.emitInput(seq);
      if (!res?.consume && seq === "\u001b[113;4u") {
        await h.shortcuts.get("alt+shift+q")!.handler(h.ctx);
      }
      return res;
    };

    // Plain `q` and `alt+q` must not trigger hold enqueue.
    h.setEditorText("draft-1");
    assert.equal(await simulateDispatch("q"), undefined);
    assert.equal(await simulateDispatch("\u001bq"), undefined);
    assert.equal(spi.getHoldQueueCount(), 0);
    assert.equal(h.getEditorText(), "draft-1");

    // Legacy `\x1bQ` enqueues once and consumes.
    assert.deepEqual(await simulateDispatch("\u001bQ"), { consume: true });
    assert.equal(spi.getHoldQueueCount(), 1);
    assert.equal(h.getEditorText(), "");

    // CSI-u `alt+shift+q` consumes so registerShortcut does NOT double-enqueue.
    h.setEditorText("draft-2");
    assert.deepEqual(await simulateDispatch("\u001b[113;4u"), { consume: true });
    assert.equal(spi.getHoldQueueCount(), 2);
    assert.equal(h.getEditorText(), "");

    holdWidget.dispose();
    assert.equal(tui.listenerCount(), 0);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.5b rework P1-3: stagedConsume preserves queue when before_agent_start does not fire or mismatches, and splices cleanly on match", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-p1-3-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const branchEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness(branchEntries, mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    await h.commands.get("hold")!.handler("Rule A", h.ctx);
    await h.commands.get("hold")!.handler("Rule B", h.ctx);

    // (a) input() transforms, but before_agent_start never fires -> reload preserves full queue.
    const inputFn = h.handlers.get("input")![0]!;
    const out1 = inputFn({ source: "interactive", text: "Hello" }, h.ctx);
    assert.deepEqual(out1, { action: "transform", text: "Rule A\n\nRule B\n\nHello" });
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 2);

    resetBridgeSpiRegistry();
    const hReload = makeExtensionHarness(branchEntries, mainFile, dir, { idle: true });
    delegationPolicyExtension(hReload.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of hReload.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 2, "failed turn must preserve held queue");

    // Non-matching before_agent_start clears stagedConsume without consuming queue.
    const inputReload = hReload.handlers.get("input")![0]!;
    const beforeReload = hReload.handlers.get("before_agent_start")![0]!;
    inputReload({ source: "interactive", text: "Attempt 2" }, hReload.ctx);
    await beforeReload({ messageType: "custom", prompt: "Rule A\n\nRule B\n\nAttempt 2", systemPrompt: "" }, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 2);

    // Push a third item after staging 2; matching commit must splice only the 2 staged items.
    inputReload({ source: "interactive", text: "Attempt 3" }, hReload.ctx);
    await hReload.commands.get("hold")!.handler("Rule C", hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 3);
    await beforeReload({ messageType: "user", prompt: "Rule A\n\nRule B\n\nAttempt 3", systemPrompt: "" }, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 1);

    // Replay after partial consume keeps only "Rule C".
    for (const fn of hReload.handlers.get("session_tree") ?? []) await fn({}, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 1);
    const nextOut = inputReload({ source: "interactive", text: "Next" }, hReload.ctx);
    assert.deepEqual(nextOut, { action: "transform", text: "Rule C\n\nNext" });
    await beforeReload({ messageType: "user", prompt: "Rule C\n\nNext", systemPrompt: "" }, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 0);
    for (const fn of hReload.handlers.get("session_tree") ?? []) await fn({}, hReload.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 0);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.5b rework P1-4: host.dispose() unmounts hold widget and clears queue/listeners even when delegation mode is off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-p1-4-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const removedWidgetIds: string[] = [];
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness([], mainFile, dir, { idle: true });
    const origSetWidget = h.ctx.ui.setWidget.bind(h.ctx.ui);
    h.ctx.ui.setWidget = ((id: string, widget: unknown, opts?: unknown) => {
      if (widget === undefined) removedWidgetIds.push(id);
      origSetWidget(id, widget as never, opts as never);
    }) as typeof h.ctx.ui.setWidget;

    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    const tui = makeFakeTui();
    const holdFactory = h.widgets.get("delegation-hold-queue") as (t: TUI, th: Theme) => unknown;
    holdFactory(tui, makeTheme());
    assert.equal(tui.listenerCount(), 1);

    let firedAfterDispose = 0;
    const host = getBridgeSpiRegistry().getActiveHost()!;
    await h.commands.get("hold")!.handler("Pending item", h.ctx);
    assert.equal(host.hasPendingHoldQueue?.(), true);
    host.subscribeHoldQueueChanged?.(() => {
      firedAfterDispose += 1;
    });
    const beforeDisposeCount = firedAfterDispose;
    // Dispose host directly while delegation mode is OFF (pendingNoticeWidgetMounted === false).
    host.dispose();
    assert.equal(removedWidgetIds.includes("delegation-hold-queue"), true);
    assert.equal(tui.listenerCount(), 0);
    assert.equal(host.hasPendingHoldQueue?.(), false);
    assert.equal(host.getHoldQueueCount?.(), 0);
    assert.equal(firedAfterDispose, beforeDisposeCount);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.5b rework P1-5: cross-Jiti foreignRegistry proxies hold methods to live host and chains dispose cleanly even with old activityDisposeWrapped marker", () => {
  const g = globalThis as Record<symbol, unknown>;
  for (const hasOldDisposeMarker of [false, true]) {
    resetBridgeSpiRegistry();
    let activeHost: BridgeHost | undefined;
    let originalDisposeCalls = 0;
    const foreign: Record<string, unknown> = {
      registerBridgeHost(host: BridgeHost) {
        activeHost = host;
      },
      registerPolicy() {},
      getActiveHost() {
        return activeHost;
      },
      dispose() {
        originalDisposeCalls += 1;
      },
    };
    if (hasOldDisposeMarker) {
      (foreign as Record<symbol, unknown>)[
        Symbol.for("pi.intersession.bridge.v1.activityDisposeWrapped")
      ] = true;
    }
    g[BRIDGE_SPI_SYMBOL] = foreign;

    let count = 0;
    const hostListeners = new Set<() => void>();
    const fakeHost = {
      mountPolicy() {},
      dispose() {},
      hasPendingHoldQueue: () => count > 0,
      getHoldQueueCount: () => count,
      subscribeHoldQueueChanged: (l: () => void) => {
        hostListeners.add(l);
        return () => hostListeners.delete(l);
      },
    } as BridgeHost;

    const reg = getBridgeSpiRegistry();
    reg.registerBridgeHost(fakeHost);

    let notifications = 0;
    reg.subscribeHoldQueueChanged(() => {
      notifications += 1;
    });
    assert.equal(reg.hasPendingHoldQueue(), false);
    assert.equal(reg.getHoldQueueCount(), 0);

    count = 2;
    for (const l of hostListeners) l();
    assert.equal(reg.hasPendingHoldQueue(), true);
    assert.equal(reg.getHoldQueueCount(), 2);
    assert.equal(notifications, 1);

    reg.dispose();
    reg.dispose();
    assert.equal(originalDisposeCalls, 1, "original dispose must run exactly once");
    assert.equal(hostListeners.size, 0, "hold host subscription must be cleaned up");
  }
  resetBridgeSpiRegistry();
});

test("M10.5b rework P1-5 closure-only foreignRegistry: retains host without getActiveHost/activeHost across both registration orders", () => {
  const g = globalThis as Record<symbol, unknown>;

  for (const subscribeFirst of [false, true]) {
    resetBridgeSpiRegistry();
    let closedHost: BridgeHost | undefined;
    let originalDisposeCalls = 0;
    const foreign: Record<string, unknown> = {
      registerBridgeHost(host: BridgeHost) {
        closedHost = host;
      },
      registerPolicy() {},
      dispose() {
        originalDisposeCalls += 1;
        closedHost?.dispose?.();
      },
    };
    assert.equal("getActiveHost" in foreign, false);
    assert.equal("activeHost" in foreign, false);
    g[BRIDGE_SPI_SYMBOL] = foreign;

    let count = 0;
    const hostListeners = new Set<() => void>();
    const fakeHost = {
      mountPolicy() {},
      dispose() {},
      hasPendingHoldQueue: () => count > 0,
      getHoldQueueCount: () => count,
      subscribeHoldQueueChanged: (l: () => void) => {
        hostListeners.add(l);
        return () => hostListeners.delete(l);
      },
    } as BridgeHost;

    const reg = getBridgeSpiRegistry();
    let notifications = 0;
    if (subscribeFirst) {
      reg.subscribeHoldQueueChanged(() => {
        notifications += 1;
      });
      reg.registerBridgeHost(fakeHost);
      assert.equal(closedHost, fakeHost);
      assert.equal(reg.hasPendingHoldQueue(), false);
      assert.equal(reg.getHoldQueueCount(), 0);
      const beforePush = notifications;
      count = 3;
      for (const l of hostListeners) l();
      assert.equal(reg.hasPendingHoldQueue(), true);
      assert.equal(reg.getHoldQueueCount(), 3);
      assert.equal(notifications, beforePush + 1);
    } else {
      reg.registerBridgeHost(fakeHost);
      assert.equal(closedHost, fakeHost);
      reg.subscribeHoldQueueChanged(() => {
        notifications += 1;
      });
      assert.equal(reg.hasPendingHoldQueue(), false);
      assert.equal(reg.getHoldQueueCount(), 0);
      count = 2;
      for (const l of hostListeners) l();
      assert.equal(reg.hasPendingHoldQueue(), true);
      assert.equal(reg.getHoldQueueCount(), 2);
      assert.equal(notifications, 1);
    }

    reg.dispose();
    reg.dispose();
    assert.equal(originalDisposeCalls, 1, "original dispose must run exactly once");
    assert.equal(hostListeners.size, 0, "hold host subscription must be cleaned up");
  }
  resetBridgeSpiRegistry();
});

test("M10.5b rework cross-package P1-1 + P2-1/P2-2/P2-3: heldQueueCount notice, bind preview preservation, widget cap, /hold pop idle guard, OSC & surrogate sanitization", async () => {
  // Cross-package P1-1: heldQueueCount propagates and toggles widget phrasing.
  resetBridgeSpiRegistry();
  const spi = getBridgeSpiRegistry();
  const seenNotices: Array<number | undefined> = [];
  spi.subscribePendingPseudoCompactNotice((n) => seenNotices.push(n.heldQueueCount));
  spi.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true, heldQueueCount: 0 });
  assert.match(
    formatPendingPseudoCompactAboveEditor(spi.getPendingPseudoCompactNotice()) ?? "",
    /deferred: unsent draft in editor/,
  );
  spi.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true, heldQueueCount: 2 });
  assert.equal(spi.getPendingPseudoCompactNotice().heldQueueCount, 2);
  assert.deepEqual(seenNotices, [0, 2]);
  assert.match(
    formatPendingPseudoCompactAboveEditor(spi.getPendingPseudoCompactNotice()) ?? "",
    /deferred: held\/unsent draft/,
  );
  resetBridgeSpiRegistry();

  // P2-3: OSC stripping + UTF-16 high-surrogate-safe truncation.
  const osc = "\u001b]8;;https://example.com\u0007LinkText\u001b]8;;\u0007 \u001b]0;WindowTitle\u001b\\Body";
  assert.equal(sanitizeMessagePreview(osc), "LinkText Body");
  const emojiPreview = sanitizeMessagePreview(`${"a".repeat(118)}😀tail`)!;
  assert.ok(emojiPreview.length <= 120);
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(emojiPreview)), emojiPreview);

  // P2-1: bind() preserves existing lastMessagePreview / lastMessageAt across suspend/rebind.
  const dir = mkdtempSync(join(tmpdir(), "pi-m105b-p2-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const sessionsRoot = join(dir, "sessions");
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-p2",
      parentSessionFile: mainFile,
      createAdapter: (rpcOptions) => {
        const args = rpcOptions.args ?? [];
        const idx = args.indexOf("--session");
        const passed = idx >= 0 ? args[idx + 1] : undefined;
        const m = createMockRpcClient();
        if (passed) m.setState({ sessionFile: passed });
        return createPiRpcAdapter(m.client);
      },
    });
    await manager.bind({ name: "w-prev", cwd: dir, profile: "worker" });
    store.updateWorker("w-prev", { lastMessagePreview: "Saved preview", lastMessageAt: 42_000 });
    (
      manager as unknown as { live: { appendNotice: (worker: string, line: string) => void } }
    ).live.appendNotice("w-prev", "↳ diagnostic status line");
    await manager.unbind("w-prev", { mode: "suspend" });
    const rebound = await manager.bind({ name: "w-prev", cwd: dir, profile: "worker" });
    assert.equal(rebound.lastMessagePreview, "Saved preview");
    assert.equal(rebound.lastMessageAt, 42_000);
    await manager.stopAll();

    // P2-2: Hold widget caps at 8 visible rows + summary; /hold pop refuses while streaming.
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness([], mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot }),
    );
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);
    for (let i = 1; i <= 10; i += 1) {
      await h.commands.get("hold")!.handler(`item-${i}`, h.ctx);
    }
    const holdWidget = (
      h.widgets.get("delegation-hold-queue") as (t: TUI, th: Theme) => { render: (w: number) => string[] }
    )(makeFakeTui(), makeTheme());
    const rendered = holdWidget.render(100);
    assert.equal(rendered.length, 10); // header + 8 items + summary line
    assert.match(rendered[9]!, /\+2 more/);

    h.setIdle(false);
    await h.commands.get("hold")!.handler("pop", h.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 10);
    assert.equal(h.getEditorText(), "");
    assert.ok(h.notifications.some((n) => /only available while idle/i.test(n.msg)));
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});
