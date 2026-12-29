import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { ModelMixerOverlay, type ModelMixerData } from "../src/model-mixer-overlay.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import { SchedulePolicyOverlay, type SchedulePolicyData } from "../src/schedule-policy-overlay.ts";
import { createDelegationLiveWidget, type DelegationPanelData, type WorkerPanelEntry } from "../src/tui-panel.ts";
import { getMessages } from "../src/i18n/index.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  SYNTHETIC_MODEL_CATALOG,
  waitForMicrotasks,
} from "./helpers.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
const waitTick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeTui(rows = 40): TUI {
  return { requestRender: () => {}, terminal: { rows, columns: 120 } } as unknown as TUI;
}

function makePriority(now: () => number): ModelPriorityManager {
  return new ModelPriorityManager({
    profileChains: {
      orchestrator: ["synth/alpha-pro", "synth/beta-standard"],
      worker: ["synth/alpha-pro", "synth/beta-standard", "synth/gamma-fast"],
    },
    normalizeModelId: (m) => m?.trim(),
    cooldownMs: 8 * 60_000,
    now,
  });
}

function makeManager(now: () => number) {
  const priority = makePriority(now);
  const { store, appended, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority: priority,
    createClient: () =>
      createMockRpcClient({ availableModels: [...SYNTHETIC_MODEL_CATALOG] }).client,
  });
  manager.applyPolicy(createSyntheticModePolicy({ modelStrategy: priority }));
  return { manager, store, priority, appended, context };
}

describe("M10.15 U3-A P0-1: direct WorkerManager pin:true persistence without model", () => {
  it("persists pinnedModel on pi-rpc, clears cooldown fallback marker, and blocks automatic recovery", async () => {
    let clock = 1_700_000_000_000;
    const { manager, store, priority } = makeManager(() => clock);

    await manager.bind({ name: "w-pin", cwd: "D:/tmp", profile: "orchestrator" });
    assert.equal(store.getWorker("w-pin")?.model, "synth/alpha-pro");

    // Trigger an unpinned temporary fallback with cooldown.
    await manager.setWorkerModel("w-pin", {
      model: "synth/beta-standard",
      reason: "temporary cooldown",
      cooldownMinutes: 5,
    });
    assert.equal(store.getWorker("w-pin")?.model, "synth/beta-standard");
    assert.equal(store.getWorker("w-pin")?.pinnedModel, false);
    assert.equal(store.getWorker("w-pin")?.fallbackFrom, "synth/alpha-pro");

    // Alt+P on the mixer sends ONLY { pin: true } (no model) -> must reach computePriorityPatch.
    const pinned = await manager.setWorkerModel("w-pin", { pin: true });
    assert.equal(pinned.pinnedModel, true);
    assert.equal(store.getWorker("w-pin")?.pinnedModel, true);
    assert.equal(store.getWorker("w-pin")?.fallbackFrom, undefined);
    assert.equal(store.getWorker("w-pin")?.model, "synth/beta-standard");

    // Cooldown expires, yet pinnedModel suppresses auto recovery to preferred.
    clock += 6 * 60_000;
    assert.equal(priority.isInCooldown(), false);
    assert.equal(
      priority.shouldRecoverToPreferred({
        name: "w-pin",
        backend: "pi-rpc",
        profile: "orchestrator",
        model: "synth/beta-standard",
        preferredModel: "synth/alpha-pro",
        fallbackFrom: store.getWorker("w-pin")?.fallbackFrom,
        pinnedModel: true,
      }),
      undefined,
    );
    await manager.dispatch({
      taskId: "T-U3A-PIN",
      worker: "w-pin",
      goal: "Verify pinned model never auto-recovers",
      acceptance: ["stays pinned"],
      replyTo: "proxy",
    });
    assert.equal(store.getWorker("w-pin")?.model, "synth/beta-standard");

    // pin:true together with modelPattern still switches model AND pins.
    const switched = await manager.setWorkerModel("w-pin", {
      model: "synth/alpha-pro",
      pin: true,
    });
    assert.equal(switched.model, "synth/alpha-pro");
    assert.equal(store.getWorker("w-pin")?.pinnedModel, true);
    assert.equal(store.getWorker("w-pin")?.model, "synth/alpha-pro");

    // pin:false unblocks automatic recovery.
    await manager.setWorkerModel("w-pin", { pin: false });
    assert.equal(store.getWorker("w-pin")?.pinnedModel, false);
  });

  it("does not write pinnedModel for non-pi-rpc backends", async () => {
    const { manager, store } = makeManager(() => 1_700_000_000_000);
    await manager.bind({ name: "orch-root", cwd: "D:/tmp", profile: "orchestrator" });
    await manager.bind({
      name: "w-ext",
      cwd: "D:/tmp",
      parent: "orch-root",
      profile: "worker",
      backend: "agy-cli",
    });
    const res = await manager.setWorkerModel("w-ext", { pin: true });
    assert.equal(res.pinnedModel, undefined);
    assert.notEqual(store.getWorker("w-ext")?.pinnedModel, true);
  });
});

