import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ModelSelectabilityContext } from "./spi.ts";
import type { WorkerThinkingLevel } from "./types.ts";
import { THINKING_LEVEL_ORDER } from "./model-priority.ts";
import { getMessages } from "./i18n/index.ts";

/**
 * Global multi-session model mixer (M10.1 /delegation model).
 * Pure interactive TUI overlay: no command-line arguments, four-sided
 * visibleWidth-aligned Unicode border, live session tabs and in-use counts.
 */

/**
 * Matches Alt+<letter> across legacy ESC prefix (`\x1bt`, `\x1bT`) and CSI-u /
 * Kitty / xterm modifyOtherKeys encodings, without ever matching the bare
 * printable letter (which must remain available for type-to-filter).
 */
function matchesMixerAltKey(data: string, letter: "t" | "p" | "r"): boolean {
  if (matchesKey(data, `alt+${letter}`)) return true;
  const upper = letter.toUpperCase();
  if (data === `\u001b${upper}`) return true;
  const code = letter.charCodeAt(0);
  const upperCode = upper.charCodeAt(0);
  const csiU = /^\u001b\[(\d+)(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (csiU) {
    const cp = Number(csiU[1]);
    const modBits = Number(csiU[2]) - 1;
    if ((modBits & 2) !== 0 && (modBits & ~(1 | 2)) === 0 && (cp === code || cp === upperCode)) {
      return true;
    }
  }
  const modifyOtherKeys = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (modifyOtherKeys) {
    const modBits = Number(modifyOtherKeys[1]);
    const cp = Number(modifyOtherKeys[2]);
    if ((modBits & 2) !== 0 && (modBits & ~(1 | 2)) === 0 && (cp === code || cp === upperCode)) {
      return true;
    }
  }
  return false;
}

export type MixerStatus =
  | "host_idle"
  | "host_streaming"
  | "starting"
  | "waiting_llm"
  | "running_tool"
  | "waiting_ask_tool"
  | "pending_idle"
  | "idle"
  | "error"
  | "offline";

export interface MixerSession {
  name: string;
  profile: string;
  backend: string;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  status: MixerStatus;
  depth: number;
  isRoot: boolean;
  isResident?: boolean;
  pinnedModel?: boolean;
}

export interface MixerModelOption {
  /** Full `provider/id` identifier. */
  id: string;
  provider: string;
  modelId: string;
  reasoning?: boolean;
  supportReasoning?: boolean;
  supportedThinkingLevels?: readonly WorkerThinkingLevel[];
  maxThinkingLevel?: WorkerThinkingLevel;
}

export interface ModelMixerData {
  /** Ordered tab list: dynamic rootActor first, then online children in DFS order. */
  sessions: readonly MixerSession[];
  /** Union of host registry, policy catalog/priority chains and agy/* models. */
  models: readonly MixerModelOption[];
  /** Priority chains keyed by profile (used for #1/#2 recommendation ranks). */
  priorityChains?: Record<string, readonly string[]>;
  /** Remaining cooldown milliseconds keyed by model id. */
  cooldownByModel?: Record<string, number>;
  /** Generic policy selectability SPI. */
  isModelSelectable?: (ctx: ModelSelectabilityContext) => boolean;
}

export interface ModelMixerApplyRequest {
  sessionName: string;
  isRoot: boolean;
  model: string;
  thinking: "Auto" | WorkerThinkingLevel;
  pin: boolean;
  /** True when a running/error pi-rpc child needs forced interrupt + recover. */
  forceRecover: boolean;
  /** True when Enter was pressed on an error child (auto interrupt + recover). */
  autoHealError: boolean;
}

export interface ModelMixerApplyResult {
  ok: boolean;
  message: string;
}

export interface ModelMixerOverlayOptions {
  tui: Pick<TUI, "requestRender">;
  theme: Theme;
  getData: () => ModelMixerData;
  apply: (request: ModelMixerApplyRequest) => Promise<ModelMixerApplyResult>;
  done: () => void;
}

export const MIXER_THINKING_CYCLE: readonly ("Auto" | WorkerThinkingLevel)[] = [
  "Auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isOnlineMixerSession(session: MixerSession): boolean {
  return session.isRoot || session.status !== "offline";
}

export function isAgyModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("agy/");
}

/** Default focus: first online non-resident depth=1 child, otherwise rootActor. */
export function pickDefaultMixerSession(sessions: readonly MixerSession[]): string | undefined {
  const root = sessions.find((s) => s.isRoot);
  const firstChild = sessions.find(
    (s) => !s.isRoot && isOnlineMixerSession(s) && s.depth === 1 && s.isResident !== true,
  );
  return firstChild?.name ?? root?.name ?? sessions[0]?.name;
}

export function computeMixerInUseCounts(
  sessions: readonly MixerSession[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    if (!isOnlineMixerSession(session) || !session.model) continue;
    const key = session.model.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function matchesMixerQuery(model: MixerModelOption, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = `${model.provider}/${model.modelId}`.toLowerCase();
  if (haystack.includes(needle)) return true;
  // Subsequence fuzzy match on provider/id.
  let cursor = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, cursor);
    if (found === -1) return false;
    cursor = found + 1;
  }
  return true;
}

export function filterMixerModels(
  data: ModelMixerData,
  session: MixerSession,
  query = "",
): MixerModelOption[] {
  const isAgyCli = session.backend === "agy-cli";
  const seen = new Set<string>();
  const result: MixerModelOption[] = [];
  for (const model of data.models) {
    const id = model.id.trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    if (isAgyCli) {
      if (!isAgyModelId(id)) continue;
    } else {
      if (isAgyModelId(id)) continue;
      if (data.isModelSelectable) {
        try {
          if (
            data.isModelSelectable({
              profile: session.profile,
              backend: session.backend,
              modelId: model.id,
            }) === false
          ) {
            continue;
          }
        } catch {
          // A failing policy hook must not hide the entire model list.
        }
      }
    }
    if (!matchesMixerQuery(model, query)) continue;
    seen.add(id.toLowerCase());
    result.push(model);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export function getMixerPriorityRank(
  data: ModelMixerData,
  session: MixerSession,
  model: MixerModelOption,
): number | undefined {
  const chain = data.priorityChains?.[session.profile];
  if (!chain) return undefined;
  const needle = `${model.provider}/${model.modelId}`.toLowerCase();
  const idx = chain.findIndex((entry) => {
    const candidate = entry.trim().toLowerCase();
    return candidate === needle || candidate === model.modelId.toLowerCase() || needle.endsWith(`/${candidate}`);
  });
  return idx >= 0 ? idx + 1 : undefined;
}

export function getMixerCooldownRemainingMs(
  data: ModelMixerData,
  model: MixerModelOption,
): number {
  const table = data.cooldownByModel;
  if (!table) return 0;
  const key = `${model.provider}/${model.modelId}`.toLowerCase();
  return Math.max(0, table[key] ?? table[model.id] ?? table[model.modelId] ?? 0);
}

export function allowedMixerThinkingLevels(model: MixerModelOption | undefined): WorkerThinkingLevel[] {
  if (!model) return ["off"];
  const supportsReasoning = model.reasoning === true || model.supportReasoning === true;
  if (!supportsReasoning && !model.supportedThinkingLevels?.length && !model.maxThinkingLevel) {
    return ["off"];
  }
  const levels = model.supportedThinkingLevels
    ? THINKING_LEVEL_ORDER.filter((level) => model.supportedThinkingLevels!.includes(level))
    : model.maxThinkingLevel
      ? THINKING_LEVEL_ORDER.slice(0, THINKING_LEVEL_ORDER.indexOf(model.maxThinkingLevel) + 1)
      : [...THINKING_LEVEL_ORDER];
  return levels.length > 0 ? levels : ["off"];
}

/** Cycle Auto -> off .. max, skipping levels unsupported by the highlighted model. */
export function cycleMixerThinking(
  current: "Auto" | WorkerThinkingLevel,
  model: MixerModelOption | undefined,
): "Auto" | WorkerThinkingLevel {
  const allowed = allowedMixerThinkingLevels(model);
  const idx = MIXER_THINKING_CYCLE.indexOf(current);
  for (let step = 1; step <= MIXER_THINKING_CYCLE.length; step += 1) {
    const next = MIXER_THINKING_CYCLE[(idx + step) % MIXER_THINKING_CYCLE.length]!;
    if (next === "Auto" || allowed.includes(next)) return next;
  }
  return "Auto";
}

export interface ModelMixerRenderState {
  data: ModelMixerData;
  selectedSession: string;
  tabOffset: number;
  query: string;
  modelCursor: number;
  modelOffset: number;
  thinking: "Auto" | WorkerThinkingLevel;
  pin: boolean;
  statusMessage: string;
  busy: boolean;
}

export interface ModelMixerRenderOptions {
  theme: Theme;
  maxVisibleModels?: number;
}

/** Build a four-sided Unicode framed view where every row has identical visibleWidth. */
export function renderModelMixerLines(
  state: ModelMixerRenderState,
  width: number,
  options: ModelMixerRenderOptions,
): string[] {
  const { theme } = options;
  if (width <= 4) return [" ".repeat(Math.max(0, width))];
  const inner = width - 2;
  const contentWidth = width - 4;
  const corner = (left: string, right: string) => theme.fg("borderAccent", `${left}${"─".repeat(inner)}${right}`);
  const frame = (raw: string): string => {
    // Sanitize CR/LF so multi-line status or error strings never break the 4-side border.
    const text = raw.replace(/[\r\n]+/g, " ");
    const fitted = truncateToWidth(text, contentWidth, "", true);
    const pad = Math.max(0, contentWidth - visibleWidth(fitted));
    return `${theme.fg("borderAccent", "│")} ${fitted}${" ".repeat(pad)} ${theme.fg("borderAccent", "│")}`;
  };
  const rows: string[] = [corner("╭", "╮")];
  const session = state.data.sessions.find((s) => s.name === state.selectedSession)
    ?? state.data.sessions[0];
  if (!session) {
    rows.push(frame(theme.fg("muted", "No active sessions")));
    rows.push(corner("├", "┤"));
    rows.push(frame(state.statusMessage));
    rows.push(corner("╰", "╯"));
    return rows;
  }

  const filtered = filterMixerModels(state.data, session, state.query);
  const counts = computeMixerInUseCounts(state.data.sessions);

  // Top horizontal session tab strip with ‹ ... › viewport scrolling.
  const tabSessions = state.data.sessions.filter(isOnlineMixerSession);
  const tabItems = tabSessions.map((s) => {
    const label = s.isRoot ? `${s.name} (root)` : s.name;
    return s.name === state.selectedSession
      ? theme.bold(theme.fg("accent", `[${label}]`))
      : theme.fg("muted", label);
  });
  const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
  const maxTabWidth = Math.max(8, contentWidth - 4);
  const selectedIndex = Math.max(
    0,
    tabSessions.findIndex((s) => s.name === state.selectedSession),
  );
  let tabText = "";
  let firstVisibleIndex = Math.max(0, Math.min(state.tabOffset, selectedIndex));
  let lastVisibleIndex = firstVisibleIndex;
  const startLimit = firstVisibleIndex;
  for (let start = startLimit; start <= selectedIndex && !tabText; start += 1) {
    for (let end = start; end < tabItems.length; end += 1) {
      // A slice is only valid when it actually contains the selected tab.
      if (end < selectedIndex) continue;
      const left = start > 0 ? theme.fg("accent", "‹") : theme.fg("dim", "‹");
      const right = end < tabItems.length - 1 ? theme.fg("accent", "›") : theme.fg("dim", "›");
      const shown = [left, ...tabItems.slice(start, end + 1), right].join(" ");
      if (visibleWidth(strip(shown)) <= maxTabWidth) {
        tabText = shown;
        firstVisibleIndex = start;
        lastVisibleIndex = end;
      } else {
        break;
      }
    }
  }
  if (!tabText) {
    // Ensure the selected tab itself is represented even on extremely narrow screens.
    firstVisibleIndex = selectedIndex;
    lastVisibleIndex = selectedIndex;
    const focused = tabItems[selectedIndex] ?? "";
    const left = firstVisibleIndex > 0 ? theme.fg("accent", "‹") : theme.fg("dim", "‹");
    const right = lastVisibleIndex < tabItems.length - 1
      ? theme.fg("accent", "›")
      : theme.fg("dim", "›");
    tabText = truncateToWidth(`${left} ${focused} ${right}`, maxTabWidth, "", true);
  }
  rows.push(frame(tabText));
  rows.push(corner("├", "┤"));

  const pinText = session.isRoot || session.backend === "agy-cli"
    ? theme.fg("dim", "Pin: N/A")
    : state.pin
      ? theme.fg("success", "Pin: ON")
      : theme.fg("muted", "Pin: OFF");
  const agyNote = session.backend === "agy-cli"
    ? theme.fg("warning", " · running switch: next_turn")
    : "";
  const header = [
    theme.bold(theme.fg("toolTitle", "Model Mixer")),
    theme.fg("muted", ` ${session.name} [${session.profile}/${session.backend}]`),
    agyNote,
    ` · ${pinText}`,
    ` · Thinking: ${state.thinking}`,
    state.query ? theme.fg("accent", ` · filter: ${state.query}`) : "",
  ].join("");
  rows.push(frame(header));
  rows.push(frame(theme.fg("dim", getMessages().mixer.shortcutHint)));
  rows.push(corner("├", "┤"));

  const maxVisibleModels = Math.max(1, options.maxVisibleModels ?? 14);
  const modelOffset = Math.max(
    0,
    Math.min(state.modelOffset, Math.max(0, filtered.length - maxVisibleModels)),
  );
  const cursor = Math.max(0, Math.min(state.modelCursor, Math.max(0, filtered.length - 1)));
  if (filtered.length === 0) {
    rows.push(frame(theme.fg("warning", "No models match this session/filter")));
  } else {
    for (let i = 0; i < maxVisibleModels; i += 1) {
      const idx = modelOffset + i;
      const model = filtered[idx];
      if (!model) {
        rows.push(frame(""));
        continue;
      }
      const isCurrent = session.model?.trim().toLowerCase() === model.id.trim().toLowerCase();
      const rank = getMixerPriorityRank(state.data, session, model);
      const cooldownMs = getMixerCooldownRemainingMs(state.data, model);
      const inUse = counts.get(model.id.trim().toLowerCase()) ?? 0;
      const suffix = [
        rank ? theme.fg("dim", ` #${rank}`) : "",
        cooldownMs > 0 ? theme.fg("warning", ` cd:${Math.ceil(cooldownMs / 1000)}s`) : "",
        theme.fg("muted", ` [in-use: ${inUse}]`),
      ].join("");
      const idBudget = Math.max(6, contentWidth - 2 - visibleWidth(suffix));
      const parts = [
        idx === cursor ? theme.fg("accent", "❯") : " ",
        isCurrent ? theme.fg("success", "*") : " ",
        theme.fg(isCurrent ? "success" : "toolTitle", truncateToWidth(model.id, idBudget, "", true)),
        suffix,
      ];
      rows.push(frame(parts.join("")));
    }
  }
  rows.push(corner("├", "┤"));
  rows.push(frame(state.busy ? theme.fg("warning", "Applying…") : state.statusMessage));
  rows.push(corner("╰", "╯"));
  return rows;
}

/** Ignore ANSI mouse frames and non-printable control sequences in filter input. */
function isPrintableFilterChar(data: string): boolean {
  return data.length > 0 && data >= " " && data !== "\u007f" && !data.startsWith("\u001b");
}

export class ModelMixerOverlay implements Component, Focusable {
  private data: ModelMixerData;
  private selectedSession: string;
  private tabOffset = 0;
  private query = "";
  private modelCursor = 0;
  private modelOffset = 0;
  private thinking: "Auto" | WorkerThinkingLevel = "Auto";
  private pin = false;
  private statusMessage = "";
  private busy = false;
  private disposed = false;
  private doneCalled = false;
  private _focused = false;

  constructor(private readonly options: ModelMixerOverlayOptions) {
    this.data = options.getData();
    this.selectedSession = pickDefaultMixerSession(this.data.sessions) ?? "";
    this.pin = Boolean(this.currentSession()?.pinnedModel);
  }

  private finish(): void {
    if (this.doneCalled) return;
    this.doneCalled = true;
    this.options.done();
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

  private currentSession(): MixerSession | undefined {
    return this.data.sessions.find((s) => s.name === this.selectedSession);
  }

  private filteredModels(): MixerModelOption[] {
    const session = this.currentSession();
    return session ? filterMixerModels(this.data, session, this.query) : [];
  }

  private highlightedModel(): MixerModelOption | undefined {
    const models = this.filteredModels();
    return models[Math.max(0, Math.min(this.modelCursor, Math.max(0, models.length - 1)))];
  }

  private clampCursor(): void {
    const models = this.filteredModels();
    this.modelCursor = Math.max(0, Math.min(this.modelCursor, Math.max(0, models.length - 1)));
    const maxVisible = 14;
    if (this.modelCursor < this.modelOffset) this.modelOffset = this.modelCursor;
    if (this.modelCursor >= this.modelOffset + maxVisible) {
      this.modelOffset = this.modelCursor - maxVisible + 1;
    }
  }

  private switchTab(delta: -1 | 1): void {
    if (this.busy) return;
    const sessions = this.data.sessions.filter(isOnlineMixerSession);
    if (sessions.length === 0) return;
    const idx = sessions.findIndex((s) => s.name === this.selectedSession);
    const next = Math.max(0, Math.min(sessions.length - 1, (idx < 0 ? 0 : idx) + delta));
    this.selectedSession = sessions[next]!.name;
    // Only pull tabOffset left when necessary; render() advances the window as needed.
    if (next < this.tabOffset) this.tabOffset = next;
    this.query = "";
    this.modelCursor = 0;
    this.modelOffset = 0;
    this.thinking = "Auto";
    this.pin = Boolean(sessions[next]!.pinnedModel);
    const session = sessions[next]!;
    this.statusMessage = session.backend === "agy-cli"
      ? `${session.name}: agy/* only · running switch takes effect next_turn`
      : `${session.name}: ready`;
    this.invalidate();
  }

  private async applySelected(): Promise<void> {
    if (this.busy) return;
    const session = this.currentSession();
    const model = this.highlightedModel();
    if (!session || !model) {
      this.statusMessage = "No selectable model for this session";
      this.invalidate();
      return;
    }
    const effectivePin = session.isRoot || session.backend === "agy-cli" ? false : this.pin;
    const autoHealError = !session.isRoot && session.status === "error";
    this.busy = true;
    this.invalidate();
    let result: ModelMixerApplyResult;
    try {
      result = await this.options.apply({
        sessionName: session.name,
        isRoot: session.isRoot,
        model: model.id,
        thinking: this.thinking,
        pin: effectivePin,
        forceRecover: false,
        autoHealError,
      });
    } catch (error) {
      result = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    this.busy = false;
    this.statusMessage = result.message;
    // Refresh live data immediately so [in-use: N], current markers and ranks update in place.
    this.data = this.options.getData();
    if (!this.data.sessions.some((s) => s.name === this.selectedSession)) {
      this.selectedSession = pickDefaultMixerSession(this.data.sessions) ?? "";
    }
    this.pin = Boolean(this.currentSession()?.pinnedModel);
    this.clampCursor();
    this.invalidate();
  }

  private async forceRecover(): Promise<void> {
    if (this.busy) return;
    const session = this.currentSession();
    if (!session || session.isRoot || session.backend !== "pi-rpc") {
      this.statusMessage = getMessages().mixer.recoverOnlyPiRpc;
      this.invalidate();
      return;
    }
    const model = this.highlightedModel();
    this.busy = true;
    this.invalidate();
    let result: ModelMixerApplyResult;
    try {
      result = await this.options.apply({
        sessionName: session.name,
        isRoot: false,
        model: model?.id ?? session.model ?? "",
        thinking: this.thinking,
        pin: this.pin,
        forceRecover: true,
        autoHealError: false,
      });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    this.busy = false;
    this.statusMessage = result.message;
    this.data = this.options.getData();
    this.pin = Boolean(this.currentSession()?.pinnedModel);
    this.clampCursor();
    this.invalidate();
  }

  handleInput(data: string): void {
    if (data === "\u001b" || matchesKey(data, "escape")) {
      this.finish();
      return;
    }
    // Ignore SGR / X10 mouse frames and other non-arrow escape sequences.
    if (/^\u001b\[[<>]?[0-9;?]*[mM]/.test(data)) return;
    if (matchesKey(data, "left") || data === "\u001b[D") {
      this.switchTab(-1);
      return;
    }
    if (matchesKey(data, "right") || data === "\u001b[C") {
      this.switchTab(1);
      return;
    }
    if (data === "\t" || data === "\u001b[Z") {
      this.switchTab(data === "\u001b[Z" ? -1 : 1);
      return;
    }
    if (matchesKey(data, "up") || data === "\u001b[A") {
      this.modelCursor = Math.max(0, this.modelCursor - 1);
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesKey(data, "down") || data === "\u001b[B") {
      this.modelCursor = Math.min(Math.max(0, this.filteredModels().length - 1), this.modelCursor + 1);
      this.clampCursor();
      this.invalidate();
      return;
    }
    if (matchesMixerAltKey(data, "t")) {
      // Alt+T: cycle thinking level (M10.10 1A)
      this.thinking = cycleMixerThinking(this.thinking, this.highlightedModel());
      this.invalidate();
      return;
    }
    if (matchesMixerAltKey(data, "p")) {
      // Alt+P: toggle pin (M10.10 1A)
      const session = this.currentSession();
      if (!session || session.isRoot || session.backend === "agy-cli") {
        this.statusMessage = getMessages().mixer.pinNa;
      } else {
        this.pin = !this.pin;
        this.statusMessage = `Pin: ${this.pin ? "ON" : "OFF"}`;
      }
      this.invalidate();
      return;
    }
    if (matchesMixerAltKey(data, "r")) {
      // Alt+R: force recover active pi-rpc child session (M10.10 1A)
      void this.forceRecover();
      return;
    }
    if (data === "\r" || data === "\n") {
      void this.applySelected();
      return;
    }
    if (data === "\u0015") {
      // Ctrl+U
      this.query = "";
      this.modelCursor = 0;
      this.modelOffset = 0;
      this.invalidate();
      return;
    }
    if (data === "\u007f" || data === "\b") {
      this.query = this.query.slice(0, -1);
      this.modelCursor = 0;
      this.modelOffset = 0;
      this.invalidate();
      return;
    }
    if (isPrintableFilterChar(data)) {
      this.query += data;
      this.modelCursor = 0;
      this.modelOffset = 0;
      this.invalidate();
    }
  }

  render(width: number): string[] {
    const termRows = (this.options.tui as { terminal?: { rows?: number } }).terminal?.rows;
    const maxVisibleModels =
      typeof termRows === "number" && Number.isFinite(termRows) && termRows > 0
        ? Math.max(1, Math.min(14, Math.floor(termRows) - 10))
        : 14;
    return renderModelMixerLines(
      {
        data: this.data,
        selectedSession: this.selectedSession,
        tabOffset: this.tabOffset,
        query: this.query,
        modelCursor: this.modelCursor,
        modelOffset: this.modelOffset,
        thinking: this.thinking,
        pin: this.pin,
        statusMessage: this.statusMessage,
        busy: this.busy,
      },
      width,
      { theme: this.options.theme, maxVisibleModels },
    );
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.finish();
    }
  }
}
