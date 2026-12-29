import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  isFocusable,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { EnhancedTreeSelectorComponent } from "../src/enhanced-tree-ui.ts";
import { formatPendingPseudoCompactAboveEditor } from "../src/pseudo-compact.ts";
import {
  buildRangeCompressionProjection,
  estimateContextBreakdownLocal,
  estimateSummaryTokensForRange,
  readSelfCompactionBreakdownSnapshot,
  resolveContextBreakdownSnapshot,
  resolveSnappedRange,
  SELF_COMPACTION_SPI_SYMBOL,
} from "../src/range-compaction.ts";
import { getMessages } from "../src/i18n/index.ts";

function createStubTheme(): Theme {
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

function makeAssistant(text: string, ts = 200): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

function withSpi<T>(spi: unknown, fn: () => T): T {
  const registry = globalThis as Record<symbol, unknown>;
  const prev = registry[SELF_COMPACTION_SPI_SYMBOL];
  if (spi === undefined) delete registry[SELF_COMPACTION_SPI_SYMBOL];
  else registry[SELF_COMPACTION_SPI_SYMBOL] = spi;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete registry[SELF_COMPACTION_SPI_SYMBOL];
    else registry[SELF_COMPACTION_SPI_SYMBOL] = prev;
  }
}

test("estimateSummaryTokensForRange implements exact E_summary formula and R <= 4000 boundary", () => {
  const cases = [
    { r: 0, summary: 0, saved: 0, limited: true },
    { r: 500, summary: 500, saved: 0, limited: true },
    { r: 800, summary: 800, saved: 0, limited: true },
    { r: 2000, summary: 800, saved: 1200, limited: true },
    { r: 4000, summary: 800, saved: 3200, limited: true },
    { r: 4001, summary: 800, saved: 3201, limited: false },
    { r: 10_000, summary: 800, saved: 9200, limited: false },
    { r: 25_000, summary: 2000, saved: 23_000, limited: false },
    { r: 60_000, summary: 4000, saved: 56_000, limited: false },
  ];
  for (const c of cases) {
    const out = estimateSummaryTokensForRange(c.r);
    assert.equal(out.rangeTokens, c.r, `R=${c.r}`);
    assert.equal(out.estimatedSummaryTokens, c.summary, `E_summary for R=${c.r}`);
    assert.equal(out.savedTokens, c.saved, `saved for R=${c.r}`);
    assert.equal(out.limitedBenefit, c.limited, `limitedBenefit for R=${c.r}`);
  }
});

test("SPI weak probe consumes valid snapshot and silently falls back to local estimateTokens when absent/invalid/throwing", () => {
  const sm = SessionManager.inMemory("/tmp/et-spi");
  sm.appendMessage({ role: "user", content: "First premise for local estimate", timestamp: 1 });
  sm.appendMessage(makeAssistant("First reply for local estimate", 2));
  sm.appendMessage({ role: "user", content: "Second prompt", timestamp: 3 });
  sm.appendMessage(makeAssistant("Second reply", 4));
  const branch = sm.getBranch();

  // 1. Absent SPI -> local fallback
  withSpi(undefined, () => {
    assert.equal(readSelfCompactionBreakdownSnapshot(), undefined);
    const resolved = resolveContextBreakdownSnapshot(branch, { contextWindow: 100_000 });
    assert.equal(resolved.source, "local");
    assert.equal(resolved.usedProviderUsage, false);
    assert.ok(resolved.totalTokens > 0);
    assert.equal(resolved.segments.length, 5);
    assert.equal(
      resolved.segments.reduce((s, seg) => s + seg.tokens, 0),
      resolved.totalTokens,
    );
  });

  // 2. Throwing SPI -> silent local fallback
  withSpi(
    {
      getContextBreakdownSnapshot() {
        throw new Error("boom");
      },
    },
    () => {
      assert.equal(readSelfCompactionBreakdownSnapshot(), undefined);
      const resolved = resolveContextBreakdownSnapshot(branch);
      assert.equal(resolved.source, "local");
    },
  );

  // 3. Empty/malformed SPI return -> silent local fallback
  withSpi({ getContextBreakdownSnapshot: () => ({ totalTokens: 100, segments: [] }) }, () => {
    assert.equal(readSelfCompactionBreakdownSnapshot(), undefined);
    const resolved = resolveContextBreakdownSnapshot(branch);
    assert.equal(resolved.source, "local");
  });

  // 4. Valid SPI hit -> source="spi", preserves usedProviderUsage & calibrationDeltaTokens
  const mockSnapshot = {
    version: 1,
    totalTokens: 50_000,
    rawSegmentSum: 10_000,
    contextWindow: 100_000,
    percent: 50,
    usedProviderUsage: true,
    calibrationDeltaTokens: 40_000,
    hasSelection: false,
    segments: [
      { key: "system_tools", tokens: 42_000, ratio: 0.84 },
      { key: "folded", tokens: 1000, ratio: 0.02 },
      { key: "selected_or_heavy", tokens: 2000, ratio: 0.04 },
      { key: "normal_history", tokens: 4000, ratio: 0.08 },
      { key: "active_tail", tokens: 1000, ratio: 0.02 },
    ],
  };
  withSpi({ getContextBreakdownSnapshot: () => mockSnapshot }, () => {
    const resolved = resolveContextBreakdownSnapshot(branch, { contextWindow: 100_000 });
    assert.equal(resolved.source, "spi");
    assert.equal(resolved.usedProviderUsage, true);
    assert.equal(resolved.totalTokens, 50_000);
    assert.equal(resolved.calibrationDeltaTokens, 40_000);
  });
});

