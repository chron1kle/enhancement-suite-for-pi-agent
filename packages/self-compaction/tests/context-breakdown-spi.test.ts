import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, JsonObject, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  analyzeBranch,
  buildContextBreakdownSnapshot,
  CONTEXT_BREAKDOWN_SEGMENT_KEYS,
  createSelfCompactionExtension,
  estimateWorkingMemory,
  formatContextBreakdownCompactStatus,
  formatContextBreakdownReport,
  HEAVY_OUTPUT_MIN_CHARS,
  registerSelfCompactionSpi,
  renderBreakdownUnicodeBar,
  resolveBreakdownBarCells,
  SELF_COMPACTION_SPI_SYMBOL,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  type SelfCompactionReadOnlySpi,
} from "../src/index.ts";

function makeSystem(text: string, ts = 1): SystemMessage {
  return { role: "system", content: text, timestamp: ts } as unknown as SystemMessage;
}

function makeUser(text: string, ts = 10): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistant(
  text: string,
  opts: {
    ts?: number;
    usageTotal?: number;
    calls?: Array<{ id: string; name: string; arguments: JsonObject }>;
  } = {},
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const call of opts.calls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments });
  }
  const total = opts.usageTotal ?? 0;
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: total,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: total,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.calls?.length ? "toolUse" : "stop",
    timestamp: opts.ts ?? 20,
  };
}

function makeToolResult(id: string, name: string, text: string, ts = 30): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}

function createMockHarness(sm: SessionManager, contextWindow = 100_000) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];

  const pi = {
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool() {},
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, def);
    },
    appendEntry(customType: string, data: unknown) {
      sm.appendCustomEntry(customType, data);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    sessionManager: sm,
    model: { contextWindow },
    ui: {
      terminal: { columns: 80 },
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
    },
  } as unknown as ExtensionContext;

  const emit = async (event: string, payload: unknown = {}) => {
    for (const fn of handlers.get(event) ?? []) {
      await fn(payload, ctx);
    }
  };
  const runCommand = async (name: string, args: string) => {
    const cmd = commands.get(name);
    assert.ok(cmd, `Command ${name} must be registered`);
    await cmd.handler(args, ctx as unknown as ExtensionCommandContext);
  };

  return { pi, ctx, emit, runCommand, notifications, statuses };
}

