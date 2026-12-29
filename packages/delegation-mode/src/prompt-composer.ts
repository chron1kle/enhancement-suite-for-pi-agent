import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getMessages } from "./i18n/index.ts";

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
  noTools?: boolean;
  noExtensions?: boolean;
  isolatedModelChain?: boolean;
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
  asking: "asking.md",
};

/**
 * Pure Q&A profiles carry no tools/extensions and must receive a verbatim minimal prompt:
 * no runtime configuration card, coding rules, overlays or private local increments.
 */
export function isPureQaPromptProfile(
  profile: string,
  ctx?: Pick<LeafSystemPromptContextLike, "noTools" | "noExtensions">,
): boolean {
  return profile === "asking" || (ctx?.noTools === true && ctx?.noExtensions === true);
}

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
    join(DEFAULT_BASE_DIR, "..", fileName),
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
  const sep = getMessages().promptComposer.listSep;
  const entries = Object.entries(map)
    .filter(([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return undefined;
  return entries.map(([k, v]) => `\`${k}\`=${v}`).join(sep);
}

function formatDurationMinutes(ms: number | undefined): string {
  const m = getMessages().promptComposer;
  if (typeof ms !== "number" || !Number.isFinite(ms)) return m.unconfigured;
  if (ms <= 0) return m.disabledMs(ms);
  const mins = ms / 60_000;
  return Number.isInteger(mins) ? m.minutesMs(ms, mins) : `${ms}ms`;
}

function formatExtraToolSummary(
  extraToolsByProfile?: Readonly<Record<string, readonly string[]>>,
  profile?: string,
  includeAllProfiles = false,
): string | undefined {
  if (!extraToolsByProfile) return undefined;
  const m = getMessages().promptComposer;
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
  if (tools.length === 0) return m.extraToolsEmpty;
  const preview = tools.slice(0, 20).map((t) => `\`${t}\``).join(m.listSep);
  const tail = tools.length > 20 ? m.extraToolsMore(tools.length) : m.extraToolsCount(tools.length);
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

  const m = getMessages().promptComposer;
  const isLeaf = isLeafPromptProfile(profile);
  const isAgyCli = backend === "agy-cli";
  const lines: string[] = [m.cardTitle];

  if (isLeaf && isAgyCli) {
    if (card.agyCli?.defaultModel) {
      lines.push(`- ${m.defaultModel}${m.colon}\`${card.agyCli.defaultModel}\``);
    }
    if (card.agyCli?.defaultThinkingLevel) {
      lines.push(`- ${m.defaultThinking}${m.colon}\`${card.agyCli.defaultThinkingLevel}\``);
    }
    if (card.agyCli?.probeIntervalMs || card.agyCli?.maxZeroActivityMs) {
      lines.push(
        `- ${m.activityProbe}${m.colon}${m.probeInterval(formatDurationMinutes(card.agyCli.probeIntervalMs))}${m.listSep}${m.zeroActivityLimit(formatDurationMinutes(card.agyCli.maxZeroActivityMs))}`,
      );
    }
    // Defense-in-depth: never render any mcp__* external tool names into agy-cli leaf cards,
    // regardless of whether the caller pre-filtered ctx.tools.
    lines.push(m.agyCliExtraTools);
    return lines.length > 1 ? lines.join("\n") : "";
  }

  if (isLeaf) {
    if (card.primaryModel) lines.push(`- ${m.primaryModel}${m.colon}\`${card.primaryModel}\``);
    const defaultThinking = formatThinkingMap(card.modelDefaultThinkingLevels);
    if (defaultThinking) lines.push(`- ${m.defaultThinking}${m.colon}${defaultThinking}`);
    const maxThinking = formatThinkingMap(card.maxThinkingByModel);
    if (maxThinking) lines.push(`- ${m.maxThinking}${m.colon}${maxThinking}`);
    if (card.heavySlots && card.heavySlots.length > 0) {
      const heavy = card.heavySlots
        .map((slot) =>
          m.heavySlotLeaf(slot.model, slot.maxConcurrent ?? 1, slot.defaultThinkingLevel ?? "max"),
        )
        .join(m.clauseSep);
      lines.push(`- ${m.heavySlots}${m.colon}${heavy}`);
    }
    if (card.rotationPools && card.rotationPools.length > 0) {
      const pools = card.rotationPools
        .map((pool) =>
          m.rotationPoolLeaf(
            pool.id,
            pool.models.map((mod) => `\`${mod}\``).join(", "),
            pool.maxConcurrent ?? 1,
          ),
        )
        .join(m.clauseSep);
      lines.push(`- ${m.rotationPools}${m.colon}${pools}`);
    }
    if (card.fallbackChain && card.fallbackChain.length > 0) {
      lines.push(`- ${m.fallbackChain}${m.colon}${card.fallbackChain.map((mod) => `\`${mod}\``).join(" → ")}`);
    }
    if (card.freeTierModels && card.freeTierModels.length > 0) {
      lines.push(
        `- ${m.freeTierPoolLeaf}${m.colon}${card.freeTierModels.map((mod) => `\`${mod}\``).join(m.listSep)}${m.freeTierPoolLeafNote}`,
      );
    }
    lines.push(m.webConstraintLeaf);
    if (card.errorRulesSummary && card.errorRulesSummary.length > 0) {
      lines.push(`- ${m.errorRulesSummary}${m.colon}${card.errorRulesSummary.join(m.clauseSep)}`);
    }
    const leafExtra = formatExtraToolSummary(card.extraToolsByProfile, profile, false);
    if (leafExtra) lines.push(`- ${m.extraToolsLabel}${m.colon}${leafExtra}`);
    return lines.length > 1 ? lines.join("\n") : "";
  }

  // Control plane roles: proxy / orchestrator / daemon.
  if (card.maxTotalWorkers !== undefined || card.leafIdleSuspendMs !== undefined) {
    const quotaParts: string[] = [];
    if (card.maxTotalWorkers !== undefined) {
      quotaParts.push(m.maxTotalWorkersLabel(card.maxTotalWorkers));
    }
    if (card.leafIdleSuspendMs !== undefined) {
      quotaParts.push(m.leafIdleSuspendLabel(formatDurationMinutes(card.leafIdleSuspendMs)));
    }
    lines.push(`- ${m.capacityAndSuspend}${m.colon}${quotaParts.join(m.clauseSep)}`);
  }
  if (profile === "proxy" && card.defaultBackend) {
    lines.push(`- ${m.defaultBackend}${m.colon}\`${card.defaultBackend}\``);
  }
  if (
    (profile === "proxy" || profile === "orchestrator" || profile === "daemon") &&
    card.orchestratorChain &&
    card.orchestratorChain.length > 0
  ) {
    lines.push(`- ${m.orchestratorChain}${m.colon}${card.orchestratorChain.map((mod) => `\`${mod}\``).join(" → ")}`);
  }
  if ((profile === "proxy" || profile === "daemon") && card.daemonChain && card.daemonChain.length > 0) {
    lines.push(`- ${m.daemonChain}${m.colon}${card.daemonChain.map((mod) => `\`${mod}\``).join(" → ")}`);
  }
  if (card.primaryModel) lines.push(`- ${m.leafPrimary}${m.colon}\`${card.primaryModel}\``);
  const defaultThinking = formatThinkingMap(card.modelDefaultThinkingLevels);
  if (defaultThinking) lines.push(`- ${m.modelDefaultThinking}${m.colon}${defaultThinking}`);
  const maxThinking = formatThinkingMap(card.maxThinkingByModel);
  if (maxThinking) lines.push(`- ${m.modelMaxThinking}${m.colon}${maxThinking}`);
  if (card.heavySlots && card.heavySlots.length > 0) {
    const heavy = card.heavySlots
      .map((slot) =>
        m.heavySlotControl(slot.model, slot.maxConcurrent ?? 1, slot.defaultThinkingLevel ?? "max"),
      )
      .join(m.clauseSep);
    lines.push(`- ${m.heavySlots}${m.colon}${heavy}`);
  }
  if (card.rotationPools && card.rotationPools.length > 0) {
    const pools = card.rotationPools
      .map((pool) =>
        m.rotationPoolControl(
          pool.id,
          pool.models.map((mod) => `\`${mod}\``).join(", "),
          pool.maxConcurrent ?? 1,
        ),
      )
      .join(m.clauseSep);
    lines.push(`- ${m.rotationPools}${m.colon}${pools}`);
  }
  if (card.overflow?.overflowModels && card.overflow.overflowModels.length > 0) {
    const threshold = card.overflow.primaryOverflowThreshold ?? 3;
    const backends = card.overflow.recommendedBackends?.length
      ? m.overflowRecommendedBackends(card.overflow.recommendedBackends.map((b) => `\`${b}\``).join("/"))
      : "";
    lines.push(
      `- ${m.overflow}${m.colon}${m.overflowLine(threshold, card.overflow.overflowModels.map((mod) => `\`${mod}\``).join(m.listSep), backends)}`,
    );
  }
  if (card.fallbackChain && card.fallbackChain.length > 0) {
    lines.push(`- ${m.leafFallbackChain}${m.colon}${card.fallbackChain.map((mod) => `\`${mod}\``).join(" → ")}`);
  }
  if (card.freeTierModels && card.freeTierModels.length > 0) {
    lines.push(
      `- ${m.freeTierPoolControl}${m.colon}${card.freeTierModels.map((mod) => `\`${mod}\``).join(m.listSep)}`,
    );
  }
  if (card.webToStudioPairs && Object.keys(card.webToStudioPairs).length > 0) {
    const pairs = Object.entries(card.webToStudioPairs)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([web, studio]) => `\`${web}\` → \`${studio}\``)
      .join(m.clauseSep);
    const hold = card.progressiveHoldSec?.length
      ? `${card.progressiveHoldSec.join("/")}s`
      : `${card.studioHoldSec ?? 300}s`;
    lines.push(`- ${m.webToStudioPairsLabel(hold)}${m.colon}${pairs}`);
  }
  if (card.errorRulesSummary && card.errorRulesSummary.length > 0) {
    lines.push(`- ${m.activeErrorRules}${m.colon}${card.errorRulesSummary.join(m.clauseSep)}`);
  }
  if (card.degenerationJudgeModel || card.degenerationJudgeTimeoutMs || card.degenerationMaxReplays) {
    lines.push(
      `- ${m.judgeLabel}${m.colon}${m.judgeLine(card.degenerationJudgeModel ? `\`${card.degenerationJudgeModel}\`` : m.judgeDisabled, card.degenerationJudgeTimeoutMs ?? 8000, card.degenerationMaxReplays ?? 2)}`,
    );
  }
  if ((profile === "proxy" || profile === "daemon") && card.daemonConfig) {
    const dParts: string[] = [];
    if (card.daemonConfig.selfProtectModel) {
      dParts.push(
        m.daemonSelfProtectPart(
          card.daemonConfig.selfProtectModel,
          card.daemonConfig.selfProtectThinking ?? "high",
          card.daemonConfig.selfProtectThreshold ?? 220000,
        ),
      );
    }
    if (card.daemonConfig.selfHealFreeFallbackModel) {
      dParts.push(m.daemonFreeFallbackPart(card.daemonConfig.selfHealFreeFallbackModel));
    }
    if (dParts.length > 0) lines.push(`- ${m.daemonSelfProtectLabel}${m.colon}${dParts.join(m.clauseSep)}`);
  }
  if ((profile === "proxy" || profile === "orchestrator") && card.agyCli) {
    const aParts: string[] = [];
    if (card.agyCli.defaultModel) aParts.push(m.agyDefaultPart(card.agyCli.defaultModel));
    if (card.agyCli.defaultThinkingLevel) aParts.push(m.agyThinkingPart(card.agyCli.defaultThinkingLevel));
    if (card.agyCli.probeIntervalMs) aParts.push(m.agyProbePart(formatDurationMinutes(card.agyCli.probeIntervalMs)));
    if (card.agyCli.maxZeroActivityMs) {
      aParts.push(m.agyZeroActivityPart(formatDurationMinutes(card.agyCli.maxZeroActivityMs)));
    }
    if (aParts.length > 0) lines.push(`- ${m.agyCliParamsLabel}${m.colon}${aParts.join(m.clauseSep)}`);
  }
  const extraTools =
    profile === "proxy" || profile === "orchestrator"
      ? formatExtraToolSummary(card.extraToolsByProfile, profile, true)
      : formatExtraToolSummary(card.extraToolsByProfile, profile, false);
  if (extraTools) {
    lines.push(
      profile === "proxy" || profile === "orchestrator"
        ? `- ${m.extraToolsAllProfiles}${m.colon}${extraTools}`
        : `- ${m.extraToolsThisRole}${m.colon}${extraTools}`,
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

  if (isPureQaPromptProfile(profile, ctx)) {
    const templateName = ROLE_PROMPT_TEMPLATES[profile];
    const base = templateName ? readRoleTemplate(ctx ?? {}, templateName) : undefined;
    return base === undefined ? undefined : { content: `${base.trimEnd()}\n` };
  }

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
