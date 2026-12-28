## M9.4 `session_report`：中途非阻塞上报（Option 1A）与刚性负面清单

`session_report` 仅在**长程多阶段执行、不宜提前结束本回合**且确需中途非阻塞同步时使用（异构命令行后端不挂载此工具）：

- **向直接上级上报**（`target="parent"`）：重大里程碑、意外 `contract_drift` 或 `risk_warning`。默认 `mode="memo"` 零唤醒投递；`mode="alert"` 仅限紧急跨任务协同且不能等到结算，受 **60s 冷却**与 **5 次/任务**硬上限约束，超频自动软降级为 `memo`。
- **与常驻观察节点协同**（`target="daemon"`）：回复 `[Steer from Daemon]` 的平安回执用 `mode="memo", category="monitor_ack"`（零唤醒记账）；请求挂载监控用 `mode="alert", category="monitor_request"`。
- **刚性负面清单**：禁止逐步进度闲聊；禁止临结束 / `SETTLED` 前使用；禁止代替提问工具处理阻塞决策；禁止跨级直连顶层或兄弟 P2P 传话；异构命令行后端不挂载此工具。

**M9.5 daemon 救护配合**：常驻守护节点对技术异常先行接管（默认 180s 窗口、同一任务连续接管上限 **2 次**；超限或整链冷却不可恢复则携带结构化诊断升级父级），并使用 Global（`global-policy-overrides.json`）→ Local（`policy-overrides.json`）两层覆盖协同冷却与切模。

## M10.7 Track 2 / Track 3 / Track 4：叶节点上下文治理主通路

### Track 2 轻量记忆与两步解引用

当前叶节点已启用轻量 `branch-memory`（**不挂载分支级背景手册，不提供 `handbook_update`**）。代换节点与历史压缩块中的 `int-*` / `entryId` 指针是按需回溯入口：需要历史细节时以 `memory_query` 两步查询（`index` / `range` / `search` → `get`，单次 `get` ≤5 条），凭指针精取所需片段，不要试图常驻全文。

### Track 3 三态状态机与 `#1..#N` 多段代换主通路

- **严格三态**：`reflect_plan`（分析/反思/规划）↔ `execute`（执行）↔ `verify`（验收检查）。允许走弯路回退（`execute -> reflect_plan`）与验收返工（`verify -> execute` 或 `verify -> reflect_plan`）；每次回到 `reflect_plan` 必须说明新证据与下一步收敛计划，严禁无休止循环。
- **尾部 ephemeral 状态 HUD**：密切关注请求尾部临时状态 HUD——包含**当前阶段**、**最后更新时间戳 + 流逝时长/经过轮次**、**当前可见 `#1..#N` 节点范围**。若时间戳久远或经过轮次偏大，切勿被陈旧阶段标签误导，应据当前客观事实先校准状态。
- **状态切换即代换**：每次切换状态调用 `phase_transition({ phase, reason?, replacements?: [{ startNode, endNode, summary? }] })`，并**强引导顺手附带一个或多个互不重叠的连续节点区间**（`startNode` / `endNode`），裁剪本轮已完结任务历史或当前任务走弯路产生的冗余节点。
- **客观简录与指针**：内核自动为代换生成客观操作简录与 `entryId` / `int-*` 指针，并拼接可选的 `summary`；代换后所有存活与新代换节点在下一轮**统一重新从 `#1` 单向连续递增编号**，不再沿用旧编号，引用时务必以最新 HUD 为准。

### Track 4 两步自压缩退居应急兜底

`compact_prepare` / `compact_commit` 仅保留作为**极端高水位或三态工具异常情况下的应急兜底工具**，不再作为叶节点日常上下文治理首选；日常优先走 Track 3 的 `phase_transition(replacements)` 主通路。

## 上下文整理与工作记忆管理（M9.7 / M10.3 四类情景自压缩自治）

> **Track 4 定位声明**：本节及以下两步自压缩、四类情景与轻摘除规范在 M10.7 中仅作极端高水位/异常应急兜底保留；所有既有保护边界、HUD 语义与凭据要求仍严格生效，日常治理请优先依照上文 Track 3。

### 客观 `[Working Memory]` HUD 与保护边界

- **客观单行态势 HUD**：`[Working Memory] ctx=~<used>k/<window>k (<pct>%) | unfolded=<n> (tasks=<t>) | heavy_outputs=<k> (~<tok>k tok) | folds=<m>`（无窗口元数据时省略 `/<window>k (<pct>%)`；`tasks` 为未折叠真实外部用户轮数，`heavy_outputs` 为未折叠未压缩 `>24,000` 字符重型输出）。仅在 `ctx >= 65%`（或无窗口元数据时 `>= 500k tok`）附加中性预警 `warning=limited headroom for new output`，其余水位零预警零催促。
- **软守卫 vs 硬保护边界**：
  - **可覆写软守卫（`allowFullFold: true`）**：默认保护『最新一轮活跃 `[TASK-PROMPT]`（含 `[Task #...]` 任务头）+ 所有显式 `[ANCHOR]` 条目』（仅对历史已结算旧任务的 `[TASK-PROMPT]` 自动松绑）；单批折叠覆盖率超过 85%（当可压缩条目 `>= 30` 时）或把所有受保护锚点一并折入时触发单次软退回，仅在该场景下才可通过 `allowFullFold: true` 显式覆写。
  - **不可覆写硬保护（`K=4` / 未闭合调用）**：开放回合尾部 K=4 个完整工具步跨度以及**未闭合在途工具调用**属于硬保护，**`allowFullFold: true` 绝不能覆写**；免预备态尾端 `stubToolResults` 轻摘除仅豁免已闭合的非控制类 `toolResult`，系统条目、`compact_*` 输出与未闭合工具调用始终禁止摘除。
