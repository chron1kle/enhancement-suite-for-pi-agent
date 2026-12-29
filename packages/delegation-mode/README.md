# pi-delegation-mode-extension

Delegation Mode policy package for the Pi Agent Suite: a self-contained policy and daemon runtime
extension that provides `/axioms`, policy hooks, a resident daemon observer/self-healing runtime,
a data-driven model scheduling strategy, and a deterministic System Prompt composer. The delegation
control-plane commands (`/delegation`, `/freeze`, `/unfreeze`, `/stop`, `/hold`) and shortcuts
(`ctrl+alt+o`, `shift+alt+m`, `alt+shift+q`) are exclusively registered by `intersession-bridge`
(inside `/delegation model`, `Alt+T` / `Alt+P` / `Alt+R` control thinking level, pin, and force recover).

## Package layout

- `src/index.ts` — policy entrypoint; loads package `policy.config.json` as the single main config,
  overlays external `profile.local.json` + `overlays/*.md`, hard-strips `edit`/`write` from
  `orchestrator`, freezes the runtime configuration card snapshot, and builds `ModePolicy`.
- `src/model-strategy.ts` — pure JSON data-driven `DelegationModelStrategy` (primary model,
  heavy slots, rotation pools, overflow, fallback chain with multi-round cooldown retry cycles,
  free-quota mutual backup & halt protection, daemon chain exception, thinking clamp/downgrade,
  gateway retry).
- `src/prompt-composer.ts` — deterministic System Prompt composition for all roles
  (`proxy`, `orchestrator`, `worker`, `read-only`, `daemon`) with `(profile, backend)`-scoped
  `overlays/` isolation and frozen tail runtime configuration card (`renderRuntimeConfigCard`).
- `src/daemon-pulse.ts` / `daemon-runtime.ts` / `daemon-tools.ts` / `daemon-prompt.ts` —
  resident daemon pulse engine, L0 settlement reflex, L1 patrol, error routing, layered
  overrides, three-tier meta-memory, triggers/metric watches and pins; `switchSession` thoroughly
  disposes the local daemon runtime on `reason === "lease_lost"` or `isOwner === false`.
- `src/meta-memory-store.ts` / `frontstage-axioms.ts` / `pause-clock.ts` / `atomic-fs.ts` /
  `daemon-path.ts` — meta-memory store, `/axioms` command, `/freeze` logical clock and
  atomic/sandbox primitives.
- `prompts/*.md` — leaf prompt blocks; root role templates `proxy.md`, `orchestrator.md`,
  `daemon.md`, `worker.md`.
- `policy.config.json` — single main policy configuration (no private tools or model ids).
- `examples/profile.standard.json` — example external profile overlay (public example models).

## Profile loading priority

1. explicit `options.profileConfigPath` / `options.profileDir` (`profile.local.json`)
2. `PI_DELEGATION_PROFILE_CONFIG_PATH` / `PI_DELEGATION_PROFILE_DIR`
3. `~/.pi/agent/delegation-profile.json` (`{ "profilePath": "<absPath>" }`) unless
   `PI_DELEGATION_IGNORE_HOME_PROFILE=1` (external directory with only `profile.local.json`
   + `overlays/` automatically uses package `policy.config.json` as the single main config;
   legacy pointers to a deprecated `policy.config.json` fall back to its parent directory;
   `persistentRoot` always stays in the external profile directory, never `dist/`).
4. package default `policy.config.json`

Profile overlays merge `sessionsDir`, `legacySessionsDirs`, `metaMemoryDir`, `overlaysDir`
(mirrored to `extraSnapshotDirs` alongside package `prompts/` and `base-templates/` when no
local `policy.config.json` is present), `extraToolsByProfile`, `modelPolicy`,
`topologyOverrides`, `backendOverrides`, `daemonConfig`, `degenerationJudgeModel`.

## Model policy (JSON, optional)

