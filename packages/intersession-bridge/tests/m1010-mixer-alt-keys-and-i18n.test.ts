import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  ModelMixerOverlay,
  type MixerModelOption,
  type MixerSession,
  type ModelMixerApplyRequest,
} from "../src/model-mixer-overlay.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import { classifyCommonError } from "../src/backend-registry.ts";
import { isDegenerationSignature } from "../src/error-rules.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

const MODELS: MixerModelOption[] = [
  { id: "alpha/fast", provider: "alpha", modelId: "fast", reasoning: false },
  { id: "alpha/reason-1", provider: "alpha", modelId: "reason-1", reasoning: true, maxThinkingLevel: "high" },
  { id: "beta/pro", provider: "beta", modelId: "pro", reasoning: true },
];

function makeSessions(): MixerSession[] {
  return [
    {
      name: "root-host",
      profile: "root",
      isRoot: true,
      backend: "pi-rpc",
      status: "idle",
      model: "alpha/reason-1",
      depth: 0,
    },
    {
      name: "child-rpc",
      profile: "worker",
      isRoot: false,
      backend: "pi-rpc",
      status: "error",
      model: "alpha/reason-1",
      pinnedModel: false,
      depth: 1,
    },
  ];
}

function makeOverlay(onApply: (req: ModelMixerApplyRequest) => Promise<{ ok: boolean; message: string }>) {
  const overlay = new ModelMixerOverlay({
    tui: { requestRender() {} } as any,
    theme: THEME as any,
    getData: () => ({ sessions: makeSessions(), models: MODELS }),
    apply: onApply,
    done: () => {},
  });
  return {
    overlay,
    text: () => stripTerminalSequences(overlay.render(140).join("\n")),
  };
}

test("M10.10 1A: Alt+T/P/R support ESC (lower/upper) and CSI-u/Kitty sequences", async () => {
  const calls: ModelMixerApplyRequest[] = [];
  const h = makeOverlay(async (req) => {
    calls.push(req);
    return { ok: true, message: "ok" };
  });

  // Default focus is child-rpc
  assert.ok(h.text().includes("Thinking: Auto"));
  assert.ok(h.text().includes("Pin: OFF"));

  // Standard ESC lowercase/uppercase Alt+T
  h.overlay.handleInput("\x1bt");
  assert.ok(h.text().includes("Thinking: off"));
  h.overlay.handleInput("\x1bT");
  assert.ok(h.text().includes("Thinking: Auto"));

  // CSI-u Alt+T (116 = 't', modifier 3 = 1 + Alt(2))
  h.overlay.handleInput("\x1b[116;3u");
  assert.ok(h.text().includes("Thinking: off"));

  // Standard ESC lowercase/uppercase Alt+P
  h.overlay.handleInput("\x1bp");
  assert.ok(h.text().includes("Pin: ON"));
  h.overlay.handleInput("\x1bP");
  assert.ok(h.text().includes("Pin: OFF"));

  // CSI-u Alt+P (112 = 'p', modifier 3 = 1 + Alt(2))
  h.overlay.handleInput("\x1b[112;3u");
  assert.ok(h.text().includes("Pin: ON"));

  // Standard ESC lowercase/uppercase + CSI-u Alt+R (114 = 'r', modifier 3 = 1 + Alt(2))
  h.overlay.handleInput("\x1br");
  await new Promise((r) => setTimeout(r, 10));
  h.overlay.handleInput("\x1bR");
  await new Promise((r) => setTimeout(r, 10));
  h.overlay.handleInput("\x1b[114;3u");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.forceRecover === true));
  h.overlay.dispose();
});

test("M10.10 1A: plain t/p/r stay in type-to-filter and legacy Ctrl+T/P/R do not trigger", async () => {
  const calls: ModelMixerApplyRequest[] = [];
  const h = makeOverlay(async (req) => {
    calls.push(req);
    return { ok: true, message: "ok" };
  });

  // Plain printable t, p, r enter filter query without changing Thinking / Pin / calling recover.
  h.overlay.handleInput("t");
  h.overlay.handleInput("p");
  h.overlay.handleInput("r");
  assert.ok(h.text().includes("filter: tpr"));
  assert.ok(h.text().includes("Thinking: Auto"));
  assert.ok(h.text().includes("Pin: OFF"));
  assert.equal(calls.length, 0);

  // Clear filter
  h.overlay.handleInput("\u0015");
  assert.equal(h.text().includes("filter:"), false);

  // Legacy Ctrl+T (\x14), Ctrl+P (\x10), Ctrl+R (\x12) must no longer trigger actions.
  h.overlay.handleInput("\x14");
  h.overlay.handleInput("\x10");
  h.overlay.handleInput("\x12");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.text().includes("Thinking: Auto"));
  assert.ok(h.text().includes("Pin: OFF"));
  assert.equal(calls.length, 0);

  // Shortcut hint mentions Alt+T / Alt+P / Alt+R and not Ctrl+T / Ctrl+P / Ctrl+R.
  assert.ok(h.text().includes("Alt+T"));
  assert.ok(h.text().includes("Alt+P"));
  assert.ok(h.text().includes("Alt+R"));
  assert.equal(h.text().includes("Ctrl+T"), false);
  assert.equal(h.text().includes("Ctrl+P"), false);
  assert.equal(h.text().includes("Ctrl+R"), false);
  h.overlay.dispose();
});