test("buildRangeCompressionProjection isolates range when SPI ignores selectedEntryIds and computes accurate dual bars", () => {
  const sm = SessionManager.inMemory("/tmp/et-proj");
  const u1 = sm.appendMessage({ role: "user", content: "A".repeat(24_000), timestamp: 1 });
  const a1 = sm.appendMessage(makeAssistant("B".repeat(24_000), 2));
  sm.appendMessage({ role: "user", content: "Recent turn", timestamp: 3 });
  sm.appendMessage(makeAssistant("Recent reply", 4));
  const branch = sm.getBranch();

  const range = resolveSnappedRange(branch, u1, a1);
  assert.equal(range.valid, true);
  if (!range.valid) return;
  assert.ok(range.estimatedTokens > 4000);

  // Local fallback projection
  withSpi(undefined, () => {
    const proj = buildRangeCompressionProjection(branch, range, { contextWindow: 100_000 });
    assert.equal(proj.source, "local");
    assert.equal(proj.limitedBenefit, false);
    assert.equal(proj.before.hasSelection, true);
    assert.equal(proj.after.hasSelection, false);
    const beforeSel = proj.before.segments.find((s) => s.key === "selected_or_heavy")!.tokens;
    const afterSel = proj.after.segments.find((s) => s.key === "selected_or_heavy")!.tokens;
    const beforeFold = proj.before.segments.find((s) => s.key === "folded")!.tokens;
    const afterFold = proj.after.segments.find((s) => s.key === "folded")!.tokens;
    assert.equal(beforeSel, proj.rangeTokens);
    assert.equal(afterSel, 0);
    assert.equal(afterFold, beforeFold + proj.estimatedSummaryTokens);
    assert.equal(proj.before.totalTokens - proj.after.totalTokens, proj.savedTokens);
  });

  // Minimal SPI that ignores selectedEntryIds still isolates R safely
  withSpi(
    {
      getContextBreakdownSnapshot: () => ({
        version: 1,
        totalTokens: 30_000,
        contextWindow: 100_000,
        usedProviderUsage: true,
        hasSelection: false,
        segments: [
          { key: "system_tools", tokens: 4000, ratio: 0 },
          { key: "folded", tokens: 1000, ratio: 0 },
          { key: "selected_or_heavy", tokens: 0, ratio: 0 },
          { key: "normal_history", tokens: 23_000, ratio: 0 },
          { key: "active_tail", tokens: 2000, ratio: 0 },
        ],
      }),
    },
    () => {
      const proj = buildRangeCompressionProjection(branch, range, { contextWindow: 100_000 });
      assert.equal(proj.source, "spi");
      assert.equal(proj.before.usedProviderUsage, true);
      assert.equal(proj.before.hasSelection, true);
      assert.equal(
        proj.before.segments.find((s) => s.key === "selected_or_heavy")!.tokens,
        range.estimatedTokens,
      );
      assert.equal(proj.after.segments.find((s) => s.key === "selected_or_heavy")!.tokens, 0);
    },
  );
});

