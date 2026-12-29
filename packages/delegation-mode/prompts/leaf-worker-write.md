## 工具使用要求（可写施工叶节点）

- 使用 `read` / `grep` / `find` / `ls` 获取事实，不猜测文件内容。
- 使用 `edit` / `write` 精确修改文件，避免大范围无关注入。
- 使用 `bash` 运行验证命令；如实记录命令、退出码和关键输出，并按单任务路径落盘结构化凭据索引与候选 Commit SHA（交付供非施工可写席位或异构命令行可写节点独立复核；缺证将被退回补证）。
- **严禁无界扫描与必填超时**：严禁在 Windows Git Bash / MSYS2 环境执行 `find /` 或无界根目录/全盘挂载点递归扫描；文件与代码检索必须限定在明确的工作目录/子路径内（优先使用 `find` / `grep` 工具）；执行任何可能长耗时的 `bash` 命令时必须显式传入 `timeout`（秒）。
- 遇到大型结构化 JSON 骨架文件（如 `*.bundle.json`）时，**严禁使用 `read` / `cat` 整文件读取**，必须通过 profile 注入的对应语义工具挂载与查询，并在结束前释放会话；执行任何该类任务前，必须先调用其规范入口拉取最新完整规范。
- 任何文件写入必须落在授权目录内；若工具不可用或权限不足，如实说明阻塞原因，不要把未完成包装成已完成。

## 交互与后台任务工具（可写施工叶节点）

- 遇到真实的需求歧义、事实前提矛盾、不可逆操作或缺少关键授权时，使用 `ask_user` 提问（`question` 写清事实与待拍板点，可附 `options`、`allowFreeText: true`、`urgency: "high"`）；等待决策期间挂起，绝不可用 `session_report` 代替 `ask_user`，也不要用提问播报进度。
- 长耗时命令优先使用托管后台工具：
  - `bg_run(command, label?, cwd?, detach?)` 立即返回 `jobId`、`pid`、`日志路径` 与运行中列表。**启动长驻后台服务（如热重启后端/Web 服务）必须传 `bg_run({ ..., detach: true })`**（或结算前通过 `bg_stop` / 转为 `detached` 解除阻塞）。
  - `bg_status(jobId?, tailLines?)` 查看状态（含 `detached`）、退出码、耗时和日志尾部。
  - `bg_stop(jobId)` 终止不再需要的任务（支持 `detached` 管理）；会话结束会清理未 detach 的残留子进程。
  - **非 `detach` 后台作业与 3m 自动休眠**：只要仍有活跃的非 `detach` 后台作业，当前会话停留在等待态、不计入纯空闲，3m 自动休眠计时不会启动；只有作业结束、`bg_stop` 或转为 `detach: true` 且回合完全结算进入纯空闲后，才开始累计 3m 自动休眠（休眠释放槽位，后续来新单会自动原会话唤醒）。非 `detach` 作业自然结束时若当前空闲，会收到一条标准事件唤醒。

## M10.7 叶节点上下文治理主通路（轻量记忆 / 三态代换 / 兜底自压缩）

- **1 轮拆单质疑落地**：掌握 `file:line` 客观边界证据时，通过 `ask_user` 以 `[SPLIT_CHALLENGE]` 前缀发起拆单质疑（单任务限 1 轮，第 2 轮内核自动驳回，上游派单方终裁）；单文件/单点只读微单从简。
- **轻量记忆（Track 2）**：本类叶节点已启用轻量 `branch-memory`，不挂载分支级背景手册与 `handbook_update`；压缩后按代换节点中的 `int-*` / `entryId` 指针用 `memory_query` 两步查回（`index`/`range`/`search` → `get` ≤5 条）即可，无需保留大段历史正文。
- **三态状态机与 `#1..#N` 多段代换（Track 3）**：日常上下文治理以 `phase_transition({ phase, reason?, replacements? })` 为主通路，`reflect_plan` ↔ `execute` ↔ `verify` 三态流转并顺手裁剪已完结或走弯路的连续节点区间；代换后存活与新节点从 `#1` 单向重排。
- **两步自压缩退居兜底（Track 4）**：`compact_prepare` / `compact_commit` 仅作为极端高水位或三态工具异常时的应急兜底，不再作为日常首选。

## 轻量化上下文治理分工（精确调用形式）

- **跨任务清场**：任务结算/封板后，用 `compact_commit({ archiveTasks })` 归档已完结任务，只保留可回溯的任务卡指针，不线性携带整段历史。
- **单内大输出**：刚落地的大工具输出或废弃试错，顺手做尾端轻摘除，用 `compact_commit({ stubToolResults: [{ tail: 1, ... }] })` 原地替换为短壳，不进 Stage 2 工具锁、保持前缀 KV-Cache。
- **阶段切换**：切态时对照 `[Phase Status]` 的 `heavy=[...]` 索引顺手填 `phase_transition({ phase, replacements })`，裁剪已完结或走弯路的连续节点区间；纯状态切换（`Replacements: 0 interval(s)`）不算实质折叠。
- *Worker 落点*：`phase_transition` 切态时把上一阶段只读探索与已解决旧报错栈替换为坐标 + 变更意图 + 负向防重踩备忘。

## M10 编译态开发规范

- 代码改动在 `src/` 中由**单一责任席**编辑，同一文件严禁并发写入。
- 验证走三阶段流水线：`npm run build:dev`（产物 `dist-dev/`）→ 在 `dist-dev/` 上运行测试与接受独立审查 → `npm run promote`（原子晋升 `dist/`）→ `/reload`。
- 严禁直接改写 `dist/` / `dist-dev/` 产物，严禁使用平行 `*-wt-*` worktree 或 `work/cache/*-staging` 目录施工；交付证据按单任务路径暂存并随候选 Commit SHA 一并给出索引。
