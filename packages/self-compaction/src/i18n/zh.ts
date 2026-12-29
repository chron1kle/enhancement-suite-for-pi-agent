import type { SelfCompactionMessages } from "./types.ts";

/** Chinese non-protocol display / guidance copy for self-compaction. Protocol markers stay invariant. */
export const zh: SelfCompactionMessages = {
  outlineMountNotice:
    "本轮廓仅为 self-compaction Stage 2 临时挂载，不会写入磁盘。",
  outlineActiveBranch: (shown, tokens) =>
    `当前分支展示条目数：${shown} | 预估上下文 token：~${tokens} tok`,
  outlineCompressibleWindow: (start, end, count) =>
    `可压缩窗口：${start} .. ${end}（${count} 个可选条目）`,
  outlineCompressibleWindowNone: "可压缩窗口：无",
  outlineProtectedActiveTurn: (id) =>
    `受保护的活动轮起点：${id}（此条目及其后续条目严禁选择）`,
  outlineRemainingAttempts: (attempts) => `剩余提交尝试次数：${attempts}`,
  outlineStage1Induction: "Stage 1 归纳：",
  outlineCurrentGoal: "当前目标：",
  outlineEntriesHeader: "条目（旧 -> 新）：",
  outlineActionRequired: "现在需要执行的操作：",
  outlineActionItems: [
    "- 严格 Stage 2 门禁：本步骤调用 `compact_commit` 以外的任何工具都会被拦截。",
    "- 调用 `compact_commit` 并传入 `ranges: [{ startId, endId, summary, label? }, ...]`，覆盖所有互不重叠、希望折叠的历史区间。",
    "- 对于过大的 toolResult 载荷，使用 `stubToolResults: [{ entryId | tail | toolCallId, summary, label?, toolName? }]` 保留协议外壳并原地替换载荷。",
    "- 完整选择 `[atomicSpan: start..end]` 工具调用组（部分工具跨度会自动向外扩展；若扩展触及受保护条目则报错）。",
    "- 严禁选择标记为 `[PROTECTED - DO NOT SELECT]` 的条目。",
    "- 保留活动 `[ANCHOR]`（最新 `[TASK-PROMPT]`）节点；单批折叠全部受保护锚点将被软拒绝（可传 `allowFullFold: true` 覆写）。",
    "- 也可将已 `[FOLDED a..b]` 的块包含在更大的区间内，合并为新的摘要。",
    "- 或调用 `compact_commit({ cancel: true })` 中止而不修改上下文。",
  ],
  outlineHousekeepingItem:
    "- 结单内务整备：待 `compact_commit` 返回 `[Self-Compaction Brief]` 后，内务整备即完成——可安静结束本轮回到 idle 等待。请勿继续执行旧业务或重复状态汇报。",
  outlineRegularItem:
    "- `compact_commit` 返回 `[Self-Compaction Brief]` 后，请立即在同一轮继续执行原任务（不要仅汇报压缩就停下）。",
  workingMemoryWarning: "warning=新输出余量有限",
  workingMemoryHighWaterZeroHeavy:
    "note=多条中等历史累积（heavy_outputs=0）；优先=按已结子波次 archiveTasks 或按历史区间整体折叠/替换，勿仅寻找单条重型输出",
  phaseStatusHighWaterZeroHeavy:
    "note=高水位且 heavy_outputs=0（多条中等历史累积）；优先=按已结子波次 archiveTasks 或按历史区间整体替换",
  phaseBacklogPureHighHint: (ctxK) =>
    `高水位（ctx ~${ctxK}k）且 heavy_outputs=0：属多条中等历史累积而非单条超重输出；优先按已结子波次 archiveTasks 或通过 phase_transition(replacements) 按历史区间整体替换，勿仅寻找单条重型输出`,
  summarySoftStructure:
    "软结构（无硬门禁）：① file:line 或命令坐标 ② 硬事实与关键决策 ③ 已证伪路径与根因 ④ 未决项或残余风险；禁止仅写「已完成/已排查」类空泛散文。",
  archiveTasksSoftStructure:
    "四要素软结构（无硬门禁）：① artifacts（file:line 或命令坐标）② keyDecisions（硬事实与关键决策）③ 已证伪路径与根因 ④ residualRisks（未决项或残余风险）；禁止仅写「已完成/已排查」类空泛散文。",
  receiptHousekeepingFastPath:
    "- Next: 结单内务整备已完成。工具未被 Stage 2 锁定；请安静结束本轮回到 idle 等待。请勿继续执行旧业务或重复状态汇报。",
  receiptHousekeepingArmed:
    "- Next: 结单内务整备已完成。[Session Tree Outline] 已卸载且所有工具已解锁；请安静结束本轮回到 idle 等待。请勿继续执行旧业务或重复状态汇报。",
  receiptRegularContinue: (goal) =>
    `- Next: [Session Tree Outline] 已卸载且所有工具已解锁。请立即继续执行 ${goal || "当前任务"}。`,
  receiptArchiveTasksNext:
    "- Next: 结构化任务归档卡片已写入 self-context-fold（version 2、非空 ranges、非 stubOnly）。未触发 compact_prepare 或 Stage 2 锁；请在同一轮继续原任务或调用 delegate_task。下一个 idle 边界的物理 prune 将剥离已归档条目。",
  stage2ToolGateReason:
    "self-compaction Stage 2 已激活：本步骤仅允许调用 compact_commit。请先调用 compact_commit 提交所选区间（或 cancel: true），再调用其他工具。",
  statusHeader: "Self-Compaction 状态：",
  statusArmed: (armed, remaining) =>
    `- 已武装（Stage 2 待提交）：${armed ? `是（剩余尝试次数：${remaining}）` : "否"}`,
  statusActiveBatches: (count) => `- 分支上活动折叠批次：${count}`,
  statusEffectiveFolds: (count) => `- 生效折叠块：${count}`,
  statusInPlaceStubs: (count) => `- 原地工具存根：${count}`,
  statusFoldedRanges: "- 已折叠区间：",
  statusEstimatedTotalSaved: (saved, before, after) =>
    `- 预估累计节省 token：~${saved} tok（~${before} -> ~${after} tok）`,
  breakdownHeader: "- 请求体构成：",
  breakdownSourceUsage: "usage",
  breakdownSourceEst: "est.",
  breakdownCalibratedNote: (deltaTokens) => `已将 +~${deltaTokens} tok 校准并入系统与工具`,
  breakdownSegmentSystemTools: "系统与工具",
  breakdownSegmentFolded: "已折叠/已压缩",
  breakdownSegmentSelectedOrHeavy: "选区/重型载荷",
  breakdownSegmentSelected: "已选区间",
  breakdownSegmentNormalHistory: "常规历史",
  breakdownSegmentActiveTail: "活跃尾部（保护区）",
  unfoldConfirmed: (count, batchIds) =>
    `已撤销 ${count} 个 self-compaction 批次：${batchIds.join(", ")}。原始消息已在上下文投影中恢复。`,
  helpText: [
    "Self-Compaction (/self-compact)",
    "查看或撤销当前分支上记录的选择性 self-compaction 折叠。",
    "",
    "语法：/self-compact [status | unfold [last|all|<batchId>] | help]",
    "  status                      显示活动折叠批次、原地工具存根与预估节省 token",
    "  unfold [last]               撤销本分支最近一次折叠批次（默认目标：last）",
    "  unfold all                  撤销本分支全部活动折叠批次",
    "  unfold <batchId>            按 batchId 撤销指定折叠批次",
    "  help, --help, -h            显示本帮助",
    "",
    "示例：",
    "  /self-compact status        查看活动折叠与节省量",
    "  /self-compact unfold last   恢复最近折叠的区间",
    "  /self-compact unfold all    恢复本分支全部折叠区间",
    "",
    "说明：",
    "  - 模型流式输出或只读 secondary 会话中均可安全运行；unfold 仅追加 self-context-unfold 条目。",
    "  - 模型工具：compact_prepare（Stage 1）、compact_commit（ranges / tail stubs / archiveTasks 快路径）。",
    "  - Stage 2 武装期间，除 compact_commit 外的所有工具均被拦截，直至提交或取消。",
  ].join("\n"),
};
