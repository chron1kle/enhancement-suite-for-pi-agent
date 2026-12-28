# Daemon Playbook（常驻守护实战手册）

> 本文件由 Tier-1 公理库 `core-axioms.json` 自动渲染镜像（revision 69a380d2456b，共 7 条），每次 Tier-1 写入后原子重渲染，禁止手改。
> 只能经由 `daemon_meta_memory` 工具在 daemon 沙箱内读写；新经验先沉淀 Tier-3 `observations.jsonl`，再提炼 Tier-2 `cases.json`，满足门槛后才晋升 Tier-1。

---

## E1 — example-provider 网关：工具参数内的三反引号围栏会提前闭合 [Arg]

- **领域**：gateway
- **触发条件**：通过 example-provider 网关（尤其 *-routed 系列）调用工具时，在工具参数字符串里嵌入 Markdown 三反引号代码围栏（``` ... ```）。
- **反触发边界（antiTrigger）**：非受影响协议通道（如 agy-cli 或不将三反引号作为参数边界的 provider）；或工具参数文本中不含连续三个反引号围栏。
- **真实症状**：网关侧把参数文本里的三反引号当作工具调用块结束符，提前闭合 [Arg] 段，随后抛 HTTP 500，错误信息形如「tool call block incomplete / 调用块不完整」。模型侧看起来只是「参数里带了段代码」，实际整次工具调用在网关层就被截断，业务侧收到的是 500 而非正常工具结果。
- **根因**：网关的工具调用协议用三反引号作为参数块边界标记；参数值内部再出现同样的分隔符会造成协议级歧义，属于网关实现约束，不是模型能力问题。
- **规避动作**：
  1. 工具参数中的示例代码/脚本一律改用纯文本缩进或单反引号包裹，禁止出现连续三个反引号。
  2. 需要传递多行文本时，用缩进 + 普通换行，不要套 ``` 围栏。
  3. 收到该 500 后不要盲目重试同一份参数：先扫描参数里是否含 ```，改写成纯文本缩进再重发。
  4. daemon 观察到某节点反复出现该 500 时，通过 advisory_steer 以 [Steer from Daemon] 提醒对应角色「检查工具参数里的三反引号围栏」，但不强制对方执行。
- **命中统计**：hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E2 — light-slot：中间步骤先输出前置预告文本会触发提前 EOS

- **领域**：model-behavior
- **触发条件**：使用 example-provider/light-slot 作为执行模型，在多步工具链的中途步骤里，模型先输出自然语言预告（例如「我先查一下……」「接下来我……」），再发起工具调用。
- **反触发边界（antiTrigger）**：非 light-slot 的模型；或本轮是准备结束整轮的最终答复轮（已无计划后续工具调用）。
- **真实症状**：预告文本输出后模型提前产生 EOS（end-of-sequence），漏发原本计划的后续工具调用，会话被通信桥判定为 SETTLED（提前结算），任务停在半途，用户看到一段「预告」但没有实际结果。
- **根因**：example-provider/light-slot 的解码/停止策略对「中间步骤出现完整句子后紧跟的工具调用」敏感：前置文本容易被当作该轮最终回答，从而提前收尾。这是该模型的输出节奏特性，不是任务失败。
- **规避动作**：
  1. 中间步骤一律零文本直发工具调用：先调用工具，拿到结果后再决定是否输出总结文字。
  2. 只有当准备真正结束整轮时，才输出人类可读的最终答复。
  3. daemon 的 L0 软拒绝检测（HTTP 200 + 0 tool_calls + output_tokens ≤ 阈值）正是为这一类「提前 SETTLED 的空转轮」兜底：命中后扣留结算、借道下一健康模型并挂 300_000ms 探回 timer。
  4. 若在 worker.md 约束下无法直发工具调用，应把预告压缩到工具调用之后，不要在工具调用前输出整句。
- **命中统计**：hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E3 — 长程 pi-rpc 施工叶节点上下文越过 300k~400k：分段自压缩提醒

