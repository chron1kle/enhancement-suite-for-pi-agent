import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  fuzzyFilter,
} from "@earendil-works/pi-tui";
import { asRecord } from "./record-guards.ts";

interface Candidate {
  key: string;
  value: string;
  label: string;
  description?: string;
  searchText?: string;
}

const ENHANCED_TREE_WRAPPER_SYMBOL = Symbol.for("pi.enhancedTree.autocompleteWrapper.v1");

const TOP_LEVEL_CANDIDATES: Candidate[] = [
  {
    key: "prune",
    value: "prune",
    label: "prune",
    description: "Prune side branches ([all|branch] [flatten] [preview]; keeps bookmarks by default)",
    searchText: "all branch flatten preview --all-branches --bake-folds --dry-run",
  },
  {
    key: "prune preview",
    value: "prune preview",
    label: "prune preview",
    description: "Dry-run preview of branch-preserving prune savings",
    searchText: "dry-run",
  },
  {
    key: "prune all",
    value: "prune all",
    label: "prune all",
    description: "Prune all side branches (keep active branch only, drop bookmarks)",
    searchText: "--all-branches",
  },
  {
    key: "prune all preview",
    value: "prune all preview",
    label: "prune all preview",
    description: "Dry-run preview of active-branch-only prune",
    searchText: "--all-branches --dry-run",
  },
  {
    key: "prune flatten",
    value: "prune flatten",
    label: "prune flatten",
    description: "Prune side branches and flatten active self-context-fold ranges",
    searchText: "--bake-folds",
  },
  {
    key: "prune all flatten preview",
    value: "prune all flatten preview",
    label: "prune all flatten preview",
    description: "Dry-run preview of full prune + fold flattening",
    searchText: "--all-branches --bake-folds --dry-run",
  },
  {
    key: "compact",
    value: "compact ",
    label: "compact <startId> <endId> [--prune] [instructions]",
    description: "Compact an entry ID range directly (optionally prune afterwards)",
  },
  {
    key: "delete-subtree",
    value: "delete-subtree ",
    label: "delete-subtree <entryId> [--dry-run]",
    description: "Physically delete a node and all of its descendants",
  },
  {
    key: "default",
    value: "default",
    label: "default",
    description: "Open tree with default filter",
  },
  {
    key: "no-tools",
    value: "no-tools",
    label: "no-tools",
    description: "Open tree hiding tool results",
  },
  {
    key: "user-only",
    value: "user-only",
    label: "user-only",
    description: "Open tree showing user messages only",
  },
  {
    key: "labeled-only",
    value: "labeled-only",
    label: "labeled-only",
    description: "Open tree showing labeled nodes only",
  },
  {
    key: "all",
    value: "all",
    label: "all",
    description: "Open tree showing all entries",
  },
  {
    key: "help",
    value: "help",
    label: "help",
    description: "Show /enhanced-tree usage and hotkeys",
  },
  {
    key: "--help",
    value: "--help",
    label: "--help",
    description: "Show /enhanced-tree usage and hotkeys",
    searchText: "help -h",
  },
  {
    key: "-h",
    value: "-h",
    label: "-h",
    description: "Show /enhanced-tree usage and hotkeys",
    searchText: "help --help",
  },
];

const PRUNE_SCOPE_CANDIDATES: Candidate[] = [
  {
    key: "all",
    value: "all",
    label: "all",
    description: "Keep active branch only and drop bookmarked side branches (--all-branches)",
  },
  {
    key: "branch",
    value: "branch",
    label: "branch",
    description: "Keep active branch + bookmarked side branches (default scope)",
  },
];

const PRUNE_FLATTEN_CANDIDATE: Candidate = {
  key: "flatten",
  value: "flatten",
  label: "flatten",
  description: "Bake active self-context-fold ranges into summary messages (--bake-folds)",
};

const PRUNE_PREVIEW_CANDIDATE: Candidate = {
  key: "preview",
  value: "preview",
  label: "preview",
  description: "Dry-run estimate without modifying the session file (--dry-run)",
};

