# pi-self-compaction-extension

Standalone LLM-facing two-stage selective context self-compaction extension for Pi Agent (`@earendil-works/pi-coding-agent`).

## Overview

In long-running coding or troubleshooting sessions (both interactive TUI and background RPC sessions), exploratory trial-and-error and large tool outputs rapidly inflate LLM context. This extension lets the model selectively fold completed historical spans into concise summaries without mutating the underlying JSONL session history.

### Two-Stage Workflow (Error-Prevention Design)

1. **Stage 1 — Natural-Language Induction (`compact_prepare`)**
   - The LLM calls `compact_prepare({ induction, currentGoal? })` to describe which earlier phases/noise should be compacted and what conclusions must be preserved.
   - The extension verifies that compressible history exists before the current active turn, locks `protectedFromEntryId` (protecting the active turn tail), and arms an in-memory state (`remainingAttempts: 2`).
2. **Stage 2 — Ephemeral Tree Outline + Multi-Range Commit (`pi.on("context")` + `compact_commit`)**
   - On the immediately following LLM request, `pi.on("context")` temporarily appends `[Session Tree Outline]` to the end of the projected `messages` array (**never persisted to disk JSONL**).
   - The outline lists entry IDs, roles/tool names, estimated tokens (`~tok`), single-line previews, explicit `[atomicSpan: assistantId..lastToolResultId]` tool-call groups, and `[PROTECTED - DO NOT SELECT]` markers for leading system entries and the active turn tail.
   - The LLM calls `compact_commit({ ranges: [{ startId, endId, summary, label? }, ...] })` (or `{ cancel: true }`).
   - Committed fold ranges are persisted as branch-anchored `CustomEntry` records (`customType: "self-context-fold"`).
   - Subsequent `pi.on("context")` calls replace folded slices with compact `user` summary blocks while preserving untouched messages and leaving the disk transcript intact.
3. **B1 Unarmed Tail Light Stubbing (`compact_commit` fast path, no `compact_prepare`)**
   - While unarmed, calling `compact_commit({ stubToolResults: [{ tail | toolCallId | entryId, summary, label?, toolName? }] })` with no `ranges` and `cancel !== true` commits in-place stubs immediately without setting `armedState` or engaging the Stage 2 tool gate.
   - `tail` is 1-based from the newest eligible closed non-control toolResult (`1` = newest); `toolCallId` locates by exact call id; `toolName`, when given, must match exactly. System entries, unclosed tool spans, `compact_*` outputs, and already-stubbed results are excluded/rejected.
   - Tail-stub batches write `version: 2, ranges: [], stubToolResults` and never record `thinkingEvaporation`, preserving the preceding prefix KV-cache. Housekeeping prefixes (`[Housekeeping Context Guidance`, `[Advisory Context Guidance`) are registered as synthetic user prefixes so settlement housekeeping never advances the active task start or `taskTurns` count.

## Safety Guarantees

- **Zero Disk Pollution for Outline**: `[Session Tree Outline]` is only mounted transiently in `pi.on("context")` and immediately unmounted on commit, cancel, retry exhaustion, `agent_settled`, `session_start`, `session_tree`, `session_before_switch`, or `session_shutdown`.
- **Atomic Tool-Span Snapping**: If a range cuts inside an `[assistant(toolCall) .. toolResult]` span, `compact_commit` automatically expands outward to the full span so orphaned `toolCall`/`toolResult` messages never cause provider HTTP 400 errors.
- **Protected Head & Active Tail**: Leading system initialization entries and all entries from the active turn start onward cannot be folded (even after safety snapping).
- **Branch-Anchored & Reversible**: Navigating the session tree before a `self-context-fold` entry naturally restores 100% of the original messages.

## Context Governance (M9.7)

- **Objective `[Working Memory]` HUD**: a transient single-line situational note (`ctx`, `unfolded`/`tasks`, `heavy_outputs`, `folds`) appended in `pi.on("context")` with zero subjective or imperative compact nudges. Only a neutral headroom note is added at `>=65%` context utilization (or `>=500k` estimated tokens when no window is known).
- **M10.6 Archivable-task backlog guard**: when the unfolded terminal historical tasks reach `archivableTaskCountThreshold` (default `3`) or estimated context tokens reach `archivableContextTokensThreshold` (default `180_000`), the HUD appends `archivable=[#T-xxx(~48k), ...]` so backlog stays visible even inside huge (1M) windows where the 65% note never fires. Task boundaries come from external user messages carrying `[Task #<id>]`; a task counts as terminal only when it ends strictly before the active task start, touches no unclosed tool span, and (when `globalThis[Symbol.for("pi.intersession.bridge.v1")]?.getTaskArchiveMetadata?.(taskId)` is available) is confirmed `isTerminal === true`.
- **M10.6 Unarmed structured task archive (`compact_commit({ archiveTasks })`)**: passing `archiveTasks: [{ taskId, status?, artifacts, keyDecisions?, residualRisks? }]` with no `ranges` runs immediately WITHOUT `compact_prepare` and never engages the Stage 2 tool lock (parallel tools such as `delegate_task` are allowed in the same turn). The kernel validates each task is terminal and outside the active turn, folds the whole historical task range, and persists `version: 2` non-empty `ranges` (never `stubOnly`) so enhanced-tree physical prune strips the archived entries at the next idle boundary. Each range summary is a fixed-schema 《Structured Task Archive Card》 welding the session range `[startEntryId..endEntryId]`, the offline branch-memory interaction range (`globalThis[Symbol.for("pi.branchMemory.spi.v1")]?.resolveInteractionRange`), and the bridge subworker roster (`getTaskArchiveMetadata`), degrading gracefully when either SPI is absent. Implicit `task-instruction` anchors inside a historical task never block an archive fold.
- **Active anchor protection**: `compact_commit` soft-reject protects the latest active `[TASK-PROMPT]`, all explicit `[ANCHOR]` entries, the open-turn tail (K=4), and unclosed tool calls; earlier settled `[TASK-PROMPT]` entries are foldable, and `allowFullFold: true` overrides the guard.
- **Two-tier tool retention**: only Tier A (ephemeral inspect tools such as `worker_history`, after a 1-hop real-turn grace) is collapsed in place, with `[[retain: ...]]` pinning; all regular tool outputs stay verbatim for explicit `compact_commit` governance. Host-injected synthetic `user` messages are recognized via generic prefixes/patterns and never counted as external user turns.

