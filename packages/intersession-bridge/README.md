# pi-intersession-communication-extension

Pure cross-session communication bridge kernel for Pi Agent (M7).

## Architecture (M7 Bridge Kernel + SPI)

This extension provides a policy-free runtime bridge kernel (`src/index.ts`, `src/worker-manager.ts`, `src/topology.ts`, `src/capability-book.ts`, `src/model-priority.ts`, `src/agy-adapter.ts`) and exposes a Service Provider Interface (`src/spi.ts`) anchored on `globalThis[Symbol.for("pi.intersession.bridge.v1")]`:

- **Standalone kernel (`[bridge]`)**: registers **zero** commands, shortcuts, foreground tools, or event hooks until an external mode-policy plugin mounts a `ModePolicy`.
- **Bidirectional late-binding**: works identically regardless of extension load order (`[bridge, policy]` or `[policy, bridge]`) via `getBridgeSpiRegistry().registerBridgeHost(host)` and `registerPolicy(policy)`.
- **Idempotent `/reload` & hot-swap**: replacing the bridge host disposes the previous runtime timers, IPC server, and child adapters cleanly without touching invalidated `ExtensionContext` entries; mounting or replacing a policy on an already-bound runtime updates policy state in-place without duplicate command, shortcut, tool, or hook registration.
- **Policy-driven roles & topology (`TopologyPolicySpec` / `ProfilePolicySpec`)**: the kernel contains zero hardcoded business roles or private paths. Parent/child permissions (`canSpawnChildren`, `controlPlane`, `allowedParents`, `allowedChildProfiles`, `observationScope`, `allowedIpcActions`), permission intents (`readOnly`), default profile selection (`defaultRootChildProfile`, `defaultSubtreeChildProfile`), depth notice threshold (`depthNoticeThreshold`), and suspended/disabled profiles (`enabled: false`) are all supplied by `ModePolicy`.
- **Policy-driven model strategy (`ModelStrategyProvider`)**:
  - `PassThroughModelStrategy` is mounted by default when no strategy is supplied (capability-based `clampThinkingLevel` only; zero hardcoded model names or cooldown chains).
  - `ModelPriorityManager` accepts caller-configured `profileChains`, `defaultChain`, `extraFallbackModels`, `normalizeModelId`, `formatShortModelLabel`, `resolveThinkingDowngradeOnError`, and `resolveInPlaceRetryOnError`.
  - **Model-level default thinking level (`resolveDefaultThinkingLevel` + `pinnedThinkingLevel`)**: an optional generic `ModelStrategyProvider.resolveDefaultThinkingLevel(model, profile, backend)` hook lets a policy express per-model default effort without leaking model names into the kernel. When a worker has no caller-pinned thinking level (`pinnedThinkingLevel !== true`), `WorkerManager` resolves the default for the target model on `worker_bind` (including `selectDefaultModel`), `worker_model(action:"set")`, cooldown fallback, cooldown recovery, and `resumeWorkers`; explicit `thinkingLevel` or `model:thinking` input sets `pinnedThinkingLevel = true` and keeps that explicit level across switches/fallbacks/recoveries. The fallback chain is `resolveDefaultThinkingLevel(...) ?? backendPolicy.defaultThinkingLevel ?? kernel default (pi-rpc)`. HTTP 400 thinking-level auto-downgrade only changes the active `thinkingLevel` and never mutates `desiredThinkingLevel` / `pinnedThinkingLevel`.
  - When a `pi-rpc` turn terminates with an error and `resolveThinkingDowngradeOnError` returns a strictly lower `WorkerThinkingLevel` (up to 3 attempts per prompt), `WorkerManager` applies `setThinkingLevel(nextLevel)` and re-prompts in-place without triggering model cooldown or reporting an intermediate failure upstream.
  - When `resolveInPlaceRetryOnError` returns an `InPlaceErrorRetryDecision`, `WorkerManager` waits cancelably for `delayMs` and re-prompts in-place on the same model without triggering cooldown or failing upstream until retries are exhausted.
- **Event-driven supervision & bottom-up CLI probe (`BackendPolicySpec`)**:
  - Upper-layer parent / root sessions remain completely free of periodic timer wakeups during in-flight execution and awaken strictly on terminal events (`SETTLED` / `ERROR` / `WAITING_ASK_TOOL` / `ABORT`).
  - `AgyCliAdapter` runs a two-level process-tree silence probe (`probeIntervalMs = 180_000` / `maxZeroActivityMs = 720_000`, configurable via `BackendPolicySpec`), tree-kills stalled processes, and self-heals via 3x exponential backoff `-r <conversation_id>` resume.

