import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildVisibleTreeRows,
  createDelegationLiveWidget,
  type DelegationPanelData,
} from "../src/tui-panel.ts";
import { resetBridgeSpiRegistry, getBridgeSpiRegistry } from "../src/spi.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import type { WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import delegationPolicyExtension from "../src/index.ts";
import { createSyntheticModePolicy } from "./helpers.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
};

const SPINNER_GLYPHS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function fakeTui() {
  let renders = 0;
  return {
    requestRender: () => { renders += 1; },
    get renders() { return renders; },
  };
}

function makePanelData(rootBusy: boolean, workers: DelegationPanelData["workers"] = []): DelegationPanelData {
  return {
    summary: {
      enabled: true,
      epoch: 1,
      active: 0,
      pendingIdle: 0,
      completeIdle: workers.length,
      error: 0,
      totalWorkers: workers.length,
      latestUpdatedAt: Date.now(),
    } as DelegationPanelData["summary"],
    workers,
    expanded: true,
    tailLines: 5,
    rootActor: "dynamic-root",
    rootBusy,
    activeSessionTarget: "dynamic-root",
    suppressed: false,
  };
}

function installLiveChildAdapter(): () => void {
  const original = WorkerManager.prototype.verifyWorkers;
  WorkerManager.prototype.verifyWorkers = function (this: WorkerManager, ...args: any[]) {
    const internals = this as unknown as { adapters: Map<string, WorkerRuntimeAdapter> };
    if (!internals.adapters.has("child-idle")) {
      internals.adapters.set("child-idle", {
        backend: "pi-rpc",
        capabilities: { persistentProcess: true },
        getState: async () => ({ isStreaming: false, isCompacting: false, messageCount: 1 }),
        getStderr: () => "",
        getMessages: async () => [],
        abort: async () => {},
        dispose: async () => {},
      } as unknown as WorkerRuntimeAdapter);
    }
    return original.apply(this, args as never);
  } as typeof WorkerManager.prototype.verifyWorkers;
  return () => {
    WorkerManager.prototype.verifyWorkers = original;
  };
}

function createRecordedPi(rootSessionFile: string, idleValue: () => boolean) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const widgets = new Map<string, any>();
  const notices: string[] = [];
  const branch = [
    {
      id: "structural-1",
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 1, updatedAt: Date.now() },
        workers: {
          "child-idle": {
            name: "child-idle",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            tools: ["read"],
            backend: "pi-rpc",
            profile: "worker",
            status: "idle",
            lifecycle: "active",
            parent: "dynamic-root",
            children: [],
            depth: 1,
            boundAt: 1_000,
            lastSeen: 1_000,
            stateUpdatedAt: 1_000,
          },
        },
        tasks: {},
      },
    },
  ];
  const ctx = {
    hasUI: true,
    mode: "tui",
    isIdle: idleValue,
    ui: {
      theme: THEME,
      notify: (msg: string) => notices.push(msg),
      setStatus: () => {},
      setWidget: (name: string, factory: any) => {
        if (factory) widgets.set(name, factory);
        else widgets.delete(name);
      },
      addAutocompleteProvider: () => {},
      custom: () => {},
    },
    sessionManager: {
      getSessionId: () => "dynamic-root",
      getSessionFile: () => rootSessionFile,
      getBranch: () => branch,
    },
    model: { id: "test/default" },
  } as unknown as ExtensionContext;
  const pi = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand: (name: string, opts: any) => commands.set(name, opts),
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    getActiveTools: () => ["read"],
    setActiveTools: () => {},
    sendUserMessage: () => {},
    sendMessage: () => {},
    appendEntry: () => {},
    events: { emit: () => {} },
  } as unknown as ExtensionAPI;
  return {
    pi,
    ctx,
    commands,
    widgets,
    notices,
    emit: async (event: string, payload: any = {}, eventCtx = ctx) => {
      const result: any[] = [];
      for (const handler of handlers.get(event) ?? []) result.push(await handler(payload, eventCtx));
      return result;
    },
  };
}

