export type BuildLocale = "en" | "zh";

/** Non-protocol display / guidance copy for self-compaction. Protocol markers stay invariant. */
export interface SelfCompactionMessages {
  outlineMountNotice: string;
  outlineActiveBranch: (shown: number, tokens: number) => string;
  outlineCompressibleWindow: (start: string, end: string, count: number) => string;
  outlineCompressibleWindowNone: string;
  outlineProtectedActiveTurn: (id: string) => string;
  outlineRemainingAttempts: (attempts: number) => string;
  outlineStage1Induction: string;
  outlineCurrentGoal: string;
  outlineEntriesHeader: string;
  outlineActionRequired: string;
  outlineActionItems: string[];
  outlineHousekeepingItem: string;
  outlineRegularItem: string;
  workingMemoryWarning: string;
  receiptHousekeepingFastPath: string;
  receiptHousekeepingArmed: string;
  receiptRegularContinue: (goal: string | undefined) => string;
  receiptArchiveTasksNext: string;
  stage2ToolGateReason: string;
  statusHeader: string;
  statusArmed: (armed: boolean, remaining: number) => string;
  statusActiveBatches: (count: number) => string;
  statusEffectiveFolds: (count: number) => string;
  statusInPlaceStubs: (count: number) => string;
  statusFoldedRanges: string;
  statusEstimatedTotalSaved: (saved: number, before: number, after: number) => string;
  helpText: string;
}
