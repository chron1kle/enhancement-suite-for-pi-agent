import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getMessages } from "./i18n/index.ts";

/**
 * Shared two-option confirmation modal used by Model Mixer and Schedule Policy
 * overlays. When active, the host overlay hides its main panel completely and
 * renders only this four-sided Unicode framed dialog.
 */
export interface ConfirmModalState {
  title: string;
  summary: string;
  /** 0 = confirm (continue), 1 = cancel (return). */
  selectedIndex: 0 | 1;
}

export function createConfirmModalState(title: string, summary: string): ConfirmModalState {
  return { title, summary, selectedIndex: 0 };
}

function wrapText(raw: string, maxWidth: number): string[] {
  const clean = raw.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return [""];
  if (maxWidth <= 4) return [clean];
  const lines: string[] = [];
  let rest = clean;
  while (rest.length > 0) {
    const fitted = truncateToWidth(rest, maxWidth, "", false);
    if (!fitted) break;
    lines.push(fitted);
    rest = rest.slice(fitted.length).trimStart();
  }
  return lines.length > 0 ? lines : [clean];
}

export function renderConfirmModalLines(
  state: ConfirmModalState,
  width: number,
  theme: Theme,
): string[] {
  const msgs = getMessages().confirmModal;
  if (width <= 4) return [" ".repeat(Math.max(0, width))];
  const inner = width - 2;
  const contentWidth = width - 4;
  const corner = (left: string, right: string) =>
    theme.fg("borderAccent", `${left}${"─".repeat(inner)}${right}`);
  const frame = (raw: string): string => {
    const text = raw.replace(/[\r\n]+/g, " ");
    const fitted = truncateToWidth(text, contentWidth, "…", false);
    const pad = Math.max(0, contentWidth - visibleWidth(fitted));
    return `${theme.fg("borderAccent", "│")} ${fitted}${" ".repeat(pad)} ${theme.fg("borderAccent", "│")}`;
  };

  const rows: string[] = [corner("╭", "╮")];
  rows.push(frame(theme.bold(theme.fg("toolTitle", state.title))));
  for (const line of wrapText(state.summary, contentWidth)) {
    rows.push(frame(theme.fg("muted", line)));
  }
  rows.push(corner("├", "┤"));
  const options: Array<{ label: string; index: 0 | 1 }> = [
    { label: msgs.confirm, index: 0 },
    { label: msgs.cancel, index: 1 },
  ];
  for (const option of options) {
    const active = option.index === state.selectedIndex;
    const prefix = active ? theme.fg("accent", "❯ ") : "  ";
    const label = active
      ? theme.bold(theme.fg("accent", option.label))
      : theme.fg("muted", option.label);
    rows.push(frame(`${prefix}${label}`));
  }
  rows.push(corner("├", "┤"));
  rows.push(frame(theme.fg("dim", msgs.hint)));
  rows.push(corner("╰", "╯"));
  return rows;
}

export type ConfirmModalInputResult = "confirm" | "cancel" | "handled";

export function handleConfirmModalInput(
  data: string,
  state: ConfirmModalState,
): ConfirmModalInputResult {
  if (data === "\u001b" || matchesKey(data, "escape")) return "cancel";
  if (
    data === "\t" ||
    data === "\u001b[Z" ||
    data === "\u001b[A" ||
    data === "\u001b[B" ||
    matchesKey(data, "up") ||
    matchesKey(data, "down") ||
    matchesKey(data, "tab") ||
    matchesKey(data, "shift+tab")
  ) {
    state.selectedIndex = state.selectedIndex === 0 ? 1 : 0;
    return "handled";
  }
  if (
    data === "\r" ||
    data === "\n" ||
    matchesKey(data, "enter") ||
    matchesKey(data, "return")
  ) {
    return state.selectedIndex === 0 ? "confirm" : "cancel";
  }
  return "handled";
}
