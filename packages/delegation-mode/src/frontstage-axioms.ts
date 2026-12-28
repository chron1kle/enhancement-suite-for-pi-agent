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
      const notice: UiNotice = {
        title: "跨会话公理同步",
        message: `Tier-1 公理库已更新（revision ${previousRevision.slice(0, 12)} → ${revision.slice(0, 12)}，当前 ${axioms.length} 条）。其他窗口请以最新公理为准；可用 /axioms list 查看。`,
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

const AXIOMS_SUBCOMMAND_DESCRIPTIONS: Record<(typeof AXIOMS_SUBCOMMANDS)[number], string> = {
  list: "列出 Tier-1 核心公理（id / domain / title / hitCount）",
  ls: "列出 Tier-1 核心公理（list 别名）",
  show: "查看单条公理的完整内容（Trigger / Anti-Trigger / RootCause / Remediation）",
  demote: "将公理降级回 Tier-2 cases.json 并重渲染 DAEMON-PLAYBOOK.md",
  remove: "从 Tier-1 core-axioms.json 删除公理并重渲染 DAEMON-PLAYBOOK.md",
};

const AXIOMS_HELP_TEXT = [
  "【功能简介】",
  "  /axioms — 查看与维护跨会话共享的 Tier-1 核心公理库（core-axioms.json），",
  "  变更后原子重渲染 DAEMON-PLAYBOOK.md，并经跨窗口通知同步其他窗口。",
  "",
  "【语法与子命令】",
  "  /axioms [list|ls]           列出全部 Tier-1 核心公理摘要（默认动作）",
  "  /axioms show <id>           查看单条公理完整字段（Trigger / Anti-Trigger / RootCause / Remediation）",
  "  /axioms demote <id>         将公理降级回 Tier-2 cases.json 并重渲染 DAEMON-PLAYBOOK.md",
  "  /axioms remove <id>         从 Tier-1 core-axioms.json 删除公理并重渲染 DAEMON-PLAYBOOK.md",
  "  /axioms help | --help | -h  显示本结构化使用说明",
  "",
  "【快捷键对照】",
  "  /axioms 本身无独立快捷键；控制面快捷键参考：",
  "  - ctrl+alt+o：切换主输入框与下方 Sessions Tree 焦点",
  "  - ctrl+alt+m：打开全局多会话模型调音台",
  "  - alt+shift+q：暂存当前草稿并拼接到下次交互（撤销用 /hold pop）",
  "",
  "【常用示例】",
  "  /axioms",
  "  /axioms list",
  "  /axioms show E1",
  "  /axioms demote E3",
  "  /axioms remove E7",
  "",
  "【状态限制与注意事项】",
  "  - 输出严格走纯 TUI 只读通知，消耗 0 LLM tokens，不触发模型回合、不污染主会话上下文。",
  "  - demote / remove 写入前自动加跨进程文件锁并原子替换，同时触发 [跨会话公理同步] 通知。",
  "  - 请先用 /axioms show <id> 核对影响范围，再执行 demote 或 remove。",
].join("\n");

export function formatAxiomSummaryLine(axiom: CoreAxiom): string {
  const title = axiom.title.length > 60 ? `${axiom.title.slice(0, 59)}…` : axiom.title;
  return `[${axiom.id}] ${axiom.domain} | ${title} | hit=${axiom.hitCount} · sessions=${axiom.verifiedSessions.length} · source=${axiom.source}`;
}

export function formatAxiomDetail(axiom: CoreAxiom): string {
  const lines: string[] = [];
  lines.push(`[${axiom.id}] ${axiom.title}`);
  lines.push(`domain: ${axiom.domain} · source: ${axiom.source} · hitCount: ${axiom.hitCount} · verifiedSessions: ${axiom.verifiedSessions.length}`);
  lines.push(`Trigger: ${axiom.trigger}`);
  lines.push(`Anti-Trigger: ${axiom.antiTrigger}`);
  lines.push(`Symptom: ${axiom.symptom}`);
  lines.push(`RootCause: ${axiom.rootCause}`);
  lines.push("Remediation:");
  if (axiom.remediation.length === 0) lines.push("  （暂无）");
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
    const items: AxiomsCompletionItem[] = [
      ...AXIOMS_SUBCOMMANDS.map((sub) => ({
        value: sub,
        label: sub,
        description: AXIOMS_SUBCOMMAND_DESCRIPTIONS[sub],
      })),
      {
        value: "help",
        label: "help",
        description: "显示 /axioms 结构化使用说明（亦支持 --help / -h）",
      },
      {
        value: "--help",
        label: "--help",
        description: "显示 /axioms 结构化使用说明（同 help）",
      },
      {
        value: "-h",
        label: "-h",
        description: "显示 /axioms 结构化使用说明（同 help）",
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
    const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
    const subcommand = (tokens[0] ?? "list").toLowerCase();
    try {
      const current = getStore();
      if (subcommand === "list" || subcommand === "ls") {
        const axioms = current.listAxioms();
        if (axioms.length === 0) {
          notify("/axioms：Tier-1 公理库为空（core-axioms.json 尚无公理）。", "info");
          return;
        }
        const lines = [
          `/axioms list · revision ${current.getAxiomsRevision().slice(0, 12)} · 共 ${axioms.length} 条`,
          ...axioms.map((axiom) => formatAxiomSummaryLine(axiom)),
        ];
        notify(lines.join("\n"), "info");
        return;
      }
      if (subcommand === "show") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify("用法：/axioms show <id>（例：/axioms show E1）", "warning");
          return;
        }
        const axiom = current.getAxiom(id);
        if (!axiom) {
          notify(`/axioms show：未找到公理 ${id}。可用 /axioms list 查看现有公理。`, "warning");
          return;
        }
        notify(formatAxiomDetail(axiom), "info");
        return;
      }
      if (subcommand === "demote") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify("用法：/axioms demote <id>（降级回 Tier-2 cases.json）", "warning");
          return;
        }
        const result = await current.demoteAxiom(id);
        notify(
          `/axioms demote：公理 ${result.axiom?.id ?? id} 已降级回 Tier-2 病例 ${result.case ? formatCaseDemotedLine(result.case) : ""}（revision ${result.revision.slice(0, 12)}）`,
          "info",
        );
        return;
      }
      if (subcommand === "remove") {
        const id = tokens[1] ?? "";
        if (!id) {
          notify("用法：/axioms remove <id>（从 core-axioms.json 删除）", "warning");
          return;
        }
        const result = await current.removeAxiom(id);
        notify(
          `/axioms remove：公理 ${result.removedId ?? id} 已从 core-axioms.json 删除（revision ${result.revision.slice(0, 12)}）`,
          "info",
        );
        return;
      }
      if (subcommand === "help" || subcommand === "-h" || subcommand === "--help") {
        notify(AXIOMS_HELP_TEXT, "info");
        return;
      }
      notify(
        `/axioms：未知子命令 ${subcommand}（可用：list | show <id> | demote <id> | remove <id> | help）`,
        "warning",
      );
    } catch (error) {
      notify(`/axioms 执行失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  return {
    description:
      "查看/维护跨会话 Tier-1 公理库（/axioms [list|show|demote|remove|help]；0 LLM tokens 纯 TUI 通知）",
    getArgumentCompletions,
    handler,
  };
}
