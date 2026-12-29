import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isFocusable, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
  ModelMixerOverlay,
  padCell,
  renderModelMixerLines,
  type MixerModelOption,
  type MixerSession,
  type ModelMixerData,
} from "../src/model-mixer-overlay.ts";
import { getMessages } from "../src/i18n/index.ts";
import delegationPolicyExtension from "../src/index.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry, type ModelStrategyProvider } from "../src/spi.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import {
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  formatContextUsageBar,
  formatDualTimers,
  type DelegationPanelData,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import { createSyntheticModePolicy } from "./helpers.ts";

const THEME = {
  fg: (color: string, text: string) => `\u001b[36m${text}\u001b[0m`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => `\u001b[1m${text}\u001b[0m`,
  dim: (text: string) => `\u001b[2m${text}\u001b[0m`,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
};

const PLAIN_THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
} as unknown as Theme;

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

function fakeTui(rows = 40, cols = 120): TUI {
  return {
    requestRender: () => {},
    setFocus: () => {},
    invalidate: () => {},
    terminalHeight: rows,
    terminal: { rows, cols, write: () => {} },
  } as unknown as TUI;
}

function baseModels(): MixerModelOption[] {
  return [
    {
      id: "acme/fast",
      provider: "acme",
      modelId: "fast",
      reasoning: false,
      tags: ["free"],
    },
    {
      id: "acme/orch-web",
      provider: "acme",
      modelId: "orch-web",
      reasoning: true,
      defaultThinkingLevel: "high",
      tags: ["primary", "free"],
    },
    {
      id: "acme/orch-studio",
      provider: "acme",
      modelId: "orch-studio",
      reasoning: true,
      defaultThinkingLevel: "xhigh",
      studioHoldRemainingMs: 120_000,
      tags: ["studio", "backup"],
    },
    {
      id: "acme/heavy",
      provider: "acme",
      modelId: "heavy",
      reasoning: true,
      defaultThinkingLevel: "max",
      maxThinkingLevel: "max",
      tags: ["heavy", "long-tag-ignored"],
    },
    {
      id: "acme/cooled",
      provider: "acme",
      modelId: "cooled",
      reasoning: true,
      defaultThinkingLevel: "medium",
      studioHoldRemainingMs: 90_000,
      tags: ["pool"],
    },
  ];
}

function baseSessions(): MixerSession[] {
  return [
    {
      name: "root-node",
      profile: "root",
      backend: "pi-rpc",
      model: "acme/orch-web",
      thinkingLevel: "high",
      status: "host_idle",
      depth: 0,
      isRoot: true,
    },
    {
      name: "worker-a",
      profile: "worker",
      backend: "pi-rpc",
      model: "acme/orch-web",
      thinkingLevel: "low",
      pinnedThinkingLevel: "low",
      status: "running_tool",
      depth: 1,
      isRoot: false,
      pinnedModel: true,
    },
    {
      name: "worker-b",
      profile: "worker",
      backend: "pi-rpc",
      model: "acme/orch-web",
      status: "idle",
      depth: 1,
      isRoot: false,
    },
  ];
}

function baseData(overrides: Partial<ModelMixerData> = {}): ModelMixerData {
  return {
    sessions: baseSessions(),
    models: baseModels(),
    priorityChains: {
      worker: ["acme/orch-web", "acme/heavy", "acme/fast"],
    },
    cooldownByModel: {
      "acme/cooled": 35_000,
    },
    ...overrides,
  };
}

