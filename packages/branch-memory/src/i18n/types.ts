export type BuildLocale = "en" | "zh";

/** Non-protocol display / guidance copy for branch-memory. Protocol markers stay invariant. */
export interface BranchMemoryMessages {
  /** Invariant header marker of the standalone offline summary request. */
  offlineSummaryHeader: string;
  /** Guidance line preceding the <interaction_summary> XML tag. */
  offlineSummaryGuidance: (interactionId: string, userIntent: string) => string;
  /** Non-protocol guidance text carried inside the <interaction_summary> tag body. */
  offlineSummaryTagBody: string;
  /** Virtual dim suffix on the "## Exploration Trail" heading while HOT (<= 1500 chars). */
  editorTrailHot: (chars: number) => string;
  /** Virtual dim suffix on the "## Exploration Trail" heading while COLD (> 1500 chars). */
  editorTrailCold: (chars: number) => string;
  /** Virtual protected-lock suffix on the "## Amended by user" heading. */
  editorProtectedLock: string;
  /** Virtual caution suffix on the "## Scheduling Policy" heading. */
  editorSchedulingCaution: string;
  /** Wide-screen idle footer hint describing hot/cold tier, protected section, and caution section. */
  editorFooterHint: string;
}
