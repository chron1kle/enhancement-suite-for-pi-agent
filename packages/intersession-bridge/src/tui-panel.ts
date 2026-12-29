import {
  CustomEditor,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  Editor,
  CURSOR_MARKER,
  isViewportTUI,
  type Component,
  type EditorTheme,
  type Focusable,
  type KeyId,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  terminalFocusTracker,
  TerminalInputObserver,
  type PassiveWheelEvent,
} from "./terminal-input-observer.ts";
import {
  appendScrollbarColumns,
  computeScrollbarGeometry,
  fitContentLine,
} from "./tui-scrollbar.ts";
import {
  stripInteractionSummaryTags,
  isAdvisorySteerHeaderLine,
  ADVISORY_STEER_HEADER,
} from "./live-output.ts";
import { getMessages } from "./i18n/index.ts";
import { formatContextUsage } from "./topology.ts";
import { getBridgeSpiRegistry, type PendingPseudoCompactNotice, type ProfilePolicySpec } from "./spi.ts";
import { formatPauseBanner, safeWaiterActor, type PauseStateSnapshot } from "./stw-pause.ts";
import { asTuiLayoutInternals, asTuiTerminalInfo, asTerminalInputEmitter } from "./host-compat.ts";
import type {
  DelegationStatusSummary,
  DirectSteerResult,
  TaskRecord,
  WorkerBinding,
  WorkerHistoryEntry,
  WorkerLiveSnapshot,
  WorkerStatus,
} from "./types.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const FAKE_CURSOR_START = "\u001b_pi:fc\u0007";
const FAKE_CURSOR_END = "\u001b_pi:/fc\u0007";

/**
 * Replaces pi-tui's inverse-video fake cursor markers with a dim underlined
 * "ghost cursor" while the terminal is unfocused, preserving exact display width,
 * empty lines, and trailing spaces.
 */
export function applyUnfocusedGhostCursor(lines: string[]): string[] {
  return lines.map((line) => {
    if (!line.includes(CURSOR_MARKER) && !line.includes(FAKE_CURSOR_START)) return line;
    const stripped = line.split(CURSOR_MARKER).join("");
    let result = "";
    let rest = stripped;
    while (true) {
      const start = rest.indexOf(FAKE_CURSOR_START);
      if (start === -1) {
        result += rest;
        break;
      }
      result += rest.slice(0, start);
      const after = rest.slice(start + FAKE_CURSOR_START.length);
      const end = after.indexOf(FAKE_CURSOR_END);
      const cursorText = end === -1 ? after : after.slice(0, end);
      result += `\u001b[4m\u001b[2m${cursorText}\u001b[24m\u001b[22m`;
      rest = end === -1 ? "" : after.slice(end + FAKE_CURSOR_END.length);
    }
    return result;
  });
}

/** Shared focus-driven editor rendering: dim border + ghost cursor only when unfocused. */
function renderEditorWithFocusState(
  editor: Editor,
  renderBase: () => string[],
): string[] {
  if (terminalFocusTracker.isFocused) return renderBase();
  const originalBorderColor = editor.borderColor;
  try {
    editor.borderColor = (str: string) => `\u001b[2m${originalBorderColor(str)}\u001b[22m`;
    return applyUnfocusedGhostCursor(renderBase());
  } finally {
    editor.borderColor = originalBorderColor;
  }
}

function attachFocusInvalidation(editor: Editor, tui: TUI): () => void {
  return terminalFocusTracker.subscribe(() => {
    editor.invalidate();
    tui.requestRender();
  });
}
export const DEFAULT_MAX_VISIBLE_TREE_ROWS = 6;
/** A raw tool block longer than this is folded by default in the full-screen session view. */
export const DEFAULT_TOOL_FOLD_LINES = 8;

const IN_FLIGHT_DIRECT_STEER_STATUSES = new Set<WorkerStatus>([
  "waiting_llm",
  "running_tool",
  "pending_idle",
]);

export interface WorkerPanelEntry {
  binding: WorkerBinding;
  activeTask?: TaskRecord;
  live: WorkerLiveSnapshot;
  treePrefix?: string;
  /** Profile policy snapshot for UI capability gating (e.g. allowIdleDirectSteer). */
  profilePolicy?: ProfilePolicySpec;
}

export interface DelegationPanelData {
  summary: DelegationStatusSummary;
  workers: WorkerPanelEntry[];
  expanded: boolean;
  tailLines: number;
  maxVisibleRows?: number;
  /** Dynamic root session name from ModePolicy.topology.rootActor (never hardcoded). */
  rootActor: string;
  /** Root session live state from host agent_start/agent_end or ctx.isIdle?.() hooks. */
  rootBusy?: boolean;
  rootModel?: string;
  rootThinkingLevel?: string;
  /** Session currently shown in the TUI viewport (rootActor or a child worker). */
  activeSessionTarget?: string;
  /** True while a child full-screen view is open: host outer widgets render 0 rows. */
  suppressed?: boolean;
  /** Pure-mechanism soft pause gate snapshot for live drain feedback. */
  pauseState?: PauseStateSnapshot;
  /** Node names currently parked at the gate (never rendered as stalled). */
  frozenWaiters?: ReadonlySet<string>;
  /** Node names currently waiting for a stagger release slot. */
  staggeringWaiters?: ReadonlySet<string>;
}

export interface ArrowDownFocusCheckInput {
  data: string;
  hasFocusableNodes: boolean;
  isShowingAutocomplete: boolean;
  historyIndex: number;
  lines: string[];
  cursor: { line: number; col: number };
}

export interface DelegationEditorCallbacks {
  canFocusTree: () => boolean;
  focusTree: () => void;
  /** Pre-emptive submit interceptor for streaming-safe control commands. Return true when handled. */
  onBeforeSubmit?: (text: string) => boolean;
}

export interface DelegationLiveWidgetOptions {
  /** Called on Enter in the tree; the caller switches the viewport but keeps focus in this tree. */
  onSelectSession?: (target: string) => void;
  /** Called when focus leaves the tree (↑ past Row 0 / Escape / Ctrl+Alt+O). */
  onReturnFocus?: () => void;
  /** Suppress the internal spinner timer when a parent driver (e.g. fullscreen) owns animation ticks. */
  disableSpinner?: boolean;
  /** External spinner frame index provider used together with `disableSpinner`. */
  getSpinnerFrame?: () => number;
}

export interface DelegationLiveWidgetHandle extends Component, Focusable {
  dispose(): void;
  handleInput(data: string): void;
  /** Focus tree and place the cursor on `targetName` (default: current viewing session). */
  focusFirst(targetName?: string): boolean;
  blur(): void;
  hasVisibleNodes(): boolean;
  /** True when the tree should expand (non-offline child exists or offline child still being viewed). */
  hasActiveNodes(): boolean;
  getSelectedSession(): string | undefined;
  setSelectedSession(sessionName?: string): void;
  /** Move the selected cursor by exactly one row without switching viewport or focus. */
  moveCursor(delta: -1 | 1): void;
  /** Toggle collapsing/hiding all offline sessions (preserving online descendants). */
  toggleHideOfflineSessions(): void;
  isHidingOfflineSessions(): boolean;
  /** Scroll the tree viewport by one row without moving the cursor or changing focus. */
  scrollViewport(delta: -1 | 1): boolean;
  /** Backwards-compatible aliases. */
  getSelectedWorker(): string | undefined;
  setSelectedWorker(workerName?: string): void;
}

/** Unified Row 0 root + indented child worker row in the bottom Sessions Tree. */
export interface VisibleTreeRow {
  /** True for the fixed Row 0 root session (`rootActor`). */
  isRoot: boolean;
  name: string;
  profile: string;
  status: WorkerStatus;
  /** Overrides the badge label for the root's synthetic streaming/idle status. */
  badgeLabel?: string;
  entry?: WorkerPanelEntry;
  depth: number;
  treeGuide: string;
  model?: string;
  thinkingLevel?: string;
}

export interface BuildVisibleTreeRowsOptions {
  rootBusy?: boolean;
  rootModel?: string;
  rootThinkingLevel?: string;
  /** Currently viewed offline child (or ancestors) temporarily retained in the tree. */
  pinnedNames?: ReadonlySet<string>;
  /** Node names parked at the gate before unfreeze (rendered as `frozen`). */
  frozenWaiters?: ReadonlySet<string>;
  /** Node names waiting for a stagger slot (rendered as `waiting_unfreeze`). */
  staggeringWaiters?: ReadonlySet<string>;
  /** Collapse/hide all offline sessions while preserving online descendants. */
  hideOfflineSessions?: boolean;
}

export interface DirectSteerEligibility {
  allowed: boolean;
  reason?: string;
}

/**
 * Option-A ArrowDown focus-transfer predicate:
 * Only transfer focus from the main editor to the below-editor worker tree when:
 * 1) key is ArrowDown,
 * 2) tree has at least one focusable node,
 * 3) autocomplete popup is NOT open,
 * 4) editor is NOT browsing prompt history (historyIndex === -1), and
 * 5) editor is empty OR cursor is on the last line at the end of that line.
 */
export function shouldFocusTreeOnArrowDown(input: ArrowDownFocusCheckInput): boolean {
  if (!matchesKey(input.data, "down")) return false;
  if (!input.hasFocusableNodes) return false;
  if (input.isShowingAutocomplete) return false;
  if (input.historyIndex !== -1) return false;

  const lines = input.lines;
  if (lines.length === 0) return true;
  if (lines.length === 1 && lines[0] === "") return true;

  // Editor tracks the cursor in logical lines/columns, so a soft-wrapped logical
  // last line still has cursor.line === lines.length - 1. Transfer only once the
  // cursor has reached the end of that logical line (no more visual rows below).
  const lastLineIdx = lines.length - 1;
  if (input.cursor.line !== lastLineIdx) return false;
  const lastLineLen = lines[lastLineIdx]?.length ?? 0;
  return input.cursor.col >= lastLineLen;
}

/**
 * Ctrl+Alt+O variants seen across terminals:
 * - legacy ESC + Ctrl+O (ESC followed by 0x0f), incl. Windows ConPTY / VS Code Terminal;
 * - Kitty CSI-u / xterm modifyOtherKeys for lowercase `o` (111) or uppercase `O` (79).
 *
 * Host `@earendil-works/pi-tui` MODIFIERS = { shift: 1, alt: 2, ctrl: 4, super: 8 },
 * and CSI-u / modifyOtherKeys send modValue = 1 + modifiers. Ctrl+Alt is therefore
 * 1 + 2 + 4 = 7 (or 7 | 64 | 128 with CapsLock/NumLock). Plain Ctrl is 1 + 4 = 5
 * and MUST NOT be hijacked (Ctrl+O toggles tool output expansion).
 */