describe("M10.15 U3-A P0-2 + P2-3: fallback override rehydration and baseline restore", () => {
  it("restores baseline chains on empty override and prioritizes worker overrides in resolveEffectiveChain", () => {
    const priority = makePriority(() => 1_700_000_000_000);
    const baseline = ["synth/alpha-pro", "synth/beta-standard"];
    assert.deepEqual(priority.getPriorityChain("orchestrator"), baseline);

    priority.setProfileFallbackChain("orchestrator", ["synth/gamma-fast"]);
    assert.deepEqual(priority.getPriorityChain("orchestrator"), ["synth/gamma-fast"]);
    priority.setProfileFallbackChain("orchestrator", []);
    assert.deepEqual(priority.getPriorityChain("orchestrator"), baseline);

    priority.setProfileFallbackChain("unknown-profile", ["synth/gamma-fast"]);
    priority.setProfileFallbackChain("unknown-profile", []);
    assert.equal(priority.getProfileFallbackChain("unknown-profile"), undefined);
    assert.deepEqual(priority.getPriorityChain("unknown-profile"), baseline);

    // P2-3: context.workerName overrides the profile chain in recordError resolution.
    priority.setWorkerFallbackOverride("w-chain", ["alt/gamma-free", "synth/beta-standard"]);
    const err = priority.recordError(
      "alt/gamma-free",
      { category: "RATE_LIMIT", retryable: true, message: "HTTP 429" },
      {
        profile: "orchestrator",
        backend: "pi-rpc",
        workerName: "w-chain",
        catalog: [
          { provider: "alt", id: "gamma-free", reasoning: true, contextWindow: 1_000_000 },
          ...SYNTHETIC_MODEL_CATALOG,
        ],
      },
    );
    assert.equal(err.triggered, true);
    assert.equal(err.fallbackModel, "synth/beta-standard");
    priority.clearWorkerFallbackOverride();
    priority.clearProfileFallbackChains();
  });

  it("rehydrates persisted worker/profile overrides across applyPolicy and store.load without cross-branch leakage", () => {
    const clock = () => 1_700_000_000_000;
    const { manager, store, priority, appended } = makeManager(clock);
    // Seed stale overrides on the live strategy; applyPersistedFallbackOverrides must clear them.
    priority.setWorkerFallbackOverride("stale-other-branch", ["synth/gamma-fast"]);
    priority.setProfileFallbackChain("orchestrator", ["synth/gamma-fast"]);

    manager.setWorkerFallbackOverride("w-live", ["synth/beta-standard"]);
    manager.setProfileFallbackChain("orchestrator", ["synth/beta-standard", "synth/alpha-pro"]);
    // setMode() coalesces structural writes inside a 200ms window; flush so the
    // snapshot carries the persisted overrides (mirrors reload/shutdown flush).
    store.flushSync();
    const persisted = appended.map((e) => ({
      type: "custom",
      customType: e.customType,
      data: e.data,
    }));
    assert.ok(persisted.length > 0);

    // 1) applyPolicy() path: fresh strategy instance rehydrates from store.
    const freshPriority = makePriority(clock);
    manager.applyPolicy(createSyntheticModePolicy({ modelStrategy: freshPriority }));
    assert.equal(freshPriority.getWorkerFallbackOverride("stale-other-branch"), undefined);
    assert.deepEqual(freshPriority.getWorkerFallbackOverride("w-live"), ["synth/beta-standard"]);
    assert.deepEqual(freshPriority.getPriorityChain("orchestrator"), ["synth/beta-standard", "synth/alpha-pro"]);

    // 2) store.load(ctx) path: reloaded store + manager.applyPersistedFallbackOverrides().
    const reloaded = createFakeStore(persisted);
    reloaded.store.load(reloaded.context);
    const reloadedPriority = makePriority(clock);
    reloadedPriority.setWorkerFallbackOverride("stale-other-branch", ["synth/gamma-fast"]);
    const reloadedManager = createManager(reloaded.store, createMockRpcClient().client, {
      modelPriority: reloadedPriority,
    });
    reloadedManager.applyPersistedFallbackOverrides();
    assert.equal(reloadedPriority.getWorkerFallbackOverride("stale-other-branch"), undefined);
    assert.deepEqual(reloadedPriority.getWorkerFallbackOverride("w-live"), ["synth/beta-standard"]);
    assert.deepEqual(reloadedPriority.getPriorityChain("orchestrator"), ["synth/beta-standard", "synth/alpha-pro"]);
    assert.equal(store.getMode().workerFallbackOverrides?.["w-live"]?.[0], "synth/beta-standard");
  });
});