describe("M10.13 U2 P0-1: ModelMixerOverlay columns, responsive tiers, and alignment", () => {
  it("padCell aligns CJK, Emoji, and ANSI strings to exact visibleWidth", () => {
    const cjk = padCell("\u001b[32m中文状态\u001b[0m", 12, "left");
    assert.equal(visibleWidth(cjk), 12);
    assert.equal(stripAnsi(cjk), "中文状态    ");

    const rightAligned = padCell("\u001b[36m测试\u001b[0m", 8, "right");
    assert.equal(visibleWidth(rightAligned), 8);
    assert.equal(stripAnsi(rightAligned), "    测试");

    const wideBoundary = padCell("ab中文", 5, "left");
    assert.equal(visibleWidth(wideBoundary), 5);

    const emoji = padCell("⚡ready", 10, "left");
    assert.equal(visibleWidth(emoji), 10);
  });

  it("Tier 1 (contentWidth >= 90): 5 columns, header row, filter box, THINKING/STATE priority, tags, and footer hints", () => {
    const width = 110; // contentWidth = 106 >= 90
    const lines = renderModelMixerLines(
      {
        data: baseData(),
        selectedSession: "worker-a",
        tabOffset: 0,
        query: "",
        modelCursor: 3, // acme/orch-studio highlighted
        modelOffset: 0,
        thinking: "medium",
        pin: false,
        statusMessage: "中文状态 ⚡ ok",
        busy: false,
      },
      width,
      { theme: THEME as never, maxVisibleModels: 6 },
    );

    for (const line of lines) {
      assert.equal(visibleWidth(line), width, `row border misaligned: ${stripAnsi(line)}`);
    }
    const plain = lines.map(stripAnsi);
    const mixerMsgs = getMessages().mixer;
    assert.ok(plain[1]!.includes("Tab/Shift+Tab"), "tab strip shows Tab/Shift+Tab hint");
    assert.ok(plain[4]!.includes(mixerMsgs.filterEmpty(5)), "empty filter box shown with capital F and total count");
    assert.equal(plain.join("\n").includes("filter:"), false, "lowercase filter: absent when empty");

    // Table header row present directly after separator line 5.
    const headerRow = plain[6]!;
    for (const col of ["PRI", "MODEL", "THINKING", "STATE/FLAGS", "USAGE"]) {
      assert.ok(headerRow.includes(col), `header includes ${col}: ${headerRow}`);
    }

    const cooledRow = plain.find((l) => l.includes("acme/cooled"))!;
    assert.ok(cooledRow.includes("cd:35s"), "cd:Xs takes precedence over studio:Xs");
    assert.equal(cooledRow.includes("studio:"), false, "studio:Xs suppressed when cd:Xs active");
    assert.ok(cooledRow.includes("pool"), "tag appended within remaining column width");
    assert.ok(cooledRow.includes("think: medium"), "non-current row shows defaultThinkingLevel");

    const studioRow = plain.find((l) => l.includes("acme/orch-studio"))!;
    assert.ok(studioRow.includes("studio:120s"), "studioHoldRemainingMs rendered as studio:Xs");
    assert.ok(studioRow.includes("think: medium"), "highlighted row previews pending state.thinking");

    const orchRow = plain.find((l) => l.includes("acme/orch-web"))!;
    assert.ok(orchRow.includes("[PIN] ready"), "pinned current session shows [PIN] ready");
    assert.ok(orchRow.includes("think: low"), "current row prioritizes pinnedThinkingLevel/thinkingLevel");
    assert.ok(orchRow.includes("[in-use: 3]"), "USAGE column displays in-use count");

    const fastRow = plain.find((l) => l.includes("acme/fast"))!;
    assert.ok(fastRow.includes("think: off"), "non-reasoning model shows think: off");
    assert.ok(fastRow.includes("free"), "strategy tag free rendered");

    const heavyRow = plain.find((l) => l.includes("acme/heavy"))!;
    assert.ok(heavyRow.includes("heavy"), "short tag heavy fits");
    assert.equal(heavyRow.includes("long-tag"), false, "oversized tag dropped instead of truncated mid-word");

    // Bottom shortcut hints (no legacy Ctrl+T/P/R).
    const footerHint = plain.at(-3)!;
    for (const token of ["Tab/Shift+Tab", "Alt+T", "Alt+P", "Alt+R", "Enter", "Esc", "Shift+Alt+M"]) {
      assert.ok(footerHint.includes(token), `footer includes ${token}: ${footerHint}`);
    }
    for (const banned of ["Ctrl+T", "Ctrl+P", "Ctrl+R"]) {
      assert.equal(footerHint.includes(banned), false, `legacy ${banned} forbidden`);
    }
    assert.ok(plain.at(-2)!.includes("中文状态 ⚡ ok"), "statusMessage stays on rows.at(-2)");

    // Active query updates filter box with match / total counts.
    const filteredPlain = renderModelMixerLines(
      {
        data: baseData(),
        selectedSession: "worker-a",
        tabOffset: 0,
        query: "orch",
        modelCursor: 0,
        modelOffset: 0,
        thinking: "Auto",
        pin: true,
        statusMessage: "",
        busy: false,
      },
      width,
      { theme: THEME as never, maxVisibleModels: 6 },
    ).map(stripAnsi);
    assert.ok(
      filteredPlain[4]!.includes(mixerMsgs.filterActive("orch", 2, 5)),
      "active query shows lowercase filter: with matched/total counts",
    );
  });

  it("Tier 2 (72 <= contentWidth < 90): hides USAGE column, folds inUse>0 into STATE/FLAGS, drops think: prefix", () => {
    const width = 84; // contentWidth = 80
    const lines = renderModelMixerLines(
      {
        data: baseData(),
        selectedSession: "worker-a",
        tabOffset: 0,
        query: "",
        modelCursor: 0,
        modelOffset: 0,
        thinking: "Auto",
        pin: true,
        statusMessage: "tier2",
        busy: false,
      },
      width,
      { theme: THEME as never, maxVisibleModels: 6 },
    );

    for (const line of lines) {
      assert.equal(visibleWidth(line), width, `tier2 row border misaligned: ${stripAnsi(line)}`);
    }
    const plain = lines.map(stripAnsi);
    assert.ok(plain[6]!.includes("THINKING") && plain[6]!.includes("STATE/FLAGS"));
    assert.equal(plain[6]!.includes("USAGE"), false, "USAGE column hidden in tier 2");

    const fastRow = plain.find((l) => l.includes("acme/fast"))!;
    assert.ok(fastRow.includes(" off "), "tier 2 omits think: prefix");
    assert.equal(fastRow.includes("think:"), false);
    assert.equal(fastRow.includes("[in-use: 0]"), false, "inUse === 0 omitted in tier 2");

    const orchRow = plain.find((l) => l.includes("acme/orch-web"))!;
    assert.ok(orchRow.includes("[in-use: 3]"), "inUse > 0 folded into STATE/FLAGS in tier 2");
  });

  it("Tier 3 (contentWidth < 72): compact single-line mode, hides table header, retains cd:Xs and [in-use: N]", () => {
    const width = 60; // contentWidth = 56
    const lines = renderModelMixerLines(
      {
        data: baseData(),
        selectedSession: "worker-a",
        tabOffset: 0,
        query: "",
        modelCursor: 0,
        modelOffset: 0,
        thinking: "Auto",
        pin: false,
        statusMessage: "narrow",
        busy: false,
      },
      width,
      { theme: THEME as never, maxVisibleModels: 6 },
    );
    for (const line of lines) {
      assert.equal(visibleWidth(line), width, `tier3 row border misaligned: ${stripAnsi(line)}`);
    }
    const plain = lines.map(stripAnsi);
    assert.equal(plain.some((l) => l.includes("THINKING")), false, "table header hidden in tier 3");
    assert.ok(plain.some((l) => l.includes("cd:35s")), "cooldown retained in tier 3");
    assert.ok(plain.some((l) => l.includes("[in-use: 3]")), "in-use retained in tier 3");
  });

  it("bilingual en & zh mixer i18n dictionaries stay synchronized without legacy Ctrl+T/P/R", () => {
    const en = getMessages("en").mixer;
    const zh = getMessages("zh").mixer;
    for (const dict of [en, zh]) {
      assert.ok(dict.shortcutHint.includes("Tab/Shift+Tab"));
      assert.ok(dict.shortcutHint.includes("Shift+Alt+M"));
      assert.ok(dict.shortcutHint.includes("Alt+T"));
      assert.ok(dict.shortcutHint.includes("Alt+P"));
      assert.ok(dict.shortcutHint.includes("Alt+R"));
      assert.equal(/Ctrl\+[TPR]\b/.test(dict.shortcutHint), false);
      assert.ok(dict.filterEmpty(3).includes("Filter:"));
      assert.ok(dict.filterActive("abc", 1, 3).includes("filter: abc"));
      assert.ok(dict.columns.thinking && dict.columns.state && dict.columns.usage);
    }
  });

  it("integration: openModelMixer forwards pinnedThinkingLevel, maxThinkingLevel, resolveDefaultThinkingLevel, and getModelStatusHints with silent fallback", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-m1013-u2-mixer-"));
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
    let customFactory: any;
    const hostModels = [
      { provider: "acme", id: "alpha", reasoning: true, thinkingLevelMap: { off: "off", low: "low", high: "high", xhigh: null } },
      { provider: "acme", id: "beta", reasoning: true, thinkingLevelMap: { off: "off", medium: "medium" } },
    ];
    const branch = [
      {
        id: "state-1",
        type: "custom",
        customType: "delegation-state",
        data: {
          mode: { enabled: true, epoch: 1, updatedAt: Date.now() },
          workers: {
            "w-pinned": {
              name: "w-pinned",
              cwd: rootDir,
              cliPath: "cli.js",
              profileDir: rootDir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "worker",
              status: "idle",
              lifecycle: "active",
              parent: "root-node",
              children: [],
              depth: 1,
              model: "acme/alpha",
              thinkingLevel: "low",
              pinnedThinkingLevel: true,
              pinnedModel: true,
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
        custom: (factory: any) => { customFactory = factory; },
      },
      sessionManager: {
        getSessionId: () => "root-node",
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
      setThinkingLevel: () => {},
      getThinkingLevel: () => "high",
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
      events: { emit: () => {} },
    } as unknown as ExtensionAPI;

    const strategy: ModelPriorityManager & Partial<ModelStrategyProvider> = new ModelPriorityManager({
      profileChains: { worker: ["acme/alpha", "acme/beta"] },
      defaultThinkingLevel: "high",
    });
    strategy.resolveDefaultThinkingLevel = (model) =>
      model === "acme/beta" ? "medium" : "high";
    let shouldThrow = false;
    strategy.getModelStatusHints = (modelIds) => {
      if (shouldThrow) throw new Error("boom");
      const out: Record<string, { studioHoldRemainingMs?: number; tags?: readonly string[] }> = {};
      for (const id of modelIds ?? []) {
        if (id === "acme/beta") out[id] = { studioHoldRemainingMs: 45_000, tags: ["free"] };
        if (id === "acme/alpha") out[id] = { tags: ["free"] };
      }
      return out;
    };

    try {
      delegationPolicyExtension(pi);
      getBridgeSpiRegistry().registerPolicy(
        createSyntheticModePolicy({
          profileDir: join(rootDir, "profile"),
          sessionsRoot: join(rootDir, "sessions"),
          commandName: "delegation",
          topology: { rootActor: "root-node", profiles: {} },
          modelStrategy: strategy,
        }),
      );
      const { WorkerManager } = await import("../src/worker-manager.ts");
      const originalVerify = WorkerManager.prototype.verifyWorkers;
      WorkerManager.prototype.verifyWorkers = function (this: any, ...args: any[]) {
        if (!this.adapters.has("w-pinned")) {
          this.adapters.set("w-pinned", {
            backend: "pi-rpc",
            capabilities: { persistentProcess: true },
            getState: async () => ({ isStreaming: false, isCompacting: false, messageCount: 1 }),
            getStderr: () => "",
            abort: async () => {},
          });
        }
        return originalVerify.apply(this, args as never);
      } as typeof WorkerManager.prototype.verifyWorkers;
      try {
        for (const h of handlers.get("session_start") ?? []) await h({ reason: "start" }, ctx);
      } finally {
        WorkerManager.prototype.verifyWorkers = originalVerify;
      }

      await commands.get("delegation")!.handler("model", ctx);
      const overlay = customFactory(fakeTui(), THEME, {}, () => {});
      const plain = overlay.render(120).map(stripAnsi);
      const alphaRow = plain.find((l: string) => l.includes("acme/alpha"))!;
      const betaRow = plain.find((l: string) => l.includes("acme/beta"))!;
      assert.ok(alphaRow.includes("think: low"), "pinnedThinkingLevel propagated to current row");
      assert.ok(alphaRow.includes("[PIN] ready"), "pinnedModel reflected");
      assert.ok(alphaRow.includes("free"), "short strategy tag fits after [PIN] ready");
      assert.ok(betaRow.includes("think: medium"), "resolveDefaultThinkingLevel propagated");
      assert.ok(betaRow.includes("studio:45s"), "studioHoldRemainingMs propagated");
      assert.ok(betaRow.includes("free"), "beta tag propagated");
      overlay.dispose();

      // Failing optional hook must silently fall back.
      shouldThrow = true;
      await commands.get("delegation")!.handler("model", ctx);
      const fallbackOverlay = customFactory(fakeTui(), THEME, {}, () => {});
      const fallbackLines = fallbackOverlay.render(120).map(stripAnsi);
      assert.ok(fallbackLines.some((l: string) => l.includes("acme/beta")));
      assert.equal(fallbackLines.some((l: string) => l.includes("studio:45s")), false);
      fallbackOverlay.dispose();

      // Missing optional hook must also work silently.
      delete strategy.getModelStatusHints;
      await commands.get("delegation")!.handler("model", ctx);
      const noHookOverlay = customFactory(fakeTui(), THEME, {}, () => {});
      assert.ok(noHookOverlay.render(120).map(stripAnsi).some((l: string) => l.includes("acme/alpha")));
      noHookOverlay.dispose();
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
});

function makeTreeEntry(
  name: string,
  overrides: {
    status?: WorkerPanelEntry["binding"]["status"];
    percent?: number;
    workMs?: number;
    activityDeltaMs?: number;
    now?: number;
  } = {},
): WorkerPanelEntry {
  const now = overrides.now ?? 1_700_000_000_000;
  const percent = overrides.percent ?? 18;
  return {
    binding: {
      name,
      cwd: "/tmp/work",
      cliPath: "cli.js",
      profileDir: "/tmp/work",
      status: overrides.status ?? "running_tool",
      profile: "worker",
      backend: "pi-rpc",
      parent: "root-node",
      depth: 1,
      children: [],
      tools: ["read"],
      model: "acme/model-a",
      thinkingLevel: "high",
      boundAt: now - 10_000,
      lastSeen: now,
      stateUpdatedAt: now,
      accumulatedWorkMs: overrides.workMs ?? 8_000,
      contextUsage: {
        usedTokens: percent * 1_000,
        contextWindow: 100_000,
        percent,
        updatedAt: now,
      },
      messageCount: 1,
    },
    live: {
      worker: name,
      taskId: "T-1",
      activity: "working",
      lines: [],
      updatedAt: now,
      lastActivityAt: now - (overrides.activityDeltaMs ?? 2_000),
    },
  };
}

describe("M10.13 U2 P2-2: belowEditor Agent Tree wide enhancements and narrow-height safety", () => {
  it("formatContextUsageBar and formatDualTimers preserve narrow compatibility and support wide alignment", () => {
    const bar18 = formatContextUsageBar({ usedTokens: 18_000, contextWindow: 100_000, percent: 18, updatedAt: 1 });
    assert.equal(bar18, "█░░░░░");
    assert.equal(visibleWidth(bar18), 6);

    const bar100 = formatContextUsageBar({ usedTokens: 100_000, contextWindow: 100_000, percent: 100, updatedAt: 1 }, 6);
    assert.equal(bar100, "██████");

    assert.equal(formatContextUsageBar({ usedTokens: 5_000, updatedAt: 1 }), undefined);
    assert.equal(formatContextUsageBar(undefined), undefined);

    const now = 1_700_000_000_000;
    const entry = makeTreeEntry("w1", { workMs: 8_000, activityDeltaMs: 2_000, now });
    assert.equal(formatDualTimers(entry.binding, entry.live, now), "W:8s Δ:2s");
    assert.equal(formatDualTimers(entry.binding, entry.live, now, true), "W:8s    Δ:2s   ");
  });

  it("wide terminal (>=100) shows mini bar, aligned timers, and 1-line header hints; narrow (<100) omits them", () => {
    const now = 1_700_000_000_000;
    const entries = [
      makeTreeEntry("a", { percent: 50, workMs: 8_000, activityDeltaMs: 2_000, now }),
      makeTreeEntry("very-long-worker-name-exceeds-cap", { percent: 83, workMs: 192_000, activityDeltaMs: 65_000, now }),
    ];
    const data: DelegationPanelData = {
      summary: {
        enabled: true,
        epoch: 1,
        deleted: false,
        active: 2,
        pendingIdle: 0,
        completeIdle: 0,
        ready: 0,
        offline: 0,
        error: 0,
        totalWorkers: 2,
        latestUpdatedAt: now,
      },
      workers: entries,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 6,
      rootActor: "root-node",
      activeSessionTarget: "root-node",
    };

    const widget = createDelegationLiveWidget(
      fakeTui(24, 120),
      PLAIN_THEME,
      () => data,
      () => () => {},
      { disableSpinner: true },
    );
    try {
      const wide = widget.render(120);
      assert.equal(wide.length, 4, "no extra fixed rows added (1 header + 3 rows)");
      assert.ok(wide[0]!.includes("Shift+Alt+M"), "wide header includes Shift+Alt+M");
      assert.ok(wide[0]!.includes("Alt+Shift+Q"), "wide header includes Alt+Shift+Q");
      const rowA = wide.find((l) => l.includes(" a "))!;
      const rowLong = wide.find((l) => l.includes("very-long-worker-na"))!;
      assert.ok(rowA.includes("███░░░"), "wide row shows 6-cell context bar");
      assert.ok(rowLong.includes("█████░"), "wide long row shows 6-cell context bar");
      assert.equal(
        visibleWidth(rowA.slice(0, rowA.indexOf("W:"))),
        visibleWidth(rowLong.slice(0, rowLong.indexOf("W:"))),
        "online child rows align W: timer column in wide mode",
      );

      const narrow = widget.render(90);
      assert.equal(narrow.length, 4, "narrow row count unchanged");
      assert.equal(narrow.some((l) => l.includes("█") || l.includes("░")), false, "narrow omits mini bar");
      assert.equal(narrow[0]!.includes("Shift+Alt+M"), false, "narrow header omits wide discovery hints");
    } finally {
      widget.dispose();
    }
  });

  it("rows=10 and rows=12 fullscreen narrow-height budget and writable Focusable contract stay intact", () => {
    const now = 1_700_000_000_000;
    const entries = [makeTreeEntry("child-1", { now }), makeTreeEntry("child-2", { now })];
    const summary = {
      enabled: true,
      epoch: 1,
      deleted: false,
      active: 2,
      pendingIdle: 0,
      completeIdle: 0,
      ready: 0,
      offline: 0,
      error: 0,
      totalWorkers: 2,
      latestUpdatedAt: now,
    };
    const treeData: DelegationPanelData = {
      summary,
      workers: entries,
      expanded: true,
      tailLines: 5,
      rootActor: "root-node",
      activeSessionTarget: "child-1",
    };

    for (const rows of [10, 12]) {
      const component = createSessionFullscreenComponent(fakeTui(rows, 110), PLAIN_THEME, () => {}, {
        initialTarget: "child-1",
        getRootActor: () => "root-node",
        getRootStatus: () => ({ busy: false }),
        getEntries: () => entries,
        getTreeData: () => treeData,
        getActiveTarget: () => "child-1",
        setActiveTarget: () => {},
        onSwitchToRoot: () => {},
        onReturnFocus: () => {},
        onDirectSteer: async (worker, instruction) => ({
          worker,
          instruction,
          at: now,
          recentLines: [],
          memoTargets: [],
          delivered: true,
        }),
        onAbort: async () => {},
        loadHistory: async () => [],
        subscribe: () => () => {},
      });
      try {
        assert.equal(isFocusable(component), true);
        component.focused = true;
        assert.equal(component.focused, true);
        component.focused = false;
        assert.equal(component.focused, false);

        const rendered = component.render!(110);
        assert.equal(rendered.length, rows - 1, `rows=${rows} fullscreen budget strictly preserved (rows - 1)`);
        assert.ok(rendered.at(-1)!.includes("delegation ON"), `rows=${rows} bottom footer pinned`);
      } finally {
        component.dispose?.();
      }
    }

    const overlay = new ModelMixerOverlay({
      tui: fakeTui(24, 100),
      theme: PLAIN_THEME,
      getData: () => baseData(),
      apply: async () => ({ ok: true, message: "ok" }),
      done: () => {},
    });
    try {
      assert.equal(isFocusable(overlay), true);
      overlay.focused = true;
      assert.equal(overlay.focused, true);
      overlay.focused = false;
      assert.equal(overlay.focused, false);
    } finally {
      overlay.dispose();
    }
  });
});
