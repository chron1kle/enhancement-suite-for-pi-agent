/**
 * Frontstage cross-window axiom sync + `/axioms` slash command.
 *
 * - `createAxiomSyncWatcher`: tracks the last-seen `core-axioms.json` revision (initialized
 *   silently on load / `session_start`, stat-based mtime/size short-circuit). When the revision
 *   changes it emits ONE deduplicated `[跨会话公理同步]` UI notice through the injected sink
 *   (normally `BridgeHost.emitUiNotice` with `dedupeKey: "axiom-sync:" + revision`).
 * - `createAxiomsCommandSpec`: `/axioms [list | show <id> | demote <id> | remove <id>]` with Tab
 *   completions. Output goes strictly through TUI read-only notices (0 LLM tokens, never
 *   triggers a turn or pollutes the proxy context).
 */
import { getMessages, type SupportedLocale } from "./i18n/index.ts";
import { resolveMetaMemoryDir } from "./daemon-tools.ts";
import {
  MetaMemoryStore,
  type CoreAxiom,
  type MetaCase,
  type UiNotice,
  type UiNoticeResult,
} from "./meta-memory-store.ts";

export interface AxiomSyncWatcherOptions {
  store?: MetaMemoryStore;
  metaMemoryDir?: string;
  emit?: (notice: UiNotice) => UiNoticeResult | void;
}

export interface AxiomSyncCheckResult {
  changed: boolean;
  revision: string;
  notified: boolean;
}

export interface AxiomSyncWatcher {
  /** Silently record the current revision as baseline (no notice). */
  initialize(): void;
  /** Check whether the revision changed since the last seen revision; emits at most one notice. */
  check(reason?: string): AxiomSyncCheckResult;
}

export function createAxiomSyncWatcher(options: AxiomSyncWatcherOptions = {}): AxiomSyncWatcher {
  let store = options.store;
  const getStore = (): MetaMemoryStore => {
    if (!store) {
      store = new MetaMemoryStore({ metaMemoryDir: options.metaMemoryDir ?? resolveMetaMemoryDir() });
    }
    return store;
  };
  let lastSeenRevision: string | undefined;
  let lastFingerprint: string | undefined;
  let lastNotifiedRevision: string | undefined;

  const initialize = (): void => {
    try {
      const current = getStore();
      lastFingerprint = current.getAxiomsFileFingerprint();
      lastSeenRevision = current.getAxiomsRevision();
    } catch {
      lastFingerprint = undefined;
      lastSeenRevision = undefined;
    }
  };

  const check = (reason?: string): AxiomSyncCheckResult => {
    try {
      const current = getStore();
      const fingerprint = current.getAxiomsFileFingerprint();
      if (lastSeenRevision !== undefined && fingerprint === lastFingerprint) {
        return { changed: false, revision: lastSeenRevision, notified: false };
      }
      const revision = current.getAxiomsRevision();
      lastFingerprint = fingerprint;
      if (lastSeenRevision === undefined) {
        lastSeenRevision = revision;
        return { changed: false, revision, notified: false };
      }
      if (revision === lastSeenRevision) {
        return { changed: false, revision, notified: false };
      }
      const previousRevision = lastSeenRevision;
      lastSeenRevision = revision;
      if (lastNotifiedRevision === revision) {
        return { changed: true, revision, notified: false };
      }
      lastNotifiedRevision = revision;
      const axioms = current.listAxioms();
      const m = getMessages().frontstageAxioms;
      const notice: UiNotice = {
        title: m.syncNoticeTitle,
        message: m.syncNoticeMessage(previousRevision.slice(0, 12), revision.slice(0, 12), axioms.length),
        level: "info",
        dedupeKey: `axiom-sync:${revision}`,
        details: {
          reason: reason ?? "revision_changed",
          previousRevision,
          revision,
          axiomCount: axioms.length,
        },
      };
      try {
        options.emit?.(notice);
      } catch {
        // UI notice emission must never break the agent hook.
      }
      return { changed: true, revision, notified: true };
    } catch {
      return { changed: false, revision: lastSeenRevision ?? "", notified: false };
    }
  };

  initialize();
  return { initialize, check };
}

// ---------------------------------------------------------------------------
// /axioms command
// ---------------------------------------------------------------------------

export interface AxiomsCommandContext {
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
}

export interface AxiomsCompletionItem {
  value: string;
  label: string;
  description?: string;
}

export interface AxiomsCommandSpec {
  description: string;
  getArgumentCompletions: (argumentPrefix: string) => AxiomsCompletionItem[] | null;
  handler: (args: string, ctx?: AxiomsCommandContext) => Promise<void>;
}

export const AXIOMS_SUBCOMMANDS = ["list", "ls", "show", "demote", "remove"] as const;

export function formatAxiomSummaryLine(axiom: CoreAxiom): string {
  const title = axiom.title.length > 60 ? `${axiom.title.slice(0, 59)}…` : axiom.title;
  return `[${axiom.id}] ${axiom.domain} | ${title} | hit=${axiom.hitCount} · sessions=${axiom.verifiedSessions.length} · source=${axiom.source}`;
}

export function formatAxiomDetail(axiom: CoreAxiom, localeOverride?: SupportedLocale): string {
  const m = getMessages(localeOverride).frontstageAxioms;
  const lines: string[] = [];
  lines.push(`[${axiom.id}] ${axiom.title}`);
  lines.push(`domain: ${axiom.domain} · source: ${axiom.source} · hitCount: ${axiom.hitCount} · verifiedSessions: ${axiom.verifiedSessions.length}`);
  lines.push(`Trigger: ${axiom.trigger}`);
  lines.push(`Anti-Trigger: ${axiom.antiTrigger}`);
  lines.push(`Symptom: ${axiom.symptom}`);
  lines.push(`RootCause: ${axiom.rootCause}`);
  lines.push("Remediation:");
  if (axiom.remediation.length === 0) lines.push(m.detailRemediationEmpty);
  axiom.remediation.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  return lines.join("\n");
}