```json
{
  "primaryModel": "example-provider/fast-free",
  "modelDefaultThinkingLevels": { "example-provider/heavy-free": "max" },
  "heavySlot": { "model": "example-provider/heavy-free", "maxConcurrent": 1, "defaultThinkingLevel": "max" },
  "rotationPools": [{ "id": "pool", "models": ["example-provider/alt-a"], "maxConcurrent": 1 }],
  "overflow": { "primaryOverflowThreshold": 3, "overflowModels": ["example-provider/overflow"], "recommendedBackends": ["example-backend"] },
  "fallbackChain": ["example-provider/fast-free", "example-provider/heavy-free", "example-provider/paid-fallback"],
  "cooldownRetryCyclesBeforeFallback": 2,
  "freeQuotaProtectedModels": ["example-provider/fast-free", "example-provider/heavy-free"],
  "daemonChain": ["example-provider/orchestrator-tertiary", "example-provider/fast-free", "example-provider/paid-fallback"],
  "profileChains": { "orchestrator": ["example-provider/orchestrator-primary"] }
}
```

With no `modelPolicy`, the strategy degrades to a neutral pass-through with empty chains.

## Architecture & governance notes

- **Dual-layer `[Branch Handbook]` physical isolation**: `<session>.branch-memory/HANDBOOK.md` is
  物理隔离 (physically isolated) per session JSONL; frontstage `proxy` and background `orchestrator`
  each autonomously maintain their own handbook (`双层各自自治`), never overwriting each other.
  Leaf sessions (`worker` / `read-only`) do not mount `[Branch Handbook]`. Each handbook's six
  sections collect **常用项目目录** / key file paths, **高频概念词汇释义**, tacit collaboration
  habits (**默会习惯**), active decisions, exploration baselines, open questions, hard-locked
  `Amended by user` entries, and the 6th always-hot `Scheduling Policy` section (Modify this
  section with caution / 谨慎修改该分区; manageable via `/delegation schedule-policy`, keeping the
  10,000-char cap and lossless compatibility with legacy 4-/5-section files and the
  `Active Decisions & Scheduling Overrides` alias; `parseHandbookMarkdown` ignores `## ` inside
  fenced code blocks). `handbook_update` refuses writes/deletes touching `Amended by user`
  (including `set_full` diffs and `remove_item` omitting `section`) unless `allowUserAmended: true`
  is passed after explicit user approval (commits tagged `user-authorized`; `/handbook` direct
  human edits remain unrestricted). Hot/cold projection keeps `Tacit Conventions`,
  `Active Decisions`, `Open / Suspended Questions`, `Amended by user`, `Scheduling Policy`, and
  `[P0]` items in full, and folds `Exploration Trail` (`> 1500` chars) to cold first-line summaries
  (full text preserved on disk). Optional inline tags (`[P0]`, `[user]`, `[until: YYYY-MM-DD]`) trigger
  a 1-line `[Patrol Hint]` on expired `[until: ...]` or non-empty `Amended by user` items to verify
  with the user rather than silently altering. Empty state mounts as a **空态仅单行** hint before
  trailing `[Working Memory]` / `[Session Tree Outline]` HUDs (`[Offline Memory Summary Request]`
  is mounted as its own standalone transient `UserMessage`; cached reads use stable `mtimeMs`/`0`
  timestamps). Update directly with `handbook_update` via **免 `read` 直写** (`replace_section` /
  `append_item` / `remove_item`; reserve on-demand `read` strictly for cold-folded `Exploration Trail`
  details); the anti-recency guardrail (**近因**) prevents tail content from overriding the current
  user task. Use `memory_query` (`range`/`search` → `get` ≤5 items) for two-step lookup of compacted history.
- **System Prompt protocol injection & dynamic config card**: `ModePolicy.resolveSystemPrompt`
  composes base blocks or role templates deterministically, appends `(profile, backend)`-isolated
  overlays (skipping role-wide `worker.md` / `read-only.md` overlays for `agy-cli`), and appends
  a frozen runtime configuration card sliced by `(profile, backend)` (zero `pi-rpc` model policy,
  mutual-backup pool, or Judge parameters leaked to `agy-cli`; zero orchestration/daemon chains
  leaked to leaves). Both base templates and the config card are frozen on `/reload`.