const CSI_U_CTRL_ALT_O = /^\u001b\[(?:79|111)(?::\d*)?(?::\d+)?;(\d+)(?::\d+)?u$/;
const MODIFY_OTHER_KEYS_CTRL_ALT_O = /^\u001b\[27;(\d+);(?:79|111)~$/;
const CSI_U_SHIFT_ALT_M = /^\u001b\[(?:77|109)(?::\d*)?(?::\d+)?;(\d+)(?::\d+)?u$/;
const MODIFY_OTHER_KEYS_SHIFT_ALT_M = /^\u001b\[27;(\d+);(?:77|109)~$/;
const CSI_U_ALT_H = /^\u001b\[(?:72|104)(?::\d*)?(?::\d+)?;(\d+)(?::\d+)?u$/;
const MODIFY_OTHER_KEYS_ALT_H = /^\u001b\[27;(\d+);(?:72|104)~$/;
const CSI_U_ALT_SHIFT_Q = /^\u001b\[(?:81|113)(?::\d*)?(?::\d+)?;(\d+)(?::\d+)?u$/;
const MODIFY_OTHER_KEYS_ALT_SHIFT_Q = /^\u001b\[27;(\d+);(?:81|113)~$/;
const LOCK_MASK = 64 | 128;
const ALT_MODIFIERS = 2;
const ALT_SHIFT_MODIFIERS = 1 | 2;
const CTRL_ALT_MODIFIERS = 2 | 4;
const CTRL_MODIFIERS = 4;

function hasModifierValue(modValue: number, expected: number): boolean {
  return ((modValue - 1) & ~LOCK_MASK) === expected;
}

export function matchesSessionTreeToggleKey(data: string, shortcutKey?: string): boolean {
  const shortcut = shortcutKey?.trim();
  if (shortcut && matchesKey(data, shortcut as KeyId)) return true;
  if (matchesKey(data, "ctrl+alt+o")) return true;
  if (data === "\u001b\u000f") return true;
  const csiU = data.match(CSI_U_CTRL_ALT_O);
  if (csiU) return hasModifierValue(Number(csiU[1]), CTRL_ALT_MODIFIERS);
  const otherKeys = data.match(MODIFY_OTHER_KEYS_CTRL_ALT_O);
  if (otherKeys) return hasModifierValue(Number(otherKeys[1]), CTRL_ALT_MODIFIERS);
  return false;
}

/**
 * Shift+Alt+M variants across terminals (M10.15 U1-C):
 * - Host `matchesKey(data, "shift+alt+m")` / `matchesKey(data, "alt+shift+m")`
 * - legacy ESC + uppercase M (`\x1bM`)
 * - Kitty CSI-u / xterm modifyOtherKeys for `m` (109) / `M` (77) with Shift+Alt
 *   (modValue 1 + shift(1) + alt(2) = 4, optionally OR'd with lock bits).
 * Strictly rejects plain `m`/`M`, `ctrl+m`, `alt+m` and `ctrl+alt+m`.
 */
export function matchesModelMixerKey(data: string): boolean {
  if (matchesKey(data, "shift+alt+m") || matchesKey(data, "alt+shift+m")) return true;
  if (data === "\u001bM") return true;
  const csiU = data.match(CSI_U_SHIFT_ALT_M);
  if (csiU) return hasModifierValue(Number(csiU[1]), ALT_SHIFT_MODIFIERS);
  const otherKeys = data.match(MODIFY_OTHER_KEYS_SHIFT_ALT_M);
  if (otherKeys) return hasModifierValue(Number(otherKeys[1]), ALT_SHIFT_MODIFIERS);
  return false;
}

/**
 * Alt+H variants (M10.15 U1-C): toggles hiding/collapsing all offline sessions
 * in the Agent Tree without colliding with Ctrl+Alt+O / Shift+Alt+M / Alt+Shift+Q
 * or Alt+T/P/R/O/S/A.
 */
export function matchesHideOfflineToggleKey(data: string): boolean {
  if (matchesKey(data, "alt+h")) return true;
  if (data === "\u001bh" || data === "\u001bH") return true;
  const csiU = data.match(CSI_U_ALT_H);
  if (csiU) return hasModifierValue(Number(csiU[1]), ALT_MODIFIERS);
  const otherKeys = data.match(MODIFY_OTHER_KEYS_ALT_H);
  if (otherKeys) return hasModifierValue(Number(otherKeys[1]), ALT_MODIFIERS);
  return false;
}

/**
 * Alt+Shift+Q variants across terminals (including Windows ConPTY / VS Code Terminal):
 * - Host `matchesKey(data, "alt+shift+q")`
 * - legacy ESC + uppercase `Q` (`\x1bQ`)
 * - Kitty CSI-u / xterm modifyOtherKeys for `q` (113) / `Q` (81) with Alt+Shift (modValue 4).
 */
export function matchesHoldQueueKey(data: string): boolean {
  if (matchesKey(data, "alt+shift+q")) return true;
  if (data === "\u001bQ") return true;
  const csiU = data.match(CSI_U_ALT_SHIFT_Q);
  if (csiU) return hasModifierValue(Number(csiU[1]), ALT_SHIFT_MODIFIERS);
  const otherKeys = data.match(MODIFY_OTHER_KEYS_ALT_SHIFT_Q);
  if (otherKeys) return hasModifierValue(Number(otherKeys[1]), ALT_SHIFT_MODIFIERS);
  return false;
}

/** Plain Ctrl+O (modValue 5, or legacy 0x0f) for tool output fold/expand in modern terminals. */
export function matchesPlainCtrlO(data: string): boolean {
  if (data === "\u000f" || matchesKey(data, "ctrl+o")) return true;
  const csiU = data.match(CSI_U_CTRL_ALT_O);
  if (csiU) return hasModifierValue(Number(csiU[1]), CTRL_MODIFIERS);
  const otherKeys = data.match(MODIFY_OTHER_KEYS_CTRL_ALT_O);
  if (otherKeys) return hasModifierValue(Number(otherKeys[1]), CTRL_MODIFIERS);
  return false;
}

/** Shift+↑ / Shift+↓ variants (CSI, xterm 1;2, rxvt), never plain arrows or printable A/B. */
const SHIFT_UP_SEQUENCES = new Set([
  "\u001b[1;2A", "\u001b[1;2:1A", "\u001b[a",
]);
const SHIFT_DOWN_SEQUENCES = new Set([
  "\u001b[1;2B", "\u001b[1;2:1B", "\u001b[b",
]);

export function matchesShiftArrowFineScroll(data: string): "up" | "down" | undefined {
  if (matchesKey(data, "shift+up") || SHIFT_UP_SEQUENCES.has(data)) return "up";
  if (matchesKey(data, "shift+down") || SHIFT_DOWN_SEQUENCES.has(data)) return "down";
  return undefined;
}

const CTRL_END_SEQUENCES = new Set([
  "\u001b[1;5F", "\u001b[1;5:1F", "\u001b[4;5~", "\u001b[8^",
]);
const CTRL_HOME_SEQUENCES = new Set([
  "\u001b[1;5H", "\u001b[1;5:1H", "\u001b[1;5~", "\u001b[7^",
]);

export function matchesCtrlEnd(data: string): boolean {
  return matchesKey(data, "ctrl+end") || CTRL_END_SEQUENCES.has(data);
}

export function matchesCtrlHome(data: string): boolean {
  return matchesKey(data, "ctrl+home") || CTRL_HOME_SEQUENCES.has(data);
}

export interface FullscreenRange {
  /** Inclusive 0-based start row in the component's rendered output. */
  start: number;
  /** Inclusive 0-based end row in the component's rendered output. */
  end: number;
}

export interface FullscreenRenderRanges {
  headerRange?: FullscreenRange;
  viewportRange?: FullscreenRange;
  editorRange?: FullscreenRange;
  treeRange?: FullscreenRange;
}

function isInRange(range: FullscreenRange | undefined, row: number): boolean {
  return Boolean(range && row >= range.start && row <= range.end);
}

/**
 * Child-session Editor: shares the main editor's ArrowDown focus-transfer guard
 * so ArrowDown at the end of the draft reaches the bottom Sessions Tree instead of
 * being swallowed by the child Editor (and trapping the user in the child view).
 */
class SessionChildEditor extends Editor {
  private readonly canFocusTree: () => boolean;
  private readonly focusTree: () => void;
  private readonly unsubscribeFocus: () => void;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    hooks: { canFocusTree: () => boolean; focusTree: () => void },
  ) {
    super(tui, theme);
    this.canFocusTree = hooks.canFocusTree;
    this.focusTree = hooks.focusTree;
    this.unsubscribeFocus = attachFocusInvalidation(this, tui);
  }

  override render(width: number): string[] {
    return renderEditorWithFocusState(this, () => super.render(width));
  }

  dispose(): void {
    this.unsubscribeFocus();
  }

  override handleInput(data: string): void {
    const rawHistoryIndex = (this as unknown as { historyIndex?: unknown }).historyIndex;
    const historyIndex = typeof rawHistoryIndex === "number" ? rawHistoryIndex : -1;
    if (
      shouldFocusTreeOnArrowDown({
        data,
        hasFocusableNodes: this.canFocusTree(),
        isShowingAutocomplete: this.isShowingAutocomplete(),
        historyIndex,
        lines: this.getLines(),
        cursor: this.getCursor(),
      })
    ) {
      this.focusTree();
      return;
    }
    super.handleInput(data);
  }
}

export class DelegationCustomEditor extends CustomEditor {
  private readonly callbacks: DelegationEditorCallbacks;
  private readonly unsubscribeFocus: () => void;
  private readonly editorKeybindings: KeybindingsManager;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    callbacks: DelegationEditorCallbacks,
  ) {
    super(tui, theme, keybindings);
    this.callbacks = callbacks;
    this.editorKeybindings = keybindings;
    this.unsubscribeFocus = attachFocusInvalidation(this, tui);
  }

  override render(width: number): string[] {
    return renderEditorWithFocusState(this, () => super.render(width));
  }

  dispose(): void {
    this.unsubscribeFocus();
  }

  override handleInput(data: string): void {
    // Pre-emptive control-plane interception at the submit boundary: while the host is
    // streaming, upstream onSubmit unconditionally routes Enter to session.prompt(...,
    // streamingBehavior:"steer"), which can swallow or mis-route slash commands.
    // Handle streaming-safe control commands here before upstream sees the Enter key.
    if (
      this.callbacks.onBeforeSubmit &&
      !this.isShowingAutocomplete() &&
      !(this as unknown as { disableSubmit?: boolean }).disableSubmit &&
      (this.editorKeybindings.matches(data, "tui.input.submit") ||
        this.editorKeybindings.matches(data, "app.message.followUp"))
    ) {
      const cursor = this.getCursor();
      const currentLine = this.getLines()[cursor.line] ?? "";
      if (!(cursor.col > 0 && currentLine[cursor.col - 1] === "\\")) {
        const text = (this.getExpandedText?.() ?? this.getText()).trim();
        if (text && this.callbacks.onBeforeSubmit(text)) {
          this.setText("");
          return;
        }
      }
    }
    const rawHistoryIndex = (this as unknown as { historyIndex?: unknown }).historyIndex;
    const historyIndex = typeof rawHistoryIndex === "number" ? rawHistoryIndex : -1;
    if (
      shouldFocusTreeOnArrowDown({
        data,
        hasFocusableNodes: this.callbacks.canFocusTree(),
        isShowingAutocomplete: this.isShowingAutocomplete(),
        historyIndex,
        lines: this.getLines(),
        cursor: this.getCursor(),
      })
    ) {
      this.callbacks.focusTree();
      return;
    }
    super.handleInput(data);
  }
}

export function canDirectSteerEntry(entry: WorkerPanelEntry): DirectSteerEligibility {
  const binding = entry.binding;
  const { status, backend, capabilityBook } = binding;
  // Explicit runtime aborting guard: an in-flight abort must never accept new direct-steer text.
  const runtimeState = binding as unknown as { aborting?: boolean; status?: string };
  if (runtimeState.aborting === true || runtimeState.status === "aborting") {
    return {
      allowed: false,
      reason: "Direct-steer disabled: target session is aborting",
    };
  }
  if (status === "waiting_ask_tool") {
    return {
      allowed: false,
      reason: "Direct-steer disabled: target is waiting on ask_user (answer via worker_answer instead)",
    };
  }
  if (status === "offline") {
    return {
      allowed: false,
      reason: "Direct-steer disabled: target worker is offline",
    };
  }
  if (status === "error") {
    return {
      allowed: false,
      reason: "Direct-steer disabled: target worker is in error state",
    };
  }
  if (status === "idle") {
    if (entry.binding.stoppedWaiting) {
      return { allowed: true };
    }
    if (entry.profilePolicy?.allowIdleDirectSteer === true) {
      // Policy grants idle direct-steer: wake the dormant worker via a generic prompt.
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "Direct-steer disabled: target session has already settled (idle)",
    };
  }
  if (!IN_FLIGHT_DIRECT_STEER_STATUSES.has(status)) {
    return {
      allowed: false,
      reason: `Direct-steer disabled: target status=${status} is not an in-flight unsettled turn`,
    };
  }
  if (
    status !== "pending_idle" &&
    (capabilityBook?.steerMode === "idle_only" || backend === "agy-cli")
  ) {
    return {
      allowed: false,
      reason: `Direct-steer disabled: backend=${backend} does not support live steering during an active turn`,
    };
  }
  return { allowed: true };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatStatusTimestamp(timestamp?: number, now = Date.now()): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return "-";
  const d = new Date(timestamp);
  const current = new Date(now);
  const sameDay =
    d.getFullYear() === current.getFullYear() &&
    d.getMonth() === current.getMonth() &&
    d.getDate() === current.getDate();
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (sameDay) return hms;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}

function formatElapsed(startedAt?: number, now = Date.now()): string {
  if (!startedAt || startedAt <= 0) return "";
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${pad2(rem)}s`;
}

/**
 * Compact duration formatter for the dual work timers.
 * `<60s` -> `8s`; `<60m` -> `3m12s`; `>=60m` -> `1h04m`; missing/invalid -> `-`.
 */
export function formatCompactDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${pad2(sec % 60)}s`;
  return `${Math.floor(min / 60)}h${pad2(min % 60)}m`;
}

/** Accumulated work time including the live in-memory segment, or `undefined` before any. */
export function computeAccumulatedWorkMs(
  binding: WorkerBinding,
  live: WorkerLiveSnapshot,
  now = Date.now(),
): number | undefined {
  const base = binding.accumulatedWorkMs;
  const segment = live.workSegmentStartedAt;
  if (base === undefined && segment === undefined) return undefined;
  const liveDelta = segment !== undefined ? Math.max(0, now - (live.ongoingPausedMs ?? 0) - segment) : 0;
  return Math.max(0, (base ?? 0) + liveDelta);
}

/** Legacy time since the last valid LLM reply (kept for compatibility). */
export function computeSinceLlmMs(
  binding: WorkerBinding,
  live: WorkerLiveSnapshot,
  now = Date.now(),
): number | undefined {
  const at = binding.lastLlmReplyAt ?? live.lastLlmReplyAt;
  if (at === undefined || !Number.isFinite(at) || at <= 0) return undefined;
  return Math.max(0, now - at);
}

/**
 * Δ = time since the latest state/activity change (status transition, tool step, or
 * non-empty streaming delta). Complete `idle`, `offline`, and terminal `error` freeze Δ
 * entirely (`undefined` -> `-`), so it never ticks while a worker is settled.
 */
export function computeSinceActivityMs(
  binding: WorkerBinding,
  live: WorkerLiveSnapshot,
  now = Date.now(),
): number | undefined {
  if (binding.status === "idle" || binding.status === "offline" || binding.status === "error") {
    return undefined;
  }
  const at = live.lastActivityAt ?? live.lastDeltaAt ?? binding.statusEnteredAt;
  if (at === undefined || !Number.isFinite(at) || at <= 0) return undefined;
  return Math.max(0, now - (live.ongoingPausedMs ?? 0) - at);
}

/** Compact `W:<fmt> Δ:<fmt>` timer cluster used in the below-editor row. */
export function formatDualTimers(
  binding: WorkerBinding,
  live: WorkerLiveSnapshot,
  now = Date.now(),
  align = false,
): string {
  const work = formatCompactDuration(computeAccumulatedWorkMs(binding, live, now));
  const delta = formatCompactDuration(computeSinceActivityMs(binding, live, now));
  if (!align) return `W:${work} Δ:${delta}`;
  return `W:${work.padEnd(5)} Δ:${delta.padEnd(5)}`;
}

/** Mini context usage bar (`████░░`) for wide below-editor Agent Tree rows (`width >= 100`). */
export function formatContextUsageBar(
  usage?: WorkerBinding["contextUsage"],
  cells = 6,
): string | undefined {
  if (
    !usage ||
    !Number.isFinite(usage.usedTokens) ||
    usage.usedTokens < 0 ||
    !usage.contextWindow ||
    !Number.isFinite(usage.contextWindow) ||
    usage.contextWindow <= 0
  ) {
    return undefined;
  }
  const safeCells = Math.max(5, Math.min(8, Math.floor(cells)));
  const pct = Math.max(
    0,
    Math.min(100, usage.percent ?? Math.round((usage.usedTokens / usage.contextWindow) * 100)),
  );
  const filled = Math.max(0, Math.min(safeCells, Math.round((pct / 100) * safeCells)));
  return `${"█".repeat(filled)}${"░".repeat(safeCells - filled)}`;
}

function shortModelLabel(binding: { model?: string; thinkingLevel?: string }): string {
  if (!binding.model) return "default";
  const slash = binding.model.lastIndexOf("/");
  const base = slash >= 0 ? binding.model.slice(slash + 1) : binding.model;
  return `${base}${binding.thinkingLevel ? `:${binding.thinkingLevel}` : ""}`;
}

function isExecutingStopStatus(status: WorkerStatus): boolean {
  return status === "starting" || status === "waiting_llm" || status === "running_tool";
}

export function formatStopBanner(entries: readonly WorkerPanelEntry[]): string | undefined {
  let stopping = 0;
  let parked = 0;
  let queuedForUnfreeze = 0;
  for (const entry of entries) {
    const sw = entry.binding.stoppedWaiting;
    if (!sw || entry.binding.status === "offline") continue;
    if (isExecutingStopStatus(entry.binding.status)) stopping += 1;
    else parked += 1;
    if (sw.pendingDeliveryAfterUnfreeze) queuedForUnfreeze += 1;
  }
  const total = stopping + parked;
  if (total === 0) return undefined;
  const parts: string[] = [];
  if (stopping > 0) parts.push(`${stopping} stopping`);
  if (parked > 0) parts.push(`${parked} parked`);
  if (queuedForUnfreeze > 0) parts.push(`${queuedForUnfreeze} queued for /unfreeze`);
  return `⏹ STOPPED-WAITING: ${total} node(s) (${parts.join(" · ")}) · /stop clear or steer to resume`;
}

function statusBadgeLabel(status: WorkerStatus): string {
  switch (status) {
    case "starting":
      return "starting";
    case "waiting_llm":
      return "waiting-llm";
    case "running_tool":
      return "running-tool";
    case "waiting_ask_tool":
      return "[ASK] waiting-ask";
    case "pending_idle":
      return "pending-idle";
    case "idle":
      return "idle";
    case "offline":
      return "offline";
    case "error":
      return "error";
  }
}

function renderWorkerIcon(status: WorkerStatus, theme: Theme, frameIdx: number): string {
  switch (status) {
    case "starting":
    case "waiting_llm":
    case "running_tool":
      return theme.fg("accent", SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length] ?? "●");
    case "waiting_ask_tool":
      return theme.fg("warning", "?");
    case "pending_idle":
      return theme.fg("warning", "⏸");
    case "idle":
      return theme.fg("success", "✓");
    case "error":
      return theme.fg("error", "✗");
    case "offline":
      return theme.fg("dim", "◌");
  }
}

function styleStatusBadge(status: WorkerStatus, theme: Theme): string {
  const label = statusBadgeLabel(status);
  switch (status) {
    case "starting":
    case "waiting_llm":
    case "running_tool":
      return theme.fg("accent", label);
    case "waiting_ask_tool":
    case "pending_idle":
      return theme.fg("warning", label);
    case "idle":
      return theme.fg("success", label);
    case "error":
      return theme.fg("error", label);
    case "offline":
      return theme.fg("muted", label);
  }
}

function isDiscardedWorkerBinding(binding?: Pick<WorkerBinding, "lifecycle">): boolean {
  const lifecycle = binding?.lifecycle as string | undefined;
  return lifecycle === "discarded" || lifecycle === "retired";
}

function workerStatusSortRank(status: WorkerStatus): number {
  switch (status) {
    case "starting":
    case "waiting_llm":
    case "running_tool":
    case "waiting_ask_tool":
    case "pending_idle":
      return 0;
    case "idle":
      return 1;
    case "error":
      return 2;
    case "offline":
      return 3;
  }
}

/**
 * Build the unified bottom Sessions Tree: Row 0 is always the dynamic root session
 * (`rootActor`), with all non-discarded child workers (including `offline(suspended)`)
 * indented beneath. Discarded/retired workers are omitted unless explicitly pinned.
 */
export function buildVisibleTreeRows(
  entries: WorkerPanelEntry[],
  rootActor: string,
  options: BuildVisibleTreeRowsOptions = {},
): { rows: VisibleTreeRow[]; hiddenOfflineCount: number } {
  const pinned = options.pinnedNames ?? new Set<string>();
  const hideOffline = options.hideOfflineSessions === true;
  const hiddenOfflineCount = hideOffline
    ? entries.filter((entry) => entry.binding.status === "offline").length
    : 0;
  const includedEntries = entries.filter((entry) => {
    if (hideOffline && entry.binding.status === "offline") return false;
    return !isDiscardedWorkerBinding(entry.binding) || pinned.has(entry.binding.name);
  });
  const rootRow: VisibleTreeRow = {
    isRoot: true,
    name: rootActor,
    profile: rootActor,
    status: options.rootBusy ? "waiting_llm" : "idle",
    badgeLabel: options.rootBusy ? "streaming" : "idle",
    depth: 0,
    treeGuide: "",
    model: options.rootModel,
    thinkingLevel: options.rootThinkingLevel,
  };
  const rows: VisibleTreeRow[] = [rootRow];
  if (includedEntries.length === 0) return { rows, hiddenOfflineCount };

  const byName = new Map(includedEntries.map((entry) => [entry.binding.name, entry]));
  const allByName = new Map(entries.map((entry) => [entry.binding.name, entry]));
  const childrenByParent = new Map<string, WorkerPanelEntry[]>();

  // Attach each visible node to its nearest visible ancestor (or rootActor row 0).
  // Offline-filtered / GC-removed parents are bypassed, and cycles fall back to
  // rootActor so no visible row is ever dropped or recursed into infinitely.
  const reaches = (start: string, target: string): boolean => {
    const seen = new Set<string>([start]);
    let cursor = allByName.get(start)?.binding.parent;
    while (cursor && cursor !== rootActor && !seen.has(cursor)) {
      if (cursor === target) return true;
      seen.add(cursor);
      cursor = allByName.get(cursor)?.binding.parent;
    }
    return false;
  };
  const attach = (parentName: string, entry: WorkerPanelEntry): void => {
    const list = childrenByParent.get(parentName) ?? [];
    list.push(entry);
    childrenByParent.set(parentName, list);
  };
  for (const entry of includedEntries) {
    const name = entry.binding.name;
    const seen = new Set<string>([name]);
    let cursor = entry.binding.parent;
    let parentName = rootActor;
    while (cursor && cursor !== rootActor && !seen.has(cursor)) {
      seen.add(cursor);
      const visibleParent = byName.get(cursor);
      if (visibleParent && visibleParent.binding.name !== name && !reaches(cursor, name)) {
        parentName = visibleParent.binding.name;
        break;
      }
      cursor = allByName.get(cursor)?.binding.parent;
    }
    attach(parentName, entry);
  }

  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        workerStatusSortRank(a.binding.status) - workerStatusSortRank(b.binding.status) ||
        a.binding.name.localeCompare(b.binding.name),
    );
  }

  // `ancestorHasMore` holds one continuation flag per ancestor level: true means
  // that ancestor has following siblings and its vertical line (│) must continue.
  const walk = (
    list: WorkerPanelEntry[],
    ancestorHasMore: boolean[],
    ancestors: ReadonlySet<string>,
  ): void => {
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]!;
      const isLast = i === list.length - 1;
      const indent = ancestorHasMore.map((hasMore) => (hasMore ? "│  " : "   ")).join("");
      const treeGuide = `${indent}${isLast ? "└─ " : "├─ "}`;
      const frozenWaiters = options.frozenWaiters;
      const staggeringWaiters = options.staggeringWaiters;
      const stopBadge = entry.binding.stoppedWaiting
        ? isExecutingStopStatus(entry.binding.status)
          ? "stopping"
          : "stopped-waiting"
        : undefined;
      const rowBadge = staggeringWaiters?.has(safeWaiterActor(entry.binding.name))
        ? "waiting_unfreeze"
        : frozenWaiters?.has(safeWaiterActor(entry.binding.name))
          ? "frozen"
          : stopBadge;
      rows.push({
        isRoot: false,
        name: entry.binding.name,
        profile: entry.binding.profile,
        status: entry.binding.status,
        ...(rowBadge ? { badgeLabel: rowBadge } : {}),
        entry,
        depth: ancestorHasMore.length + 1,
        treeGuide,
        model: entry.binding.model,
        thinkingLevel: entry.binding.thinkingLevel,
      });
      const children = childrenByParent.get(entry.binding.name);
      if (children?.length && !ancestors.has(entry.binding.name)) {
        walk(children, [...ancestorHasMore, !isLast], new Set([...ancestors, entry.binding.name]));
      }
    }
  };

  walk(childrenByParent.get(rootActor) ?? [], [], new Set([rootActor]));
  return { rows, hiddenOfflineCount };
}

/**
 * True when the root row + non-discarded children (including offline/suspended) should be visible.
 * M10.15 U3-A P0-3: an all-offline tree collapsed via `Alt+H` must stay expandable so the
 * header keeps rendering `offline hidden (N)` + `Alt+H show` and the user can re-expand.
 */
export function hasExpandableSessions(
  data: DelegationPanelData,
  rows: VisibleTreeRow[],
  hiddenOfflineCount = 0,
): boolean {
  if (!data.summary.enabled || data.suppressed) return false;
  if (hiddenOfflineCount > 0) return true;
  const visibleChild = rows.some(
    (row) => !row.isRoot && !isDiscardedWorkerBinding(row.entry?.binding),
  );
  const viewingChild =
    Boolean(data.activeSessionTarget) && data.activeSessionTarget !== data.rootActor;
  return visibleChild || viewingChild;
}

export function centerScrollOnIndex(
  index: number,
  currentOffset: number,
  visibleHeight: number,
  totalRows: number,
): number {
  if (visibleHeight <= 0 || totalRows <= visibleHeight) return 0;
  const maxScroll = Math.max(0, totalRows - visibleHeight);
  const offset = Math.max(0, Math.min(currentOffset, maxScroll));
  if (index >= offset && index < offset + visibleHeight) return offset;
  return Math.max(0, Math.min(maxScroll, index - Math.floor(visibleHeight / 2)));
}

/** True for pi-tui Editor's horizontal border row (including scroll indicators). */
function isEditorBorderLine(line: string): boolean {
  const plain = line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  return /^[─↑↓\d\s]*─[─↑↓\d\s]*$/.test(plain);
}

/**
 * Shed Editor chrome before touching the actual input/cursor lines.
 * Editor.render emits `[topBorder, ...inputLines, bottomBorder]` (plus optional
 * autocomplete rows), so peel the bottom border, then the top border, and only
 * then trim remaining non-input rows. Always keep at least one real input line —
 * never degrade to a lone horizontal border row.
 * Returns the number of lines actually removed.
 */
function trimEditorLinesForBudget(lines: string[], requestedDrop: number): number {
  let remaining = Math.max(0, requestedDrop);
  let dropped = 0;
  while (remaining > 0) {
    const borderIndices: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (isEditorBorderLine(lines[i]!)) borderIndices.push(i);
    }
    if (borderIndices.length === 0) break;
    const last = lines.length - 1;
    const idx = borderIndices.includes(last) ? last : borderIndices[0]!;
    lines.splice(idx, 1);
    remaining -= 1;
    dropped += 1;
    if (lines.length <= 1) break;
  }
  while (remaining > 0 && lines.length > 1) {
    const cursorIdx = lines.findIndex(
      (line) => line.includes(CURSOR_MARKER) || line.includes(FAKE_CURSOR_START),
    );
    const keepIdx = cursorIdx >= 0 ? cursorIdx : lines.findIndex((line) => !isEditorBorderLine(line));
    const target = keepIdx >= 0 ? keepIdx : lines.length - 1;
    lines.splice(target === lines.length - 1 ? 0 : lines.length - 1, 1);
    remaining -= 1;
    dropped += 1;
  }
  return dropped;
}

