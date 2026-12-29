/**
 * Chinese message dictionary for intersession-bridge.
 * Protocol markers stay invariant across locales; only natural-language
 * display text is translated.
 */

import type { Messages } from "./en.ts";

const SUBCOMMAND_HELP = {
  on: {
    desc: "开启委派模式（当前分支无历史时自动新建，有历史时支持恢复或新开纪元）。",
    syntax: "/{cmd} on [resume|renew]",
    examples: "/{cmd} on  |  /{cmd} on resume  |  /{cmd} on renew",
    notes: "仅主会话空闲态且持有写租约时可用；默认复用已有分支状态。",
  },
  renew: {
    desc: "以全新纪元重置当前分支委派状态（不复用旧纪元 Worker）。",
    syntax: "/{cmd} on renew",
    examples: "/{cmd} on renew",
    notes: "等价于 /delegation on renew；需空闲且持有写租约。",
  },
  resume: {
    desc: "恢复当前分支已有的委派状态与离线 Worker。",
    syntax: "/{cmd} on resume",
    examples: "/{cmd} on resume",
    notes: "等价于 /delegation on resume；需空闲且持有写租约。",
  },
  pause: {
    desc: "软暂停门控别名，关闭新轮次并冻结逻辑时钟。",
    syntax: "/{cmd} pause [on|off|toggle|status] [staggerSec]",
    examples: "/{cmd} pause on  |  /{cmd} pause status",
    notes: "等价于 /{cmd} freeze；变更需写租约。",
  },
  off: {
    desc: "退出委派模式并恢复前台常规工具。",
    syntax: "/{cmd} off",
    examples: "/{cmd} off",
    notes: "仅主会话空闲态且持有写租约时可用。",
  },
  status: {
    desc: "主动核验各 Worker 状态并展示当前委派模式、纪元与任务摘要。",
    syntax: "/{cmd} status [worker]",
    examples: "/{cmd} status  |  /{cmd} status worker-1",
    notes: "只读安全命令，streaming / 副窗口只读态均可随时执行。",
  },
  takeover: {
    desc: "从另一个存活进程接管当前会话文件的单写者租约。",
    syntax: "/{cmd} takeover",
    examples: "/{cmd} takeover",
    notes: "副窗口只读态恢复写权限的唯一入口；无持久化 sessionFile 时不可用。",
  },
  errors: {
    desc: "查看、测试、修改、重置或交互式编辑错误路由规则。",
    syntax: "/{cmd} errors list|test|set|reset|edit",
    examples: "/{cmd} errors list  |  /{cmd} errors edit",
    notes: "streaming 时可查询；set/reset/edit 需写租约。",
  },
  history: {
    desc: "读取指定 Worker 的在线或本地 JSONL 会话历史。",
    syntax: "/{cmd} history <worker> [limit=20 offset=0 since=... role=assistant onlyErrors includeTools]",
    examples: "/{cmd} history worker-1 limit=30 onlyErrors",
    notes: "只读安全命令，streaming / 副窗口只读态均可执行。",
  },
  expand: {
    desc: "调整编辑器下方 Sessions Tree 的展开状态与显示行数。",
    syntax: "/{cmd} expand [on|off|1..20]",
    examples: "/{cmd} expand on  |  /{cmd} expand 8",
    notes: "只读安全命令；Ctrl+Alt+O 切换树/编辑器焦点。",
  },
  bind: {
    desc: "绑定或恢复一个 Worker 运行时实例。",
    syntax: "/{cmd} bind name=<worker> cwd=<path> [backend=<id>] [profile=<id>] [session=<path>] [model=...] [thinking=...] [tools=...]",
    examples: "/{cmd} bind name=worker-1 cwd=. profile=worker",
    notes: "需已开启委派模式、空闲且持有写租约。",
  },
  unbind: {
    desc: "停止并解绑指定 Worker，默认 discard（不可逆），可选 suspend 以便后续恢复。",
    syntax: "/{cmd} unbind <worker> [discard|suspend]",
    examples: "/{cmd} unbind worker-1 suspend",
    notes: "resident 节点受保护不可 discard；需空闲且持有写租约。",
  },
  discard: {
    desc: "不可逆归档指定或全部 offline(suspended) Worker 为 offline(discarded)。",
    syntax: "/{cmd} discard <worker...|all>",
    examples: "/{cmd} discard worker-1  |  /{cmd} discard all",
    notes: "不可逆操作，resident 节点会被跳过；需空闲且持有写租约。",
  },
  model: {
    desc: "打开多会话交互式模型混音器浮层。",
    syntax: "/{cmd} model",
    examples: "/{cmd} model",
    notes: "streaming 期间可用；快捷键 Shift+Alt+M 直唤；Alt+O 切换双层 Fallback 排序（Ctrl+S/Alt+S 保存当前实例，Ctrl+Shift+S/Alt+Shift+S 二次确认后覆写整个 profile）。",
  },
  "schedule-policy": {
    desc: "打开调度策略编辑面板，管理默认模板与全部有效 orchestrator 的 Scheduling Policy 分区。",
    syntax: "/{cmd} schedule-policy",
    examples: "/{cmd} schedule-policy",
    notes: "streaming 期间可用；编辑写入需写租约。Slot 0 为持久化默认模板；Ctrl+S/Alt+S 保存当前目标，Ctrl+Shift+S/Alt+Shift+S 覆写平级（默认模板卡位为全部），Ctrl+Shift+A/Alt+Shift+A 二次确认后覆写全部有效 orchestrator。",
  },
  answer: {
    desc: "回复或取消指定 Worker 的挂起 ask_user / UI 提问。",
    syntax: "/{cmd} answer <worker> <answer> [requestId=<id>] [--cancel]",
    examples: "/{cmd} answer worker-1 yes  |  /{cmd} answer worker-1 --cancel",
    notes: "streaming 期间可用；需持有写租约。",
  },
  "direct-steer": {
    desc: "对在途未结算 Worker 下发即时纠偏指令并通知祖先节点。",
    syntax: "/{cmd} direct-steer <worker> <instruction>",
    examples: "/{cmd} direct-steer worker-1 Focus on unit tests only",
    notes: "streaming 期间可用；仅面向在途节点，需持有写租约。",
  },
  delete: {
    desc: "删除当前分支的委派状态与对应 Worker 会话文件。",
    syntax: "/{cmd} delete [--confirm]",
    examples: "/{cmd} delete --confirm",
    notes: "高危不可逆操作；需空闲且持有写租约。",
  },
  gc: {
    desc: "回收离线 Worker、终态任务及孤立会话文件。",
    syntax: "/{cmd} gc [workers...] [discarded|all] [ignore-branches] [keep-files] [keep-tasks] [preview] [force]",
    examples: "/{cmd} gc preview  |  /{cmd} gc discarded force",
    notes: "建议先加 preview 预演；需空闲且持有写租约。",
  },
  freeze: {
    desc: "关闭软暂停门控（0-token 本地阻塞新轮次并冻结逻辑时钟）。",
    syntax: "/{cmd} freeze [on|off|toggle|status] [staggerSec]",
    examples: "/{cmd} freeze on  |  /{cmd} freeze status",
    notes: "等价于独立命令 /freeze；streaming 可用，变更需写租约。",
  },
  unfreeze: {
    desc: "打开软暂停门控并按 staggerSec 错峰放行等待队列。",
    syntax: "/{cmd} unfreeze [staggerSec]",
    examples: "/{cmd} unfreeze 2.5",
    notes: "等价于 /freeze off；streaming 可用，变更需写租约。",
  },
  stop: {
    desc: "暂停活跃 Worker 而不中止任务（soft 优雅收束 / force 硬停 / clear 清标志）。",
    syntax: "/{cmd} stop [force|clear]",
    examples: "/{cmd} stop  |  /{cmd} stop force  |  /{cmd} stop clear",
    notes: "等价于独立命令 /stop；streaming 可用，变更需写租约。",
  },
} as const;

