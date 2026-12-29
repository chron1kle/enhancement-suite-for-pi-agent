import type { EnhancedTreeMessages } from "./types.ts";

/** Chinese display copy for enhanced-tree context breakdown and range projection. */
export const zh: EnhancedTreeMessages = {
  breakdownLabel: "上下文",
  breakdownBeforeLabel: "压缩前",
  breakdownAfterEstLabel: "压缩后(est.)",
  breakdownSourceUsage: "usage",
  breakdownSourceEst: "est.",
  breakdownCalibratedSuffix: (deltaStr) => `校准+${deltaStr}`,
  breakdownSegmentSystemTools: "系统与工具",
  breakdownSegmentFolded: "已折叠",
  breakdownSegmentSelectedOrHeavy: "重型载荷",
  breakdownSegmentSelected: "已选区间",
  breakdownSegmentNormalHistory: "常规历史",
  breakdownSegmentActiveTail: "活跃尾部",
  breakdownLegend: "█系统 ▓折叠 ▒选区/重型 ░历史 ·尾部",
  rangeProjectionSummary: (savedStr, deltaPctStr, summaryStr) =>
    `省 ~${savedStr} (-${deltaPctStr}% est., 摘要 ~${summaryStr})`,
  rangeLimitedBenefit: (rangeStr) =>
    `⚠ 选区较小（~${rangeStr} <= 4.0k tok），压缩收益有限（est.）。`,
};