## Exposed Surface

### LLM Tools (2 tools only)
- `compact_prepare`
- `compact_commit`

### Human Slash Command
- `/self-compact status` — Inspect active fold batches, effective folded blocks, and estimated saved tokens on the current branch.
- `/self-compact unfold [last|all|<batchId>]` — Append a `self-context-unfold` record to restore original messages in context projection.
- `/self-compact help` / `--help` / `-h` — Show structured usage (syntax, subcommands, examples, notes); safe to run while streaming or in read-only secondary sessions.
- Tab completion covers `status`, `unfold`, `unfold last`, `unfold all`, `help`, `--help`, `-h`.

## Runtime Toggle

Set `PI_SELF_COMPACTION_DISABLED=1` (or `true`; case-insensitive, surrounding whitespace ignored) to load the extension in a fully inert mode: no tools, commands, or event hooks are registered. Any other value leaves the extension enabled.

## M10.7 Track 3/4: Explicit Three-Phase Control & Node Replacement (Capability-Gated)

Enabled only when `PI_CONTEXT_PHASE_CONTROL=1` (or `contextPhaseControl: true` extension option; a non-empty `PI_CONTEXT_PHASE_CONTROL` env value always takes precedence). Zero role literals: when disabled (including foreground root sessions) `phase_transition` is not registered, no `[Phase Status]` HUD is rendered, no `[#k]` labels are added, and two-stage `compact_prepare` / `compact_commit` stays 100% unchanged. When enabled, `compact_prepare` / `compact_commit` remain fully functional as an emergency high-water fallback.

- **Three-phase state machine**: `WorkPhase = "reflect_plan" | "execute" | "verify"`. Any transition is allowed (including `execute -> reflect_plan` detour backtracking, `verify -> execute` / `verify -> reflect_plan` rework, and same-phase refreshes). Each successful `phase_transition` appends a `self-phase-state` custom entry (`{ version: 1, phase, updatedAt, reason?, turnCountAtUpdate }`) that never enters LLM context directly and deterministically rebuilds from `getBranch()` on `context`, `session_start`, and `session_tree`.
- **`[Phase Status]` tail HUD**: appended transiently at the very tail of `context` right after `[Working Memory]` (`[Phase Status] phase=... | last_updated=<ISO> (elapsed=..., turns=N) | visible_nodes=#1..#M | tip: ...`). Registered as a synthetic user prefix and excluded from `messageIdentitySignature`, so it never counts as an external user turn or interferes with fold alignment.
- **`#1..#N` closed view node numbering**: closed non-system context nodes (with each `[assistant(toolCall) + all paired toolResults]` span grouped as one node) are numbered `#1, #2, ...` from the start on every projected request. After each replacement, all surviving and replacement nodes renumber strictly from `#1` on the next turn. Active task goal header and protected/unclosed current-turn nodes are protected.
- **`phase_transition({ phase, reason?, replacements? })`**: `replacements` is an optional list of mutually non-overlapping `{ startNode, endNode, summary? }` intervals. Any invalid bounds, overlap, or protected-node hit rejects atomically with zero writes. Each accepted interval is replaced immediately (no `compact_prepare`, no Stage 2 tool lock) by a `self-context-fold` `version: 2` non-empty range (`label: phase-replacement:<phase>:<seq>`, never `stubOnly`) whose summary is an objective operation card: tool call frequencies, read/written file paths, bash commands with exit/status outcomes, welded `[startEntryId..endEntryId]` coordinates, optional offline `int-XXXX..int-YYYY` lookup via `globalThis[Symbol.for("pi.branchMemory.spi.v1")]` (invoked with `.call`), plus optional model `summary`. At child-session idle boundaries, `enhanced-tree` physical prune bakes (`bakeFolds: true`) and permanently strips the folded history while preserving `enhanced-tree-compaction-idmap`.

## Development & Verification

```bash
npm install
npm run typecheck
npm test
```
