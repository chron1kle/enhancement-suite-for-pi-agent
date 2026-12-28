# Daemon Playbook (Resident Daemon Field Manual)

> Auto-rendered mirror from Tier-1 axiom store `core-axioms.json` (revision 4af540e36789, 7 total). Atomically re-rendered after every Tier-1 write; do not edit by hand.
> Read/write only via `daemon_meta_memory` inside the daemon sandbox; record new findings in Tier-3 `observations.jsonl`, distill into Tier-2 `cases.json`, and promote to Tier-1 only after meeting thresholds.

---

## E1 — example-provider gateway: triple-backtick fences in tool args close [Arg] early

- **Domain**: gateway
- **Trigger**: Calling tools via example-provider (especially *-routed) with Markdown triple-backtick fences (``` ... ```) inside a tool argument string.
- **Anti-Trigger**: Channels not using triple backticks as delimiters (e.g. agy-cli); or tool arguments without consecutive triple backticks.
- **Symptom**: The gateway treats triple backticks inside arguments as the block terminator, closing [Arg] early and returning HTTP 500 ('tool call block incomplete').
- **Root Cause**: The gateway protocol uses triple backticks as argument delimiters, so nested fences cause protocol-level truncation rather than a model failure.
- **Remediation**: 
  1. Use indented plain text or single backticks for code in tool args; forbid consecutive triple backticks.
  2. Format multiline text with indentation and newlines, without ``` fences.
  3. On this 500, scan args for ``` and rewrite as indented text before retrying.
  4. When repeated, daemon sends [Steer from Daemon] via advisory_steer (non-command) reminding to check fences.
- **Stats**: hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E2 — light-slot: lead-in prose before mid-chain tool calls triggers early EOS

- **Domain**: model-behavior
- **Trigger**: On example-provider/light-slot, emitting natural-language lead-in text (e.g. 'Let me check...') before a mid-chain tool call.
- **Anti-Trigger**: Models other than light-slot; or final answer turns with no further planned tool calls.
- **Symptom**: After lead-in text, the model emits EOS early, dropping the planned tool call; the bridge marks SETTLED prematurely with no result.
- **Root Cause**: light-slot's stop policy mistakes a complete sentence before a tool call for the final reply (output-cadence quirk, not task failure).
- **Remediation**: 
  1. Emit mid-chain tool calls directly with zero preamble; summarize only after results arrive.
  2. Emit user-facing prose only when genuinely ending the turn.
  3. L0 soft-reject (HTTP 200 + 0 tool_calls + low outputTokens) withholds SETTLED, detours, and arms a 300_000ms probe timer.
  4. If prose is needed under worker.md, place framing after the tool call, not before.
- **Stats**: hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E3 — Long pi-rpc leaf crossing 300k–400k context: segmented compaction reminder

- **Domain**: context
- **Trigger**: A pi-rpc leaf crossing 300k–400k tokens (DEFAULT_CONTEXT_HIGH_WATER, default 350_000, overridable via daemon_l0_control).
- **Anti-Trigger**: Single-shot agy-cli nodes; daemon's own context; or leaf context below 300k.
- **Symptom**: The node loses early decisions/interfaces, re-reads files, re-confirms plans, and drifts from verification targets near wrap-up.
- **Root Cause**: Linear growth of tool outputs and history without phase folding drowns key facts in noise.
- **Remediation**: 
  1. On context_high_water, L1 routes strictly to the parent (or rootActor, never skipping directly to the leaf) via advisory_steer [Steer from Daemon] (non-command) for skeleton check and advisory context_guidance or post-sign-off t1 housekeeping.
  2. Run strict two-step compaction: compact_prepare alone, then compact_commit with non-overlapping, possibly non-contiguous [startId..endId] ranges folding logs while preserving contracts, decisions, and exact errors.
  3. Resume work in the same turn after folding (except t1 closing housekeeping, which returns quietly to idle).
  4. Fold completed phases only, keeping anchor text verbatim for cache hits.
- **Stats**: hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E4 — Dual-primary leaf scheduling: fast-alt connectivity verified

- **Domain**: scheduling
- **Trigger**: Leaf worker/read-only (pi-rpc) scheduling moved from legacy 3:3:2 to dual-primary ~1:1 + three backups, confirming example-provider/fast-alt.
- **Anti-Trigger**: Non-leaf chains (orchestrator/daemon); or hot-switching existing pi-rpc sessions via worker_model.
- **Symptom**: (Verification) models.json exposes example-provider/fast-alt (1M ctx, 65k out, reasoning, low/medium/high/xhigh, no max); probe-readonly-fast passed tool calls.
- **Root Cause**: Legacy three-primary wording is obsolete; probe evidence supports dual-primary ~1:1 (impl vs review split) plus three backups.
- **Remediation**: 
  1. LEAF_MODEL_CHAIN is fast-free → fast-alt → paid-fallback (~1:1 dual primaries); agy-cli / heavy-free (default max, halt protection) / light-slot (max 1 leaf) are backups. Daemon/orchestrator chains unchanged.
  2. Apply dual-primary ~1:1 + three backups rather than legacy 3:3:2 in advisory_steer notes.
  3. fast-alt omits max: omitted thinkingLevel sends xhigh; HTTP 400 uses standard downgrade.
  4. fast-alt is outside FREE_QUOTA_PROTECTED_MODELS (120m cooldown on exhaustion).
  5. heavy-free defaults to max, not high; if seen at :high, remind orchestrator to align on next switch/resume without interrupting.