describe("M10.1 Track A2: root Actor Row 0 streaming tail-frame fix", () => {
  it("Row 0 falls back to idle with no spinner glyph when no active children remain", () => {
    const idleChild = {
      binding: { name: "child-idle", profile: "worker", backend: "pi-rpc", status: "idle", parent: "dynamic-root", children: [] },
      live: { worker: "child-idle", activity: "done", lines: [], updatedAt: Date.now() },
    } as unknown as DelegationPanelData["workers"][number];
    const { rows } = buildVisibleTreeRows([idleChild], "dynamic-root", { rootBusy: false });
    assert.equal(rows[0]!.name, "dynamic-root");
    assert.equal(rows[0]!.status, "idle");
    assert.equal(rows[0]!.badgeLabel, "idle");

    const tui = fakeTui();
    let busy = true;
    const widget = createDelegationLiveWidget(
      tui as never,
      THEME as never,
      () => makePanelData(busy, [idleChild]),
      () => () => {},
    );
    const busyLines = widget.render(80).join("\n");
    assert.ok(busyLines.includes("streaming"), "busy root renders streaming badge");
    assert.ok(SPINNER_GLYPHS.some((g) => busyLines.includes(g)), "busy root renders spinner glyph");

    // Simulate agent_end: root flips to idle while zero active children => zero-idle timer stopped.
    busy = false;
    widget.invalidate();
    tui.requestRender();
    const idleLines = widget.render(80).join("\n");
    assert.ok(idleLines.includes("idle"), "idle root renders idle badge");
    assert.equal(SPINNER_GLYPHS.some((g) => idleLines.includes(g)), false, "no spinner glyph remains");
    assert.ok(tui.renders >= 1, "tail frame forced a render even with no spinner timer");
    widget.dispose();
  });

  it("syncSpinner forces a tail frame when busy spinner stops", () => {
    const tui = fakeTui();
    let busy = true;
    const listeners = new Set<() => void>();
    const widget = createDelegationLiveWidget(
      tui as never,
      THEME as never,
      () => makePanelData(busy),
      (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    );
    const rendersBefore = tui.renders;
    busy = false;
    for (const listener of listeners) listener();
    assert.ok(tui.renders > rendersBefore, "stopping the spinner triggers a final requestRender");
    const idleLines = widget.render(80).join("\n");
    assert.equal(SPINNER_GLYPHS.some((g) => idleLines.includes(g)), false);
    widget.dispose();
  });

  it("agent_end with ctx.isIdle()===false and zero active children settles Row 0 to idle", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-a2-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    // Host is idle at `/delegation on`, then becomes busy until agent_end's outer finally.
    let hostIdle = true;
    const recorded = createRecordedPi(rootSessionFile, () => hostIdle);
    delegationPolicyExtension(recorded.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
      }),
    );
    const restoreVerify = installLiveChildAdapter();
    try {
      await recorded.emit("session_start", { reason: "start" }, recorded.ctx);
    } finally {
      restoreVerify();
    }
    assert.ok(recorded.commands.get("delegation"), "delegation command registered");
    await recorded.commands.get("delegation")!.handler("on", recorded.ctx);
    const widgetFactory = recorded.widgets.get("delegation");
    assert.ok(widgetFactory, "delegation widget mounted");
    const hostSpi = getBridgeSpiRegistry().getActiveHost();
    assert.ok(hostSpi);
    const tui = fakeTui();
    const widget = widgetFactory(tui, THEME, {});

    // Non-empty tree: root row + live child-idle row.
    assert.ok(widget.render(80).length > 1, "live child keeps Sessions Tree expanded");

    // TUI updateStatus reads isIdle() === false -> streaming rootStreaming authority.
    hostIdle = false;
    await recorded.emit("agent_start", {}, recorded.ctx);
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 1, "root in-flight during agent run");
    const streamingLines = widget.render(80);
    assert.ok(streamingLines.length > 1, "tree remains non-empty during streaming");
    const streaming = streamingLines.join("\n");
    assert.ok(streaming.includes("streaming"), "Row 0 renders streaming badge while agent is running");
    assert.ok(SPINNER_GLYPHS.some((g) => streaming.includes(g)), "spinner glyph rendered on busy Row 0");

    // agent_end fires while host isIdle() is still false.
    await recorded.emit("agent_end", {}, recorded.ctx);
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 0, "agent_end clears rootStreaming despite isIdle()===false");
    const settledLines = widget.render(80);
    assert.ok(settledLines.length > 1, "tree remains non-empty after agent_end");
    const settled = settledLines.join("\n");
    assert.equal(settled.includes("streaming"), false, "Row 0 falls back to idle badge despite isIdle()===false");
    assert.equal(SPINNER_GLYPHS.some((g) => settled.includes(g)), false, "no frozen spinner glyph");

    // Host finally resets isIdle to true; recheck tick must not resurrect streaming.
    hostIdle = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 0);
    const rechecked = widget.render(80).join("\n");
    assert.equal(rechecked.includes("streaming"), false);
    assert.equal(SPINNER_GLYPHS.some((g) => rechecked.includes(g)), false);
    widget.dispose();
  });

  it("abort boundary and /reload initial state both keep Row 0 idle", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-a2-reload-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    let hostIdle = true;
    const recorded = createRecordedPi(rootSessionFile, () => hostIdle);
    delegationPolicyExtension(recorded.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
      }),
    );
    const restoreVerify = installLiveChildAdapter();
    try {
      await recorded.emit("session_start", { reason: "reload" }, recorded.ctx);
    } finally {
      restoreVerify();
    }
    await recorded.commands.get("delegation")!.handler("on", recorded.ctx);
    const widgetFactory = recorded.widgets.get("delegation");
    assert.ok(widgetFactory);
    const hostSpi = getBridgeSpiRegistry().getActiveHost();
    assert.ok(hostSpi);
    const widget = widgetFactory(fakeTui(), THEME, {});
    const initialLines = widget.render(80);
    assert.ok(initialLines.length > 1, "/reload renders non-empty tree with live child");
    const initial = initialLines.join("\n");
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 0, "/reload starts with 0 in-flight");
    assert.equal(initial.includes("streaming"), false, "/reload starts with idle Row 0");
    assert.equal(SPINNER_GLYPHS.some((g) => initial.includes(g)), false);

    // Abort boundary: agent_start -> agent_settled(aborted) with host still busy.
    hostIdle = false;
    await recorded.emit("agent_start", {}, recorded.ctx);
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 1);
    assert.ok(widget.render(80).join("\n").includes("streaming"), "busy root renders streaming before abort");
    await recorded.emit("agent_settled", { aborted: true }, recorded.ctx);
    assert.equal(hostSpi.getPauseState?.().inFlightCount, 0, "abort clears rootStreaming");
    const abortedLines = widget.render(80);
    assert.ok(abortedLines.length > 1, "abort keeps non-empty tree");
    const aborted = abortedLines.join("\n");
    assert.equal(aborted.includes("streaming"), false, "abort settles Row 0 back to idle");
    assert.equal(SPINNER_GLYPHS.some((g) => aborted.includes(g)), false);
    widget.dispose();
  });
});
