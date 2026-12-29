/**
 * English message dictionary for intersession-bridge.
 * Protocol markers (e.g. [Direct-Steer], [ask_user], [STOP REQUESTED],
 * [SPLIT_CHALLENGE], [后台任务完成], [Task #...]) must stay invariant
 * across locales; only natural-language display text is translated.
 */

const SUBCOMMAND_HELP = {
  on: {
    desc: "Enable delegation mode (auto-creates on a branch with no history, or supports resume / new epoch when history exists).",
    syntax: "/{cmd} on [resume|renew]",
    examples: "/{cmd} on  |  /{cmd} on resume  |  /{cmd} on renew",
    notes: "Available only when the main session is idle and holds the write lease; reuses existing branch state by default.",
  },
  renew: {
    desc: "Reset delegation state for the current branch with a fresh epoch (does not reuse workers from the old epoch).",
    syntax: "/{cmd} on renew",
    examples: "/{cmd} on renew",
    notes: "Equivalent to /delegation on renew; requires idle state and the write lease.",
  },
  resume: {
    desc: "Resume existing delegation state and offline workers for the current branch.",
    syntax: "/{cmd} on resume",
    examples: "/{cmd} on resume",
    notes: "Equivalent to /delegation on resume; requires idle state and the write lease.",
  },
  pause: {
    desc: "Soft pause gate alias: blocks new turns and freezes the logical clock.",
    syntax: "/{cmd} pause [on|off|toggle|status] [staggerSec]",
    examples: "/{cmd} pause on  |  /{cmd} pause status",
    notes: "Equivalent to /{cmd} freeze; state changes require the write lease.",
  },
  off: {
    desc: "Leave delegation mode and restore normal foreground tools.",
    syntax: "/{cmd} off",
    examples: "/{cmd} off",
    notes: "Available only when the main session is idle and holds the write lease.",
  },
  status: {
    desc: "Actively verify worker status and display delegation mode, epoch and task summary.",
    syntax: "/{cmd} status [worker]",
    examples: "/{cmd} status  |  /{cmd} status worker-1",
    notes: "Read-only; safe to run at any time while streaming or in a read-only secondary window.",
  },
  takeover: {
    desc: "Take over the single-writer lease of the current session file from another live process.",
    syntax: "/{cmd} takeover",
    examples: "/{cmd} takeover",
    notes: "The only way to regain write access from a read-only secondary window; unavailable without a persisted sessionFile.",
  },
  errors: {
    desc: "Inspect, test, set, reset or interactively edit error routing rules.",
    syntax: "/{cmd} errors list|test|set|reset|edit",
    examples: "/{cmd} errors list  |  /{cmd} errors edit",
    notes: "Query is allowed while streaming; set/reset/edit require the write lease.",
  },
  history: {
    desc: "Read online or local JSONL session history of a worker.",
    syntax: "/{cmd} history <worker> [limit=20 offset=0 since=... role=assistant onlyErrors includeTools]",
    examples: "/{cmd} history worker-1 limit=30 onlyErrors",
    notes: "Read-only; safe while streaming or in a read-only secondary window.",
  },
  expand: {
    desc: "Adjust the expanded state and visible line count of the below-editor Sessions Tree.",
    syntax: "/{cmd} expand [on|off|1..20]",
    examples: "/{cmd} expand on  |  /{cmd} expand 8",
    notes: "Read-only; Ctrl+Alt+O toggles tree/editor focus.",
  },
  bind: {
    desc: "Bind or resume a worker runtime instance.",
    syntax: "/{cmd} bind name=<worker> cwd=<path> [backend=<id>] [profile=<id>] [session=<path>] [model=...] [thinking=...] [tools=...]",
    examples: "/{cmd} bind name=worker-1 cwd=. profile=worker",
    notes: "Requires delegation mode enabled, idle state, and the write lease.",
  },
  unbind: {
    desc: "Stop and unbind a worker; defaults to discard (irreversible), with suspend available for later resume.",
    syntax: "/{cmd} unbind <worker> [discard|suspend]",
    examples: "/{cmd} unbind worker-1 suspend",
    notes: "Resident nodes are protected from discard; requires idle state and the write lease.",
  },
  discard: {
    desc: "Irreversibly archive specified or all offline(suspended) workers as offline(discarded).",
    syntax: "/{cmd} discard <worker...|all>",
    examples: "/{cmd} discard worker-1  |  /{cmd} discard all",
    notes: "Irreversible; resident nodes are skipped; requires idle state and the write lease.",
  },
  model: {
    desc: "Open the interactive multi-session Model Mixer overlay.",
    syntax: "/{cmd} model",
    examples: "/{cmd} model",
    notes: "Available while streaming; shortcut Shift+Alt+M opens it directly. Alt+O toggles dual-tier fallback ordering (Ctrl+S/Alt+S saves the current instance, Ctrl+Shift+S/Alt+Shift+S overwrites the profile chain after confirmation).",
  },
  "schedule-policy": {
    desc: "Open the Scheduling Policy editor overlay for the default template and all eligible orchestrators.",
    syntax: "/{cmd} schedule-policy",
    examples: "/{cmd} schedule-policy",
    notes: "Available while streaming; editing requires the write lease. Slot 0 is the persistent Default Template; Ctrl+S/Alt+S saves the current target, Ctrl+Shift+S/Alt+Shift+S overwrites siblings (or all from Default Template), Ctrl+Shift+A/Alt+Shift+A overwrites all eligible orchestrators after confirmation.",
  },
  answer: {
    desc: "Answer or cancel a pending ask_user / UI question for a worker.",
    syntax: "/{cmd} answer <worker> <answer> [requestId=<id>] [--cancel]",
    examples: "/{cmd} answer worker-1 yes  |  /{cmd} answer worker-1 --cancel",
    notes: "Available while streaming; requires the write lease.",
  },
  "direct-steer": {
    desc: "Send an immediate corrective steer to an in-flight, unsettled worker and notify ancestor nodes.",
    syntax: "/{cmd} direct-steer <worker> <instruction>",
    examples: "/{cmd} direct-steer worker-1 Focus on unit tests only",
    notes: "Available while streaming; targets in-flight nodes only and requires the write lease.",
  },
  delete: {
    desc: "Delete delegation state for the current branch and corresponding worker session files.",
    syntax: "/{cmd} delete [--confirm]",
    examples: "/{cmd} delete --confirm",
    notes: "High-risk irreversible operation; requires idle state and the write lease.",
  },
  gc: {
    desc: "Reclaim offline workers, terminal tasks and orphaned session files.",
    syntax: "/{cmd} gc [workers...] [discarded|all] [ignore-branches] [keep-files] [keep-tasks] [preview] [force]",
    examples: "/{cmd} gc preview  |  /{cmd} gc discarded force",
    notes: "Use preview first; requires idle state and the write lease.",
  },
  freeze: {
    desc: "Close the soft pause gate (0-token local block of new turns and frozen logical clock).",
    syntax: "/{cmd} freeze [on|off|toggle|status] [staggerSec]",
    examples: "/{cmd} freeze on  |  /{cmd} freeze status",
    notes: "Equivalent to the standalone /freeze command; available while streaming, changes require the write lease.",
  },
  unfreeze: {
    desc: "Open the soft pause gate and release waiting requests with staggerSec spacing.",
    syntax: "/{cmd} unfreeze [staggerSec]",
    examples: "/{cmd} unfreeze 2.5",
    notes: "Equivalent to /freeze off; available while streaming, changes require the write lease.",
  },
  stop: {
    desc: "Pause active workers without aborting tasks (soft graceful wind-down / force hard stop / clear reset latches).",
    syntax: "/{cmd} stop [force|clear]",
    examples: "/{cmd} stop  |  /{cmd} stop force  |  /{cmd} stop clear",
    notes: "Equivalent to the standalone /stop command; available while streaming, changes require the write lease.",
  },
} as const;

