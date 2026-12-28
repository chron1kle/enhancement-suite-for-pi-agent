import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * M9.7/M10 modular System Prompt composer for every delegation role.
 *
 * Base building blocks live in `prompts/*.md` (leaf role × backend combinations) and root role
 * templates live next to this module (`proxy.md`, `orchestrator.md`, `daemon.md`, `worker.md`).
 * The bridge recursively freezes profile prompt files into `policy-snapshot/prompts/` (and any
 * configured external overlay directory into `policy-snapshot/overlays/`) on `/reload`.
 *
 * Composition is pure, deterministic and keyed only by `(profile, backend)`, so identical
 * snapshot bytes always yield byte-identical system prompts for KV-Cache reuse. Optional
 * private overlays (`overlays/<role>.md` and/or `overlays/<profile>--<backend>.md`) are appended
 * in a fixed order after the base prompt; they never alter base block resolution.
 *
 * No transient worktree or staging paths are embedded here: the base directory is always derived
 * from the policy snapshot/profile context or this module's own location.
 */

export type LeafPromptProfile = "worker" | "read-only";
export type LeafPromptBackend = "pi-rpc" | "agy-cli";
export type DelegationPromptRole = "proxy" | "orchestrator" | LeafPromptProfile | "daemon";

export interface LeafSystemPromptContextLike {
  profile?: string;
  backend?: string;
  profileDir?: string;
  snapshotDir?: string;
  workerName?: string;
  readOnly?: boolean;
  tools?: readonly string[];
}

export interface RuntimeConfigCardHeavySlot {
  readonly model: string;
  readonly maxConcurrent?: number;
  readonly defaultThinkingLevel?: string;
}

export interface RuntimeConfigCardRotationPool {
  readonly id: string;
  readonly models: readonly string[];
  readonly maxConcurrent?: number;
}

export interface RuntimeConfigCardOverflow {
  readonly primaryOverflowThreshold?: number;
  readonly overflowModels?: readonly string[];
  readonly recommendedBackends?: readonly string[];
}

export interface RuntimeConfigCardInPlaceRetry {
  readonly maxRetries?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly freeQuotaMaxRetries?: number;
  readonly freeQuotaRetryDelayMs?: number;
}

export interface RuntimeConfigCardDaemonConfig {
  readonly selfProtectModel?: string;
  readonly selfProtectThinking?: string;
  readonly selfProtectThreshold?: number;
  readonly selfHealFreeFallbackModel?: string;
}

export interface RuntimeConfigCardAgyCli {
  readonly defaultModel?: string;
  readonly defaultThinkingLevel?: string;
  readonly probeIntervalMs?: number;
  readonly maxZeroActivityMs?: number;
}

/**
 * Frozen snapshot of effective policy values rendered into the tail runtime
 * configuration card by `resolveSystemPrompt(ctx)`. Zero private literals:
 * every value comes strictly from the merged policy configuration.
 */
export interface RuntimeConfigCardSnapshot {
  readonly defaultBackend?: string;
  readonly maxTotalWorkers?: number;
  readonly leafIdleSuspendMs?: number;
  readonly primaryModel?: string;
  readonly modelDefaultThinkingLevels?: Readonly<Record<string, string>>;
  readonly maxThinkingByModel?: Readonly<Record<string, string>>;
  readonly heavySlots?: readonly RuntimeConfigCardHeavySlot[];
  readonly rotationPools?: readonly RuntimeConfigCardRotationPool[];
  readonly overflow?: RuntimeConfigCardOverflow;
  readonly fallbackChain?: readonly string[];
  readonly orchestratorChain?: readonly string[];
  readonly daemonChain?: readonly string[];
  readonly freeTierModels?: readonly string[];
  readonly webToStudioPairs?: Readonly<Record<string, string>>;
  readonly studioHoldSec?: number;
  readonly progressiveHoldSec?: readonly number[];
  readonly inPlaceRetry?: RuntimeConfigCardInPlaceRetry;
  readonly errorRulesSummary?: readonly string[];
  readonly degenerationJudgeModel?: string;
  readonly degenerationJudgeTimeoutMs?: number;
  readonly degenerationMaxReplays?: number;
  readonly daemonConfig?: RuntimeConfigCardDaemonConfig;
  readonly agyCli?: RuntimeConfigCardAgyCli;
  readonly extraToolsByProfile?: Readonly<Record<string, readonly string[]>>;
}

