import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readLeafMap } from "./git-sync.ts";
import { applyHandbookUpdateAsync, HandbookCache } from "./handbook-store.ts";
import { queryMemory } from "./memory-store.ts";
import { isSessionWritable, readOnlySecondaryMessage } from "./session-lease-guard.ts";
import { getBranchMemoryPaths, isCompanionInitialized } from "./storage.ts";
import {
  ACTIVE_DECISIONS_SECTION,
  HANDBOOK_SECTIONS,
  LEGACY_ACTIVE_DECISIONS_SECTION,
  MAX_HANDBOOK_CHARS,
  SCHEDULING_POLICY_SECTION,
  USER_AMENDED_SECTION,
} from "./types.ts";

const MemoryQueryParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("index"),
      Type.Literal("range"),
      Type.Literal("search"),
      Type.Literal("get"),
    ],
    {
      description:
        "Two-step query mode: index/range/search inspect lightweight memory/index.json only; get fetches full interaction details (max 5 per call).",
    },
  ),
  startId: Type.Optional(
    Type.String({
      description:
        "Start entry ID for action='range' (supports pasting coordinates from [Compacted Context Block: startId..endId]).",
    }),
  ),
  endId: Type.Optional(
    Type.String({
      description: "End entry ID for action='range'.",
    }),
  ),
  entryId: Type.Optional(
    Type.String({
      description: "Locate interaction(s) containing a specific session entry ID (supports entryAliases).",
    }),
  ),
  query: Type.Optional(
    Type.String({
      description:
        "Case-insensitive search substring for action='search' across userIntent, shortSummary, filesTouched, toolsUsed.",
    }),
  ),
  interactionIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Interaction IDs (e.g. ['int-0001']) for action='get' (capped at 5).",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 50,
      description: "Maximum compact index rows to return for index/range/search (default 20, max 50).",
    }),
  ),
});

const HandbookSectionSchema = Type.Union(
  [
    Type.Literal(HANDBOOK_SECTIONS[0]),
    Type.Literal(HANDBOOK_SECTIONS[1]),
    Type.Literal(HANDBOOK_SECTIONS[2]),
    Type.Literal(HANDBOOK_SECTIONS[3]),
    Type.Literal(HANDBOOK_SECTIONS[4]),
    Type.Literal(HANDBOOK_SECTIONS[5]),
    Type.Literal(LEGACY_ACTIVE_DECISIONS_SECTION),
  ],
  {
    description: `Target handbook section (${HANDBOOK_SECTIONS.join(" | ")}). Legacy alias "${LEGACY_ACTIVE_DECISIONS_SECTION}" maps to "${ACTIVE_DECISIONS_SECTION}". "${SCHEDULING_POLICY_SECTION}" is hot-mounted and editable by agents—Modify this section with caution. "${USER_AMENDED_SECTION}" requires explicit user approval and allowUserAmended: true.`,
  },
);

const HandbookUpdateParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("read"),
      Type.Literal("replace_section"),
      Type.Literal("append_item"),
      Type.Literal("remove_item"),
      Type.Literal("set_full"),
    ],
    {
      description:
        "Write action to perform on branch-scoped HANDBOOK.md (replace_section, append_item, remove_item, set_full). Never call 'read' before routine updates—live state is already mounted at [Branch Handbook]; reserve 'read' solely for inspecting cold-folded Exploration Trail details on demand.",
    },
  ),
  section: Type.Optional(HandbookSectionSchema),
  content: Type.Optional(
    Type.String({
      description:
        "Replacement or appended content (max total handbook size is 10,000 characters).",
    }),
  ),
  match: Type.Optional(
    Type.String({
      description: "Substring used by action='remove_item' to remove matching lines.",
    }),
  ),
  allowUserAmended: Type.Optional(
    Type.Boolean({
      description: `Must be set to true ONLY after obtaining explicit user approval to modify or delete entries in "${USER_AMENDED_SECTION}". Leave omitted/false otherwise.`,
    }),
  ),
});