describe("M10.15 U3-A P0-3: all-offline Alt+H collapse never locks the tree", () => {
  it("keeps header, hidden count, Alt+H show hint and focusability, then expands again", () => {
    const entries: WorkerPanelEntry[] = [
      {
        binding: {
          name: "w-off-a",
          cwd: "D:/tmp",
          cliPath: "cli.js",
          profileDir: "D:/tmp",
          status: "offline",
          profile: "orchestrator",
          backend: "pi-rpc",
          parent: "root-node",
          depth: 1,
          children: [],
          tools: ["read"],
          model: "synth/alpha-pro",
          thinkingLevel: "high",
          boundAt: 1_700_000_000_000,
          lastSeen: 1_700_000_000_000,
          stateUpdatedAt: 1_700_000_000_000,
        },
        live: { worker: "w-off-a", activity: "idle", lines: [], updatedAt: 1_700_000_000_000 },
      },
      {
        binding: {
          name: "w-off-b",
          cwd: "D:/tmp",
          cliPath: "cli.js",
          profileDir: "D:/tmp",
          status: "offline",
          profile: "orchestrator",
          backend: "pi-rpc",
          parent: "root-node",
          depth: 1,
          children: [],
          tools: ["read"],
          model: "synth/alpha-pro",
          thinkingLevel: "high",
          boundAt: 1_700_000_000_000,
          lastSeen: 1_700_000_000_000,
          stateUpdatedAt: 1_700_000_000_000,
        },
        live: { worker: "w-off-b", activity: "idle", lines: [], updatedAt: 1_700_000_000_000 },
      },
    ];
    const data: DelegationPanelData = {
      summary: {
        enabled: true,
        epoch: 1,
        deleted: false,
        active: 0,
        pendingIdle: 0,
        completeIdle: 0,
        ready: 0,
        offline: 2,
        error: 0,
        totalWorkers: 2,
      },
      workers: entries,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 10,
      rootActor: "root-node",
      activeSessionTarget: "root-node",
    };
    const widget = createDelegationLiveWidget(
      fakeTui(),
      THEME,
      () => data,
      () => () => {},
      { disableSpinner: true },
    );
    try {
      assert.ok(widget.hasActiveNodes());
      widget.handleInput("\u001bh");
      assert.equal(widget.isHidingOfflineSessions(), true);
      assert.ok(widget.hasActiveNodes(), "all-offline collapsed tree must stay focusable");
      assert.equal(widget.focusFirst(), true, "Ctrl+Alt+O must be able to focus collapsed all-offline tree");
      const lines = widget.render(120).map(stripAnsi);
      const text = lines.join("\n");
      assert.ok(text.startsWith("▾ Sessions"), "tree header must remain rendered");
      assert.ok(text.includes(getMessages().tree.offlineHidden(2)), "offline hidden (2) must remain visible");
      assert.ok(text.includes(getMessages().tree.showHint), "Alt+H show hint must remain visible");
      // Header is truncated to the exact terminal width; body rows never exceed it.
      assert.equal(visibleWidth(lines[0]!), 120);
      for (const line of lines) assert.ok(visibleWidth(line) <= 120, `line exceeds width: ${visibleWidth(line)}`);
      // Re-expand with Alt+H.
      widget.handleInput("\u001bh");
      assert.equal(widget.isHidingOfflineSessions(), false);
      assert.ok(widget.render(120).map(stripAnsi).join("\n").includes("w-off-a"));
      assert.ok(widget.render(120).map(stripAnsi).join("\n").includes("w-off-b"));
    } finally {
      widget.dispose();
    }
  });
});