const PRUNE_LEGACY_FLAGS = {
  allBranches: {
    key: "--all-branches",
    value: "--all-branches",
    label: "--all-branches",
    description: "Legacy alias for 'all': keep active branch only",
  },
  bakeFolds: {
    key: "--bake-folds",
    value: "--bake-folds",
    label: "--bake-folds",
    description: "Legacy alias for 'flatten': bake active self-context-fold ranges",
  },
  dryRun: {
    key: "--dry-run",
    value: "--dry-run",
    label: "--dry-run",
    description: "Legacy alias for 'preview': dry-run without modifying disk",
  },
  subtree: {
    key: "--subtree",
    value: "--subtree ",
    label: "--subtree <entryId>",
    description: "Delete a specific entry subtree (alias for delete-subtree)",
  },
} satisfies Record<string, Candidate>;

function formatCandidates(candidates: Candidate[], valuePrefix: string): AutocompleteItem[] {
  return candidates.map((item) => ({
    value: `${valuePrefix}${item.value}`,
    label: item.label,
    ...(item.description ? { description: item.description } : {}),
  }));
}

function matchTopLevelCandidates(
  candidates: Candidate[],
  query: string,
  valuePrefix = "",
): AutocompleteItem[] | null {
  if (candidates.length === 0) return null;

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return formatCandidates(candidates, valuePrefix);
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
  return combined.length > 0 ? formatCandidates(combined, valuePrefix) : null;
}

function matchPrefixCandidates(
  candidates: Candidate[],
  query: string,
  valuePrefix: string,
): AutocompleteItem[] | null {
  if (candidates.length === 0) return null;

  const trimmedQuery = query.trim().toLowerCase();
  const matched = trimmedQuery
    ? candidates.filter(
        (item) =>
          item.key.toLowerCase().startsWith(trimmedQuery) ||
          item.value.toLowerCase().startsWith(trimmedQuery),
      )
    : candidates;

  return matched.length > 0 ? formatCandidates(matched, valuePrefix) : null;
}

function splitTrailingToken(rest: string): { beforeToken: string; currentToken: string } {
  const match = /^(.*\s)(\S*)$/.exec(rest);
  if (!match) {
    return { beforeToken: "", currentToken: rest };
  }
  return {
    beforeToken: match[1]!,
    currentToken: match[2]!,
  };
}

/**
 * M10.6: argument completions for `/enhanced-compact` (help + flag candidates).
 * The command takes `<startId> <endId> [--no-prune] [custom instructions]`.
 */
export function getEnhancedCompactArgumentCompletions(
  argumentPrefix: string,
): AutocompleteItem[] | null {
  const trimmed = argumentPrefix.trim().toLowerCase();
  const candidates: Candidate[] = [
    {
      key: "help",
      value: "help",
      label: "help",
      description: "Show /enhanced-compact usage, examples, and notes",
    },
    {
      key: "--help",
      value: "--help",
      label: "--help",
      description: "Show /enhanced-compact usage, examples, and notes",
    },
    {
      key: "-h",
      value: "-h",
      label: "-h",
      description: "Show /enhanced-compact usage, examples, and notes",
    },
    {
      key: "--no-prune",
      value: "--no-prune",
      label: "--no-prune",
      description: "Keep side branches (skip the physical prune after compaction)",
    },
    {
      key: "--prune",
      value: "--prune",
      label: "--prune",
      description: "Physically prune side branches after compaction (default)",
    },
  ];
  const filtered = trimmed
    ? candidates.filter(
        (item) =>
          item.key.toLowerCase().startsWith(trimmed) ||
          item.value.toLowerCase().startsWith(trimmed),
      )
    : candidates;
  return filtered.length > 0 ? formatCandidates(filtered, "") : null;
}

