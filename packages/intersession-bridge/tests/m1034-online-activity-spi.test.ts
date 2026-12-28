import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isFocusable, visibleWidth } from "@earendil-works/pi-tui";
import {
  BRIDGE_SPI_SYMBOL,
  BridgeSpiRegistry,
  EMPTY_ONLINE_WORKERS_ACTIVITY,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type OnlineWorkersActivitySnapshot,
} from "../src/spi.ts";
import {
  createSessionFullscreenComponent,
  formatDelegationFooterStatus,
  formatPendingPseudoCompactAboveEditor,
  type SessionFullscreenOptions,
} from "../src/tui-panel.ts";
import { DelegationStateStore } from "../src/state.ts";
import { createManager, createMockRpcClient, createSyntheticTopology } from "./helpers.ts";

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

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    epoch: 1,
    deleted: false,
    active: 0,
    pendingIdle: 0,
    completeIdle: 1,
    ready: 0,
    offline: 0,
    error: 0,
    totalWorkers: 1,
    ...overrides,
  } as Parameters<typeof formatDelegationFooterStatus>[0];
}

test("M1034-B1: BridgeSpiRegistry exposes thin read-only online activity query and subscription", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();
    assert.equal(registry.hasNonIdleOnlineWorkers(), false);
    assert.deepEqual(registry.getOnlineWorkersActivity(), EMPTY_ONLINE_WORKERS_ACTIVITY);

    let snapshot: OnlineWorkersActivitySnapshot = {
      hasNonIdleOnlineWorkers: false,
      onlineWorkerCount: 1,
      nonIdleWorkerCount: 0,
      nonIdleWorkers: [],
    };
    let emit: (() => void) | undefined;
    const changes: number[] = [];
    registry.registerOnlineActivitySpi({
      hasNonIdleOnlineWorkers: () => snapshot.hasNonIdleOnlineWorkers,
      getOnlineWorkersActivity: () => snapshot,
      subscribeOnlineActivityChanged: (listener) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
      hasAboveEditorStatusWidget: () => true,
    });

    const unsubscribe = registry.subscribeOnlineActivityChanged(() => changes.push(1));
    assert.equal(registry.hasNonIdleOnlineWorkers(), false);
    assert.equal(registry.hasAboveEditorStatusWidget(), true);

    snapshot = {
      hasNonIdleOnlineWorkers: true,
      onlineWorkerCount: 2,
      nonIdleWorkerCount: 1,
      nonIdleWorkers: ["leaf"],
    };
    emit?.();
    assert.equal(registry.hasNonIdleOnlineWorkers(), true);
    assert.equal(changes.length, 1);

    unsubscribe();
    snapshot = {
      hasNonIdleOnlineWorkers: false,
      onlineWorkerCount: 2,
      nonIdleWorkerCount: 0,
      nonIdleWorkers: [],
    };
    emit?.();
    assert.equal(changes.length, 1, "unsubscribe must detach listener");
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("M1034-B2: pending pseudo-compact notice publishes/syncs through the registry and clears at zero", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();
    const notices: Array<{ pendingCount: number; deferredByDraft?: boolean }> = [];
    const unsub = registry.subscribePendingPseudoCompactNotice((notice) => notices.push(notice));

    registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: false });
    assert.deepEqual(registry.getPendingPseudoCompactNotice(), {
      pendingCount: 2,
      deferredByDraft: false,
    });
    const theme = plainTheme();
    const pendingLine = formatPendingPseudoCompactAboveEditor(
      registry.getPendingPseudoCompactNotice(),
      theme,
    );
    assert.ok(pendingLine?.includes("Pending prune: 2"), "standalone aboveEditor line must show Pending prune: N");
    assert.ok(
      !pendingLine?.includes("deferred: unsent draft"),
      "notice must not show draft deferral when deferredByDraft is false",
    );
    assert.equal(
      formatDelegationFooterStatus(makeSummary(), true, theme)?.includes("Pending prune"),
      false,
      "bottom global status bar must not carry Pending prune",
    );

    registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: false });
    registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true });
    assert.ok(
      formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), theme)?.includes(
        "deferred: unsent draft",
      ),
      "notice must show draft deferral",
    );
    assert.equal(
      formatDelegationFooterStatus(makeSummary(), true, theme)?.includes("Pending prune"),
      false,
      "draft deferral must not squeeze into footer",
    );
    registry.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
    assert.equal(formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), theme), undefined);
    assert.equal(notices.length, 3, "unchanged notices must not re-emit");

    registry.setPendingPseudoCompactNotice({ pendingCount: 1, deferredByDraft: false });
    assert.ok(
      formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), theme)?.includes(
        "Pending prune: 1",
      ),
    );
    assert.equal(
      formatDelegationFooterStatus(makeSummary(), false, theme)?.includes("Pending prune"),
      false,
    );

    registry.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
    assert.equal(formatDelegationFooterStatus(makeSummary(), false, theme)?.includes("Pending prune"), false);
    unsub();
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("M1034-B3: cross-Jiti duck-typed foreign registry keeps identity and gains activity/notice methods", () => {
  resetBridgeSpiRegistry();
  try {
    const g = globalThis as Record<symbol, unknown>;
    let foreignHost: { dispose?: () => void } | undefined;
    const foreign = {
      registerBridgeHost(host: { dispose?: () => void }) {
        foreignHost = host;
      },
      registerPolicy() {},
      dispose() {
        foreignHost?.dispose?.();
      },
    };
    g[BRIDGE_SPI_SYMBOL] = foreign;
    const registry = getBridgeSpiRegistry();
    assert.equal(registry, foreign as unknown);
    assert.equal(registry.hasNonIdleOnlineWorkers(), false);
    registry.setPendingPseudoCompactNotice({ pendingCount: 3, deferredByDraft: true });
    assert.deepEqual(registry.getPendingPseudoCompactNotice(), {
      pendingCount: 3,
      deferredByDraft: true,
    });
    assert.ok(
      formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), plainTheme())?.includes(
        "Pending prune: 3",
      ),
    );
    assert.equal(
      formatDelegationFooterStatus(makeSummary(), true, plainTheme())?.includes("Pending prune"),
      false,
    );
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("M1034-B4: child full-screen Pending prune occupies a standalone line above Editor on short/narrow terminals with 0 new DECSET", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();
    const theme = plainTheme();
    registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true });
    for (const [rows, columns] of [[10, 100], [12, 100], [10, 40], [12, 32], [24, 60]] as const) {
      let cachedLines: readonly string[] = [];
      const tui = {
        terminal: { rows, columns },
        requestRender() {},
        setFocus() {},
        getFocus() {},
        on() {},
        off() {},
      } as unknown as Parameters<typeof createSessionFullscreenComponent>[0];
      const options: SessionFullscreenOptions = {
        initialTarget: "leaf",
        getRootActor: () => "root",
        getRootStatus: () => ({ busy: false }),
        getEntries: () => [],
        getTreeData: () => ({
          summary: makeSummary(),
          workers: [],
          expanded: true,
          tailLines: 5,
          rootActor: "root",
          activeSessionTarget: "leaf",
          suppressed: false,
        }),
        getActiveTarget: () => "leaf",
        setActiveTarget() {},
        onSwitchToRoot() {},
        onReturnFocus() {},
        onDirectSteer: async () => ({
          worker: "leaf",
          instruction: "",
          at: 1,
          recentLines: [],
          memoTargets: [],
          delivered: true,
        }),
        onAbort: async () => {},
        loadHistory: async () => [],
        subscribe: () => () => {},
      };
      const component = createSessionFullscreenComponent(tui, theme, () => {}, options);
      assert.equal(isFocusable(component), true, "Focusable component must remain writable");
      (component as { focused: boolean }).focused = true;
      assert.equal((component as { focused: boolean }).focused, true);
      (component as { focused: boolean }).focused = false;

      cachedLines = component.render(columns);
      assert.ok(cachedLines.length > 0);
      assert.ok(cachedLines.length <= Math.max(1, rows - 1), `rows=${rows}: must fit terminal budget`);
      const ranges = component.renderRanges;
      const editorRange = ranges.editorRange!;
      assert.ok(editorRange, `rows=${rows}: editorRange survives with pending notice`);
      const noticeLine = cachedLines[editorRange.start - 1]!;
      const fullNotice = formatPendingPseudoCompactAboveEditor(registry.getPendingPseudoCompactNotice(), theme)!;
      if (columns >= visibleWidth(fullNotice)) {
        assert.equal(noticeLine.trimEnd(), fullNotice, `rows=${rows}: full notice on its own line above Editor`);
      } else {
        assert.match(
          noticeLine.replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""),
          /^⚠ Pending prune: 2 · /,
          `rows=${rows}, columns=${columns}: notice truncated to width`,
        );
      }
      assert.match(cachedLines[editorRange.start - 2]!, /Viewing \/ Input:/, "identity bar stays on its own line");
      const footer = cachedLines.at(-1)!;
      const fullFooter = formatDelegationFooterStatus(makeSummary(), true, theme)!;
      if (columns >= visibleWidth(fullFooter)) {
        assert.equal(footer.trimEnd(), fullFooter, `rows=${rows}: bottom global status bar carries no Pending prune`);
      } else {
        assert.match(
          footer.replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""),
          /^● delegation ON \(e1\)/,
          `rows=${rows}, columns=${columns}: footer truncated to width`,
        );
      }
      assert.equal(footer.includes("Pending prune"), false);
      assert.match(fullNotice, /deferred: unsent draft/);
      if (columns >= visibleWidth(fullNotice)) {
        assert.match(noticeLine, /deferred: unsent draft/, "rendered standalone line carries deferredByDraft");
      }
      for (const line of cachedLines) {
        assert.equal(visibleWidth(line), columns, `rows=${rows}, columns=${columns}: exact width`);
        assert.equal(line.includes("\x1b[?1000"), false, "no mouse DECSET may be added");
        assert.equal(line.includes("\x1b[?1002"), false, "no mouse DECSET may be added");
        assert.equal(line.includes("\x1b[?1006"), false, "no mouse DECSET may be added");
      }
      // Zero pending -> notice collapses to 0 line height (identity directly precedes Editor).
      registry.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
      const zeroLines = component.render(columns);
      const zeroEditorRange = component.renderRanges.editorRange!;
      assert.ok(zeroLines.length <= Math.max(1, rows - 1), "zero pending still fits terminal budget");
      assert.match(zeroLines[zeroEditorRange.start - 1]!, /Viewing \/ Input:/, "no notice row remains");
      assert.equal(zeroLines.some((line) => line.includes("Pending prune")), false);

      // Short/narrow terminals with pendingCount > 0 must keep the real Editor input/cursor.
      if (rows === 10 || rows === 12) {
        registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true });
        const comp = component as unknown as { handleInput: (data: string) => void };
        comp.handleInput("\u001b\u000f"); // focus editor
        comp.handleInput("helloM1034");
        const typed = component.render(columns);
        const typedRange = component.renderRanges.editorRange!;
        assert.ok(typedRange, `rows=${rows}, columns=${columns}: editor survives typing`);
        const editorText = typed.slice(typedRange.start, typedRange.end + 1).join("\n");
        assert.ok(editorText.includes("helloM1034"), `rows=${rows}, columns=${columns}: typed text survives`);
        assert.ok(
          editorText.includes(CURSOR_MARKER) || editorText.includes("\u001b_pi:fc\u0007"),
          `rows=${rows}, columns=${columns}: cursor survives`,
        );
        assert.equal(editorText.includes("────"), false, `rows=${rows}: no horizontal border`);
        assert.match(typed[typedRange.start - 1]!, /Pending prune: 2/, "notice still above Editor");
        assert.ok(typed.length <= Math.max(1, rows - 1), `rows=${rows}: typed render fits budget`);
      }

      registry.setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true });
      component.dispose?.();
      assert.equal(
        (registry as unknown as { pendingNoticeListeners: Set<unknown> }).pendingNoticeListeners.size,
        0,
        "component.dispose() must detach pendingNoticeListeners",
      );
    }
  } finally {
    resetBridgeSpiRegistry();
  }
});

