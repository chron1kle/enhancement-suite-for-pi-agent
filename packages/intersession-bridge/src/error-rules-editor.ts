import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";

/**
 * Four-sided Unicode bordered JSON rules editor (same visual language as the
 * branch handbook overlay): visibleWidth-aligned frame, Ctrl+S validation +
 * atomic save, double-Esc dirty-exit protection.
 */
export interface ErrorRulesEditorOptions {
  tui: Pick<TUI, "requestRender"> & { terminal?: { rows?: number; columns?: number } };
  theme: Theme;
  initialText: string;
  maxRows?: number;
  onSave: (text: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  done: (result: string | undefined) => void;
}

export class ErrorRulesEditorOverlay implements Component, Focusable {
  private lines: string[];
  private cursorLine = 0;
  private cursorCol = 0;
  private scrollTop = 0;
  private scrollLeft = 0;
  private dirty = false;
  private escConfirm = false;
  private errorBanner = "";
  private saved = false;
  private doneCalled = false;
  private _focused = false;

  constructor(private readonly options: ErrorRulesEditorOptions) {
    this.lines = options.initialText.replace(/\r\n/g, "\n").split("\n");
    if (this.lines.length === 0) this.lines = ["{}"];
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    const next = Boolean(value);
    if (this._focused === next) return;
    this._focused = next;
    this.invalidate();
  }

  invalidate(): void {
    this.options.tui.requestRender();
  }

  private getText(): string {
    return this.lines.join("\n");
  }

  private isDirty(): boolean {
    return this.dirty;
  }

  private finish(result: string | undefined): void {
    if (this.doneCalled) return;
    this.doneCalled = true;
    this.options.done(result);
  }

  private clampCursor(): void {
    this.cursorLine = Math.max(0, Math.min(this.cursorLine, this.lines.length - 1));
    this.cursorCol = Math.max(0, Math.min(this.cursorCol, this.lines[this.cursorLine]!.length));
  }