- **Wave 2.5 error rules, retry & free-tier mutual backup**: `errorHandling.rules` +
  `errorHandling.freeTierModels` are the single source of truth (`resolveInPlaceRetryOnError`,
  `resolveAutoFallbackSuppressionOnError`, `recordError`, `isQuotaOrBillingExhaustedError`,
  `extractGatewayHttpStatusCodes`, `shouldSuppressAutoFallbackOnError`).
  - HTTP 400 thinking unsupported: `max -> xhigh -> high -> medium -> low -> minimal -> off` (0 cooldown).
  - HTTP 200 implicit degeneration: paired `-studio` progressive hold (`300/600/900s`, STW-aware) then return to `-web`.
  - 429/402/quota: `8s × 5` retries with `quota_fallback` across `freeTierModels` mutual backup;
    halts with `[QUOTA_EXHAUSTED_HALTED]` and escalates via `ask_user` only when all free models
    are cooling down before crossing into the paid tail. Non-protected models use a 120 分钟长冷却 (120m).
  - 5xx/408/`Bad Gateway`/`unexpected EOF`: `15/30/45s` progressive in-place retries then
    `fallback_and_recover` (8m cooldown, `cooldownRetryCyclesBeforeFallback` cycles).
  - 401/403/404/413/auth/context overflow: `halt_and_escalate`.
  - Default catch-all: `10/20s` → `fallback_and_recover`.
- **Meta-memory & GC**: Tier-1 `core-axioms.json` (with non-empty `antiTrigger` and auto-mirrored
  `DAEMON-PLAYBOOK.md`), Tier-2 `cases.json`, Tier-3 `observations.jsonl`; cross-window
  `[跨会话公理同步]` UI notices; `/axioms` read-only TUI command; session-scoped `daemon-state/`
  and `/delegation gc force` (skip the 30-minute discard grace window).
- **Daemon self-protection**: at `>= 220_000` context tokens or degeneration, the daemon switches
  in place to `daemonConfig.selfProtectModel` (thinking level `daemonConfig.selfProtectThinking`,
  synthetic example: `example-provider/fast-free` with `high`). `worker_history` progressive funnel
  (`tail:true` / `includeTools:false` / `onlyErrors:true` / `grep` / `skeleton=true` / `entryId`).
  Leaf `350k` is strictly a parent-only patrol reminder, never model-switch self-protection.
- **Model-level default thinking**: `modelPolicy.modelDefaultThinkingLevels` (merged with
  `defaultThinkingByModel`) and `heavySlot.defaultThinkingLevel` drive per-model defaults.
  `worker_bind` / `worker_model(action="set")` **省略 `thinkingLevel`** 即采用目标模型/策略默认档位
  and **避免固定传 `thinkingLevel="xhigh"`**; pass an explicit value only for 显式覆盖.

## M9.7 / M9.8 / M9.85 / M10 / M10.2 / M10.3 / M10.3.4 contracts

- **M9.7**: objective `[Working Memory]` HUD (`[Working Memory] ctx=~<used>k/<window>k (<pct>%) | unfolded=<n> (tasks=<t>) | heavy_outputs=<k> (~<tok>k tok) | folds=<m>`, `>24,000` heavy output threshold, `ctx >= 65%` or `>= 500k tok` neutral `warning=limited headroom for new output`), anchor protection (最新一轮活跃 `[TASK-PROMPT]`（含 `[Task #...]` 任务头）、所有显式 `[ANCHOR]` 条目、开放回合尾部 K=4、仅对历史已结算旧任务的 `[TASK-PROMPT]` 自动松绑; `allowFullFold: true` only overrides the soft full-fold guard, never `K=4` / unclosed tool calls), Core Roster / Ephemeral Probe, `delegate_task(scope)` first-sentence continuity disclosure, `session_report` (60s cooldown / 5 per task cap), `next_turn` silent switch (`:xhigh`), 两段式 `Ctrl+C`, `180_000`ms probe backoff, `0ms` fail-open release.
- **M9.8**: `/freeze` soft pause gate and staggered release (`shiftCooldowns`).
- **M9.85**: TUI 3.0 multi-level tree, visual-only scrollbar, per-section 1-line wheel, `PgUp/PgDn/Shift+↑/↓/Ctrl+End`, VS Code terminal unfocused virtual cursor.
- **M10**: single-owner session lease (`<stem>.pi-owner.json`), read-only secondary observation, `/delegation takeover` and smooth downgrade; `/stop [force|clear]` override stop command (default soft stop, `force` hard abort, `clear` release, read-only secondary window rejects write lease, `resident: true` exempt); `onSessionChanged(isOwner === false | reason === "lease_lost")` thoroughly disposes the local daemon runtime without rebuilding.
- **M10.2 / M10.3 / M10.3.3**:
  - `autoPauseWhenTreeIdle` treats `starting`/`waiting_llm`/`running_tool`/`waiting_ask_tool`/`pending_idle` and `hasNonTerminalTask` as active; `>=15s` `/freeze`-aware silent deadlock check probes `reconcilePendingIdleTree` before alerting `daemon` and parent(s).
  - Parent-only P1-C high-water routing → `worker_history(skeleton=true)` (`<=1600` chars) → non-mandatory `context_guidance` or symmetric `proxy → orchestrator` / `orchestrator → leaf` `t1` housekeeping (`context_guidance({ worker, wakeIdle: true, disposable, retain, note })`, Queue-Ahead) + `t2` intake trim + unarmed tail `stubToolResults` (`thinkingEvaporation` omitted) + tail `K=6` CoT eviction.
  - Pure objective `pending_idle`, `bg_run(detach: true)`, `/delegation errors`, `orchestrator` 1A hard-stripped of `edit`/`write` (retains `read`/`bash` by policy discipline only), `maxTotalWorkers = 24`, `leafIdleSuspendMs = 180000` (3m, `/freeze`-aware, all non-`resident` nodes), `suspendReason: "manual" | "lifecycle" | "idle_timeout"`, `idleSuspended`.
