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
import {
  createConfirmModalState,
  handleConfirmModalInput,
  renderConfirmModalLines,
  type ConfirmModalState,
} from "./confirm-modal.ts";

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
function matchesMixerAltKey(data: string, letter: "t" | "p" | "r" | "s" | "o"): boolean {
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

const MIXER_LOCK_MASK = 64 | 128;

/**
 * Strict Alt+Shift+<letter> matcher (never accepts plain Alt+<lower> like `\x1bs`).
 * Handles legacy ESC+uppercase, Kitty CSI-u and xterm modifyOtherKeys.
 */
export function matchesMixerAltShiftLetter(data: string, letter: string): boolean {
  const lower = letter.toLowerCase();
  const upper = lower.toUpperCase();
  if (data === `\u001b${upper}`) return true;
  const code = lower.charCodeAt(0);
  const upperCode = upper.charCodeAt(0);
  const csiU = /^\u001b\[(\d+)(?::\d+)?(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (csiU) {
    const cp = Number(csiU[1]);
    const modBits = (Number(csiU[2]) - 1) & ~MIXER_LOCK_MASK;
    if (modBits === (1 | 2) && (cp === code || cp === upperCode)) return true;
  }
  const modifyOtherKeys = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (modifyOtherKeys) {
    const modBits = (Number(modifyOtherKeys[1]) - 1) & ~MIXER_LOCK_MASK;
    const cp = Number(modifyOtherKeys[2]);
    if (modBits === (1 | 2) && (cp === code || cp === upperCode)) return true;
  }
  return false;
}

/** Ctrl+S (0x13, CSI-u ctrl, modifyOtherKeys ctrl). */
export function matchesMixerCtrlS(data: string): boolean {
  if (data === "\u0013") return true;
  const csiU = /^\u001b\[(\d+)(?::\d+)?(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (csiU) {
    const cp = Number(csiU[1]);
    const modBits = (Number(csiU[2]) - 1) & ~MIXER_LOCK_MASK;
    if (modBits === 4 && (cp === 115 || cp === 83)) return true;
  }
  const modifyOtherKeys = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (modifyOtherKeys) {
    const modBits = (Number(modifyOtherKeys[1]) - 1) & ~MIXER_LOCK_MASK;
    const cp = Number(modifyOtherKeys[2]);
    if (modBits === 4 && (cp === 115 || cp === 83)) return true;
  }
  return false;
}

/** Ctrl+Shift+S (CSI-u ctrl+shift, modifyOtherKeys ctrl+shift). */
export function matchesMixerCtrlShiftS(data: string): boolean {
  const csiU = /^\u001b\[(\d+)(?::\d+)?(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (csiU) {
    const cp = Number(csiU[1]);
    const modBits = (Number(csiU[2]) - 1) & ~MIXER_LOCK_MASK;
    if (modBits === (4 | 1) && (cp === 115 || cp === 83)) return true;
  }
  const modifyOtherKeys = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (modifyOtherKeys) {
    const modBits = (Number(modifyOtherKeys[1]) - 1) & ~MIXER_LOCK_MASK;
    const cp = Number(modifyOtherKeys[2]);
    if (modBits === (4 | 1) && (cp === 115 || cp === 83)) return true;
  }
  return false;
}

/** Shift+Alt+M matcher for closing the mixer with unsaved-change confirmation. */
export function matchesMixerShiftAltM(data: string): boolean {
  if (data === "\u001bM") return true;
  const csiU = /^\u001b\[(\d+)(?::\d+)?(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (csiU) {
    const cp = Number(csiU[1]);
    const modBits = (Number(csiU[2]) - 1) & ~MIXER_LOCK_MASK;
    if (modBits === (1 | 2) && (cp === 77 || cp === 109)) return true;
  }
  const modifyOtherKeys = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (modifyOtherKeys) {
    const modBits = (Number(modifyOtherKeys[1]) - 1) & ~MIXER_LOCK_MASK;
    const cp = Number(modifyOtherKeys[2]);
    if (modBits === (1 | 2) && (cp === 77 || cp === 109)) return true;
  }
  return false;
}

/** Fallback order algorithm state: model id -> positive sequence number. */
export interface FallbackOrderState {
  assignments: Record<string, number>;
}

export function createFallbackOrderState(initialModels: readonly string[]): FallbackOrderState {
  const assignments: Record<string, number> = {};
  let next = 1;
  for (const raw of initialModels) {
    const id = raw.trim();
    if (!id || assignments[id] !== undefined) continue;
    assignments[id] = next;
    next += 1;
  }
  return { assignments };
}

export function cloneFallbackOrderState(state: FallbackOrderState): FallbackOrderState {
  return { assignments: { ...state.assignments } };
}

export function getFallbackOrderSequence(
  state: FallbackOrderState,
  modelId: string,
): number | undefined {
  return state.assignments[modelId.trim()];
}

export function toggleFallbackOrderModel(
  state: FallbackOrderState,
  modelId: string,
): FallbackOrderState {
  const id = modelId.trim();
  const assignments = { ...state.assignments };
  if (!id) return { assignments };
  if (assignments[id] !== undefined) {
    delete assignments[id];
    return { assignments };
  }
  const used = new Set<number>(Object.values(assignments));
  let seq = 1;
  while (used.has(seq)) seq += 1;
  assignments[id] = seq;
  return { assignments };
}

/** Compact selected models sorted by ascending sequence number. */
export function compactFallbackOrder(state: FallbackOrderState): string[] {
  return Object.entries(state.assignments)
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
}

export function isFallbackOrderDirty(
  current: FallbackOrderState,
  baseline: FallbackOrderState,
): boolean {
  return compactFallbackOrder(current).join("\n") !== compactFallbackOrder(baseline).join("\n");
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
  pinnedThinkingLevel?: WorkerThinkingLevel;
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
  defaultThinkingLevel?: WorkerThinkingLevel;
  tags?: readonly string[];
  studioHoldRemainingMs?: number;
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
  /** Effective fallback chains keyed by profile. */
  fallbackChains?: Record<string, readonly string[]>;
  /** Per-worker fallback override chains keyed by worker name. */
  workerFallbackChains?: Record<string, readonly string[]>;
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
  /** Immediate persistence callback for Alt+P pin toggle. */
  onTogglePin?: (request: {
    sessionName: string;
    pin: boolean;
  }) => Promise<ModelMixerApplyResult>;
  /** Persist dual-tier fallback order (worker instance or entire profile). */
  onSaveFallback?: (request: {
    sessionName: string;
    profile: string;
    models: string[];
    scope: "worker" | "profile";
  }) => Promise<ModelMixerApplyResult>;
  /** Read-only lease guard. */
  canWrite?: () => boolean;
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
  fallbackMode?: boolean;
  fallbackAssignments?: Record<string, number>;
  fallbackDirty?: boolean;
}

export interface ModelMixerRenderOptions {
  theme: Theme;
  maxVisibleModels?: number;
}

/**
 * Pad or truncate a single table cell to an exact display column width using
 * `truncateToWidth` / `visibleWidth` so CJK, Emoji and ANSI sequences stay aligned.
 */
export function padCell(
  text: string,
  colWidth: number,
  align: "left" | "right" = "left",
): string {
  if (colWidth <= 0) return "";
  const clean = text.replace(/[\r\n]+/g, " ");
  const fitted = truncateToWidth(clean, colWidth, "", false);
  const pad = Math.max(0, colWidth - visibleWidth(fitted));
  return align === "right" ? `${" ".repeat(pad)}${fitted}` : `${fitted}${" ".repeat(pad)}`;
}

function modelSupportsReasoning(model: MixerModelOption): boolean {
  return (
    model.reasoning === true ||
    model.supportReasoning === true ||
    Boolean(model.supportedThinkingLevels?.length) ||
    Boolean(model.maxThinkingLevel)
  );
}

function formatThinkingCell(
  model: MixerModelOption,
  session: MixerSession,
  isCurrent: boolean,
  isHighlighted: boolean,
  pendingThinking: "Auto" | WorkerThinkingLevel,
  withPrefix: boolean,
  colWidth: number,
  theme: Theme,
): string {
  const supports = modelSupportsReasoning(model);
  let rawLevel: string;
  let color: "accent" | "success" | "dim" | "muted";
  if (isHighlighted && pendingThinking !== "Auto") {
    rawLevel = pendingThinking;
    color = "accent";
  } else if (isCurrent) {
    rawLevel =
      session.pinnedThinkingLevel ??
      session.thinkingLevel ??
      model.defaultThinkingLevel ??
      (supports ? "auto" : "off");
    color = "success";
  } else if (!supports) {
    rawLevel = "off";
    color = "dim";
  } else if (model.defaultThinkingLevel) {
    rawLevel = model.defaultThinkingLevel;
    color = "muted";
  } else {
    rawLevel = "auto";
    color = "dim";
  }
  const label = withPrefix
    ? rawLevel.length <= 6
      ? `think: ${rawLevel}`
      : `think:${rawLevel}`
    : rawLevel;
  return padCell(theme.fg(color, label), colWidth, "left");
}

function normalizeMixerTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const clean = tag.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function formatStateFlagsCell(
  model: MixerModelOption,
  session: MixerSession,
  isCurrent: boolean,
  isHighlighted: boolean,
  pendingPin: boolean,
  cooldownMs: number,
  inUse: number,
  foldUsageIntoState: boolean,
  colWidth: number,
  theme: Theme,
): string {
  const studioHoldMs =
    typeof model.studioHoldRemainingMs === "number" &&
    Number.isFinite(model.studioHoldRemainingMs) &&
    model.studioHoldRemainingMs > 0
      ? model.studioHoldRemainingMs
      : 0;
  const isPinnedEffective =
    (isCurrent && session.pinnedModel === true) ||
    (isHighlighted && pendingPin && !session.isRoot && session.backend !== "agy-cli");

  let base: string;
  let baseColor: "warning" | "accent" | "success" | "muted";
  if (cooldownMs > 0) {
    base = `cd:${Math.ceil(cooldownMs / 1000)}s`;
    baseColor = "warning";
  } else if (studioHoldMs > 0) {
    base = `studio:${Math.ceil(studioHoldMs / 1000)}s`;
    baseColor = "warning";
  } else if (isPinnedEffective) {
    base = "[PIN] ready";
    baseColor = isCurrent ? "success" : "accent";
  } else {
    base = "ready";
    baseColor = "muted";
  }

  const tags = normalizeMixerTags(model.tags).filter((tag) => {
    const lower = tag.toLowerCase();
    if (base.startsWith("studio:") && lower === "studio") return false;
    return true;
  });

  if (foldUsageIntoState && inUse > 0) {
    const usageTag = `[in-use: ${inUse}]`;
    let plainText: string;
    if (visibleWidth(`${base} ${usageTag}`) <= colWidth) {
      plainText = `${base} ${usageTag}`;
    } else if (base === "ready" && visibleWidth(usageTag) <= colWidth) {
      plainText = usageTag;
    } else if (base.startsWith("[PIN]") && visibleWidth(`[PIN] ${usageTag}`) <= colWidth) {
      plainText = `[PIN] ${usageTag}`;
    } else if (visibleWidth(`${base} [${inUse}]`) <= colWidth) {
      plainText = `${base} [${inUse}]`;
    } else {
      plainText = base;
    }
    const basePart = plainText.startsWith(base) ? base : plainText.startsWith("[PIN]") ? "[PIN]" : "";
    const styled =
      basePart && plainText.startsWith(basePart)
        ? `${theme.fg(baseColor, basePart)}${theme.fg("muted", plainText.slice(basePart.length))}`
        : theme.fg("muted", plainText);
    return padCell(styled, colWidth, "left");
  }

  let usedWidth = visibleWidth(base);
  const appended: string[] = [];
  for (const tag of tags) {
    const tagWidth = visibleWidth(tag);
    if (usedWidth + 1 + tagWidth <= colWidth) {
      appended.push(tag);
      usedWidth += 1 + tagWidth;
    }
  }
  const styled =
    appended.length > 0
      ? `${theme.fg(baseColor, base)}${theme.fg("dim", ` ${appended.join(" ")}`)}`
      : theme.fg(baseColor, base);
  return padCell(styled, colWidth, "left");
}

/** Build a four-sided Unicode framed view where every row has identical visibleWidth. */
export function renderModelMixerLines(
  state: ModelMixerRenderState,
  width: number,
  options: ModelMixerRenderOptions,
): string[] {
  const { theme } = options;
  if (width <= 4) return [" ".repeat(Math.max(0, width))];
  const msgs = getMessages().mixer;
  const inner = width - 2;
  const contentWidth = width - 4;
  const corner = (left: string, right: string) => theme.fg("borderAccent", `${left}${"─".repeat(inner)}${right}`);
  const frame = (raw: string): string => {
    // Sanitize CR/LF so multi-line status or error strings never break the 4-side border.
    const text = raw.replace(/[\r\n]+/g, " ");
    return `${theme.fg("borderAccent", "│")} ${padCell(text, contentWidth, "left")} ${theme.fg("borderAccent", "│")}`;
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

  const totalModels = filterMixerModels(state.data, session, "").length;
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
  const showTabHint = contentWidth >= 72;
  const tabHintText = showTabHint ? msgs.tabHint : "";
  const reservedTabHint = showTabHint ? visibleWidth(tabHintText) + 2 : 0;
  const maxTabWidth = Math.max(8, contentWidth - 4 - reservedTabHint);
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
  if (showTabHint) {
    const gap = Math.max(1, contentWidth - visibleWidth(tabText) - visibleWidth(tabHintText));
    rows.push(frame(`${tabText}${" ".repeat(gap)}${theme.fg("dim", tabHintText)}`));
  } else {
    rows.push(frame(tabText));
  }
  rows.push(corner("├", "┤"));

  const pinText = session.isRoot || session.backend === "agy-cli"
    ? theme.fg("dim", "Pin: N/A")
    : state.pin
      ? theme.fg("success", "Pin: ON")
      : theme.fg("muted", "Pin: OFF");
  const agyNote = session.backend === "agy-cli"
    ? theme.fg("warning", " · running switch: next_turn")
    : "";
  // Row index 3 preserves the session summary line (`Pin:` / `Thinking:`).
  const fallbackMode = state.fallbackMode === true;
  const fallbackAssignments = state.fallbackAssignments ?? {};
  const fallbackDirty = state.fallbackDirty === true;
  const fallbackHeader = fallbackMode
    ? ` · ${theme.fg("accent", msgs.fallbackTitle)}${fallbackDirty ? theme.fg("warning", ` · ${msgs.fallbackUnsaved}`) : ""}`
    : "";
  const header = [
    theme.bold(theme.fg("toolTitle", "Model Mixer")),
    theme.fg("muted", ` ${session.name} [${session.profile}/${session.backend}]`),
    agyNote,
    ` · ${pinText}`,
    ` · Thinking: ${state.thinking}`,
    fallbackHeader,
  ].join("");
  rows.push(frame(header));
  // Dedicated filter box row directly beneath the session summary.
  const filterLine = state.query
    ? theme.fg("accent", msgs.filterActive(state.query, filtered.length, totalModels))
    : theme.fg("dim", msgs.filterEmpty(totalModels));
  rows.push(frame(filterLine));
  rows.push(corner("├", "┤"));

  // Three-tier responsive layout based on contentWidth:
  //   Tier 1 (>= 90): PRI(4) MODEL(flex) THINKING(13) STATE/FLAGS(18) USAGE(11) + header
  //   Tier 2 (72..89): PRI(4) MODEL(flex) THINKING(8) STATE/FLAGS(17, folds in-use>0) + header
  //   Tier 3 (< 72): compact single-line mode, no table header
  const layoutTier: 1 | 2 | 3 = contentWidth >= 90 ? 1 : contentWidth >= 72 ? 2 : 3;
  const priWidth = 4;
  const thinkingWidth = layoutTier === 1 ? 13 : 8;
  const stateWidth = layoutTier === 1 ? 18 : 17;
  const usageWidth = 11;
  const modelColWidth =
    layoutTier === 1
      ? Math.max(12, contentWidth - (priWidth + thinkingWidth + stateWidth + usageWidth + 4))
      : Math.max(12, contentWidth - (priWidth + thinkingWidth + stateWidth + 3));

  if (layoutTier === 1) {
    const headerRow = [
      padCell(theme.fg("dim", msgs.columns.pri), priWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.model), modelColWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.thinking), thinkingWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.state), stateWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.usage), usageWidth, "right"),
    ].join(" ");
    rows.push(frame(headerRow));
  } else if (layoutTier === 2) {
    const headerRow = [
      padCell(theme.fg("dim", msgs.columns.pri), priWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.model), modelColWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.thinking), thinkingWidth, "left"),
      padCell(theme.fg("dim", msgs.columns.state), stateWidth, "left"),
    ].join(" ");
    rows.push(frame(headerRow));
  }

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
      const isHighlighted = idx === cursor;
      const rank = getMixerPriorityRank(state.data, session, model);
      const fallbackSeq = fallbackMode ? fallbackAssignments[model.id.trim()] : undefined;
      const fallbackChecked = fallbackMode && fallbackSeq !== undefined;
      const cooldownMs = getMixerCooldownRemainingMs(state.data, model);
      const studioHoldMs =
        typeof model.studioHoldRemainingMs === "number" &&
        Number.isFinite(model.studioHoldRemainingMs) &&
        model.studioHoldRemainingMs > 0
          ? model.studioHoldRemainingMs
          : 0;
      const inUse = counts.get(model.id.trim().toLowerCase()) ?? 0;

      if (layoutTier === 3) {
        const suffix = [
          fallbackMode
            ? theme.fg(fallbackChecked ? "success" : "dim", fallbackChecked ? ` #${fallbackSeq}` : " ·")
            : rank
              ? theme.fg("dim", ` #${rank}`)
              : "",
          cooldownMs > 0
            ? theme.fg("warning", ` cd:${Math.ceil(cooldownMs / 1000)}s`)
            : studioHoldMs > 0
              ? theme.fg("warning", ` studio:${Math.ceil(studioHoldMs / 1000)}s`)
              : "",
          theme.fg("muted", ` [in-use: ${inUse}]`),
        ].join("");
        const idBudget = Math.max(6, contentWidth - 2 - visibleWidth(suffix));
        const parts = [
          isHighlighted ? theme.fg("accent", "❯") : " ",
          fallbackMode ? (fallbackChecked ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]")) : isCurrent ? theme.fg("success", "*") : " ",
          theme.fg(isCurrent ? "success" : "toolTitle", truncateToWidth(model.id, idBudget, "", true)),
          suffix,
        ];
        rows.push(frame(parts.join("")));
        continue;
      }

      const priCell = padCell(
        fallbackMode
          ? fallbackChecked
            ? theme.fg("success", `#${fallbackSeq}`)
            : theme.fg("dim", "·")
          : rank
            ? theme.fg("dim", `#${rank}`)
            : "",
        priWidth,
        "left",
      );
      const markerPrefix = `${isHighlighted ? theme.fg("accent", "❯") : " "}${
        fallbackMode
          ? fallbackChecked
            ? theme.fg("success", "[x]")
            : theme.fg("dim", "[ ]")
          : isCurrent
            ? theme.fg("success", "*")
            : " "
      }`;
      const idBudget = Math.max(4, modelColWidth - 2);
      const modelCell = padCell(
        `${markerPrefix}${theme.fg(isCurrent ? "success" : "toolTitle", truncateToWidth(model.id, idBudget, "", true))}`,
        modelColWidth,
        "left",
      );
      const thinkingCell = formatThinkingCell(
        model,
        session,
        isCurrent,
        isHighlighted,
        state.thinking,
        layoutTier === 1,
        thinkingWidth,
        theme,
      );
      const stateCell = formatStateFlagsCell(
        model,
        session,
        isCurrent,
        isHighlighted,
        state.pin,
        cooldownMs,
        inUse,
        layoutTier === 2,
        stateWidth,
        theme,
      );
      if (layoutTier === 1) {
        const usageCell = padCell(
          theme.fg(inUse > 0 ? "accent" : "muted", `[in-use: ${inUse}]`),
          usageWidth,
          "right",
        );
        rows.push(frame(`${priCell} ${modelCell} ${thinkingCell} ${stateCell} ${usageCell}`));
      } else {
        rows.push(frame(`${priCell} ${modelCell} ${thinkingCell} ${stateCell}`));
      }
    }
  }
  rows.push(corner("├", "┤"));
  rows.push(frame(theme.fg("dim", fallbackMode ? msgs.fallbackHint : msgs.shortcutHint)));
  // Keep statusMessage at rows.at(-2) directly above the bottom border.
  const statusText = state.busy
    ? theme.fg("warning", "Applying…")
    : fallbackDirty && state.statusMessage
      ? `${state.statusMessage} · ${msgs.fallbackUnsaved}`
      : state.statusMessage || (fallbackDirty ? msgs.fallbackUnsaved : "");
  rows.push(frame(statusText));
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
  private fallbackMode = false;
  private fallbackOrder: FallbackOrderState = { assignments: {} };
  private fallbackBaseline: FallbackOrderState = { assignments: {} };
  private confirmModal: ConfirmModalState | undefined;
  private pendingConfirmAction: "exitFallback" | "close" | "switchTab" | "saveProfile" | undefined;
  private pendingSwitchDelta: -1 | 1 = 1;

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

  private getEffectiveFallbackChain(session = this.currentSession()): string[] {
    if (!session) return [];
    const workerChain = this.data.workerFallbackChains?.[session.name];
    if (workerChain && workerChain.length > 0) return [...workerChain];
    const profileChain =
      this.data.fallbackChains?.[session.profile] ??
      this.data.priorityChains?.[session.profile] ??
      [];
    return [...profileChain];
  }

  private isFallbackDirty(): boolean {
    return isFallbackOrderDirty(this.fallbackOrder, this.fallbackBaseline);
  }

  private enterFallbackMode(): void {
    const session = this.currentSession();
    if (!session) return;
    const chain = this.getEffectiveFallbackChain(session);
    this.fallbackOrder = createFallbackOrderState(chain);
    this.fallbackBaseline = createFallbackOrderState(chain);
    this.fallbackMode = true;
    this.statusMessage = `${getMessages().mixer.fallbackTitle}: ${chain.length}`;
    this.invalidate();
  }

  private exitFallbackMode(): void {
    this.fallbackMode = false;
    this.fallbackOrder = { assignments: {} };
    this.fallbackBaseline = { assignments: {} };
    this.statusMessage = "";
    this.invalidate();
  }

  private requestClose(): void {
    if (this.busy) return;
    if (this.fallbackMode && this.isFallbackDirty()) {
      const msgs = getMessages().mixer;
      this.confirmModal = createConfirmModalState(
        msgs.fallbackConfirmTitle,
        `${msgs.fallbackUnsaved}. ${msgs.fallbackConfirmSummary}`,
      );
      this.pendingConfirmAction = "close";
      this.invalidate();
      return;
    }
    this.finish();
  }

  private requestSwitchTab(delta: -1 | 1): void {
    if (this.busy) return;
    if (this.fallbackMode && this.isFallbackDirty()) {
      const msgs = getMessages().mixer;
      this.confirmModal = createConfirmModalState(
        msgs.fallbackConfirmTitle,
        `${msgs.fallbackUnsaved}. ${msgs.fallbackConfirmSummary}`,
      );
      this.pendingConfirmAction = "switchTab";
      this.pendingSwitchDelta = delta;
      this.invalidate();
      return;
    }
    this.switchTab(delta);
  }

  private requestExitFallback(): void {
    if (this.isFallbackDirty()) {
      const msgs = getMessages().mixer;
      this.confirmModal = createConfirmModalState(
        msgs.fallbackConfirmTitle,
        `${msgs.fallbackUnsaved}. ${msgs.fallbackConfirmSummary}`,
      );
      this.pendingConfirmAction = "exitFallback";
      this.invalidate();
      return;
    }
    this.exitFallbackMode();
  }

  private requestProfileOverwrite(): void {
    if (this.options.canWrite && !this.options.canWrite()) {
      this.statusMessage = getMessages().mixer.readOnly;
      this.invalidate();
      return;
    }
    const msgs = getMessages().mixer;
    this.confirmModal = createConfirmModalState(
      msgs.fallbackConfirmTitle,
      msgs.fallbackConfirmSummary,
    );
    this.pendingConfirmAction = "saveProfile";
    this.invalidate();
  }

  private async saveFallback(scope: "worker" | "profile"): Promise<void> {
    if (this.busy) return;
    const session = this.currentSession();
    if (!session) return;
    if (this.options.canWrite && !this.options.canWrite()) {
      this.statusMessage = getMessages().mixer.readOnly;
      this.invalidate();
      return;
    }
    const compacted = compactFallbackOrder(this.fallbackOrder);
    if (!this.options.onSaveFallback) {
      this.fallbackBaseline = cloneFallbackOrderState(this.fallbackOrder);
      this.statusMessage = scope === "worker"
        ? getMessages().mixer.fallbackSavedWorker(session.name)
        : getMessages().mixer.fallbackSavedProfile(session.profile);
      this.invalidate();
      return;
    }
    this.busy = true;
    this.invalidate();
    let result: ModelMixerApplyResult;
    try {
      result = await this.options.onSaveFallback({
        sessionName: session.name,
        profile: session.profile,
        models: compacted,
        scope,
      });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    this.busy = false;
    this.data = this.options.getData();
    if (result.ok) {
      this.fallbackBaseline = cloneFallbackOrderState(this.fallbackOrder);
      this.statusMessage = scope === "worker"
        ? getMessages().mixer.fallbackSavedWorker(session.name)
        : getMessages().mixer.fallbackSavedProfile(session.profile);
    } else {
      this.statusMessage = result.message;
    }
    this.invalidate();
  }

  private handleConfirmModalInput(data: string): void {
    if (!this.confirmModal) return;
    const outcome = handleConfirmModalInput(data, this.confirmModal);
    if (outcome === "cancel") {
      this.confirmModal = undefined;
      this.pendingConfirmAction = undefined;
      this.invalidate();
      return;
    }
    if (outcome === "confirm") {
      const action = this.pendingConfirmAction;
      this.confirmModal = undefined;
      this.pendingConfirmAction = undefined;
      if (action === "exitFallback") {
        this.exitFallbackMode();
      } else if (action === "close") {
        this.finish();
      } else if (action === "switchTab") {
        this.fallbackMode = false;
        this.fallbackOrder = { assignments: {} };
        this.fallbackBaseline = { assignments: {} };
        this.switchTab(this.pendingSwitchDelta);
      } else if (action === "saveProfile") {
        void this.saveFallback("profile");
      }
      return;
    }
    this.invalidate();
  }

  private switchTab(delta: -1 | 1): void {
    if (this.busy) return;
    this.fallbackMode = false;
    this.fallbackOrder = { assignments: {} };
    this.fallbackBaseline = { assignments: {} };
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
    if (this.confirmModal) {
      this.handleConfirmModalInput(data);
      return;
    }
    if (data === "\u001b" || matchesKey(data, "escape")) {
      this.requestClose();
      return;
    }
    // Ignore SGR / X10 mouse frames and other non-arrow escape sequences.
    if (/^\u001b\[[<>]?[0-9;?]*[mM]/.test(data)) return;
    if (matchesMixerShiftAltM(data)) {
      this.requestClose();
      return;
    }
    if (matchesKey(data, "left") || data === "\u001b[D") {
      this.requestSwitchTab(-1);
      return;
    }
    if (matchesKey(data, "right") || data === "\u001b[C") {
      this.requestSwitchTab(1);
      return;
    }
    if (data === "\t" || data === "\u001b[Z") {
      this.requestSwitchTab(data === "\u001b[Z" ? -1 : 1);
      return;
    }
    if (matchesMixerAltKey(data, "o")) {
      if (this.fallbackMode) this.requestExitFallback();
      else this.enterFallbackMode();
      return;
    }
    if (this.fallbackMode) {
      if (matchesMixerCtrlShiftS(data) || matchesMixerAltShiftLetter(data, "s")) {
        this.requestProfileOverwrite();
        return;
      }
      if (matchesMixerCtrlS(data) || matchesMixerAltKey(data, "s")) {
        void this.saveFallback("worker");
        return;
      }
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
      // Alt+P: toggle pin and persist immediately (M10.15 U1-C).
      const session = this.currentSession();
      if (!session || session.isRoot || session.backend === "agy-cli") {
        this.statusMessage = getMessages().mixer.pinNa;
        this.invalidate();
        return;
      }
      if (this.options.canWrite && !this.options.canWrite()) {
        this.statusMessage = getMessages().mixer.readOnly;
        this.invalidate();
        return;
      }
      const nextPin = !this.pin;
      if (this.options.onTogglePin) {
        this.busy = true;
        this.invalidate();
        void this.options
          .onTogglePin({ sessionName: session.name, pin: nextPin })
          .then((result) => {
            this.busy = false;
            this.data = this.options.getData();
            const current = this.currentSession();
            this.pin = current ? Boolean(current.pinnedModel) : nextPin;
            this.statusMessage = result.ok
              ? getMessages().mixer.pinSaved(this.pin)
              : result.message;
            this.invalidate();
          })
          .catch((error) => {
            this.busy = false;
            this.statusMessage = error instanceof Error ? error.message : String(error);
            this.invalidate();
          });
        return;
      }
      this.pin = nextPin;
      this.statusMessage = `Pin: ${this.pin ? "ON" : "OFF"}`;
      this.invalidate();
      return;
    }
    if (matchesMixerAltKey(data, "r")) {
      // Alt+R: force recover active pi-rpc child session (M10.10 1A)
      void this.forceRecover();
      return;
    }
    if (data === "\r" || data === "\n" || matchesKey(data, "enter") || matchesKey(data, "return")) {
      if (this.fallbackMode) {
        // M10.15 U3-A P2-4: read-only sessions warn early before editing the fallback order.
        if (this.options.canWrite && !this.options.canWrite()) {
          this.statusMessage = getMessages().mixer.readOnly;
          this.invalidate();
          return;
        }
        const model = this.highlightedModel();
        if (model) {
          this.fallbackOrder = toggleFallbackOrderModel(this.fallbackOrder, model.id);
          this.statusMessage = `${getMessages().mixer.fallbackTitle}: ${compactFallbackOrder(this.fallbackOrder).length}`;
          this.invalidate();
        }
        return;
      }
      void this.applySelected();
      return;
    }
    if (this.fallbackMode && data === " ") {
      if (this.options.canWrite && !this.options.canWrite()) {
        this.statusMessage = getMessages().mixer.readOnly;
        this.invalidate();
        return;
      }
      const model = this.highlightedModel();
      if (model) {
        this.fallbackOrder = toggleFallbackOrderModel(this.fallbackOrder, model.id);
        this.statusMessage = `${getMessages().mixer.fallbackTitle}: ${compactFallbackOrder(this.fallbackOrder).length}`;
        this.invalidate();
      }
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
    if (this.confirmModal) {
      return renderConfirmModalLines(this.confirmModal, width, this.options.theme);
    }
    const termRows = (this.options.tui as { terminal?: { rows?: number } }).terminal?.rows;
    const chromeRows = width - 4 >= 72 ? 11 : 10;
    const maxVisibleModels =
      typeof termRows === "number" && Number.isFinite(termRows) && termRows > 0
        ? Math.max(1, Math.min(14, Math.floor(termRows) - chromeRows))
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
        fallbackMode: this.fallbackMode,
        fallbackAssignments: this.fallbackOrder.assignments,
        fallbackDirty: this.fallbackMode && this.isFallbackDirty(),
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
