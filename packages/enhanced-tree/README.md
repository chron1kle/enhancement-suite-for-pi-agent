# pi-enhanced-tree-extension

Standalone enhanced session tree navigator for Pi Agent (`/enhanced-tree` / `Ctrl+Alt+T`).

Snapshots Pi 1.10.0's full built-in `/tree` functionality and adds **middle-range history compaction via append-only Tree Grafting**—allowing you to preserve early session premises, compress a noisy intermediate interval `[A .. B]` into a single summary node, and retain recent conversation turns untouched.

## Features

- **100% Native `/tree` Parity (Drop-in Replacement)**:
  - Branch tree visualization with active-path markers (`•`), horizontal viewport panning, and branch folding (`⊞` / `⊟`)
  - Live incremental search (`Type to search:`)
  - Filter modes: `default` (`Ctrl+D`), `no-tools` (`Ctrl+T`), `user-only` (`Ctrl+U`), `labeled-only` (`Ctrl+L`), `all` (`Ctrl+A`), and filter cycling (`Ctrl+O` / `Shift+Ctrl+O`)
  - Bookmark labels (`Shift+L`) and label timestamps (`Shift+T`)
  - Copy entry text (`Ctrl+X`)
  - Point-in-time branch navigation (`Enter` when no range is marked) with optional branch summarization
- **Middle-Range Selection & Tree Grafting**:
  - Press `Tab` (or `Shift+M`) on any active-branch node to set a range anchor (`◆`)
  - Move `↑` / `↓` to preview the range (`◆ .. ┃ .. ◆`) with live entry counts, estimated token savings, and preserved Head/Tail counts
  - **Automatic Turn & Tool-Call Boundary Snapping**: Never splits an `assistant(toolCall)` from its `toolResult` messages or strips the root `system` prompt checkpoint
  - **Non-Destructive Tree Grafting**: Forks at the parent of the selected range, writes a native `branch_summary` node (with cumulative `<read-files>` / `<modified-files>` tracking), folds intermediate state deltas (`system` prompt/tool patches, `model_change`, `thinking_level_change`, `session_info`, extension `custom` state entries, and `Head`-targeting `context_edit`s), and replays kept Tail entries with zeroed historical usage (preventing double-billed `$cost` totals and stale context-window overflow triggers)
  - The pre-compaction branch remains intact in the JSONL tree as an inactive historical side branch for instant rollback if needed (or pass `--prune` to compact and immediately prune)
- **Physical Session Tree Pruning & Subtree Deletion**:
  - Prune abandoned side branches while keeping active-path + bookmarked (`label`) branches by default (`branch`), or pass `all` (`--all-branches`) to keep only `[root .. currentLeaf]`
  - Deduplicate overwrite-style snapshots (`delegation-state`, `delegation-bg-state`) per kept branch path while protecting active unbaked `self-context-fold` boundary anchors
  - Optionally pass `flatten` (`--bake-folds`) to physically replace active `self-context-fold` intervals and control entries with compact summary messages, or `preview` (`--dry-run`) for a dry-run estimate
  - Physically delete any selected node and its descendant subtree (`Del` / `Shift+D` in TUI or `delete-subtree <entryId>` in CLI), with automatic tool-span upward alignment (`toolResult` -> `assistant(toolCall)`), root initialization protection, orphan label cleanup, and active leaf rollback
  - Multi-level `/enhanced-tree` Tab autocomplete (`src/autocomplete.ts`) supporting prefix + fuzzy matching on top-level subcommands/shortcuts and order-independent, mutually-exclusive, deduplicated completions after `prune` (`all` / `branch` / `flatten` / `preview`)
  - Writes a single rolling backup to `os.tmpdir()/pi-enhanced-tree-backups/<sessionId>.bak.jsonl`, validates full Pi v3 tree closure (no broken links, cycles, or orphan labels), atomically replaces the session `.jsonl` via `withFileMutationQueue` + same-directory temp rename, and hot-reloads via `ctx.switchSession(sessionFile)`
  - **Two-Pass Zero-Payload Skeleton Stream + Out-of-Process Worker**: Scans giant (GB-scale) session JSONL files line-by-line into minimal `EntrySkeleton` graphs without retaining `CustomEntry.data` or full message payloads, streams untouched lines verbatim by byte offset, and runs inside an isolated child process (`src/prune-cli.ts`) to prevent host V8 heap OOM

## Installation & Loading

### Quick test

```powershell
pi -e ./packages/enhanced-tree/dist/index.js
```

### User-wide registration (`~/.pi/agent/settings.json`)

Add `"<path-to-suite>/packages/enhanced-tree/dist/index.js"` to the `"extensions"` array in `~/.pi/agent/settings.json`, then run `/reload` inside Pi.