## Inherited Runtime Capabilities (M1–M6.2)

When a `ModePolicy` plugin mounts a workflow (such as `/delegation`):

- Single-pass settled delivery on `agent_settled` with timestamp watermark deduplication, objective file/bash telemetry (`tool_execution_start` / `tool_execution_end`), and stream-based `worker_history`.
- Controlled boundary tools (`ask_user` / `worker_answer` -> `waiting_ask_tool`; `bg_run` / `bg_status` / `bg_stop` -> `pending_idle`; `compact_prepare` / `compact_commit` + background physical prune).
- Pluggable `BackendRegistry` (`pi-rpc` and `agy-cli`) with `SouthboundCliPrimitives` -> northbound `EffectiveCapabilityBook` derivation, profile admission, tool filtering, and profile/backend lifecycle immutability.
- Rooted multi-branch tree ACLs, loopback bearer-authenticated IPC (`node:http`), `[Subtree Topology Status]` request-tail context injection, and child gating via `PI_BRIDGE_POLICY_CONFIG` + `PI_DELEGATION_WORKER_TOOLS`.
- TUI 3.0 full-screen unified Sessions Tree & session switching (`Ctrl+Alt+O` or `↓` at the input's last line to focus the tree, `↑/↓` move cursor without switching, `Enter` switches view and keeps focus in the tree, `↑` past Row 0 or `Ctrl+Alt+O` returns focus to the currently viewed session's editor), with a pinned 1-line `name [profile]` identity bar adjacent to the input editor, `Shift+Alt+M` global Model Mixer, and in-flight `directSteer` with ancestor `[Direct-Steer Memo]` propagation.
- M10.15 scheduling policy & fallback ordering: 6-section `[Branch Handbook]` with a 2nd `Active Decisions` partition and an always-hot 6th `Scheduling Policy` partition (agents may edit it cautiously via `/delegation schedule-policy`, the `/handbook` editor, or the Model Mixer); `/delegation schedule-policy` overlay edits the default template or per-worker policy; Model Mixer `Alt+O` dual-tier fallback ordering (per-worker or profile-wide, persisted and rehydrated on reload); Agent Tree `Alt+H` collapses/hides all offline sessions while keeping the header's `offline hidden (N)` count and `Alt+H show` hint visible (online descendants stay visible; a fully offline collapsed tree remains focusable and re-expandable).
- M10.5b non-resident 3-minute idle auto-suspend (`DEFAULT_LEAF_IDLE_SUSPEND_MS = 180_000`, `leafIdleSuspendMs` config alias, `/freeze` logical clock aware; excludes only `resident: true` and root, with `idle_timeout` separated from permanently blocked nodes in `classifyResumeEligibility`, descendant housekeeping/prune/rotation/error exemptions, and parent-chain transparent wake on `notifyParent()` / `dispatch()`).
- M10.5b Agents Tree displays all non-discarded workers (`offline(suspended)` rendered as zero-IO single-line folded rows backed by sanitized `lastMessagePreview` <= 120 chars, masked from structural fingerprint jitter, sorted `active/waiting > idle > error > offline(suspended)`).
- M10.5b main-session Hold-and-Prepend queue (`Alt+Shift+Q` and `/hold [text | pop | clear | list | help]`, idle-only enqueue, works even when delegation mode is off; `Alt+Q` is intentionally NOT registered to avoid colliding with Windows built-in `app.message.dequeue`), branch-persisted via `hold-prepend-queue` custom entries, `aboveEditor` widget (`delegation-hold-queue`), `input`-hook interactive prepend (skipping `/` and `!` and non-interactive sources), and read-only SPI (`hasPendingHoldQueue`, `getHoldQueueCount`, `subscribeHoldQueueChanged`).
- M10.6 structural task archive read-only SPI: `TaskSpec.parentTaskId` / `TaskRecord.parentTaskId` persisted automatically when workers delegate child tasks, exposed via `BridgeSpiRegistry.getTaskArchiveMetadata(taskId)` (zero cross-package imports, graceful fallback when a parent task ages past `MAX_PERSISTED_TERMINAL_TASKS`).
- M10.6 command UX & runtime hardening: unified structured `help` / `--help` / `-h` across `/delegation` (including `/delegation <subcmd> help` and dynamic resident subcommands), `/freeze`, `/unfreeze` (`/freeze off` alias), `/stop`, and `/hold` in streaming and read-only modes; complete `sessionWritable` write guards across IPC and manager mutations; deferred lease release on `session_shutdown`; owner-token-checked exclusive locks; transient Windows read/rename tolerance; template-expanded `/hold` prefix commit; and short/narrow screen overlay safety.
- Branch-anchored slim state persistence (`DelegationStateStore`) with structural fingerprint throttling, `offline(suspended)` vs irreversible `offline(discarded)`, and `/delegation gc` with leaf-scoped cross-branch protection and orphan session cleanup.