export interface RoleSystemPromptComposeOptions {
  /** Optional external overlay directory (profile `overlaysDir`); snapshot overlays win first. */
  overlaysDir?: string;
  /** Optional frozen runtime configuration snapshot appended as a role/backend-scoped card. */
  configCard?: RuntimeConfigCardSnapshot;
}

export interface ComposedLeafPrompt {
  content: string;
  blocks: readonly string[];
  baseDir: string;
  overlays: readonly string[];
}

export const PROMPT_BLOCK_FILES = {
  core: "leaf-core.md",
  workerWrite: "leaf-worker-write.md",
  readonlyAudit: "leaf-readonly-audit.md",
  piRpcRuntime: "leaf-pi-rpc-runtime.md",
  agyCliRuntime: "leaf-agy-cli-runtime.md",
  agyCliAudit: "leaf-agy-cli-audit.md",
  tailHandbook: "leaf-tail-handbook.md",
} as const;

export type PromptBlockKey = keyof typeof PROMPT_BLOCK_FILES;

/** Fixed block sequence for each of the four leaf role × backend combinations. */
export const LEAF_PROMPT_BLOCKS: Record<LeafPromptProfile, Record<LeafPromptBackend, readonly PromptBlockKey[]>> = {
  worker: {
    "pi-rpc": ["core", "workerWrite", "piRpcRuntime", "tailHandbook"],
    "agy-cli": ["core", "agyCliRuntime"],
  },
  "read-only": {
    "pi-rpc": ["core", "readonlyAudit", "piRpcRuntime", "tailHandbook"],
    "agy-cli": ["core", "readonlyAudit", "agyCliAudit"],
  },
};

/** Root role template file per non-leaf role (also used as leaf fallback). */
export const ROLE_PROMPT_TEMPLATES: Readonly<Record<string, string>> = {
  proxy: "proxy.md",
  orchestrator: "orchestrator.md",
  daemon: "daemon.md",
  worker: "worker.md",
};

const DEFAULT_BASE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveBlocksBaseDir(ctx?: LeafSystemPromptContextLike): string {
  const snapshot = ctx?.snapshotDir?.trim();
  const profile = ctx?.profileDir?.trim();
  // Snapshot immutability wins: once a frozen snapshot contains prompts/, never
  // fall through to the live profile directory for the same binding.
  if (snapshot && existsSync(join(snapshot, "prompts"))) return snapshot;
  if (profile && existsSync(join(profile, "prompts"))) return profile;
  return DEFAULT_BASE_DIR;
}

function readPromptBlock(baseDir: string, key: PromptBlockKey): string {
  const fileName = PROMPT_BLOCK_FILES[key];
  const candidates = [join(baseDir, "prompts", fileName), join(DEFAULT_BASE_DIR, "prompts", fileName)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8").trimEnd();
  }
  throw new Error(`Missing M9.7 prompt block: ${fileName} (baseDir=${baseDir})`);
}