## Usage

### Interactive TUI

```text
/enhanced-tree
/enhanced-tree no-tools
/enhanced-tree help | --help | -h
/enhanced-compact help | --help | -h
```

Or press **`Ctrl+Alt+T`** while Pi is idle.

#### Hotkeys inside `/enhanced-tree`

| Key | Action |
|---|---|
| `↑` / `↓` | Move cursor |
| `←` / `→` or `PgUp` / `PgDn` | Page up / down |
| `Ctrl+←` / `Alt+←` | Fold branch or jump to previous branch segment |
| `Ctrl+→` / `Alt+→` | Unfold branch or jump to next branch segment |
| `Tab` | Set or clear range anchor (`◆`) at cursor |
| `Shift+M` | Set / move range anchor (`◆`) to cursor (or clear if already on anchor) |
| `Enter` | Navigate to node (normal mode) **or** compact selected range (range mode) |
| `Shift+C` | Compact selected range (or compact the single turn under cursor if no anchor is set; disabled while search query is active) |
| `Alt+P` / `Shift+P` | Physically prune session JSONL with live preview & confirmation (`Shift+P` disabled while search query is active) |
| `Del` / `Shift+D` | Physically delete selected node & its entire subtree with confirmation (`Shift+D` disabled while search query is active) |
| `Esc` | Clear search query → clear range anchor → close tree |
| `Shift+L` / `Shift+T` | Edit bookmark label / toggle label timestamps |
| `Ctrl+X` | Copy selected node content |
| `Ctrl+D/T/U/L/A`, `Ctrl+O` | Switch or cycle filter modes |

### Direct Pi Slash Commands

```text
/enhanced-tree compact <startEntryId> <endEntryId> [--prune] [optional custom summarization instructions]
/enhanced-tree prune [all|branch] [flatten] [preview]
/enhanced-tree prune [--all-branches] [--bake-folds] [--dry-run]
/enhanced-tree delete-subtree <entryId> [--dry-run]
/enhanced-tree prune --subtree <entryId> [--dry-run|preview]
```

Positional modifiers for `/enhanced-tree prune` can appear in any order:
- `all` (`--all-branches`): keep active branch only (drop bookmarked side branches)
- `branch` (default when omitted): keep active branch + bookmarked side branches (mutually exclusive with `all` / `--all-branches`)
- `flatten` (`--bake-folds`): bake active `self-context-fold` ranges into summary messages
- `preview` (`--dry-run`): report estimated savings without modifying the session file

Pressing `Tab` after `/enhanced-tree ` or `/enhanced-tree prune ...` provides context-aware multi-level completions that automatically hide conflicting (`all`/`branch`) and already-entered modifiers.

### Standalone Offline CLI (`src/prune-cli.ts`)

Runs directly on Node `>= 22.18` (native TypeScript type stripping, no `tsx` required) or via `npm run prune -- ...`:

```powershell
node src/prune-cli.ts prune <sessionFile> [all|branch] [flatten] [preview] [--all-branches] [--bake-folds] [--dry-run] [--leaf-id <id>] [--json]
node src/prune-cli.ts preview-modes <sessionFile> [--leaf-id <id>] [--json]
node src/prune-cli.ts delete-subtree <sessionFile> <entryId> [--dry-run] [--leaf-id <id>] [--json]
```

## Development & Verification

```powershell
cd <path-to-enhanced-tree>
npm install
npm run typecheck
npm test
```

## M10.3.4 方案 C：`pseudo-compact` 延迟物理收敛