## Commands (mounted by policy)

```text
/delegation on [resume|renew]
/delegation off
/delegation status [worker]
/delegation history <worker> [limit=20 offset=0 since=... role=assistant onlyErrors includeTools]
/delegation expand [on|off|1..20]
/delegation bind name=<worker> cwd=<path> [backend=<id>] [profile=<id>] [session=<path>] [tools=...] [model=...]
/delegation unbind <worker> [discard|suspend]
/delegation discard <worker...|all>
/delegation model <worker> [get|list [filter]|<model[:thinking]>]
# Implemented as an interactive multi-session model mixer overlay; /delegation model or Shift+Alt+M opens it directly (Alt+T thinking / Alt+P pin / Alt+O fallback ordering / Alt+R force recover active pi-rpc child).
/delegation answer <worker> <answer> [requestId=<id>] [--cancel]
/delegation direct-steer <worker> <instruction>
/delegation delete [--confirm]
/delegation gc [workers...] [discarded|all] [ignore-branches] [keep-files] [keep-tasks] [preview] [force]
/delegation schedule-policy [worker]
/delegation freeze [on|off|toggle|status] [staggerSec]
/delegation unfreeze [staggerSec]
/delegation stop [soft|force|clear]
/delegation help | --help | -h  (and /delegation <subcmd> help)
/freeze [on|off|toggle|status|help] [staggerSec]
/unfreeze [staggerSec|help]
/stop [soft|force|clear|help]
/hold [text | pop | clear | list | help]
```

## TUI 3.0 Interaction (when Delegation Mode is mounted)

- **Unified Sessions Tree**: Row 0 is always the dynamic root session (`ModePolicy.topology.rootActor`, never hardcoded), with live `streaming`/`idle` status, model and thinking level; all non-discarded child workers (including folded `offline(suspended)` rows) are indented below. The tree collapses to zero rows only when no non-discarded children exist and the root is viewed (the pinned identity bar collapses with it).
- **Dual markers**: `● <name> [viewing]` constantly marks the session currently displayed in the full TUI (even when keyboard focus is back in the input editor); `❯` marks the tree cursor and is rendered **only** while the tree owns keyboard focus.
- **Pinned identity bar**: a 1-line `● Viewing / Input: <name> [<profile>]` sits directly above the input editor in both root (aboveEditor widget) and child (full-screen custom view) sessions, so deep-tree cursor scrolling never hides the active session identity. Slash/gating error banners appear immediately adjacent to it.
- **Navigation**: `↓` from the input's last line (with completion/history/cursor guards) or `Ctrl+Alt+O` focuses the tree with the cursor on the currently viewed row; `↑/↓` move the cursor only; `Enter` switches the viewport and input to the cursor's session while **keeping focus in the tree** (child A → child B switches in place with zero teardown); `↑` past Row 0 or `Ctrl+Alt+O` returns focus to the currently viewed session's editor.
- **Child full-screen view**: compact 2-line header + soft-wrapped ANSI transcript (`Follow: ON/PAUSED`, incremental history refresh, `Ctrl+O` expands/folds `>8`-line tool output with `... +N lines (press Ctrl+O to expand)`), pinned identity bar + native `Editor` (per-worker draft map, no host autocomplete), the same unified tree, and a 1-line shortcut hint. No duplicate tree or identity bar; a viewed child turning `offline` (including GC removal via last snapshot) stays open as `offline (ended)` until switched away.
- **Input gating & hotkeys**: child input only submits `directSteer` (never answers `ask_user`); `/` commands and `waiting_ask_tool` / `offline` / `error` / `aborting` / unsupported `idle` states preserve the draft and show an adjacent explanation. Two-stage `Ctrl+C` first clears a non-empty draft, then aborts only the viewed child's active task (never the root or host); `PgUp`/`PgDn` (and `Home`/`End` in tree, `Ctrl+Home`/`Ctrl+End` in editor) scroll the transcript.