- **领域**：context
- **触发条件**：叶节点以 pi-rpc 后端执行长程施工，上下文占用越过 300k~400k 高水位（L1 巡检阈值 DEFAULT_CONTEXT_HIGH_WATER，默认 350_000，可由 daemon_l0_control 的 TTL 覆盖配置）。
- **反触发边界（antiTrigger）**：agy-cli 单发 CLI 节点；daemon 自身上下文；或叶节点上下文低于 300k。
- **真实症状**：上下文逼近窗口上限后，节点开始丢失早期决策与接口清单，出现重复读取同一文件、反复确认已定方案、验证目标漂移；继续硬撑极易在收尾阶段因上下文截断而产出不完整结论。
- **根因**：长会话的工具输出与历史对话持续累积，线性增长的上下文并未按阶段折叠；到高水位时关键事实已淹没在噪声里，模型无法可靠检索早期约束。
- **规避动作**：
  1. daemon L1 巡检在事件携带的 contextTokens 达到高水位时命中 context_high_water，严格只向父节点（或 rootActor，绝不越级直催叶节点）经 advisory_steer 以 [Steer from Daemon] 发提醒（非命令），由父节点按需核查骨架并决定是否下发 context_guidance 柔性建议或结单封板后触发 t1 内务整备。
  2. 收到提醒后按严格两步自压缩：第一步单独调用 compact_prepare 陈述本阶段折叠意图；第二步仅调用 compact_commit，在 [startId..endId] 中传入多个互不重叠、可不连续的区间，把试错日志与大段命令输出折叠成高密度摘要，同时精确跳过并原文保留核心清单、接口契约、关键决策答复与待核对的精确报错。
  3. 折叠后在同一轮立即继续施工，不停步、不把压缩本身当作交付；压缩简报视为前置整理步骤已完成（t1 结单内务整备场景除外，整备后按触发要求安静回 idle）。
  4. 仅折叠已结项阶段，避免每两三步碎片化压缩；保留锚点原文以维持缓存命中与推理连贯性。
- **命中统计**：hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E4 — 叶节点双首选调度演进：fast-alt 连通性已实测

- **领域**：scheduling
- **触发条件**：叶节点 worker / read-only（pi-rpc）调度策略由旧「三首选 3:3:2」演进为「双首选 ≈1:1 + 三路备选」，需要确认新增首选 example-provider/fast-alt 是否真实可用。
- **反触发边界（antiTrigger）**：orchestrator / daemon 等非叶节点 profile 的模型链；或存量 pi-rpc 会话的故障抢救热切模（存量节点抢救走 worker_model 原地热切，不重新选型）。
- **真实症状**：（验证型经验）models.json 中确实存在 example-provider/fast-alt（contextWindow = 1_000_000、maxTokens = 65_000、reasoning = true、thinkingLevelMap 含 low / medium / high / xhigh，未声明 max），只读连通性探针 probe-readonly-fast 已验证可正常响应并完成工具调用。
- **根因**：旧三首选口径已过期，需要以实测探针证据更新为双首选 ≈1:1（施工与独立审查物理隔离）+ 三路备选。
- **规避动作**：
  1. LEAF_MODEL_CHAIN 现为 example-provider/fast-free → example-provider/fast-alt → 非免费兜底 example-provider/paid-fallback；前两位为 Primary 双首选（约 1:1 优先分配），agy-cli / example-provider/heavy-free（保留 max 思考档与免费额度耗尽挂起保护）/ example-provider/light-slot（至多 1 并发叶节点）退居 Secondary/Backup。daemon 链与 orchestrator 5 级链保持不变。
  2. daemon 观察到业务叶节点初始选型时，按新的双首选 ≈1:1 与三路备选理解，不再套用旧的 3:3:2 口径；advisory_steer 提醒据此更新。
  3. fast-alt 未声明 max 思考档：省略 thinkingLevel 时按默认 xhigh 下发；若远端 400 提示不支持，沿 max -> xhigh -> high -> ... 常规降档钩子处理。
  4. 该模型不在 FREE_QUOTA_PROTECTED_MODELS 内，额度耗尽按非 *-free 通用 120 分钟长冷却处理，不套用 fast-free / heavy-free 的 5s 原地重试 + 挂起状态机。
  5. example-provider/heavy-free（heavy-free）默认思考强度应为 max，而非 high（策略约定）；daemon 观察到 heavy-free 节点处于 :high 时，向 orchestrator 发提醒，建议其在下一次切换/续跑时对齐到 :max，不直接打断在途任务。
- **命中统计**：hitCount=2 · verifiedSessions=1 · source=seed_playbook

---

## E5 — example-provider 长程会话 ~245k 水位：HTTP 200 正常结算但输出退化为失忆寒暄