export function registerBranchMemoryTools(
  pi: ExtensionAPI,
  handbookCache: HandbookCache,
  options: { lightMode?: boolean } = {},
): void {
  pi.registerTool({
    name: "memory_query",
    label: "Memory Query",
    description:
      "Two-step query over branch-synchronized offline interaction memory. Use action='index'|'range'|'search' first to inspect lightweight summaries/entry coordinates (including compacted or physically pruned [Compacted Context Block: startId..endId] spans), then action='get' with up to 5 interactionIds for full details.",
    promptSnippet:
      "Query offline branch interaction memory (index/range/search -> get) to trace past turns or compacted blocks.",
    promptGuidelines: [
      "Always use memory_query in two steps: call index/range/search first, then call get on at most 5 specific interactionIds.",
      "When encountering [Compacted Context Block: startId..endId], pass startId and endId to memory_query({ action: 'range', startId, endId }) to recover the original interactions.",
    ],
    parameters: MemoryQueryParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return {
          content: [
            {
              type: "text",
              text: "Current session has no persistent session file (--no-session); offline branch memory is unavailable.",
            },
          ],
          details: { persisted: false, matchedIds: [] },
        };
      }

      const paths = getBranchMemoryPaths(sessionFile);
      if (!isCompanionInitialized(paths.companionDir)) {
        return {
          content: [
            {
              type: "text",
              text: "Offline branch memory is empty (no interactions recorded on this branch yet).",
            },
          ],
          details: { initialized: false, matchedIds: [] },
        };
      }

      const leafMap = readLeafMap(paths);
      const branchEntries = ctx.sessionManager.getBranch();
      const outcome = queryMemory(paths, params, branchEntries, leafMap.entryAliases);

      return {
        content: [{ type: "text", text: outcome.text }],
        details: {
          action: params.action,
          matchedIds: outcome.matchedIds,
        },
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });

  // M10.7: lightweight offline-memory-only mode exposes ONLY the read-only memory_query tool.
  if (options.lightMode === true) {
    return;
  }

  pi.registerTool({
    name: "handbook_update",
    label: "Handbook Update",
    description: `Update the branch-scoped live HANDBOOK.md (${HANDBOOK_SECTIONS.join(", ")}). Current HANDBOOK.md state (single-line empty-state notice or hot/cold projected content) is always mounted in real time at [Branch Handbook] near the request tail—update directly with replace_section, append_item, remove_item, or set_full and never call action="read" before routine updates (reserve on-demand "read" solely for cold-folded Exploration Trail details). "${USER_AMENDED_SECTION}" is protected: never modify or delete it without explicit user approval and allowUserAmended: true. "${SCHEDULING_POLICY_SECTION}" is hot-mounted and agent-editable—Modify this section with caution. Record common directories/key file paths, high-frequency term definitions, tacit conventions/habits, active decisions, exploration baselines, open questions, and natural-language scheduling policy within the ${MAX_HANDBOOK_CHARS}-character limit without shifting focus from the user's primary task.`,
    promptSnippet:
      "Update branch-scoped live HANDBOOK.md directly via replace_section/append_item/remove_item/set_full (6 sections; live state is mounted at [Branch Handbook]; never pre-read; allowUserAmended: true required for Amended by user; modify Scheduling Policy with caution).",
    promptGuidelines: [
      'Live HANDBOOK.md state (empty-state notice or hot/cold projected content) is always mounted under [Branch Handbook] near the request tail; call replace_section, append_item, remove_item, or set_full directly and NEVER call handbook_update({ action: "read" }) before routine updates (reserve on-demand read solely for cold-folded Exploration Trail details).',
      `Keep HANDBOOK.md concise and under ${MAX_HANDBOOK_CHARS} characters across the ${HANDBOOK_SECTIONS.length} sections (Tacit Conventions: common project directories/key file paths, high-frequency term definitions, tacit reasoning/collaboration habits; ${ACTIVE_DECISIONS_SECTION} [legacy alias: ${LEGACY_ACTIVE_DECISIONS_SECTION}]; Exploration Trail [cold-folded when >1,500 chars unless tagged [P0]]; Open / Suspended Questions; ${USER_AMENDED_SECTION} [protected]; ${SCHEDULING_POLICY_SECTION} [hot, Modify this section with caution]).`,
      `Never modify or delete "${USER_AMENDED_SECTION}" entries without asking the user first and receiving explicit approval; only then retry with allowUserAmended: true.`,
      `"${SCHEDULING_POLICY_SECTION}" does not require allowUserAmended, but Modify this section with caution because it governs natural-language scheduling policy.`,
      "Optional inline tags [P0], [user], and [until: YYYY-MM-DD] are supported; never silently alter expired [until: ...] or Amended by user items—verify with the user first.",
      "Treat [Branch Handbook] strictly as background reference and standing constraints—never let tail recency shift focus away from the user's primary task.",
    ],
    parameters: HandbookUpdateParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return {
          content: [
            {
              type: "text",
              text: "Current session has no persistent session file (--no-session); HANDBOOK.md persistence is disabled.",
            },
          ],
          details: { persisted: false },
        };
      }

      const paths = getBranchMemoryPaths(sessionFile);
      const leafId = ctx.sessionManager.getLeafId();

      if (!isSessionWritable(sessionFile) && params.action !== "read") {
        return {
          content: [{ type: "text", text: readOnlySecondaryMessage(sessionFile) }],
          details: { persisted: false, readOnly: true, action: params.action },
          isError: true,
        };
      }

      // Sync any external human edits on disk before mutating
      if (params.action !== "read") {
        try {
          await handbookCache.syncExternalEditAsync(paths, leafId);
        } catch {
          // Single snapshot failure is isolated by the queue; applyHandbookUpdateAsync
          // still enforces its own lease check before writing.
        }
      }

      const outcome = await applyHandbookUpdateAsync(paths, params, leafId, handbookCache);
      return {
        content: [{ type: "text", text: outcome.text }],
        details: {
          action: params.action,
          section: params.section,
          charCount: outcome.charCount,
          committed: Boolean(outcome.committed),
          ...(outcome.removedCount !== undefined ? { removedCount: outcome.removedCount } : {}),
          ...(outcome.userAuthorized ? { userAuthorized: true } : {}),
        },
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}