export function getEnhancedTreeArgumentCompletions(
  argumentPrefix: string,
): AutocompleteItem[] | null {
  const leadingSpaces = argumentPrefix.match(/^\s*/)?.[0] ?? "";
  const trimmedLeft = argumentPrefix.slice(leadingSpaces.length);

  const firstSpaceMatch = /\s/.exec(trimmedLeft);
  if (!firstSpaceMatch) {
    return matchTopLevelCandidates(TOP_LEVEL_CANDIDATES, trimmedLeft, leadingSpaces);
  }

  const firstSpace = firstSpaceMatch.index;
  const subcommand = trimmedLeft.slice(0, firstSpace).toLowerCase();
  const restRaw = trimmedLeft.slice(firstSpace + 1);
  const restLeadingSpaces = restRaw.match(/^\s*/)?.[0] ?? "";
  const rest = restRaw.slice(restLeadingSpaces.length);
  const subPrefix = `${leadingSpaces}${trimmedLeft.slice(0, firstSpace + 1)}${restLeadingSpaces}`;

  switch (subcommand) {
    case "prune": {
      const { beforeToken, currentToken } = splitTrailingToken(rest);
      const valuePrefix = `${subPrefix}${beforeToken}`;
      const usedTokens = beforeToken.trim().split(/\s+/).filter(Boolean);
      const usedLower = new Set(usedTokens.map((token) => token.toLowerCase()));
      const prevToken =
        usedTokens.length > 0 ? usedTokens[usedTokens.length - 1]!.toLowerCase() : "";

      if (prevToken === "--subtree") {
        return null;
      }

      const hasSubtree =
        usedLower.has("--subtree") ||
        usedTokens.some((token) => token.toLowerCase().startsWith("--subtree="));
      const hasScope =
        usedLower.has("all") || usedLower.has("branch") || usedLower.has("--all-branches");
      const hasFlatten = usedLower.has("flatten") || usedLower.has("--bake-folds");
      const hasPreview = usedLower.has("preview") || usedLower.has("--dry-run");

      if (currentToken.startsWith("-")) {
        const flagCandidates: Candidate[] = [];
        if (!hasSubtree && !hasScope) flagCandidates.push(PRUNE_LEGACY_FLAGS.allBranches);
        if (!hasSubtree && !hasFlatten) flagCandidates.push(PRUNE_LEGACY_FLAGS.bakeFolds);
        if (!hasPreview) flagCandidates.push(PRUNE_LEGACY_FLAGS.dryRun);
        if (!hasSubtree && !hasScope && !hasFlatten) {
          flagCandidates.push(PRUNE_LEGACY_FLAGS.subtree);
        }
        return matchPrefixCandidates(flagCandidates, currentToken, valuePrefix);
      }

      const candidates: Candidate[] = [];
      if (!hasSubtree && !hasScope) {
        candidates.push(...PRUNE_SCOPE_CANDIDATES);
      }
      if (!hasSubtree && !hasFlatten) {
        candidates.push(PRUNE_FLATTEN_CANDIDATE);
      }
      if (!hasPreview) {
        candidates.push(PRUNE_PREVIEW_CANDIDATE);
      }
      return matchPrefixCandidates(candidates, currentToken, valuePrefix);
    }

    case "compact": {
      const { beforeToken, currentToken } = splitTrailingToken(rest);
      const valuePrefix = `${subPrefix}${beforeToken}`;
      const usedTokens = beforeToken.trim().split(/\s+/).filter(Boolean);
      const hasPruneFlag = usedTokens.includes("--prune");
      const positionalBefore = usedTokens.filter((token) => token !== "--prune");

      if (currentToken.startsWith("-")) {
        if (hasPruneFlag) return null;
        return matchPrefixCandidates(
          [
            {
              key: "--prune",
              value: "--prune",
              label: "--prune",
              description: "Physically prune abandoned side branches after compaction",
            },
          ],
          currentToken,
          valuePrefix,
        );
      }

      if (currentToken !== "") {
        return null;
      }

      if (positionalBefore.length === 0) {
        const items: AutocompleteItem[] = [
          {
            value: valuePrefix,
            label: "<startId> <endId> [--prune] [instructions]",
            description: "Specify start & end entry IDs on the active branch",
          },
        ];
        if (!hasPruneFlag) {
          items.push({
            value: `${valuePrefix}--prune `,
            label: "--prune",
            description: "Also physically prune abandoned side branches after compaction",
          });
        }
        return items;
      }

      if (positionalBefore.length === 1) {
        const items: AutocompleteItem[] = [
          {
            value: valuePrefix,
            label: "<endId> [--prune] [instructions]",
            description: "Specify the end entry ID for the range to compact",
          },
        ];
        if (!hasPruneFlag) {
          items.push({
            value: `${valuePrefix}--prune `,
            label: "--prune",
            description: "Also physically prune abandoned side branches after compaction",
          });
        }
        return items;
      }

      if (!hasPruneFlag) {
        return [
          {
            value: `${valuePrefix}--prune`,
            label: "--prune",
            description: "Physically prune abandoned side branches after compaction",
          },
        ];
      }

      return null;
    }

    case "delete-subtree": {
      const { beforeToken, currentToken } = splitTrailingToken(rest);
      const valuePrefix = `${subPrefix}${beforeToken}`;
      const usedTokens = beforeToken.trim().split(/\s+/).filter(Boolean);
      const hasDryRun = usedTokens.includes("--dry-run");
      const positionalBefore = usedTokens.filter((token) => !token.startsWith("-"));

      if (currentToken.startsWith("-")) {
        if (hasDryRun) return null;
        return matchPrefixCandidates(
          [
            {
              key: "--dry-run",
              value: "--dry-run",
              label: "--dry-run",
              description: "Preview subtree deletion plan without modifying session file",
            },
          ],
          currentToken,
          valuePrefix,
        );
      }

      if (currentToken !== "") {
        return null;
      }

      if (positionalBefore.length === 0) {
        const items: AutocompleteItem[] = [
          {
            value: valuePrefix,
            label: "<entryId> [--dry-run]",
            description: "Target entry ID whose subtree will be deleted",
          },
        ];
        if (!hasDryRun) {
          items.push({
            value: `${valuePrefix}--dry-run `,
            label: "--dry-run",
            description: "Preview subtree deletion plan without modifying session file",
          });
        }
        return items;
      }

      if (!hasDryRun) {
        return [
          {
            value: `${valuePrefix}--dry-run`,
            label: "--dry-run",
            description: "Preview subtree deletion plan without modifying session file",
          },
        ];
      }

      return null;
    }

    default:
      return null;
  }
}