- **Stats**: hitCount=2 · verifiedSessions=1 · source=seed_playbook

---

## E5 — example-provider ~245k water: HTTP 200 settles as amnesia greeting

- **Domain**: model-behavior
- **Trigger**: Long pi-rpc sessions on example-provider (*-routed / example-cli-tier) nearing ~245k context tokens.
- **Anti-Trigger**: Channels without implicit degeneration; agy-cli nodes; HTTP 500 [Arg] errors; or context below 180k.
- **Symptom**: HTTP 200 settles cleanly, yet output degenerates into an amnesia greeting ('I am here and ready...', 'Hi! What can I help you with today?').
- **Root Cause**: Gateway compression/truncation under long context wipes memory while HTTP 200 masks degeneration (distinct from E1 500 and E2 early EOS).
- **Remediation**: 
  1. At ~200k (ahead of ~245k), daemon warns strictly the parent (or rootActor, never skipping directly to the leaf) via [Steer from Daemon] to consider context_guidance or post-sign-off t1 housekeeping.
  2. If already degenerated, hot-switch in place via worker_model(action="set") on example-provider (fast-free → paid-fallback) to compact and recover; never discard across backends.
  3. Keep DEFAULT_CONTEXT_HIGH_WATER = 350_000 unchanged; ~200k is playbook guidance only.
- **Stats**: hitCount=3 · verifiedSessions=1 · source=seed_playbook

---

## E6 — Recovery principle: EOF is a transient drop, not quota exhaustion—retry in place

- **Domain**: recovery
- **Trigger**: Nodes encountering UPSTREAM_5XX, `read upstream stream: unexpected EOF`, timeouts, or transient drops where EOF risks being treated as quota exhaustion.
- **Anti-Trigger**: 1. E1 HTTP 500 [Arg] triple-backtick close (rewrite args first); 2. Genuine QUOTA_EXHAUSTED *-free [QUOTA_EXHAUSTED_HALTED] after retry exhaustion (excludes EOF); 3. agy-cli nodes; 4. HTTP 400 thinking mismatch or E5 ~245k degeneration; 5. Retry cycles exhausted or target confirmed unavailable.
- **Symptom**: Treating `read upstream stream: unexpected EOF` as quota exhaustion triggers immediate fallback (e.g. fast-free/heavy-free straight to paid-fallback), cooling both free models ~8m unnecessarily.
- **Root Cause**: EOF is a transient streaming drop (UPSTREAM_5XX), distinct from QUOTA_EXHAUSTED; misclassifying it causes avoidable downgrades and paid usage.
- **Remediation**: 
  1. Classify first: treat `read upstream stream: unexpected EOF` and transient UPSTREAM_5XX as temporary stream drops—never QUOTA_EXHAUSTED / [QUOTA_EXHAUSTED_HALTED].
  2. Use a cooldown retry loop: short cooldown on current model, then retry same model/session in place (up to 3 cycles recommended) before falling back.
  3. Fall back along the chain only after retry cycles exhaust or on genuine quota/400/E1/E5/unavailability.
  4. Remind parent orchestrator via non-command [Steer from Daemon] if EOF triggers direct fallback, without interrupting active turns.
  5. Restore preferred free models (heavy-free:max, fast-free:high) promptly once healthy.
- **Stats**: hitCount=0 · verifiedSessions=0 · source=human_authorized

---

## E7 — example-provider/fast-free: supports only thinkingLevel=high

- **Domain**: model-config
- **Trigger**: Dispatching example-provider/fast-free with default xhigh or stepping HTTP 400 downgrade xhigh → medium → low → minimal.
- **Anti-Trigger**: Other models (heavy-free default max, fast-alt default xhigh, paid-fallback); calls already passing thinkingLevel=high; or non-400 stream drops (use E6).
- **Symptom**: HTTP 400 invalid_request_error: level "xhigh"/"minimal" not supported, valid levels: high; downgrade ladder skips high and fails every step.
- **Root Cause**: models.json declares low/medium/high/xhigh with default xhigh, but upstream accepts only high.
- **Remediation**: 
  1. 1. Pin example-provider/fast-free default thinkingLevel and valid levels to ["high"]. 2. On valid levels: high HTTP 400, retry directly with high once instead of stepping xhigh → medium → low → minimal. 3. If seen at :xhigh/:medium/:low/:minimal, remind orchestrator via [Steer from Daemon] to align on next switch/resume; daemon fallback must pass thinkingLevel=high. 4. Keep sibling defaults distinct: heavy-free=max (E4), fast-alt=xhigh.
- **Stats**: hitCount=0 · verifiedSessions=0 · source=human_authorized

---

## Maintenance Conventions

- Tier-1 axioms must carry a non-empty `antiTrigger` boundary and stay under the 12_000-char rendered cap; merge, condense, or demote older axioms first when over limit.
- Autonomous promotion (`promoteToAxiom`) requires a Tier-2 case with `verifiedSessions >= 2 && hitCount >= 3` (max once per 15m per session); human-authorized promotion requires non-empty `directSteerEvidence`.
- Raw observations belong in Tier-3 `observations.jsonl` (rolling cap 500) and proposals belong in `proposals/<id>.md` under stateDir; never mix them into this playbook.