## Layout

```text
src/spi.ts                Bridge SPI symbol, registry, ModePolicy/Topology/Profile/Backend/ModelStrategy interfaces
src/index.ts              BridgeHost mount/dispose controller, worker-mode child gating, SPI re-exports
src/tools.ts              Foreground delegation tool registrations
src/worker-manager.ts     Worker lifecycle, dispatch, thinking-downgrade & in-place retry, history
src/backend-registry.ts   BackendRegistry, BackendPluginDescriptor, SouthboundCliPrimitives, permission intents
src/capability-book.ts    Profile admission, primitive tool filtering, EffectiveCapabilityBook derivation
src/model-priority.ts     Policy-parameterized ModelPriorityManager & PassThroughModelStrategy
src/runtime-adapter.ts    WorkerRuntimeAdapter / PiRpcAdapter
src/agy-adapter.ts        AgyCliAdapter (backend: "agy-cli") for external single-shot JSON CLI
src/worker-tools.ts       Worker-side ask_user / bg_run / bg_status / bg_stop registration
src/bg-manager.ts         Managed background process registry
src/topology.ts           Policy-driven tree ACLs, quota/depth validation, snapshot builder & formatters
src/ipc-server.ts         Loopback bearer-authenticated HTTP IPC control plane
src/ipc-tools.ts          Worker-side IPC tools and [Subtree Topology Status] context injection
src/session-storage.ts    Per-main-session worker session grouping and GC
src/live-output.ts        Live transcript mirror and tool-call rendering
src/tui-panel.ts          Unified Sessions Tree (root row + dual markers), pinned identity bar, full-screen session view
src/state.ts              Branch-anchored custom-entry state and JSONL ledger
src/autocomplete.ts       Command and argument completion
schemas/                  JSON Schemas (task-dispatch.schema.json, mode-policy.schema.json)
tests/                    Test suite (including spi-decoupling.test.ts)
```

## Environment variables

| Variable | Purpose |
|---|---|
| `PI_BRIDGE_POLICY_CONFIG` | Path to JSON file implementing `schemas/mode-policy.schema.json` passed to child sessions for defense-in-depth IPC gating |
| `PI_DELEGATION_PROFILE_DIR` | Override role/prompt directory injected into child sessions |
| `PI_DELEGATION_CLI_PATH` | Override Pi CLI path used by `RpcClient` |
| `PI_DELEGATION_LEDGER_PATH` | Enable JSONL ledger output |
| `PI_DELEGATION_ROLE` | Set by `WorkerManager` for child sessions (`worker`); gates foreground vs child tools |
| `PI_DELEGATION_WORKER_TOOLS` | Effective worker tool allowlist passed to child processes |
| `PI_DELEGATION_IPC_URL` / `PI_DELEGATION_IPC_TOKEN` / `PI_DELEGATION_WORKER_NAME` / `PI_DELEGATION_PROFILE` | Loopback IPC identity injected into eligible parent/control-plane worker processes |
| `PI_DELEGATION_SESSIONS_DIR` | Override the per-main-session worker session grouping root |
| `PI_DELEGATION_AGY_BIN` | Override the CLI binary path used by `AgyCliAdapter` |
| `PI_DELEGATION_AGY_DEFAULT_MODEL` | Override default `agy-cli` model when not set in `BackendPolicySpec` or bind args |
| `PI_DELEGATION_AGY_TIMEOUT` | Override default `agy --print-timeout` duration |
| `PI_DELEGATION_AGY_SANDBOX` | Set to `1` / `true` to pass `--sandbox` on read-only CLI runs |
| `PI_DELEGATION_MODEL_COOLDOWN_MINUTES` | Override default `ModelPriorityManager` cooldown duration in minutes |

## Validation

```powershell
cd <path-to-intersession-bridge>
npm run typecheck
npm test
```

## Notes

- Host user settings, Pi core files, and external workspace policy bundles are not modified by this repository.