test("M1034-B5: WorkerManager online activity query/subscription and finally-sync on early exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m1034-activity-"));
  try {
    const ledgerFile = join(dir, "ledger.jsonl");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerFile);
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, {
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      sessionsRoot: join(dir, "sessions"),
      createClient: () => mock.client,
      leafIdleSuspendMs: 0,
      physicalPruneRunner: async () => ({ ok: true, prunedEntries: 1 }),
    });
    try {
      const changes: number[] = [];
      const unsub = manager.onOnlineActivityChanged(() => changes.push(1));
      const base = {
        cwd: dir,
        cliPath: "cli.js",
        profileDir: dir,
        tools: ["read"],
        backend: "pi-rpc",
        profile: "worker",
        status: "idle" as const,
        lifecycle: "active" as const,
        children: [],
        boundAt: 1,
        lastSeen: 1,
        stateUpdatedAt: 1,
      };
      const notify = () => (manager as unknown as { notifyUiChange: (immediate?: boolean) => void }).notifyUiChange(true);
      store.setWorker("offlineNode", { ...base, name: "offlineNode", status: "offline", lifecycle: "active" });
      store.setWorker("suspendedNode", {
        ...base,
        name: "suspendedNode",
        status: "offline",
        lifecycle: "suspended",
      });
      notify();
      assert.equal(manager.hasNonIdleOnlineWorkers(), false);
      assert.equal(manager.getOnlineWorkersActivity().onlineWorkerCount, 0);

      store.setWorker("busyNode", {
        ...base,
        name: "busyNode",
        status: "waiting_llm",
        lifecycle: "active",
      });
      notify();
      assert.equal(manager.hasNonIdleOnlineWorkers(), true);
      assert.deepEqual(manager.getOnlineWorkersActivity().nonIdleWorkers, ["busyNode"]);
      assert.ok(changes.length >= 1, "activity subscription must fire on status change");

      store.updateWorker("busyNode", { status: "idle" });
      notify();
      assert.equal(manager.hasNonIdleOnlineWorkers(), false);
      assert.ok(changes.length >= 2, "activity subscription must fire on return to complete idle");
      unsub();

      const syncCalls: string[] = [];
      const internal = manager as unknown as {
        syncLeafIdleSuspendTimer: (name: string) => void;
        executePhysicalPrune: (name: string) => Promise<void>;
        maybeRecoverFromCooldown: (name: string) => Promise<void>;
      };
      const originalSync = internal.syncLeafIdleSuspendTimer.bind(manager);
      internal.syncLeafIdleSuspendTimer = (name: string) => {
        syncCalls.push(name);
        originalSync(name);
      };

      await internal.executePhysicalPrune("busyNode");
      assert.ok(syncCalls.includes("busyNode"), "executePhysicalPrune early exit must sync idle suspend timer");
      syncCalls.length = 0;
      await internal.maybeRecoverFromCooldown("busyNode");
      assert.ok(
        syncCalls.includes("busyNode"),
        "maybeRecoverFromCooldown early exit must sync idle suspend timer",
      );
    } finally {
      manager.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1034-B6: maybeRunPhysicalPrune arms leafIdleSuspendTimers after physicalPruneInFlight.delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m1034-leaf-timer-"));
  try {
    const ledgerFile = join(dir, "ledger.jsonl");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerFile);
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const sessionFile = join(dir, "leaf.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    (mock.client as any).setState?.({ sessionFile });
    const manager = createManager(store, mock.client, {
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      sessionsRoot: join(dir, "sessions"),
      leafIdleSuspendMs: 60,
      physicalPruneRunner: async () => ({ ok: true, prunedEntries: 1 }),
    });
    try {
      const internal = manager as unknown as {
        adapters: Map<string, { switchSession?: (p: string) => Promise<{ cancelled: boolean }> }>;
        pendingPhysicalPrune: Set<string>;
        physicalPruneInFlight: Map<string, Promise<void>>;
        leafIdleSuspendTimers: Map<string, unknown>;
        maybeRunPhysicalPrune: (name: string) => Promise<void>;
        syncLeafIdleSuspendTimer: (name: string) => void;
      };
      internal.adapters.set("leaf", {
        getState: async () => ({ isStreaming: false, isCompacting: false, messageCount: 1 }),
        switchSession: async () => ({ cancelled: false }),
      } as any);
      store.setWorker("leaf", {
        name: "leaf",
        cwd: dir,
        cliPath: "cli.js",
        profileDir: dir,
        tools: ["read"],
        backend: "pi-rpc",
        profile: "worker",
        status: "idle",
        lifecycle: "active",
        children: [],
        boundAt: 1,
        lastSeen: 1,
        stateUpdatedAt: Date.now(),
        sessionFile,
      });
      const notify = () => (manager as unknown as { notifyUiChange: (immediate?: boolean) => void }).notifyUiChange(true);
      internal.pendingPhysicalPrune.add("leaf");
      notify();
      assert.equal(manager.hasNonIdleOnlineWorkers(), true, "pendingPhysicalPrune must count as non-complete-idle");

      await internal.maybeRunPhysicalPrune("leaf");
      assert.equal(internal.physicalPruneInFlight.size, 0, "in-flight prune set must be cleared");
      assert.equal(internal.pendingPhysicalPrune.has("leaf"), false, "pending prune must be cleared");
      assert.equal(manager.hasNonIdleOnlineWorkers(), false);
      assert.equal(
        internal.leafIdleSuspendTimers.has("leaf"),
        true,
        "leafIdleSuspendTimers must be armed after physicalPruneInFlight.delete",
      );
    } finally {
      manager.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1034-B7: subscribeOnlineActivityChanged has no pending-notice listener leak and registry dispose is idempotent", () => {
  resetBridgeSpiRegistry();
  try {
    const registry = getBridgeSpiRegistry();
    const before = (registry as unknown as { pendingNoticeListeners: Set<unknown> }).pendingNoticeListeners.size;
    const unsub = registry.subscribeOnlineActivityChanged(() => {});
    assert.equal(
      (registry as unknown as { pendingNoticeListeners: Set<unknown> }).pendingNoticeListeners.size,
      before,
      "activity subscription must not attach anonymous pending-notice listeners",
    );
    assert.equal(
      (registry as unknown as { onlineActivityListeners: Set<unknown> }).onlineActivityListeners.size,
      1,
    );
    unsub();
    assert.equal(
      (registry as unknown as { onlineActivityListeners: Set<unknown> }).onlineActivityListeners.size,
      0,
      "unsubscribe must clear onlineActivityListeners",
    );

    const g = globalThis as Record<symbol, unknown>;
    let disposeCalls = 0;
    const foreign = {
      registerBridgeHost() {},
      registerPolicy() {},
      dispose() {
        disposeCalls++;
      },
    };
    g[BRIDGE_SPI_SYMBOL] = foreign;
    const first = getBridgeSpiRegistry();
    const second = getBridgeSpiRegistry();
    assert.equal(first, second);
    assert.equal(typeof (foreign as Record<string, unknown>).hasNonIdleOnlineWorkers, "function");
    const wrappedDispose = (foreign as Record<string, unknown>).dispose as () => void;
    wrappedDispose();
    wrappedDispose();
    assert.equal(disposeCalls, 1, "foreign dispose must be wrapped once and idempotent");
  } finally {
    resetBridgeSpiRegistry();
  }
});