/** M10.3.5: standalone aboveEditor Pending prune notice (never merged into footer/identity bars). */
export function formatPendingPseudoCompactAboveEditor(
  notice: PendingPseudoCompactNotice,
  theme?: Theme,
): string | undefined {
  if (notice.pendingCount <= 0) return undefined;
  const core = `⚠ Pending prune: ${notice.pendingCount}`;
  const suffix = notice.deferredByDraft
    ? (notice.heldQueueCount ?? 0) > 0
      ? " · deferred: held/unsent draft"
      : " · deferred: unsent draft in editor (clear or send to resume)"
    : " · auto compact+prune & reload on all complete idle (do not leave unsent drafts)";
  return theme ? theme.fg("warning", `${core}${suffix}`) : `${core}${suffix}`;
}

/** Shared pure footer status line used by both root status bar and child full-screen view. */
export function formatDelegationFooterStatus(
  summary: DelegationStatusSummary,
  expanded: boolean,
  theme: Theme,
  pauseState?: PauseStateSnapshot,
): string | undefined {
  const pauseBanner = summary.pauseBanner ?? formatPauseBanner(pauseState);
  if (
    !summary.enabled &&
    !pauseBanner &&
    (summary.deleted || (summary.epoch === 0 && summary.totalWorkers === 0))
  ) {
    return undefined;
  }

  const updated = formatStatusTimestamp(summary.latestUpdatedAt);

  if (!summary.enabled) {
    return [
      ...(pauseBanner ? [theme.fg("warning", pauseBanner)] : []),
      theme.fg("dim", `○ delegation off (e${summary.epoch})`),
      theme.fg("dim", `updated ${updated}`),
    ].join(theme.fg("dim", " | "));
  }

  const parts: string[] = [
    ...(pauseBanner ? [theme.fg("warning", pauseBanner)] : []),
    theme.fg("accent", `● delegation ON (e${summary.epoch})`),
    summary.active > 0
      ? theme.fg("accent", `active: ${summary.active}`)
      : theme.fg("muted", "active: 0"),
    summary.pendingIdle > 0
      ? theme.fg("warning", `pending-idle: ${summary.pendingIdle}`)
      : theme.fg("muted", "pending-idle: 0"),
    summary.completeIdle > 0
      ? theme.fg("success", `idle: ${summary.completeIdle}`)
      : theme.fg("muted", "idle: 0"),
  ];

  if (summary.ready > 0) {
    parts.push(theme.fg("muted", `ready: ${summary.ready}`));
  }
  if (summary.error > 0) {
    parts.push(theme.fg("error", `error: ${summary.error}`));
  }

  parts.push(theme.fg("dim", `updated: ${updated}`));
  const nonDiscarded = summary.totalWorkers - summary.offline + (summary.suspended ?? 0);
  if (nonDiscarded > 0) {
    parts.push(theme.fg("dim", expanded ? "[Ctrl+Alt+O ▾]" : "[Ctrl+Alt+O ▸]"));
  }

  return parts.join(theme.fg("dim", " | "));
}

function formatCompactPreview(entry: WorkerPanelEntry, theme: Theme): string {
  if (entry.binding.status === "error" && entry.binding.lastError) {
    return theme.fg("error", entry.binding.lastError.replace(/\s+/g, " ").slice(0, 72));
  }
  if (entry.activeTask?.pendingJobs?.length) {
    const jobs = entry.activeTask.pendingJobs.map((j) => `${j.id}(${j.status ?? "running"})`).join(", ");
    return theme.fg("warning", `bg: ${jobs}`);
  }
  const lastLiveLine = [...entry.live.lines].reverse().find((line) => line.trim().length > 0);
  if (lastLiveLine) {
    const clean = lastLiveLine.replace(/\s+/g, " ").trim();
    const color =
      clean.startsWith("✗ ") || clean.startsWith("[stderr]")
        ? "error"
        : clean.startsWith("⟳ ") ||
            clean.startsWith("⚠ ") ||
            clean.startsWith("⏸ ") ||
            clean.startsWith("↳ direct-steer:")
          ? "warning"
          : clean.startsWith("→ ") || clean.startsWith("▶ ") || clean.startsWith("⚙ ")
            ? "accent"
            : "muted";
    return theme.fg(color, clean.slice(0, 72));
  }
  if (entry.live.activity && entry.live.activity !== "idle") {
    const color = entry.binding.status === "error" ? "error" : "muted";
    return theme.fg(color, entry.live.activity.replace(/\s+/g, " ").slice(0, 72));
  }
  return "";
}

/**
 * TUI 3.0 unified bottom Sessions Tree.
 * Row 0 is always the dynamic root session (`rootActor`); active child workers are
 * indented beneath. Two strictly distinct markers:
 *  - Active Viewing Marker (`●` + `[viewing]`): constant, marks the displayed session.
 *  - Tree Cursor Highlight (`❯`): only when keyboard focus is inside this tree.
 */