- **领域**：model-behavior
- **触发条件**：通过 example-provider 通道（如 example-cli-tier / *-routed 系列）运行的长程 pi-rpc 会话，上下文水位逼近 ~245k tokens 时。
- **反触发边界（antiTrigger）**：无隐性退化迹象的通道；agy-cli 节点；网关 HTTP 500 [Arg] 报错；或上下文低于 180k。
- **真实症状**：上游返回 HTTP 200 正常结算，但模型输出退化为失忆寒暄（如 "I am here and ready..."、"Hi! What can I help you with today?"），已丢失任务上下文，业务无实质产出。
- **根因**：长上下文 + 网关侧压缩/截断导致模型丢失会话记忆；HTTP 200 掩盖了退化，区别于 E1（网关 500 提前闭合 [Arg]）与 E2（提前 EOS 导致 SETTLED）。
- **规避动作**：
  1. daemon 在 ~200k 水位（早于 245k 退化区）即向父节点（或 rootActor，绝不越级直催叶节点）通过 advisory_steer 以 [Steer from Daemon] 发提前预警提醒，由父节点评估下发 context_guidance 柔性建议（严格两步 compact_prepare → compact_commit 多段不连续区间）或结单后 t1 内务整备，不等到 L1 默认高水位。
  2. 若已退化，由上级保留会话原地用 worker_model(action="set") 热切到 example-provider 链（fast-free → paid-fallback）继续压缩恢复，严禁直接 discard 跨后端重建。
  3. DEFAULT_CONTEXT_HIGH_WATER = 350_000 保持不变；本条 ~200k 仅作为更早的实战预警阈值写入手册，不改动 L1 代码常量。
- **命中统计**：hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E6 — 报错中断恢复原则：EOF 属瞬态断流非额度耗尽，采用冷却重试循环而非直接 fallback

