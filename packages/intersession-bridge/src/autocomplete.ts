import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  fuzzyFilter,
} from "@earendil-works/pi-tui";
import { defaultBackendRegistry } from "./backend-registry.ts";

export interface DelegationCompletionBackend {
  id: string;
  description?: string;
}

export interface DelegationCompletionProfile {
  id: string;
  description?: string;
}

export interface DelegationCompletionContext {
  workers: string[];
  offlineWorkers?: string[];
  nonDiscardedWorkers?: string[];
  taskIds: string[];
  askRequestIds?: string[];
  backends?: DelegationCompletionBackend[];
  profiles?: DelegationCompletionProfile[];
  commandName?: string;
  residentNames?: string[];
}

interface Candidate {
  key: string;
  value: string;
  label: string;
  description?: string;
  searchText?: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function getBackendCandidates(context: DelegationCompletionContext): DelegationCompletionBackend[] {
  if (context.backends && context.backends.length > 0) return context.backends;
  return defaultBackendRegistry.list().map((plugin) => ({
    id: plugin.id,
    description: plugin.description,
  }));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const GC_POSITIONAL_MODIFIERS: Array<Candidate & { canonical: string }> = [
  {
    key: "discarded",
    value: "discarded",
    label: "discarded",
    description: "Only collect offline(discarded) workers (default)",
    canonical: "scope:discarded",
  },
  {
    key: "all",
    value: "all",
    label: "all",
    description: "Collect all offline workers including offline(suspended)",
    canonical: "scope:all",
  },
  {
    key: "ignore-branches",
    value: "ignore-branches",
    label: "ignore-branches",
    description: "Skip other-branch reference protection and sweep by active branch only",
    canonical: "ignore-branches",
  },
  {
    key: "keep-files",
    value: "keep-files",
    label: "keep-files",
    description: "Keep worker .jsonl session files",
    canonical: "keep-files",
  },
  {
    key: "keep-tasks",
    value: "keep-tasks",
    label: "keep-tasks",
    description: "Keep terminal tasks of removed workers",
    canonical: "keep-tasks",
  },
  {
    key: "preview",
    value: "preview",
    label: "preview",
    description: "Dry run: report planned removals without persisting",
    canonical: "preview",
  },
  {
    key: "force",
    value: "force",
    label: "force",
    description: "Bypass the discard grace window and collect freshly discarded workers now",
    canonical: "force",
  },
];

const GC_LEGACY_FLAGS: Array<Candidate & { canonical: string }> = [
  {
    key: "--discarded-only",
    value: "--discarded-only",
    label: "--discarded-only",
    description: 'Legacy alias for positional "discarded"',
    canonical: "scope:discarded",
  },
  {
    key: "--retired-only",
    value: "--retired-only",
    label: "--retired-only",
    description: 'Deprecated alias for positional "discarded"',
    canonical: "scope:discarded",
  },
  {
    key: "--all",
    value: "--all",
    label: "--all",
    description: 'Legacy alias for positional "all"',
    canonical: "scope:all",
  },
  {
    key: "--ignore-branches",
    value: "--ignore-branches",
    label: "--ignore-branches",
    description: 'Legacy alias for positional "ignore-branches"',
    canonical: "ignore-branches",
  },
  {
    key: "--keep-files",
    value: "--keep-files",
    label: "--keep-files",
    description: 'Legacy alias for positional "keep-files"',
    canonical: "keep-files",
  },
  {
    key: "--keep-tasks",
    value: "--keep-tasks",
    label: "--keep-tasks",
    description: 'Legacy alias for positional "keep-tasks"',
    canonical: "keep-tasks",
  },
  {
    key: "--preview",
    value: "--preview",
    label: "--preview",
    description: 'Legacy alias for positional "preview"',
    canonical: "preview",
  },
  {
    key: "--dry-run",
    value: "--dry-run",
    label: "--dry-run",
    description: 'Legacy alias for positional "preview"',
    canonical: "preview",
  },
  {
    key: "--force",
    value: "--force",
    label: "--force",
    description: 'Legacy alias for positional "force"',
    canonical: "force",
  },
];

function canonicalGcModifier(token: string): string | undefined {
  switch (token.toLowerCase()) {
    case "discarded":
    case "--discarded-only":
    case "--retired-only":
      return "scope:discarded";
    case "all":
    case "--all":
      return "scope:all";
    case "ignore-branches":
    case "--ignore-branches":
      return "ignore-branches";
    case "keep-files":
    case "--keep-files":
      return "keep-files";
    case "keep-tasks":
    case "--keep-tasks":
      return "keep-tasks";
    case "preview":
    case "--preview":
    case "--dry-run":
      return "preview";
    case "force":
    case "--force":
      return "force";
    default:
      return undefined;
  }
}

const BIND_KEYS: Array<{ key: string; description: string }> = [
  { key: "name=", description: "Unique worker name (required)" },
  { key: "cwd=", description: "Worker working directory path" },
  { key: "backend=", description: "Runtime backend id (e.g. pi-rpc, agy-cli)" },
  { key: "profile=", description: "Worker role profile (configured by active policy)" },
  { key: "model=", description: "Provider/model ID (optional :thinking suffix)" },
  { key: "thinking=", description: "Initial thinking level (off..max)" },
  { key: "tools=", description: "Comma-separated authorized worker tools" },
  { key: "session=", description: "Existing worker session history file to resume" },
  { key: "parent=", description: "Parent session identity" },
];

export const KNOWN_DELEGATION_SUBCOMMANDS = new Set([
  "on",
  "off",
  "renew",
  "resume",
  "status",
  "takeover",
  "errors",
  "expand",
  "history",
  "delete",
  "gc",
  "bind",
  "unbind",
  "discard",
  "resident",
  "model",
  "schedule-policy",
  "answer",
  "direct-steer",
  "freeze",
  "unfreeze",
  "pause",
  "stop",
  "help",
  "--help",
  "-h",
]);

function matchAndFormatCandidates(
  candidates: Candidate[],
  query: string,
  valuePrefix = "",
): AutocompleteItem[] | null {
  if (candidates.length === 0) return null;

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return candidates.map((item) => ({
      value: `${valuePrefix}${item.value}`,
      label: item.label,
      ...(item.description ? { description: item.description } : {}),
    }));
  }

  const lowerQuery = trimmedQuery.toLowerCase();
  const prefixMatches = candidates.filter(
    (item) =>
      item.key.toLowerCase().startsWith(lowerQuery) ||
      item.value.toLowerCase().startsWith(lowerQuery) ||
      item.label.toLowerCase().startsWith(lowerQuery),
  );
  const seen = new Set(prefixMatches);
  const fuzzyMatches = fuzzyFilter(
    candidates.filter((item) => !seen.has(item)),
    trimmedQuery,
    (item) => `${item.key} ${item.label} ${item.searchText ?? ""}`,
  );

  const combined = [...prefixMatches, ...fuzzyMatches];
  if (combined.length === 0) return null;

  return combined.map((item) => ({
    value: `${valuePrefix}${item.value}`,
    label: item.label,
    ...(item.description ? { description: item.description } : {}),
  }));
}

const RESIDENT_ACTIONS: Candidate[] = [
  { key: "restart", value: "restart", label: "restart", description: "Restart the resident worker on its existing session" },
  { key: "reset", value: "reset", label: "reset", description: "Reinitialize the resident worker on a fresh session" },
  { key: "status", value: "status", label: "status", description: "Inspect resident worker lifecycle and circuit state" },
];

function getResidentCommandNames(context: DelegationCompletionContext): string[] {
  return [...new Set(["resident", ...(context.residentNames ?? [])])]
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

function buildTopLevelSubcommandCandidates(context: DelegationCompletionContext): Candidate[] {
  const hasWorkers = context.workers.length > 0;
  const hasTasks = context.taskIds.length > 0;

  return [
    {
      key: "on",
      value: "on",
      label: "on",
      description: "Enter Delegation Mode (auto-create if no branch history)",
    },
    {
      key: "on resume",
      value: "on resume",
      label: "on resume",
      description: "Resume existing branch delegation state and workers",
      searchText: "resume",
    },
    {
      key: "on renew",
      value: "on renew",
      label: "on renew",
      description: "Start a fresh delegation epoch on the current branch",
      searchText: "renew",
    },
    {
      key: "off",
      value: "off",
      label: "off",
      description: "Exit Delegation Mode and restore normal tools",
    },
    {
      key: "status",
      value: "status",
      label: "status",
      description: "Actively verify workers and inspect delegation status",
    },
    {
      key: "takeover",
      value: "takeover",
      label: "takeover",
      description: "Take over the single-owner session lease from another live process",
    },
    {
      key: "errors",
      value: "errors ",
      label: "errors",
      description: "Inspect, test, set, reset or edit the error-handling rules",
    },
    {
      key: "expand",
      value: "expand",
      label: "expand",
      description: "Set below-editor Sessions Tree viewport rows (Ctrl+Alt+O toggles focus)",
    },
    {
      key: "bind",
      value: "bind name=",
      label: "bind",
      description: "Bind a new RPC worker (name=<worker> cwd=<path> ...)",
    },
    {
      key: "model",
      value: "model",
      label: "model",
      description: "Open the interactive multi-session model mixer overlay",
    },
    {
      key: "schedule-policy",
      value: "schedule-policy",
      label: "schedule-policy",
      description: "Open the Scheduling Policy editor (default template + eligible orchestrators)",
    },
    {
      key: "unbind",
      value: hasWorkers ? "unbind " : "unbind",
      label: "unbind",
      description: "Stop and unbind an RPC worker (<worker> [discard|suspend])",
    },
    {
      key: "discard",
      value: hasWorkers ? "discard " : "discard",
      label: "discard",
      description: "Irreversibly discard suspended or online workers (offline(discarded))",
    },
    ...getResidentCommandNames(context).map((name) => ({
      key: name,
      value: `${name} `,
      label: name,
      description: "Restart, reset or inspect a resident worker",
    })),
    {
      key: "history",
      value: hasWorkers ? "history " : "history",
      label: "history",
      description: "Inspect worker session history (online or JSONL)",
    },
    {
      key: "answer",
      value: hasWorkers ? "answer " : "answer",
      label: "answer",
      description: "Answer a pending worker question",
    },
    {
      key: "direct-steer",
      value: hasWorkers ? "direct-steer " : "direct-steer",
      label: "direct-steer",
      description: "Correct an in-flight unsettled worker and notify its ancestors",
    },
    {
      key: "delete",
      value: "delete",
      label: "delete",
      description: "Delete branch delegation state and worker session files",
    },
    {
      key: "gc",
      value: "gc",
      label: "gc",
      description: "Collect offline workers and orphan session files",
    },
    {
      key: "freeze",
      value: "freeze ",
      label: "freeze",
      description: "Close the soft pause gate (0-token, optional staggerSec)",
    },
    {
      key: "unfreeze",
      value: "unfreeze ",
      label: "unfreeze",
      description: "Open the soft pause gate with staggered release (optional staggerSec)",
    },
    {
      key: "pause",
      value: "pause ",
      label: "pause",
      description: "Alias for freeze (close the soft pause gate)",
    },
    {
      key: "stop",
      value: "stop ",
      label: "stop",
      description: "Pause active workers without aborting tasks ([force|clear])",
    },
    {
      key: "resume",
      value: "resume ",
      label: "resume",
      description: "Resume delegation workers and existing branch state",
    },
    {
      key: "help",
      value: "help",
      label: "help",
      description: "Show structured /delegation help (also --help / -h or <subcmd> help)",
    },
    {
      key: "--help",
      value: "--help",
      label: "--help",
      description: "Show structured /delegation help",
    },
    {
      key: "-h",
      value: "-h",
      label: "-h",
      description: "Show structured /delegation help",
    },
  ];
}

export function getDelegationArgumentCompletions(
  argumentPrefix: string,
  context: DelegationCompletionContext,
): AutocompleteItem[] | null {
  const leadingSpaces = argumentPrefix.match(/^\s*/)?.[0] ?? "";
  const trimmedLeft = argumentPrefix.slice(leadingSpaces.length);

  if (!trimmedLeft.includes(" ")) {
    return matchAndFormatCandidates(
      buildTopLevelSubcommandCandidates(context),
      trimmedLeft,
      leadingSpaces,
    );
  }

  const firstSpace = trimmedLeft.indexOf(" ");
  const subcommand = trimmedLeft.slice(0, firstSpace).toLowerCase();
  const restRaw = trimmedLeft.slice(firstSpace + 1);
  const restLeadingSpaces = restRaw.match(/^\s*/)?.[0] ?? "";
  const rest = restRaw.slice(restLeadingSpaces.length);
  const subPrefix = `${leadingSpaces}${trimmedLeft.slice(0, firstSpace + 1)}${restLeadingSpaces}`;
  if (
    !rest.includes(" ") &&
    ("help".startsWith(rest.toLowerCase()) ||
      "--help".startsWith(rest.toLowerCase()) ||
      "-h".startsWith(rest.toLowerCase())) &&
    rest.length > 0 &&
    ["h", "he", "hel", "help", "-h", "--h", "--he", "--hel", "--help"].includes(
      rest.toLowerCase(),
    )
  ) {
    return matchAndFormatCandidates(
      [
        {
          key: "help",
          value: "help",
          label: `${subcommand} help`,
          description: `Show help for /delegation ${subcommand}`,
        },
        {
          key: "--help",
          value: "--help",
          label: `${subcommand} --help`,
          description: `Show help for /delegation ${subcommand}`,
        },
        {
          key: "-h",
          value: "-h",
          label: `${subcommand} -h`,
          description: `Show help for /delegation ${subcommand}`,
        },
      ],
      rest,
      subPrefix,
    );
  }

  switch (subcommand) {
    case "on": {
      if (rest.includes(" ")) return null;
      return matchAndFormatCandidates(
        [
          {
            key: "resume",
            value: "resume",
            label: "on resume",
            description: "Resume existing branch delegation state and workers",
          },
          {
            key: "renew",
            value: "renew",
            label: "on renew",
            description: "Discard prior branch state and start a fresh epoch",
          },
        ],
        rest,
        subPrefix,
      );
    }

    case "freeze":
    case "pause":
    case "unfreeze": {
      if (rest.includes(" ")) return null;
      const actions = subcommand === "unfreeze" ? [] : ["on", "off", "status"].filter((v) => v.startsWith(rest.toLowerCase()));
      if (actions.length > 0 && !/^\d/.test(rest)) {
        return matchAndFormatCandidates(
          actions.map((value) => ({
            key: value,
            value,
            label: value,
            description: `Soft pause gate: ${value}`,
          })),
          rest,
          subPrefix,
        );
      }
      return matchAndFormatCandidates(
        ["1", "2.5", "3", "5", "10"].map((sec) => ({
          key: sec,
          value: sec,
          label: sec,
          description: `Resume stagger interval ${sec}s (range 1..15s)`,
        })),
        rest,
        subPrefix,
      );
    }

    case "stop": {
      if (rest.includes(" ")) return null;
      return matchAndFormatCandidates(
        [
          {
            key: "force",
            value: "force",
            label: "force",
            description: "Hard-stop active workers (pi-rpc tool_call terminate + clearQueue, agy-cli abort)",
          },
          {
            key: "clear",
            value: "clear",
            label: "clear",
            description: "Clear stopped-waiting latches without sending a new prompt",
          },
        ],
        rest,
        subPrefix,
      );
    }

    case "resume":
      return null;

    case "expand": {
      if (rest.includes(" ")) return null;
      return matchAndFormatCandidates(
        [
          { key: "on", value: "on", label: "expand on", description: "Expand the Sessions Tree" },
          { key: "off", value: "off", label: "expand off", description: "Collapse the Sessions Tree" },
          { key: "5", value: "5", label: "expand 5", description: "Show at most 5 non-offline tree rows" },
          { key: "10", value: "10", label: "expand 10", description: "Show at most 10 non-offline tree rows" },
          { key: "20", value: "20", label: "expand 20", description: "Show at most 20 non-offline tree rows" },
        ],
        rest,
        subPrefix,
      );
    }

    case "gc": {
      const lastSpace = rest.lastIndexOf(" ");
      const beforeToken = lastSpace === -1 ? "" : rest.slice(0, lastSpace + 1);
      const currentToken = lastSpace === -1 ? rest : rest.slice(lastSpace + 1);
      const usedTokens = beforeToken.trim().split(/\s+/).filter(Boolean);
      const usedWorkers = new Set(usedTokens);
      const usedModifiers = new Set(
        usedTokens.map((token) => canonicalGcModifier(token)).filter((m): m is string => Boolean(m)),
      );
      const isModifierExcluded = (canonical: string): boolean => {
        if (canonical === "scope:discarded" || canonical === "scope:all") {
          return usedModifiers.has("scope:discarded") || usedModifiers.has("scope:all");
        }
        return usedModifiers.has(canonical);
      };
      if (currentToken.startsWith("--")) {
        const flagCandidates = GC_LEGACY_FLAGS.filter((flag) => !isModifierExcluded(flag.canonical));
        return matchAndFormatCandidates(flagCandidates, currentToken, `${subPrefix}${beforeToken}`);
      }
      const candidates: Candidate[] = [
        ...(context.offlineWorkers ?? [])
          .filter((worker) => !usedWorkers.has(worker))
          .map((worker) => ({
            key: worker,
            value: worker,
            label: worker,
            description: `Collect offline worker "${worker}"`,
          })),
        ...GC_POSITIONAL_MODIFIERS.filter((modifier) => !isModifierExcluded(modifier.canonical)),
      ];
      return matchAndFormatCandidates(candidates, currentToken, `${subPrefix}${beforeToken}`);
    }

    case "unbind": {
      if (!rest.includes(" ")) {
        const candidates: Candidate[] = context.workers.map((worker) => ({
          key: worker,
          value: worker,
          label: `unbind ${worker}`,
          description: `Target worker "${worker}"`,
        }));
        return matchAndFormatCandidates(candidates, rest, subPrefix);
      }
      const secondSpace = rest.indexOf(" ");
      const workerToken = rest.slice(0, secondSpace);
      const afterWorkerRaw = rest.slice(secondSpace + 1);
      const afterWorkerSpaces = afterWorkerRaw.match(/^\s*/)?.[0] ?? "";
      const secondArg = afterWorkerRaw.slice(afterWorkerSpaces.length);
      if (secondArg.includes(" ")) return null;
      const modePrefix = `${subPrefix}${workerToken} ${afterWorkerSpaces}`;
      return matchAndFormatCandidates(
        [
          {
            key: "discard",
            value: "discard",
            label: "discard",
            description: "Irreversibly unbind and discard worker (default: offline(discarded))",
          },
          {
            key: "suspend",
            value: "suspend",
            label: "suspend",
            description: "Suspend worker for later resume while keeping parent linkage (offline(suspended))",
          },
        ],
        secondArg,
        modePrefix,
      );
    }

    case "discard": {
      const lastSpace = rest.lastIndexOf(" ");
      const beforeToken = lastSpace === -1 ? "" : rest.slice(0, lastSpace + 1);
      const currentToken = lastSpace === -1 ? rest : rest.slice(lastSpace + 1);
      const usedTokens = beforeToken.trim().split(/\s+/).filter(Boolean);
      if (usedTokens.some((token) => token.toLowerCase() === "all")) {
        return null;
      }
      const usedSet = new Set(usedTokens);
      const nonDiscarded = context.nonDiscardedWorkers ?? context.workers;
      const candidates: Candidate[] = [
        ...(usedTokens.length === 0
          ? [
              {
                key: "all",
                value: "all",
                label: "all",
                description: "Discard all offline(suspended) workers (irreversible)",
              },
            ]
          : []),
        ...nonDiscarded
          .filter((worker) => !usedSet.has(worker))
          .map((worker) => ({
            key: worker,
            value: worker,
            label: worker,
            description: `Irreversibly discard worker "${worker}"`,
          })),
      ];
      return matchAndFormatCandidates(candidates, currentToken, `${subPrefix}${beforeToken}`);
    }

    case "errors": {
      if (rest.includes(" ")) return null;
      return matchAndFormatCandidates(
        ["list", "test", "set", "reset", "edit", "help"].map((value) => ({
          key: value,
          value,
          label: `errors ${value}`,
          description: `Error rules: ${value}`,
        })),
        rest,
        subPrefix,
      );
    }

    case "delete": {
      if (rest.includes(" ")) return null;
      return matchAndFormatCandidates(
        [
          {
            key: "--confirm",
            value: "--confirm",
            label: "delete --confirm",
            description: "Skip interactive confirmation prompt",
          },
        ],
        rest,
        subPrefix,
      );
    }

    case "status":
    case "history":
    case "answer":
    case "direct-steer": {
      if (rest.includes(" ")) return null;
      const candidates: Candidate[] = context.workers.map((worker) => ({
        key: worker,
        value: worker,
        label: `${subcommand} ${worker}`,
        description:
          subcommand === "answer"
            ? `Answer a pending question from "${worker}"`
            : subcommand === "direct-steer"
              ? `Direct-steer in-flight worker "${worker}"`
              : `Target worker "${worker}"`,
      }));
      return matchAndFormatCandidates(candidates, rest, subPrefix);
    }

    case "model": {
      // 3B: /delegation model is strictly an interactive overlay; no CLI argument completions.
      return null;
    }

    case "schedule-policy": {
      // M10.15: interactive overlay; no CLI argument completions.
      return null;
    }

    case "bind": {
      const lastSpace = rest.lastIndexOf(" ");
      const beforeToken = lastSpace === -1 ? "" : rest.slice(0, lastSpace + 1);
      const currentToken = lastSpace === -1 ? rest : rest.slice(lastSpace + 1);

      if (/^(?:cwd|session|profileDir|cliPath)=/i.test(currentToken) || currentToken.startsWith("@")) {
        return null;
      }

      const backendMatch = currentToken.match(/^(backend=)(.*)$/i);
      if (backendMatch) {
        const keyPart = backendMatch[1];
        return matchAndFormatCandidates(
          getBackendCandidates(context).map((backend) => ({
            key: `${keyPart}${backend.id}`,
            value: `${keyPart}${backend.id}`,
            label: `${keyPart}${backend.id}`,
            ...(backend.description ? { description: backend.description } : {}),
          })),
          currentToken,
          `${subPrefix}${beforeToken}`,
        );
      }

      const profileMatch = currentToken.match(/^(profile=)(.*)$/i);
      if (profileMatch) {
        const keyPart = profileMatch[1];
        const profiles = context.profiles ?? [];
        if (profiles.length === 0) return null;
        return matchAndFormatCandidates(
          profiles.map((profile) => ({
            key: `${keyPart}${profile.id}`,
            value: `${keyPart}${profile.id}`,
            label: `${keyPart}${profile.id}`,
            ...(profile.description ? { description: profile.description } : {}),
          })),
          currentToken,
          `${subPrefix}${beforeToken}`,
        );
      }

      const thinkingMatch = currentToken.match(/^(thinking(?:Level)?=)(.*)$/i);
      if (thinkingMatch) {
        const keyPart = thinkingMatch[1];
        return matchAndFormatCandidates(
          THINKING_LEVELS.map((level) => ({
            key: `${keyPart}${level}`,
            value: `${keyPart}${level}`,
            label: `${keyPart}${level}`,
            description: `Set worker thinking level to ${level}`,
          })),
          currentToken,
          `${subPrefix}${beforeToken}`,
        );
      }

      const usedKeys = new Set(
        beforeToken
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((token) => {
            const idx = token.indexOf("=");
            return idx > 0 ? `${token.slice(0, idx).toLowerCase()}=` : "";
          })
          .filter(Boolean),
      );

      const remainingKeys = BIND_KEYS.filter((entry) => !usedKeys.has(entry.key.toLowerCase())).map(
        (entry) => ({
          key: entry.key,
          value: entry.key,
          label: entry.key,
          description: entry.description,
        }),
      );
      return matchAndFormatCandidates(remainingKeys, currentToken, `${subPrefix}${beforeToken}`);
    }

    default: {
      const residentName = getResidentCommandNames(context).find(
        (name) => name.toLowerCase() === subcommand,
      );
      if (residentName) {
        const lastSpace = rest.lastIndexOf(" ");
        const beforeToken = lastSpace === -1 ? "" : rest.slice(0, lastSpace + 1);
        const currentToken = lastSpace === -1 ? rest : rest.slice(lastSpace + 1);
        if (lastSpace === -1) {
          return matchAndFormatCandidates(RESIDENT_ACTIONS, currentToken, subPrefix);
        }
        const candidates: Candidate[] = context.workers.map((worker) => ({
          key: worker,
          value: worker,
          label: worker,
          description: `Target resident worker "${worker}"`,
        }));
        return matchAndFormatCandidates(candidates, currentToken, `${subPrefix}${beforeToken}`);
      }
      return null;
    }
  }
}

function isFilePathToken(commandText: string): boolean {
  if (/\s$/.test(commandText)) return false;
  const lastToken = commandText.split(/\s+/).pop() ?? "";
  return (
    lastToken.startsWith("@") ||
    lastToken.startsWith('@"') ||
    /^(?:cwd|session|profileDir|cliPath)=/i.test(lastToken)
  );
}

/**
 * Wraps Pi's built-in CombinedAutocompleteProvider so pressing Tab (`options.force === true`)
 * after `/delegation ` still surfaces subcommand/argument completions instead of dumping workspace files,
 * while leaving `/del...` command-name completion and `applyCompletion` untouched.
 */
export function createDelegationAutocompleteWrapper(
  current: AutocompleteProvider,
  getContext: () => DelegationCompletionContext,
): AutocompleteProvider {
  return {
    ...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      if (options.force && cursorLine === 0) {
        const line = lines[cursorLine] ?? "";
        const beforeCursor = line.slice(0, cursorCol);
        const commandText = beforeCursor.trimStart();
        const context = getContext();
        const cmdName = context.commandName?.trim() || "delegation";
        const cmdPrefixRe = new RegExp(`^\\/${escapeRegExp(cmdName)}\\s`, "i");
        if (cmdPrefixRe.test(commandText) && !isFilePathToken(commandText)) {
          const spaceIndex = commandText.indexOf(" ");
          const argumentText = commandText.slice(spaceIndex + 1);
          const items = getDelegationArgumentCompletions(argumentText, context);
          if (items && items.length > 0) {
            return {
              items,
              prefix: argumentText,
            };
          }
        }
      }
      return await current.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion: current.applyCompletion.bind(current),
    ...(current.shouldTriggerFileCompletion
      ? { shouldTriggerFileCompletion: current.shouldTriggerFileCompletion.bind(current) }
      : {}),
  };
}