export function createDelegationLiveWidget(
  tui: TUI,
  theme: Theme,
  getData: () => DelegationPanelData,
  subscribe: (listener: () => void) => () => void,
  options: DelegationLiveWidgetOptions = {},
): DelegationLiveWidgetHandle {
  let frameIdx = 0;
  let selectedSessionName: string | undefined;
  let lastSelectedIndex = 0;
  let scrollOffset = 0;
  let focused = false;
  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;
  let lastHeaderRowCount = 1;
  let lastRenderedLineCount = 0;
  let hideOfflineSessions = false;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerIntervalMs: number | undefined;

  const invalidate = () => {
    cachedWidth = undefined;
    cachedLines = undefined;
  };

  const getVisibleState = () => {
    const data = getData();
    const pinnedNames = new Set<string>();
    if (data.activeSessionTarget && data.activeSessionTarget !== data.rootActor) {
      pinnedNames.add(data.activeSessionTarget);
    }
    const { rows, hiddenOfflineCount } = buildVisibleTreeRows(data.workers, data.rootActor, {
      rootBusy: data.rootBusy,
      rootModel: data.rootModel,
      rootThinkingLevel: data.rootThinkingLevel,
      pinnedNames,
      frozenWaiters: data.frozenWaiters,
      staggeringWaiters: data.staggeringWaiters,
      hideOfflineSessions,
    });
    const expandable = hasExpandableSessions(data, rows, hiddenOfflineCount);
    const maxRows = Math.max(1, Math.min(20, data.maxVisibleRows ?? DEFAULT_MAX_VISIBLE_TREE_ROWS));
    if (!expandable || rows.length === 0) {
      selectedSessionName = undefined;
      lastSelectedIndex = 0;
      scrollOffset = 0;
    } else {
      const stillPresent = selectedSessionName
        ? rows.findIndex((row) => row.name === selectedSessionName)
        : -1;
      if (stillPresent === -1) {
        const fallback = Math.max(0, Math.min(lastSelectedIndex, rows.length - 1));
        selectedSessionName = rows[fallback]!.name;
      }
      const selectedIndex = rows.findIndex((row) => row.name === selectedSessionName);
      lastSelectedIndex = selectedIndex;
      // Cursor is decoupled from the viewport: wheel scrolling may move the cursor
      // out of `[scrollOffset, scrollOffset + maxRows)` until focus/navigation re-centers it.
      const maxScroll = Math.max(0, rows.length - maxRows);
      scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
    }
    return { data, rows, maxRows, expandable, hiddenOfflineCount };
  };

  const isCursorVisible = (index: number, maxRows: number): boolean =>
    index >= scrollOffset && index < scrollOffset + maxRows;

  const ensureCursorCenteredIfOutOfView = (): void => {
    const { rows, maxRows } = getVisibleState();
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row.name === selectedSessionName);
    if (index < 0 || isCursorVisible(index, maxRows)) return;
    scrollOffset = centerScrollOnIndex(index, scrollOffset, maxRows, rows.length);
    invalidate();
  };

  const syncSpinner = () => {
    if (options.disableSpinner) {
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = undefined;
      }
      spinnerIntervalMs = undefined;
      return;
    }
    const data = getData();
    // When suppressed (e.g. child fullscreen view is active), stop the root spinner
    // so only the fullscreen component drives 250ms animation ticks.
    if (data.suppressed) {
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = undefined;
      }
      spinnerIntervalMs = undefined;
      return;
    }
    const pinnedNames = new Set<string>();
    if (data.activeSessionTarget && data.activeSessionTarget !== data.rootActor) {
      pinnedNames.add(data.activeSessionTarget);
    }
    const { rows } = buildVisibleTreeRows(data.workers, data.rootActor, {
      pinnedNames,
      frozenWaiters: data.frozenWaiters,
      staggeringWaiters: data.staggeringWaiters,
      hideOfflineSessions,
    });
    const frozenIds = new Set([...(data.frozenWaiters ?? [])].map((name) => safeWaiterActor(name)));
    const hasBusy =
      data.summary.enabled &&
      ((data.rootBusy === true && !frozenIds.has(safeWaiterActor(data.rootActor))) ||
        rows.some(
          (row) =>
            !row.isRoot &&
            !frozenIds.has(safeWaiterActor(row.name)) &&
            (row.status === "starting" ||
              row.status === "waiting_llm" ||
              row.status === "running_tool"),
        ));
    const hasPendingVisible =
      data.summary.enabled &&
      rows.some((row) => row.status === "pending_idle" || row.status === "waiting_ask_tool");
    const desiredInterval: number | undefined = hasBusy ? 250 : hasPendingVisible ? 1000 : undefined;
    if (desiredInterval === spinnerIntervalMs) return;
    const intervalChanged = spinnerIntervalMs !== undefined;
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
    spinnerIntervalMs = desiredInterval;
    if (desiredInterval === undefined) {
      // A2: when the spinner stops (zero-idle), force one final tail frame so the
      // last spinner glyph and `streaming` badge cannot remain frozen on Row 0.
      if (intervalChanged) {
        frameIdx = 0;
        invalidate();
        tui.requestRender();
      }
      return;
    }
    if (intervalChanged) {
      frameIdx = 0;
      invalidate();
      tui.requestRender();
    }
    spinnerTimer = setInterval(() => {
      frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length;
      invalidate();
      tui.requestRender();
    }, desiredInterval);
    spinnerTimer.unref?.();
  };

  const unsubscribe = subscribe(() => {
    syncSpinner();
    invalidate();
    tui.requestRender();
  });

  syncSpinner();

  const leaveTree = () => {
    focused = false;
    invalidate();
    options.onReturnFocus?.();
    tui.requestRender();
  };

  const selectIndex = (rawIndex: number): void => {
    const { rows } = getVisibleState();
    if (rows.length === 0) return;
    const maxRows = Math.max(1, Math.min(20, getData().maxVisibleRows ?? DEFAULT_MAX_VISIBLE_TREE_ROWS));
    const index = Math.max(0, Math.min(rows.length - 1, rawIndex));
    selectedSessionName = rows[index]?.name;
    lastSelectedIndex = index;
    const next = rows.findIndex((row) => row.name === selectedSessionName);
    if (next < scrollOffset) scrollOffset = next;
    if (next >= scrollOffset + maxRows) scrollOffset = next - maxRows + 1;
    invalidate();
    tui.requestRender();
  };

  const scrollViewport = (delta: -1 | 1): boolean => {
    const prevOffset = scrollOffset;
    const { rows, maxRows } = getVisibleState();
    const maxScroll = Math.max(0, rows.length - maxRows);
    scrollOffset = Math.max(0, Math.min(maxScroll, scrollOffset + delta));
    if (scrollOffset === prevOffset) return false;
    invalidate();
    tui.requestRender();
    return true;
  };

  return {
    get focused(): boolean {
      return focused;
    },
    set focused(value: boolean) {
      if (focused !== value) {
        focused = value;
        if (value) ensureCursorCenteredIfOutOfView();
        invalidate();
      }
    },
    hasVisibleNodes(): boolean {
      const { data, expandable } = getVisibleState();
      return data.summary.enabled && data.expanded && expandable;
    },
    hasActiveNodes(): boolean {
      const { expandable } = getVisibleState();
      return expandable;
    },
    focusFirst(targetName?: string): boolean {
      const { data, rows, expandable } = getVisibleState();
      if (!data.summary.enabled || !data.expanded || !expandable || rows.length === 0) return false;
      const desired = targetName ?? data.activeSessionTarget ?? data.rootActor;
      selectedSessionName = rows.some((row) => row.name === desired) ? desired : rows[0]!.name;
      focused = true;
      ensureCursorCenteredIfOutOfView();
      invalidate();
      tui.requestRender();
      return true;
    },
    blur(): void {
      if (!focused) return;
      focused = false;
      invalidate();
      tui.requestRender();
    },
    getSelectedSession(): string | undefined {
      const { rows, expandable } = getVisibleState();
      if (!expandable) return undefined;
      return rows.find((row) => row.name === selectedSessionName)?.name;
    },
    setSelectedSession(sessionName?: string): void {
      const { rows } = getVisibleState();
      if (sessionName && rows.some((row) => row.name === sessionName)) {
        selectedSessionName = sessionName;
      } else if (!sessionName) {
        selectedSessionName = undefined;
      }
      invalidate();
      tui.requestRender();
    },
    getSelectedWorker(): string | undefined {
      return this.getSelectedSession();
    },
    setSelectedWorker(workerName?: string): void {
      this.setSelectedSession(workerName);
    },
    moveCursor(delta: -1 | 1): void {
      const { rows, expandable } = getVisibleState();
      if (!expandable || rows.length === 0) return;
      const currentIndex = rows.findIndex((row) => row.name === selectedSessionName);
      selectIndex((currentIndex < 0 ? 0 : currentIndex) + delta);
    },
    scrollViewport,
    toggleHideOfflineSessions(): void {
      hideOfflineSessions = !hideOfflineSessions;
      const { rows } = getVisibleState();
      if (rows.length > 0 && !rows.some((row) => row.name === selectedSessionName)) {
        const fallback = Math.max(0, Math.min(lastSelectedIndex, rows.length - 1));
        selectedSessionName = rows[fallback]!.name;
        lastSelectedIndex = fallback;
      }
      invalidate();
      tui.requestRender();
    },
    isHidingOfflineSessions(): boolean {
      return hideOfflineSessions;
    },
    render(width: number): string[] {
      if (cachedLines && cachedWidth === width) return cachedLines;

      const { data, rows, maxRows, expandable, hiddenOfflineCount } = getVisibleState();
      // Suppressed during child full-screen view: zero rows, no duplicate tree/identity bar.
      if (!data.summary.enabled || data.suppressed || !expandable) {
        lastHeaderRowCount = 1;
        lastRenderedLineCount = 0;
        cachedWidth = width;
        cachedLines = [];
        return cachedLines;
      }

      const safeWidth = Math.max(24, width);
      const now = Date.now();
      const updated = formatStatusTimestamp(data.summary.latestUpdatedAt, now);
      const countsText = [
        `${data.summary.active} active`,
        `${data.summary.pendingIdle} pending-idle`,
        `${data.summary.completeIdle} idle`,
        ...(data.summary.error > 0 ? [`${data.summary.error} error`] : []),
      ].join(", ");

      if (!data.expanded) {
        const collapsedBanner = [formatPauseBanner(data.pauseState), formatStopBanner(data.workers)]
          .filter(Boolean)
          .join(" · ");
        const collapsedLine =
          theme.fg("accent", "▸ ") +
          theme.fg("muted", `Sessions (${countsText} · ${updated}`) +
          theme.fg("dim", " · Ctrl+Alt+O expand)") +
          (collapsedBanner ? ` ${theme.fg("warning", collapsedBanner)}` : "");
        cachedWidth = width;
        cachedLines = [truncateToWidth(collapsedLine, safeWidth)];
        lastHeaderRowCount = 1;
        lastRenderedLineCount = cachedLines.length;
        return cachedLines;
      }

      const isWide = safeWidth >= 100;
      const visibleSlice = rows.slice(scrollOffset, scrollOffset + maxRows);
      const rangeLabel = `[${scrollOffset + 1}-${scrollOffset + visibleSlice.length}/${rows.length}]`;
      const treeMsgs = getMessages().tree;
      const offlineToggleHint = hideOfflineSessions ? treeMsgs.showHint : treeMsgs.hideHint;
      // M10.15 U3-A P0-3: while offline sessions are hidden (including the all-offline
      // boundary), keep the `Alt+H show` affordance at the front of the header so it
      // survives width truncation and the tree never looks locked.
      const hint = hideOfflineSessions
        ? focused
          ? isWide
            ? `${offlineToggleHint} · ↑/↓ Enter · Shift+Alt+M · Alt+Shift+Q`
            : `${offlineToggleHint} · ↑/↓ select · Enter switch`
          : isWide
            ? `${offlineToggleHint} · Ctrl+Alt+O · Shift+Alt+M · Alt+Shift+Q`
            : `${offlineToggleHint} · ↓ focus · Ctrl+Alt+O toggle`
        : focused
          ? isWide
            ? `↑/↓ Enter · Shift+Alt+M · Alt+Shift+Q · ${offlineToggleHint}`
            : `↑/↓ select · Enter switch · ${offlineToggleHint}`
          : isWide
            ? `Ctrl+Alt+O · Shift+Alt+M · Alt+Shift+Q · ${offlineToggleHint}`
            : `↓ focus · Ctrl+Alt+O toggle · ${offlineToggleHint}`;
      const hiddenLabel = hideOfflineSessions && hiddenOfflineCount > 0
        ? ` · ${treeMsgs.offlineHidden(hiddenOfflineCount)}`
        : "";

      const lines: string[] = [];
      const header =
        theme.fg("accent", focused ? "▾ " : "▸ ") +
        theme.bold(theme.fg("toolTitle", "Sessions ")) +
        theme.fg("muted", `(${countsText}${hiddenLabel}) `) +
        theme.fg("dim", `${rangeLabel} · ${hint}`);
      lines.push(truncateToWidth(header, safeWidth));
      const pauseBanner = formatPauseBanner(data.pauseState);
      if (pauseBanner) {
        lines.push(truncateToWidth(theme.fg("warning", pauseBanner), safeWidth));
      }
      const stopBanner = formatStopBanner(data.workers);
      if (stopBanner) {
        lines.push(truncateToWidth(theme.fg("warning", stopBanner), safeWidth));
      }
      lastHeaderRowCount = 1 + (pauseBanner ? 1 : 0) + (stopBanner ? 1 : 0);

      const activeTarget = data.activeSessionTarget ?? data.rootActor;
      const prepared = visibleSlice.map((row, i) => {
        const rowIdx = scrollOffset + i;
        const isCursor = focused && rows[rowIdx]?.name === selectedSessionName;
        const isViewing = row.name === activeTarget;

        const cursor = isCursor ? theme.fg("accent", "❯ ") : "  ";
        const viewingDot = isViewing ? theme.fg("success", "● ") : "  ";
        const guide = row.treeGuide ? theme.fg("dim", row.treeGuide) : "";
        const icon = renderWorkerIcon(row.status, theme, options.getSpinnerFrame?.() ?? frameIdx);
        const displayName =
          isWide && !row.isRoot && row.status !== "offline" && visibleWidth(row.name) > 20
            ? truncateToWidth(row.name, 20, "…")
            : row.name;
        const nameText = isCursor
          ? theme.bold(theme.fg("accent", displayName))
          : isViewing
            ? theme.bold(theme.fg("success", displayName))
            : theme.bold(theme.fg("toolTitle", displayName));
        const badge = row.badgeLabel
          ? theme.fg(
              row.badgeLabel === "frozen" ||
                row.badgeLabel === "waiting_unfreeze" ||
                row.badgeLabel === "stopped-waiting" ||
                row.badgeLabel === "stopping"
                ? "warning"
                : row.status === "waiting_llm"
                  ? "accent"
                  : "success",
              row.badgeLabel,
            )
          : styleStatusBadge(row.status, theme);
        const viewingTag = isViewing ? theme.fg("success", " [viewing]") : "";
        const corePrefix = `${cursor}${viewingDot}${guide}${icon} ${nameText} ${badge}${viewingTag}`;
        return { row, corePrefix };
      });
      const wideCoreWidth = isWide
        ? Math.min(
            56,
            prepared.reduce((max, item) => {
              if (item.row.isRoot || !item.row.entry || item.row.status === "offline") return max;
              return Math.max(max, visibleWidth(item.corePrefix));
            }, 0),
          )
        : 0;

      for (const { row, corePrefix: rawCorePrefix } of prepared) {
        let corePrefix = rawCorePrefix;
        let fixedPart = "";
        let modelRendered = "";
        let previewRendered = "";
        if (row.isRoot) {
          // Compact root status: model + thinking level, never hardcoded name.
          const modelRaw = row.model
            ? shortModelLabel({ model: row.model, thinkingLevel: row.thinkingLevel })
            : row.thinkingLevel
              ? `default:${row.thinkingLevel}`
              : "default";
          fixedPart = "";
          modelRendered = ` ${theme.fg("dim", modelRaw)}`;
        } else if (row.entry && row.status === "offline") {
          // M10.5b Track 2: offline(suspended) renders as a single-line folded row
          // using only persisted `lastMessagePreview` (zero disk read, zero RPC).
          const rawPreview = row.entry.binding.lastMessagePreview;
          const cleanPreview = rawPreview
            ? rawPreview.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim().slice(0, 120)
            : "";
          const budget = Math.max(0, safeWidth - visibleWidth(corePrefix));
          if (budget > 2 && cleanPreview) {
            previewRendered = ` ${theme.fg("dim", "·")} ${theme.fg("muted", truncateToWidth(cleanPreview, Math.max(1, budget - 2)))}`;
          }
        } else if (row.entry) {
          const entry = row.entry;
          if (isWide && wideCoreWidth > 0) {
            const pad = Math.max(0, wideCoreWidth - visibleWidth(corePrefix));
            if (pad > 0) corePrefix += " ".repeat(pad);
          }
          const timers = formatDualTimers(entry.binding, entry.live, now, isWide);
          const ctxStr = formatContextUsage(entry.binding.contextUsage);
          const ctxBar = isWide ? formatContextUsageBar(entry.binding.contextUsage, 6) : undefined;
          const ctxPct = entry.binding.contextUsage?.percent;
          const barColor =
            ctxPct !== undefined && ctxPct >= 85
              ? "error"
              : ctxPct !== undefined && ctxPct >= 65
                ? "warning"
                : "muted";
          fixedPart =
            ` ${theme.fg("dim", timers)}` +
            (ctxStr ? ` ${theme.fg("dim", ctxStr)}${ctxBar ? ` ${theme.fg(barColor, ctxBar)}` : ""}` : "");
          const modelRaw = shortModelLabel(entry.binding);
          const preview = formatCompactPreview(entry, theme);
          let budget = Math.max(0, safeWidth - visibleWidth(corePrefix) - visibleWidth(fixedPart));
          if (budget > 0 && modelRaw) {
            const modelWithSpace = ` ${theme.fg("dim", modelRaw)}`;
            if (visibleWidth(modelWithSpace) <= budget) {
              modelRendered = modelWithSpace;
            } else {
              modelRendered = ` ${truncateToWidth(modelRaw, Math.max(1, budget - 1))}`;
            }
            budget = Math.max(0, budget - visibleWidth(modelRendered));
          }
          if (budget > 0 && preview) {
            previewRendered = ` ${theme.fg("dim", "·")} ${truncateToWidth(preview, Math.max(1, budget - 2))}`;
          }
        }
        lines.push(truncateToWidth(`${corePrefix}${fixedPart}${modelRendered}${previewRendered}`, safeWidth));
      }

      cachedWidth = width;
      cachedLines = lines;
      lastRenderedLineCount = lines.length;
      return lines;
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type !== "wheel" || !event.wheelDelta) return undefined;
      if (event.y < lastHeaderRowCount || event.y >= lastRenderedLineCount) return undefined;
      const changed = scrollViewport(event.wheelDelta < 0 ? -1 : 1);
      return { handled: true, render: changed };
    },
    handleInput(data: string): void {
      const { rows, maxRows, expandable } = getVisibleState();
      if (matchesHideOfflineToggleKey(data)) {
        hideOfflineSessions = !hideOfflineSessions;
        const next = getVisibleState();
        if (next.rows.length > 0 && !next.rows.some((row) => row.name === selectedSessionName)) {
          const fallback = Math.max(0, Math.min(lastSelectedIndex, next.rows.length - 1));
          selectedSessionName = next.rows[fallback]!.name;
          lastSelectedIndex = fallback;
        }
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesSessionTreeToggleKey(data) || matchesKey(data, "escape")) {
        leaveTree();
        return;
      }
      if (!expandable || rows.length === 0) {
        leaveTree();
        return;
      }
      const currentIndex = rows.findIndex((row) => row.name === selectedSessionName);
      const cursorVisible = currentIndex >= 0 && isCursorVisible(currentIndex, maxRows);
      // When the cursor was scrolled out of view by the wheel, any tree navigation or
      // confirmation key immediately re-centers it (clamped to [0, maxScroll]).
      const navigate = (targetIndex: number): void => {
        if (!cursorVisible && targetIndex >= 0) {
          scrollOffset = centerScrollOnIndex(targetIndex, scrollOffset, maxRows, rows.length);
          selectedSessionName = rows[targetIndex]?.name;
          lastSelectedIndex = targetIndex;
          invalidate();
          tui.requestRender();
          return;
        }
        selectIndex(targetIndex);
      };
      if (matchesKey(data, "up")) {
        // Row 0 is rootActor: ↑ past the top returns focus to the current session editor.
        if (currentIndex <= 0) {
          leaveTree();
          return;
        }
        navigate(Math.max(0, currentIndex - 1));
        return;
      }
      if (matchesKey(data, "down")) {
        if (currentIndex < rows.length - 1) navigate(currentIndex + 1);
        else if (!cursorVisible && currentIndex >= 0) navigate(currentIndex);
        return;
      }
      if (matchesKey(data, "home")) {
        navigate(0);
        return;
      }
      if (matchesKey(data, "end")) {
        navigate(rows.length - 1);
        return;
      }
      if (matchesKey(data, "return") || matchesKey(data, "enter") || data === "\r" || data === "\n") {
        if (!cursorVisible && currentIndex >= 0) {
          scrollOffset = centerScrollOnIndex(currentIndex, scrollOffset, maxRows, rows.length);
        }
        const target = rows[currentIndex]?.name;
        if (target) {
          // Enter switches the viewport; focus intentionally stays in the tree on this row.
          options.onSelectSession?.(target);
          invalidate();
          tui.requestRender();
        }
      }
    },
    invalidate,
    dispose() {
      unsubscribe();
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = undefined;
      }
      spinnerIntervalMs = undefined;
    },
  };
}