export const en = {
  help: {
    labels: {
      help: "Help",
      intro: "【Overview】",
      syntax: "【Syntax】",
      examples: "【Common Examples】",
      notes: "【State Restrictions & Notes】",
      shortcuts: "【Shortcuts】",
      syntaxAndSubcommands: "【Syntax & Subcommands】",
    },
    subcommandTitle: (cmd: string, sub: string): string => `/${cmd} ${sub} — Help`,
    delegationTitle: (cmd: string): string => `/${cmd} — Delegation control plane help`,
    delegationIntro:
      "Manage cross-session worker binding, status observation, pause gating, model mixing, error routing and garbage collection.",
    delegationSyntaxLines: (cmd: string): string[] => [
      `  /${cmd} on [resume|renew]  |  /${cmd} off  |  /${cmd} status [worker]  |  /${cmd} takeover  |  /${cmd} renew | resume | pause`,
      `  /${cmd} bind name=<w> cwd=<dir> [backend=...] [profile=...]  |  /${cmd} unbind <w> [discard|suspend]  |  /${cmd} discard <w...|all>`,
      `  /${cmd} history <w> [...]  |  /${cmd} expand [on|off|1..20]  |  /${cmd} model  |  /${cmd} schedule-policy  |  /${cmd} errors list|test|set|reset|edit|help`,
      `  /${cmd} answer <w> <text> [requestId=...] [--cancel]  |  /${cmd} direct-steer <w> <instruction>  |  /${cmd} resident restart|reset|status`,
      `  /${cmd} freeze [on|off|toggle|status] [sec]  |  /${cmd} unfreeze [sec]  |  /${cmd} stop [soft|force|clear]  |  /axioms`,
      `  /${cmd} gc [workers...] [discarded|all] [preview] [force]  |  /${cmd} delete [--confirm]`,
      `  /${cmd} help | --help | -h  |  /${cmd} <subcmd> help`,
    ],
    delegationShortcuts:
      "Ctrl+Alt+O switch tree/editor focus · Shift+Alt+M Model Mixer (Alt+T thinking / Alt+P pin / Alt+R recover / Alt+O fallback order) · Alt+H toggle offline sessions in tree · Alt+Shift+Q stash draft (/hold)",
    delegationExamples: (cmd: string): string =>
      `【Common Examples】/${cmd} on  |  /${cmd} status  |  /${cmd} gc preview  |  /${cmd} bind help`,
    delegationNotes:
      "【State Restrictions & Notes】help/status/history/expand are available while streaming and in read-only secondary windows; model/answer/direct-steer/errors are available while streaming; all other mutating operations require idle state and the write lease (run takeover in secondary windows first).",
    subcommands: SUBCOMMAND_HELP,
    residentSubcommand: (rName: string, cmd: string) => ({
      desc: `Inspect, restart or reset resident node (${rName}).`,
      syntax: `/${cmd} ${rName} restart|reset|status [worker]`,
      examples: `/${cmd} ${rName} status  |  /${cmd} ${rName} restart`,
      notes: "status is read-only; restart/reset require the write lease.",
    }),
    freeze: [
      "/freeze — Soft pause gate help",
      "【Overview】Locally close/open the soft pause gate at 0-token cost and freeze the PauseAwareTimer logical clock to avoid spinning or burst rate limits.",
      "【Syntax & Subcommands】/freeze [on|off|toggle|status|help|--help|-h] [staggerSec]",
      "【Shortcuts】No dedicated hotkey (pair with /unfreeze for quick recovery).",
      "【Common Examples】/freeze on  |  /freeze status  |  /freeze off 2.5",
      "【State Restrictions & Notes】staggerSec ranges 1..15 seconds; help/status are read-only safe; on/off/toggle require the write lease.",
    ],
    unfreeze: [
      "/unfreeze — Release soft pause gate help",
      "【Overview】Semantic alias of /freeze off: reopens the soft pause gate and releases waiting requests with staggered spacing.",
      "【Syntax & Subcommands】/unfreeze [staggerSec|help|--help|-h]",
      "【Shortcuts】No dedicated hotkey.",
      "【Common Examples】/unfreeze  |  /unfreeze 3",
      "【State Restrictions & Notes】staggerSec ranges 1..15 seconds; help is read-only safe; execution requires the write lease.",
    ],
    stop: [
      "/stop — Graceful/force pause active workers help",
      "【Overview】Pause active worker progress without marking the underlying task terminal, so a human can intervene and continue steering or resume.",
      "【Syntax & Subcommands】/stop [soft|force|clear|help|--help|-h]",
      "【Shortcuts】No global hotkey (two-stage Ctrl+C inside a child view only aborts the currently viewed child worker).",
      "【Common Examples】/stop  |  /stop force  |  /stop clear",
      "【State Restrictions & Notes】help is read-only safe; soft/force/clear require the write lease. Default mode is soft.",
    ],
    hold: [
      "/hold — Main-session prepend hold queue help",
      "【Overview】Stash a draft while idle and automatically prepend it before the next interactive regular message (survives /reload via branch persistence).",
      "【Syntax & Subcommands】/hold [text | pop | clear | list | help | --help | -h]",
      "【Shortcuts】Alt+Shift+Q quickly stashes the main editor draft (allowed when a full-screen child view or mixer is open; Alt+Q is intentionally unregistered to avoid the system queue dequeue shortcut).",
      "【Common Examples】/hold  |  /hold Check typecheck first  |  /hold list  |  /hold pop  |  /hold clear",
      "【State Restrictions & Notes】help/list are read-only safe and never enqueue; enqueue and pop require idle state and the write lease; inputs starting with / or ! and non-interactive sources are skipped; also works when delegation mode is off.",
    ],
  },
  commands: {
    delegationDescription: "Delegation control plane (/delegation on|off|status|help)",
    freezeDescription: "Soft pause gate (0-token frozen logical clock): /freeze [on|off|toggle|status|help] [staggerSec]",
    unfreezeDescription: "Open soft pause gate and release with stagger (alias of /freeze off): /unfreeze [staggerSec|help]",
    stopDescription: "Pause active workers without aborting tasks: /stop [soft|force|clear|help]",
    holdDescription: "Main-session prepend hold queue (enqueue while idle): /hold [text | pop | clear | list | help]",
  },
  mixer: {
    shortcutHint:
      "Tab/Shift+Tab · Alt+T think · Alt+P pin · Alt+R recover · Alt+O fallback order · Enter · Esc · Shift+Alt+M",
    tabHint: "Tab/Shift+Tab",
    filterEmpty: (total: number): string => `Filter: (type to filter) · ${total} models`,
    filterActive: (query: string, matched: number, total: number): string =>
      `filter: ${query} · ${matched}/${total} models`,
    columns: {
      pri: "PRI",
      model: "MODEL",
      thinking: "THINKING",
      state: "STATE/FLAGS",
      usage: "USAGE",
    },
    recoverOnlyPiRpc: "Alt+R applies only to active pi-rpc child sessions",
    pinNa: "Pin is N/A for root and agy-cli sessions",
    pinSaved: (pin: boolean): string => `Pin: ${pin ? "ON" : "OFF"} (saved)`,
    readOnly: "Session is in read-only secondary mode. Run /delegation takeover first.",
    fallbackTitle: "Fallback Order",
    fallbackHint:
      "Alt+O exit · Enter/Space toggle · Ctrl+S/Alt+S save instance · Ctrl+Shift+S/Alt+Shift+S save profile · Esc close",
    fallbackUnsaved: "Unsaved changes",
    fallbackSavedWorker: (name: string): string => `${name}: fallback order saved for this instance`,
    fallbackSavedProfile: (profile: string): string => `${profile}: fallback chain saved for entire profile`,
    fallbackConfirmTitle: "Overwrite entire profile fallback chain?",
    fallbackConfirmSummary:
      "This will replace the fallback chain for every worker sharing the current profile. Continue?",
  },
  confirmModal: {
    confirm: "Confirm (Continue)",
    cancel: "Cancel (Return)",
    hint: "↑/↓/Tab switch · Enter confirm · Esc cancel",
  },
  tree: {
    offlineHidden: (count: number): string => `offline hidden (${count})`,
    hideHint: "Alt+H hide offline",
    showHint: "Alt+H show offline",
  },
  schedulePolicy: {
    defaultTemplateTitle: "Scheduling Policy — Default Template",
    defaultTemplateTab: "Default Template",
    workerTitle: (name: string, profile: string): string =>
      `Scheduling Policy — ${name} [${profile}]`,
    unsavedBadge: "Unsaved changes",
    unsavedHint: "Unsaved changes",
    savedHint: "Saved",
    saving: "Saving…",
    readOnly: "Session is in read-only secondary mode. Run /delegation takeover first.",
    noTargets: "No eligible orchestrators found",
    tabHint: "Tab/Shift+Tab or Alt+←/→ switch target · ↑/↓/←/→ move · Enter newline · PgUp/PgDn scroll",
    defaultShortcutHint:
      "Ctrl+S/Alt+S save default template · Ctrl+Shift+S/Alt+Shift+S overwrite all eligible orchestrators · Esc close",
    workerShortcutHint:
      "Ctrl+S/Alt+S save current · Ctrl+Shift+S/Alt+Shift+S overwrite siblings · Ctrl+Shift+A/Alt+Shift+A overwrite all · Esc close",
    unsavedTitle: "Discard unsaved changes?",
    unsavedExitSummary: "There are unsaved changes. Discard them and close the panel?",
    unsavedSwitchSummary: "There are unsaved changes. Discard them and switch targets?",
    overwriteAllTitle: "Overwrite all eligible orchestrators?",
    overwriteAllSummary:
      "This will overwrite the Scheduling Policy section of every eligible orchestrator (online and offline(suspended)). Continue?",
    overwriteSiblingsTitle: "Overwrite sibling orchestrators?",
    overwriteSiblingsSummary:
      "This will overwrite the Scheduling Policy section of all eligible sibling orchestrators under the same parent. Continue?",
    charLimitError: (got: number, max: number): string =>
      `HANDBOOK.md exceeds ${max} character limit (would be ${got}).`,
    savedDefault: (chars: number): string => `Default template saved (${chars} chars).`,
    savedWorker: (name: string, chars: number): string => `${name}: Scheduling Policy saved (${chars} chars).`,
    overwritten: (count: number): string => `Overwrote ${count} orchestrator(s).`,
    saveFailed: (err: string): string => `Save failed: ${err}`,
  },
  tuiBanner: {
    slashDisabled: (rootActor: string): string =>
      `Slash commands are disabled in child sessions; switch back to ${rootActor} in the tree below`,
    childUnavailable: "Current child session is unavailable; switch back to a parent session",
    directInputUnsupported: "Current child session does not support direct input",
    directInputDisabled: (reason: string, rootActor: string): string =>
      `${reason}; switch back to parent/${rootActor} to handle it`,
    draftCleared: "Cleared current input draft",
    abortedTask: (activeTarget: string): string => `Aborted running task of ${activeTarget}`,
    abortFailed: (err: string): string => `Abort failed: ${err}`,
    noRunningTask: "No running task in current child session",
  },
  worker: {
    softStopDirective:
      "[STOP REQUESTED] Please gracefully wind down the current step and pause progress immediately: stop issuing new tool calls, preserve current state, briefly report completed work, remaining items and where you stopped, then wait quietly for further instructions (do not resume or start new tasks on your own).",
    contextGuidance: {
      disposable: (text: string): string => `- Discardable / foldable clues: ${text}`,
      retain: (text: string): string => `- Key information to retain: ${text}`,
      note: (text: string): string => `- Additional suggestion: ${text}`,
      disclaimer: "(Non-binding soft suggestion; use your own judgment on site.)",
    },
    taskPrompt: {
      goal: (goal: string): string => `- Task goal: ${goal}`,
      scope: (scope: string): string => `- Scope & context: ${scope}`,
      noScope: "Not explicitly specified; keep to the minimal necessary scope",
      constraints: (joined: string): string => `- Constraints: ${joined}`,
      noConstraints: "None",
      acceptance: (joined: string): string => `- Acceptance criteria: ${joined}`,
      taskKind: (kind: string): string => `- Task boundary type: ${kind}`,
      unitRationale: (rationale: string): string =>
        `- Indivisibility rationale (information + acceptance closure): ${rationale}`,
      artifactPath: (path: string): string => `- Artifact path: ${path}`,
      workStyle:
        "- Working style: Understand the requirements, then implement and verify directly; pause to ask only on genuine ambiguity or irreversible/destructive operations.",
      finalReply:
        "- Final reply: State the conclusion, changed paths, verification commands and real results, and residual risks in natural language; do not emit protocol markers or machine-report formats.",
    },
    housekeeping: {
      intro:
        "This is t1 settlement housekeeping (silent housekeeping): tidy context as needed; do not send business reports or repeat summaries to the parent.",
      outro:
        "When done, quietly finish this turn and return to idle waiting state; do not continue executing old business actions.",
    },
    splitChallenge: {
      rejection:
        "[SPLIT_CHALLENGE] The single-task split-challenge limit of 1 round is exhausted. Follow the parent's final adjudication and proceed with current context; do not raise another split challenge.",
      notice:
        "⛔ [SPLIT_CHALLENGE] The single-task split-challenge limit of 1 round is exhausted; rejected directly by the kernel",
      parentNotice: (taskId: string, round: number): string =>
        `[SPLIT_CHALLENGE] Round ${round} split challenge for task #${taskId} was rejected by the kernel (single-task limit: 1 round); follow the final adjudication and proceed.`,
    },
    crashDetected:
      "Detected an abnormal previous exit; historical nodes were safely suspended. Enter /delegation on to resume as needed",
  },
  workerTools: {
    freeTextSuffix: " (free text)",
    freeTextHint: " (you may reply with any text)",
    backgroundJobDone: (
      label: string,
      jobId: string,
      exitCode: string | number | null | undefined,
      logPath: string,
    ): string =>
      `[后台任务完成] ${label} exit=${exitCode ?? "unknown"} log=${logPath}. Use bg_status(jobId: "${jobId}") to inspect output.`,
  },
  index: {
    askUserHint:
      "Reply with worker_answer(worker, answer, requestId) or /delegation answer <worker> <answer>; cancel can dismiss the question.",
    delegationModeBlocked: (toolName: string): string =>
      `Delegation Mode: ${toolName} cannot be called directly; delegate to a bound worker via delegate_task.`,
    delegationModeBlockedShell: (command: string): string =>
      `Delegation Mode forbids foreground shell: ${command}`,
    delegationControlLine: (cmd: string): string =>
      `Delegation control plane: /${cmd} on|off|status|takeover|errors|history|expand|bind|unbind|discard|resident|model|schedule-policy|answer|direct-steer|freeze|unfreeze|stop|gc|delete|help|/axioms`,
  },
} as const;

