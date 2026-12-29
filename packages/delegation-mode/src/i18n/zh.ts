/**
 * Chinese (zh) UI/prompt message dictionary for pi-delegation-mode-extension.
 * Protocol markers (`STAGE2_MARKER`, `STAGE3_MARKER`) are intentionally NOT here.
 */

export const zhMessages = {
  promptComposer: {
    unconfigured: "未配置",
    disabledMs: (ms: number) => `${ms}ms（已禁用）`,
    minutesMs: (ms: number, mins: number) => `${ms}ms（${mins}m）`,
    extraToolsEmpty: "0 个（无增量外部工具）",
    extraToolsMore: (count: number) => ` 等共 ${count} 个`,
    extraToolsCount: (count: number) => `（共 ${count} 个）`,
    cardTitle: "## 当前运行配置卡（快照冻结）",
    defaultModel: "默认模型",
    defaultThinking: "默认思考档位",
    activityProbe: "活性采样",
    probeInterval: (val: string) => `间隔 ${val}`,
    zeroActivityLimit: (val: string) => `零增量上限 ${val}`,
    agyCliExtraTools:
      "- 外部扩展工具：当前命令行沙箱仅挂载原生工具，不挂载其他后端的增量 MCP 工具。",
    primaryModel: "主力模型",
    maxThinking: "思考档位上限",
    heavySlots: "重任专席",
    heavySlotLeaf: (model: string, maxConcurrent: number, thinking: string) =>
      `\`${model}\`（并发上限 ${maxConcurrent}，默认 \`${thinking}\`）`,
    heavySlotControl: (model: string, maxConcurrent: number, thinking: string) =>
      `\`${model}\`（并发 ${maxConcurrent}，默认 \`${thinking}\`）`,
    rotationPools: "轮换池",
    rotationPoolLeaf: (id: string, models: string, maxConcurrent: number) =>
      `${id} [${models}]（合计并发上限 ${maxConcurrent}）`,
    rotationPoolControl: (id: string, models: string, maxConcurrent: number) =>
      `${id} [${models}]（合计并发 ${maxConcurrent}）`,
    fallbackChain: "回退链",
    freeTierPoolLeaf: "免费互备池",
    freeTierPoolLeafNote: "（仅当池内全部冷却、即将跨入付费链尾前挂起上报）",
    webConstraintLeaf:
      "- `-web` 约束：叶节点禁止运行 `-web` 模型，显式指定会自动归一化为配对 `-studio`。",
    errorRulesSummary: "错误规则摘要",
    extraToolsLabel: "外部扩展工具",
    capacityAndSuspend: "容量与休眠",
    maxTotalWorkersLabel: (n: number) => `在线活跃槽位上限 \`maxTotalWorkers=${n}\``,
    leafIdleSuspendLabel: (val: string) =>
      `除常驻（\`resident: true\`）外全节点纯空闲自动休眠 \`leafIdleSuspendMs=${val}\``,
    defaultBackend: "默认后端",
    orchestratorChain: "编排链（orchestrator）",
    daemonChain: "守护独立链（daemon）",
    leafPrimary: "叶节点主力",
    modelDefaultThinking: "模型默认思考档位",
    modelMaxThinking: "模型思考上限",
    overflow: "溢流",
    overflowRecommendedBackends: (backends: string) => `，推荐后端 ${backends}`,
    overflowLine: (threshold: number, models: string, backends: string) =>
      `主力活跃 > ${threshold} → ${models}${backends}`,
    leafFallbackChain: "叶节点回退链",
    freeTierPoolControl: "免费互备池（freeTierModels）",
    webToStudioPairsLabel: (hold: string) => `\`-web → -studio\` 退化配对（渐进保持 ${hold}）`,
    activeErrorRules: "生效错误规则",
    judgeLabel: "语义退化判定（Judge）",
    judgeLine: (model: string, timeoutMs: number, maxReplays: number) =>
      `模型=${model}，超时=${timeoutMs}ms，单任务最大重放=${maxReplays}`,
    judgeDisabled: "未启用",
    daemonSelfProtectLabel: "守护自保参数",
    daemonSelfProtectPart: (model: string, thinking: string, threshold: number) =>
      `自保=\`${model}\`（\`${thinking}\`，阈值 ${threshold}）`,
    daemonFreeFallbackPart: (model: string) => `daemon 免费回退=\`${model}\``,
    agyCliParamsLabel: "`agy-cli` 参数",
    agyDefaultPart: (model: string) => `默认=\`${model}\``,
    agyThinkingPart: (level: string) => `档位=\`${level}\``,
    agyProbePart: (val: string) => `探针=${val}`,
    agyZeroActivityPart: (val: string) => `零增量=${val}`,
    extraToolsAllProfiles: "外部扩展工具数量（extraToolsByProfile）",
    extraToolsThisRole: "本角色外部扩展工具",
    listSep: "、",
    clauseSep: "；",
    colon: "：",
  },
  daemonPrompt: {
    stage2HeaderSuffix: (revShort: string, count: number) =>
      `（core-axioms.json · revision ${revShort} · 共 ${count} 条）`,
    stage2Empty:
      "（Tier-1 公理库为空：按 Stage 1 三层经验纪律沉淀 observations → cases → core-axioms。）",
    noneYet: "（暂无）",
    stage3HeaderSuffix: (revShort: string, count: number) =>
      `（cases.json · revision ${revShort} · 共 ${count} 条）`,
    stage3Note:
      '以下仅为无处方线索；引用 [C<n>] 发 advisory_steer 前必须先 daemon_meta_memory(action="getCase", id="C<n>") 核实 antiTrigger 与规避动作。',
    stage3Empty: "（暂无 Tier-2 病例）",
    advisoryGuardReason: (id: string) =>
      `反断章取义守卫：advisory_steer 引用了 [${id}] 但当前 daemon 进程尚未读取该 Tier-2 病例的 antiTrigger 与规避动作。` +
      `请先调用 daemon_meta_memory(action="getCase", id="${id}") 核实后再发（本次为首次软拒绝，重试或读取后即放行）。`,
  },
  metaMemory: {
    playbookTitle: "# Daemon Playbook（常驻守护实战手册）",
    playbookAutoRenderedNote: (axiomsFile: string, revShort: string, count: number) =>
      `> 本文件由 Tier-1 公理库 \`${axiomsFile}\` 自动渲染镜像（revision ${revShort}，共 ${count} 条），每次 Tier-1 写入后原子重渲染，禁止手改。`,
    playbookSandboxNote:
      "> 只能经由 `daemon_meta_memory` 工具在 daemon 沙箱内读写；新经验先沉淀 Tier-3 `observations.jsonl`，再提炼 Tier-2 `cases.json`，满足门槛后才晋升 Tier-1。",
    domainLabel: "领域",
    triggerLabel: "触发条件",
    antiTriggerLabel: "反触发边界（antiTrigger）",
    symptomLabel: "真实症状",
    rootCauseLabel: "根因",
    remediationLabel: "规避动作",
    remediationEmpty: "  （暂无）",
    statsLabel: "命中统计",
    maintenanceHeading: "## 维护约定",
    maintenanceRule1:
      "- Tier-1 公理必须带非空 `antiTrigger` 反触发边界，渲染总长度硬上限 12_000 字符；超限须先合并/精炼/降级旧公理。",
    maintenanceRule2:
      "- 自主晋升（`promoteToAxiom`）须引用满足 `verifiedSessions >= 2 && hitCount >= 3` 的 Tier-2 病例，且每会话 15 分钟最多 1 次；人类授权路径须附非空 `directSteerEvidence`。",
    maintenanceRule3:
      "- 观察到的原始事件写入 Tier-3 `observations.jsonl`（滚动上限 500 条），优化提案写入 stateDir 的 `proposals/<id>.md`，不得混入本手册。",
    colon: "：",
    axiomSyncTitle: "跨会话公理同步",
    axiomSyncVerbPromote: "晋升",
    axiomSyncVerbUpdate: "更新",
    axiomSyncVerbDemote: "降级",
    axiomSyncVerbRemove: "移除",
    axiomSyncMessage: (label: string, verb: string, action: string, revShort: string) =>
      `Tier-1 公理 ${label} 已${verb}（action=${action}，revision=${revShort}）。其他窗口将在下一轮自动同步；如已加载旧公理请以最新为准，可用 /axioms list 查看。`,
    axiomSyncLabelWithTitle: (id: string, title: string) => `${id}（${title}）`,
  },
  frontstageAxioms: {
    syncNoticeTitle: "跨会话公理同步",
    syncNoticeMessage: (prevRevShort: string, revShort: string, count: number) =>
      `Tier-1 公理库已更新（revision ${prevRevShort} → ${revShort}，当前 ${count} 条）。其他窗口请以最新公理为准；可用 /axioms list 查看。`,
    subcommandDescriptions: {
      list: "列出 Tier-1 核心公理（id / domain / title / hitCount）",
      ls: "列出 Tier-1 核心公理（list 别名）",
      show: "查看单条公理的完整内容（Trigger / Anti-Trigger / RootCause / Remediation）",
      demote: "将公理降级回 Tier-2 cases.json 并重渲染 DAEMON-PLAYBOOK.md",
      remove: "从 Tier-1 core-axioms.json 删除公理并重渲染 DAEMON-PLAYBOOK.md",
    },
    helpText: [
      "【功能简介】",
      "  /axioms — 查看与维护跨会话共享的 Tier-1 核心公理库（core-axioms.json），",
      "  变更后原子重渲染 DAEMON-PLAYBOOK.md，并经跨窗口通知同步其他窗口。",
      "",
      "【语法与子命令】",
      "  /axioms [list|ls]           列出全部 Tier-1 核心公理摘要（默认动作）",
      "  /axioms show <id>           查看单条公理完整字段（Trigger / Anti-Trigger / RootCause / Remediation）",
      "  /axioms demote <id>         将公理降级回 Tier-2 cases.json 并重渲染 DAEMON-PLAYBOOK.md",
      "  /axioms remove <id>         从 Tier-1 core-axioms.json 删除公理并重渲染 DAEMON-PLAYBOOK.md",
      "  /axioms help | --help | -h  显示本结构化使用说明",
      "",
      "【快捷键对照】",
      "  /axioms 本身无独立快捷键；控制面快捷键参考：",
      "  - ctrl+alt+o：切换主输入框与下方 Sessions Tree 焦点",
      "  - Shift+Alt+M：打开全局多会话模型调音台（内含 Alt+T 思考档位 / Alt+P Pin / Alt+R 强切）",
      "  - alt+shift+q：暂存当前草稿并拼接到下次交互（撤销用 /hold pop）",
      "",
      "【常用示例】",
      "  /axioms",
      "  /axioms list",
      "  /axioms show E1",
      "  /axioms demote E3",
      "  /axioms remove E7",
      "",
      "【状态限制与注意事项】",
      "  - 输出严格走纯 TUI 只读通知，消耗 0 LLM tokens，不触发模型回合、不污染主会话上下文。",
      "  - demote / remove 写入前自动加跨进程文件锁并原子替换，同时触发 [跨会话公理同步] 通知。",
      "  - 请先用 /axioms show <id> 核对影响范围，再执行 demote 或 remove。",
    ].join("\n"),
    detailRemediationEmpty: "  （暂无）",
    completionHelp: "显示 /axioms 结构化使用说明（亦支持 --help / -h）",
    completionHelpAlias: "显示 /axioms 结构化使用说明（同 help）",
    listEmpty: "/axioms：Tier-1 公理库为空（core-axioms.json 尚无公理）。",
    listHeader: (revShort: string, count: number) =>
      `/axioms list · revision ${revShort} · 共 ${count} 条`,
    showUsage: "用法：/axioms show <id>（例：/axioms show E1）",
    showNotFound: (id: string) => `/axioms show：未找到公理 ${id}。可用 /axioms list 查看现有公理。`,
    demoteUsage: "用法：/axioms demote <id>（降级回 Tier-2 cases.json）",
    demoteDone: (id: string, caseLine: string, revShort: string) =>
      `/axioms demote：公理 ${id} 已降级回 Tier-2 病例 ${caseLine}（revision ${revShort}）`,
    removeUsage: "用法：/axioms remove <id>（从 core-axioms.json 删除）",
    removeDone: (id: string, revShort: string) =>
      `/axioms remove：公理 ${id} 已从 core-axioms.json 删除（revision ${revShort}）`,
    unknownSubcommand: (subcommand: string) =>
      `/axioms：未知子命令 ${subcommand}（可用：list | show <id> | demote <id> | remove <id> | help）`,
    executionFailed: (err: string) => `/axioms 执行失败：${err}`,
    commandDescription:
      "查看/维护跨会话 Tier-1 公理库（/axioms [list|show|demote|remove|help]；0 LLM tokens 纯 TUI 通知）",
  },
};

export type DelegationMessages = typeof zhMessages;