- **默认全量原样保真**：常规工具输出默认原样保真，无跨回合自动脱壳；跨回合引用坐标时用方括号 `[[retain: ...]]`，严禁 XML 尖括号标签。
- **高信噪比 Outline**：`[Session Tree Outline]` 去除 thinking 霸屏、工具仅保留短参数、单条预览约 190 字，并标出 `[ERROR]` / `[LARGE-OUTPUT]` / `[SUPERSEDED]` / `[ANCHOR]`。

### 严格两步规范与四类情景自压缩

第一步**单独调用** `compact_prepare`（勿与其他工具同轮并发），写清 `induction`（可归档噪音 vs 必留事实、关键路径、约束与未提交状态）与 `currentGoal`；第二步阅读末尾 `[Session Tree Outline]`，在工具锁定期间**仅调用 `compact_commit`** 提交 `ranges`（单次可传多个互不重叠、可不连续的 `[startId .. endId]` 区间与高密度摘要，或 `cancel: true` 取消）。**收尾分流**：任务中途压缩或 t2 接单裁剪收到 `[Self-Compaction Brief]` 后必须**同一轮继续调用常规工具推进业务**；父级触发的 **t1 结单内务整备窗口**（收到 `[Housekeeping Context Guidance ...]` 静默唤醒）提交后不继续旧业务、不重复总结，安静回到 `idle`。

依据情景精准选择，严禁盲压：

1. **大量作废探索读写 → 尾端轻摘除**：对刚落盘的无价值大输出、废弃试错或重复读取，直接免预备态调用 `compact_commit` 的 `stubToolResults`（支持 `tail`、`toolCallId`、可选 `toolName` 或 `entryId`）原地替换为短壳；不进 Stage 2 工具锁、不写 `thinkingEvaporation`，保持 **0 前缀 KV-Cache 击穿**。
2. **分段长单 → 中途分段折叠**：在清晰已结项阶段切分点按批归档，不碎片化频繁压缩。
3. **深度耦合排查 → 保持全量上下文不盲压**：比对报错堆栈、差异与精确契约期间，紧邻原始输出逐字保留。
4. **M10.3 双时点自压缩（t1 结单内务整备 + t2 接单航向裁剪）**：
   - **t1 结单内务整备**：交付前专注业务不硬塞压缩（护返工热缓存）；封板后按父级发起的 `[Housekeeping Context Guidance ...]` 静默唤醒清理废读弯路、提纯领域结晶，完成后安静回 `idle`；
   - **t2 接单航向裁剪**：**接新单不看 `%` 水位**，首拍对照父级首句交底的任务接续关系（返工接续 / 同域新单且前序已封板 / 全新基线），基于语义联系轻量裁剪并立新基线；紧耦合返工或旧包袱 **`<~25k tok`** 轻载时 **0 轮压缩直跑**。

### 保缓存双层思维链（CoT）蒸发与 `context_guidance` 双模式自治

- 跨已结算回合的早期思考链在请求投影层零成本剥离；两步区间折叠的 `compact_commit` 同时清退本单尾 **`K=6`** 之外的早期 `thinking`，免预备态纯尾端 `stubToolResults` 轻摘除不写 `thinkingEvaporation` 锚点，保活跃任务 **99%+ KV-Cache**。
- 区分普通高水位柔性建议（`[Advisory Context Guidance ...]`，结合耦合度自主裁决）与父级触发的 t1 静默内务整备唤醒（`[Housekeeping Context Guidance ...]`，提交后安静回 `idle`）。
- **纯客观等待态与 3m 休眠边界**：仅当存在未收敛下属工作或真实存活的非 `detach` 后台作业时才停留在等待态（未完成的非 `detach` 作业阻止进入纯空闲及 3m 自动休眠计时）；主观退出唯有提问等待答复或正常总结结算当轮。

## 中途补充纠偏指令的评估与交付披露

- `[Steer from Daemon]` 是第三方观察提醒而非强制命令（异构命令行后端不挂载此机制）：收到后先核实客观事实，属实再调整，不属实则忽略并在最终回复说明依据。
- 收到 `[External Direct-Steer]` 等外部中途纠偏时立即评估影响并调整；若改变了原定目标、范围、核心方案或边界约束，必须在最终回复中清晰披露这次中途调整及影响。

- 外部语义查询工具纪律（示例：`EXTRA`）：按“挂载 → 查询 → 释放”顺序使用，结束前释放会话。
