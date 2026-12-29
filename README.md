# Enhancement Suite for Pi Agent

**English** | [简体中文](./README.zh-CN.md)

![version v0.10.3](https://img.shields.io/badge/version-v0.10.3-blue)
![MIT License](https://img.shields.io/badge/license-MIT-green)
![Pi 1.10+](https://img.shields.io/badge/Pi-1.10%2B-orange)

**One agent, one context window, one model — that is where real projects stall.** Enhancement Suite for Pi Agent turns Pi into a tree of collaborating agents with branch-scoped memory, surgical context compaction, and a background daemon that heals failures while you stay in control.

![Enhancement Suite for Pi Agent — delegation tree](docs/assets/hero-delegation-tree.svg)

**Jump to:** [30-Second Quick Start](#30-second-quick-start) · [Highlight 1](#highlight-1-tree-style-multi-agent-collaboration-and-real-time-control-plane) · [Highlight 2](#highlight-2-cross-branch-automated-memory-and-human-governed-branch-handbook) · [Highlight 3](#highlight-3-surgical-selective-range-compaction-and-agent-self-compaction) · [Highlight 4](#highlight-4-daemon-self-healing-and-safe-stop-guardrails) · [First 5 Minutes](#first-5-minutes-walkthrough) · [Advanced Setup](#advanced-setup) · [Commands & Shortcuts](#commands-and-shortcuts-reference)

## 30-Second Quick Start

1. Download the pre-built bundle for your language from [GitHub Release v0.10.3](https://github.com/chron1kle/enhancement-suite-for-pi-agent/releases/tag/v0.10.3):
   - **English (`en`)**: `enhancement-suite-for-pi-agent-v0.10.3-bundle-en.zip` or `enhancement-suite-for-pi-agent-v0.10.3-bundle-en.tar.gz`
   - **简体中文 (`zh`)**: `enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.zip` or `enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.tar.gz`
2. Extract the archive, then register the extracted `bundle` directory in one line in your Pi `settings.json`:

```json
{
  "packages": [
    "/path/to/enhancement-suite-for-pi-agent/bundle"
  ]
}
```

3. Restart Pi and type `/delegation on` to enable delegation mode in the current branch.

## Four Core Highlights

Each chapter follows the same shape: **pain point → solution → real micro-case → diagram**.

### Highlight 1: Tree-Style Multi-Agent Collaboration and Real-Time Control Plane

**Pain point.** A 20-file refactor plus an independent code review is too much for a single agent: it reviews its own work with the same blind spots, and when the model hits a 429 rate limit or stalls mid-run, the whole session sits there waiting.

**Solution.** Delegation Mode arranges workers as a live tree (orchestrator, worker, read-only reviewer) behind a real-time control plane. The Model Mixer overlay shows every session at a glance and lets you cycle thinking levels, pin a trusted model, and force-switch an active stream without losing your draft or task state. When the main session is idle, you can stage several follow-up instructions and have them prepended automatically to your next message.

**Real micro-case.** A cross-20-file refactor is delegated to a worker while a read-only agent reviews the diff with a different model. Mid-run, the active model hits a 429 rate limit or stalls: press `Shift+Alt+M` to open the Model Mixer, use `Alt+T` to switch the thinking level, `Alt+P` to pin the model you trust, and `Alt+R` to force-switch and recover the stream. While the main session is idle, press `Alt+Shift+Q` (or run `/hold`) to stage multiple follow-up instructions and have them sent with your next message.

![Model Mixer overlay](docs/assets/model-mixer-overlay.svg)

### Highlight 2: Cross-Branch Automated Memory and Human-Governed Branch Handbook

**Pain point.** The next morning, or on a new Git branch, you repeat the same project conventions and re-explain decisions that compaction, forks, or rewinds already wiped out.

**Solution.** Branch-scoped offline interaction memory and a live `[Branch Handbook]` travel with the branch. The handbook has six sections: the hot zone stays mounted in context while the cold zone folds automatically. Section 2 is `Active Decisions` and section 6 is the always-hot `Scheduling Policy` partition, which agents may edit cautiously (e.g. via `/delegation schedule-policy` or the Model Mixer). `Amended by user` entries are protected by a physical latch — the agent is strictly forbidden to edit them. When you need an old detail, `memory_query` retrieves it in two precise steps instead of stuffing everything back into the prompt.

**Real micro-case.** You switch to a feature branch the next morning and your conventions are already there — no re-briefing. Run `/handbook` to open and edit the six-section handbook directly: keep daily notes in the hot zone and let the exploration trail fold into the cold zone. Use `/delegation schedule-policy` to edit per-worker or default scheduling policy, and the Model Mixer `Alt+O` fallback ordering to reorder a worker's fallback chain (persisted and rehydrated across reloads). In the Agent Tree, press `Alt+H` to collapse/hide offline sessions and press it again to show them. When a past decision matters, a two-step `memory_query` (index / range / search → get) pulls back exactly the fragment you need.

![Branch Handbook and memory flow](docs/assets/handbook-memory-flow.svg)

### Highlight 3: Surgical Selective Range Compaction and Agent Self-Compaction

**Pain point.** Thirty rounds of troubleshooting detours push the context to 180k. A blanket compaction wipes the active working set and breaks the prefix KV-cache.

**Solution.** `/enhanced-tree` lets you visually pick only the middle trial-and-error span to fold, preserving the active working set and the prefix KV-cache. While child agents are in flight, physical pruning is recorded as a pseudo-compact and enters `Pending prune`, deferring convergence until everyone is idle so context boundaries are never broken. Background roles also run tiered self-compaction and three-phase context governance (`reflect_plan` / `execute` / `verify`) on their own.

**Real micro-case.** After 30 rounds of debugging, the context reaches 180k. Open `/enhanced-tree` and select only the middle detour range to fold: the current task state, latest tool outputs, and the KV-cache prefix stay intact. If a child agent is still running, the prune enters `Pending prune` and settles automatically once all workers and the main session are idle. Background daemon and orchestrator roles apply their own tiered self-compaction and three-phase context governance without babysitting.

![Selective range compaction](docs/assets/selective-compaction.svg)

### Highlight 4: Daemon Self-Healing and Safe Stop Guardrails

**Pain point.** Long unattended runs meet HTTP 502, rate limits, and a sneakier failure: an HTTP 200 reply that is just a polite greeting — the model degenerates and stops working while the process looks healthy.

**Solution.** A background Daemon watches worker health, recognizes HTTP 502 / rate-limit failures and HTTP 200 degeneration greetings, and automatically switches models and replays the turn. When you need to pause or investigate, `/freeze` closes a 0-token soft pause gate and freezes the logical clock and model cooldown timers (`/unfreeze` restores them with stagger). When something goes truly wrong, `/stop` is the override brake: soft graceful wind-down or a `force` hard stop.

**Real micro-case.** A worker stalls on an upstream HTTP 502 while another returns a pure "hello, how can I help?" HTTP 200 reply. The Daemon detects both, switches to the next healthy model, and replays. You step away from the desk: `/freeze` holds new turns and timers without burning tokens; back at the keyboard, `/unfreeze 2` resumes smoothly. If a runaway task needs an immediate halt, `/stop force` stops it right away and `/stop clear` resets the stop latches.

## First 5 Minutes Walkthrough

1. **`/delegation on`** — enable delegation mode for the current branch and let the main session act as orchestrator.
2. **`Ctrl+Alt+O`** — expand and focus the live sessions tree, then press `Enter` on a child node to enter its fullscreen session view and observe or interact with that worker.
3. **`/handbook`** — open the branch live handbook, inspect the six sections, and add or edit your project conventions.
4. **`/enhanced-tree`** — browse the session tree, select a middle range to fold, and try a pseudo-compaction without touching the active working set.

## Advanced Setup

### Build from Source

The `bundle/` directory is a build artifact (ignored by git and not committed). Clone the `publish` branch and build the single-directory bundle for your language:

```bash
git clone -b publish https://github.com/chron1kle/enhancement-suite-for-pi-agent.git
cd enhancement-suite-for-pi-agent
npm install

# English (default)
npm run build:dev -- --locale=en
npm run promote
npm run build:bundle -- --locale=en

# Simplified Chinese
npm run build:dev -- --locale=zh
npm run promote
npm run build:bundle -- --locale=zh

# Or use the environment variable (PI_SUITE_LOCALE=en|zh):
PI_SUITE_LOCALE=zh npm run build:dev && PI_SUITE_LOCALE=zh npm run promote && PI_SUITE_LOCALE=zh npm run build:bundle
```

Then register the generated `<repo>/bundle` directory in your Pi `settings.json`, exactly as in the 30-second quick start. Optional checks: `npm run typecheck` and `npm test`.

### macOS Terminal Note

In VS Code's integrated terminal on macOS, enable Meta/Alt key reporting so `Alt+T`, `Alt+P`, `Alt+R`, and `Alt+Shift+Q` reach Pi instead of producing special characters:

```json
{
  "terminal.integrated.macOptionIsMeta": true
}
```

### Minimal `profile.local.json`

To customize the models used by the delegation policy, place a `profile.local.json` in your profile directory and replace the neutral placeholders with your own provider and model names:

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

### Subpackages

| Package | Responsibility |
|---|---|
| `intersession-bridge` | Runs multiple Pi workers in parallel, provides the live session tree overlay and Model Mixer, and recovers automatically when a model or API call fails. |
| `delegation-mode` | Manages orchestration policies, role-based system prompts, data-driven model scheduling, and the background observer daemon. |
| `branch-memory` | Maintains branch-synchronized offline interaction memory and the live `HANDBOOK.md` so decisions survive forks, rewinds, and compaction. |
| `self-compaction` | Gives the agent selective folding, three-phase workflow governance (`reflect_plan` / `execute` / `verify`), and structured task archiving. |
| `enhanced-tree` | Browses long sessions in an interactive tree selector, runs selective range compaction / pseudo-compaction, and physically prunes bloated JSONL session files. |

### Honest Compatibility Note

- **Fully tested and verified stable on Pi `1.10.0`.**
- **Architecture and protocol-compatible with Pi `1.11.0`.**

> Upstream Pi has no `1.10.1` release tag; it iterated directly from `1.10.0` to `1.11.0`.

## Commands and Shortcuts Reference

<details>
<summary>Full slash command list and keyboard shortcuts cheat sheet</summary>

### Slash Commands

| Command | Purpose |
|---|---|
| `/delegation help` | Manage delegation mode, worker status, model mixer, and task controls (`on`, `off`, `status`, `bind`, `unbind`, `gc`, `model`, `freeze`, `stop`, ...) |
| `/hold help` | Stage follow-up messages while the main session is idle and auto-prepend them on your next send (`list`, `pop`, `clear`) |
| `/handbook help` | Open, inspect, edit, or garbage-collect the live branch `HANDBOOK.md` |
| `/enhanced-tree help` | Open the interactive session tree navigator and range compaction tools |
| `/enhanced-compact` | Compact a selected range inside the current session (`<startId> <endId> [--no-prune]`) |
| `/self-compact` | Inspect or undo self-compaction folds |
| `/freeze help` | Close the 0-token soft pause gate and freeze the logical clock and timers (`on`, `off`, `toggle`, `status`, `staggerSec`) |
| `/unfreeze` | Release the soft pause gate with optional stagger (`/unfreeze [staggerSec]`) |
| `/stop help` | Soft-stop, force-stop, or clear stop latches on active delegation workers (`soft`, `force`, `clear`) |
| `/axioms` | Inspect active orchestration axioms and policy rules |

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Alt+O` | Open/expand the live delegation and sessions tree overlay; toggle tree/editor focus (press `Enter` on a child node for its fullscreen view) |
| `Shift+Alt+M` | Open the interactive Model Mixer overlay |
| `Alt+H` | Toggle hiding/showing all offline sessions in the Sessions Tree |
| `Alt+T` | Cycle the thinking level inside the Model Mixer |
| `Alt+P` | Toggle model pin inside the Model Mixer |
| `Alt+R` | Force recover / switch the active stream inside the Model Mixer |
| `Alt+Shift+Q` | Hold-and-prepend draft staging (equivalent to `/hold`) |
| `Ctrl+Alt+T` | Open the Enhanced Tree navigator |

</details>