describe("M10.15 U3-A P1-2 + P2-2: SchedulePolicyOverlay tab rollback and tab-key compatibility", () => {
  function makePolicyOverlay(overrides: Partial<ConstructorParameters<typeof SchedulePolicyOverlay>[0]> = {}) {
    const data: SchedulePolicyData = {
      defaultTemplate: "default-policy",
      canWrite: true,
      targets: [
        { id: "w-a", profile: "orch", parent: "root", status: "idle", content: "a-policy" },
        { id: "w-b", profile: "orch", parent: "root", status: "idle", content: "b-policy" },
      ],
    };
    const overlay = new SchedulePolicyOverlay({
      tui: fakeTui(),
      theme: THEME,
      getData: () => data,
      onSaveDefault: () => ({ ok: true, message: "saved" }),
      onSaveWorker: () => ({ ok: true, message: "saved" }),
      onOverwriteWorkers: () => ({ ok: true, message: "saved" }),
      done: () => {},
      ...overrides,
    });
    return { overlay, data };
  }

  it("rolls back original tab lines/cursor/scroll after confirming discard on switchTab", async () => {
    const { overlay } = makePolicyOverlay();
    overlay.focused = true;
    // Make an unsaved draft on the default template tab.
    overlay.handleInput("DRAFT!");
    const draftView = overlay.render(100).map(stripAnsi).join("\n").replace(/▏/g, "");
    assert.ok(draftView.includes("DRAFT!default-policy"));
    // Switch tab via CSI-u tab (P2-2 compatibility) -> dirty opens confirm modal.
    overlay.handleInput("\u001b[9;1u");
    const modal = overlay.render(100).map(stripAnsi).join("\n");
    assert.ok(modal.includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\r");
    await waitTick();
    // Now on w-a; go back via shift+tab (P2-2 compatibility) and verify the discarded draft is gone.
    overlay.handleInput("\u001b[Z");
    const rolledBack = overlay.render(100).map(stripAnsi).join("\n").replace(/▏/g, "");
    assert.equal(rolledBack.includes("DRAFT!"), false, "discarded draft must not resurface on the original tab");
    assert.ok(rolledBack.includes("default-policy"));
    overlay.dispose();
  });

  it("keeps dirty baseline when overwrite partially fails for the current target", async () => {
    const { overlay } = makePolicyOverlay({
      onOverwriteWorkers: (names) => ({
        ok: names.includes("w-a") && !names.includes("w-b"),
        message: "partial failure on w-b",
      }),
    });
    // Switch to w-a.
    overlay.handleInput("\t");
    overlay.handleInput("EDITED:");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().schedulePolicy.unsavedBadge));
    // Ctrl+Shift+S overwrites same-parent siblings [w-a, w-b]; w-b fails -> partial failure.
    overlay.handleInput("\u001b[83;6u");
    overlay.handleInput("\r");
    await waitTick();
    assert.ok(
      overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().schedulePolicy.unsavedBadge),
      "current tab must remain dirty when its target was not confirmed written",
    );
    overlay.dispose();
  });
});

describe("M10.15 U3-A P2-4: read-only mixer warns early in fallback ordering mode", () => {
  it("blocks Enter/Space edits with read-only warning before mutating fallback order", () => {
    const data: ModelMixerData = {
      sessions: [
        { name: "root", profile: "root", backend: "pi-rpc", status: "host_idle", depth: 0, isRoot: true },
        {
          name: "ro-worker",
          profile: "orchestrator",
          backend: "pi-rpc",
          model: "synth/alpha-pro",
          status: "idle",
          depth: 1,
          isRoot: false,
          pinnedModel: false,
        },
      ],
      models: [...SYNTHETIC_MODEL_CATALOG].map((m) => ({ id: `${m.provider}/${m.id}`, provider: m.provider, modelId: m.id })),
      priorityChains: { orchestrator: ["synth/alpha-pro", "synth/beta-standard"] },
      fallbackChains: { orchestrator: ["synth/alpha-pro", "synth/beta-standard"] },
    };
    const overlay = new ModelMixerOverlay({
      tui: fakeTui(),
      theme: THEME,
      getData: () => data,
      apply: async () => ({ ok: true, message: "applied" }),
      canWrite: () => false,
      done: () => {},
    });
    overlay.handleInput("\u001bo");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().mixer.fallbackTitle));
    overlay.handleInput("\r");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().mixer.readOnly));
    overlay.handleInput(" ");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().mixer.readOnly));
    overlay.dispose();
  });
});