- **领域**：recovery
- **触发条件**：业务节点（worker / read-only / orchestrator）或 daemon 在执行过程中遭遇报错中断（如 UPSTREAM_5XX、read upstream stream: unexpected EOF、瞬态网络断流、超时或单次请求异常），需要决定恢复策略时；特别是把 EOF 误判为额度耗尽而直接触发 fallback 的场景。
- **反触发边界（antiTrigger）**：1. E1 已识别的网关 HTTP 500 [Arg] 提前闭合报错（工具参数含 ``` 三反引号）：不可原样盲目重试同一参数，须先改写三反引号后再重发；2. 明确属于 QUOTA_EXHAUSTED（免费额度耗尽触发 *-free 挂起保护 [QUOTA_EXHAUSTED_HALTED]）且 1 次 5s 原地重试已确认耗尽时，不得无限重试（注意 `read upstream stream: unexpected EOF` 不属于此类）；3. agy-cli 节点（豁免直发与自主介入）；4. 明确 HTTP 400 参数/思考档位不兼容（由降档钩子处理）或 E5 已确认的 ~245k 退化失忆场景；5. 冷却重试循环已达上限（连续多轮冷却后重试仍 EOF）或已确认目标模型不可用/长冷却无法恢复时，允许按模型链兜底。
- **真实症状**：业务节点遭遇 `read upstream stream: unexpected EOF`（或单次瞬态 UPSTREAM_5XX 断流）时，若把 EOF 当作额度耗尽并直接沿模型链 fallback（如从 example-provider/fast-free 或 heavy-free 直切付费 example-provider/paid-fallback），会同时触发两个免费模型各约 8 分钟冷却、非必要的付费降级与任务中断（实测 受测会话的两款免费模型均进入 8m 冷却并直接 fallback 到 paid-fallback:high）。
- **根因**：`read upstream stream: unexpected EOF` 是上游流式传输偶发断流（UPSTREAM_5XX 类瞬态故障），与 *-free 额度耗尽（QUOTA_EXHAUSTED / [QUOTA_EXHAUSTED_HALTED]）是完全不同的错误类别；把 EOF 归入额度耗尽会错误激活『扣留结算 + 直接借道/切模 fallback』分支，把偶发传输抖动放大为策略级降级与不必要付费消耗。
- **规避动作**：
  1. 错误分类先行：`read upstream stream: unexpected EOF`（含 UPSTREAM_5XX 瞬态断流）一律判定为临时流中断，绝不按 QUOTA_EXHAUSTED / [QUOTA_EXHAUSTED_HALTED] 处理，不得据此直接触发模型链 fallback。
  2. 采用冷却重试循环：命中 EOF 后对当前模型施加短冷却（沿用当前策略冷却时长），冷却到期后原地重试同一模型（同一会话、不 discard、不切模）；若再次 EOF，重复「冷却 → 原地重试」循环，达到预设循环上限（建议 3 轮）或成功为止；每轮保留会话上下文与推理节奏。
  3. 仅当冷却重试循环耗尽仍持续 EOF，或出现真实 QUOTA_EXHAUSTED / HTTP 400 能力不兼容 / E1 [Arg] 500 / E5 退化失忆 / 节点不可用长冷却时，才按对应 profile 模型链 fallback 或原地热切，并避免直接切至付费兜底模型。
  4. daemon 观察到 EOF 触发直接 fallback 时，按 E6 向父编排者发 [Steer from Daemon] 独立提醒（非命令）：按冷却重试循环保留当前模型，不把 EOF 当作额度耗尽；不直接打断在途任务。
  5. 若因误判曾临时切走首选免费模型且目标模型恢复可用，应在稳定后及时恢复回首选模型（如 example-provider/heavy-free:max、fast-free 显式 :high）。
- **命中统计**：hitCount=0 · verifiedSessions=0 · source=human_authorized

---

## E7 — example-provider/fast-free：仅支持 thinkingLevel=high，默认 xhigh 与降档链跳过 high 触发 400

- **领域**：model-config
- **触发条件**：通过 pi-rpc / L0 借道 / worker_model 调度 example-provider/fast-free（含 daemon 自身兜底链）时，按默认 xhigh 下发 thinkingLevel，或 HTTP 400 降档钩子沿 xhigh → medium → low → minimal 逐级下探。
- **反触发边界（antiTrigger）**：非 example-provider/fast-free 模型（如 example-provider/heavy-free 默认 max、example-provider/fast-alt 默认 xhigh、example-provider/paid-fallback 等）；或已显式以 thinkingLevel=high 下发；或非 400 的瞬态流中断（走 E6 原地重试原则）。
- **真实症状**：上游返回 HTTP 400 invalid_request_error：level \"xhigh\" not supported, valid levels: high 或 level \"minimal\" not supported, valid levels: high；降档链从 xhigh 一路退到 medium/low/minimal 却跳过 high，每档都被同一 400 拒绝，最终抛出错误中断任务。典型表现为默认档位与低档位均被远端 400 拒绝。
- **根因**：worker_model list 显示 models.json 中 fast-free 的 thinkingLevelMap 声明了 low/medium/high/xhigh，且默认按 xhigh 下发；但上游真实能力仅允许 high。通用 HTTP 400 降档钩子按既有梯度向下递减且未包含 high，导致所有候选档位均非法。
- **规避动作**：
  1. 1. 将 example-provider/fast-free 的默认 thinkingLevel 固定为 high（策略约定）；模型配置与思考强度脚本中为该模型声明唯一合法档位 ["high"]，不再沿用通用 low/medium/high/xhigh 映射。 2. HTTP 400 降档钩子对 fast-free 特判：遇到 level "..." not supported, valid levels: high 时直接改用 high 重试一次，禁止按 xhigh → medium → low → minimal 逐级下探；若 high 仍 400 则按故障升级，不再做无意义降档。 3. daemon 观察到 fast-free 节点处于 :xhigh / :medium / :low / :minimal 时，向 orchestrator 发 [Steer from Daemon] 提醒在下一次切换/续跑时对齐到 :high，不直接打断在途任务；daemon 自身兜底切到 fast-free 时须显式指定 thinkingLevel=high。 4. 区分同族默认档位：example-provider/heavy-free 为 max（见 E4），example-provider/fast-alt 为 xhigh，不得混用同一默认值。
- **命中统计**：hitCount=0 · verifiedSessions=0 · source=human_authorized

---

## 维护约定

- Tier-1 公理必须带非空 `antiTrigger` 反触发边界，渲染总长度硬上限 12_000 字符；超限须先合并/精炼/降级旧公理。
- 自主晋升（`promoteToAxiom`）须引用满足 `verifiedSessions >= 2 && hitCount >= 3` 的 Tier-2 病例，且每会话 15 分钟最多 1 次；人类授权路径须附非空 `directSteerEvidence`。
- 观察到的原始事件写入 Tier-3 `observations.jsonl`（滚动上限 500 条），优化提案写入 stateDir 的 `proposals/<id>.md`，不得混入本手册。
