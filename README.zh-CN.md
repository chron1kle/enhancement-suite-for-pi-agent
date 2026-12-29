# Enhancement Suite for Pi Agent

**Pi Agent 增强套件** — 多 Agent 协同、跨分支记忆、手术刀级上下文压缩与守护自愈

[English](./README.md) | **简体中文**

![version v0.10.3](https://img.shields.io/badge/version-v0.10.3-blue)
![MIT License](https://img.shields.io/badge/license-MIT-green)
![Pi 1.10+](https://img.shields.io/badge/Pi-1.10%2B-orange)

**单个 Agent、单个上下文窗口、单个模型——真实项目就是在这里卡住的。** Enhancement Suite for Pi Agent 把 Pi 变成一棵协同作战的 Agent 树：跨分支记忆、手术刀级上下文压缩，以及在你忙碌时自动排障自愈的后台守护。

![Enhancement Suite for Pi Agent — 委派协同树](docs/assets/hero-delegation-tree.svg)

**本页导航：** [30 秒极速上手](#30-秒极速上手) · [亮点 1](#亮点-1-树状多-agent-协同与实时控制面) · [亮点 2](#亮点-2-跨分支自动化记忆与人机共治-branch-handbook) · [亮点 3](#亮点-3-手术刀级可选区间压缩与-agent-自压缩) · [亮点 4](#亮点-4-守护自愈与安全停机护栏) · [上手前 5 分钟](#上手前-5-分钟) · [进阶安装](#进阶安装) · [命令与快捷键速查](#命令与快捷键速查)

## 30 秒极速上手

1. 从 [GitHub Release v0.10.3](https://github.com/chron1kle/enhancement-suite-for-pi-agent/releases/tag/v0.10.3) 下载对应语言的预构建包：
   - **英文（`en`）**：`enhancement-suite-for-pi-agent-v0.10.3-bundle-en.zip` 或 `enhancement-suite-for-pi-agent-v0.10.3-bundle-en.tar.gz`
   - **简体中文（`zh`）**：`enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.zip` 或 `enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.tar.gz`
2. 解压后，在 Pi 的 `settings.json` 中单目录一键注册解压得到的 `bundle` 目录：

```json
{
  "packages": [
    "/path/to/enhancement-suite-for-pi-agent/bundle"
  ]
}
```

3. 重启 Pi，输入 `/delegation on` 即可在当前分支开启委派模式。

## 四大核心亮点

每章统一采用同一结构：**痛点 → 解决方案 → 真实微型案例 → 对应图示**。

### 亮点 1: 树状多 Agent 协同与实时控制面

**痛点。** 跨 20 个文件重构再叠加独立代码审查，单个 Agent 既写又审有天然盲区；一旦模型遇到 429 限流或中途卡顿，整个会话只能干等。

**解决方案。** 委派模式把 Worker 编排成一棵实时树（编排者、执行者、只读审查者），并配备实时控制面。混音台浮层一眼看清每个会话，可切换思考档位、Pin 住可信模型、对活跃流强切恢复，同时不丢草稿与任务状态。主会话空闲时，还能暂存多条后续指令，在下次发送时自动前置。

**真实微型案例。** 跨 20 文件重构交给 Worker，同时让只读 Agent 用另一模型做独立代码审查。运行中遇到 429 限流或卡顿：按 `Shift+Alt+M` 打开混音台，用 `Alt+T` 切换思考档位，用 `Alt+P` 固定模型，用 `Alt+R` 强切并恢复活跃流。主会话空闲时按 `Alt+Shift+Q`（或运行 `/hold`）暂存多条后续指令，下次发送时自动前置。

![Model Mixer 混音台](docs/assets/model-mixer-overlay.svg)

### 亮点 2: 跨分支自动化记忆与人机共治 Branch Handbook

**痛点。** 隔天续做或切换到新的 Git 分支，项目规范和既有决策又要从头讲一遍；压缩、分叉、回退还会把旧决策清掉。

**解决方案。** 分支级离线交互记忆与随分支存活的 `[Branch Handbook]` 活体手册一起同行。手册分为六个分区：热区常驻上下文，冷区自动折叠。第 2 分区为 `Active Decisions`，第 6 分区为常热的 `Scheduling Policy`（允许 Agent 谨慎修改，可用 `/delegation schedule-policy` 或混音台编辑）。`Amended by user` 条目受物理门闩保护，Agent 严禁私改。需要历史细节时，用 `memory_query` 两步精准回溯，而不是把整段历史重新塞回提示词。

**真实微型案例。** 次日切到 feature 分支，项目规范已经在手册里，无需重复叮嘱。运行 `/handbook` 直接查看和编辑六分区手册：把日常要点留在热区，让探索轨迹自动折叠进冷区。用 `/delegation schedule-policy` 编辑单个 Worker 或默认调度策略，用混音台 `Alt+O` Fallback 排序调整 Worker 的回退链顺序（持久化并在重载后水合）。在 Agent Tree 中按 `Alt+H` 折叠隐藏离线会话，再按一次展开。需要旧决策细节时，用 `memory_query` 两步（index / range / search → get）精准取回所需片段。

![Branch Handbook 与记忆流](docs/assets/handbook-memory-flow.svg)

### 亮点 3: 手术刀级可选区间压缩与 Agent 自压缩

**痛点。** 30 轮排障弯路把上下文撑到 180k；一刀切压缩会抹掉活跃工作集，还会击穿前缀 KV-Cache。

**解决方案。** `/enhanced-tree` 支持可视化只勾选中间的试错区间折叠，完整保留活跃工作集与前缀 KV-Cache。有子 Agent 在途时，物理裁剪会记录为伪压缩并进入 `Pending prune`，等所有 Worker 与主会话空闲后再延迟收敛，绝不破坏上下文边界。后台角色还内置自主分级压缩与三态上下文治理（`reflect_plan` / `execute` / `verify`）。

**真实微型案例。** 30 轮排障后上下文达到 180k，打开 `/enhanced-tree` 只勾选中间试错段折叠：当前任务状态、最新工具输出与 KV-Cache 前缀保持完整。若子 Agent 仍在运行，自动进入 `Pending prune`，待全部空闲后自动收敛。后台 daemon 与 orchestrator 角色自带分级自压缩和三态治理，无需人工盯守。

![可选区间压缩](docs/assets/selective-compaction.svg)

### 亮点 4: 守护自愈与安全停机护栏

**痛点。** 长时间无人值守会遇到 HTTP 502、限流，以及更隐蔽的故障：HTTP 200 的纯寒暄回复——模型已经退化停工，进程却看起来一切正常。

**解决方案。** 后台 Daemon 监测 Worker 健康，识别 HTTP 502、限流与 HTTP 200 隐性寒暄退化，自动切换模型并重放该回合。需要暂停离开或排查故障时，`/freeze` 以 0 token 关闭软暂停门并冻结逻辑时钟与模型冷却计时器（`/unfreeze` 错峰恢复）。异常失控时，`/stop` 是越级制动：支持 soft 优雅收尾与 `force` 硬停机。

**真实微型案例。** 一个 Worker 遇到上游 HTTP 502，另一个返回纯“你好，有什么可以帮您？”的 HTTP 200 寒暄。Daemon 识别两者后自动切换到下一个健康模型并重放。你要离开工位：`/freeze` 冻结新回合与计时器、不烧 token；回到键盘前 `/unfreeze 2` 错峰恢复。任务失控时 `/stop force` 立即硬停机，`/stop clear` 清除停机锁存。

## 上手前 5 分钟

1. **`/delegation on`** — 在当前分支开启委派模式，让主会话作为编排者。
2. **`Ctrl+Alt+O`** — 展开并聚焦实时会话树，在子节点上按 `Enter` 进入子会话全屏视图，观察并直接交互。
3. **`/handbook`** — 打开分支活体手册，查看六分区结构，写入或修改你的项目规范。
4. **`/enhanced-tree`** — 浏览会话树，勾选中间区间体验可选区间折叠与伪压缩，不动活跃工作集。

## 进阶安装

### 从源码按语言构建

`bundle/` 是构建产物（已被 git 忽略、不提交入库）。克隆 `publish` 分支，并按语言构建单目录 bundle：

```bash
git clone -b publish https://github.com/chron1kle/enhancement-suite-for-pi-agent.git
cd enhancement-suite-for-pi-agent
npm install

# 英文（默认）
npm run build:dev -- --locale=en
npm run promote
npm run build:bundle -- --locale=en

# 简体中文
npm run build:dev -- --locale=zh
npm run promote
npm run build:bundle -- --locale=zh

# 或使用环境变量（PI_SUITE_LOCALE=en|zh）：
PI_SUITE_LOCALE=zh npm run build:dev && PI_SUITE_LOCALE=zh npm run promote && PI_SUITE_LOCALE=zh npm run build:bundle
```

构建完成后，像「30 秒极速上手」一样，把生成的 `<repo>/bundle` 目录注册到 Pi 的 `settings.json` 即可。可选检查：`npm run typecheck` 与 `npm test`。

### macOS 终端提示

在 macOS 的 VS Code 集成终端中开启 Meta/Alt 键上报，确保 `Alt+T`、`Alt+P`、`Alt+R` 与 `Alt+Shift+Q` 能送达 Pi，而不是打出特殊字符：

```json
{
  "terminal.integrated.macOptionIsMeta": true
}
```

### 最小 `profile.local.json` 配置

如需自定义委派策略使用的模型，在 profile 目录放置 `profile.local.json`，并把中性占位符替换为你自己的供应商与模型名：

```json
{
  "modelPolicy": {
    "primaryModel": "your-provider/your-model",
    "fallbackChain": [
      "your-provider/your-model",
      "your-provider/your-backup-model"
    ]
  }
}
```

### 5 个子包职责速查

| 子包 | 职责 |
|---|---|
| `intersession-bridge` | 并行运行多个 Pi Worker，提供实时会话树浮层与混音台，并在模型或 API 调用失败时自动恢复。 |
| `delegation-mode` | 管理编排策略、角色系统提示词、数据驱动模型调度与后台观察守护。 |
| `branch-memory` | 维护分支同步的离线交互记忆与活体 `HANDBOOK.md`，让决策跨分叉、回退与压缩存活。 |
| `self-compaction` | 为 Agent 提供可选区间折叠、三态工作流治理（`reflect_plan` / `execute` / `verify`）与结构化任务归档。 |
| `enhanced-tree` | 以交互式树选择器浏览长会话，执行可选区间压缩 / 伪压缩，并物理裁剪膨胀的 JSONL 会话文件。 |

### 诚实的版本兼容声明

- **在 Pi `1.10.0` 上经过全量实测稳定运行。**
- **架构与协议向上兼容 Pi `1.11.0`。**

> 上游 Pi 没有 `1.10.1` 发布标签，直接从 `1.10.0` 迭代至 `1.11.0`。

## 命令与快捷键速查

<details>
<summary>完整斜杠命令列表与快捷键速查表</summary>

### 斜杠命令

| 命令 | 用途 |
|---|---|
| `/delegation help` | 管理委派模式、Worker 状态、混音台与任务控制（`on`、`off`、`status`、`bind`、`unbind`、`gc`、`model`、`freeze`、`stop` 等） |
| `/hold help` | 主会话空闲时暂存后续消息，并在下次发送时自动前置（`list`、`pop`、`clear`） |
| `/handbook help` | 打开、查看、编辑或回收分支活体 `HANDBOOK.md` |
| `/enhanced-tree help` | 打开交互式会话树导航与区间压缩工具 |
| `/enhanced-compact` | 压缩当前会话中的指定区间（`<startId> <endId> [--no-prune]`） |
| `/self-compact` | 查看或撤销自压缩折叠 |
| `/freeze help` | 以 0 token 关闭软暂停门，并冻结逻辑时钟与计时器（`on`、`off`、`toggle`、`status`、`staggerSec`） |
| `/unfreeze` | 释放软暂停门，可选错峰间隔（`/unfreeze [staggerSec]`） |
| `/stop help` | 对活跃委派 Worker 执行软停、硬停或清除停机锁存（`soft`、`force`、`clear`） |
| `/axioms` | 查看当前编排公理与策略规则 |

### 快捷键

| 快捷键 | 动作 |
|---|---|
| `Ctrl+Alt+O` | 打开/展开实时委派与会话树浮层；切换树/编辑器焦点（在子节点上按 `Enter` 进入全屏视图） |
| `Shift+Alt+M` | 打开交互式混音台浮层 |
| `Alt+H` | 在 Sessions Tree 中折叠隐藏/展开全部离线会话 |
| `Alt+T` | 在混音台中切换思考档位 |
| `Alt+P` | 在混音台中切换模型 Pin |
| `Alt+R` | 在混音台中强切并恢复活跃流 |
| `Alt+Shift+Q` | 暂存草稿并在下次发送时前置（等价于 `/hold`） |
| `Ctrl+Alt+T` | 打开 Enhanced Tree 导航器 |

</details>