export type InspectBlockKind =
  | "task"
  | "task_steer"
  | "advisory_steer"
  | "direct_steer"
  | "direct_steer_memo"
  | "session_report"
  | "thinking"
  | "tool"
  | "assistant"
  | "error";

export interface InspectBlock {
  kind: InspectBlockKind;
  lines: string[];
}

export const INSPECT_BLOCK_LABEL: Record<InspectBlockKind, string> = {
  task: "[Task]",
  task_steer: "[Task Steer]",
  advisory_steer: ADVISORY_STEER_HEADER,
  direct_steer: "[Direct-Steer]",
  direct_steer_memo: "[Direct-Steer Memo]",
  session_report: "[Session Report]",
  thinking: "💭 Thinking",
  tool: "⚙ Tool",
  assistant: "✦ Assistant",
  error: "✗ Error",
};

type InspectColor = Parameters<Theme["fg"]>[0];

const INSPECT_BLOCK_COLOR: Record<InspectBlockKind, InspectColor> = {
  task: "accent",
  task_steer: "accent",
  advisory_steer: "warning",
  direct_steer: "warning",
  direct_steer_memo: "warning",
  session_report: "accent",
  thinking: "muted",
  tool: "warning",
  assistant: "success",
  error: "error",
};

function classifyUserMessageText(
  text: string,
  seenTaskIds: Set<string>,
  advisoryHeader?: string,
): InspectBlockKind {
  const trimmed = text.trimStart();
  if (isAdvisorySteerHeaderLine(trimmed, advisoryHeader)) return "advisory_steer";
  if (trimmed.startsWith("[External Direct-Steer]")) return "direct_steer";
  if (trimmed.startsWith("[Direct-Steer Memo]")) return "direct_steer_memo";
  if (trimmed.startsWith("[Session Report]")) return "session_report";
  if (/^\[(?:Task\s+Steer|steer)\b/i.test(trimmed)) return "task_steer";

  const taskMatch = trimmed.match(/^\[Task #([^\]]+)\]/);
  if (taskMatch) {
    const taskId = taskMatch[1]!.trim();
    if (seenTaskIds.has(taskId)) return "task_steer";
    seenTaskIds.add(taskId);
    return "task";
  }

  return "task";
}

function classifyLiveLine(
  line: string,
  seenLiveTaskIds: Set<string>,
  advisoryHeader?: string,
): InspectBlockKind {
  const text = line.trimStart();
  if (text.startsWith("✗") || text.startsWith("[stderr]")) return "error";
  if (text.startsWith("💭") || text.startsWith("⟳")) return "thinking";
  if (text.startsWith("↳ direct-steer:")) return "direct_steer";
  if (text.startsWith("↳ advisory_steer")) return "advisory_steer";
  if (isAdvisorySteerHeaderLine(text, advisoryHeader)) return "advisory_steer";
  if (text.startsWith("[External Direct-Steer]")) return "direct_steer";
  if (text.startsWith("[Direct-Steer Memo]")) return "direct_steer_memo";
  if (text.startsWith("[Session Report]") || text.startsWith("↳ [Session Report")) return "session_report";
  if (text.startsWith("> ")) {
    return classifyUserMessageText(text.slice(2), seenLiveTaskIds, advisoryHeader);
  }
  if (/^▶\s*\[(?:steer|Task\s+Steer)\b/i.test(text)) return "task_steer";
  if (text.startsWith("▶ ")) return "task";
  if (
    text.startsWith("→ ") ||
    text.startsWith("⚙") ||
    text.startsWith("$ ") ||
    text.startsWith("↳")
  ) {
    return "tool";
  }
  // A native ask_user question (rendered as "? [ask_user] ...") is a task line.
  if (text.startsWith("? [ask_user]")) return "task";
  if (text.startsWith("⏸") || text.startsWith("⚠") || text.startsWith("ℹ")) return "task";
  return "assistant";
}

function classifyHistoryEntry(
  entry: WorkerHistoryEntry,
  seenHistoryTaskIds: Set<string>,
  advisoryHeader?: string,
): InspectBlockKind {
  if (entry.isError || entry.role === "error") return "error";
  if (entry.role === "tool" || entry.toolName) return "tool";
  if (entry.role === "user") return classifyUserMessageText(entry.text, seenHistoryTaskIds, advisoryHeader);
  return "assistant";
}

export function buildInspectBlocks(
  history: WorkerHistoryEntry[],
  liveLines: string[],
  advisoryHeader?: string,
): InspectBlock[] {
  const blocks: InspectBlock[] = [];
  const pushBlock = (kind: InspectBlockKind, lines: string[], allowMerge = true) => {
    const clean = lines
      .map((line) => stripInteractionSummaryTags(String(line).replace(/\r/g, "")))
      .filter((line) => line.trim().length > 0);
    if (clean.length === 0) return;
    const last = blocks[blocks.length - 1];
    if (allowMerge && last && last.kind === kind) last.lines.push(...clean);
    else blocks.push({ kind, lines: clean });
  };

  const seenHistoryTaskIds = new Set<string>();
  const sliceStart = Math.max(0, history.length - 40);
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]!;
    const kind = classifyHistoryEntry(item, seenHistoryTaskIds, advisoryHeader);
    if (i < sliceStart) continue;
    const isUserOrigin =
      kind === "task" ||
      kind === "task_steer" ||
      kind === "advisory_steer" ||
      kind === "direct_steer" ||
      kind === "direct_steer_memo";
    // Strip observation-only <interaction_summary> tags from assistant previews.
    const displayText = kind === "assistant"
      ? stripInteractionSummaryTags(item.text)
      : item.text;
    pushBlock(kind, displayText.split("\n"), !isUserOrigin);
  }

  const seenLiveTaskIds = new Set<string>();
  for (const line of liveLines) {
    pushBlock(classifyLiveLine(line, seenLiveTaskIds, advisoryHeader), [line], true);
  }
  return blocks;
}

function renderInspectBlocks(
  blocks: InspectBlock[],
  innerWidth: number,
  toolsExpanded: boolean,
  theme: Theme,
): string[] {
  const out: string[] = [];
  for (const block of blocks) {
    out.push(theme.bold(theme.fg(INSPECT_BLOCK_COLOR[block.kind], INSPECT_BLOCK_LABEL[block.kind])));
    const raw = block.lines;
    const folded =
      block.kind === "tool" && !toolsExpanded && raw.length > DEFAULT_TOOL_FOLD_LINES;
    const shown = folded ? raw.slice(0, DEFAULT_TOOL_FOLD_LINES) : raw;
    const color = INSPECT_BLOCK_COLOR[block.kind];
    for (const line of shown) {
      for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
        if (!wrapped.trim()) continue;
        out.push(`  ${theme.fg(color, wrapped)}`);
      }
    }
    if (folded) {
      out.push(
        `  ${theme.fg("dim", `... +${raw.length - DEFAULT_TOOL_FOLD_LINES} lines (press Ctrl+O to expand)`)}`,
      );
    }
  }
  return out;
}

function terminalRows(tui: TUI): number {
  const candidate = asTuiTerminalInfo(tui) ?? {};
  return (
    candidate.terminal?.rows ??
    candidate.getSize?.()?.rows ??
    candidate.getSize?.()?.height ??
    candidate.terminalHeight ??
    40
  );
}

function sessionAlertText(entry: WorkerPanelEntry | undefined, status: WorkerStatus): string | undefined {
  const sw = entry?.binding.stoppedWaiting;
  if (sw && status !== "offline") {
    const modeLabel = sw.pendingDeliveryAfterUnfreeze
      ? `${sw.mode}, queued for /unfreeze`
      : sw.mode;
    return `Stopped-waiting (${modeLabel})${sw.reason ? `: ${sw.reason}` : ""} — send direct-steer / task_steer or /stop clear to resume.`;
  }
  const lines = entry?.live.lines ?? [];
  if (status === "error") {
    const lastError = entry?.binding.lastError;
    if (lastError) return lastError;
    const errorLine = [...lines].reverse().find((line) => line.trimStart().startsWith("✗"));
    return errorLine ?? "Session entered error state.";
  }
  if (status === "waiting_ask_tool") {
    const askLine = [...lines].reverse().find((line) => {
      const trimmed = line.trimStart();
      return trimmed.startsWith("⏸") || trimmed.startsWith("? [ask_user]");
    });
    return askLine ?? "Session is waiting on an ask_user question.";
  }
  return undefined;
}

/**
 * TUI 3.0 full-screen child session view (non-overlay `ctx.ui.custom`).
 * Vertical layout: 2-line header (+ conditional alert), message viewport, fixed
 * 1-line identity bar adjacent to the child Editor, unified bottom Sessions Tree,
 * and a 1-line shortcut hint. Focusable is implemented so `focused === true` is
 * propagated to the child Editor only when keyboard focus is on the Editor.
 */
export interface SessionFullscreenOptions {
  initialTarget: string;
  getRootActor: () => string;
  getRootStatus: () => { busy: boolean; model?: string; thinkingLevel?: string };
  getEntries: () => WorkerPanelEntry[];
  getTreeData: () => DelegationPanelData;
  getActiveTarget: () => string;
  setActiveTarget: (target: string) => void;
  /** Called on Enter over rootActor: closes the custom component and focuses the host tree Row 0. */
  onSwitchToRoot: () => void;
  /** Called when focus moves from the bottom tree back to the active child Editor. */
  onReturnFocus: () => void;
  onDirectSteer: (workerName: string, instruction: string) => Promise<DirectSteerResult>;
  onAbort: (taskId: string) => Promise<void>;
  /** Called on Shift+Alt+M to open the global Model Mixer without losing the editor draft. */
  onOpenModelMixer?: () => void;
  loadHistory: (workerName: string) => Promise<WorkerHistoryEntry[]>;
  subscribe: (listener: () => void) => () => void;
  shortcutKey?: string;
  /** Host render suspension handle for post-mount anchor verification. */
  suspension?: SuspendedHostRender;
  /** Optional injectable stdin for passive SGR wheel fallback tests. */
  passiveWheelStdin?: import("./terminal-input-observer.ts").InputEventEmitter;
}

/**
 * Fixed 1-line identity bar pinned directly above the active session input editor.
 * Shared by the host root widget and the child full-screen view so both views are symmetric.
 */
export function renderSessionIdentityLine(
  sessionName: string,
  profile: string,
  statusText: string,
  theme: Theme,
  extras?: string,
  pauseBanner?: string,
): string {
  const dot = statusText.startsWith("offline")
    ? theme.fg("dim", "◌")
    : theme.fg("success", "●");
  return (
    `${pauseBanner ? `${theme.fg("warning", pauseBanner)} ` : ""}` +
    `${dot} ${theme.fg("accent", "Viewing / Input:")} ` +
    `${theme.bold(theme.fg("toolTitle", sessionName))} ` +
    `${theme.fg("muted", `[${profile}]`)} ` +
    `${theme.fg("dim", `(${statusText}${extras ? ` · ${extras}` : ""})`)}`
  );
}

/**
 * Adapt Pi's extension `Theme` (passed to `ctx.ui.custom`) to the `EditorTheme`
 * required by `@earendil-works/pi-tui` `Editor`. Mirrors the host's
 * `getEditorTheme()` from its interactive theme module: `borderColor` and
 * `selectList` callbacks are functions, whereas `Theme` only exposes `fg`/`bg`
 * and styling helpers. Passing `Theme` directly makes `Editor.renderTopBorder`
 * fail with `this.borderColor is not a function`.
 */
export function editorThemeFromHostTheme(theme: Theme): EditorTheme {
  return {
    borderColor: (str: string) => theme.fg("borderMuted", str),
    selectList: {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("muted", text),
      noMatch: (text: string) => theme.fg("muted", text),
    },
  };
}

interface StackEntryLike {
  component: unknown;
  visible?: boolean | ((viewport: unknown) => boolean);
}

function componentContains(root: unknown, target: unknown, visited = new Set<object>()): boolean {
  if (!root || typeof root !== "object") return false;
  if (root === target) return true;
  if (visited.has(root)) return false;
  visited.add(root);
  const children = (root as { children?: unknown }).children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (componentContains(child, target, visited)) return true;
    }
  }
  const entries = (root as { entries?: unknown }).entries;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const component = entry && typeof entry === "object" && "component" in entry
        ? (entry as { component: unknown }).component
        : undefined;
      if (componentContains(component, target, visited)) return true;
    }
  }
  return false;
}