test("M10.11 U1-A: xterm modifyOtherKeys Alt+T/P/R sequences trigger actions and Ctrl+Alt combos do not", async () => {
  const calls: ModelMixerApplyRequest[] = [];
  const h = makeOverlay(async (req) => {
    calls.push(req);
    return { ok: true, message: "ok" };
  });

  // xterm modifyOtherKeys Alt+T (116 = 't', modBits 3 = 1 + Alt(2))
  h.overlay.handleInput("\x1b[27;3;116~");
  assert.ok(h.text().includes("Thinking: off"));
  // Uppercase codepoint variant (84 = 'T')
  h.overlay.handleInput("\x1b[27;3;84~");
  assert.ok(h.text().includes("Thinking: Auto"));

  // xterm modifyOtherKeys Alt+P (112 = 'p', modBits 3)
  h.overlay.handleInput("\x1b[27;3;112~");
  assert.ok(h.text().includes("Pin: ON"));
  h.overlay.handleInput("\x1b[27;3;80~");
  assert.ok(h.text().includes("Pin: OFF"));

  // xterm modifyOtherKeys Alt+R (114 = 'r', modBits 3) triggers force-recovery
  h.overlay.handleInput("\x1b[27;3;114~");
  await new Promise((r) => setTimeout(r, 10));
  h.overlay.handleInput("\x1b[27;3;82~");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.forceRecover === true));

  // Ctrl+Alt (modBits 4 / 6) and Shift+Alt (modBits 5) must never trigger.
  for (const seq of [
    "\x1b[27;4;116~", "\x1b[27;4;112~", "\x1b[27;4;114~",
    "\x1b[27;6;116~", "\x1b[27;5;116~",
  ]) {
    h.overlay.handleInput(seq);
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.text().includes("Thinking: Auto"));
  assert.ok(h.text().includes("Pin: OFF"));
  assert.equal(calls.length, 2);
  h.overlay.dispose();
});

test("M10.10 Track 2: en/zh i18n dictionaries preserve protocol invariants and bilingual regexes", () => {
  const en = getMessages("en");
  const zh = getMessages("zh");

  // Help & commands differ by locale and contain Alt+T/P/R
  assert.ok(en.help.delegationShortcuts.includes("Alt+T"));
  assert.ok(zh.help.delegationShortcuts.includes("Alt+T"));
  assert.ok(en.help.delegationShortcuts.includes("Shift+Alt+M"));
  assert.ok(zh.help.delegationShortcuts.includes("Shift+Alt+M"));
  assert.notEqual(en.commands.freezeDescription, zh.commands.freezeDescription);
  assert.notEqual(en.commands.holdDescription, zh.commands.holdDescription);

  // Protocol invariants remain verbatim in both locales
  assert.ok(en.worker.softStopDirective.startsWith("[STOP REQUESTED]"));
  assert.ok(zh.worker.softStopDirective.startsWith("[STOP REQUESTED]"));
  assert.ok(en.worker.splitChallenge.rejection.startsWith("[SPLIT_CHALLENGE]"));
  assert.ok(zh.worker.splitChallenge.rejection.startsWith("[SPLIT_CHALLENGE]"));
  assert.ok(en.workerTools.backgroundJobDone("job", "j1", 0, "/tmp/log").startsWith("[后台任务完成]"));
  assert.ok(zh.workerTools.backgroundJobDone("job", "j1", 0, "/tmp/log").startsWith("[后台任务完成]"));

  // Bilingual regex unions accept both EN and ZH
  assert.equal(classifyCommonError("insufficient_quota").category, "RATE_LIMIT");
  assert.equal(classifyCommonError("余额不足，请充值").category, "RATE_LIMIT");
  assert.equal(isDegenerationSignature("你好！"), true);
  assert.equal(isDegenerationSignature("Hello! How can I help you?"), true);

  // getBuildLocale returns valid locale
  const loc = getBuildLocale();
  assert.ok(loc === "en" || loc === "zh");
});