test("buildContextBreakdownSnapshot classifies all 5 segments as pure JSON without double counting", () => {
  const sm = SessionManager.inMemory("/tmp/sc-breakdown");
  sm.appendMessage(makeSystem("You are a helpful coding assistant with tool declarations."));

  const uFold1 = sm.appendMessage(makeUser("Old task start", 100));
  const aFold1 = sm.appendMessage(makeAssistant("Old task finish", { ts: 110 }));
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    version: 1,
    batchId: "b-fold-1",
    createdAt: new Date(120).toISOString(),
    induction: "old task",
    ranges: [
      {
        startId: uFold1,
        endId: aFold1,
        summary: "Compact summary of old task.",
        originalEntryCount: 2,
        originalTokens: 40,
        summaryTokens: 12,
      },
    ],
  });

  // Heavy tool output strictly older than protected tail (K=4)
  sm.appendMessage(makeUser("Inspect huge log", 200));
  sm.appendMessage(makeAssistant("Running tool", { ts: 210, calls: [{ id: "c1", name: "read", arguments: { path: "big.log" } }] }));
  const heavyText = "x".repeat(HEAVY_OUTPUT_MIN_CHARS + 500);
  sm.appendMessage(makeToolResult("c1", "read", heavyText, 220));

  // Normal history
  const normU = sm.appendMessage(makeUser("Normal follow-up question in history", 300));
  const normA = sm.appendMessage(makeAssistant("Normal historical reply", { ts: 310 }));

  // Protected active tail (K=4 closed tool steps so heavy & normal sit strictly before protectedFromIndex)
  for (let k = 1; k <= 4; k++) {
    const id = `tail-c${k}`;
    sm.appendMessage(makeUser(`Turn ${k}`, 400 + k * 20));
    sm.appendMessage(makeAssistant(`Calling ${id}`, { ts: 405 + k * 20, calls: [{ id, name: "bash", arguments: { cmd: `echo ${k}` } }] }));
    sm.appendMessage(makeToolResult(id, "bash", `ok ${k}`, 410 + k * 20));
  }
  sm.appendMessage(makeAssistant("Done", { ts: 500 }));

  const snap = buildContextBreakdownSnapshot(sm, { contextWindow: 100_000, locale: "en" });
  // Pure JSON round-trip check
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  assert.deepEqual(
    snap.segments.map((s) => s.key),
    [...CONTEXT_BREAKDOWN_SEGMENT_KEYS],
  );

  const byKey = new Map(snap.segments.map((s) => [s.key, s]));
  assert.ok(byKey.get("system_tools")!.tokens > 0, "system_tools must count system message");
  assert.equal(byKey.get("folded")!.tokens, 12, "folded must count active fold summaryTokens");
  assert.ok(byKey.get("selected_or_heavy")!.tokens > 0, "selected_or_heavy must capture >24k tool output");
  assert.ok(byKey.get("normal_history")!.tokens > 0, "normal_history must capture regular history");
  assert.ok(byKey.get("active_tail")!.tokens > 0, "active_tail must capture K=4 protected tail");
  assert.equal(snap.heavyOutputCount, 1);
  assert.equal(snap.hasSelection, false);
  assert.equal(snap.usedProviderUsage, false);
  assert.equal(snap.calibrationDeltaTokens, 0);

  const sumTokens = snap.segments.reduce((s, seg) => s + seg.tokens, 0);
  const sumRatios = snap.segments.reduce((s, seg) => s + seg.ratio, 0);
  assert.equal(sumTokens, snap.totalTokens);
  assert.ok(Math.abs(sumRatios - 1) < 1e-6);

  // Explicit selection overrides heavy bucket cleanly
  const selSnap = buildContextBreakdownSnapshot(sm, {
    contextWindow: 100_000,
    selectedRange: { startId: normU, endId: normA },
    locale: "zh",
  });
  assert.equal(selSnap.hasSelection, true);
  assert.ok(selSnap.selectedTokens > 0);
  const selByKey = new Map(selSnap.segments.map((s) => [s.key, s]));
  assert.equal(selByKey.get("selected_or_heavy")!.tokens, selSnap.selectedTokens);
  assert.equal(selByKey.get("selected_or_heavy")!.label, "已选区间");
});

test("buildContextBreakdownSnapshot absorbs positive usedProviderUsage delta into system_tools to match HUD", () => {
  const sm = SessionManager.inMemory("/tmp/sc-cal");
  sm.appendMessage(makeUser("Short prompt", 100));
  sm.appendMessage(makeAssistant("Short reply", { ts: 200, usageTotal: 15_000 }));

  const analysis = analyzeBranch(sm);
  const wm = estimateWorkingMemory(sm, analysis, 100_000);
  const snap = buildContextBreakdownSnapshot(sm, { contextWindow: 100_000 });
  assert.equal(snap.usedProviderUsage, true);
  assert.ok(snap.calibrationDeltaTokens > 0, "positive usage delta must be recorded");
  assert.equal(snap.totalTokens, wm.estimatedTokens, "totalTokens must align with HUD watermark");
  assert.equal(snap.totalTokens, 15_000, "totalTokens must align with provider usage watermark");
  const sysSeg = snap.segments.find((s) => s.key === "system_tools")!;
  assert.equal(sysSeg.tokens, snap.calibrationDeltaTokens);

  const reportEn = formatContextBreakdownReport(snap, { width: 80, locale: "en" });
  const reportZh = formatContextBreakdownReport(snap, { width: 80, locale: "zh" });
  assert.match(reportEn, /usage/);
  assert.match(reportEn, /calibrated \+~\d+ tok into System \+ Tools/);
  assert.match(reportZh, /校准并入系统与工具/);
});

