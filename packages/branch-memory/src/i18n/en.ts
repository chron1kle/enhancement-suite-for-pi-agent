import type { BranchMemoryMessages } from "./types.ts";

/** English non-protocol display / guidance copy for branch-memory. */
export const en: BranchMemoryMessages = {
  offlineSummaryHeader: "[Offline Memory Summary Request]",
  offlineSummaryGuidance: (interactionId: string, userIntent: string) =>
    `At the very end of your response, append a concise 120-300 char summary of the previous interaction (${interactionId}; intent="${userIntent}") wrapped in exact XML tags (hidden from display and stripped before persistence):`,
  offlineSummaryTagBody:
    "120-300 char concise summary of intent, key changes/files, core findings and conclusions",
  editorTrailHot: (chars: number) => `${chars} chars · HOT`,
  editorTrailCold: (chars: number) => `${chars} chars · COLD >1500`,
  editorProtectedLock: "🔒 protected (allowUserAmended)",
  editorSchedulingCaution: "⚠ Modify this section with caution",
  editorFooterHint: "Cold >1500 · Protected §5 · Caution §6",
};