function collectStackEntries(root: unknown, out: StackEntryLike[], visited = new Set<object>()): void {
  if (!root || typeof root !== "object" || visited.has(root)) return;
  visited.add(root);
  const entries = (root as { entries?: unknown }).entries;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !("component" in entry)) continue;
      const typed = entry as StackEntryLike;
      out.push(typed);
      collectStackEntries(typed.component, out, visited);
    }
  }
  const children = (root as { children?: unknown }).children;
  if (Array.isArray(children)) {
    for (const child of children) collectStackEntries(child, out, visited);
  }
}

function findAnchorStackPaths(
  root: unknown,
  anchors: readonly unknown[],
  visited = new Set<object>(),
  entryPath: StackEntryLike[] = [],
  out: StackEntryLike[][] = [],
): StackEntryLike[][] {
  if (!root || typeof root !== "object" || visited.has(root)) return out;
  visited.add(root);
  if (anchors.some((anchor) => anchor !== undefined && anchor !== null && anchor === root)) {
    out.push([...entryPath]);
  }
  const entries = (root as { entries?: unknown }).entries;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !("component" in entry)) continue;
      const typed = entry as StackEntryLike;
      findAnchorStackPaths(typed.component, anchors, visited, [...entryPath, typed], out);
    }
  }
  const children = (root as { children?: unknown[] }).children;
  if (Array.isArray(children)) {
    for (const child of children) findAnchorStackPaths(child, anchors, visited, entryPath, out);
  }
  return out;
}

function isEntryVisible(entry: StackEntryLike): boolean {
  if (entry.visible === false) return false;
  if (typeof entry.visible === "function") {
    try {
      return entry.visible({ width: 80, height: 24 }) !== false;
    } catch {
      return true;
    }
  }
  return true;
}

export interface SuspendHostRenderOptions {
  /** Explicit mount-slot anchors; NEVER derived from `tui.focusedComponent`. */
  anchorComponents?: readonly unknown[];
}

export interface SuspendedHostRender {
  readonly suspendedEntries: number;
  restore(): void;
  /** Idempotent post-mount verification/activation using the fullscreen component itself. */
  ensureSuspended(anchor: unknown): void;
}

interface HiddenEntry {
  entry: StackEntryLike;
  hadVisible: boolean;
  original?: StackEntryLike["visible"];
}

class HostRenderSuspension implements SuspendedHostRender {
  private hiddenEntries: HiddenEntry[] = [];
  private regularSnapshot: unknown[] | undefined;
  private regularRemovedCount = 0;
  private restored = false;

  constructor(
    private readonly tui: TUI,
    private readonly anchors: readonly unknown[],
  ) {}

  get suspendedEntries(): number {
    return this.hiddenEntries.length + this.regularRemovedCount;
  }

  activate(): void {
    if (this.restored) return;
    this.tryActivate(this.anchors);
  }

  private tryActivate(anchors: readonly unknown[]): boolean {
    if (this.restored) return false;
    const valid = anchors.filter((anchor) => anchor !== undefined && anchor !== null);
    if (valid.length === 0) return false;
    const tui = asTuiLayoutInternals(this.tui) ?? {};
    if (tui.layoutRoot) {
      const paths = findAnchorStackPaths(tui.layoutRoot, valid);
      if (paths.length === 0) return false;
      const keep = new Set(paths.flat());
      const hidden: HiddenEntry[] = [];
      const entries: StackEntryLike[] = [];
      collectStackEntries(tui.layoutRoot, entries);
      for (const entry of entries) {
        if (keep.has(entry) || !isEntryVisible(entry)) continue;
        hidden.push({ entry, hadVisible: "visible" in entry, original: entry.visible });
        entry.visible = () => false;
      }
      this.hiddenEntries = hidden;
      return true;
    }
    // Regular mode: no layoutRoot; tui.children holds the top-level host components.
    // Keep only the direct child that contains the anchor, restoring the exact array on restore().
    const children = tui.children;
    if (!Array.isArray(children)) return false;
    const anchorIdx = children.findIndex((child) => valid.some((anchor) => componentContains(child, anchor)));
    if (anchorIdx < 0) return false;
    const original = [...children];
    const removed = original.length - 1;
    children.length = 0;
    children.push(original[anchorIdx]);
    this.regularSnapshot = original;
    this.regularRemovedCount = removed;
    return true;
  }

  ensureSuspended(anchor: unknown): void {
    if (this.restored || anchor === undefined || anchor === null) return;
    const tui = asTuiLayoutInternals(this.tui) ?? {};
    if (tui.layoutRoot) {
      const paths = findAnchorStackPaths(tui.layoutRoot, [anchor]);
      // If the anchor is not mounted yet, stay dormant (hide nothing) rather than
      // permanently disposing the suspension. Once mounted, a missing or hidden
      // path means the child view would white-screen: undo suspension immediately.
      if (paths.length === 0) {
        if (this.hiddenEntries.length > 0) this.restore();
        return;
      }
      if (paths.some((path) => path.some((entry) => !isEntryVisible(entry)))) {
        this.restore();
        return;
      }
      if (this.hiddenEntries.length > 0) return;
      this.tryActivate([anchor, ...this.anchors]);
      return;
    }
    const children = tui.children;
    if (!Array.isArray(children) || !children.some((child) => componentContains(child, anchor))) {
      if (this.regularSnapshot) this.restore();
      return;
    }
    if (this.regularSnapshot) return;
    this.tryActivate([anchor, ...this.anchors]);
  }

  restore(): void {
    if (this.restored) return;
    this.restored = true;
    for (const { entry, hadVisible, original } of this.hiddenEntries) {
      if (hadVisible) entry.visible = original;
      else delete entry.visible;
    }
    this.hiddenEntries = [];
    if (this.regularSnapshot) {
      const children = asTuiLayoutInternals(this.tui)?.children;
      if (Array.isArray(children)) {
        children.length = 0;
        children.push(...this.regularSnapshot);
      }
      this.regularSnapshot = undefined;
      this.regularRemovedCount = 0;
    }
    const stack = activeHostSuspensions.get(this.tui as object);
    if (stack) {
      const idx = stack.indexOf(this);
      if (idx >= 0) stack.splice(idx, 1);
      if (stack.length === 0) activeHostSuspensions.delete(this.tui as object);
    }
    this.tui.invalidate?.();
    this.tui.requestRender?.(true);
  }
}

const activeHostSuspensions = new WeakMap<object, SuspendedHostRender[]>();

/**
 * Temporarily hide every inactive host branch while a child full-screen view owns
 * the editor slot. `InteractiveMode.showExtensionCustom` only replaces
 * `editorContainer`'s child in a microtask; `documentContainer -> chatContainer`
 * stays mounted in `fullscreenLayoutRoot`, and VStack/layout.js would otherwise
 * re-render the entire rootActor history on every frame.
 *
 * Callers MUST pass explicit `anchorComponents` (e.g. the host main editor known
 * to live in `editorContainer`) — `tui.focusedComponent` is NOT a valid anchor
 * because pressing Enter in the bottom tree leaves focus on `widgetsBelow`.
 * `ensureSuspended(fullscreenComponent)` verifies the mount path on first render:
 * if no anchor path is found, nothing is hidden (no white screen).
 * Callers MUST call `restore()` from `try-finally`.
 */
export function suspendInactiveHostRender(
  tui: TUI,
  options: SuspendHostRenderOptions = {},
): SuspendedHostRender {
  const stack = activeHostSuspensions.get(tui as object);
  if (stack && stack.length > 0) {
    const outer = stack[stack.length - 1]!;
    let restored = false;
    const nested: SuspendedHostRender = {
      suspendedEntries: 0,
      restore() {
        if (restored) return;
        restored = true;
        const idx = stack.indexOf(nested);
        if (idx >= 0) stack.splice(idx, 1);
      },
      ensureSuspended(anchor: unknown) {
        outer.ensureSuspended(anchor);
      },
    };
    stack.push(nested);
    return nested;
  }

  const suspension = new HostRenderSuspension(tui, options.anchorComponents ?? []);
  suspension.activate();
  activeHostSuspensions.set(tui as object, [suspension]);
  tui.invalidate?.();
  tui.requestRender?.(true);
  return suspension;
}

export interface MessageRowCacheStats {
  hits: number;
  misses: number;
  incrementalAppends: number;
}

function sameInspectBlocks(a: readonly InspectBlock[], b: readonly InspectBlock[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.kind !== right.kind || left.lines.length !== right.lines.length) return false;
    for (let j = 0; j < left.lines.length; j += 1) {
      if (left.lines[j] !== right.lines[j]) return false;
    }
  }
  return true;
}

/**
 * Width-keyed incremental row cache for the child-session message stream.
 * Editor keystrokes keep `signature` unchanged and reuse rendered rows in O(1);
 * appended live lines only render the newly added blocks.
 */
export class MessageStreamRowCache {
  private signature = "";
  private width = -1;
  private toolsExpanded = false;
  private cachedBlocks: InspectBlock[] = [];
  private cachedRows: string[] = [];
  private readonly stats: MessageRowCacheStats = { hits: 0, misses: 0, incrementalAppends: 0 };

  getStats(): MessageRowCacheStats {
    return { ...this.stats };
  }

  invalidate(): void {
    this.signature = "";
    this.width = -1;
    this.cachedBlocks = [];
    this.cachedRows = [];
  }

  getRows(
    signature: string,
    blocksFactory: () => InspectBlock[],
    innerWidth: number,
    toolsExpanded: boolean,
    theme: Theme,
  ): string[] {
    if (
      this.signature === signature &&
      this.width === innerWidth &&
      this.toolsExpanded === toolsExpanded
    ) {
      this.stats.hits += 1;
      return this.cachedRows;
    }
    const blocks = blocksFactory();
    if (
      this.width === innerWidth &&
      this.toolsExpanded === toolsExpanded &&
      blocks.length === this.cachedBlocks.length &&
      sameInspectBlocks(this.cachedBlocks.slice(0, -1), blocks.slice(0, -1))
    ) {
      const prevLast = this.cachedBlocks.at(-1);
      const nextLast = blocks.at(-1);
      if (
        prevLast &&
        nextLast &&
        prevLast.kind === nextLast.kind &&
        nextLast.lines.length > prevLast.lines.length &&
        prevLast.lines.every((line, idx) => line === nextLast.lines[idx]) &&
        (nextLast.kind !== "tool" || toolsExpanded || nextLast.lines.length <= DEFAULT_TOOL_FOLD_LINES)
      ) {
        const added = nextLast.lines.slice(prevLast.lines.length);
        const color = INSPECT_BLOCK_COLOR[nextLast.kind];
        for (const line of added) {
          for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
            if (!wrapped.trim()) continue;
            this.cachedRows.push(`  ${theme.fg(color, wrapped)}`);
          }
        }
        this.cachedBlocks = blocks.map((block) => ({ kind: block.kind, lines: [...block.lines] }));
        this.signature = signature;
        this.stats.incrementalAppends += 1;
        return this.cachedRows;
      }
    }
    if (
      this.width === innerWidth &&
      this.toolsExpanded === toolsExpanded &&
      blocks.length > this.cachedBlocks.length &&
      sameInspectBlocks(this.cachedBlocks, blocks.slice(0, this.cachedBlocks.length))
    ) {
      this.cachedRows = [
        ...this.cachedRows,
        ...renderInspectBlocks(blocks.slice(this.cachedBlocks.length), innerWidth, toolsExpanded, theme),
      ];
      this.cachedBlocks = blocks.map((block) => ({ kind: block.kind, lines: [...block.lines] }));
      this.signature = signature;
      this.stats.incrementalAppends += 1;
      return this.cachedRows;
    }
    this.cachedRows = renderInspectBlocks(blocks, innerWidth, toolsExpanded, theme);
    this.cachedBlocks = blocks.map((block) => ({ kind: block.kind, lines: [...block.lines] }));
    this.signature = signature;
    this.width = innerWidth;
    this.toolsExpanded = toolsExpanded;
    this.stats.misses += 1;
    return this.cachedRows;
  }
}

