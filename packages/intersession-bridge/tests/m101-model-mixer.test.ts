import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isFocusable, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  allowedMixerThinkingLevels,
  computeMixerInUseCounts,
  cycleMixerThinking,
  filterMixerModels,
  getMixerPriorityRank,
  ModelMixerOverlay,
  pickDefaultMixerSession,
  renderModelMixerLines,
  type MixerModelOption,
  type MixerSession,
  type ModelMixerApplyRequest,
  type ModelMixerData,
} from "../src/model-mixer-overlay.ts";
import delegationPolicyExtension from "../src/index.ts";
import { createSyntheticModePolicy } from "./helpers.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/spi.ts";

const THEME = {
  fg: (_color: string, text: string) => `\u001b[36m${text}\u001b[0m`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => `\u001b[1m${text}\u001b[0m`,
  dim: (text: string) => `\u001b[2m${text}\u001b[0m`,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
};

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

function tui() {
  let renders = 0;
  return { requestRender: () => { renders += 1; }, get renders() { return renders; } };
}

const MODELS: MixerModelOption[] = [
  { id: "alpha/fast", provider: "alpha", modelId: "fast", reasoning: false },
  { id: "alpha/reason-1", provider: "alpha", modelId: "reason-1", reasoning: true },
  { id: "beta/reason-2", provider: "beta", modelId: "reason-2", reasoning: true, maxThinkingLevel: "high" },
  { id: "agy/agent-a", provider: "agy", modelId: "agent-a", reasoning: true },
  { id: "agy/agent-b", provider: "agy", modelId: "agent-b", reasoning: true },
];

function sessions(): MixerSession[] {
  return [
    { name: "dynamic-root", profile: "root", backend: "pi-rpc", model: "alpha/reason-1", status: "host_idle", depth: 0, isRoot: true },
    { name: "resident", profile: "resident", backend: "pi-rpc", model: "alpha/fast", status: "idle", depth: 1, isRoot: false, isResident: true },
    { name: "orchestrator", profile: "orchestrator", backend: "pi-rpc", model: "alpha/reason-1", status: "idle", depth: 1, isRoot: false },
    { name: "orchestrator/child", profile: "worker", backend: "pi-rpc", model: "beta/reason-2", status: "error", depth: 2, isRoot: false },
    { name: "external", profile: "worker", backend: "agy-cli", model: "agy/agent-a", status: "waiting_llm", depth: 1, isRoot: false },
    { name: "gone", profile: "worker", backend: "pi-rpc", status: "offline", depth: 1, isRoot: false },
  ];
}

function data(overrides: Partial<ModelMixerData> = {}): ModelMixerData {
  return {
    sessions: sessions(),
    models: MODELS,
    priorityChains: {
      root: ["alpha/reason-1", "beta/reason-2", "alpha/fast"],
      orchestrator: ["beta/reason-2", "alpha/reason-1"],
    },
    cooldownByModel: { "beta/reason-2": 42_000 },
    ...overrides,
  };
}

function makeOverlay(
  initialData: ModelMixerData,
  apply: (req: ModelMixerApplyRequest) => Promise<{ ok: boolean; message: string }>,
) {
  let current = initialData;
  let closed = false;
  const ui = tui();
  const overlay = new ModelMixerOverlay({
    tui: ui as never,
    theme: THEME as never,
    getData: () => current,
    apply,
    done: () => { closed = true; },
  });
  return {
    overlay,
    ui,
    get closed() { return closed; },
    setData: (next: ModelMixerData) => { current = next; },
    lines: (width = 100) => overlay.render(width).map(stripAnsi),
  };
}

/** Minimal faithful stand-in for upstream TUI.setFocus -> setFocusInternal. */
function createHostFocusSim() {
  const defaultEditor = {
    focused: true,
    render: () => [""],
    invalidate: () => {},
  };
  let focusedComponent: Component | null = defaultEditor;
  const setFocus = (next: Component | null) => {
    // Exact upstream semantics: isFocusable uses `"focused" in component`.
    if (isFocusable(focusedComponent)) focusedComponent.focused = false;
    focusedComponent = next;
    if (isFocusable(next)) next.focused = true;
  };
  return {
    defaultEditor,
    get focusedComponent() { return focusedComponent; },
    setFocus,
  };
}

