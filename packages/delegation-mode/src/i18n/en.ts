/**
 * English (en) UI/prompt message dictionary for pi-delegation-mode-extension.
 * Protocol markers (`STAGE2_MARKER`, `STAGE3_MARKER`) are intentionally NOT here.
 */
import type { DelegationMessages } from "./zh.ts";

export const enMessages: DelegationMessages = {
  promptComposer: {
    unconfigured: "unconfigured",
    disabledMs: (ms: number) => `${ms}ms (disabled)`,
    minutesMs: (ms: number, mins: number) => `${ms}ms (${mins}m)`,
    extraToolsEmpty: "0 (no extra external tools)",
    extraToolsMore: (count: number) => ` ... (${count} total)`,
    extraToolsCount: (count: number) => ` (${count} total)`,
    cardTitle: "## Runtime Configuration Card (Snapshot Frozen)",
    defaultModel: "Default model",
    defaultThinking: "Default thinking level",
    activityProbe: "Liveness probe",
    probeInterval: (val: string) => `interval ${val}`,
    zeroActivityLimit: (val: string) => `zero-activity limit ${val}`,
    agyCliExtraTools:
      "- Extra external tools: this CLI sandbox mounts native tools only; no extra MCP tools from other backends.",
    primaryModel: "Primary model",
    maxThinking: "Thinking level cap",
    heavySlots: "Heavy slots",
    heavySlotLeaf: (model: string, maxConcurrent: number, thinking: string) =>
      `\`${model}\` (maxConcurrent ${maxConcurrent}, default \`${thinking}\`)`,
    heavySlotControl: (model: string, maxConcurrent: number, thinking: string) =>
      `\`${model}\` (concurrency ${maxConcurrent}, default \`${thinking}\`)`,
    rotationPools: "Rotation pools",
    rotationPoolLeaf: (id: string, models: string, maxConcurrent: number) =>
      `${id} [${models}] (combined maxConcurrent ${maxConcurrent})`,
    rotationPoolControl: (id: string, models: string, maxConcurrent: number) =>
      `${id} [${models}] (combined concurrency ${maxConcurrent})`,
    fallbackChain: "Fallback chain",
    freeTierPoolLeaf: "Free-tier backup pool",
    freeTierPoolLeafNote:
      " (halts and escalates only when every peer in the pool is cooling down before crossing into the paid tail)",
    webConstraintLeaf:
      "- `-web` constraint: leaf nodes are prohibited from running `-web` models; explicit values auto-normalize to the paired `-studio`.",
    errorRulesSummary: "Error rules summary",
    extraToolsLabel: "Extra external tools",
    capacityAndSuspend: "Capacity & idle suspend",
    maxTotalWorkersLabel: (n: number) => `active slot cap \`maxTotalWorkers=${n}\``,
    leafIdleSuspendLabel: (val: string) =>
      `idle auto-suspend for all non-\`resident: true\` nodes \`leafIdleSuspendMs=${val}\``,
    defaultBackend: "Default backend",
    orchestratorChain: "Orchestrator chain",
    daemonChain: "Daemon independent chain",
    leafPrimary: "Leaf primary",
    modelDefaultThinking: "Model default thinking levels",
    modelMaxThinking: "Model thinking caps",
    overflow: "Overflow",
    overflowRecommendedBackends: (backends: string) => `, recommended backends ${backends}`,
    overflowLine: (threshold: number, models: string, backends: string) =>
      `primary active > ${threshold} → ${models}${backends}`,
    leafFallbackChain: "Leaf fallback chain",
    freeTierPoolControl: "Free-tier backup pool (freeTierModels)",
    webToStudioPairsLabel: (hold: string) =>
      `\`-web → -studio\` degeneration pairs (progressive hold ${hold})`,
    activeErrorRules: "Active error rules",
    judgeLabel: "Semantic degeneration Judge",
    judgeLine: (model: string, timeoutMs: number, maxReplays: number) =>
      `model=${model}, timeout=${timeoutMs}ms, maxReplays=${maxReplays}`,
    judgeDisabled: "disabled",
    daemonSelfProtectLabel: "Daemon self-protection",
    daemonSelfProtectPart: (model: string, thinking: string, threshold: number) =>
      `selfProtect=\`${model}\` (\`${thinking}\`, threshold ${threshold})`,
    daemonFreeFallbackPart: (model: string) => `daemon free fallback=\`${model}\``,
    agyCliParamsLabel: "`agy-cli` parameters",
    agyDefaultPart: (model: string) => `default=\`${model}\``,
    agyThinkingPart: (level: string) => `level=\`${level}\``,
    agyProbePart: (val: string) => `probe=${val}`,
    agyZeroActivityPart: (val: string) => `zeroActivity=${val}`,
    extraToolsAllProfiles: "Extra external tools count (extraToolsByProfile)",
    extraToolsThisRole: "Role extra external tools",
    listSep: ", ",
    clauseSep: "; ",
    colon: ": ",
  },
  daemonPrompt: {
    stage2HeaderSuffix: (revShort: string, count: number) =>
      ` (core-axioms.json · revision ${revShort} · ${count} total)`,
    stage2Empty:
      "(Tier-1 axiom store is empty: promote observations → cases → core-axioms per Stage 1 three-tier discipline.)",
    noneYet: "(none yet)",
    stage3HeaderSuffix: (revShort: string, count: number) =>
      ` (cases.json · revision ${revShort} · ${count} total)`,
    stage3Note:
      'Prescription-free clues only; before citing [C<n>] in advisory_steer, call daemon_meta_memory(action="getCase", id="C<n>") to verify antiTrigger and remediation.',
    stage3Empty: "(no Tier-2 cases yet)",
    advisoryGuardReason: (id: string) =>
      `Anti-out-of-context guard: advisory_steer cited [${id}], but this daemon process has not yet read that Tier-2 case's antiTrigger and remediation. ` +
      `Call daemon_meta_memory(action="getCase", id="${id}") to verify before sending (first-time soft reject; retrying or reading unlocks it).`,
  },
  metaMemory: {
    playbookTitle: "# Daemon Playbook (Resident Daemon Field Manual)",
    playbookAutoRenderedNote: (axiomsFile: string, revShort: string, count: number) =>
      `> Auto-rendered mirror from Tier-1 axiom store \`${axiomsFile}\` (revision ${revShort}, ${count} total). Atomically re-rendered after every Tier-1 write; do not edit by hand.`,
    playbookSandboxNote:
      "> Read/write only via `daemon_meta_memory` inside the daemon sandbox; record new findings in Tier-3 `observations.jsonl`, distill into Tier-2 `cases.json`, and promote to Tier-1 only after meeting thresholds.",
    domainLabel: "Domain",
    triggerLabel: "Trigger",
    antiTriggerLabel: "Anti-Trigger",
    symptomLabel: "Symptom",
    rootCauseLabel: "Root Cause",
    remediationLabel: "Remediation",
    remediationEmpty: "  (none yet)",
    statsLabel: "Stats",
    maintenanceHeading: "## Maintenance Conventions",
    maintenanceRule1:
      "- Tier-1 axioms must carry a non-empty `antiTrigger` boundary and stay under the 12_000-char rendered cap; merge, condense, or demote older axioms first when over limit.",
    maintenanceRule2:
      "- Autonomous promotion (`promoteToAxiom`) requires a Tier-2 case with `verifiedSessions >= 2 && hitCount >= 3` (max once per 15m per session); human-authorized promotion requires non-empty `directSteerEvidence`.",
    maintenanceRule3:
      "- Raw observations belong in Tier-3 `observations.jsonl` (rolling cap 500) and proposals belong in `proposals/<id>.md` under stateDir; never mix them into this playbook.",
    colon: ": ",
    axiomSyncTitle: "Cross-Session Axiom Sync",
    axiomSyncVerbPromote: "promoted",
    axiomSyncVerbUpdate: "updated",
    axiomSyncVerbDemote: "demoted",
    axiomSyncVerbRemove: "removed",
    axiomSyncMessage: (label: string, verb: string, action: string, revShort: string) =>
      `Tier-1 axiom ${label} has been ${verb} (action=${action}, revision=${revShort}). Other windows will sync automatically on their next turn; run /axioms list to inspect.`,
    axiomSyncLabelWithTitle: (id: string, title: string) => `${id} (${title})`,
  },
  frontstageAxioms: {
    syncNoticeTitle: "Cross-Session Axiom Sync",
    syncNoticeMessage: (prevRevShort: string, revShort: string, count: number) =>
      `Tier-1 axiom store updated (revision ${prevRevShort} → ${revShort}, ${count} total). Use the latest axioms in other windows; run /axioms list to inspect.`,
    subcommandDescriptions: {
      list: "List Tier-1 core axioms (id / domain / title / hitCount)",
      ls: "List Tier-1 core axioms (alias for list)",
      show: "Show full details of one axiom (Trigger / Anti-Trigger / RootCause / Remediation)",
      demote: "Demote an axiom back to Tier-2 cases.json and re-render DAEMON-PLAYBOOK.md",
      remove: "Remove an axiom from Tier-1 core-axioms.json and re-render DAEMON-PLAYBOOK.md",
    },
    helpText: [
      "[Overview]",
      "  /axioms — View and maintain the shared cross-session Tier-1 axiom store (core-axioms.json).",
      "  Mutations atomically re-render DAEMON-PLAYBOOK.md and broadcast a cross-window sync notice.",
      "",
      "[Usage & Subcommands]",
      "  /axioms [list|ls]           List summaries of all Tier-1 core axioms (default action)",
      "  /axioms show <id>           Show full fields (Trigger / Anti-Trigger / RootCause / Remediation)",
      "  /axioms demote <id>         Demote an axiom back to Tier-2 cases.json and re-render DAEMON-PLAYBOOK.md",
      "  /axioms remove <id>         Delete an axiom from Tier-1 core-axioms.json and re-render DAEMON-PLAYBOOK.md",
      "  /axioms help | --help | -h  Show this structured help text",
      "",
      "[Shortcuts]",
      "  /axioms has no standalone shortcut; control-plane shortcuts:",
      "  - ctrl+alt+o: toggle focus between the main input editor and the Sessions Tree",
      "  - Shift+Alt+M: open the global multi-session Model Mixer (Alt+T thinking / Alt+P pin / Alt+R force recover)",
      "  - alt+shift+q: stage current draft and prepend to the next interaction (undo with /hold pop)",
      "",
      "[Examples]",
      "  /axioms",
      "  /axioms list",
      "  /axioms show E1",
      "  /axioms demote E3",
      "  /axioms remove E7",
      "",
      "[Notes & Constraints]",
      "  - Output is emitted purely via read-only TUI notifications (0 LLM tokens, no turn triggered, no context pollution).",
      "  - demote / remove acquire a cross-process file lock, replace atomically, and emit a [Cross-Session Axiom Sync] notice.",
      "  - Inspect with /axioms show <id> before running demote or remove.",
    ].join("\n"),
    detailRemediationEmpty: "  (none yet)",
    completionHelp: "Show structured /axioms usage help (also --help / -h)",
    completionHelpAlias: "Show structured /axioms usage help (same as help)",
    listEmpty: "/axioms: Tier-1 axiom store is empty (no axioms in core-axioms.json yet).",
    listHeader: (revShort: string, count: number) =>
      `/axioms list · revision ${revShort} · ${count} total`,
    showUsage: "Usage: /axioms show <id> (e.g. /axioms show E1)",
    showNotFound: (id: string) =>
      `/axioms show: axiom ${id} not found. Run /axioms list to see available axioms.`,
    demoteUsage: "Usage: /axioms demote <id> (demote back to Tier-2 cases.json)",
    demoteDone: (id: string, caseLine: string, revShort: string) =>
      `/axioms demote: axiom ${id} demoted to Tier-2 case ${caseLine} (revision ${revShort})`,
    removeUsage: "Usage: /axioms remove <id> (delete from core-axioms.json)",
    removeDone: (id: string, revShort: string) =>
      `/axioms remove: axiom ${id} removed from core-axioms.json (revision ${revShort})`,
    unknownSubcommand: (subcommand: string) =>
      `/axioms: unknown subcommand ${subcommand} (available: list | show <id> | demote <id> | remove <id> | help)`,
    executionFailed: (err: string) => `/axioms failed: ${err}`,
    commandDescription:
      "View/maintain shared Tier-1 axiom store (/axioms [list|show|demote|remove|help]; 0 LLM tokens TUI notice)",
  },
};
