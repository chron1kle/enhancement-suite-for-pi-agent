import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  isKeyRelease,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  extractHandbookMetadata,
  normalizeLineEndings,
  projectHandbookForContext,
} from "./handbook-store.ts";
import { getMessages, type BuildLocale } from "./i18n/index.ts";
import type { BranchMemoryMessages } from "./i18n/types.ts";
import {
  EXPLORATION_TRAIL_COLD_THRESHOLD,
  EXPLORATION_TRAIL_SECTION,
  MAX_HANDBOOK_CHARS,
  SCHEDULING_POLICY_SECTION,
  USER_AMENDED_SECTION,
} from "./types.ts";

export interface HandbookEditorOverlayOptions {
  tui: Pick<TUI, "requestRender"> & { terminal?: { rows?: number; columns?: number } };
  theme: Theme;
  initialText: string;
  maxChars?: number;
  onSave: (text: string) => Promise<void> | void;
  done: (result: string | undefined) => void;
  /** Explicit UI locale override; defaults to the build locale via getMessages(). */
  locale?: BuildLocale;
}

interface EditorBufferStats {
  explorationTrailChars: number;
  coldFolded: boolean;
  hasUserAmended: boolean;
  userAmendedItemCount: number;
}

interface GraphemeInfo {
  segment: string;
  index: number;
  endIndex: number;
  width: number;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const HEADER_PROGRESS_BAR_CELLS = 10;
const HEADER_PROGRESS_MIN_CONTENT_WIDTH = 70;
const FOOTER_HINT_MIN_CONTENT_WIDTH = 72;
const FOOTER_HELP_CORE = "Ctrl+S Save  ·  Esc Close  ·  Tab +2sp  ·  ↑↓←→ Move";
const FOOTER_HELP_EXTRA = "  ·  Home/End/PgUp/PgDn";
const FOOTER_HELP = `${FOOTER_HELP_CORE}${FOOTER_HELP_EXTRA}`;
const TRAIL_HEADING = `## ${EXPLORATION_TRAIL_SECTION}`;
const AMENDED_HEADING = `## ${USER_AMENDED_SECTION}`;
const SCHEDULING_HEADING = `## ${SCHEDULING_POLICY_SECTION}`;
const P0_TAG = "[P0]";
const ANSI_RESET = "\x1b[0m";

function splitGraphemes(line: string): GraphemeInfo[] {
  const result: GraphemeInfo[] = [];
  for (const part of graphemeSegmenter.segment(line)) {
    result.push({
      segment: part.segment,
      index: part.index,
      endIndex: part.index + part.segment.length,
      width: visibleWidth(part.segment),
    });
  }
  return result;
}

function clampToGraphemeBoundary(line: string, offset: number): number {
  if (offset <= 0) return 0;
  if (offset >= line.length) return line.length;
  const graphemes = splitGraphemes(line);
  for (const g of graphemes) {
    if (offset <= g.index) return g.index;
    if (offset < g.endIndex) return g.index;
  }
  return line.length;
}

function getPrevGraphemeOffset(line: string, offset: number): number {
  if (offset <= 0) return 0;
  const graphemes = splitGraphemes(line);
  let prev = 0;
  for (const g of graphemes) {
    if (g.index >= offset) return prev;
    prev = g.index;
  }
  return prev;
}

function getNextGraphemeOffset(line: string, offset: number): number {
  if (offset >= line.length) return line.length;
  const graphemes = splitGraphemes(line);
  for (const g of graphemes) {
    if (g.index >= offset) return g.endIndex;
  }
  return line.length;
}

function getGraphemeColIndex(line: string, offset: number): number {
  if (offset <= 0) return 0;
  const graphemes = splitGraphemes(line);
  let count = 0;
  for (const g of graphemes) {
    if (g.index >= offset) break;
    count++;
  }
  return count;
}

function getVisualColAtOffset(line: string, offset: number): number {
  if (offset <= 0) return 0;
  const graphemes = splitGraphemes(line);
  let col = 0;
  for (const g of graphemes) {
    if (g.index >= offset) break;
    col += g.width;
  }
  return col;
}

function getOffsetForVisualCol(line: string, targetVisCol: number): number {
  if (targetVisCol <= 0) return 0;
  const graphemes = splitGraphemes(line);
  let col = 0;
  for (const g of graphemes) {
    if (col + g.width > targetVisCol) {
      return g.index;
    }
    col += g.width;
  }
  return line.length;
}

function sanitizeEditableText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function safeThemeFg(
  theme: Theme,
  color: Parameters<Theme["fg"]>[0],
  text: string,
): string {
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

function safeThemeBold(theme: Theme, text: string): string {
  try {
    return theme.bold(text);
  } catch {
    return text;
  }
}

export class HandbookEditorOverlay implements Component, Focusable {
  focused = false;
  capturesViewportInput = true;

  private readonly tui: HandbookEditorOverlayOptions["tui"];
  private readonly theme: Theme;
  private readonly initialNormalized: string;
  private readonly maxChars: number;
  private readonly onSave: HandbookEditorOverlayOptions["onSave"];
  private readonly done: HandbookEditorOverlayOptions["done"];
  private readonly messages: BranchMemoryMessages;
  private cachedStatsText: string | undefined;
  private cachedStats: EditorBufferStats | undefined;

  private lines: string[];
  private cursorLine = 0;
  private cursorCol = 0;
  private preferredVisCol = 0;
  private scrollTop = 0;
  private horizontalScroll = 0;
  private lastViewportRows = 12;

  private escConfirmPending = false;
  private errorBanner: string | undefined;
  private saving = false;

  private isInPaste = false;
  private pasteBuffer = "";

  constructor(options: HandbookEditorOverlayOptions) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.initialNormalized = normalizeLineEndings(options.initialText);
    this.maxChars = options.maxChars ?? MAX_HANDBOOK_CHARS;
    this.onSave = options.onSave;
    this.done = options.done;
    this.messages = getMessages(options.locale);
    this.lines = this.initialNormalized.split("\n");
    if (this.lines.length === 0) {
      this.lines = [""];
    }
  }

  getText(): string {
    return this.lines.join("\n");
  }

  isDirty(): boolean {
    return this.getText() !== this.initialNormalized;
  }

  getCursorPosition(): { line: number; col: number } {
    return { line: this.cursorLine, col: this.cursorCol };
  }

  invalidate(): void {
    // Buffer-derived stats are cached by exact text snapshot; virtual rendering
    // never mutates `this.lines`, so callers simply re-render after any mutation.
  }

  private getBufferStats(): EditorBufferStats {
    const text = this.getText();
    if (this.cachedStatsText === text && this.cachedStats) {
      return this.cachedStats;
    }
    const projected = projectHandbookForContext(text);
    const metadata = extractHandbookMetadata(text);
    const stats: EditorBufferStats = {
      explorationTrailChars: projected.explorationTrailChars,
      coldFolded: projected.coldFolded,
      hasUserAmended: metadata.hasUserAmended,
      userAmendedItemCount: metadata.userAmendedItemCount,
    };
    this.cachedStatsText = text;
    this.cachedStats = stats;
    return stats;
  }

  private charsColor(totalChars: number): "error" | "warning" | "muted" {
    if (totalChars > this.maxChars) return "error";
    if (totalChars > Math.floor(this.maxChars * 0.9)) return "warning";
    return "muted";
  }

  /** 10-cell compact Unicode quota bar; width is always 10 + 2 brackets + 1 space + percent. */
  private buildQuotaBar(totalChars: number): string {
    const ratio = Math.max(0, Math.min(1, totalChars / this.maxChars));
    const filled = Math.round(ratio * HEADER_PROGRESS_BAR_CELLS);
    const pct = Math.min(999, Math.floor(ratio * 100));
    return `[${"▓".repeat(filled)}${"░".repeat(HEADER_PROGRESS_BAR_CELLS - filled)}] ${pct}%`;
  }

  private computeViewportRows(): number {
    const termRows = Math.max(1, this.tui.terminal?.rows ?? 24);
    // 6 chrome rows: top border, header, header sep, footer sep, footer, bottom border.
    // Keep the full overlay height within the terminal height so short screens never overflow.
    const maxOverlayHeight = Math.max(7, Math.min(Math.floor(termRows * 0.82), termRows - 2));
    const boundedOverlayHeight = Math.min(termRows, maxOverlayHeight);
    return Math.max(1, boundedOverlayHeight - 6);
  }

  private syncVerticalScroll(viewportRows: number): void {
    if (this.cursorLine < this.scrollTop) {
      this.scrollTop = this.cursorLine;
    } else if (this.cursorLine >= this.scrollTop + viewportRows) {
      this.scrollTop = this.cursorLine - viewportRows + 1;
    }
    const maxScroll = Math.max(0, this.lines.length - viewportRows);
    if (this.scrollTop > maxScroll) this.scrollTop = maxScroll;
    if (this.scrollTop < 0) this.scrollTop = 0;
  }

  private syncHorizontalScroll(textWidth: number): void {
    if (textWidth <= 0) {
      this.horizontalScroll = 0;
      return;
    }
    const line = this.lines[this.cursorLine] ?? "";
    const graphemes = splitGraphemes(line);
    const cursorVisCol = getVisualColAtOffset(line, this.cursorCol);
    const currentGrapheme = graphemes.find((g) => g.index === this.cursorCol);
    const cursorCellWidth = Math.max(1, currentGrapheme?.width ?? 1);

    if (cursorVisCol < this.horizontalScroll) {
      this.horizontalScroll = cursorVisCol;
    } else if (cursorVisCol + cursorCellWidth > this.horizontalScroll + textWidth) {
      this.horizontalScroll = cursorVisCol + cursorCellWidth - textWidth;
    }
    if (this.horizontalScroll < 0) {
      this.horizontalScroll = 0;
    }
  }

  private renderEditorLine(line: string, lineIdx: number, textWidth: number): string {
    if (textWidth <= 0) return "";
    const isCursorLine = lineIdx === this.cursorLine;
    const visStart = isCursorLine ? this.horizontalScroll : 0;
    const visEnd = visStart + textWidth;
    const graphemes = splitGraphemes(line);
    const marker = this.focused ? CURSOR_MARKER : "";
    const trimmedLine = line.trim();
    const isTrailHeading = trimmedLine === TRAIL_HEADING;
    const isAmendedHeading = trimmedLine === AMENDED_HEADING;
    const isSchedulingHeading = trimmedLine === SCHEDULING_HEADING;

    const p0Ranges: Array<{ start: number; end: number }> = [];
    if (line.includes(P0_TAG)) {
      for (const match of line.matchAll(/\[P0\]/g)) {
        p0Ranges.push({ start: match.index, end: match.index + P0_TAG.length });
      }
    }

    let out = "";
    let col = 0;

    for (const g of graphemes) {
      const gStart = col;
      const gEnd = col + g.width;
      col = gEnd;

      if (gEnd <= visStart) continue;
      if (gStart >= visEnd) break;

      if (gStart < visStart && gEnd > visStart) {
        // Wide character partially clipped on left edge
        out += " ";
        continue;
      }

      if (gEnd > visEnd) {
        // Wide character would overflow right edge; padding handles trailing space
        break;
      }

      if (isCursorLine && g.index === this.cursorCol) {
        out += `${marker}\x1b[7m${g.segment}\x1b[27m`;
      } else if (isAmendedHeading) {
        out += `${safeThemeFg(this.theme, "warning", g.segment)}${ANSI_RESET}`;
      } else if (p0Ranges.some((r) => g.index >= r.start && g.index < r.end)) {
        out += `${safeThemeFg(this.theme, "success", g.segment)}${ANSI_RESET}`;
      } else {
        out += g.segment;
      }
    }

    const totalLineWidth = graphemes.reduce((sum, g) => sum + g.width, 0);
    let contentEndCol = totalLineWidth;

    if (isCursorLine && this.cursorCol >= line.length) {
      const eolCol = totalLineWidth;
      if (eolCol >= visStart && eolCol < visEnd) {
        out += `${marker}\x1b[7m \x1b[27m`;
        contentEndCol += 1;
      }
    }

    // Read-only virtual heading suffix: never written into `this.lines` or `getText()`.
    let virtualSuffix: { text: string; color: "dim" | "warning" } | undefined;
    if (isTrailHeading) {
      const chars = this.getBufferStats().explorationTrailChars;
      const cold = chars > EXPLORATION_TRAIL_COLD_THRESHOLD;
      virtualSuffix = {
        text: cold ? this.messages.editorTrailCold(chars) : this.messages.editorTrailHot(chars),
        color: "dim",
      };
    } else if (isAmendedHeading) {
      virtualSuffix = { text: this.messages.editorProtectedLock, color: "warning" };
    } else if (isSchedulingHeading) {
      virtualSuffix = { text: this.messages.editorSchedulingCaution, color: "warning" };
    }

    if (virtualSuffix && contentEndCol >= visStart && contentEndCol < visEnd) {
      const remaining = visEnd - contentEndCol;
      const suffix = `  ${virtualSuffix.text}`;
      const styledSuffix = `${safeThemeFg(this.theme, virtualSuffix.color, suffix)}${ANSI_RESET}`;
      if (visibleWidth(suffix) <= remaining) {
        out += styledSuffix;
      } else if (remaining >= 3) {
        out += truncateToWidth(styledSuffix, remaining, "", false);
      }
    }

    return truncateToWidth(out, textWidth, "", true);
  }

  private buildHeaderContent(contentWidth: number): string {
    const totalChars = this.getText().length;
    const lineNum = this.cursorLine + 1;
    const colNum = getGraphemeColIndex(this.lines[this.cursorLine] ?? "", this.cursorCol) + 1;

    const titlePart = safeThemeBold(this.theme, safeThemeFg(this.theme, "accent", "Branch Handbook Editor"));
    const dirtyBadge = this.isDirty() ? ` ${safeThemeFg(this.theme, "warning", "[modified]")}` : "";
    const leftPart = `${titlePart}${dirtyBadge}`;

    const charsRaw = `chars: ${totalChars}/${this.maxChars}`;
    const color = this.charsColor(totalChars);
    const posPart = safeThemeFg(this.theme, "dim", `Ln ${lineNum}, Col ${colNum}`);
    const plainRight = `${posPart}  ${safeThemeFg(this.theme, color, charsRaw)}`;
    const barRight =
      contentWidth >= HEADER_PROGRESS_MIN_CONTENT_WIDTH
        ? `${posPart}  ${safeThemeFg(this.theme, color, `${charsRaw} ${this.buildQuotaBar(totalChars)}`)}`
        : undefined;

    const leftWidth = visibleWidth(leftPart);
    const rightPart =
      barRight && leftWidth + 2 + visibleWidth(barRight) <= contentWidth ? barRight : plainRight;
    const rightWidth = visibleWidth(rightPart);

    if (leftWidth + 2 + rightWidth <= contentWidth) {
      const gap = " ".repeat(contentWidth - leftWidth - rightWidth);
      return `${leftPart}${gap}${rightPart}`;
    }

    if (rightWidth < contentWidth) {
      const maxLeft = Math.max(0, contentWidth - rightWidth - 1);
      const compactLeft = truncateToWidth(leftPart, maxLeft, "", true);
      return `${compactLeft} ${rightPart}`;
    }

    return truncateToWidth(`${leftPart} ${rightPart}`, contentWidth, "", true);
  }

  private buildFooterContent(contentWidth: number): string {
    if (this.errorBanner) {
      return truncateToWidth(safeThemeFg(this.theme, "error", this.errorBanner), contentWidth, "", true);
    }
    if (this.escConfirmPending) {
      return truncateToWidth(
        safeThemeBold(
          this.theme,
          safeThemeFg(
            this.theme,
            "warning",
            "Unsaved changes — press Esc again to discard, or Ctrl+S to save",
          ),
        ),
        contentWidth,
        "",
        true,
      );
    }
    const helpCore = safeThemeFg(this.theme, "muted", FOOTER_HELP_CORE);
    const helpFull = safeThemeFg(this.theme, "muted", FOOTER_HELP);
    const hint = safeThemeFg(this.theme, "dim", this.messages.editorFooterHint);

    if (contentWidth >= FOOTER_HINT_MIN_CONTENT_WIDTH) {
      const fullWidth = visibleWidth(helpFull) + 2 + visibleWidth(hint);
      const coreWidth = visibleWidth(helpCore) + 2 + visibleWidth(hint);
      if (fullWidth <= contentWidth) {
        return `${helpFull}${" ".repeat(contentWidth - fullWidth)}${hint}`;
      }
      if (coreWidth <= contentWidth) {
        return `${helpCore}${" ".repeat(contentWidth - coreWidth)}${hint}`;
      }
    }

    return truncateToWidth(helpFull, contentWidth, "", true);
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    if (width < 4) {
      return [" ".repeat(width)];
    }

    const innerBoxWidth = width - 2;
    const contentWidth = width - 4;
    const border = (s: string) => safeThemeFg(this.theme, "borderAccent", s);
    const topBorder = border(`╭${"─".repeat(innerBoxWidth)}╮`);
    const sepBorder = border(`├${"─".repeat(innerBoxWidth)}┤`);
    const bottomBorder = border(`╰${"─".repeat(innerBoxWidth)}╯`);
    const leftEdge = `${border("│")} `;
    const rightEdge = ` ${border("│")}`;

    const frameRow = (inner: string): string => {
      const fitted = truncateToWidth(inner, contentWidth, "", true);
      return `${leftEdge}${fitted}${rightEdge}`;
    };

    const viewportRows = this.computeViewportRows();
    this.lastViewportRows = viewportRows;
    this.syncVerticalScroll(viewportRows);

    const digits = Math.max(3, String(this.lines.length).length);
    const showGutter = contentWidth >= digits + 8;
    const gutterWidth = showGutter ? digits + 3 : 0;
    const textWidth = Math.max(1, contentWidth - gutterWidth);

    this.syncHorizontalScroll(textWidth);

    const rows: string[] = [
      topBorder,
      frameRow(this.buildHeaderContent(contentWidth)),
      sepBorder,
    ];

    for (let i = 0; i < viewportRows; i++) {
      const lineIdx = this.scrollTop + i;
      if (lineIdx >= this.lines.length) {
        const emptyGutter = showGutter
          ? safeThemeFg(this.theme, "dim", `${"~".padStart(digits, " ")} │ `)
          : "";
        rows.push(frameRow(emptyGutter));
        continue;
      }

      const lineNumStr = `${String(lineIdx + 1).padStart(digits, " ")} `;
      const gutter = showGutter
        ? `${safeThemeFg(this.theme, lineIdx === this.cursorLine ? "accent" : "dim", lineNumStr)}${safeThemeFg(this.theme, "borderMuted", "│ ")}`
        : "";
      const body = this.renderEditorLine(this.lines[lineIdx] ?? "", lineIdx, textWidth);
      rows.push(frameRow(`${gutter}${body}`));
    }

    rows.push(sepBorder, frameRow(this.buildFooterContent(contentWidth)), bottomBorder);
    return rows;
  }

  private updatePreferredVisCol(): void {
    const line = this.lines[this.cursorLine] ?? "";
    this.preferredVisCol = getVisualColAtOffset(line, this.cursorCol);
  }

  private insertText(text: string): void {
    if (!text) return;
    const parts = text.split("\n");
    const current = this.lines[this.cursorLine] ?? "";
    const before = current.slice(0, this.cursorCol);
    const after = current.slice(this.cursorCol);

    if (parts.length === 1) {
      const inserted = parts[0]!;
      this.lines[this.cursorLine] = `${before}${inserted}${after}`;
      this.cursorCol = before.length + inserted.length;
    } else {
      const firstLine = `${before}${parts[0]!}`;
      const middleLines = parts.slice(1, -1);
      const lastPart = parts[parts.length - 1]!;
      const lastLine = `${lastPart}${after}`;
      this.lines.splice(this.cursorLine, 1, firstLine, ...middleLines, lastLine);
      this.cursorLine += parts.length - 1;
      this.cursorCol = lastPart.length;
    }
    this.updatePreferredVisCol();
  }

  private splitLineAtCursor(): void {
    const current = this.lines[this.cursorLine] ?? "";
    const before = current.slice(0, this.cursorCol);
    const after = current.slice(this.cursorCol);
    this.lines.splice(this.cursorLine, 1, before, after);
    this.cursorLine++;
    this.cursorCol = 0;
    this.updatePreferredVisCol();
  }

  private handleBackspace(): void {
    const current = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol > 0) {
      const prevOffset = getPrevGraphemeOffset(current, this.cursorCol);
      this.lines[this.cursorLine] = current.slice(0, prevOffset) + current.slice(this.cursorCol);
      this.cursorCol = prevOffset;
      this.updatePreferredVisCol();
      return;
    }
    if (this.cursorLine > 0) {
      const prevLine = this.lines[this.cursorLine - 1] ?? "";
      const nextCol = prevLine.length;
      this.lines.splice(this.cursorLine - 1, 2, `${prevLine}${current}`);
      this.cursorLine--;
      this.cursorCol = nextCol;
      this.updatePreferredVisCol();
    }
  }