function readRoleTemplate(ctx: LeafSystemPromptContextLike, fileName: string): string | undefined {
  const snapshot = ctx?.snapshotDir?.trim();
  const profile = ctx?.profileDir?.trim();
  const candidates = [
    ...(snapshot ? [join(snapshot, fileName), join(snapshot, "base-templates", fileName)] : []),
    ...(profile ? [join(profile, fileName)] : []),
    join(DEFAULT_BASE_DIR, fileName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8").trimEnd();
  }
  return undefined;
}

function overlaySearchDirs(
  ctx: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): string[] {
  const dirs: string[] = [];
  const snapshot = ctx?.snapshotDir?.trim();
  const profile = ctx?.profileDir?.trim();
  const extra = options?.overlaysDir?.trim();
  // Deterministic precedence: frozen snapshot overlay mirror first (KV-Cache stability),
  // then profile-local overlays, then the configured external overlays directory.
  if (snapshot) dirs.push(join(snapshot, "overlays"));
  if (profile) dirs.push(join(profile, "overlays"));
  if (extra) dirs.push(extra);
  dirs.push(join(DEFAULT_BASE_DIR, "overlays"));
  return [...new Set(dirs)];
}

function findOverlayFile(
  dirs: readonly string[],
  fileName: string,
): string | undefined {
  for (const dir of dirs) {
    const candidate = join(dir, fileName);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve matching overlay contents for a role. Deterministic order:
 *   1. `<profile>.md` (role-wide overlay; skipped for `agy-cli` leaf backends so
 *      `pi-rpc`-specific leaf overlays never leak into heterogeneous CLI sandboxes)
 *   2. `<profile>--<backend>.md` (backend-specific overlay, when a backend is known)
 * Each overlay is read from the first overlay directory that contains it.
 */
function collectRoleOverlays(
  ctx: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): { overlays: string[]; content: string } {
  const profile = ctx?.profile?.trim().toLowerCase() ?? "";
  if (!profile) return { overlays: [], content: "" };
  const backend = ctx?.backend?.trim().toLowerCase() ?? "";
  const dirs = overlaySearchDirs(ctx, options);
  const isolateLeafBackendOnly = isLeafPromptProfile(profile) && backend === "agy-cli";
  const names = isolateLeafBackendOnly
    ? [`${profile}--${backend}.md`]
    : [`${profile}.md`, ...(backend ? [`${profile}--${backend}.md`] : [])];
  const overlays: string[] = [];
  const parts: string[] = [];
  for (const name of names) {
    const file = findOverlayFile(dirs, name);
    if (!file) continue;
    const text = readFileSync(file, "utf8").trim();
    if (!text) continue;
    overlays.push(name);
    parts.push(text);
  }
  return { overlays, content: parts.join("\n\n") };
}

function formatThinkingMap(map?: Readonly<Record<string, string>>): string | undefined {
  if (!map) return undefined;
  const entries = Object.entries(map)
    .filter(([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return undefined;
  return entries.map(([k, v]) => `\`${k}\`=${v}`).join("、");
}

function formatDurationMinutes(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "未配置";
  if (ms <= 0) return `${ms}ms（已禁用）`;
  const mins = ms / 60_000;
  return Number.isInteger(mins) ? `${ms}ms（${mins}m）` : `${ms}ms`;
}

function formatExtraToolSummary(
  extraToolsByProfile?: Readonly<Record<string, readonly string[]>>,
  profile?: string,
  includeAllProfiles = false,
): string | undefined {
  if (!extraToolsByProfile) return undefined;
  if (includeAllProfiles) {
    const entries = Object.entries(extraToolsByProfile)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, tools]) => {
        const list = (tools ?? []).filter((t) => typeof t === "string" && t.trim().length > 0);
        return `${role}: ${list.length}`;
      });
    return entries.length > 0 ? entries.join(" / ") : undefined;
  }
  if (!profile) return undefined;
  const tools = (extraToolsByProfile[profile] ?? []).filter(
    (t) => typeof t === "string" && t.trim().length > 0,
  );
  if (tools.length === 0) return "0 个（无增量外部工具）";
  const preview = tools.slice(0, 20).map((t) => `\`${t}\``).join("、");
  const tail = tools.length > 20 ? ` 等共 ${tools.length} 个` : `（共 ${tools.length} 个）`;
  return `${preview}${tail}`;
}

/**
 * Render the frozen dynamic configuration card appended at the tail of
 * `resolveSystemPrompt(ctx)`, strictly sliced by `(profile, backend)`:
 * - Never renders `pi-rpc` model policy / mutual-backup pool / Judge to `agy-cli`.
 * - Never renders orchestration or daemon chains to leaf profiles.
 * - Never injects `pi-rpc`-only extra MCP tools into `agy-cli`.
 */
export function renderRuntimeConfigCard(
  ctx: LeafSystemPromptContextLike,
  card?: RuntimeConfigCardSnapshot,
): string {
  if (!card) return "";
  const profile = ctx?.profile?.trim().toLowerCase() ?? "";
  const backend = ctx?.backend?.trim().toLowerCase() ?? "";
  if (!profile) return "";

  const isLeaf = isLeafPromptProfile(profile);
  const isAgyCli = backend === "agy-cli";
  const lines: string[] = ["## 当前运行配置卡（快照冻结）"];

  if (isLeaf && isAgyCli) {
    if (card.agyCli?.defaultModel) {
      lines.push(`- 默认模型：\`${card.agyCli.defaultModel}\``);
    }
    if (card.agyCli?.defaultThinkingLevel) {
      lines.push(`- 默认思考档位：\`${card.agyCli.defaultThinkingLevel}\``);
    }
    if (card.agyCli?.probeIntervalMs || card.agyCli?.maxZeroActivityMs) {
      lines.push(
        `- 活性采样：间隔 ${formatDurationMinutes(card.agyCli.probeIntervalMs)}，零增量上限 ${formatDurationMinutes(card.agyCli.maxZeroActivityMs)}`,
      );
    }
    // Defense-in-depth: never render any mcp__* external tool names into agy-cli leaf cards,
    // regardless of whether the caller pre-filtered ctx.tools.
    lines.push("- 外部扩展工具：当前命令行沙箱仅挂载原生工具，不挂载其他后端的增量 MCP 工具。");
    return lines.length > 1 ? lines.join("\n") : "";
  }

  if (isLeaf) {
    if (card.primaryModel) lines.push(`- 主力模型：\`${card.primaryModel}\``);
    const defaultThinking = formatThinkingMap(card.modelDefaultThinkingLevels);
    if (defaultThinking) lines.push(`- 默认思考档位：${defaultThinking}`);
    const maxThinking = formatThinkingMap(card.maxThinkingByModel);
    if (maxThinking) lines.push(`- 思考档位上限：${maxThinking}`);
    if (card.heavySlots && card.heavySlots.length > 0) {
      const heavy = card.heavySlots
        .map(
          (slot) =>
            `\`${slot.model}\`（并发上限 ${slot.maxConcurrent ?? 1}，默认 \`${slot.defaultThinkingLevel ?? "max"}\`）`,
        )
        .join("；");
      lines.push(`- 重任专席：${heavy}`);
    }
    if (card.rotationPools && card.rotationPools.length > 0) {
      const pools = card.rotationPools
        .map(
          (pool) =>
            `${pool.id} [${pool.models.map((m) => `\`${m}\``).join(", ")}]（合计并发上限 ${pool.maxConcurrent ?? 1}）`,
        )
        .join("；");
      lines.push(`- 轮换池：${pools}`);
    }
    if (card.fallbackChain && card.fallbackChain.length > 0) {
      lines.push(`- 回退链：${card.fallbackChain.map((m) => `\`${m}\``).join(" → ")}`);
    }
    if (card.freeTierModels && card.freeTierModels.length > 0) {
      lines.push(
        `- 免费互备池：${card.freeTierModels.map((m) => `\`${m}\``).join("、")}（仅当池内全部冷却、即将跨入付费链尾前挂起上报）`,
      );
    }
    lines.push("- `-web` 约束：叶节点禁止运行 `-web` 模型，显式指定会自动归一化为配对 `-studio`。");
    if (card.errorRulesSummary && card.errorRulesSummary.length > 0) {
      lines.push(`- 错误规则摘要：${card.errorRulesSummary.join("；")}`);
    }
    const leafExtra = formatExtraToolSummary(card.extraToolsByProfile, profile, false);
    if (leafExtra) lines.push(`- 外部扩展工具：${leafExtra}`);
    return lines.length > 1 ? lines.join("\n") : "";
  }

  // Control plane roles: proxy / orchestrator / daemon.
  if (card.maxTotalWorkers !== undefined || card.leafIdleSuspendMs !== undefined) {
    const quotaParts: string[] = [];
    if (card.maxTotalWorkers !== undefined) {
      quotaParts.push(`在线活跃槽位上限 \`maxTotalWorkers=${card.maxTotalWorkers}\``);
    }
    if (card.leafIdleSuspendMs !== undefined) {
      quotaParts.push(`除常驻（\`resident: true\`）外全节点纯空闲自动休眠 \`leafIdleSuspendMs=${formatDurationMinutes(card.leafIdleSuspendMs)}\``);
    }
    lines.push(`- 容量与休眠：${quotaParts.join("；")}`);
  }
  if (profile === "proxy" && card.defaultBackend) {
    lines.push(`- 默认后端：\`${card.defaultBackend}\``);
  }
  if (
    (profile === "proxy" || profile === "orchestrator" || profile === "daemon") &&
    card.orchestratorChain &&
    card.orchestratorChain.length > 0
  ) {
    lines.push(`- 编排链（orchestrator）：${card.orchestratorChain.map((m) => `\`${m}\``).join(" → ")}`);
  }
  if ((profile === "proxy" || profile === "daemon") && card.daemonChain && card.daemonChain.length > 0) {
    lines.push(`- 守护独立链（daemon）：${card.daemonChain.map((m) => `\`${m}\``).join(" → ")}`);
  }
  if (card.primaryModel) lines.push(`- 叶节点主力：\`${card.primaryModel}\``);
  const defaultThinking = formatThinkingMap(card.modelDefaultThinkingLevels);
  if (defaultThinking) lines.push(`- 模型默认思考档位：${defaultThinking}`);
  const maxThinking = formatThinkingMap(card.maxThinkingByModel);
  if (maxThinking) lines.push(`- 模型思考上限：${maxThinking}`);
  if (card.heavySlots && card.heavySlots.length > 0) {
    const heavy = card.heavySlots
      .map(
        (slot) =>
          `\`${slot.model}\`（并发 ${slot.maxConcurrent ?? 1}，默认 \`${slot.defaultThinkingLevel ?? "max"}\`）`,
      )
      .join("；");
    lines.push(`- 重任专席：${heavy}`);
  }
  if (card.rotationPools && card.rotationPools.length > 0) {
    const pools = card.rotationPools
      .map(
        (pool) =>
          `${pool.id} [${pool.models.map((m) => `\`${m}\``).join(", ")}]（合计并发 ${pool.maxConcurrent ?? 1}）`,
      )
      .join("；");
    lines.push(`- 轮换池：${pools}`);
  }
  if (card.overflow?.overflowModels && card.overflow.overflowModels.length > 0) {
    const threshold = card.overflow.primaryOverflowThreshold ?? 3;
    const backends = card.overflow.recommendedBackends?.length
      ? `，推荐后端 ${card.overflow.recommendedBackends.map((b) => `\`${b}\``).join("/")}`
      : "";
    lines.push(
      `- 溢流：主力活跃 > ${threshold} → ${card.overflow.overflowModels.map((m) => `\`${m}\``).join("、")}${backends}`,
    );
  }
  if (card.fallbackChain && card.fallbackChain.length > 0) {
    lines.push(`- 叶节点回退链：${card.fallbackChain.map((m) => `\`${m}\``).join(" → ")}`);
  }
  if (card.freeTierModels && card.freeTierModels.length > 0) {
    lines.push(`- 免费互备池（freeTierModels）：${card.freeTierModels.map((m) => `\`${m}\``).join("、")}`);
  }
  if (card.webToStudioPairs && Object.keys(card.webToStudioPairs).length > 0) {
    const pairs = Object.entries(card.webToStudioPairs)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([web, studio]) => `\`${web}\` → \`${studio}\``)
      .join("；");
    const hold = card.progressiveHoldSec?.length
      ? `${card.progressiveHoldSec.join("/")}s`
      : `${card.studioHoldSec ?? 300}s`;
    lines.push(`- \`-web → -studio\` 退化配对（渐进保持 ${hold}）：${pairs}`);
  }
  if (card.errorRulesSummary && card.errorRulesSummary.length > 0) {
    lines.push(`- 生效错误规则：${card.errorRulesSummary.join("；")}`);
  }
  if (card.degenerationJudgeModel || card.degenerationJudgeTimeoutMs || card.degenerationMaxReplays) {
    lines.push(
      `- 语义退化判定（Judge）：模型=${card.degenerationJudgeModel ? `\`${card.degenerationJudgeModel}\`` : "未启用"}，超时=${card.degenerationJudgeTimeoutMs ?? 8000}ms，单任务最大重放=${card.degenerationMaxReplays ?? 2}`,
    );
  }
  if ((profile === "proxy" || profile === "daemon") && card.daemonConfig) {
    const dParts: string[] = [];
    if (card.daemonConfig.selfProtectModel) {
      dParts.push(
        `自保=\`${card.daemonConfig.selfProtectModel}\`（\`${card.daemonConfig.selfProtectThinking ?? "high"}\`，阈值 ${card.daemonConfig.selfProtectThreshold ?? 220000}）`,
      );
    }
    if (card.daemonConfig.selfHealFreeFallbackModel) {
      dParts.push(`daemon 免费回退=\`${card.daemonConfig.selfHealFreeFallbackModel}\``);
    }
    if (dParts.length > 0) lines.push(`- 守护自保参数：${dParts.join("；")}`);
  }
  if ((profile === "proxy" || profile === "orchestrator") && card.agyCli) {
    const aParts: string[] = [];
    if (card.agyCli.defaultModel) aParts.push(`默认=\`${card.agyCli.defaultModel}\``);
    if (card.agyCli.defaultThinkingLevel) aParts.push(`档位=\`${card.agyCli.defaultThinkingLevel}\``);
    if (card.agyCli.probeIntervalMs) aParts.push(`探针=${formatDurationMinutes(card.agyCli.probeIntervalMs)}`);
    if (card.agyCli.maxZeroActivityMs) aParts.push(`零增量=${formatDurationMinutes(card.agyCli.maxZeroActivityMs)}`);
    if (aParts.length > 0) lines.push(`- \`agy-cli\` 参数：${aParts.join("；")}`);
  }
  const extraTools =
    profile === "proxy" || profile === "orchestrator"
      ? formatExtraToolSummary(card.extraToolsByProfile, profile, true)
      : formatExtraToolSummary(card.extraToolsByProfile, profile, false);
  if (extraTools) {
    lines.push(
      profile === "proxy" || profile === "orchestrator"
        ? `- 外部扩展工具数量（extraToolsByProfile）：${extraTools}`
        : `- 本角色外部扩展工具：${extraTools}`,
    );
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

export function isLeafPromptProfile(value: unknown): value is LeafPromptProfile {
  return value === "worker" || value === "read-only";
}

export function isLeafPromptBackend(value: unknown): value is LeafPromptBackend {
  return value === "pi-rpc" || value === "agy-cli";
}

export function isDelegationPromptRole(value: unknown): value is DelegationPromptRole {
  return (
    value === "proxy" ||
    value === "orchestrator" ||
    value === "worker" ||
    value === "read-only" ||
    value === "daemon"
  );
}

export function composeLeafPrompt(
  profile: LeafPromptProfile,
  backend: LeafPromptBackend,
  ctx?: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): ComposedLeafPrompt {
  const baseDir = resolveBlocksBaseDir(ctx);
  const keys = LEAF_PROMPT_BLOCKS[profile][backend];
  const parts = keys.map((key) => readPromptBlock(baseDir, key));
  const overlay = collectRoleOverlays({ ...(ctx ?? {}), profile, backend }, options);
  if (overlay.content) parts.push(overlay.content);
  return {
    content: `${parts.join("\n\n")}\n`,
    blocks: keys,
    baseDir,
    overlays: overlay.overlays,
  };
}

/**
 * Compose the System Prompt for any delegation role. Covers:
 * - leaf profiles (`worker` / `read-only`) × `pi-rpc` / `agy-cli` (modular blocks)
 * - `proxy`, `orchestrator`, `daemon` (root role templates)
 * plus deterministic overlay injection (`overlays/<role>.md` / `overlays/<profile>--<backend>.md`).
 * Returns `undefined` for unknown roles/backends so the host can fall back to legacy prompt files.
 */
export function resolveRoleSystemPrompt(
  ctx: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): { content: string; blocks?: readonly string[]; overlays?: readonly string[] } | undefined {
  const profile = ctx?.profile?.trim().toLowerCase() ?? "";
  const backend = ctx?.backend?.trim().toLowerCase() ?? "";
  if (!profile) return undefined;

  if (isLeafPromptProfile(profile)) {
    if (!isLeafPromptBackend(backend)) return undefined;
    const composed = composeLeafPrompt(profile, backend, { ...ctx, profile, backend }, options);
    const configCard = renderRuntimeConfigCard({ ...ctx, profile, backend }, options?.configCard);
    const content = configCard
      ? `${composed.content.trimEnd()}\n\n${configCard}\n`
      : composed.content;
    return { content, blocks: composed.blocks, overlays: composed.overlays };
  }

  if (profile === "proxy" || profile === "orchestrator" || profile === "daemon") {
    const templateName = ROLE_PROMPT_TEMPLATES[profile];
    const base = templateName ? readRoleTemplate(ctx ?? {}, templateName) : undefined;
    if (base === undefined) return undefined;
    const overlay = collectRoleOverlays({ ...(ctx ?? {}), profile, backend }, options);
    const parts = [base];
    if (overlay.content) parts.push(overlay.content);
    const configCard = renderRuntimeConfigCard({ ...(ctx ?? {}), profile, backend }, options?.configCard);
    if (configCard) parts.push(configCard);
    return {
      content: `${parts.join("\n\n")}\n`,
      overlays: overlay.overlays,
    };
  }

  return undefined;
}

/**
 * Backward-compatible leaf resolver (`ModePolicy.resolveSystemPrompt` legacy signature).
 * Returns deterministic inline content for the four leaf role × backend combinations and
 * `undefined` for other roles/backends so legacy prompt files remain untouched.
 */
export function resolveLeafSystemPrompt(
  ctx: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): { content: string } | undefined {
  if (!isLeafPromptProfile(ctx?.profile) || !isLeafPromptBackend(ctx?.backend)) return undefined;
  return { content: composeLeafPrompt(ctx.profile, ctx.backend, ctx, options).content };
}

/**
 * Full-role resolver used by `buildDelegationModePolicy`: covers proxy / orchestrator / daemon /
 * worker / read-only with deterministic overlay injection.
 */
export function resolveDelegationSystemPrompt(
  ctx: LeafSystemPromptContextLike,
  options?: RoleSystemPromptComposeOptions,
): { content: string } | undefined {
  const resolved = resolveRoleSystemPrompt(ctx, options);
  if (!resolved) return undefined;
  return { content: resolved.content };
}