test("EnhancedTreeSelectorComponent renders 5-segment overview bar, Before->After(est.) dual bars, R<=4000 hint, en/zh & narrow width safety", () => {
  const sm = SessionManager.inMemory("/tmp/et-ui-bars");
  const u1 = sm.appendMessage({ role: "user", content: "Small range start", timestamp: 1 });
  const a1 = sm.appendMessage(makeAssistant("Small range reply", 2));
  sm.appendMessage({ role: "user", content: "Tail prompt", timestamp: 3 });
  sm.appendMessage(makeAssistant("Tail reply", 4));
  const keybindings = getKeybindings() as unknown as KeybindingsManager;

  // Test both English and Chinese locales across narrow & wide terminals
  withSpi(undefined, () => {
    for (const locale of ["en", "zh"] as const) {
      const msg = getMessages(locale);
      const component = new EnhancedTreeSelectorComponent(
        sm.getTree(),
        sm.getLeafId(),
        sm.getBranch(),
        30,
        createStubTheme(),
        keybindings,
        () => {},
        undefined,
        u1,
        "default",
        undefined,
        100_000,
        locale,
      );
      assert.equal(isFocusable(component), true);
      component.focused = true;
      assert.equal(component.focused, true);

      // Select small range u1..a1 (R <= 4000)
      component.handleInput("\t"); // anchor at u1
      component.handleInput("\x1b[B"); // move to a1
      assert.equal(component.getTreeList().getSelectedNode()?.entry.id, a1);

      const wideLines = component.render(120).map((l) => stripTerminalSequences(l));
      const wideBlob = wideLines.join("\n");
      assert.ok(wideBlob.includes(msg.breakdownLabel));
      assert.ok(wideBlob.includes(msg.breakdownBeforeLabel));
      assert.ok(wideBlob.includes(msg.breakdownAfterEstLabel));
      assert.match(wideBlob, /est\./);
      assert.ok(wideBlob.includes(msg.breakdownLegend));
      assert.ok(
        wideBlob.includes(locale === "zh" ? "压缩收益有限" : "compaction benefit is limited"),
        `expected limited-benefit warning for R <= 4000 (${locale})`,
      );

      for (const width of [32, 36, 40, 56, 80, 120]) {
        const rendered = component.render(width);
        for (const line of rendered) {
          assert.ok(
            visibleWidth(line) <= width,
            `line overflow (${locale}, w=${width}): "${stripTerminalSequences(line)}"`,
          );
        }
      }
    }
  });

  // Large range (R > 4000) must NOT show the limited-benefit warning
  const smLarge = SessionManager.inMemory("/tmp/et-ui-large");
  const lu1 = smLarge.appendMessage({ role: "user", content: "L".repeat(20_000), timestamp: 1 });
  const la1 = smLarge.appendMessage(makeAssistant("M".repeat(20_000), 2));
  smLarge.appendMessage({ role: "user", content: "Tail", timestamp: 3 });
  smLarge.appendMessage(makeAssistant("Tail reply", 4));
  withSpi(undefined, () => {
    const comp = new EnhancedTreeSelectorComponent(
      smLarge.getTree(),
      smLarge.getLeafId(),
      smLarge.getBranch(),
      30,
      createStubTheme(),
      keybindings,
      () => {},
      undefined,
      lu1,
      "default",
      undefined,
      100_000,
      "en",
    );
    comp.handleInput("\t");
    comp.handleInput("\x1b[B");
    assert.equal(comp.getTreeList().getSelectedNode()?.entry.id, la1);
    const text = comp.render(120).map((l) => stripTerminalSequences(l)).join("\n");
    assert.match(text, /Before:/);
    assert.match(text, /After \(est\.\):/);
    assert.doesNotMatch(text, /compaction benefit is limited/);
  });

  // Pending prune aboveEditor notice must remain untouched (no breakdown glyphs/bars)
  const notice = formatPendingPseudoCompactAboveEditor({ pendingCount: 2, deferredByDraft: true });
  assert.ok(notice);
  assert.doesNotMatch(notice, /[█▓▒░]{2,}|\[[█▓▒░·]+\]/);
  assert.doesNotMatch(notice, /Before:|After \(est\.\):|压缩前|压缩后/);

  // Guard: local estimate returns 0-safe snapshot on empty entries
  const emptySnap = estimateContextBreakdownLocal([]);
  assert.equal(emptySnap.totalTokens, 0);
  assert.equal(emptySnap.segments.length, 5);
});

test("enhanced-tree source files have zero cross-package imports from self-compaction", () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(srcDir);
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    assert.doesNotMatch(
      content,
      /from\s+["'][^"']*self-compaction/,
      `${file} must not directly import self-compaction`,
    );
  }
});
