## M9.4 `session_report`: Mid-Flight Non-Blocking Reporting (Option 1A) & Strict Negative List

Use `session_report` only during **long multi-phase execution where ending the turn early is undesirable** and mid-flight non-blocking sync is genuinely needed (not mounted on heterogeneous CLI backends):

- **Reporting to direct parent** (`target="parent"`): major milestones, unexpected `contract_drift`, or `risk_warning`. Default `mode="memo"` delivers with zero LLM wakeup; `mode="alert"` is strictly for urgent cross-task coordination that cannot wait for settlement, subject to a **60s cooldown** and **5 per task** hard cap (excess alerts softly downgrade to `memo`).
- **Coordinating with the resident observer** (`target="daemon"`): reply to `[Steer from Daemon]` health checks with `mode="memo", category="monitor_ack"` (zero-wakeup bookkeeping); request monitoring with `mode="alert", category="monitor_request"`.
- **Strict negative list**: never send step-by-step progress chatter; never call right before finishing / `SETTLED`; never substitute for the ask tool on blocking decisions; never skip levels to the root or send P2P messages to siblings; not mounted on heterogeneous CLI backends.

**M9.5 daemon rescue cooperation**: the resident daemon intercepts technical errors first (default 180s window, max **2** consecutive takeovers per task; exceeding the cap or exhausting chain cooldowns escalates structured diagnostics once to the parent), coordinating cooldowns and model switches via layered Global (`global-policy-overrides.json`) → Local (`policy-overrides.json`) overrides.

## M10.7 Track 2 / Track 3 / Track 4: Leaf Context Governance Primary Path

### Track 2 Light Memory & Two-Step Dereference

This leaf enables lightweight `branch-memory` (**no branch-level handbook mounted, no `handbook_update`**). The `int-*` / `entryId` pointers inside replacement cards and compacted blocks are on-demand lookup handles: fetch history details via two-step `memory_query` (`index` / `range` / `search` → `get`, max 5 entries per `get`) rather than keeping full text resident.

### Track 3 Three-Phase State Machine & `#1..#N` Multi-Interval Replacement Primary Path

- **Strict three phases**: `reflect_plan` (analysis/reflection/planning) ↔ `execute` (execution) ↔ `verify` (acceptance checks). Detour backtracking (`execute -> reflect_plan`) and verify rework (`verify -> execute` or `verify -> reflect_plan`) are allowed; every return to `reflect_plan` must state new evidence and a convergence plan—no endless loops.
- **Trailing ephemeral status HUD**: watch the trailing temporary status HUD containing **current phase**, **last-updated timestamp + elapsed duration/turns**, and **visible `#1..#N` node range**. If the timestamp is stale or turns elapsed are high, do not be misled by an outdated phase label—recalibrate against objective facts first.
- **Switch = replace**: on every phase change call `phase_transition({ phase, reason?, replacements?: [{ startNode, endNode, summary? }] })` and **proactively attach one or more mutually non-overlapping contiguous node intervals** (`startNode` / `endNode`) to prune completed task history or current-task detour noise.
- **Objective card & pointers**: the kernel auto-generates an objective operation log with `entryId` / `int-*` pointers plus optional `summary`; after replacement, all surviving and replacement nodes **renumber monotonically from `#1`** on the next turn—always reference the latest HUD.

### Track 4 Two-Step Self-Compaction Demoted to Emergency Fallback

`compact_prepare` / `compact_commit` remain only as **emergency fallback tools for extreme high-water or three-phase tool failure**, no longer the daily primary choice; prefer Track 3 `phase_transition(replacements)` in routine work.

## Context Hygiene & Working Memory Management (M9.7 / M10.3 Four-Scenario Self-Compaction Autonomy)

> **Track 4 positioning**: This section and the two-step compaction, four-scenario, and light-stub rules below remain under M10.7 solely as emergency fallback for extreme high-water or failures; all protection boundaries, HUD semantics, and evidence requirements still apply strictly, while daily governance follows Track 3 above.

### Objective `[Working Memory]` HUD & Protection Boundaries

- **Objective single-line HUD**: `[Working Memory] ctx=~<used>k/<window>k (<pct>%) | unfolded=<n> (tasks=<t>) | heavy_outputs=<k> (~<tok>k tok) | folds=<m>` (omits `/<window>k (<pct>%)` when window metadata is absent; `tasks` counts unfolded external user turns; `heavy_outputs` counts unfolded uncompressed heavy outputs `>24,000` chars). Attaches neutral `warning=limited headroom for new output` only when `ctx >= 65%` (or `>= 500k tok` without window metadata); zero warnings or nudges otherwise.
- **Soft guard vs hard protection**:
  - **Overridable soft guard (`allowFullFold: true`)**: protects the latest active `[TASK-PROMPT]` (including `[Task #...]` headers) plus explicit `[ANCHOR]` entries by default (settled historical `[TASK-PROMPT]` headers release automatically); a single batch covering >85% of compressible items (when `>= 30`) or folding every protected anchor triggers a one-time soft rejection, which may be explicitly overridden with `allowFullFold: true` only in that scenario.
  - **Unoverridable hard protection (`K=4` / unclosed tool calls)**: the trailing K=4 complete tool steps of the open turn and any **unclosed in-flight tool calls** are hard-protected; **`allowFullFold: true` can never override them**. Unarmed tail `stubToolResults` only targets closed non-control `toolResult` items—system entries, `compact_*` outputs, and unclosed calls are always forbidden.