function isFilePathToken(commandText: string): boolean {
  if (/\s$/.test(commandText)) return false;
  const lastToken = commandText.split(/\s+/).pop() ?? "";
  return lastToken.startsWith("@") || lastToken.startsWith('@"');
}

function isEnhancedTreeCommandContext(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
): { matched: true; argumentText: string } | { matched: false } {
  if (cursorLine !== 0) return { matched: false };
  const line = lines[cursorLine] ?? "";
  const beforeCursor = line.slice(0, cursorCol);
  const commandText = beforeCursor.trimStart();
  if (!/^\/enhanced-tree\s/i.test(commandText) || isFilePathToken(commandText)) {
    return { matched: false };
  }
  const spaceMatch = /\s/.exec(commandText);
  if (!spaceMatch) return { matched: false };
  return {
    matched: true,
    argumentText: commandText.slice(spaceMatch.index + 1),
  };
}

/**
 * Wraps Pi's built-in CombinedAutocompleteProvider so pressing Tab (`options.force === true`)
 * after `/enhanced-tree ` surfaces multi-level subcommand/modifier completions instead of dumping
 * workspace files, while passing all non-matching calls transparently through to `current`.
 */
export function createEnhancedTreeAutocompleteWrapper(
  current: AutocompleteProvider,
): AutocompleteProvider {
  if (asRecord(current) && Reflect.get(current, ENHANCED_TREE_WRAPPER_SYMBOL)) {
    return current;
  }

  const wrapped: AutocompleteProvider = {
    ...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
    async getSuggestions(
      lines,
      cursorLine,
      cursorCol,
      options,
    ): Promise<AutocompleteSuggestions | null> {
      if (options.force) {
        const match = isEnhancedTreeCommandContext(lines, cursorLine, cursorCol);
        if (match.matched) {
          const items = getEnhancedTreeArgumentCompletions(match.argumentText);
          if (items && items.length > 0) {
            return {
              items,
              prefix: match.argumentText,
            };
          }
        }
      }
      return await current.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion: current.applyCompletion.bind(current),
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol): boolean {
      const match = isEnhancedTreeCommandContext(lines, cursorLine, cursorCol);
      if (match.matched) {
        return true;
      }
      return current.shouldTriggerFileCompletion
        ? current.shouldTriggerFileCompletion(lines, cursorLine, cursorCol)
        : true;
    },
  };

  Object.defineProperty(wrapped, ENHANCED_TREE_WRAPPER_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: false,
  });

  return wrapped;
}