test("compaction.systemMessage is counted without double-counting superseded root system message", () => {
  const sm = SessionManager.inMemory("/tmp/sc-comp-sys");
  sm.appendMessage(makeSystem("Old long system prompt ".repeat(40), 10));
  const u1 = sm.appendMessage(makeUser("Earlier question", 20));
  sm.appendMessage(makeAssistant("Earlier answer", { ts: 30 }));
  const sysMsg = makeSystem("Compact active system message", 40);
  // Simulate Pi compaction entry carrying a top-level updated systemMessage
  const compId = sm.appendCompaction("Summary text", u1, 500);
  const compEntry = sm.getEntry(compId) as Record<string, unknown> | undefined;
  assert.ok(compEntry);
  compEntry.systemMessage = sysMsg;
  sm.appendMessage(makeUser("Post compaction question", 60));
  sm.appendMessage(makeAssistant("Post compaction answer", { ts: 70 }));

  const snap = buildContextBreakdownSnapshot(sm);
  const sysTokens = snap.segments.find((s) => s.key === "system_tools")!.tokens;
  assert.ok(sysTokens > 0);
  assert.ok(sysTokens < 40, `expected only compacted systemMessage (~8 tok), got ${sysTokens}`);
});

test("self-compaction extension registers frozen read-only SPI, updates status bar, renders /self-compact bars, and cleans up", async () => {
  const sm = SessionManager.inMemory("/tmp/sc-spi");
  const u1 = sm.appendMessage(makeUser("Step 1", 100));
  const a1 = sm.appendMessage(makeAssistant("Reply 1", { ts: 110 }));
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    version: 1,
    batchId: "batch-spi-1",
    createdAt: new Date(120).toISOString(),
    induction: "fold step 1",
    ranges: [
      {
        startId: u1,
        endId: a1,
        summary: "Step 1 folded summary",
        originalEntryCount: 2,
        originalTokens: 100,
        summaryTokens: 15,
      },
    ],
  });
  sm.appendMessage(makeUser("Step 2", 200));
  sm.appendMessage(makeAssistant("Reply 2", { ts: 210, usageTotal: 4200 }));

  const registry = globalThis as Record<symbol, unknown>;
  const prev = registry[SELF_COMPACTION_SPI_SYMBOL];
  const h = createMockHarness(sm, 100_000);
  try {
    createSelfCompactionExtension()(h.pi);
    const spi = registry[SELF_COMPACTION_SPI_SYMBOL] as SelfCompactionReadOnlySpi | undefined;
    assert.ok(spi, "SPI must be registered on Symbol.for('pi.selfCompaction.spi.v1')");
    assert.equal(Object.isFrozen(spi), true, "SPI handle must be read-only frozen");
    assert.equal(typeof spi.getContextBreakdownSnapshot, "function");
    assert.equal(spi.getContextBreakdownSnapshot!(), undefined, "no snapshot before session_start");

    await h.emit("session_start", {});
    const snap = spi.getContextBreakdownSnapshot!();
    assert.ok(snap);
    assert.equal(snap.totalTokens, 4200);
    assert.equal(snap.usedProviderUsage, true);
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);

    // Compact status bar updated
    const lastStatus = h.statuses.at(-1);
    assert.equal(lastStatus?.key, "self-compaction");
    assert.ok(typeof lastStatus?.text === "string" && lastStatus.text.includes("usage"));
    assert.ok(visibleWidth(lastStatus!.text!) <= 80);

    // /self-compact status includes breakdown bar
    await h.runCommand("self-compact", "status");
    const statusText = h.notifications.at(-1)!.message;
    assert.match(statusText, /\[[█▓▒░·]{12,20}\]/);
    assert.match(statusText, /4\.2k\/100\.0k/);

    // /self-compact unfold last includes compact confirmation bar
    await h.runCommand("self-compact", "unfold last");
    const unfoldText = h.notifications.at(-1)!.message;
    assert.match(unfoldText, /batch-spi-1/);
    assert.match(unfoldText, /\[[█▓▒░·]{12,20}\]/);

    // session_shutdown clears status & removes only its own handle
    await h.emit("session_shutdown", {});
    assert.equal(h.statuses.at(-1)?.text, undefined);
    assert.equal(registry[SELF_COMPACTION_SPI_SYMBOL], undefined);

    // Disposer must not clobber a newer registered SPI handle
    const disposeOld = registerSelfCompactionSpi(() => ({ sessionManager: undefined }));
    const disposeNew = registerSelfCompactionSpi(() => ({ sessionManager: sm }));
    const newer = registry[SELF_COMPACTION_SPI_SYMBOL];
    disposeOld();
    assert.equal(registry[SELF_COMPACTION_SPI_SYMBOL], newer);
    disposeNew();
    assert.equal(registry[SELF_COMPACTION_SPI_SYMBOL], undefined);
  } finally {
    if (prev === undefined) delete registry[SELF_COMPACTION_SPI_SYMBOL];
    else registry[SELF_COMPACTION_SPI_SYMBOL] = prev;
  }
});

