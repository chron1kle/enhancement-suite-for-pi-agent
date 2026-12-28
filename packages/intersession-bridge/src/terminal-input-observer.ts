/**
 * Read-only terminal focus / passive SGR wheel observer.
 *
 * The observer never pauses, consumes, rewrites, or re-emits bytes on stdin. It
 * attaches a non-destructive `.on("data", ...)` listener and keeps a bounded
 * cross-chunk state machine so split ESC / focus / SGR mouse frames are decoded
 * reliably, including `\x1b` + `[O`, `\x1b[` + `I`, and `\x1b[<64;1` + `2;8M`.
 *
 * DECSET focus reporting (`?1004h` / `?1004l`) is opt-in ONLY via
 * `manageFocusReporting: true`. This module never emits `?1000h/?1002h/?1003h/?1006h`.
 */

import {
  asOutputWriter,
  asTerminalInputEmitter,
  asTerminalStreamLike,
} from "./host-compat.ts";

export const FOCUS_IN = "\u001b[I";
export const FOCUS_OUT = "\u001b[O";
export const FOCUS_REPORTING_ENABLE = "\u001b[?1004h";
export const FOCUS_REPORTING_DISABLE = "\u001b[?1004l";

/** Upper bound for an incomplete ESC fragment kept across chunks. */
export const MAX_PENDING_ESCAPE_LENGTH = 64;

export interface InputEventEmitter {
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  removeListener?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

export interface OutputWriter {
  write(data: string): unknown;
  isTTY?: boolean;
}

export interface PassiveWheelEvent {
  direction: "up" | "down";
  /** 0-based column. */
  x: number;
  /** 0-based row. */
  y: number;
}

export interface TerminalInputObserverOptions {
  stdin?: InputEventEmitter;
  stdout?: OutputWriter;
  /** Only when true is `?1004h` written on start and `?1004l` written on dispose. */
  manageFocusReporting?: boolean;
  /** Parse SGR wheel frames (`button & 64`) from the passive stdin stream. */
  enablePassiveWheel?: boolean;
  /** Idle timeout (ms) for an incomplete ESC fragment; flushed as real input. */
  escapeTimeoutMs?: number;
  onFocusChange?: (focused: boolean) => void;
  onWheel?: (event: PassiveWheelEvent) => void;
}

type FocusListener = (focused: boolean) => void;

/** Shared focus state so every editor and fullscreen view reacts to the same terminal focus. */
export class TerminalFocusTracker {
  private focused = true;
  private readonly listeners = new Set<FocusListener>();

  get isFocused(): boolean {
    return this.focused;
  }