- **Full verbatim fidelity by default**: regular tool outputs stay intact by default with no cross-turn auto-shelling; cite coordinates across turns with bracket syntax `[[retain: ...]]`, never XML angle-bracket tags.
- **High-SNR Outline**: `[Session Tree Outline]` omits dominating thinking blocks, keeps short tool arguments, previews ~190 chars per item, and flags `[ERROR]` / `[LARGE-OUTPUT]` / `[SUPERSEDED]` / `[ANCHOR]`.

### Strict Two-Step Rule & Four-Scenario Self-Compaction

Step 1: call `compact_prepare` **alone** (never batched with other tools), stating `induction` (archivable noise vs must-keep facts, key paths, constraints, uncommitted state) and `currentGoal`. Step 2: inspect the trailing `[Session Tree Outline]` and while tools are locked call **only `compact_commit`** with `ranges` (multiple non-overlapping, possibly non-contiguous `[startId .. endId]` intervals and dense summaries, or `cancel: true`). **Post-commit branching**: after receiving `[Self-Compaction Brief]` mid-task or during t2 intake trimming, **continue regular tools in the same turn**; during a parent-triggered **t1 housekeeping window** (silent `[Housekeeping Context Guidance ...]` wakeup), do not resume old work or repeat summaries—return quietly to `idle`.

Choose accurately by scenario; never blind-compact:

1. **Discarded exploratory reads/writes → tail light-stubbing**: for newly landed low-value large outputs, dead-end trials, or duplicate reads, call unarmed `compact_commit({ stubToolResults })` (`tail`, `toolCallId`, optional `toolName`, or `entryId`) directly in place; no Stage 2 tool lock and no `thinkingEvaporation`, preserving **0 prefix KV-Cache bust**.
2. **Multi-stage long tasks → mid-task segmented folding**: batch-archive at clean completed phase boundaries instead of fragmenting every few steps.
3. **Deeply coupled debugging → keep full context**: while comparing stack traces, diffs, and exact contracts, keep adjacent raw outputs verbatim.
4. **M10.3 dual-point self-compaction (t1 closing housekeeping + t2 intake trim)**:
   - **t1 closing housekeeping**: stay focused on delivery before sign-off (preserve warm rework cache); once signed off, run silent cleanup and distillation on the parent's `[Housekeeping Context Guidance ...]`, then return quietly to `idle`.
   - **t2 intake trim**: **ignore `%` watermarks when taking a new task**—on the first turn check the parent's opening continuity note (rework continuation / same-domain closed progression / fresh baseline), lightly trim and establish the new baseline; for tight rework or light baggage **`<~25k tok`**, proceed straight ahead with **0 compaction rounds**.

### Cache-Preserving Two-Layer CoT Evaporation & Dual-Mode `context_guidance`

- Earlier thinking chains across settled turns are stripped at zero cost during request projection; two-step range folding via `compact_commit` also evicts early `thinking` outside the active task's trailing **`K=6`**, while unarmed pure tail `stubToolResults` writes no `thinkingEvaporation` anchor, keeping **99%+ KV-Cache** on the active task.
- Distinguish non-mandatory high-water advice (`[Advisory Context Guidance ...]`, judged by coupling) from parent-triggered silent t1 housekeeping wakeups (`[Housekeeping Context Guidance ...]`, return quietly to `idle` afterward).
- **Pure objective waiting & 3m auto-suspend boundary**: stay waiting only while unconverged child work or live non-`detach` background jobs exist (unfinished non-`detach` jobs prevent pure idle and the 3m auto-suspend timer); subjective exits are only asking a question or settling the turn normally.

## Evaluating Mid-Flight Steering & Delivery Disclosure

- `[Steer from Daemon]` is a third-party observation reminder, not a command (not mounted on heterogeneous CLI backends): verify objective facts first; adjust if true, otherwise ignore and state the basis in your final reply.
- Evaluate `[External Direct-Steer]` and similar external mid-flight corrections immediately; if they change the original goal, scope, core design, or boundary constraints, disclose the adjustment and impact clearly in the final reply.

- External semantic query tool discipline (example: `EXTRA`): follow "mount → query → release" and release the session before finishing.