test("self-compaction block bar scales 12..20 cells, falls back cleanly on narrow screens, and fits visibleWidth in en/zh", () => {
  const sm = SessionManager.inMemory("/tmp/sc-widths");
  sm.appendMessage(makeSystem("System prompt"));
  sm.appendMessage(makeUser("History user message"));
  sm.appendMessage(makeAssistant("History assistant message", { usageTotal: 12_300 }));
  const snap = buildContextBreakdownSnapshot(sm, { contextWindow: 200_000 });

  assert.equal(resolveBreakdownBarCells(32), 0);
  assert.equal(resolveBreakdownBarCells(39), 0);
  assert.equal(resolveBreakdownBarCells(40), 12);
  assert.equal(resolveBreakdownBarCells(55), 12);
  assert.equal(resolveBreakdownBarCells(56), 16);
  assert.equal(resolveBreakdownBarCells(79), 16);
  assert.equal(resolveBreakdownBarCells(80), 20);
  assert.equal(resolveBreakdownBarCells(120), 20);

  assert.equal(renderBreakdownUnicodeBar(snap, 12).length, 12);
  assert.equal(renderBreakdownUnicodeBar(snap, 16).length, 16);
  assert.equal(renderBreakdownUnicodeBar(snap, 20).length, 20);

  for (const locale of ["en", "zh"] as const) {
    for (const width of [24, 36, 40, 56, 80, 120]) {
      const status = formatContextBreakdownCompactStatus(snap, { width, locale });
      assert.ok(visibleWidth(status) <= width, `compact status overflow (${locale}, w=${width}): "${status}"`);
      if (width < 40) {
        assert.doesNotMatch(status, /\[[█▓▒░·]+\]/, "narrow screen must use text-only fallback");
      } else {
        assert.match(status, /\[[█▓▒░·]{12,20}\]/);
      }
      const report = formatContextBreakdownReport(snap, { width, locale });
      for (const line of report.split("\n")) {
        assert.ok(visibleWidth(line) <= width, `report line overflow (${locale}, w=${width}): "${line}"`);
      }
    }
  }
});

test("self-compaction does not register SPI when PI_SELF_COMPACTION_DISABLED=1", () => {
  const prevEnv = process.env.PI_SELF_COMPACTION_DISABLED;
  const registry = globalThis as Record<symbol, unknown>;
  const prevSpi = registry[SELF_COMPACTION_SPI_SYMBOL];
  delete registry[SELF_COMPACTION_SPI_SYMBOL];
  process.env.PI_SELF_COMPACTION_DISABLED = "1";
  try {
    const sm = SessionManager.inMemory("/tmp/sc-disabled");
    const h = createMockHarness(sm);
    createSelfCompactionExtension()(h.pi);
    assert.equal(registry[SELF_COMPACTION_SPI_SYMBOL], undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.PI_SELF_COMPACTION_DISABLED;
    else process.env.PI_SELF_COMPACTION_DISABLED = prevEnv;
    if (prevSpi === undefined) delete registry[SELF_COMPACTION_SPI_SYMBOL];
    else registry[SELF_COMPACTION_SPI_SYMBOL] = prevSpi;
  }
});
