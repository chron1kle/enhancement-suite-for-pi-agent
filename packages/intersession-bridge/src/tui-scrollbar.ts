/**
 * Pure visual right-side scrollbar geometry for the child-session message viewport.
 *
 * Layout: `[contentWidth body columns] + [" "] (1-column isolation gap) + [1-column visual scrollbar]`.
 * The scrollbar is strictly presentational: it never installs mouse handlers, never
 * captures clicks or drags, and silently disappears when the terminal is too narrow.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const SCROLLBAR_TOTAL_COLUMNS = 2;
export const SCROLLBAR_MIN_WIDTH = 16;
export const SCROLLBAR_TRACK_GLYPH = "│";
export const SCROLLBAR_THUMB_GLYPH = "┃";

export interface ScrollbarGeometry {
  /** False when total width < SCROLLBAR_MIN_WIDTH (no 2-column reservation at all). */
  enabled: boolean;
  safeWidth: number;
  /** Exact width available to message body lines (never touches gap or scrollbar). */
  contentWidth: number;
  separatorColumn: number;
  scrollbarColumn: number;
  viewportHeight: number;
  totalLines: number;
  scrollFromBottom: number;
  /** 0-based index of the top visible line of the message content. */
  topLine: number;
  /** 0 when content does not overflow (silent track). */
  thumbHeight: number;
  /** 0-based row of the thumb within the viewport. */
  thumbTop: number;
}

/**
 * Returns the 0-based top visible line index, aligned with `scrollFromBottom`:
 * 0 at the very top and `totalLines - viewportHeight` at the bottom.
 */
export function computeVisibleTopLine(
  totalLines: number,
  viewportHeight: number,
  scrollFromBottom: number,
): number {
  const height = Math.max(1, Math.floor(viewportHeight));
  if (totalLines <= height) return 0;
  const maxTop = totalLines - height;
  return Math.max(0, Math.min(maxTop, maxTop - Math.max(0, scrollFromBottom)));
}

export function computeScrollbarGeometry(
  safeWidth: number,
  viewportHeight: number,
  totalLines: number,
  scrollFromBottom: number,
): ScrollbarGeometry {
  const width = Math.max(1, Math.floor(safeWidth));
  const height = Math.max(1, Math.floor(viewportHeight));
  const enabled = width >= SCROLLBAR_MIN_WIDTH;
  const contentWidth = enabled ? width - SCROLLBAR_TOTAL_COLUMNS : width;
  const fromBottom = Math.max(0, scrollFromBottom);
  const topLine = computeVisibleTopLine(totalLines, height, fromBottom);
  const scrollable = Math.max(0, totalLines - height);
  const thumbHeight =
    !enabled || scrollable <= 0
      ? 0
      : Math.max(1, Math.min(height, Math.round((height * height) / totalLines)));
  const maxThumbTop = Math.max(0, height - thumbHeight);
  const thumbTop =
    thumbHeight === 0 || scrollable <= 0
      ? 0
      : Math.round((topLine / scrollable) * maxThumbTop);

  return {
    enabled,
    safeWidth: width,
    contentWidth,
    separatorColumn: contentWidth,
    scrollbarColumn: enabled ? contentWidth + 1 : -1,
    viewportHeight: height,
    totalLines,
    scrollFromBottom: fromBottom,
    topLine,
    thumbHeight,
    thumbTop,
  };
}

/** Returns the single-column scrollbar cell for a 0-based viewport row. */
export function renderScrollbarCell(
  geometry: ScrollbarGeometry,
  row: number,
  theme: Theme,
): string {
  if (!geometry.enabled || geometry.thumbHeight === 0) return " ";
  const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
  return isThumb
    ? theme.fg("accent", SCROLLBAR_THUMB_GLYPH)
    : theme.fg("dim", SCROLLBAR_TRACK_GLYPH);
}

/** Truncates then right-pads a body line to exactly `contentWidth` visible columns. */
export function fitContentLine(line: string, contentWidth: number): string {
  const width = Math.max(1, contentWidth);
  const fitted = truncateToWidth(line, width);
  const pad = Math.max(0, width - visibleWidth(fitted));
  return pad > 0 ? fitted + " ".repeat(pad) : fitted;
}

/**
 * Appends the 1-column isolation gap + 1-column visual scrollbar to a body line.
 * When disabled (< 16 columns) returns the content line untouched with no 2-column reservation.
 */
export function appendScrollbarColumns(
  line: string,
  geometry: ScrollbarGeometry,
  row: number,
  theme: Theme,
): string {
  const fitted = fitContentLine(line, geometry.contentWidth);
  if (!geometry.enabled) return fitted;
  return `${fitted} ${renderScrollbarCell(geometry, row, theme)}`;
}