- **活跃期门禁**：仅通过 `globalThis[Symbol.for("pi.intersession.bridge.v1")]` 弱读取在线子 Agent 活跃态（未加载 bridge 时默认无活跃节点）。存在任一非 `complete idle` 在线子 Agent 时，`/enhanced-tree prune` 与树视图 prune 动作直接拒绝；`/enhanced-compact` 入口即明确提醒并自动切入 `pseudo-compact` 模式（不立刻替换上下文、不重载 Delegation Mode）。
- **append-only 持久化与跨重启**：选中区间生成摘要后只经 `pi.appendEntry("enhanced-tree-pseudo-compact", payload)` 追加区间起止 ID / 摘要 / 时间戳；绝不重写磁盘、绝不触发 `switchSession`、活跃期不改写 `context` 投影；`session_start` 从当前分支恢复待收敛队列、树视图标记与输入框上方独立提醒行。
- **树视图标记与「只能绕开」禁选**：区间内所有节点以 SGR 9 删除线 + dim 样式渲染（0 新增鼠标 DECSET，保持 `Focusable` 可写 `focused` 契约），起止端点标注 `[pseudo-compact start]` / `[pseudo-compact end]`（单节点区间同时标示起止）；新选区落点在已有区间内、部分重叠或全覆盖包裹均拒，独立区间允许连续追加多条。
- **持续醒目提醒与草稿保护**：待收敛期间仅在输入框上方独立另起一行呈现 `Pending prune: N`（与 `delegation-active-session` / 子会话恒定身份栏各自独立占行，底栏不写入、不挤占；根视图与子会话全屏视图经 BridgeSpiRegistry 同步 `pendingCount` / `deferredByDraft`）；准备自动结算时若主输入框存在非空未发送草稿则暂缓并显式提示 `deferredByDraft`，清空/发送后经轻量轮询自动恢复；待收敛数为 0 时提醒行 0 行高消失。
- **M10.5b Hold-and-Prepend 队列联动防误冲**：仅通过同一 BridgeSpiRegistry 弱读取可选 `hasPendingHoldQueue?.()` / `getHoldQueueCount?.()` / `subscribeHoldQueueChanged?.()`（无该可选方法时优雅降级为 `false` / `0` / 无订阅，零直接跨包 import）。主会话存在暂存队列消息时同样并入 `draftBlocked`：置 `deferredByDraft = true` 并阻断 `pseudo-compact` 自动收敛，提醒行显式区分 `deferred: held/unsent draft`（同时经 `heldQueueCount` 同步给桥接状态行）；清空后经 `subscribeHoldQueueChanged` 通知或轮询自动恢复；`session_shutdown` 解绑该订阅。
- **全员 `complete idle` 自动一次性收敛**：存在待收敛记录 && 全树在线子 Agent（含常驻、排除 `offline`）全部 `complete idle` && 主会话 `idle` && 2 秒防抖（期间任一条件破缺立即取消顺延）时，single-flight 合并全部待收敛区间执行物理 `compact+prune`（不保留旁路分支、按 `DEFAULT_OVERWRITE_CUSTOM_TYPES` 保留最新 `custom:delegation-state`、清理已收敛标记条目），随后复用 `reloadRewrittenSessionSafely` 走宿主原生同文件 `switchSession`，`Pending prune` 归零并清除提醒。

## M10.6 指令适配与运行时加固

- **统一 `help` / `--help` / `-h`**：`/enhanced-tree` 与 `/enhanced-compact` 均输出结构化使用说明（功能简介、语法与子命令、快捷键对照如 `Ctrl+Alt+T`、常用示例、状态限制与注意事项），在 streaming 与只读态均可安全查看；两者均提供 `getArgumentCompletions`（含 `help` / `--help` / `-h` 与子命令/修饰符）。
- **结构化任务归档兼容**：`self-compaction` 的 `compact_commit({ archiveTasks })` 写入 `version: 2`、非空 `ranges`、非 `stubOnly` 的 `self-context-fold`，`prune.ts` 兼容并在空闲边界自动触发 `physical-prune`；自动收敛不再删除 `enhanced-tree-compaction-idmap` 条目，保证 `branch-memory` 等下游在物理剪枝后仍能恢复坐标映射。
- **在线子节点门禁**：`handleDeleteSubtreeAction` 在存在非空闲在线子 Agent 时直接拒绝子树删除并给出提示（与 prune / pseudo-compact 门禁一致）；`runAutoConvergence` 入口显式重置并同步 `deferredByHold`，避免 hold 队列解除后的残留延迟。

## M10.7 Track 3/4：`PI_CONTEXT_PHASE_CONTROL=1` 下的物理剥离衔接

- **能力开关**：`isContextPhaseControlEnabled()` 仅当 `PI_CONTEXT_PHASE_CONTROL=1`（非空环境变量优先，非 `"1"` 即为 `false`）时为真，零角色字面量判断。
- **空闲物理剥离 `bakeFolds`**：开关为真时，`runAutoConvergence` 在空闲边界对 staging 副本执行最终物理剪枝会传入 `bakeFolds: true`，将 `self-context-fold`（含 `phase-replacement:<phase>:<seq>` 代换卡片）物理烘焙为摘要节点并清除控制条目，同时保留 `enhanced-tree-compaction-idmap` 与最新的 `self-phase-state`。非根子会话在托管空闲边界由 `prune-cli prune <file> --all-branches --bake-folds --json` 执行物理剥离时同样烘焙 `phase-replacement:*` 折叠并保留上述条目。
- **零回归**：当 `PI_CONTEXT_PHASE_CONTROL !== "1"`（含前台根会话）时，`runAutoConvergence` 仍传 `bakeFolds: false`，手动 `/enhanced-compact`、`pseudo-compact` 与 `runAutoConvergence` 行为保持 100% 不变。