  private handleDelete(): void {
    const current = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < current.length) {
      const nextOffset = getNextGraphemeOffset(current, this.cursorCol);
      this.lines[this.cursorLine] = current.slice(0, this.cursorCol) + current.slice(nextOffset);
      this.updatePreferredVisCol();
      return;
    }
    if (this.cursorLine < this.lines.length - 1) {
      const nextLine = this.lines[this.cursorLine + 1] ?? "";
      this.lines.splice(this.cursorLine, 2, `${current}${nextLine}`);
      this.updatePreferredVisCol();
    }
  }

  private moveVertical(delta: number): void {
    const targetLine = Math.max(0, Math.min(this.lines.length - 1, this.cursorLine + delta));
    if (targetLine === this.cursorLine) return;
    this.cursorLine = targetLine;
    const line = this.lines[this.cursorLine] ?? "";
    this.cursorCol = getOffsetForVisualCol(line, this.preferredVisCol);
  }

  private moveHorizontal(direction: -1 | 1): void {
    const current = this.lines[this.cursorLine] ?? "";
    if (direction < 0) {
      if (this.cursorCol > 0) {
        this.cursorCol = getPrevGraphemeOffset(current, this.cursorCol);
      } else if (this.cursorLine > 0) {
        this.cursorLine--;
        this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
      }
    } else {
      if (this.cursorCol < current.length) {
        this.cursorCol = getNextGraphemeOffset(current, this.cursorCol);
      } else if (this.cursorLine < this.lines.length - 1) {
        this.cursorLine++;
        this.cursorCol = 0;
      }
    }
    this.updatePreferredVisCol();
  }

  private triggerSave(): void {
    if (this.saving) return;
    const text = this.getText();
    if (text.length > this.maxChars) {
      this.errorBanner = `Cannot save: exceeds limit (${text.length}/${this.maxChars} chars)`;
      this.tui.requestRender();
      return;
    }

    try {
      const maybePromise = this.onSave(text);
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        this.saving = true;
        Promise.resolve(maybePromise).then(
          () => {
            this.saving = false;
            this.done(text);
          },
          (err) => {
            this.saving = false;
            this.errorBanner = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
            this.tui.requestRender();
          },
        );
      } else {
        this.done(text);
      }
    } catch (err) {
      this.errorBanner = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
      this.tui.requestRender();
    }
  }

  handleInput(data: string): void {
    if (!data || isKeyRelease(data)) return;

    // Bracketed paste mode handling
    if (!this.isInPaste && data.includes("\x1b[200~")) {
      const startIdx = data.indexOf("\x1b[200~");
      const before = data.slice(0, startIdx);
      if (before.length > 0) {
        this.handleInput(before);
      }
      this.isInPaste = true;
      this.pasteBuffer = "";
      data = data.slice(startIdx + 6);
    }

    if (this.isInPaste) {
      this.pasteBuffer += data;
      const endIdx = this.pasteBuffer.indexOf("\x1b[201~");
      if (endIdx !== -1) {
        const payload = this.pasteBuffer.slice(0, endIdx);
        const remaining = this.pasteBuffer.slice(endIdx + 6);
        this.isInPaste = false;
        this.pasteBuffer = "";

        this.escConfirmPending = false;
        this.errorBanner = undefined;
        const clean = sanitizeEditableText(payload);
        if (clean.length > 0) {
          this.insertText(clean);
        }
        this.tui.requestRender();
        if (remaining.length > 0) {
          this.handleInput(remaining);
        }
      }
      return;
    }

    // Two-step Escape confirmation when modified
    if (matchesKey(data, Key.escape) || data === "\x1b") {
      if (!this.isDirty()) {
        this.done(undefined);
        return;
      }
      if (this.escConfirmPending) {
        this.done(undefined);
        return;
      }
      this.escConfirmPending = true;
      this.errorBanner = undefined;
      this.tui.requestRender();
      return;
    }

    // Any input other than Esc clears the two-step Esc discard confirmation & error banner
    this.escConfirmPending = false;
    this.errorBanner = undefined;

    if (matchesKey(data, Key.ctrl("s")) || data === "\x13") {
      this.triggerSave();
      return;
    }

    if (matchesKey(data, Key.tab) || data === "\t") {
      this.insertText("  ");
      this.tui.requestRender();
      return;
    }

    if (
      matchesKey(data, Key.enter) ||
      matchesKey(data, Key.return) ||
      data === "\r" ||
      data === "\n"
    ) {
      this.splitLineAtCursor();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
      this.handleBackspace();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.delete)) {
      this.handleDelete();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.up)) {
      this.moveVertical(-1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.down)) {
      this.moveVertical(1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.left)) {
      this.moveHorizontal(-1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.right)) {
      this.moveHorizontal(1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.home) || matchesKey(data, Key.ctrl("a"))) {
      this.cursorCol = 0;
      this.updatePreferredVisCol();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.end) || matchesKey(data, Key.ctrl("e"))) {
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
      this.updatePreferredVisCol();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.pageUp)) {
      const step = Math.max(1, this.lastViewportRows - 1);
      this.moveVertical(-step);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.pageDown)) {
      const step = Math.max(1, this.lastViewportRows - 1);
      this.moveVertical(step);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "shift+space")) {
      this.insertText(" ");
      this.tui.requestRender();
      return;
    }

    const kittyPrintable = decodePrintableKey(data);
    if (kittyPrintable !== undefined) {
      const clean = sanitizeEditableText(kittyPrintable);
      if (clean.length > 0) {
        this.insertText(clean);
        this.tui.requestRender();
      }
      return;
    }

    // Ignore unhandled escape/control sequences (e.g., mouse events, unknown CSI/OSC)
    if (data.includes("\x1b")) {
      return;
    }

    const sanitized = sanitizeEditableText(data);
    if (sanitized.length > 0) {
      this.cursorCol = clampToGraphemeBoundary(this.lines[this.cursorLine] ?? "", this.cursorCol);
      this.insertText(sanitized);
      this.tui.requestRender();
    }
  }
}

export function createHandbookEditorOverlay(
  options: HandbookEditorOverlayOptions,
): HandbookEditorOverlay {
  return new HandbookEditorOverlay(options);
}