export function createSessionFullscreenComponent(
  tui: TUI,
  theme: Theme,
  done: () => void,
  options: SessionFullscreenOptions,
): Component & Focusable & {
  dispose(): void;
  readonly messageRowCacheStats: MessageRowCacheStats;
  readonly editorInvalidations: number;
  readonly renderRanges: FullscreenRenderRanges;
  readonly selectedTreeSession: string | undefined;
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
} {
  let activeTarget = options.initialTarget;
  let focusOwner: "editor" | "tree" = "tree";
  let follow = true;
  let scrollFromBottom = 0;
  let toolsExpanded = false;
  let statusBanner: { level: "info" | "warning" | "error"; text: string } | undefined;
  let frameIdx = 0;
  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;
  const bodyCache = new MessageStreamRowCache();
  let messageSignature = "";
  let lastContentLength: number | undefined;
  let lastViewportHeight = 1;
  let closed = false;
  let editorInvalidations = 0;
  let suspensionVerified = false;
  let renderRanges: FullscreenRenderRanges = {};
  let lastTreeHeaderRowCount = 1;
  let passiveWheelObserver: TerminalInputObserver | undefined;
  let unsubscribeFocus: () => void;
  const viewportTui = isViewportTUI(tui);

  const drafts = new Map<string, string>();
  const historyCache = new Map<string, WorkerHistoryEntry[]>();
  const historyLoading = new Set<string>();
  const lastHistoryHintByTarget = new Map<string, string>();
  let lastEntry: WorkerPanelEntry | undefined = options.getEntries().find(
    (item) => item.binding.name === activeTarget,
  );
  let entryDetached = false;

  const hashString = (input: string): number => {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  };
  const refreshMessageSignature = () => {
    const history = historyCache.get(activeTarget) ?? [];
    const liveLines = lastEntry?.live.lines ?? [];
    messageSignature = [
      activeTarget,
      history.length,
      history.reduce((acc, item) => acc + hashString(item.text), 0),
      liveLines.length,
      liveLines.reduce((acc, line) => acc + hashString(line), 0),
    ].join("|");
  };

  let focusTreeImpl: (() => void) | undefined;
  const editor = new SessionChildEditor(tui, editorThemeFromHostTheme(theme), {
    canFocusTree: () => !closed && Boolean(treeWidget?.hasActiveNodes()),
    focusTree: () => focusTreeImpl?.(),
  });
  editor.focused = false;

  const invalidate = () => {
    cachedWidth = undefined;
    cachedLines = undefined;
  };

  /** Only the child Editor output changed: reuse cached message rows in O(1). */
  const invalidateEditorOnly = () => {
    cachedLines = undefined;
    editor.invalidate();
    editorInvalidations += 1;
  };

  const resolveEntry = (): WorkerPanelEntry | undefined => {
    const found = options.getEntries().find((item) => item.binding.name === activeTarget);
    if (found) {
      lastEntry = found;
      entryDetached = false;
    } else {
      // GC removed the worker: keep the last snapshot and show it as offline (ended).
      entryDetached = true;
    }
    return found ?? lastEntry;
  };

  const historyHint = (entry: WorkerPanelEntry | undefined): string =>
    entry
      ? `${entry.binding.messageCount ?? -1}:${entry.binding.stateUpdatedAt ?? 0}`
      : "detached";

  const maybeRefreshHistory = (force = false) => {
    const targetAtRequest = activeTarget;
    if (historyLoading.has(targetAtRequest)) return;
    const hint = historyHint(resolveEntry());
    if (!force && hint === lastHistoryHintByTarget.get(targetAtRequest)) return;
    lastHistoryHintByTarget.set(targetAtRequest, hint);
    historyLoading.add(targetAtRequest);
    void options
      .loadHistory(targetAtRequest)
      .then((items) => {
        historyCache.set(targetAtRequest, items);
        if (targetAtRequest === activeTarget) {
          refreshMessageSignature();
          invalidate();
          tui.requestRender();
        }
      })
      .catch(() => {
        // Keep the last good history snapshot on transient RPC failures.
      })
      .finally(() => {
        historyLoading.delete(targetAtRequest);
      });
  };

  const focusTree = () => {
    focusOwner = "tree";
    editor.focused = false;
    treeWidget?.focusFirst(activeTarget);
    invalidate();
    tui.requestRender();
  };
  focusTreeImpl = focusTree;

  const focusEditor = () => {
    focusOwner = "editor";
    treeWidget?.blur();
    editor.focused = true;
    invalidate();
    tui.requestRender();
  };

  const exitToRoot = () => {
    if (closed) return;
    closed = true;
    drafts.set(activeTarget, editor.getText());
    options.setActiveTarget(options.getRootActor());
    options.onSwitchToRoot();
    done();
  };

  const switchTarget = (target: string) => {
    if (closed) return;
    if (target === activeTarget) {
      invalidate();
      tui.requestRender();
      return;
    }
    drafts.set(activeTarget, editor.getText());
    activeTarget = target;
    options.setActiveTarget(target);
    if (target === options.getRootActor()) {
      // Host restores its belowEditor unified tree and focuses Row 0 after done().
      options.onSwitchToRoot();
      closed = true;
      done();
      return;
    }
    statusBanner = undefined;
    follow = true;
    scrollFromBottom = 0;
    lastContentLength = undefined;
    lastHistoryHintByTarget.delete(activeTarget);
    editor.setText(drafts.get(target) ?? "");
    refreshMessageSignature();
    maybeRefreshHistory(true);
    invalidate();
    tui.requestRender();
  };

  const getTreeDataWithDetached = (maxVisibleRows?: number): ReturnType<SessionFullscreenOptions["getTreeData"]> => {
    const data = options.getTreeData();
    resolveEntry();
    const base = !entryDetached || !lastEntry ? data : (() => {
      // GC removed the viewed worker: keep its last snapshot in the tree as offline (ended).
      const offlineSnapshot: WorkerPanelEntry = {
        ...lastEntry,
        binding: { ...lastEntry.binding, status: "offline" },
      };
      const detachedName = lastEntry.binding.name;
      return {
        ...data,
        workers: [...data.workers.filter((w) => w.binding.name !== detachedName), offlineSnapshot],
      };
    })();
    return maxVisibleRows === undefined ? base : { ...base, maxVisibleRows };
  };

  let treeMaxVisibleRows: number | undefined;
  const treeWidget = createDelegationLiveWidget(
    tui,
    theme,
    () => ({ ...getTreeDataWithDetached(treeMaxVisibleRows), expanded: true }),
    options.subscribe,
    {
      disableSpinner: true,
      getSpinnerFrame: () => frameIdx,
      onSelectSession: (target) => {
        // Enter keeps keyboard focus in the bottom Sessions Tree.
        switchTarget(target);
      },
      onReturnFocus: () => {
        focusEditor();
      },
    },
  );

  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerIntervalMs: number | undefined;
  const syncDetailSpinner = () => {
    const status = entryDetached ? "offline" : (resolveEntry()?.binding.status ?? "offline");
    const treeData = getTreeDataWithDetached(treeMaxVisibleRows);
    const frozenIds = new Set([...(treeData.frozenWaiters ?? [])].map((name) => safeWaiterActor(name)));
    const { rows } = buildVisibleTreeRows(treeData.workers, treeData.rootActor, {
      rootBusy: treeData.rootBusy,
      frozenWaiters: treeData.frozenWaiters,
      staggeringWaiters: treeData.staggeringWaiters,
    });
    const detailBusy =
      status === "starting" || status === "waiting_llm" || status === "running_tool";
    const detailPending = status === "pending_idle" || status === "waiting_ask_tool";
    const treeBusy =
      treeData.summary.enabled &&
      ((treeData.rootBusy === true && !frozenIds.has(safeWaiterActor(treeData.rootActor))) ||
        rows.some(
          (row) =>
            !row.isRoot &&
            !frozenIds.has(safeWaiterActor(row.name)) &&
            (row.status === "starting" ||
              row.status === "waiting_llm" ||
              row.status === "running_tool"),
        ));
    const treePending =
      treeData.summary.enabled &&
      rows.some((row) => row.status === "pending_idle" || row.status === "waiting_ask_tool");
    const desiredInterval: number | undefined =
      detailBusy || treeBusy ? 250 : detailPending || treePending ? 1000 : undefined;
    if (desiredInterval === spinnerIntervalMs) return;
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
    spinnerIntervalMs = desiredInterval;
    if (desiredInterval === undefined) return;
    spinnerTimer = setInterval(() => {
      frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length;
      treeWidget.invalidate();
      invalidate();
      tui.requestRender();
    }, desiredInterval);
    spinnerTimer.unref?.();
  };

  const unsubscribe = options.subscribe(() => {
    if (closed) return;
    syncDetailSpinner();
    resolveEntry();
    refreshMessageSignature();
    maybeRefreshHistory();
    invalidate();
    tui.requestRender();
  });
  const unsubscribePendingNotice = getBridgeSpiRegistry().subscribePendingPseudoCompactNotice(() => {
    if (closed) return;
    invalidate();
    tui.requestRender();
  });

  const submitDirectSteer = (text: string) => {
    const entry = resolveEntry();
    const rootActor = options.getRootActor();
    if (text.trimStart().startsWith("/")) {
      statusBanner = {
        level: "error",
        text: getMessages().tuiBanner.slashDisabled(rootActor),
      };
      invalidate();
      tui.requestRender();
      return;
    }
    if (!entry) {
      statusBanner = { level: "error", text: getMessages().tuiBanner.childUnavailable };
      invalidate();
      tui.requestRender();
      return;
    }
    const eligibility = canDirectSteerEntry(entry);
    if (!eligibility.allowed) {
      statusBanner = {
        level: "error",
        text: getMessages().tuiBanner.directInputDisabled(
          eligibility.reason ?? getMessages().tuiBanner.directInputUnsupported,
          rootActor,
        ),
      };
      invalidate();
      tui.requestRender();
      return;
    }
    statusBanner = undefined;
    editor.setText("");
    drafts.set(activeTarget, "");
    void options
      .onDirectSteer(activeTarget, text.trim())
      .then((result) => {
        const memos = result.memoTargets.length ? result.memoTargets.join(", ") : "none";
        statusBanner = {
          level: "info",
          text: `Direct-steer delivered to ${result.worker}; synced memos=[${memos}]`,
        };
      })
      .catch((error) => {
        statusBanner = {
          level: "error",
          text: `Direct-steer failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      })
      .finally(() => {
        invalidate();
        tui.requestRender();
      });
  };

  const scrollMessage = (direction: "up" | "down", step: number) => {
    const maxScroll = Math.max(0, (lastContentLength ?? 0) - lastViewportHeight);
    if (direction === "up") {
      // Once measured with no overflow there is nothing to scroll: never fake Follow: PAUSED.
      if (lastContentLength !== undefined && maxScroll <= 0) return;
      scrollFromBottom = maxScroll > 0
        ? Math.min(maxScroll, scrollFromBottom + step)
        : scrollFromBottom + step;
      follow = false;
    } else {
      scrollFromBottom = Math.max(0, scrollFromBottom - step);
      if (scrollFromBottom === 0) follow = true;
    }
    invalidate();
    tui.requestRender();
  };

  const toggleShortcutFocus = () => {
    if (focusOwner === "tree") focusEditor();
    else focusTree();
  };

  const handleWheelAt = (y: number, direction: "up" | "down"): TuiMouseEventResult => {
    if (isInRange(renderRanges.viewportRange, y)) {
      scrollMessage(direction, 1);
      return { handled: true, render: true };
    }
    if (isInRange(renderRanges.treeRange, y)) {
      const treeRange = renderRanges.treeRange!;
      const dataStart = treeRange.start + lastTreeHeaderRowCount;
      // Header/pause rows belong to the host, not the tree data rows.
      if (y < dataStart || y > treeRange.end) return { handled: true, render: false };
      const changed = treeWidget.scrollViewport(direction === "up" ? -1 : 1);
      invalidate();
      return { handled: true, render: changed };
    }
    // Editor, header, banner, identity, hint: swallow to prevent routeWheel passthrough.
    return { handled: true, render: false };
  };

  maybeRefreshHistory(true);
  syncDetailSpinner();

  const component: Component & Focusable & {
    dispose(): void;
    readonly messageRowCacheStats: MessageRowCacheStats;
    readonly editorInvalidations: number;
    readonly renderRanges: FullscreenRenderRanges;
    readonly selectedTreeSession: string | undefined;
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  } = {
    /** Defer PgUp/PgDn/Ctrl+Home/Ctrl+End to this component inside TuiAltScreen. */
    capturesViewportInput: true,
    /**
     * Focusable contract: true when host focus is held and routed to the inner Editor.
     * Host `TUI.setFocusInternal` writes `true` on focus and `false` on blur; both must
     * leave `focusOwner`, `editor.focused` and the getter mutually consistent.
     */
    get focused(): boolean {
      return focusOwner === "editor";
    },
    set focused(value: boolean) {
      if (value) {
        focusEditor();
      } else {
        focusOwner = "tree";
        editor.focused = false;
        treeWidget.blur();
        invalidate();
        tui.requestRender();
      }
    },
    render(width: number): string[] {
      if (!suspensionVerified) {
        suspensionVerified = true;
        options.suspension?.ensureSuspended(component);
      }
      if (cachedLines && cachedWidth === width) return cachedLines;
      const safeWidth = Math.max(1, Math.floor(width));
      const now = Date.now();
      const rootActor = options.getRootActor();
      const entry = resolveEntry();
      const binding = entry?.binding;
      const status: WorkerStatus = entryDetached ? "offline" : (binding?.status ?? "offline");
      const ended = status === "offline";
      const name = binding?.name ?? activeTarget;
      const profile = binding?.profile ?? "worker";

      // ---- Header line 1: status dot + name + topology breadcrumb + [profile · backend] ----
      const byName = new Map(options.getEntries().map((item) => [item.binding.name, item]));
      const chain: string[] = [name];
      const seen = new Set(chain);
      let parent = binding?.parent;
      while (parent && parent !== rootActor && byName.has(parent) && !seen.has(parent)) {
        chain.unshift(parent);
        seen.add(parent);
        parent = byName.get(parent)!.binding.parent;
      }
      if (name !== rootActor) chain.unshift(rootActor);
      const breadcrumb = chain.join(" › ");
      const statusLabel = ended
        ? "offline (ended)"
        : binding?.stoppedWaiting
          ? isExecutingStopStatus(status)
            ? "stopping"
            : "stopped-waiting"
          : statusBadgeLabel(status);
      const identityStatus = statusLabel;
      const dot = ended ? theme.fg("dim", "◌") : renderWorkerIcon(status, theme, frameIdx);
      const left =
        `${dot} ${theme.bold(theme.fg("accent", name))} ` +
        `${theme.fg("dim", breadcrumb)} ${theme.fg("muted", statusLabel)}`;
      const right = `[${profile} · ${binding?.backend ?? "pi-rpc"}]`;
      const rightWidth = visibleWidth(right);
      const leftBudget = Math.max(1, safeWidth - rightWidth - 1);
      const leftText = truncateToWidth(left, leftBudget);
      const pad = Math.max(0, safeWidth - visibleWidth(leftText) - rightWidth);
      const headerLine1 = `${leftText}${" ".repeat(pad)}${right}`;

      // ---- Header line 2: model(thinking) · ctx · msgs · task · W / Δ ----
      const model = binding?.model ?? "default";
      const baseModel = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
      const thinking = binding?.thinkingLevel ?? "default";
      const ctx = formatContextUsage(binding?.contextUsage) ?? "ctx=n/a";
      const msgs = binding?.messageCount ?? 0;
      const taskId = entry?.activeTask?.taskId ?? entry?.live.taskId ?? "none";
      const workLabel =
        binding && entry ? formatCompactDuration(computeAccumulatedWorkMs(binding, entry.live, now)) : "-";
      const deltaLabel =
        binding && entry ? formatCompactDuration(computeSinceActivityMs(binding, entry.live, now)) : "-";
      const headerLine2 = truncateToWidth(
        theme.fg(
          "muted",
          `${baseModel} (${thinking}) · ${ctx} · ${msgs} msgs · task=#${taskId} · ` +
            `W:${workLabel} · Δ:${deltaLabel}`,
        ),
        safeWidth,
      );
      const header = [headerLine1, headerLine2];
      const warning = sessionAlertText(entry, status);
      if (warning) {
        for (const wrapped of wrapTextWithAnsi(warning, Math.max(1, safeWidth - 2))) {
          header.push(theme.fg(status === "error" ? "error" : "warning", `⚠ ${wrapped}`));
        }
      }

      const history = historyCache.get(activeTarget) ?? [];
      const liveLines = entry?.live.lines ?? [];
      const advisoryHeader = entry?.profilePolicy?.advisoryHeader;

      // ---- Fixed bottom area: banner + 1-line identity bar + Editor + Sessions Tree + hint ----
      const bannerLines: string[] = [];
      if (statusBanner) {
        const color =
          statusBanner.level === "error"
            ? "error"
            : statusBanner.level === "warning"
              ? "warning"
              : "success";
        for (const wrapped of wrapTextWithAnsi(statusBanner.text, safeWidth)) {
          bannerLines.push(theme.fg(color, wrapped));
        }
      }
      const data = getTreeDataWithDetached();
      const pauseBanner = formatPauseBanner(data.pauseState);
      const stopBanner = formatStopBanner(data.workers);
      const combinedBanner = [pauseBanner, stopBanner].filter(Boolean).join(" · ") || undefined;
      const globalStatusLine = formatDelegationFooterStatus(
        data.summary,
        data.expanded,
        theme,
        data.pauseState,
      );
      const globalStatusRows = globalStatusLine !== undefined ? 1 : 0;
      const headerRowCount = 1 + (pauseBanner ? 1 : 0) + (stopBanner ? 1 : 0);
      lastTreeHeaderRowCount = headerRowCount;
      const identityLine = truncateToWidth(
        renderSessionIdentityLine(
          name,
          profile,
          identityStatus,
          theme,
          undefined,
          combinedBanner,
        ),
        safeWidth,
      );
      const pendingNoticeRaw = formatPendingPseudoCompactAboveEditor(
        getBridgeSpiRegistry().getPendingPseudoCompactNotice(),
        theme,
      );
      const pendingNoticeLine =
        pendingNoticeRaw !== undefined ? truncateToWidth(pendingNoticeRaw, safeWidth) : undefined;
      const pendingNoticeRows = pendingNoticeLine !== undefined ? 1 : 0;
      const editorLines = editor.render(safeWidth);
      const maxTotalRows = Math.max(1, terminalRows(tui) - 1);
      const desiredTreeDataRows = Math.max(1, Math.min(6, Math.floor(maxTotalRows / 4)));
      const baseFixedRows =
        header.length + 1 + bannerLines.length + 1 + pendingNoticeRows +
        editorLines.length + 1 + globalStatusRows;
      // On very short terminals, shed low-priority fixed rows so the global status
      // bar and at least 2 viewport rows still fit within terminal.rows - 1.
      let renderHint = true;
      let excess = Math.max(0, baseFixedRows + headerRowCount + 3 - maxTotalRows);
      if (excess > 0) {
        const trimFrom = (arr: string[], keep: number, fromStart = false): void => {
          const drop = Math.min(excess, Math.max(0, arr.length - keep));
          if (drop > 0) {
            if (fromStart) arr.splice(0, drop);
            else arr.splice(arr.length - drop, drop);
            excess -= drop;
          }
        };
        renderHint = false;
        excess -= 1;
        trimFrom(bannerLines, 0);
        // Strip Editor top/bottom borders first so the real input/cursor line survives.
        excess -= trimEditorLinesForBudget(editorLines, excess);
        trimFrom(header, 1);
      }
      const fixedRows =
        header.length + 1 + bannerLines.length + 1 + pendingNoticeRows +
        editorLines.length + (renderHint ? 1 : 0) + globalStatusRows;
      const remainingForTreeAndViewport = Math.max(0, maxTotalRows - fixedRows - headerRowCount);
      // Reserve at least 2 viewport rows; remaining budget feeds tree data rows so
      // treeWidget.maxRows matches the rendered row count exactly (no external slicing).
      const treeDataRows = Math.min(desiredTreeDataRows, Math.max(0, remainingForTreeAndViewport - 2));
      const treeBudget = headerRowCount + treeDataRows;
      const viewportHeight = Math.max(1, maxTotalRows - fixedRows - treeBudget);
      if (treeMaxVisibleRows !== (treeDataRows > 0 ? treeDataRows : 1)) {
        treeMaxVisibleRows = treeDataRows > 0 ? treeDataRows : 1;
        treeWidget.invalidate();
      }
      const rawTreeLines = treeWidget.render(safeWidth);
      const treeLines = treeDataRows > 0 ? rawTreeLines : rawTreeLines.slice(0, headerRowCount);
      lastViewportHeight = viewportHeight;
      // ---- ANSI-aware soft-wrapped message viewport (exact contentWidth + cache key) ----
      const preGeometry = computeScrollbarGeometry(safeWidth, viewportHeight, 0, 0);
      const innerWidth = Math.max(1, preGeometry.contentWidth - 2);
      const bodyKey = [
        preGeometry.contentWidth,
        activeTarget,
        toolsExpanded ? "1" : "0",
        messageSignature,
      ].join("|");
      const content = bodyCache.getRows(
        bodyKey,
        () => buildInspectBlocks(history, liveLines, advisoryHeader),
        innerWidth,
        toolsExpanded,
        theme,
      );
      if (lastContentLength !== undefined && !follow) {
        scrollFromBottom = Math.max(0, scrollFromBottom + (content.length - lastContentLength));
      }
      lastContentLength = content.length;
      if (follow) scrollFromBottom = 0;
      else scrollFromBottom = Math.max(0, Math.min(scrollFromBottom, Math.max(0, content.length - viewportHeight)));
      const geometry = computeScrollbarGeometry(safeWidth, viewportHeight, content.length, scrollFromBottom);
      const finalEnd = Math.max(0, content.length - scrollFromBottom);
      const finalStart = Math.max(0, finalEnd - viewportHeight);
      const body = content.slice(finalStart, finalEnd).map((line) => fitContentLine(line, geometry.contentWidth));
      while (body.length < viewportHeight) body.push(" ".repeat(geometry.contentWidth));
      const decoratedBody = body.map((line, row) => appendScrollbarColumns(line, geometry, row, theme));

      const linesBelow = follow
        ? 0
        : Math.max(0, Math.min(scrollFromBottom, Math.max(0, content.length - viewportHeight)));
      const baseHint =
        `${focusOwner === "tree" ? "Esc → root · " : "↓ tree · "}` +
        `↑/↓/PgUp/PgDn · ${focusOwner === "tree" ? "Home/End" : "Ctrl+Home/End"} · ` +
        `Ctrl+O ${toolsExpanded ? "Fold" : "Expand"} · Ctrl+Alt+O · `;
      const followHint =
        !follow && linesBelow > 0
          ? theme.fg(
              "warning",
              `Follow: PAUSED (↑${linesBelow} lines · ${focusOwner === "tree" ? "End" : "Ctrl+End"} bottom)`,
            )
          : theme.fg("dim", `Follow: ${follow ? "ON" : "PAUSED"}`);
      const followHintWidth = visibleWidth(followHint);
      const baseHintFit = truncateToWidth(theme.fg("dim", baseHint), Math.max(1, safeWidth - followHintWidth));
      const hintLine = truncateToWidth(`${baseHintFit}${followHint}`, safeWidth);

      const separator = theme.fg("dim", "─".repeat(safeWidth));
      // Final height guard: assemble from segments in render order, never exceeding
      // terminal.rows - 1, with the global status line pinned as the last row.
      let budget = maxTotalRows - globalStatusRows;
      const take = (arr: readonly string[]): string[] => {
        const slice = arr.slice(0, Math.max(0, budget));
        budget -= slice.length;
        return slice;
      };
      const outHeader = take(header);
      const outSeparator = take([separator]);
      const outBody = take(decoratedBody);
      const outBanner = take(bannerLines);
      const outIdentity = take([identityLine]);
      const outPending = pendingNoticeRows > 0 ? take([pendingNoticeLine!]) : [];
      const outEditor = take(editorLines);
      const outTree = take(treeLines);
      const outHint = renderHint ? take([hintLine]) : [];
      const out = [
        ...outHeader,
        ...outSeparator,
        ...outBody,
        ...outBanner,
        ...outIdentity,
        ...outPending,
        ...outEditor,
        ...outTree,
        ...outHint,
        ...(globalStatusLine !== undefined ? [globalStatusLine] : []),
      ];
      lastViewportHeight = outBody.length;

      let rowCursor = 0;
      const headerRange = { start: rowCursor, end: rowCursor + outHeader.length - 1 };
      rowCursor += outHeader.length + outSeparator.length;
      const viewportRange = { start: rowCursor, end: rowCursor + outBody.length - 1 };
      rowCursor += outBody.length + outBanner.length + outIdentity.length + outPending.length;
      const editorRange = outEditor.length > 0
        ? { start: rowCursor, end: rowCursor + outEditor.length - 1 }
        : undefined;
      rowCursor += outEditor.length;
      const treeRange = outTree.length > 0
        ? { start: rowCursor, end: rowCursor + outTree.length - 1 }
        : undefined;
      renderRanges = { headerRange, viewportRange, editorRange, treeRange };
      cachedWidth = width;
      // Pad every rendered row to the exact terminal width; pi-tui Component rows
      // otherwise leave short lines (identity bar, footer hint) ragged.
      cachedLines = out.map((line) => {
        const fitted = truncateToWidth(line, safeWidth);
        const pad = safeWidth - visibleWidth(fitted);
        return pad > 0 ? fitted + " ".repeat(pad) : fitted;
      });
      return cachedLines;
    },
    handleInput(data: string): void {
      if (closed) return;
      const shortcut = options.shortcutKey?.trim() || "ctrl+alt+o";
      if (matchesSessionTreeToggleKey(data, shortcut)) {
        toggleShortcutFocus();
        return;
      }
      if (matchesModelMixerKey(data) && options.onOpenModelMixer) {
        drafts.set(activeTarget, editor.getText());
        options.onOpenModelMixer();
        return;
      }
      if (matchesHideOfflineToggleKey(data)) {
        treeWidget.toggleHideOfflineSessions();
        invalidate();
        tui.requestRender();
        return;
      }
      // Escape in the tree is a direct escape hatch back to rootActor (done());
      // Escape while the child Editor owns focus is left to the Editor (autocomplete cancel).
      if (focusOwner === "tree" && matchesKey(data, "escape")) {
        exitToRoot();
        return;
      }
      if (data === "\x03") {
        // Two-stage Ctrl+C arbitration at the very top: never reaches the host editor.
        const draft = editor.getText();
        if (draft.length > 0) {
          editor.setText("");
          drafts.set(activeTarget, "");
          statusBanner = { level: "info", text: getMessages().tuiBanner.draftCleared };
        } else {
          const entry = resolveEntry();
          const taskId = entry?.activeTask?.taskId ?? entry?.live.taskId;
          if (taskId) {
            void options
              .onAbort(taskId)
              .then(() => {
                statusBanner = { level: "warning", text: getMessages().tuiBanner.abortedTask(activeTarget) };
              })
              .catch((error) => {
                statusBanner = {
                  level: "error",
                  text: getMessages().tuiBanner.abortFailed(
                    error instanceof Error ? error.message : String(error),
                  ),
                };
              });
          } else {
            statusBanner = { level: "info", text: getMessages().tuiBanner.noRunningTask };
          }
        }
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesPlainCtrlO(data)) {
        toolsExpanded = !toolsExpanded;
        invalidate();
        tui.requestRender();
        return;
      }
      // Focus-independent message navigation (editor focus & tree focus).
      const fineScroll = matchesShiftArrowFineScroll(data);
      if (fineScroll) {
        scrollMessage(fineScroll, 1);
        return;
      }
      if (matchesKey(data, "pageUp")) {
        scrollMessage("up", 10);
        return;
      }
      if (matchesKey(data, "pageDown")) {
        scrollMessage("down", 10);
        return;
      }
      if (matchesCtrlHome(data)) {
        scrollMessage("up", Number.MAX_SAFE_INTEGER);
        return;
      }
      if (matchesCtrlEnd(data)) {
        scrollMessage("down", Number.MAX_SAFE_INTEGER);
        return;
      }
      if (focusOwner === "tree") {
        if (matchesKey(data, "home")) {
          scrollMessage("up", Number.MAX_SAFE_INTEGER);
          return;
        }
        if (matchesKey(data, "end")) {
          scrollMessage("down", Number.MAX_SAFE_INTEGER);
          return;
        }
        treeWidget.handleInput(data);
        invalidate();
        tui.requestRender();
        return;
      }

      // Editor owns keyboard focus.
      if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\r" || data === "\n") {
        const text = editor.getText();
        submitDirectSteer(text);
        return;
      }
      if (statusBanner) {
        statusBanner = undefined;
        invalidate();
      }
      editor.handleInput(data);
      drafts.set(activeTarget, editor.getText());
      invalidateEditorOnly();
      tui.requestRender();
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      // Non-wheel events MUST stay undefined so TuiAltScreen handles native text selection.
      if (closed || event.type !== "wheel" || !event.wheelDelta) return undefined;
      return handleWheelAt(event.y, event.wheelDelta < 0 ? "up" : "down");
    },
    get renderRanges(): FullscreenRenderRanges {
      return renderRanges;
    },
    get selectedTreeSession(): string | undefined {
      return treeWidget.getSelectedSession();
    },
    invalidate() {
      editor.invalidate();
      treeWidget.invalidate();
      invalidateEditorOnly();
      cachedWidth = undefined;
    },
    get messageRowCacheStats(): MessageRowCacheStats {
      return bodyCache.getStats();
    },
    get editorInvalidations(): number {
      return editorInvalidations;
    },
    dispose() {
      closed = true;
      unsubscribe();
      unsubscribePendingNotice();
      unsubscribeFocus();
      passiveWheelObserver?.dispose();
      passiveWheelObserver = undefined;
      editor.dispose();
      treeWidget.dispose();
      if (spinnerTimer) clearInterval(spinnerTimer);
      spinnerIntervalMs = undefined;
    },
  };
  unsubscribeFocus = terminalFocusTracker.subscribe(() => {
    if (closed) return;
    invalidate();
    tui.requestRender();
  });
  // Passive SGR wheel fallback only for non-viewport TUIs; TuiAltScreen routes
  // wheel through handleMouse exclusively, so there is never a double scroll.
  // Never attach to a piped/non-TTY stdin (would keep pipe test runners alive).
  const passiveStdin =
    options.passiveWheelStdin ??
    (process.stdin.isTTY ? asTerminalInputEmitter(process.stdin) : undefined);
  if (!viewportTui && passiveStdin) {
    passiveWheelObserver = new TerminalInputObserver({
      stdin: passiveStdin,
      enablePassiveWheel: true,
      onWheel: (event: PassiveWheelEvent) => {
        if (closed) return;
        handleWheelAt(event.y, event.direction);
      },
    });
  }
  refreshMessageSignature();
  treeWidget.focusFirst(activeTarget);
  return component;
}

export async function openSessionFullscreenView(
  ctx: ExtensionContext,
  options: SessionFullscreenOptions,
): Promise<void> {
  let suspension: SuspendedHostRender | undefined;
  try {
    await ctx.ui.custom<void>(
      (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: () => void) => {
        const currentSuspension = suspendInactiveHostRender(tui);
        suspension = currentSuspension;
        return createSessionFullscreenComponent(tui, theme, done, {
          ...options,
          suspension: currentSuspension,
        });
      },
    );
  } finally {
    suspension?.restore();
  }
}