export const zh: Messages = {
  help: {
    labels: {
      help: "帮助",
      intro: "【功能简介】",
      syntax: "【语法】",
      examples: "【常用示例】",
      notes: "【状态限制与注意事项】",
      shortcuts: "【快捷键对照】",
      syntaxAndSubcommands: "【语法与子命令】",
    },
    subcommandTitle: (cmd, sub) => `/${cmd} ${sub} — 帮助`,
    delegationTitle: (cmd) => `/${cmd} — 委派控制面帮助`,
    delegationIntro:
      "管理跨会话 Worker 绑定、状态观测、暂停门控、模型混音、错误处理与垃圾回收。",
    delegationSyntaxLines: (cmd) => [
      `  /${cmd} on [resume|renew]  |  /${cmd} off  |  /${cmd} status [worker]  |  /${cmd} takeover  |  /${cmd} renew | resume | pause`,
      `  /${cmd} bind name=<w> cwd=<dir> [backend=...] [profile=...]  |  /${cmd} unbind <w> [discard|suspend]  |  /${cmd} discard <w...|all>`,
      `  /${cmd} history <w> [...]  |  /${cmd} expand [on|off|1..20]  |  /${cmd} model  |  /${cmd} schedule-policy  |  /${cmd} errors list|test|set|reset|edit|help`,
      `  /${cmd} answer <w> <text> [requestId=...] [--cancel]  |  /${cmd} direct-steer <w> <instruction>  |  /${cmd} resident restart|reset|status`,
      `  /${cmd} freeze [on|off|toggle|status] [sec]  |  /${cmd} unfreeze [sec]  |  /${cmd} stop [soft|force|clear]  |  /axioms`,
      `  /${cmd} gc [workers...] [discarded|all] [preview] [force]  |  /${cmd} delete [--confirm]`,
      `  /${cmd} help | --help | -h  |  /${cmd} <subcmd> help`,
    ],
    delegationShortcuts:
      "Ctrl+Alt+O 切换树/编辑器焦点 · Shift+Alt+M 模型混音器（Alt+T 思考档位 / Alt+P Pin / Alt+R 强切恢复 / Alt+O 双层 Fallback 排序） · Alt+H 折叠/展开离线会话 · Alt+Shift+Q 暂存草稿 (/hold)",
    delegationExamples: (cmd) =>
      `【常用示例】/${cmd} on  |  /${cmd} status  |  /${cmd} gc preview  |  /${cmd} bind help`,
    delegationNotes:
      "【状态限制与注意事项】help/status/history/expand 在 streaming 与副窗口只读态均可用；model/answer/direct-steer/errors 在 streaming 可用；其余变更操作需空闲且持有写租约（副窗口先执行 takeover）。",
    subcommands: SUBCOMMAND_HELP,
    residentSubcommand: (rName, cmd) => ({
      desc: `查看、重启或重置常驻节点 (${rName})。`,
      syntax: `/${cmd} ${rName} restart|reset|status [worker]`,
      examples: `/${cmd} ${rName} status  |  /${cmd} ${rName} restart`,
      notes: "status 为只读；restart/reset 需持有写租约。",
    }),
    freeze: [
      "/freeze — 软暂停门控帮助",
      "【功能简介】在本地 0-token 关闭/开启软暂停门控并冻结 PauseAwareTimer 逻辑时钟，避免空转或突发限流。",
      "【语法与子命令】/freeze [on|off|toggle|status|help|--help|-h] [staggerSec]",
      "【快捷键对照】无专属热键（可配合 /unfreeze 快速恢复）。",
      "【常用示例】/freeze on  |  /freeze status  |  /freeze off 2.5",
      "【状态限制与注意事项】staggerSec 范围 1..15 秒；help/status 只读安全；on/off/toggle 需持有写租约。",
    ],
    unfreeze: [
      "/unfreeze — 解除软暂停门控帮助",
      "【功能简介】/freeze off 的语义化别名，重新打开软暂停门控并按错峰间隔放行等待中的请求。",
      "【语法与子命令】/unfreeze [staggerSec|help|--help|-h]",
      "【快捷键对照】无专属热键。",
      "【常用示例】/unfreeze  |  /unfreeze 3",
      "【状态限制与注意事项】staggerSec 范围 1..15 秒；help 只读安全；执行需持有写租约。",
    ],
    stop: [
      "/stop — 优雅/强制暂停活跃 Worker 帮助",
      "【功能简介】暂停活跃 Worker 推进而不将底层任务标为终态，便于人工介入后继续 steering 或恢复。",
      "【语法与子命令】/stop [soft|force|clear|help|--help|-h]",
      "【快捷键对照】无全局热键（子视图内双段 Ctrl+C 仅中止当前查看的子 Worker）。",
      "【常用示例】/stop  |  /stop force  |  /stop clear",
      "【状态限制与注意事项】help 只读安全；soft/force/clear 需持有写租约。默认模式为 soft。",
    ],
    hold: [
      "/hold — 主会话暂存前置队列帮助",
      "【功能简介】在空闲态暂存草稿，并在下次交互式普通消息发送前自动拼接到队首（支持跨 /reload 分支恢复）。",
      "【语法与子命令】/hold [text | pop | clear | list | help | --help | -h]",
      "【快捷键对照】Alt+Shift+Q 快速暂存当前主编辑器草稿（全屏子视图或混音器打开时放行；未注册 Alt+Q 以避让系统队列退队）。",
      "【常用示例】/hold  |  /hold 先核查类型检查  |  /hold list  |  /hold pop  |  /hold clear",
      "【状态限制与注意事项】help/list 只读安全且不压入队列；入队与 pop 仅在主会话空闲态且持有写租约时可用；以 / 或 ! 开头以及非 interactive 输入不触发拼接；delegation 模式关闭时同样可用。",
    ],
  },
  commands: {
    delegationDescription: "委派控制面：/delegation on|off|status|help",
    freezeDescription: "软暂停门控（0-token 冻结逻辑时钟）：/freeze [on|off|toggle|status|help] [staggerSec]",
    unfreezeDescription: "打开软暂停门控并错峰放行（/freeze off 别名）：/unfreeze [staggerSec|help]",
    stopDescription: "暂停活跃 Worker 而不中止任务：/stop [soft|force|clear|help]",
    holdDescription: "主会话暂存前置队列（空闲态入队）：/hold [text | pop | clear | list | help]",
  },
  mixer: {
    shortcutHint:
      "Tab/Shift+Tab · Alt+T 思考 · Alt+P Pin · Alt+R 恢复 · Alt+O 排序 · Enter · Esc · Shift+Alt+M",
    tabHint: "Tab/Shift+Tab",
    filterEmpty: (total) => `Filter: (输入关键词过滤) · 共 ${total} 个模型`,
    filterActive: (query, matched, total) => `filter: ${query} · ${matched}/${total} 个模型`,
    columns: {
      pri: "PRI",
      model: "MODEL",
      thinking: "THINKING",
      state: "STATE/FLAGS",
      usage: "USAGE",
    },
    recoverOnlyPiRpc: "Alt+R 仅适用于活跃的 pi-rpc 子会话",
    pinNa: "Pin 对主会话和 agy-cli 子会话不适用",
    pinSaved: (pin) => `Pin: ${pin ? "ON" : "OFF"}（已持久化）`,
    readOnly: "当前处于副窗口只读态，请先运行 /delegation takeover。",
    fallbackTitle: "双层 Fallback 排序",
    fallbackHint:
      "Alt+O 退出 · Enter/Space 切换选中 · Ctrl+S/Alt+S 保存当前实例 · Ctrl+Shift+S/Alt+Shift+S 保存整 profile · Esc 关闭",
    fallbackUnsaved: "存在未保存修改",
    fallbackSavedWorker: (name) => `${name}: 已保存当前实例 Fallback 排序`,
    fallbackSavedProfile: (profile) => `${profile}: 已保存整个 profile 的 Fallback 链`,
    fallbackConfirmTitle: "确认覆写整个 profile 的 Fallback 链？",
    fallbackConfirmSummary:
      "该操作将替换当前 profile 下所有节点的 Fallback 链，是否继续？",
  },
  confirmModal: {
    confirm: "确定（继续）",
    cancel: "取消（返回）",
    hint: "↑/↓/Tab 切换 · Enter 确认 · Esc 取消",
  },
  tree: {
    offlineHidden: (count) => `已隐藏离线 (${count})`,
    hideHint: "Alt+H 隐藏离线",
    showHint: "Alt+H 展开离线",
  },
  schedulePolicy: {
    defaultTemplateTitle: "调度策略 — 默认模板",
    defaultTemplateTab: "默认模板",
    workerTitle: (name, profile) => `调度策略 — ${name} [${profile}]`,
    unsavedBadge: "存在未保存修改",
    unsavedHint: "存在未保存修改",
    savedHint: "已保存",
    saving: "保存中…",
    readOnly: "当前处于副窗口只读态，请先运行 /delegation takeover。",
    noTargets: "未找到有效 orchestrator",
    tabHint: "Tab/Shift+Tab 或 Alt+←/→ 切换目标 · ↑/↓/←/→ 移动 · Enter 换行 · PgUp/PgDn 翻页",
    defaultShortcutHint:
      "Ctrl+S/Alt+S 保存默认模板 · Ctrl+Shift+S/Alt+Shift+S 覆写全部有效 orchestrator · Esc 关闭",
    workerShortcutHint:
      "Ctrl+S/Alt+S 保存当前 · Ctrl+Shift+S/Alt+Shift+S 覆写同父平级 · Ctrl+Shift+A/Alt+Shift+A 覆写全部 · Esc 关闭",
    unsavedTitle: "放弃未保存修改？",
    unsavedExitSummary: "存在未保存修改，确定放弃并关闭面板吗？",
    unsavedSwitchSummary: "存在未保存修改，确定放弃并切换目标吗？",
    overwriteAllTitle: "覆写全部有效 orchestrator？",
    overwriteAllSummary:
      "将覆写全部有效 orchestrator（在线 + offline(suspended)）的 Scheduling Policy 分区，是否继续？",
    overwriteSiblingsTitle: "覆写同父平级 orchestrator？",
    overwriteSiblingsSummary:
      "将覆写同一父节点下全部有效平级 orchestrator 的 Scheduling Policy 分区，是否继续？",
    charLimitError: (got, max) => `HANDBOOK.md 超出 ${max} 字符上限（当前 ${got}）。`,
    savedDefault: (chars) => `默认模板已保存（${chars} 字符）。`,
    savedWorker: (name, chars) => `${name}: Scheduling Policy 已保存（${chars} 字符）。`,
    overwritten: (count) => `已覆写 ${count} 个 orchestrator。`,
    saveFailed: (err) => `保存失败: ${err}`,
  },
  tuiBanner: {
    slashDisabled: (rootActor) => `子会话已禁用 slash 命令；请在下方树切回 ${rootActor} 执行`,
    childUnavailable: "当前子会话不可用，请切回上级会话",
    directInputUnsupported: "当前子会话不支持直接输入",
    directInputDisabled: (reason, rootActor) => `${reason}；请切回上级/${rootActor} 处理`,
    draftCleared: "已清空当前输入草稿",
    abortedTask: (activeTarget) => `已中断 ${activeTarget} 的运行中任务`,
    abortFailed: (err) => `中断失败: ${err}`,
    noRunningTask: "当前子会话无运行中任务",
  },
  worker: {
    softStopDirective:
      "[STOP REQUESTED] 请立即优雅收束当前步骤并暂停推进：停止发起新的工具调用，保留现场状态，简明汇报已完成进度、未完成项与当前停留位置，然后安静等待后续指示（不要自行续跑或启动新任务）。",
    contextGuidance: {
      disposable: (text) => `- 可丢弃/可折叠线索：${text}`,
      retain: (text) => `- 建议保留关键信息：${text}`,
      note: (text) => `- 补充建议：${text}`,
      disclaimer: "（非强制柔性建议，充分尊重你在现场的自主裁决权）",
    },
    taskPrompt: {
      goal: (goal) => `- 任务目标：${goal}`,
      scope: (scope) => `- 范围与上下文：${scope}`,
      noScope: "未显式指定，按最小必要范围执行",
      constraints: (joined) => `- 禁止事项：${joined}`,
      noConstraints: "无",
      acceptance: (joined) => `- 验收标准：${joined}`,
      taskKind: (kind) => `- 任务边界类型：${kind}`,
      unitRationale: (rationale) => `- 不可再分理由（信息闭包 + 验收闭包）：${rationale}`,
      artifactPath: (path) => `- 产物落盘：${path}`,
      workStyle: "- 工作方式：充分理解需求后直接推进实现与验证；遇到真实歧义或破坏性操作时才停下来确认。",
      finalReply:
        "- 最终回复：用自然语言清楚给出结论、改动路径、验证命令与真实结果、潜在风险；不要输出任何协议标记或机器汇报格式。",
    },
    housekeeping: {
      intro: "本次为 t1 结单内务整备（静默整备）：按需整理上下文，不要向父级发业务汇报或重复汇报。",
      outro: "完成后请安静结束本轮回到 idle 等待态，不要继续执行旧业务动作。",
    },
    splitChallenge: {
      rejection:
        "[SPLIT_CHALLENGE] 单任务拆单质疑上限 1 轮已用尽。请遵循父层终裁，基于当前上下文直接推进，勿再发起拆单质疑。",
      notice: "⛔ [SPLIT_CHALLENGE] 单任务拆单质疑上限 1 轮已用尽，内核已直接驳回",
      parentNotice: (taskId, round) =>
        `[SPLIT_CHALLENGE] 任务 #${taskId} 的第 ${round} 轮拆单质疑已由内核驳回（单任务上限 1 轮）；请遵循终裁直接推进。`,
    },
    crashDetected: "检测到上次非正常退出，已安全挂起历史节点；输入 /delegation on 按需恢复",
  },
  workerTools: {
    freeTextSuffix: " (自由文本)",
    freeTextHint: "（可直接回复任意文本）",
    backgroundJobDone: (label, jobId, exitCode, logPath) =>
      `[后台任务完成] ${label} exit=${exitCode ?? "unknown"} log=${logPath}。如需查看输出，请使用 bg_status(jobId: "${jobId}")。`,
  },
  index: {
    askUserHint:
      "请用 worker_answer(worker, answer, requestId) 或 /delegation answer <worker> <answer> 回复；cancel 可取消提问。",
    delegationModeBlocked: (toolName) =>
      `Delegation Mode: ${toolName} 不能直接调用，请通过 delegate_task 委派给已绑定 Worker。`,
    delegationModeBlockedShell: (command) => `Delegation Mode 禁止前台 shell: ${command}`,
    delegationControlLine: (cmd) =>
      `委派控制面：/${cmd} on|off|status|takeover|errors|history|expand|bind|unbind|discard|resident|model|schedule-policy|answer|direct-steer|freeze|unfreeze|stop|gc|delete|help|/axioms`,
  },
};