- **M10.5b**: default `leafIdleSuspendMs` lowered from `900000` to `180000` (3m, key kept backward-compatible, `/freeze` logical-clock aware, applies to all non-`resident` nodes); Agents Tree single-line collapsed preview for non-`discard` nodes; main-session `alt+shift+q` / `/hold [pop|clear|list]` manual queue-and-concatenate (active only when main session is not `waiting_llm`, prevents accidental `pseudo-compact` flush; `alt+q` is intentionally left unbound to avoid colliding with upstream `app.message.dequeue`, pop/undo via `/hold pop` without overwriting existing draft).
- **M10.6**: trajectory archive guidance for `t2` intake (`tight rework` keeps warm prefix; `same-domain closed progression` archives closed predecessors concurrently with `delegate_task`; `cross-topic switch` batch-archives all closed tasks) with `[Working Memory]` HUD backlog guardrails (`unfolded_closed_tasks >= 3` or `ctx >= 180k` surfacing `archivable=[...]`) and unarmed `compact_commit({ archiveTasks })` (no `compact_prepare`, no Stage 2 lock, auto-welded `[startEntryId..endEntryId]` / `branch-memory int-*` / sub-worker evidence index, idle `physical-prune`); structured `help` / `--help` / `-h` output for `/axioms` (and `/unfreeze` alias documented alongside `/freeze`); P0/P1 runtime hardening across hot refresh, error rules, `shiftCooldowns`, `overrideSemanticKey`, `ProxyWebStudioGuard`, `daemon-path`, and `daemon-pulse`.
- **M10.3.4 `pseudo-compact` deferred physical convergence**: via `BridgeSpiRegistry` (`globalThis[Symbol.for("pi.intersession.bridge.v1")]`), any non-`complete idle` online worker (including `error`, active stream, non-`detach` `bg_run`, `housekeeping`, in-flight async ops) refuses direct physical `prune` and blocks `Pending prune: N` convergence; `/enhanced-compact` appends `pseudo-compact` records (bypass-only tree selection, `deferredByDraft` pauses convergence on unsent draft); once all online workers are `complete idle` + main session `idle` + no draft + 2s debounce, single-flight physical `compact+prune` runs and reloads via same-file `switchSession`.

## `/delegation model` 全局多会话模型调音台

- 顶部横排会话 `Tab` 切换目标会话；`Enter` 即刻应用不关窗（`status=error` 自动 `interrupt+recover`）；`Alt+T` 切换 `Auto`/上限钳制思考档位；`Alt+P` 切换 Pin；`Alt+R` 活跃流强切。
- 候选过滤由 `ModePolicy.isModelSelectable` 配置驱动（`agy-cli` 仅放行 `agy/`，非 `agy-cli` 拒绝 `agy/` 并生效动态黑名单，叶节点隐藏配对 `*-web`）。

## Tests

All tests are compiled-artifact driven (`scripts/run-tests.mjs` redirects `../src/*.ts` imports
to `dist-dev/` or `dist/`). Tests use synthetic model ids only and never reference private
providers, personal paths or external MCP tools.
