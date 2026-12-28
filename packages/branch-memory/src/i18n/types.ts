export type BuildLocale = "en" | "zh";

/** Non-protocol display / guidance copy for branch-memory. Protocol markers stay invariant. */
export interface BranchMemoryMessages {
  /** Invariant header marker of the standalone offline summary request. */
  offlineSummaryHeader: string;
  /** Guidance line preceding the <interaction_summary> XML tag. */
  offlineSummaryGuidance: (interactionId: string, userIntent: string) => string;
  /** Non-protocol guidance text carried inside the <interaction_summary> tag body. */
  offlineSummaryTagBody: string;
}