export type Messages = {
  help: {
    labels: {
      help: string;
      intro: string;
      syntax: string;
      examples: string;
      notes: string;
      shortcuts: string;
      syntaxAndSubcommands: string;
    };
    subcommandTitle: (cmd: string, sub: string) => string;
    delegationTitle: (cmd: string) => string;
    delegationIntro: string;
    delegationSyntaxLines: (cmd: string) => string[];
    delegationShortcuts: string;
    delegationExamples: (cmd: string) => string;
    delegationNotes: string;
    subcommands: Record<
      string,
      { desc: string; syntax: string; examples: string; notes: string }
    >;
    residentSubcommand: (
      rName: string,
      cmd: string,
    ) => { desc: string; syntax: string; examples: string; notes: string };
    freeze: readonly string[];
    unfreeze: readonly string[];
    stop: readonly string[];
    hold: readonly string[];
  };
  commands: {
    delegationDescription: string;
    freezeDescription: string;
    unfreezeDescription: string;
    stopDescription: string;
    holdDescription: string;
  };
  mixer: {
    shortcutHint: string;
    tabHint: string;
    filterEmpty: (total: number) => string;
    filterActive: (query: string, matched: number, total: number) => string;
    columns: {
      pri: string;
      model: string;
      thinking: string;
      state: string;
      usage: string;
    };
    recoverOnlyPiRpc: string;
    pinNa: string;
    pinSaved: (pin: boolean) => string;
    readOnly: string;
    fallbackTitle: string;
    fallbackHint: string;
    fallbackUnsaved: string;
    fallbackSavedWorker: (name: string) => string;
    fallbackSavedProfile: (profile: string) => string;
    fallbackConfirmTitle: string;
    fallbackConfirmSummary: string;
  };
  confirmModal: {
    confirm: string;
    cancel: string;
    hint: string;
  };
  tree: {
    offlineHidden: (count: number) => string;
    hideHint: string;
    showHint: string;
  };
  schedulePolicy: {
    defaultTemplateTitle: string;
    defaultTemplateTab: string;
    workerTitle: (name: string, profile: string) => string;
    unsavedBadge: string;
    unsavedHint: string;
    savedHint: string;
    saving: string;
    readOnly: string;
    noTargets: string;
    tabHint: string;
    defaultShortcutHint: string;
    workerShortcutHint: string;
    unsavedTitle: string;
    unsavedExitSummary: string;
    unsavedSwitchSummary: string;
    overwriteAllTitle: string;
    overwriteAllSummary: string;
    overwriteSiblingsTitle: string;
    overwriteSiblingsSummary: string;
    charLimitError: (got: number, max: number) => string;
    savedDefault: (chars: number) => string;
    savedWorker: (name: string, chars: number) => string;
    overwritten: (count: number) => string;
    saveFailed: (err: string) => string;
  };
  tuiBanner: {
    slashDisabled: (rootActor: string) => string;
    childUnavailable: string;
    directInputUnsupported: string;
    directInputDisabled: (reason: string, rootActor: string) => string;
    draftCleared: string;
    abortedTask: (activeTarget: string) => string;
    abortFailed: (err: string) => string;
    noRunningTask: string;
  };
  worker: {
    softStopDirective: string;
    contextGuidance: {
      disposable: (text: string) => string;
      retain: (text: string) => string;
      note: (text: string) => string;
      disclaimer: string;
    };
    taskPrompt: {
      goal: (goal: string) => string;
      scope: (scope: string) => string;
      noScope: string;
      constraints: (joined: string) => string;
      noConstraints: string;
      acceptance: (joined: string) => string;
      taskKind: (kind: string) => string;
      unitRationale: (rationale: string) => string;
      artifactPath: (path: string) => string;
      workStyle: string;
      finalReply: string;
    };
    housekeeping: {
      intro: string;
      outro: string;
    };
    splitChallenge: {
      rejection: string;
      notice: string;
      parentNotice: (taskId: string, round: number) => string;
    };
    crashDetected: string;
  };
  workerTools: {
    freeTextSuffix: string;
    freeTextHint: string;
    backgroundJobDone: (
      label: string,
      jobId: string,
      exitCode: string | number | null | undefined,
      logPath: string,
    ) => string;
  };
  index: {
    askUserHint: string;
    delegationModeBlocked: (toolName: string) => string;
    delegationModeBlockedShell: (command: string) => string;
    delegationControlLine: (cmd: string) => string;
  };
};
