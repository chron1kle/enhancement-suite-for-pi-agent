import type { BranchMemoryMessages } from "./types.ts";

/** Chinese non-protocol display / guidance copy for branch-memory. */
export const zh: BranchMemoryMessages = {
  offlineSummaryHeader: "[Offline Memory Summary Request]",
  offlineSummaryGuidance: (interactionId: string, userIntent: string) =>
    `在回复的最末尾，追加一段 120-300 字的上一轮交互简明概括（${interactionId}；意图="${userIntent}"），并用精确的 XML 标签包裹（展示时隐藏，持久化前剥离）：`,
  offlineSummaryTagBody: "120~300字简明概括上一轮意图、关键改动/文件、核心发现与结论",
  editorTrailHot: (chars: number) => `${chars} 字 · HOT`,
  editorTrailCold: (chars: number) => `${chars} 字 · COLD >1500`,
  editorProtectedLock: "🔒 已保护 (allowUserAmended)",
  editorSchedulingCaution: "⚠ 谨慎修改该分区",
  editorFooterHint: "冷 >1500 · 保护 §5 · 慎改 §6",
};