  private ensureCursorVisible(viewportRows: number, contentWidth: number): void {
    if (this.cursorLine < this.scrollTop) {
      this.scrollTop = this.cursorLine;
    } else if (this.cursorLine >= this.scrollTop + viewportRows) {
      this.scrollTop = Math.max(0, this.cursorLine - viewportRows + 1);
    }
    const maxScrollTop = Math.max(0, this.lines.length - viewportRows);
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScrollTop));
    const usableCols = Math.max(1, contentWidth - 1);
    if (this.cursorCol < this.scrollLeft) {
      this.scrollLeft = this.cursorCol;
    } else if (this.cursorCol >= this.scrollLeft + usableCols) {
      this.scrollLeft = Math.max(0, this.cursorCol - usableCols + 1);
    }
  }

  private insert(text: string): void {
    const line = this.lines[this.cursorLine]!;
    this.lines[this.cursorLine] = line.slice(0, this.cursorCol) + text + line.slice(this.cursorCol);
    this.cursorCol += text.length;
    this.dirty = true;
    this.escConfirm = false;
    this.errorBanner = "";
    this.clampCursor();
    this.invalidate();
  }

  private async save(): Promise<void> {
    try {
      const result = await this.options.onSave(this.getText());
      if (!result.ok) {
        this.errorBanner = result.error ?? "Validation failed";
        this.escConfirm = false;
        this.invalidate();
        return;
      }
      this.saved = true;
      this.dirty = false;
      this.finish(this.getText());
    } catch (error) {
      this.errorBanner = error instanceof Error ? error.message : String(error);
      this.escConfirm = false;
      this.invalidate();
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.ctrl("s"))) {
      void this.save();
      return;
    }
    if (matchesKey(data, Key.escape)) {
      if (this.dirty && !this.escConfirm) {
        this.escConfirm = true;
        this.errorBanner = "";
        this.invalidate();
        return;
      }
      this.finish(undefined);
      return;
    }
    this.escConfirm = false;
    this.errorBanner = "";
    if (matchesKey(data, Key.enter)) {
      const line = this.lines[this.cursorLine]!;
      const head = line.slice(0, this.cursorCol);
      const tail = line.slice(this.cursorCol);
      const indent = head.match(/^\s*/)?.[0] ?? "";
      this.lines.splice(this.cursorLine, 1, `${head}`, `${indent}${tail}`);
      this.cursorLine += 1;
      this.cursorCol = indent.length;
      this.dirty = true;
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      if (this.cursorCol > 0) {
        const line = this.lines[this.cursorLine]!;
        this.lines[this.cursorLine] = line.slice(0, this.cursorCol - 1) + line.slice(this.cursorCol);
        this.cursorCol -= 1;
        this.dirty = true;
      } else if (this.cursorLine > 0) {
        const prev = this.lines[this.cursorLine - 1]!;
        const cur = this.lines[this.cursorLine]!;
        this.cursorCol = prev.length;
        this.lines.splice(this.cursorLine - 1, 2, prev + cur);
        this.cursorLine -= 1;
        this.dirty = true;
      }
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.tab)) {
      this.insert("  ");
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.cursorLine = Math.max(0, this.cursorLine - 1);
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.cursorLine = Math.min(this.lines.length - 1, this.cursorLine + 1);
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.left)) {
      this.cursorCol = Math.max(0, this.cursorCol - 1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.right)) {
      this.cursorCol = Math.min(this.lines[this.cursorLine]!.length, this.cursorCol + 1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.cursorCol = 0;
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.end)) {
      this.cursorCol = this.lines[this.cursorLine]!.length;
      this.invalidate();
      return;
    }
    if (data >= " " && data !== "\u007f" && !data.startsWith("\u001b")) {
      this.insert(data);
    }
  }

  render(width: number): string[] {
    if (width <= 4) return [" ".repeat(Math.max(0, width))];
    const inner = width - 2;
    const contentWidth = width - 4;
    const border = (text: string) => this.options.theme.fg("borderAccent", text);
    const frame = (innerText: string): string => {
      const fitted = truncateToWidth(innerText, contentWidth, "", true);
      return `${border("│")} ${fitted}${" ".repeat(Math.max(0, contentWidth - visibleWidth(fitted)))} ${border("│")}`;
    };
    const title = `${this.options.theme.bold(this.options.theme.fg("accent", "Error Rules Editor"))}${this.isDirty() ? ` ${this.options.theme.fg("warning", "[modified]")}` : ""}`;
    const footer = this.errorBanner
      ? truncateToWidth(this.options.theme.fg("error", this.errorBanner), contentWidth, "", true)
      : this.escConfirm
        ? truncateToWidth(
            this.options.theme.fg("warning", "Unsaved changes — press Esc again to discard, or Ctrl+S to save"),
            contentWidth,
            "",
            true,
          )
        : truncateToWidth(
            this.options.theme.fg("muted", "Ctrl+S Save  ·  Esc Close  ·  Tab +2sp  ·  ↑↓←→ Move"),
            contentWidth,
            "",
            true,
          );
    const rows: string[] = [
      border(`╭${"─".repeat(inner)}╮`),
      frame(title),
      border(`├${"─".repeat(inner)}┤`),
    ];
    const terminalRows = this.options.maxRows ?? this.options.tui.terminal?.rows;
    const viewportRows =
      typeof terminalRows === "number" && Number.isFinite(terminalRows) && terminalRows > 0
        ? Math.max(1, Math.min(18, Math.floor(terminalRows) - 6))
        : 18;
    this.ensureCursorVisible(viewportRows, contentWidth);
    for (let offset = 0; offset < viewportRows; offset += 1) {
      const idx = this.scrollTop + offset;
      if (idx >= this.lines.length) {
        rows.push(frame(""));
        continue;
      }
      const line = this.lines[idx]!;
      const isCursorLine = idx === this.cursorLine;
      const visible = line.slice(this.scrollLeft, this.scrollLeft + Math.max(0, contentWidth - (isCursorLine ? 1 : 0)));
      const fitted = truncateToWidth(visible, Math.max(0, contentWidth - (isCursorLine ? 1 : 0)), "", true);
      rows.push(frame(isCursorLine ? `${this.options.theme.fg("accent", "❯")}${fitted}` : fitted));
    }
    rows.push(border(`├${"─".repeat(inner)}┤`));
    rows.push(frame(footer));
    rows.push(border(`╰${"─".repeat(inner)}╯`));
    return rows;
  }

  dispose(): void {
    if (!this.saved && !this.dirty) this.finish(undefined);
  }
}