function formatCaseDemotedLine(demoted: MetaCase): string {
  return `[${demoted.id}] ${demoted.domain} | ${demoted.symptom} ${demoted.signature}`;
}

export interface AxiomsCommandOptions {
  store?: MetaMemoryStore;
  metaMemoryDir?: string;
  now?: () => number;
}

export function createAxiomsCommandSpec(options: AxiomsCommandOptions = {}): AxiomsCommandSpec {
  let store = options.store;
  const getStore = (): MetaMemoryStore => {
    if (!store) {
      store = new MetaMemoryStore({
        metaMemoryDir: options.metaMemoryDir ?? resolveMetaMemoryDir(),
        ...(options.now ? { now: options.now } : {}),
      });
    }
    return store;
  };

  const completionCandidates = (): AxiomsCompletionItem[] => {
    const m = getMessages().frontstageAxioms;
    const items: AxiomsCompletionItem[] = [
      ...AXIOMS_SUBCOMMANDS.map((sub) => ({
        value: sub,
        label: sub,
        description: m.subcommandDescriptions[sub],
      })),
      {
        value: "help",
        label: "help",
        description: m.completionHelp,
      },
      {
        value: "--help",
        label: "--help",
        description: m.completionHelpAlias,
      },
      {
        value: "-h",
        label: "-h",
        description: m.completionHelpAlias,
      },
    ];
    let axioms: CoreAxiom[] = [];
    try {
      axioms = getStore().listAxioms();
    } catch {
      axioms = [];
    }
    for (const axiom of axioms) {
      const title = axiom.title.length > 48 ? `${axiom.title.slice(0, 47)}…` : axiom.title;
      items.push({
        value: axiom.id,
        label: axiom.id,
        description: `${axiom.domain} · ${title}`,
      });
    }
    return items;
  };

  const getArgumentCompletions = (argumentPrefix: string): AxiomsCompletionItem[] | null => {
    const prefix = String(argumentPrefix ?? "");
    const hasTrailingSpace = /\s$/.test(prefix);
    const trimmedRight = prefix.replace(/\s+$/, "");
    const tokens = trimmedRight.length === 0 ? [] : trimmedRight.split(/\s+/);
    const candidates = completionCandidates();
    // Empty prefix (or only whitespace): full candidate list.
    if (tokens.length === 0) return candidates;
    // First token (no trailing space): subcommands + axiom ids.
    if (tokens.length === 1 && !hasTrailingSpace) {
      const partial = tokens[0].toLowerCase();
      const filtered = candidates.filter((item) =>
        `${item.value} ${item.label} ${item.description ?? ""}`.toLowerCase().includes(partial),
      );
      return filtered.length > 0 ? filtered : null;
    }
    // Second token context: show/demote/remove complete live axiom ids.
    const sub = tokens[0].toLowerCase();
    const partial = (tokens[1] ?? "").toLowerCase();
    if (sub === "show" || sub === "demote" || sub === "remove") {
      const ids = candidates.filter((item) => /^[A-Za-z]+\d+$/.test(item.value));
      const filtered = ids.filter((item) =>
        `${item.value} ${item.label} ${item.description ?? ""}`.toLowerCase().includes(partial),
      );
      return filtered.length > 0 ? filtered : null;
    }
    return null;
  };

  const handler = async (args: string, ctx?: AxiomsCommandContext): Promise<void> => {
    const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
      if (ctx?.ui && typeof ctx.ui.notify === "function") ctx.ui.notify(message, level);
    };
    const m = getMessages().frontstageAxioms;
    const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
    const subcommand = (tokens[0] ?? "list").toLowerCase();
    try {
      const current = getStore();
      if (subcommand === "list" || subcommand === "ls") {
        const axioms = current.listAxioms();
        if (axioms.length === 0) {
          notify(m.listEmpty, "info");
          return;
        }
        const lines = [
          m.listHeader(current.getAxiomsRevision().slice(0, 12), axioms.length),
          ...axioms.map((axiom) => formatAxiomSummaryLine(axiom)),
        ];
        notify(lines.join("\n"), "info");
        return;
      }
      if (subcommand === "show") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify(m.showUsage, "warning");
          return;
        }
        const axiom = current.getAxiom(id);
        if (!axiom) {
          notify(m.showNotFound(id), "warning");
          return;
        }
        notify(formatAxiomDetail(axiom), "info");
        return;
      }
      if (subcommand === "demote") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify(m.demoteUsage, "warning");
          return;
        }
        const result = await current.demoteAxiom(id);
        notify(
          m.demoteDone(
            result.axiom?.id ?? id,
            result.case ? formatCaseDemotedLine(result.case) : "",
            result.revision.slice(0, 12),
          ),
          "info",
        );
        return;
      }
      if (subcommand === "remove") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify(m.removeUsage, "warning");
          return;
        }
        const result = await current.removeAxiom(id);
        notify(m.removeDone(result.removedId ?? id, result.revision.slice(0, 12)), "info");
        return;
      }
      if (subcommand === "help" || subcommand === "-h" || subcommand === "--help") {
        notify(m.helpText, "info");
        return;
      }
      notify(m.unknownSubcommand(subcommand), "warning");
    } catch (error) {
      notify(m.executionFailed(error instanceof Error ? error.message : String(error)), "error");
    }
  };

  return {
    description: getMessages().frontstageAxioms.commandDescription,
    getArgumentCompletions,
    handler,
  };
}
