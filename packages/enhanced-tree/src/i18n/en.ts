import type { EnhancedTreeMessages } from "./types.ts";

/** English display copy for enhanced-tree context breakdown and range projection. */
export const en: EnhancedTreeMessages = {
  breakdownLabel: "Context",
  breakdownBeforeLabel: "Before",
  breakdownAfterEstLabel: "After (est.)",
  breakdownSourceUsage: "usage",
  breakdownSourceEst: "est.",
  breakdownCalibratedSuffix: (deltaStr) => `cal +${deltaStr}`,
  breakdownSegmentSystemTools: "System+Tools",
  breakdownSegmentFolded: "Folded",
  breakdownSegmentSelectedOrHeavy: "Heavy",
  breakdownSegmentSelected: "Selected",
  breakdownSegmentNormalHistory: "History",
  breakdownSegmentActiveTail: "Tail",
  breakdownLegend: "█sys ▓fold ▒sel/heavy ░hist ·tail",
  rangeProjectionSummary: (savedStr, deltaPctStr, summaryStr) =>
    `-${savedStr} (-${deltaPctStr}% est., sum ~${summaryStr})`,
  rangeLimitedBenefit: (rangeStr) =>
    `⚠ Range is small (~${rangeStr} <= 4.0k tok); compaction benefit is limited (est.).`,
};
