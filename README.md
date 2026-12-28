# Enhancement Suite for Pi Agent

An extensions package for Pi Agent, enhancing its multi-agents coordination capability, including delegation, branch-scoped memory, self-compaction, segmented compaction tree, and daemon resilience.

## What's Included

| Extension | What problem it solves |
|---|---|
| **`intersession-bridge`** | Run multiple Pi workers in parallel, delegate tasks, inspect a live session tree overlay, and recover automatically when a model or API call hits an error. |
| **`delegation-mode`** | Manage orchestration policies, role-based system prompts, data-driven model scheduling, and a background observer daemon that watches worker health. |
| **`branch-memory`** | Keep a branch-synchronized offline interaction memory and a live `HANDBOOK.md` project guide so important decisions survive forks, rewinds, and compaction. |
| **`self-compaction`** | Let the agent selectively fold noisy earlier steps, manage a three-phase workflow (`reflect_plan` / `execute` / `verify`), and archive finished tasks to save context. |
| **`enhanced-tree`** | Browse long sessions in an interactive tree selector, run pseudo-compaction on middle ranges, and physically prune bloated JSONL session files. |

## 1-Minute Quick Start

Choose either option below, then add the `bundle` directory path to your Pi `settings.json` (either under `"packages"` or `"extensions"` — both support this single directory):

### Option A — Download Pre-built Bundle from GitHub Releases (Recommended)

Download the pre-built `v0.10.2` bundle archive for your preferred language from [GitHub Releases](https://github.com/chron1kle/enhancement-suite-for-pi-agent/releases) and extract it locally:

- **English (`en`)**: `enhancement-suite-for-pi-agent-v0.10.2-bundle-en.zip` or `enhancement-suite-for-pi-agent-v0.10.2-bundle-en.tar.gz`
- **Chinese (`zh`)**: `enhancement-suite-for-pi-agent-v0.10.2-bundle-zh.zip` or `enhancement-suite-for-pi-agent-v0.10.2-bundle-zh.tar.gz`

Then point Pi directly at the extracted `bundle` folder using the `settings.json` snippet below.

### Option B — Clone & Build from Source

Because `bundle/` is a build artifact (listed in `.gitignore` and not committed to the repo), clone the `publish` branch and build the single-directory bundle locally first (defaults to `--locale=en`; pass `--locale=zh` or set `PI_SUITE_LOCALE=zh` for the Chinese build):

```bash
git clone -b publish https://github.com/chron1kle/enhancement-suite-for-pi-agent.git
cd enhancement-suite-for-pi-agent
npm install && npm run build:dev -- --locale=en && npm run promote && npm run build:bundle -- --locale=en
# Chinese build:
# npm run build:dev -- --locale=zh && npm run promote && npm run build:bundle -- --locale=zh
# or: PI_SUITE_LOCALE=zh npm run build:dev && PI_SUITE_LOCALE=zh npm run promote && PI_SUITE_LOCALE=zh npm run build:bundle
```

Then add the generated `<repo>/bundle` path to your Pi `settings.json`:

```json
{
  "packages": [
    "/path/to/enhancement-suite-for-pi-agent/bundle"
  ]
}
```

### Optional: Minimal `profile.local.json`

To customize which models the delegation policy uses, place a `profile.local.json` in your own profile directory and replace the placeholders with your configured providers and models:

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

## Honest Compatibility Note

- **Fully tested and verified stable on Pi `1.10.0`.**
- **Architecture and protocol-compatible with Pi `1.11.0`.**

> *Note:* Upstream Pi jumped directly from `v1.10.0` to `v1.11.0` with no `v1.10.1` release tag.

## Commands & Keyboard Shortcuts Cheat Sheet

### Slash Commands

| Command | Purpose |
|---|---|
| `/delegation help` | Manage multi-agent delegation, worker status, model mixer, and task controls |
| `/hold help` | Queue follow-up messages while the main session is idle and auto-prepend them on your next send (`pop`, `clear`, `list`) |
| `/handbook help` | Open, inspect, or garbage-collect the live branch `HANDBOOK.md` |
| `/enhanced-tree help` | Open the interactive session tree navigator and range compaction tools |
| `/enhanced-compact` | Run selective range compaction inside the current session |
| `/self-compact` | Inspect or undo self-compaction folds |
| `/freeze help` | Pause delegation timers and background scheduling safely |
| `/unfreeze` | Resume paused delegation timers with optional stagger |
| `/stop help` | Soft-stop, force-stop, or clear active delegation workers |
| `/axioms` | Inspect active orchestration axioms and policy rules |

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Alt+O` | Open the live delegation & sessions tree overlay |
| `Ctrl+Alt+M` | Open the interactive Model Mixer overlay |
| `Alt+T` | Cycle thinking level (`Auto` / model cap) inside the Model Mixer |
| `Alt+P` | Toggle model pin inside the Model Mixer |
| `Alt+R` | Force recover / switch active stream inside the Model Mixer |
| `Alt+Shift+Q` | Hold-and-Prepend draft staging (fullscreen sub-view is entered via the sessions tree selector, no standalone shortcut) |
| `Ctrl+Alt+T` | Open the Enhanced Tree navigator |

> **macOS VS Code terminal note:** Set `"terminal.integrated.macOptionIsMeta": true` in VS Code settings so `Alt+T`, `Alt+P`, `Alt+R`, and `Alt+Shift+Q` are delivered as Meta/Alt shortcuts instead of special characters.

## Building from Source

```bash
npm run typecheck
npm run build:dev -- --locale=en   # or --locale=zh (or PI_SUITE_LOCALE=zh)
npm run promote
npm run build:bundle -- --locale=en
npm test
PI_SUITE_VERIFY_FINAL=1 npm run verify:pi-compat
```

`npm run build:bundle` outputs a deterministic, self-contained `bundle/` directory (including `bundle/package.json`, `bundle/LICENSE`, all five extensions' `dist/` builds, and static daemon knowledge assets, with zero build metadata or runtime state files).

## License

[MIT](./LICENSE) © 2026 chron1kle