  subscribe(listener: FocusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setFocused(value: boolean): void {
    if (this.focused === value) return;
    this.focused = value;
    for (const listener of [...this.listeners]) listener(value);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

export const terminalFocusTracker = new TerminalFocusTracker();

const SGR_MOUSE_FRAME_RE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/;

/** Parses one complete SGR mouse frame; returns undefined for non-wheel frames. */
export function parseSgrWheelFrame(frame: string): PassiveWheelEvent | undefined {
  const match = SGR_MOUSE_FRAME_RE.exec(frame);
  if (!match) return undefined;
  const button = Number(match[1]);
  if ((button & 64) === 0) return undefined;
  const direction = button & 3;
  if (direction !== 0 && direction !== 1) return undefined;
  return {
    direction: direction === 0 ? "up" : "down",
    x: Math.max(0, Number(match[2]) - 1),
    y: Math.max(0, Number(match[3]) - 1),
  };
}

/** Convenience parser for arbitrary (including split) chunks of SGR wheel frames. */
export function parseSgrWheelChunks(chunks: readonly string[]): PassiveWheelEvent[] {
  const events: PassiveWheelEvent[] = [];
  let pending = "";
  for (const chunk of chunks) {
    pending += chunk;
    while (pending.length > 0) {
      const match = SGR_MOUSE_FRAME_RE.exec(pending);
      if (match) {
        const event = parseSgrWheelFrame(pending.slice(0, match[0].length));
        if (event) events.push(event);
        pending = pending.slice(match[0].length);
        continue;
      }
      if (pending.length > MAX_PENDING_ESCAPE_LENGTH) pending = "";
      break;
    }
  }
  return events;
}

/** Strips complete focus frames and SGR mouse frames, leaving the real input bytes. */
export function stripFocusAndSgrMouseFrames(data: string): string {
  return data
    .replace(/(?:\u001b\[I|\u001b\[O)/g, "")
    .replace(/\u001b\[<\d+;\d+;\d+[Mm]/g, "");
}

function isIncompleteSgrFrame(buf: string): boolean {
  if (!buf.startsWith("\u001b[<")) return false;
  return /^\d*(?:;\d*){0,2}$/.test(buf.slice(3));
}

/**
 * Consumes one non-tracked input segment from the front of `buf`, or returns
 * undefined when `buf` is still an incomplete prefix awaiting more bytes.
 * Critical: an isolated Escape (`\x1b\x1b...`) NEVER swallows the following
 * ESC byte, so a subsequent focus frame or SGR mouse frame stays intact.
 */
function consumeNonTrackedEscape(buf: string): {
  consumed: string;
  rest: string;
  /** False for recognized mouse frames that must never self-heal focus. */
  realInput?: boolean;
} | undefined {
  if (buf === "\u001b") return undefined;
  if (buf.startsWith("\u001b\u001b")) {
    return { consumed: "\u001b", rest: buf.slice(1) };
  }
  if (!buf.startsWith("\u001b")) {
    const nextEsc = buf.indexOf("\u001b");
    return nextEsc > 0
      ? { consumed: buf.slice(0, nextEsc), rest: buf.slice(nextEsc) }
      : { consumed: buf, rest: "" };
  }
  // Legacy X10 mouse frame: ESC + 'M' + 3 payload bytes (6 bytes total).
  if (buf.startsWith("\u001b[M")) {
    if (buf.length < 6) return undefined;
    return { consumed: buf.slice(0, 6), rest: buf.slice(6), realInput: false };
  }
  if (buf.startsWith("\u001b[")) {
    for (let i = 2; i < buf.length; i += 1) {
      const code = buf.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) {
        return { consumed: buf.slice(0, i + 1), rest: buf.slice(i + 1) };
      }
      if (code < 0x20 || code > 0x3f) {
        return { consumed: "\u001b", rest: buf.slice(1) };
      }
    }
    return undefined;
  }
  if (buf.startsWith("\u001bO")) {
    if (buf.length < 3) return undefined;
    return { consumed: buf.slice(0, 3), rest: buf.slice(3) };
  }
  return { consumed: buf.slice(0, 2), rest: buf.slice(2) };
}

export class TerminalInputObserver {
  private readonly stdin: InputEventEmitter;
  private readonly stdout: OutputWriter;
  private readonly manageFocusReporting: boolean;
  private readonly enablePassiveWheel: boolean;
  private readonly escapeTimeoutMs: number;
  private readonly onFocusChange?: (focused: boolean) => void;
  private readonly onWheel?: (event: PassiveWheelEvent) => void;
  private readonly dataListener: (chunk: string | Buffer) => void;

  private focused = true;
  private pending = "";
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private focusFramesConsumed = 0;
  private readonly wasFlowing: boolean;

  constructor(options: TerminalInputObserverOptions = {}) {
    this.stdin = options.stdin ?? asTerminalInputEmitter(process.stdin)!;
    this.stdout = options.stdout ?? asOutputWriter(process.stdout)!;
    this.manageFocusReporting = options.manageFocusReporting === true;
    this.enablePassiveWheel = options.enablePassiveWheel === true;
    this.escapeTimeoutMs = options.escapeTimeoutMs ?? 30;
    this.onFocusChange = options.onFocusChange;
    this.onWheel = options.onWheel;

    if (this.manageFocusReporting) this.stdout.write(FOCUS_REPORTING_ENABLE);

    const stream = asTerminalStreamLike(this.stdin);
    this.wasFlowing = stream?.isPaused ? !stream.isPaused() : false;
    this.dataListener = (chunk: string | Buffer) => {
      this.observe(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    this.stdin.on("data", this.dataListener);
  }

  get isFocused(): boolean {
    return this.focused;
  }

  get listenerCount(): number {
    return this.disposed ? 0 : 1;
  }

  get focusReportingEnabled(): boolean {
    return this.manageFocusReporting && !this.disposed;
  }

  /** Feeds one raw stdin chunk into the cross-chunk state machine. */
  observe(chunk: string): void {
    if (this.disposed || chunk.length === 0) return;
    this.clearEscapeTimer();
    this.pending += chunk;
    while (this.pending.length > 0) {
      if (this.pending.length > MAX_PENDING_ESCAPE_LENGTH) {
        const flushed = this.pending;
        this.pending = "";
        this.handleRealInput(flushed);
        break;
      }
      const buf = this.pending;
      if (buf.startsWith(FOCUS_IN) || buf.startsWith(FOCUS_OUT)) {
        this.setFocused(buf.startsWith(FOCUS_IN));
        this.focusFramesConsumed += 1;
        this.pending = buf.slice(3);
        continue;
      }
      if (buf.startsWith("\u001b[<")) {
        const match = SGR_MOUSE_FRAME_RE.exec(buf);
        if (match) {
          this.handleSgrMouseFrame(Number(match[1]), Number(match[2]), Number(match[3]));
          this.pending = buf.slice(match[0].length);
          continue;
        }
        if (isIncompleteSgrFrame(buf)) break;
      }
      const consumed = consumeNonTrackedEscape(buf);
      if (!consumed) break;
      this.pending = consumed.rest;
      if (consumed.realInput !== false) this.handleRealInput(consumed.consumed);
    }
    if (this.pending.length > 0) this.scheduleEscapeFlush();
  }

  /** Flushes an incomplete ESC residue as real input (also used by the idle timer). */
  flushPending(): void {
    this.clearEscapeTimer();
    if (this.disposed || this.pending.length === 0) return;
    const flushed = this.pending;
    this.pending = "";
    this.handleRealInput(flushed);
  }

  private clearEscapeTimer(): void {
    if (this.escapeTimer) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = undefined;
    }
  }

  private scheduleEscapeFlush(): void {
    this.clearEscapeTimer();
    if (this.disposed || this.escapeTimeoutMs <= 0) return;
    this.escapeTimer = setTimeout(() => {
      this.escapeTimer = undefined;
      this.flushPending();
    }, this.escapeTimeoutMs);
    this.escapeTimer.unref?.();
  }

  /**
   * For `tui.addInputListener` on non-viewport TUIs: consumes pure focus frames
   * so they never leak into the focused editor as raw escape text.
   */
  consumeFocusFrame(data: string): { consume: true } | undefined {
    if (this.disposed || data.length === 0) return undefined;
    return stripFocusAndSgrMouseFrames(data).length === 0 && data.includes("\u001b[")
      ? { consume: true }
      : undefined;
  }

  get consumedFocusFrameCount(): number {
    return this.focusFramesConsumed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearEscapeTimer();
    const off = this.stdin.removeListener ?? this.stdin.off;
    off?.call(this.stdin, "data", this.dataListener);
    this.pending = "";
    this.focused = true;
    if (this.manageFocusReporting) this.stdout.write(FOCUS_REPORTING_DISABLE);
    terminalFocusTracker.setFocused(true);
    const remaining = asTerminalStreamLike(this.stdin)?.listenerCount?.("data") ?? 1;
    if (!this.wasFlowing && remaining === 0) {
      asTerminalStreamLike(this.stdin)?.pause?.();
    }
  }

  private setFocused(value: boolean): void {
    if (this.focused === value) return;
    this.focused = value;
    this.onFocusChange?.(value);
    terminalFocusTracker.setFocused(value);
  }

  private handleRealInput(_data: string): void {
    // Any real non-focus, non-SGR-mouse input while blurred means the terminal
    // lost/dropped the `?1004h` focus-in event: self-heal to avoid a stuck ghost cursor.
    if (!this.focused) this.setFocused(true);
  }

  private handleSgrMouseFrame(button: number, col: number, row: number): void {
    if (!this.enablePassiveWheel || (button & 64) === 0) return;
    const direction = button & 3;
    if (direction !== 0 && direction !== 1) return;
    this.onWheel?.({
      direction: direction === 0 ? "up" : "down",
      x: Math.max(0, col - 1),
      y: Math.max(0, row - 1),
    });
  }
}