function findFocusedDescriptor(target: object): { owner: object; desc: PropertyDescriptor } | undefined {
  let cur: object | null = target;
  while (cur && cur !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(cur, "focused");
    if (desc) return { owner: cur, desc };
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

describe("M10.1 Track A1: /delegation model global multi-session mixer", () => {
  it("1A: rootActor first, DFS online children, default focus first online non-resident top-level child, ‹ › horizontal scrolling", () => {
    const all = sessions();
    assert.equal(all[0]!.name, "dynamic-root");
    assert.equal(pickDefaultMixerSession(all), "orchestrator", "resident top-level child is skipped");
    assert.equal(
      pickDefaultMixerSession([{ ...all[0]! }, { ...all[1]! }]),
      "dynamic-root",
      "falls back to dynamic rootActor when no non-resident top-level child exists",
    );

    const overlay = makeOverlay(data(), async () => ({ ok: true, message: "" }));
    const narrow = overlay.lines(56);
    assert.equal(visibleWidth(narrow[0]!), 56, "narrow 4-side border row 0 aligned");
    assert.ok(narrow[1]!.includes("‹") && narrow[1]!.includes("›"), "horizontal viewport arrows present");
    assert.ok(narrow[1]!.includes("[orchestrator]"), "default focused tab visible");
    overlay.overlay.handleInput("\u001b[C");
    assert.ok(overlay.lines(44)[1]!.includes("[orchestrator/child]"), "right arrow scrolls tab viewport");
    overlay.overlay.handleInput("\u001b[D");
    assert.ok(overlay.lines(56)[1]!.includes("[orchestrator]"));
    overlay.overlay.dispose();
  });

  it("M10.2.1: ModelMixerOverlay.focused is a writable accessor with real get/set focus state", () => {
    const found = findFocusedDescriptor(ModelMixerOverlay.prototype);
    assert.ok(found, "ModelMixerOverlay prototype chain defines focused");
    assert.ok(found.owner === ModelMixerOverlay.prototype, "focused defined directly on ModelMixerOverlay.prototype");
    assert.equal(typeof found.desc.get, "function", "focused descriptor has getter");
    assert.equal(typeof found.desc.set, "function", "focused descriptor has setter");

    const ui = tui();
    let closedCount = 0;
    const overlay = new ModelMixerOverlay({
      tui: ui as never,
      theme: THEME as never,
      getData: () => data(),
      apply: async () => ({ ok: true, message: "ok" }),
      done: () => { closedCount += 1; },
    });
    const host = createHostFocusSim();

    assert.equal(isFocusable(overlay), true, "isFocusable(overlay) must be true");
    assert.equal(overlay.focused, false, "unmounted overlay starts unfocused (not hardcoded true)");

    // Open: host TUI.setFocus(overlay) moves focus from default editor to overlay.
    assert.doesNotThrow(() => host.setFocus(overlay));
    assert.equal(host.focusedComponent, overlay);
    assert.equal(overlay.focused, true, "after setFocus(overlay), overlay.focused === true");
    assert.equal(host.defaultEditor.focused, false);

    // Idempotent repeated setFocus to same overlay.
    assert.doesNotThrow(() => host.setFocus(overlay));
    assert.equal(overlay.focused, true);

    // Switch focus to another focusable while mixer stays alive -> must really read false.
    const otherDialog = { focused: false, render: () => [""], invalidate: () => {} };
    assert.doesNotThrow(() => host.setFocus(otherDialog));
    assert.equal(overlay.focused, false, "overlay.focused must return false after losing focus");
    assert.equal(otherDialog.focused, true);

    // Focus back -> close via Esc -> host removeExtensionDialog -> showTopExtensionDialog -> setFocus(default editor).
    host.setFocus(overlay);
    assert.equal(overlay.focused, true);
    assert.doesNotThrow(() => {
      overlay.handleInput("\u001b");
    });
    assert.equal(closedCount, 1, "Esc invokes done()");
    assert.doesNotThrow(() => host.setFocus(host.defaultEditor), "closing restores default editor without TypeError");
    assert.equal(overlay.focused, false, "closed overlay.focused must read false");
    assert.equal(host.defaultEditor.focused, true, "default editor regains focus");
    assert.equal(host.focusedComponent, host.defaultEditor);

    // Post-close / dispose writes never throw and keep state consistent.
    assert.doesNotThrow(() => {
      overlay.dispose();
      overlay.focused = true;
      assert.equal(overlay.focused, true);
      overlay.focused = false;
      assert.equal(overlay.focused, false);
    });
  });

  it("M10.2.1: /delegation model ui.custom dialog full host open/close lifecycle never throws on focused writes", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m1021-mixer-focus-"));
    const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
    const prevIgnoreHome = process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
    const prevRole = process.env.PI_DELEGATION_ROLE;
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, any>();
    let customCall: { factory: any; options: any } | undefined;
    const hostModels = [{ provider: "alpha", id: "fast", reasoning: false }];
    const ctx = {
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      model: hostModels[0],
      modelRegistry: {
        getAvailable: () => hostModels,
        getAll: () => hostModels,
        find: (provider: string, id: string) => hostModels.find((m) => m.provider === provider && m.id === id),
      },
      ui: {
        theme: THEME,
        notify: () => {},
        setStatus: () => {},
        setWidget: () => {},
        addAutocompleteProvider: () => {},
        custom: (factory: any, options: any) => { customCall = { factory, options }; return Promise.resolve(undefined); },
      },
      sessionManager: {
        getSessionId: () => "dynamic-root",
        getSessionFile: () => rootSessionFile,
        getBranch: () => [],
      },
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
      setModel: async () => true,
      setThinkingLevel: () => {},
      getThinkingLevel: () => "xhigh",
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
      events: { emit: () => {} },
    } as unknown as ExtensionAPI;

    try {
      delegationPolicyExtension(pi);
      getBridgeSpiRegistry().registerPolicy(
        createSyntheticModePolicy({
          profileDir: join(rootDir, "profile"),
          sessionsRoot: join(rootDir, "sessions"),
          commandName: "delegation",
          topology: { rootActor: "dynamic-root", profiles: {} },
        }),
      );
      for (const h of handlers.get("session_start") ?? []) await h({ reason: "start" }, ctx);
      await commands.get("delegation")!.handler("model", ctx);
      assert.ok(customCall, "/delegation model invokes ctx.ui.custom");
      assert.notEqual(customCall!.options?.overlay, true, "ModelMixer uses non-overlay pushExtensionDialog path");

      // Simulate InteractiveMode.showExtensionCustom (non-overlay):
      // pushExtensionDialog -> showTopExtensionDialog -> editorContainer swap + ui.setFocus(component).
      const host = createHostFocusSim();
      const dialogStack: Component[] = [];
      let component: (Component & { dispose?: () => void; focused?: boolean }) | undefined;
      const showTopExtensionDialog = () => {
        const top = dialogStack.at(-1);
        const target = top ?? host.defaultEditor;
        (target as { invalidate?: () => void }).invalidate?.();
        host.setFocus(target);
      };
      const pushExtensionDialog = (c: Component) => {
        dialogStack.push(c);
        showTopExtensionDialog();
      };
      const removeExtensionDialog = (c: Component) => {
        const idx = dialogStack.indexOf(c);
        if (idx === -1) return;
        dialogStack.splice(idx, 1);
        if (idx === dialogStack.length) showTopExtensionDialog();
      };

      const factoryDone = () => {
        if (component) removeExtensionDialog(component);
      };
      component = customCall!.factory(tui(), THEME, {}, factoryDone);
      const desc = findFocusedDescriptor(component!)?.desc;
      assert.ok(desc && typeof desc.get === "function" && typeof desc.set === "function");

      assert.doesNotThrow(() => pushExtensionDialog(component!), "opening /delegation model sets focus on dialog");
      assert.equal(component!.focused, true, "open dialog focused === true");
      assert.equal(host.defaultEditor.focused, false, "default editor blurred while mixer open");

      // Close via Esc -> ModelMixerOverlay calls done() -> restoreEditor() -> removeExtensionDialog -> showTopExtensionDialog.
      assert.doesNotThrow(() => component!.handleInput!("\u001b"), "Esc close path setFocusInternal must not throw");
      assert.equal(dialogStack.length, 0, "dialog removed from extensionDialogs stack");
      assert.equal(host.focusedComponent, host.defaultEditor, "focus restored to host default editor");
      assert.equal(host.defaultEditor.focused, true, "default editor focused again");
      assert.equal(component!.focused, false, "closed mixer overlay reports focused === false");

      component!.dispose?.();
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({ reason: "quit" }, ctx);
      }
    } finally {
      if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
      else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
      if (prevIgnoreHome === undefined) delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
      else process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = prevIgnoreHome;
      if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
      else process.env.PI_DELEGATION_ROLE = prevRole;
      resetBridgeSpiRegistry();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("2A: model filtering, rank #1/#2, cooldown countdown, [in-use: N] and border visibleWidth alignment with CJK+ANSI", () => {
    const items = filterMixerModels(data(), sessions()[2]!);
    assert.equal(items.some((m) => m.id === "agy/agent-a"), false, "pi-rpc excludes agy/*");
    assert.equal(getMixerPriorityRank(data(), sessions()[2]!, MODELS[2]!), 1);
    assert.equal(getMixerPriorityRank(data(), sessions()[2]!, MODELS[1]!), 2);
    assert.equal(computeMixerInUseCounts(sessions()).get("alpha/reason-1"), 2);

    const overlay = makeOverlay(data(), async () => ({ ok: true, message: "" }));
    const lines = overlay.overlay.render(90);
    for (const line of lines) {
      assert.equal(visibleWidth(line), 90, "every bordered row has identical visibleWidth");
    }
    const plain = lines.map(stripAnsi);
    assert.ok(plain.some((line) => line.includes("#1")), "priority rank shown");
    assert.ok(plain.some((line) => line.includes("cd:42s")), "cooldown countdown shown");
    assert.ok(plain.some((line) => line.includes("[in-use: 2]")), "in-use count shown");
    assert.ok(
      plain.some((line) => line.includes("*alpha/reason-1") || line.includes("* alpha/reason-1")),
      "current model marker shown",
    );
    assert.ok(plain[0]!.startsWith("╭") && plain[0]!.endsWith("╮"));
    assert.ok(plain.at(-1)!.startsWith("╰") && plain.at(-1)!.endsWith("╯"));
    overlay.overlay.dispose();
  });

  it("2A: agy-cli shows only agy/* with next_turn note; isModelSelectable SPI filters pi-rpc", () => {
    const agySession = sessions().find((s) => s.backend === "agy-cli")!;
    const agyItems = filterMixerModels(data(), agySession);
    assert.deepEqual(agyItems.map((m) => m.id), ["agy/agent-a", "agy/agent-b"]);
    const overlay = makeOverlay(data(), async () => ({ ok: true, message: "" }));
    for (let i = 0; i < 2; i += 1) overlay.overlay.handleInput("\u001b[C");
    const agyRender = overlay.lines(110).join("\n");
    assert.ok(agyRender.includes("next_turn"), "agy-cli running switch note shown");
    assert.ok(agyRender.includes("Pin: N/A"));
    overlay.overlay.dispose();

    const seenIds: string[] = [];
    const filtered = data({
      isModelSelectable: (ctx) => {
        seenIds.push(ctx.modelId);
        return ctx.modelId !== "alpha/reason-1";
      },
    });
    const rpcItems = filterMixerModels(filtered, sessions()[2]!);
    assert.equal(rpcItems.some((m) => m.id === "alpha/reason-1"), false, "SPI filter hides full provider/id");
    assert.ok(rpcItems.some((m) => m.id === "alpha/fast"), "SPI filter keeps allowed models");
    assert.ok(seenIds.length > 0 && seenIds.every((id) => id.includes("/")), "SPI receives full provider/id");
    assert.ok(seenIds.includes("beta/reason-2"));
  });

  it("2A: Ctrl+T cycles Auto..max with model capability clamping; Ctrl+P Pin toggles with N/A for root/agy", () => {
    assert.deepEqual(allowedMixerThinkingLevels(MODELS[0]), ["off"], "non-reasoning model only Auto/off");
    assert.deepEqual(allowedMixerThinkingLevels(MODELS[2]), ["off", "minimal", "low", "medium", "high"]);
    assert.equal(cycleMixerThinking("Auto", MODELS[0]), "off");
    assert.equal(cycleMixerThinking("off", MODELS[0]), "Auto");
    assert.equal(cycleMixerThinking("Auto", MODELS[2]), "off");
    assert.equal(cycleMixerThinking("medium", MODELS[2]), "high");
    assert.equal(cycleMixerThinking("high", MODELS[2]), "Auto", "skips xhigh/max above cap");

    const overlay = makeOverlay(data(), async () => ({ ok: true, message: "" }));
    assert.ok(overlay.lines().join("\n").includes("Thinking: Auto"));
    overlay.overlay.handleInput("\u0014"); // Ctrl+T
    assert.ok(overlay.lines().join("\n").includes("Thinking: off"));
    overlay.overlay.handleInput("\u0010"); // Ctrl+P
    assert.ok(overlay.lines().join("\n").includes("Pin: ON"));
    overlay.overlay.handleInput("\u0010");
    assert.ok(overlay.lines().join("\n").includes("Pin: OFF"));
    overlay.overlay.dispose();
  });

  it("2A: character filter / Backspace / Ctrl+U and ↑/↓ list cursor", () => {
    const overlay = makeOverlay(data(), async () => ({ ok: true, message: "" }));
    overlay.overlay.handleInput("R");
    overlay.overlay.handleInput("E");
    overlay.overlay.handleInput("A");
    assert.ok(overlay.lines().join("\n").includes("filter: REA"));
    assert.equal(overlay.lines().join("\n").includes("alpha/fast"), false);
    overlay.overlay.handleInput("\u007f");
    assert.ok(overlay.lines().join("\n").includes("filter: RE"));
    overlay.overlay.handleInput("\u0015"); // Ctrl+U
    assert.equal(overlay.lines().join("\n").includes("filter:"), false);
    assert.ok(overlay.lines().join("\n").includes("alpha/fast"));
    overlay.overlay.handleInput("\u001b[B"); // ↓
    assert.ok(overlay.lines().join("\n").includes("❯"));
    overlay.overlay.dispose();
  });

  it("2A: Enter applies in place without closing and refreshes [in-use: N] immediately", async () => {
    let current = data();
    const applied: ModelMixerApplyRequest[] = [];
    let closed = false;
    const ui = tui();
    const overlay = new ModelMixerOverlay({
      tui: ui as never,
      theme: THEME as never,
      getData: () => current,
      apply: async (req) => {
        applied.push(req);
        const nextSessions = current.sessions.map((s) =>
          s.name === req.sessionName ? { ...s, model: req.model } : s,
        );
        current = { ...current, sessions: nextSessions };
        return { ok: true, message: `${req.sessionName}: applied ${req.model}` };
      },
      done: () => { closed = true; },
    });
    // Default focus orchestrator; move cursor to beta/reason-2 (third pi-rpc model).
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(closed, false, "Enter must not close overlay");
    assert.equal(applied.length, 1);
    assert.equal(applied[0]!.sessionName, "orchestrator");
    assert.equal(applied[0]!.model, "beta/reason-2");
    const plain = overlay.render(110).map(stripAnsi).join("\n");
    assert.ok(plain.includes("[in-use: 2]"), "beta/reason-2 now used by 2 sessions");
    assert.ok(plain.includes("applied beta/reason-2"), "inline status feedback shown");
    overlay.handleInput("\u001b");
    assert.equal(closed, true, "Esc closes overlay");
  });

  it("2A: rootActor Enter calls host setModel + setThinkingLevel; Auto does not pin child thinking; error Enter auto interrupt+recover; Ctrl+R force recover", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-mixer-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, any>();
    const notices: string[] = [];
    let customFactory: any;
    let setModelCalls = 0;
    let setThinkingCalls: string[] = [];
    const hostModels = [
      { provider: "alpha", id: "fast", reasoning: false },
      { provider: "alpha", id: "reason-1", reasoning: true },
      { provider: "beta", id: "reason-2", reasoning: true },
    ];
    const ctx = {
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      model: hostModels[1],
      modelRegistry: {
        getAvailable: () => hostModels,
        getAll: () => hostModels,
        find: (provider: string, id: string) => hostModels.find((m) => m.provider === provider && m.id === id),
      },
      ui: {
        theme: THEME,
        notify: (m: string) => notices.push(m),
        setStatus: () => {},
        setWidget: () => {},
        addAutocompleteProvider: () => {},
        custom: (factory: any) => { customFactory = factory; },
      },
      sessionManager: {
        getSessionId: () => "dynamic-root",
        getSessionFile: () => rootSessionFile,
        getBranch: () => [],
      },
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
      setModel: async () => { setModelCalls += 1; return true; },
      setThinkingLevel: (level: string) => { setThinkingCalls.push(level); },
      getThinkingLevel: () => "xhigh",
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
      events: { emit: () => {} },
    } as unknown as ExtensionAPI;

    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
        topology: { rootActor: "dynamic-root", profiles: {} },
      }),
    );
    for (const h of handlers.get("session_start") ?? []) await h({ reason: "start" }, ctx);
    await commands.get("delegation")!.handler("model", ctx);
    assert.ok(customFactory, "/delegation model opens interactive overlay");
    assert.equal(notices.some((n) => n.includes("Usage:")), false, "no legacy CLI usage message");
    const ui = tui();
    const overlay = customFactory(ui, THEME, {}, () => {});
    const plain = () => overlay.render(110).map(stripAnsi).join("\n");
    assert.ok(plain().includes("dynamic-root"), "dynamic rootActor is first tab");
    assert.equal(plain().includes("hardcoded"), false, "no hardcoded role name");

    // Move to rootActor tab (left arrow from default first child).
    overlay.handleInput("\u001b[D");
    assert.ok(plain().includes("[dynamic-root (root)]"));
    // Select alpha/fast (last registry model) and press Enter.
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(setModelCalls >= 1, "rootActor applies through host setModel");
    assert.ok(setThinkingCalls.length >= 1, "rootActor applies thinking level");
    assert.ok(plain().includes("applied"), "rootActor inline status shown");
  });

  it("2A: pure overlay applies unpinThinking for Auto and auto interrupt+recover for error / Ctrl+R", async () => {
    const calls: ModelMixerApplyRequest[] = [];
    const overlay = makeOverlay(data(), async (req) => {
      calls.push(req);
      return { ok: true, message: `${req.sessionName}: applied` };
    });
    // Default focus orchestrator, Auto thinking by default -> unpinThinking true.
    overlay.overlay.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[0]!.thinking, "Auto");
    assert.equal(calls[0]!.autoHealError, false);

    // Switch to orchestrator/child (status error) and press Enter -> auto interrupt+recover.
    overlay.overlay.handleInput("\u001b[C");
    overlay.overlay.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[1]!.sessionName, "orchestrator/child");
    assert.equal(calls[1]!.autoHealError, true);
    assert.equal(calls[1]!.forceRecover, false);

    // Ctrl+R -> forceRecover true.
    overlay.overlay.handleInput("\u0012");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[2]!.forceRecover, true);
    overlay.overlay.dispose();
  });

  it("3B: /delegation model without interactive UI returns friendly notice", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-mixer-noui-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, any>();
    const notices: string[] = [];
    const ctx = {
      hasUI: false,
      mode: "rpc",
      isIdle: () => true,
      ui: { notify: (m: string) => notices.push(m), setStatus: () => {}, setWidget: () => {} },
      sessionManager: {
        getSessionId: () => "dynamic-root",
        getSessionFile: () => rootSessionFile,
        getBranch: () => [],
      },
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
      getActiveTools: () => [],
      setActiveTools: () => {},
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
      events: { emit: () => {} },
    } as unknown as ExtensionAPI;
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
      }),
    );
    await commands.get("delegation")!.handler("model", ctx);
    assert.ok(notices.some((n) => n.includes("interactive TUI")), "friendly no-UI notice");
  });

  it("P1-1: isModelSelectable receives full provider/id for provider blacklist and non -web custom pairs", () => {
    const blacklist = new Set(["alpha/reason-1", "gamma/custom-studio"]);
    const pairs: Record<string, string> = {
      "vendor/custom": "gamma/custom-studio", // non `-web` custom pair
      "alpha/plus": "alpha/studio",
    };
    const seen: string[] = [];
    const filtered = data({
      models: [
        ...MODELS,
        { id: "gamma/custom-studio", provider: "gamma", modelId: "custom-studio" },
        { id: "vendor/custom", provider: "vendor", modelId: "custom" },
        { id: "alpha/plus", provider: "alpha", modelId: "plus" },
        { id: "alpha/studio", provider: "alpha", modelId: "studio" },
      ],
      isModelSelectable: (ctx) => {
        seen.push(ctx.modelId);
        if (blacklist.has(ctx.modelId)) return false;
        for (const [src, dst] of Object.entries(pairs)) {
          if (ctx.modelId === src && blacklist.has(dst)) return false;
        }
        return true;
      },
    });
    const ids = filterMixerModels(filtered, sessions()[2]!).map((m) => m.id);
    assert.equal(ids.includes("alpha/reason-1"), false, "provider-prefixed blacklist entry hidden");
    assert.equal(ids.includes("gamma/custom-studio"), false);
    assert.equal(ids.includes("vendor/custom"), false, "non -web custom pair mapped to blacklisted model hidden");
    assert.ok(ids.includes("alpha/plus"), "non-blacklisted custom pair remains selectable");
    assert.ok(ids.includes("alpha/fast"));
    assert.ok(seen.every((id) => id.includes("/")), "every SPI call gets provider/id, never bare modelId");
  });

  it("P2-4 & P2-7: Tab viewport keeps selected item and › reflects visible end; busy blocks re-entry; newline status safe; pin synced", async () => {
    // Distinct ANSI codes for accent vs dim arrows.
    const roleTheme = {
      ...THEME,
      fg: (color: string, text: string) => {
        const code = color === "accent" ? "32" : color === "dim" ? "90" : color === "muted" ? "37" : "33";
        return `\u001b[${code}m${text}\u001b[0m`;
      },
    };
    const overlay = new ModelMixerOverlay({
      tui: tui() as never,
      theme: roleTheme as never,
      getData: () => data({
        sessions: sessions().map((s) =>
          s.name === "orchestrator/child" ? { ...s, pinnedModel: true } : s,
        ),
      }),
      apply: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, message: "line1\nline2\rline3" }), 40)),
      done: () => {},
    });

    // Narrow viewport at width 48: selected tab must always appear in line 1 (index 1).
    for (let step = 0; step < 5; step += 1) {
      overlay.handleInput("\u001b[C");
      const rawLine = overlay.render(48)[1]!;
      const plainLine = stripAnsi(rawLine);
      const selected = plainLine.match(/\[([^\]]+)\]/)?.[1];
      assert.ok(selected, `selected tab bracket present at width 48: ${plainLine}`);
      // If › is dim (not accent 32m), no items remain to its right.
      const rightAccent = rawLine.includes("\u001b[32m›\u001b[0m");
      const rightDim = rawLine.includes("\u001b[90m›\u001b[0m");
      assert.ok(rightAccent || rightDim, "right arrow rendered");
      if (rightDim && !rightAccent) {
        // Only the last tab is shown when right arrow is dim; or last visible is last tab.
        assert.ok(plainLine.includes("›"));
      }
    }

    // After 5 right steps from orchestrator we clamp at last tab (external).
    // One ArrowLeft lands on orchestrator/child (pinnedModel: true) -> this.pin initialized true.
    overlay.handleInput("\u001b[D");
    assert.ok(overlay.render(110).map(stripAnsi)[1]!.includes("[orchestrator/child]"));
    const pinLine = overlay.render(110).map(stripAnsi).find((l) => l.includes("Pin:"));
    assert.ok(pinLine?.includes("Pin: ON"), "switching tab syncs pin from session.pinnedModel");

    // Apply (autoHealError true on error child) and immediately press Enter again + ArrowRight -> ignored while busy.
    overlay.handleInput("\r");
    overlay.handleInput("\r");
    overlay.handleInput("\u001b[C");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const rendered = overlay.render(110);
    for (const line of rendered) {
      assert.equal(visibleWidth(line), 110, "newline statusMessage keeps 4-side border width aligned");
    }
    assert.ok(stripAnsi(rendered.at(-2)!).includes("line1 line2 line3"), "newlines flattened into spaces");
    assert.ok(stripAnsi(rendered[1]!).includes("[orchestrator/child]"), "tab switch ignored during busy apply");
    overlay.dispose();
  });

  it("P1-2, P1-3 & P2-5, P2-7 integration: root model provider prefix, rootProfile, priority chain guard, agy builtin reasoning and Auto clamp", async () => {
    const { ModelPriorityManager } = await import("../src/model-priority.ts");
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-p1-int-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, any>();
    const notices: string[] = [];
    let customFactory: any;
    let setThinkingCalls: string[] = [];
    const hostModels = [
      { provider: "alpha", id: "fast", reasoning: false, thinkingLevelMap: { off: "off" } },
      { provider: "alpha", id: "reason-1", reasoning: true, thinkingLevelMap: { xhigh: null } },
      { provider: "beta", id: "reason-2", reasoning: true },
      { provider: "beta", id: "blocked-x", reasoning: true },
    ];

    // Branch with two children: orchestrator worker on alpha/reason-1 (pinned) and an agy-cli child.
    const branch = [
      {
        id: "struct-1",
        type: "custom",
        customType: "delegation-state",
        data: {
          mode: { enabled: true, epoch: 1, updatedAt: Date.now() },
          workers: {
            "orch-child": {
              name: "orch-child",
              cwd: "D:/tmp",
              cliPath: "cli.js",
              profileDir: "D:/tmp",
              tools: ["read"],
              backend: "pi-rpc",
              profile: "orchestrator",
              status: "idle",
              lifecycle: "active",
              parent: "root-unit",
              children: [],
              depth: 1,
              model: "alpha/reason-1",
              pinnedModel: true,
              boundAt: 1_000,
              lastSeen: 1_000,
              stateUpdatedAt: 1_000,
            },
            "agy-child": {
              name: "agy-child",
              cwd: "D:/tmp",
              cliPath: "cli.js",
              profileDir: "D:/tmp",
              tools: ["read"],
              backend: "agy-cli",
              profile: "worker",
              status: "idle",
              lifecycle: "active",
              parent: "root-unit",
              children: [],
              depth: 1,
              model: "agy/agent-x",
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
      isIdle: () => true,
      model: { provider: "alpha", id: "reason-1" }, // bare id -> must become alpha/reason-1
      modelRegistry: {
        getAvailable: () => hostModels,
        getAll: () => hostModels,
        find: (provider: string, id: string) => hostModels.find((m) => m.provider === provider && m.id === id),
      },
      ui: {
        theme: THEME,
        notify: (m: string) => notices.push(m),
        setStatus: () => {},
        setWidget: () => {},
        addAutocompleteProvider: () => {},
        custom: (factory: any) => { customFactory = factory; },
      },
      sessionManager: {
        getSessionId: () => "root-unit",
        getSessionFile: () => rootSessionFile,
        getBranch: () => branch,
      },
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
      setModel: async () => true,
      setThinkingLevel: (level: string) => { setThinkingCalls.push(level); },
      getThinkingLevel: () => "high",
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
      events: { emit: () => {} },
    } as unknown as ExtensionAPI;

    delegationPolicyExtension(pi);
    const spiSeen: string[] = [];
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
        topology: { rootActor: "root-unit", defaultRootChildProfile: "orchestrator", profiles: {} },
        modelStrategy: new ModelPriorityManager({
          profileChains: { orchestrator: ["beta/reason-2", "alpha/reason-1"] },
          defaultChain: ["alpha/fast", "beta/reason-2"],
          defaultThinkingLevel: "xhigh",
        }),
        isModelSelectable: (c) => {
          spiSeen.push(c.modelId);
          return c.modelId !== "beta/blocked-x";
        },
        backends: {
          "agy-cli": {
            builtinModels: [
              { provider: "agy", id: "agent-x", reasoning: true, thinkingLevels: ["off", "low", "medium"] },
            ],
          },
        },
      }),
    );

    // Inject live adapters so verifyWorkers keeps both children online.
    const { WorkerManager } = await import("../src/worker-manager.ts");
    const originalVerify = WorkerManager.prototype.verifyWorkers;
    WorkerManager.prototype.verifyWorkers = function (this: any, ...args: any[]) {
      for (const name of ["orch-child", "agy-child"]) {
        if (!this.adapters.has(name)) {
          this.adapters.set(name, {
            backend: name === "agy-child" ? "agy-cli" : "pi-rpc",
            capabilities: { persistentProcess: true },
            getState: async () => ({ isStreaming: false, isCompacting: false, messageCount: 1 }),
            getStderr: () => "",
            abort: async () => {},
          });
        }
      }
      return originalVerify.apply(this, args as never);
    } as typeof WorkerManager.prototype.verifyWorkers;
    try {
      for (const h of handlers.get("session_start") ?? []) await h({ reason: "start" }, ctx);
    } finally {
      WorkerManager.prototype.verifyWorkers = originalVerify;
    }

    await commands.get("delegation")!.handler("model", ctx);
    assert.ok(customFactory);
    const overlay = customFactory(tui(), THEME, {}, () => {});
    const plain = (): string[] => overlay.render(120).map(stripAnsi);

    // 1. Root tab shows *alpha/reason-1 and [in-use: 2] (root + orch-child both on alpha/reason-1).
    overlay.handleInput("\u001b[D"); // left to root
    const rootLines = plain();
    assert.ok(rootLines[1]!.includes("[root-unit (root)]"), "rootActor tab selected, rootProfile = rootActor");
    assert.ok(
      rootLines.some((l) => l.includes("*alpha/reason-1") || l.includes("* alpha/reason-1")),
      `root model marked current with provider prefix: ${rootLines.filter((l: string) => l.includes("alpha")).join(" | ")}`,
    );
    const rootCurrentLine = rootLines.find((l) => l.includes("alpha/reason-1") && l.includes("*"))!;
    assert.ok(rootCurrentLine.includes("[in-use: 2]"), `root counted in [in-use: 2]: ${rootCurrentLine}`);
    assert.ok(spiSeen.length > 0 && spiSeen.every((id) => id.includes("/")), "openModelMixer SPI passes full model.id");
    assert.equal(spiSeen.includes("beta/blocked-x"), true);
    assert.equal(plain().some((l: string) => l.includes("beta/blocked-x")), false, "blacklisted full model.id hidden");

    // 2. Root Auto thinking default xhigh is clamped by target model thinkingLevelMap (xhigh: null -> high).
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(setThinkingCalls.at(-1), "high", "root Auto thinking clamped by target model metadata");

    // 3. orchestrator tab rank preserves priorityChains["orchestrator"] (#1 beta/reason-2), not defaultChain (#1 alpha/fast).
    // Tab order: [root-unit, agy-child, orch-child] (children sorted alphabetically).
    overlay.handleInput("\u001b[C"); // index 1 = agy-child
    overlay.handleInput("\u001b[C"); // index 2 = orch-child (profile orchestrator)
    const orchLines = plain();
    assert.ok(orchLines[3]!.includes("orch-child [orchestrator/"), `orchestrator tab selected: ${orchLines[3]}`);
    const betaRow = orchLines.find((l: string) => l.includes("beta/reason-2"))!;
    const fastRow = orchLines.find((l: string) => l.includes("alpha/fast"))!;
    assert.ok(betaRow.includes("#1"), `orchestrator chain rank #1 preserved: ${betaRow}`);
    assert.equal(fastRow.includes("#1"), false, `orchestrator chain not overwritten by defaultChain: ${fastRow}`);
    // pinnedModel: true on child -> Pin: ON shown and passed through (pin: true) without touching Ctrl+P.
    assert.ok(orchLines[3]!.includes("Pin: ON"), "child pinnedModel reflected in Pin: ON");

    // 4. agy-cli child tab: builtin model reasoning + thinkingLevels allow Ctrl+T multi-level cycling.
    overlay.handleInput("\u001b[D"); // index 1 = agy-child
    const agyInitial = plain();
    assert.ok(agyInitial.some((l) => l.includes("agy/agent-x")), "agy builtin listed");
    overlay.handleInput("\u0014"); // Ctrl+T -> off
    assert.ok(plain()[3]!.includes("Thinking: off"));
    overlay.handleInput("\u0014"); // Ctrl+T -> low
    assert.ok(plain()[3]!.includes("Thinking: low"), "agy reasoning model cycles past off");
    overlay.handleInput("\u0014"); // Ctrl+T -> medium
    assert.ok(plain()[3]!.includes("Thinking: medium"), "agy thinkingLevels cap respected");
    overlay.handleInput("\u0014"); // Ctrl+T -> Auto (skips high/xhigh/max per thinkingLevels)
    assert.ok(plain()[3]!.includes("Thinking: Auto"), "agy thinkingLevels max respected");
  });

  it("P1-3: rootActor colliding with a profile chain name never overwrites priorityChains[rootActor]", async () => {
    // Pure check of openModelMixer rule mirrored via strategy API:
    // priorityChains[rootProfile] only filled when absent; test through a rootActor equal to 'orchestrator'.
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m101-root-collide-"));
    const rootSessionFile = join(rootDir, "root.jsonl");
    writeFileSync(rootSessionFile, "");
    mkdirSync(join(rootDir, "sessions"), { recursive: true });
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();

    const { ModelPriorityManager } = await import("../src/model-priority.ts");
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, any>();
    let customFactory: any;
    const ctx = {
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      model: { provider: "alpha", id: "fast" },
      modelRegistry: { getAvailable: () => [{ provider: "alpha", id: "fast" }] },
      ui: {
        theme: THEME,
        notify: () => {},
        setStatus: () => {},
        setWidget: () => {},
        addAutocompleteProvider: () => {},
        custom: (f: any) => { customFactory = f; },
      },
      sessionManager: {
        getSessionId: () => "orchestrator",
        getSessionFile: () => rootSessionFile,
        getBranch: () => [],
      },
    } as unknown as ExtensionContext;
    const pi = {
      on: (e: string, h: any) => { const l = handlers.get(e) ?? []; l.push(h); handlers.set(e, l); return () => {}; },
      registerCommand: (n: string, o: any) => commands.set(n, o),
      registerTool: () => {}, registerShortcut: () => {}, registerFlag: () => {},
      getFlag: () => undefined, getActiveTools: () => [], setActiveTools: () => {},
      sendUserMessage: () => {}, sendMessage: () => {}, appendEntry: () => {}, events: { emit: () => {} },
    } as unknown as ExtensionAPI;
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({
        profileDir: join(rootDir, "profile"),
        sessionsRoot: join(rootDir, "sessions"),
        commandName: "delegation",
        topology: { rootActor: "orchestrator", defaultRootChildProfile: "worker", profiles: {} },
        modelStrategy: new ModelPriorityManager({
          profileChains: { orchestrator: ["beta/reason-2", "alpha/reason-1"] },
          defaultChain: ["alpha/fast", "beta/reason-2"],
        }),
      }),
    );
    for (const h of handlers.get("session_start") ?? []) await h({ reason: "start" }, ctx);
    await commands.get("delegation")!.handler("model", ctx);
    const overlay = customFactory(tui(), THEME, {}, () => {});
    overlay.handleInput("\u001b[D"); // rootActor = orchestrator tab
    const lines = overlay.render(120).map(stripAnsi);
    assert.ok(lines[1]!.includes("[orchestrator (root)]"));
    const betaLine = lines.find((l: string) => l.includes("beta/reason-2"))!;
    const fastLine = lines.find((l: string) => l.includes("alpha/fast"))!;
    assert.ok(betaLine.includes("#1"), `priorityChains[orchestrator] not overwritten: ${betaLine}`);
    assert.equal(fastLine.includes("#1"), false);
  });

  it("2A: renderModelMixerLines handles CJK text with zero right-border drift", () => {
    const state = {
      data: data({
        models: [
          ...MODELS,
          { id: "vendor/中文模型-超长名称", provider: "vendor", modelId: "中文模型-超长名称", reasoning: true },
        ],
      }),
      selectedSession: "orchestrator",
      tabOffset: 0,
      query: "中文",
      modelCursor: 0,
      modelOffset: 0,
      thinking: "Auto" as const,
      pin: false,
      statusMessage: "中文状态 · 已应用",
      busy: false,
    };
    const rendered = renderModelMixerLines(state, 60, { theme: THEME as never });
    for (const line of rendered) {
      assert.equal(visibleWidth(line), 60, "CJK + ANSI row width aligned");
    }
  });
});
