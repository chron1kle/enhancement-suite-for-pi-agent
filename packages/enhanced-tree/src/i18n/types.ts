export type BuildLocale = "en" | "zh";

/** Non-protocol display copy for enhanced-tree context breakdown and range projection. */
export interface EnhancedTreeMessages {
  breakdownLabel: string;
  breakdownBeforeLabel: string;
  breakdownAfterEstLabel: string;
  breakdownSourceUsage: string;
  breakdownSourceEst: string;
  breakdownCalibratedSuffix: (deltaStr: string) => string;
  breakdownSegmentSystemTools: string;
  breakdownSegmentFolded: string;
  breakdownSegmentSelectedOrHeavy: string;
  breakdownSegmentSelected: string;
  breakdownSegmentNormalHistory: string;
  breakdownSegmentActiveTail: string;
  breakdownLegend: string;
  rangeProjectionSummary: (savedStr: string, deltaPctStr: string, summaryStr: string) => string;
  rangeLimitedBenefit: (rangeStr: string) => string;
}
