import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createHandbookEditorOverlay, EXPLORATION_TRAIL_COLD_THRESHOLD } from "../src/index.ts";
import { getMessages } from "../src/i18n/index.ts";
import { createIdentityTheme } from "./test-harness.ts";

/** ANSI-emitting theme so color assertions run against real SGR codes while visibleWidth stays intact. */
function createAnsiTheme(): Theme {
  const fgCode: Record<string, string> = {
    accent: "36",
    success: "32",
    warning: "33",
    error: "31",
    muted: "90",
    dim: "2",
    borderAccent: "34",
    borderMuted: "90",
  };
  return {
    fg: (color: string, text: string) => `\x1b[${fgCode[color] ?? "37"}m${text}\x1b[39m`,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    italic: (text: string) => text,
    underline: (text: string) => text,
    inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

function assertClosedBoxDimensions(rows: string[], expectedWidth: number): void {
  assert.ok(rows.length >= 7, `Expected >= 7 rows, got ${rows.length}`);
  const plainRows = rows.map((r) => stripTerminalSequences(r));

  for (let i = 0; i < rows.length; i++) {
    assert.equal(
      visibleWidth(rows[i]!),
      expectedWidth,
      `Row ${i} visibleWidth mismatch: got ${visibleWidth(rows[i]!)}, expected ${expectedWidth}. Row=${JSON.stringify(plainRows[i])}`,
    );
  }

  assert.ok(plainRows[0]!.startsWith("╭") && plainRows[0]!.endsWith("╮"), "Top border must close");
  assert.ok(plainRows[2]!.startsWith("├") && plainRows[2]!.endsWith("┤"), "Header separator must close");
  assert.ok(
    plainRows[plainRows.length - 3]!.startsWith("├") &&
      plainRows[plainRows.length - 3]!.endsWith("┤"),
    "Footer separator must close",
  );
  assert.ok(
    plainRows[plainRows.length - 1]!.startsWith("╰") && plainRows[plainRows.length - 1]!.endsWith("╯"),
    "Bottom border must close",
  );

  for (let i = 1; i < plainRows.length - 1; i++) {
    if (i === 2 || i === plainRows.length - 3) continue;
    assert.ok(
      plainRows[i]!.startsWith("│ ") && plainRows[i]!.endsWith(" │"),
      `Row ${i} must have closed vertical borders: ${JSON.stringify(plainRows[i])}`,
    );
  }
}

function rawLines(overlay: ReturnType<typeof createHandbookEditorOverlay>): string[] {
  return [...(overlay as unknown as { lines: string[] }).lines];
}

const SAMPLE_HANDBOOK = [
  "# Branch Handbook",
  "",
  "## Exploration Trail",
  "",
  "- [P0] Critical invariant",
  "",
  "## Amended by user",
  "",
  "- [user] standing rule",
  "",
].join("\n");

describe("M10.13 U3: /handbook overlay visual upgrade (quota bar, virtual suffixes, footer hint)", () => {
  it("renders a 10-cell quota bar beside chars: N/10000 on wide screens, falls back to plain text on narrow screens, and adds zero height", () => {
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
      theme: createIdentityTheme(),
      initialText: "a".repeat(5000),
      onSave: () => {},
      done: () => {},
    });

    const wideRows = overlay.render(100); // contentWidth 96 >= 70
    assertClosedBoxDimensions(wideRows, 100);
    const wideHeader = stripTerminalSequences(wideRows[1]!);
    assert.match(wideHeader, /chars: 5000\/10000/);
    assert.match(wideHeader, /\[▓{5}░{5}\] 50%/);

    // contentWidth 66 (< 70) and 52 (< 70) fall back to plain text with no bar glyphs.
    for (const width of [70, 56]) {
      const narrowRows = overlay.render(width);
      assertClosedBoxDimensions(narrowRows, width);
      const narrowHeader = stripTerminalSequences(narrowRows[1]!);
      assert.match(narrowHeader, /chars: 5000\/10000/);
      assert.equal(/[▓░]/.test(narrowHeader), false, `width=${width} must not render quota bar`);
      assert.equal(narrowRows.length, wideRows.length, "quota bar must not change overlay height");
    }

    // The header row itself must never wrap or exceed the box width in either mode.
    assert.equal(visibleWidth(overlay.render(56)[1]!), 56);
    assert.equal(visibleWidth(overlay.render(100)[1]!), 100);
  });

  it("keeps >90% warning and >100% error threshold coloring on both the wide quota bar and the narrow plain fallback", () => {
    const theme = createAnsiTheme();
    const headerRaw = (len: number, width: number): string => {
      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
        theme,
        initialText: "a".repeat(len),
        onSave: () => {},
        done: () => {},
      });
      const rows = overlay.render(width);
      assertClosedBoxDimensions(rows, width);
      return rows[1]!;
    };

    // Exactly 90% stays muted; 91% turns warning; >100% turns error.
    assert.ok(
      headerRaw(9000, 120).includes("\x1b[90mchars: 9000/10000 [▓▓▓▓▓▓▓▓▓░] 90%\x1b[39m"),
      "90% should be muted with a 9/10 bar",
    );
    assert.ok(
      headerRaw(9001, 120).includes("\x1b[33mchars: 9001/10000 [▓▓▓▓▓▓▓▓▓░] 90%\x1b[39m"),
      ">90% should be warning",
    );
    assert.ok(
      headerRaw(10001, 120).includes("\x1b[31mchars: 10001/10000 [▓▓▓▓▓▓▓▓▓▓] 100%\x1b[39m"),
      ">100% should be error",
    );

    // Narrow plain fallback keeps the same threshold colors and drops the bar.
    const narrowWarning = headerRaw(9001, 56);
    assert.ok(narrowWarning.includes("\x1b[33mchars: 9001/10000\x1b[39m"));
    assert.equal(/[▓░]/.test(stripTerminalSequences(narrowWarning)), false);
    const narrowError = headerRaw(10001, 56);
    assert.ok(narrowError.includes("\x1b[31mchars: 10001/10000\x1b[39m"));
    assert.equal(/[▓░]/.test(stripTerminalSequences(narrowError)), false);
  });

  it("flips the virtual ## Exploration Trail suffix exactly at the 1500-char HOT/COLD boundary", () => {
    assert.equal(EXPLORATION_TRAIL_COLD_THRESHOLD, 1500);
    const trailRow = (bodyChars: number): string => {
      const initialText = [
        "# Branch Handbook",
        "",
        "## Exploration Trail",
        "",
        `- ${"a".repeat(bodyChars - 2)}`,
        "",
      ].join("\n");
      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
        theme: createIdentityTheme(),
        initialText,
        locale: "en",
        onSave: () => {},
        done: () => {},
      });
      const rows = overlay.render(100);
      assertClosedBoxDimensions(rows, 100);
      return rows.map((r) => stripTerminalSequences(r)).find((r) => r.includes("## Exploration Trail"))!;
    };

    const atThreshold = trailRow(1500);
    assert.ok(atThreshold.includes("1500 chars · HOT"), `got: ${JSON.stringify(atThreshold)}`);
    assert.equal(atThreshold.includes("COLD"), false);

    const overThreshold = trailRow(1501);
    assert.ok(overThreshold.includes("1501 chars · COLD >1500"), `got: ${JSON.stringify(overThreshold)}`);
    assert.equal(overThreshold.includes("HOT"), false);
  });

  it("updates HOT -> COLD >1500 in real time while editing, without mutating this.lines or getText(), and keeps heading-line cursor/edit/save safe", () => {
    const base = [
      "# Branch Handbook",
      "",
      "## Exploration Trail",
      "",
      "- short finding",
      "",
      "## Amended by user",
      "",
      "- standing user rule",
      "",
    ].join("\n");

    const saved: string[] = [];
    const doneValues: Array<string | undefined> = [];
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
      theme: createIdentityTheme(),
      initialText: base,
      locale: "en",
      onSave: (text) => {
        saved.push(text);
      },
      done: (res) => {
        doneValues.push(res);
      },
    });
    overlay.focused = true;

    const linesBefore = rawLines(overlay);
    const hotRows = overlay.render(100);
    assertClosedBoxDimensions(hotRows, 100);
    const hotRow = hotRows
      .map((r) => stripTerminalSequences(r))
      .find((r) => r.includes("## Exploration Trail"))!;
    assert.ok(hotRow.includes("15 chars · HOT"), `got: ${JSON.stringify(hotRow)}`);
    assert.equal(hotRow.includes("COLD"), false);

    // Zero pollution after virtual rendering: buffer text and internal lines are byte-identical.
    assert.equal(overlay.getText(), base);
    assert.deepEqual(rawLines(overlay), linesBefore);
    assert.equal(overlay.getText().includes("HOT"), false);

    // Move into the Exploration Trail section and paste >1500 chars of body text.
    for (let i = 0; i < 4; i++) overlay.handleInput("\x1b[B"); // Down x4 -> line 4
    overlay.handleInput("\x1b[F"); // End of "- short finding"
    overlay.handleInput("\r"); // split line -> new empty line 5
    overlay.handleInput(`\x1b[200~${"x".repeat(1600)}\x1b[201~`);

    const coldRows = overlay.render(100);
    assertClosedBoxDimensions(coldRows, 100);
    const coldRow = coldRows
      .map((r) => stripTerminalSequences(r))
      .find((r) => r.includes("## Exploration Trail"))!;
    assert.ok(coldRow.includes("1616 chars · COLD >1500"), `got: ${JSON.stringify(coldRow)}`);
    assert.equal(coldRow.includes("HOT"), false);

    const expectedAfterPaste = [
      "# Branch Handbook",
      "",
      "## Exploration Trail",
      "",
      "- short finding",
      "x".repeat(1600),
      "",
      "## Amended by user",
      "",
      "- standing user rule",
      "",
    ].join("\n");
    assert.equal(overlay.getText(), expectedAfterPaste);
    assert.equal(rawLines(overlay).includes("## Exploration Trail"), true);
    assert.equal(overlay.getText().includes("COLD >1500"), false);
    assert.equal(overlay.getText().includes("🔒"), false);
    assert.equal(overlay.getText().includes("protected"), false);

    // Move the cursor onto the Exploration Trail heading line: inverse cursor cell + marker still work.
    for (let i = 0; i < 3; i++) overlay.handleInput("\x1b[A"); // Up x3 -> line 2
    assert.equal(overlay.getCursorPosition().line, 2);
    overlay.handleInput("\x1b[H"); // Home -> col 0
    assert.deepEqual(overlay.getCursorPosition(), { line: 2, col: 0 });
    const headingCursorRows = overlay.render(100);
    assertClosedBoxDimensions(headingCursorRows, 100);
    const headingCursorRow = headingCursorRows.find((r) => r.includes("\x1b[7m#\x1b[27m"))!;
    assert.ok(headingCursorRow, "cursor cell must render inverse video on the heading line");
    assert.ok(headingCursorRows.some((r) => r.includes(CURSOR_MARKER)), "focused overlay emits CURSOR_MARKER");
    assert.ok(
      stripTerminalSequences(headingCursorRow).includes("1616 chars · COLD >1500"),
      "virtual suffix stays visible while cursor sits on the heading line",
    );

    // Edit at the end of the heading line, then revert with backspace: text is clean and suffix returns.
    overlay.handleInput("\x1b[F"); // End
    assert.deepEqual(overlay.getCursorPosition(), { line: 2, col: 20 });
    overlay.handleInput(" X");
    assert.equal(overlay.getText().includes("## Exploration Trail X\n"), true);
    const editedRows = overlay.render(100);
    assertClosedBoxDimensions(editedRows, 100);
    const editedPlain = editedRows.map((r) => stripTerminalSequences(r)).join("\n");
    assert.equal(editedPlain.includes("COLD >1500"), false, "non-heading line loses the virtual suffix");
    assert.equal(overlay.getText().includes("COLD >1500"), false);

    overlay.handleInput("\x7f");
    overlay.handleInput("\x7f");
    assert.equal(overlay.getText(), expectedAfterPaste);
    const revertedRows = overlay.render(100);
    assertClosedBoxDimensions(revertedRows, 100);
    assert.ok(
      revertedRows
        .map((r) => stripTerminalSequences(r))
        .some((r) => r.includes("## Exploration Trail") && r.includes("1616 chars · COLD >1500")),
      "suffix returns once the heading text is restored",
    );

    // Ctrl+S saves the exact buffer text with zero virtual content.
    overlay.handleInput("\x13");
    assert.equal(saved.length, 1);
    assert.equal(saved[0], expectedAfterPaste);
    assert.deepEqual(doneValues, [expectedAfterPaste]);
    assert.equal(saved[0]!.includes("HOT"), false);
    assert.equal(saved[0]!.includes("COLD"), false);
    assert.equal(saved[0]!.includes("🔒"), false);
  });

  it("renders warning-colored Amended by user heading with the 🔒 lock suffix and lightly colors [P0] without breaking cursor inverse", () => {
    const theme = createAnsiTheme();
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
      theme,
      initialText: SAMPLE_HANDBOOK,
      locale: "en",
      onSave: () => {},
      done: () => {},
    });
    overlay.focused = true;

    const rows = overlay.render(120);
    assertClosedBoxDimensions(rows, 120);
    const plain = rows.map((r) => stripTerminalSequences(r));

    const p0Idx = plain.findIndex((r) => r.includes("- [P0] Critical invariant"));
    assert.ok(p0Idx > 0, "P0 line must be visible");
    const p0Raw = rows[p0Idx]!;
    assert.ok(p0Raw.includes("\x1b[32m[\x1b[39m\x1b[0m"), "P0 '[' should be success-colored");
    assert.ok(p0Raw.includes("\x1b[32mP\x1b[39m\x1b[0m"), "P0 'P' should be success-colored");
    assert.ok(p0Raw.includes("\x1b[32m0\x1b[39m\x1b[0m"), "P0 '0' should be success-colored");
    assert.ok(p0Raw.includes("\x1b[32m]\x1b[39m\x1b[0m"), "P0 ']' should be success-colored");
    assert.equal(p0Raw.includes("\x1b[7m"), false, "non-cursor P0 line has no inverse video");

    const amendedIdx = plain.findIndex((r) => r.includes("## Amended by user"));
    assert.ok(amendedIdx > 0, "Amended heading must be visible");
    const amendedRaw = rows[amendedIdx]!;
    assert.ok(amendedRaw.includes("\x1b[33m#\x1b[39m\x1b[0m"), "Amended heading cells use warning color");
    assert.ok(plain[amendedIdx]!.includes("🔒 protected (allowUserAmended)"));
    assert.ok(amendedRaw.includes("\x1b[33m  🔒 protected (allowUserAmended)\x1b[39m"));

    // Zero pollution: virtual suffix and per-cell coloring never touch the buffer.
    assert.equal(overlay.getText(), SAMPLE_HANDBOOK);
    assert.deepEqual(rawLines(overlay), SAMPLE_HANDBOOK.split("\n"));

    // Move cursor onto the [P0] tag: cursor cell switches to inverse video, other cells keep success color.
    for (let i = 0; i < 4; i++) overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[C");
    overlay.handleInput("\x1b[C"); // col 2 -> '['
    assert.deepEqual(overlay.getCursorPosition(), { line: 4, col: 2 });
    const cursorRows = overlay.render(120);
    assertClosedBoxDimensions(cursorRows, 120);
    const cursorP0Raw = cursorRows[p0Idx]!;
    assert.ok(cursorP0Raw.includes("\x1b[7m[\x1b[27m"), "cursor cell inside [P0] uses inverse video");
    assert.equal(cursorP0Raw.includes("\x1b[32m[\x1b[39m"), false, "cursor cell is not double-styled");
    assert.ok(cursorP0Raw.includes("\x1b[32mP\x1b[39m\x1b[0m"), "non-cursor P0 cells stay success-colored");

    // Move cursor onto the Amended heading line: inverse cursor cell plus warning-colored neighbors.
    for (let i = 0; i < 2; i++) overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[H"); // Home
    assert.deepEqual(overlay.getCursorPosition(), { line: 6, col: 0 });
    const amendedCursorRows = overlay.render(120);
    assertClosedBoxDimensions(amendedCursorRows, 120);
    const amendedCursorRaw = amendedCursorRows[amendedIdx]!;
    assert.ok(amendedCursorRaw.includes("\x1b[7m#\x1b[27m"));
    assert.ok(amendedCursorRaw.includes("\x1b[33m#\x1b[39m\x1b[0m"), "remaining heading cells stay warning-colored");
    assert.ok(stripTerminalSequences(amendedCursorRaw).includes("🔒 protected (allowUserAmended)"));
  });

  it("localizes en/zh virtual suffixes and footer hint and keeps every border row exactly equal-width across narrow/wide terminals", () => {
    for (const locale of ["en", "zh"] as const) {
      const msgs = getMessages(locale);
      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
        theme: createAnsiTheme(),
        initialText: SAMPLE_HANDBOOK,
        locale,
        onSave: () => {},
        done: () => {},
      });

      for (const width of [56, 80, 100, 120]) {
        const rows = overlay.render(width);
        assertClosedBoxDimensions(rows, width);
        for (const row of rows) {
          assert.equal(visibleWidth(row), width, `locale=${locale} width=${width} row width mismatch`);
        }
      }

      const widePlain = overlay.render(120).map((r) => stripTerminalSequences(r));
      const wideJoined = widePlain.join("\n");
      assert.ok(wideJoined.includes(msgs.editorTrailHot(25)), `locale=${locale} HOT suffix missing`);
      assert.ok(wideJoined.includes(msgs.editorProtectedLock), `locale=${locale} lock suffix missing`);
      const wideFooter = widePlain[widePlain.length - 2]!;
      assert.ok(wideFooter.includes(msgs.editorFooterHint), `locale=${locale} footer hint missing`);

      // Narrow terminals omit the hint without truncating the core key help.
      const narrowPlain = overlay.render(56).map((r) => stripTerminalSequences(r));
      const narrowFooter = narrowPlain[narrowPlain.length - 2]!;
      assert.ok(narrowFooter.includes("Ctrl+S Save"), `locale=${locale} core help must stay visible`);
      assert.equal(narrowFooter.includes(msgs.editorFooterHint), false, `locale=${locale} narrow footer shows no hint`);

      // Long Exploration Trail switches to the localized COLD >1500 suffix with aligned borders.
      const longTrail = SAMPLE_HANDBOOK.replace(
        "- [P0] Critical invariant",
        `- ${"a".repeat(1600)}`,
      );
      const coldOverlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
        theme: createAnsiTheme(),
        initialText: longTrail,
        locale,
        onSave: () => {},
        done: () => {},
      });
      for (const width of [56, 120]) {
        const rows = coldOverlay.render(width);
        assertClosedBoxDimensions(rows, width);
      }
      const coldJoined = coldOverlay.render(120).map((r) => stripTerminalSequences(r)).join("\n");
      assert.ok(coldJoined.includes(msgs.editorTrailCold(1602)), `locale=${locale} COLD suffix missing`);
    }
  });

  it("appends the wide-screen footer hint only in idle state (no error banner, no escConfirmPending)", () => {
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
      theme: createIdentityTheme(),
      initialText: "hello",
      maxChars: 10,
      locale: "en",
      onSave: () => {},
      done: () => {},
    });
    const footerOf = (width: number): string => {
      const rows = overlay.render(width);
      assertClosedBoxDimensions(rows, width);
      return stripTerminalSequences(rows[rows.length - 2]!);
    };

    const wideIdle = footerOf(120);
    assert.ok(wideIdle.includes("Cold >1500 · Protected §5 · Caution §6"));
    assert.ok(wideIdle.includes("Ctrl+S Save"));
    assert.ok(wideIdle.includes("Home/End/PgUp/PgDn"));

    const narrowIdle = footerOf(56);
    assert.ok(narrowIdle.includes("Ctrl+S Save"));
    assert.equal(narrowIdle.includes("Cold >1500"), false);

    // escConfirmPending replaces the hint with the discard confirmation.
    overlay.handleInput("!");
    overlay.handleInput("\x1b");
    const escFooter = footerOf(120);
    assert.ok(escFooter.includes("Unsaved changes"));
    assert.equal(escFooter.includes("Cold >1500"), false);

    // Error banner replaces the hint as well.
    overlay.handleInput("hello world"); // clears escConfirmPending, pushes text over maxChars=10
    overlay.handleInput("\x13"); // Ctrl+S -> over-limit error
    const errorFooter = footerOf(120);
    assert.ok(errorFooter.includes("Cannot save: exceeds limit"));
    assert.equal(errorFooter.includes("Cold >1500"), false);
  });

  it("keeps the 6-row chrome contract (top, header, sep, ..., sep, footer, bottom) across terminal heights", () => {
    const expectedTotalRows = (termRows: number): number => {
      const maxOverlayHeight = Math.max(7, Math.min(Math.floor(termRows * 0.82), termRows - 2));
      const bounded = Math.min(termRows, maxOverlayHeight);
      return Math.max(1, bounded - 6) + 6;
    };

    for (const termRows of [7, 8, 10, 12, 20, 24]) {
      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: termRows, columns: 100 } },
        theme: createIdentityTheme(),
        initialText: SAMPLE_HANDBOOK,
        onSave: () => {},
        done: () => {},
      });
      const rows = overlay.render(100);
      assert.equal(rows.length, expectedTotalRows(termRows), `termRows=${termRows}`);
      assert.ok(rows.length >= 7);
      const plain = rows.map((r) => stripTerminalSequences(r));
      assert.ok(plain[0]!.startsWith("╭") && plain[0]!.endsWith("╮"), `top border termRows=${termRows}`);
      assert.ok(plain[1]!.startsWith("│ ") && plain[1]!.endsWith(" │"), `header row termRows=${termRows}`);
      assert.ok(plain[2]!.startsWith("├") && plain[2]!.endsWith("┤"), `header sep termRows=${termRows}`);
      assert.ok(
        plain[plain.length - 3]!.startsWith("├") && plain[plain.length - 3]!.endsWith("┤"),
        `footer sep termRows=${termRows}`,
      );
      assert.ok(
        plain[plain.length - 2]!.startsWith("│ ") && plain[plain.length - 2]!.endsWith(" │"),
        `footer row termRows=${termRows}`,
      );
      assert.ok(
        plain[plain.length - 1]!.startsWith("╰") && plain[plain.length - 1]!.endsWith("╯"),
        `bottom border termRows=${termRows}`,
      );
      for (const row of rows) {
        assert.equal(visibleWidth(row), 100, `termRows=${termRows} row width mismatch`);
      }
    }
  });

  it("keeps CJK + [P0] + lock emoji rows aligned under identity and ANSI themes with cursor on the CJK line", () => {
    const initialText = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "- [P0] 中文约定：路径使用正斜杠 / 宽字符对齐",
      "",
      "## Exploration Trail",
      "",
      "- [P0] 关键发现：保持冷热分层",
      "",
      "## Amended by user",
      "",
      "- [user] 用户规则：保持中文与 🔒 对齐",
      "",
    ].join("\n");

    for (const theme of [createIdentityTheme(), createAnsiTheme()]) {
      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 24, columns: 120 } },
        theme,
        initialText,
        onSave: () => {},
        done: () => {},
      });
      overlay.focused = true;

      for (const width of [56, 80, 100, 120]) {
        const rows = overlay.render(width);
        assertClosedBoxDimensions(rows, width);
      }

      // Move cursor across CJK graphemes on the [P0] CJK line.
      for (let i = 0; i < 4; i++) overlay.handleInput("\x1b[B");
      for (let i = 0; i < 7; i++) overlay.handleInput("\x1b[C");
      const { line, col } = overlay.getCursorPosition();
      assert.equal(line, 4);
      assert.equal(col, 7); // 2 ASCII + "[P0]" (4) + space -> first CJK char
      const cursorRows = overlay.render(100);
      assertClosedBoxDimensions(cursorRows, 100);
      assert.ok(cursorRows.some((r) => r.includes("\x1b[7m中\x1b[27m")), "CJK cursor cell uses inverse video");
      assert.equal(overlay.getText(), initialText, "cursor movement across CJK never mutates buffer");
      assert.deepEqual(rawLines(overlay), initialText.split("\n"));
    }
  });
});
