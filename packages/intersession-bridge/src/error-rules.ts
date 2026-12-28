/**
 * Pure-mechanism error rules engine.
 *
 * No concrete provider / gateway / model names or private paths live here:
 * rules are ordered by priority, composed from static/global/local layers,
 * and evaluated against structural facts supplied by the worker manager.
 */

export type ErrorRuleAction =
  | "fallback_and_recover"
  | "quota_fallback"
  | "halt_and_escalate"
  | "downgrade_thinking"
  | "studio_hold_and_recover";
export type ErrorRuleRetryMode = "same_model" | "downgrade_thinking";

export interface ErrorRuleDegenerationMatch {
  stopReasons?: readonly string[];
  requireZeroTools?: boolean;
  minContextTokens?: number;
  minContextChars?: number;
  minMessages?: number;
  promptPrefixes?: readonly string[];
  emptyResponse?: boolean;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
}

export interface ErrorRuleMatch {
  statusCodes?: readonly (number | "4xx" | "5xx")[];
  messageAny?: readonly string[];
  messageRegex?: readonly string[];
  excludeMessageAny?: readonly string[];
  models?: readonly string[];
  profiles?: readonly string[];
  profilesExclude?: readonly string[];
  /** `optional` means statusCodes OR message satisfies the predicate; default requires both. */
  messageMatchMode?: "require" | "optional";
  minContextChars?: number;
  degeneration?: ErrorRuleDegenerationMatch;
}

export interface ErrorRule {
  id: string;
  priority: number;
  enabled?: boolean;
  description?: string;
  source?: "static" | "global" | "local";
  match: ErrorRuleMatch;
  retry: { mode?: ErrorRuleRetryMode; delaysSec: readonly number[] };
  onExhausted: { action: ErrorRuleAction; modelCooldownSec: number };
}

export interface ErrorHandlingConfig {
  disablePiNativeAutoRetry?: boolean;
  maxTotalAttemptsPerTurn?: number;
  freeTierModels?: readonly string[];
  degenerationJudgeModel?: string;
  degenerationJudgeTimeoutMs?: number;
  degenerationMaxReplays?: number;
  rules: ErrorRule[];
}

export interface ErrorRuleEvalContext {
  statusCode?: number;
  rawMessage: string;
  model?: string;
  profile?: string;
  backend?: string;
  stopReason?: string;
  toolCallCount?: number;
  contextTokens?: number;
  contextChars?: number;
  messageCount?: number;
  promptText?: string;
  isDegenerationCandidate?: boolean;
}

export interface ErrorRuleEvaluation {
  rule: ErrorRule;
  attempt: number;
  maxAttemptsForRule: number;
  totalAttemptsForTurn: number;
  maxTotalAttemptsPerTurn: number;
  delayMs: number | undefined;
  exhausted: boolean;
  retryMode: ErrorRuleRetryMode;
}

export const DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN = 12;
export const DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS = 8_000;
export const DEFAULT_DEGENERATION_MAX_REPLAYS = 2;
export const DEGENERATION_PHYSICAL_MAX_OUTPUT_TOKENS = 30;
export const MAX_REGEX_LENGTH = 200;

/** Generic amnesia / greeting signatures that indicate an HTTP 200 implicit degeneration. */
export const DEGENERATION_SIGNATURES: readonly string[] = [
  "what would you like to work on today",
  "what can i help you with",
  "hi! what can i help",
  "how can i help you",
  "what can i do for you",
  "how may assist",
  "how may i assist",
  "please let me know what you would like",
  "你好！请问有什么可以帮",
  "有什么我可以帮您",
  "请问今天想做什么",
  "hello! how can i help",
  "hi! how can i help",
  "what can i do for you today",
  "i'm sorry, i seem to have lost my context",
];

/** Pure short greetings stripped of punctuation/symbols/whitespace that signal context reset. */
export const SHORT_DEGENERATION_GREETINGS: ReadonlySet<string> = new Set([
  "hi",
  "hello",
  "hey",
  "hi there",
  "hello there",
  "hey there",
  "good morning",
  "good afternoon",
  "good evening",
  "你好",
  "您好",
  "嗨",
  "哈喽",
  "howdy",
  "greetings",
  "good day",
]);

export function isDegenerationSignature(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized.length > 400) return false;
  if (DEGENERATION_SIGNATURES.some((sig) => normalized.includes(sig))) return true;
  const stripped = normalized.replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
  return SHORT_DEGENERATION_GREETINGS.has(stripped);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STATUS_CODE_PATTERNS: readonly RegExp[] = [
  /\b(?:https?\/\d(?:\.\d)?[\s:]+|http[\s/:=-]+|status(?:code)?[\s:=\"']*|code[\s:=\"']*|upstream(?:\s+error)?[\s:]+)([45]\d{2})\b/gi,
  /(?:^|[\s,(])([45]\d{2})\s*:/g,
  /<title>\s*([45]\d{2})\b/gi,
  /\b([45]\d{2})\s+(?:bad request|unauthorized|forbidden|not found|request timeout|payload too large|too many requests|internal server error|bad gateway|service unavailable|gateway timeout)\b/gi,
  /\b([45]\d{2})(?=\s+(?:then|->|=>)\s+[45]\d{2}\b)/gi,
];

/**
 * Extract all explicit 4xx/5xx HTTP status codes from an arbitrary error text.
 * Covers `502: {...}`, `429: {...}`, `HTTP 502`, `status 502`, `statusCode: 503`,
 * `"code": 502`, `<title>502 Bad Gateway</title>`, and `Retry failed ... 502 ...`.
 * Four-digit numbers (e.g. 4500ms) are never matched due to word boundaries.
 */
export function extractHttpStatusCodes(raw: string): number[] {
  const found = new Set<number>();
  for (const pattern of STATUS_CODE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(raw)) !== null) {
      const code = Number(match[1]);
      if (Number.isInteger(code) && code >= 400 && code <= 599) found.add(code);
    }
  }
  return [...found].sort((a, b) => a - b);
}

/** First explicit HTTP status code in the text, or undefined. */
export function extractHttpStatusCode(raw: string): number | undefined {
  return extractHttpStatusCodes(raw)[0];
}

/**
 * Reject patterns that can catastrophically backtrack (nested quantifiers,
 * overlapping adjacent quantifiers, backreferences with quantifiers) and
 * enforce a 200-character budget before compiling.
 */
export function validateSafeRegex(pattern: string): { ok: boolean; error?: string } {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: "Regex must be a non-empty string" };
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return { ok: false, error: `Regex exceeds ${MAX_REGEX_LENGTH} characters` };
  }
  // Lookbehind is forbidden in both bridge and policy validators (ReDoS / engine parity).
  if (/\(\?<=|\(\?<!/.test(pattern)) {
    return { ok: false, error: "Lookbehind is not allowed (ReDoS risk)" };
  }
  // Nested quantifiers such as (a+)+, (.*)*, (\d+){2,}, ([^x]*)+.
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) {
    return { ok: false, error: "Nested quantifiers are not allowed (ReDoS risk)" };
  }
  // Quantified alternation groups such as (a|aa)+ or (foo|foobar)*.
  if (/\([^)]*\|[^)]*\)\s*[+*{]/.test(pattern)) {
    return { ok: false, error: "Quantified alternation groups are not allowed (ReDoS risk)" };
  }
  // Adjacent overlapping dot quantifiers such as .*.+ or .+ *.
  if (/(?:\.\*|\.\+)\s*(?:\.\*|\.\+)/.test(pattern) || /(?:\.\*|\.\+)\s*\*/.test(pattern)) {
    return { ok: false, error: "Adjacent overlapping quantifiers are not allowed (ReDoS risk)" };
  }
  if (/\\\d/.test(pattern)) {
    return { ok: false, error: "Backreferences are not allowed (ReDoS risk)" };
  }
  try {
    new RegExp(pattern, "i");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function safeTestRegex(pattern: string, text: string): boolean {
  return validateSafeRegex(pattern).ok && new RegExp(pattern, "i").test(text);
}

/** Glob match supporting `*` and `?` for model identifiers (case-insensitive). */
export function matchModelGlob(model: string, pattern: string): boolean {
  const normalized = model.trim().toLowerCase();
  const glob = pattern.trim().toLowerCase();
  if (!glob) return false;
  if (!glob.includes("*") && !glob.includes("?")) return normalized === glob;
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(normalized);
}

function matchStatusCodes(
  expected: readonly (number | "4xx" | "5xx")[] | undefined,
  statusCode: number | undefined,
): boolean {
  if (!expected || expected.length === 0) return true;
  if (statusCode === undefined) return false;
  return expected.some((spec) =>
    spec === "4xx" ? statusCode >= 400 && statusCode < 500
      : spec === "5xx" ? statusCode >= 500 && statusCode < 600
        : statusCode === spec,
  );
}

function matchDegeneration(match: ErrorRuleMatch, ctx: ErrorRuleEvalContext): boolean {
  const deg = match.degeneration;
  if (!deg) return true;
  if (deg.stopReasons?.length) {
    const reason = (ctx.stopReason ?? "").toLowerCase();
    if (!deg.stopReasons.some((item) => item.toLowerCase() === reason)) return false;
  }
  if (deg.requireZeroTools === true && (ctx.toolCallCount ?? 0) !== 0) return false;
  if (deg.minContextTokens !== undefined && (ctx.contextTokens ?? 0) < deg.minContextTokens) return false;
  if (deg.minContextChars !== undefined && (ctx.contextChars ?? (ctx.contextTokens ?? 0) * 4) < deg.minContextChars) return false;
  if (deg.minMessages !== undefined && (ctx.messageCount ?? 0) < deg.minMessages) return false;
  if (deg.emptyResponse === true && (ctx.rawMessage ?? "").trim().length > 0) return false;
  if (deg.promptPrefixes?.length) {
    const prompt = (ctx.promptText ?? "").trim();
    const prefixes = deg.promptPrefixes.map((item) => item.toLowerCase());
    if (!prefixes.some((prefix) => prompt.toLowerCase().startsWith(prefix))) return false;
  }
  if (ctx.isDegenerationCandidate === false) return false;
  return true;
}

export const VALID_RULE_ACTIONS = new Set<string>([
  "fallback_and_recover",
  "quota_fallback",
  "halt_and_escalate",
  "downgrade_thinking",
  "studio_hold_and_recover",
]);

function normalizeRuleShape(raw: ErrorRule & Record<string, unknown>): ErrorRule {
  const flatDegeneration: ErrorRuleDegenerationMatch = {};
  if (typeof raw.stopReason === "string") flatDegeneration.stopReasons = [raw.stopReason];
  if (raw.toolCallCount === 0) flatDegeneration.requireZeroTools = true;
  if (typeof raw.minMessageCount === "number") flatDegeneration.minMessages = raw.minMessageCount;
  if (Array.isArray(raw.promptMarkers)) flatDegeneration.promptPrefixes = raw.promptMarkers as string[];
  if (typeof raw.studioHoldSec === "number") flatDegeneration.studioHoldSec = raw.studioHoldSec;
  if (Array.isArray(raw.progressiveHoldSec)) flatDegeneration.progressiveHoldSec = raw.progressiveHoldSec as number[];
  const flatMinContextChars = typeof raw.minContextChars === "number" ? raw.minContextChars : undefined;
  if (flatMinContextChars !== undefined) flatDegeneration.minContextChars = flatMinContextChars;
  const nestedMatch = isRecord(raw.match) ? (raw.match as Record<string, unknown>) : undefined;
  const nestedDeg = isRecord(nestedMatch?.degeneration)
    ? (nestedMatch!.degeneration as ErrorRuleDegenerationMatch)
    : undefined;
  const degeneration: ErrorRuleDegenerationMatch | undefined =
    Object.keys(flatDegeneration).length > 0 || nestedDeg
      ? {
          ...flatDegeneration,
          ...(nestedDeg ?? {}),
          ...(flatMinContextChars !== undefined && nestedDeg?.minContextTokens === undefined
            ? { minContextTokens: Math.ceil(flatMinContextChars / 4) }
            : {}),
          ...(flatMinContextChars !== undefined && nestedDeg?.minContextChars === undefined
            ? { minContextChars: flatMinContextChars }
            : {}),
        }
      : undefined;
  const match: ErrorRuleMatch = {
    ...(Array.isArray(raw.statusCodes) ? { statusCodes: raw.statusCodes as Array<number | "4xx" | "5xx"> } : {}),
    ...(Array.isArray(raw.messageAny) ? { messageAny: raw.messageAny as string[] } : {}),
    ...(Array.isArray(raw.messageRegex) ? { messageRegex: raw.messageRegex as string[] } : {}),
    ...(Array.isArray(raw.excludeMessageAny) ? { excludeMessageAny: raw.excludeMessageAny as string[] } : {}),
    ...(Array.isArray(raw.models) ? { models: raw.models as string[] } : {}),
    ...(Array.isArray(raw.profiles) ? { profiles: raw.profiles as string[] } : {}),
    ...(Array.isArray(raw.profilesExclude) ? { profilesExclude: raw.profilesExclude as string[] } : {}),
    ...(raw.messageMatchMode === "require" || raw.messageMatchMode === "optional"
      ? { messageMatchMode: raw.messageMatchMode }
      : {}),
    ...(flatMinContextChars !== undefined ? { minContextChars: flatMinContextChars } : {}),
    ...(degeneration ? { degeneration } : {}),
    ...(nestedMatch ?? {}),
  };
  if (degeneration && nestedDeg) match.degeneration = degeneration;
  // An override that introduces only one of messageAny/messageRegex clears the
  // opposite matcher so the two are never ANDed together by accident.
  const switchedToRegex =
    (Array.isArray(raw.messageRegex) && !Array.isArray(raw.messageAny)) ||
    (nestedMatch?.messageRegex !== undefined &&
      nestedMatch?.messageAny === undefined &&
      !Array.isArray(raw.messageAny));
  const switchedToAny =
    (Array.isArray(raw.messageAny) && !Array.isArray(raw.messageRegex)) ||
    (nestedMatch?.messageAny !== undefined &&
      nestedMatch?.messageRegex === undefined &&
      !Array.isArray(raw.messageRegex));
  if (switchedToRegex) delete match.messageAny;
  if (switchedToAny) delete match.messageRegex;
  const retry = isRecord(raw.retry)
    ? {
        ...(typeof raw.retry.mode === "string" ? { mode: raw.retry.mode as ErrorRuleRetryMode } : {}),
        delaysSec: Array.isArray(raw.retry.delaysSec) ? (raw.retry.delaysSec as number[]) : [],
      }
    : {
        ...(raw.action === "downgrade_thinking" || raw.onExhausted?.action === "downgrade_thinking"
          ? { mode: "downgrade_thinking" as const }
          : {}),
        delaysSec: Array.isArray(raw.delaysSec) ? (raw.delaysSec as number[]) : [],
      };
  const onExhausted = isRecord(raw.onExhausted)
    ? {
        action: (raw.onExhausted.action ?? raw.action ?? "fallback_and_recover") as ErrorRuleAction,
        modelCooldownSec:
          typeof raw.onExhausted.modelCooldownSec === "number" ? raw.onExhausted.modelCooldownSec : 0,
      }
    : {
        action: (raw.action ?? "fallback_and_recover") as ErrorRuleAction,
        modelCooldownSec: 0,
      };
  return {
    id: raw.id,
    priority: raw.priority,
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.source !== undefined ? { source: raw.source } : {}),
    match,
    retry,
    onExhausted,
  };
}

/** Ordered rule matcher: lowest priority first, stable by array order. */
export function evaluateErrorRules(
  config: ErrorHandlingConfig,
  ctx: ErrorRuleEvalContext,
): ErrorRule | undefined {
  const ordered = [...config.rules]
    .map((rule, index) => ({ rule: normalizeRuleShape(rule as ErrorRule & Record<string, unknown>), index }))
    .filter(({ rule }) => rule.enabled !== false)
    .sort((a, b) => a.rule.priority - b.rule.priority || a.index - b.index);
  const statusCode = ctx.statusCode ?? extractHttpStatusCode(ctx.rawMessage);
  const message = ctx.rawMessage ?? "";
  for (const { rule } of ordered) {
    const m = rule.match;
    const hasMsgReq = Boolean(m.messageAny?.length || m.messageRegex?.length);
    const msgMatch =
      (m.messageAny?.length ? m.messageAny.some((needle) => message.toLowerCase().includes(needle.toLowerCase())) : false) ||
      (m.messageRegex?.length ? m.messageRegex.some((pattern) => safeTestRegex(pattern, message)) : false);
    const statusMatched = matchStatusCodes(m.statusCodes, statusCode);
    if (m.messageMatchMode === "optional") {
      // Either a matching status code or a matching message satisfies the predicate,
      // so status-less texts like "context length exceeded" still reach their rule.
      if (!statusMatched && !(statusCode === undefined && msgMatch)) continue;
    } else {
      if (m.statusCodes?.length && !statusMatched) continue;
      if (hasMsgReq && !msgMatch) continue;
    }
    if (m.excludeMessageAny?.some((needle) => message.toLowerCase().includes(needle.toLowerCase()))) {
      continue;
    }
    if (m.minContextChars !== undefined &&
        (ctx.contextChars ?? (ctx.contextTokens ?? 0) * 4) < m.minContextChars) {
      continue;
    }
    if (m.models?.length && (!ctx.model || !m.models.some((pattern) => matchModelGlob(ctx.model!, pattern)))) {
      continue;
    }
    if (m.profiles?.length && (!ctx.profile || !m.profiles.includes(ctx.profile))) continue;
    if (m.profilesExclude?.length && ctx.profile && m.profilesExclude.includes(ctx.profile)) continue;
    if (!matchDegeneration(m, ctx)) continue;
    return rule;
  }
  return undefined;
}

/** Backward-compatible single-rule predicate. */
export function matchErrorRule(rule: ErrorRule, ctx: ErrorRuleEvalContext): boolean {
  return Boolean(evaluateErrorRules({ rules: [rule] }, ctx));
}

const DEFAULT_RULES: readonly ErrorRule[] = [
  {
    id: "thinking-downgrade-400",
    priority: 10,
    source: "static",
    description: "Unsupported thinking level on 400 -> downgrade thinking and retry",
    match: {
      statusCodes: [400],
      messageMatchMode: "optional",
      messageAny: ["thinking", "reasoning", "effort"],
      messageRegex: [
        'level\\s+["\']?[\\w.-]+["\']?\\s+(?:is\\s+)?(?:not\\s+supported|unsupported|invalid)',
      ],
    },
    retry: { mode: "downgrade_thinking", delaysSec: [0] },
    onExhausted: { action: "halt_and_escalate", modelCooldownSec: 0 },
  },
  {
    id: "implicit-degeneration-http200",
    priority: 15,
    source: "static",
    description: "HTTP 200 implicit degeneration with zero tools and lost task context",
    match: {
      statusCodes: [200],
      messageMatchMode: "optional",
      degeneration: {
        stopReasons: ["stop"],
        requireZeroTools: true,
        minContextTokens: 4000,
        minMessages: 4,
        promptPrefixes: ["[Task", "[Task Steer", "[Subworker", "[Steer"],
        progressiveHoldSec: [300, 900],
      },
    },
    retry: { mode: "same_model", delaysSec: [0] },
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 300 },
  },
  {
    id: "rate-limit-or-quota-429",
    priority: 20,
    source: "static",
    description: "Quota / rate limit cooldown before free-tier fallback",
    match: {
      statusCodes: [429],
      messageMatchMode: "optional",
      messageAny: ["429", "rate limit", "quota", "too many requests", "余额不足", "insufficient_quota", "quota exceeded", "credit balance too low", "payment required", "billing limit", "额度已用尽", "配额不足"],
    },
    retry: { mode: "same_model", delaysSec: [8, 8, 8, 8, 8] },
    onExhausted: { action: "quota_fallback", modelCooldownSec: 7200 },
  },
  {
    id: "upstream-5xx-progressive",
    priority: 30,
    source: "static",
    description: "Upstream 5xx / unexpected EOF -> progressive cooldown then fallback and recover",
    match: {
      statusCodes: ["5xx"],
      messageMatchMode: "optional",
      messageAny: ["502", "503", "504", "unexpected eof", "bad gateway", "upstream", "read upstream stream"],
    },
    retry: { mode: "same_model", delaysSec: [15, 30, 45] },
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 480 },
  },
  {
    id: "fatal-auth-or-context-overflow",
    priority: 40,
    source: "static",
    description: "Fatal auth / context overflow errors halt and escalate immediately",
    match: {
      statusCodes: [401, 403, 413],
      messageMatchMode: "optional",
      messageAny: [
        "unauthorized",
        "forbidden",
        "invalid api key",
        "context length",
        "context length exceeded",
        "context overflow",
      ],
    },
    retry: { delaysSec: [] },
    onExhausted: { action: "halt_and_escalate", modelCooldownSec: 0 },
  },
  {
    id: "default",
    priority: 1000,
    source: "static",
    description: "Generic short cooldown then fallback",
    match: {},
    retry: { mode: "same_model", delaysSec: [10, 20] },
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 480 },
  },
];

export function defaultErrorHandlingConfig(): ErrorHandlingConfig {
  return {
    disablePiNativeAutoRetry: true,
    maxTotalAttemptsPerTurn: DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN,
    freeTierModels: [],
    rules: DEFAULT_RULES.map((rule) => ({
      ...rule,
      match: { ...rule.match },
      retry: { ...rule.retry, delaysSec: [...rule.retry.delaysSec] },
      onExhausted: { ...rule.onExhausted },
    })),
  };
}

/** Validate a rule patch (nested/flat delaysSec, modelCooldownSec, action, enabled, messageRegex). */
export function validateErrorRulePatch(
  patch: Partial<ErrorRule> & {
    delaysSec?: number[];
    modelCooldownSec?: number;
    action?: ErrorRuleAction;
    enabled?: boolean;
  },
): { ok: boolean; error?: string } {
  const flatDelays = (patch as { delaysSec?: unknown }).delaysSec;
  const nestedDelays = patch.retry?.delaysSec;
  for (const [label, delays] of [["delaysSec", flatDelays], ["retry.delaysSec", nestedDelays]] as const) {
    if (delays === undefined) continue;
    if (!Array.isArray(delays) || delays.length > 12) {
      return { ok: false, error: `${label} must be an array of at most 12 non-negative numbers` };
    }
    if (delays.some((d) => typeof d !== "number" || !Number.isFinite(d) || d < 0 || d > 3600)) {
      return { ok: false, error: `${label} entries must be numbers between 0 and 3600` };
    }
  }
  const nestedCooldown = patch.onExhausted?.modelCooldownSec;
  if (patch.modelCooldownSec !== undefined &&
      (typeof patch.modelCooldownSec !== "number" || !Number.isFinite(patch.modelCooldownSec) || patch.modelCooldownSec < 0)) {
    return { ok: false, error: "modelCooldownSec must be a non-negative number" };
  }
  if (nestedCooldown !== undefined &&
      (typeof nestedCooldown !== "number" || !Number.isFinite(nestedCooldown) || nestedCooldown < 0)) {
    return { ok: false, error: "onExhausted.modelCooldownSec must be a non-negative number" };
  }
  if (patch.action !== undefined && !VALID_RULE_ACTIONS.has(patch.action)) {
    return { ok: false, error: `Unknown action: ${String(patch.action)}` };
  }
  if (patch.onExhausted?.action !== undefined && !VALID_RULE_ACTIONS.has(patch.onExhausted.action)) {
    return { ok: false, error: `Unknown onExhausted.action: ${String(patch.onExhausted.action)}` };
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return { ok: false, error: "enabled must be a boolean" };
  }
  const flatRegexes = (patch as { messageRegex?: unknown }).messageRegex;
  const regexes = [
    ...(Array.isArray(patch.match?.messageRegex) ? patch.match.messageRegex : []),
    ...(Array.isArray(flatRegexes) ? flatRegexes.filter((r): r is string => typeof r === "string") : []),
  ];
  for (const pattern of regexes) {
    const check = validateSafeRegex(pattern);
    if (!check.ok) return { ok: false, error: check.error };
  }
  return { ok: true };
}

/** Merge static defaults with global and local overlay layers by rule id. */
export function mergeErrorHandlingLayers(
  base: ErrorHandlingConfig = defaultErrorHandlingConfig(),
  globalOverrides?: ErrorHandlingConfig | null,
  localOverrides?: ErrorHandlingConfig | null,
): ErrorHandlingConfig {
  const byId = new Map<string, ErrorRule>();
  for (const rule of base.rules) {
    byId.set(rule.id, { ...rule, source: rule.source ?? "static", match: { ...rule.match } });
  }
  const applyLayer = (layer: ErrorHandlingConfig | null | undefined, source: "global" | "local"): void => {
    if (!layer || !Array.isArray(layer.rules)) return;
    for (const rawIncoming of layer.rules) {
      if (!rawIncoming || typeof rawIncoming.id !== "string") continue;
      const incoming = normalizeRuleShape(rawIncoming as ErrorRule & Record<string, unknown>);
      const existing = byId.get(incoming.id);
      const mergedMatch: ErrorRuleMatch = {
        ...(existing?.match ?? {}),
        ...(incoming.match ?? {}),
        ...(existing?.match?.degeneration || incoming.match?.degeneration
          ? {
              degeneration: {
                ...(existing?.match?.degeneration ?? {}),
                ...(incoming.match?.degeneration ?? {}),
              },
            }
          : {}),
      };
      // Switching a rule between messageAny and messageRegex must clear the stale
      // matcher, otherwise the two are ANDed and legitimate errors are mis-killed.
      const rawFlat = rawIncoming as unknown as Record<string, unknown>;
      const switchesToRegex =
        (Array.isArray(rawFlat.messageRegex) && !Array.isArray(rawFlat.messageAny)) ||
        (isRecord(rawFlat.match) &&
          Array.isArray(rawFlat.match.messageRegex) &&
          rawFlat.match.messageAny === undefined &&
          !Array.isArray(rawFlat.messageAny));
      const switchesToAny =
        (Array.isArray(rawFlat.messageAny) && !Array.isArray(rawFlat.messageRegex)) ||
        (isRecord(rawFlat.match) &&
          Array.isArray(rawFlat.match.messageAny) &&
          rawFlat.match.messageRegex === undefined &&
          !Array.isArray(rawFlat.messageRegex));
      if (switchesToRegex) delete mergedMatch.messageAny;
      if (switchesToAny) delete mergedMatch.messageRegex;
      byId.set(incoming.id, {
        ...(existing ?? incoming),
        ...incoming,
        source,
        match: mergedMatch,
        retry: { ...(existing?.retry ?? { delaysSec: [] }), ...(incoming.retry ?? {}) },
        onExhausted: { ...(existing?.onExhausted ?? { action: "fallback_and_recover", modelCooldownSec: 0 }), ...(incoming.onExhausted ?? {}) },
      });
    }
  };
  applyLayer(globalOverrides, "global");
  applyLayer(localOverrides, "local");
  return {
    disablePiNativeAutoRetry:
      localOverrides?.disablePiNativeAutoRetry ??
      globalOverrides?.disablePiNativeAutoRetry ??
      base.disablePiNativeAutoRetry,
    maxTotalAttemptsPerTurn:
      localOverrides?.maxTotalAttemptsPerTurn ??
      globalOverrides?.maxTotalAttemptsPerTurn ??
      base.maxTotalAttemptsPerTurn ??
      DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN,
    freeTierModels:
      localOverrides?.freeTierModels ??
      globalOverrides?.freeTierModels ??
      base.freeTierModels ?? [],
    degenerationJudgeModel:
      localOverrides?.degenerationJudgeModel ??
      globalOverrides?.degenerationJudgeModel ??
      base.degenerationJudgeModel,
    degenerationJudgeTimeoutMs:
      localOverrides?.degenerationJudgeTimeoutMs ??
      globalOverrides?.degenerationJudgeTimeoutMs ??
      base.degenerationJudgeTimeoutMs,
    degenerationMaxReplays:
      localOverrides?.degenerationMaxReplays ??
      globalOverrides?.degenerationMaxReplays ??
      base.degenerationMaxReplays,
    rules: [...byId.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)),
  };
}

/** Evaluate one error turn against rules + attempt budget. */
export function testErrorAgainstRules(
  config: ErrorHandlingConfig,
  tracker: ErrorAttemptTracker,
  turnKey: string,
  ctx: ErrorRuleEvalContext,
): ErrorRuleEvaluation | undefined {
  const rule = evaluateErrorRules(config, ctx);
  if (!rule) return undefined;
  const delays = rule.retry.delaysSec ?? [];
  const maxAttemptsForRule = delays.length;
  const totalAttemptsForTurn = tracker.getTurnTotal(turnKey);
  const maxTotalAttemptsPerTurn =
    config.maxTotalAttemptsPerTurn ?? DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN;
  const attempt = tracker.getAttempt(turnKey, rule.id) + 1;
  if (maxAttemptsForRule === 0 || attempt > maxAttemptsForRule || totalAttemptsForTurn >= maxTotalAttemptsPerTurn) {
    return {
      rule,
      attempt,
      maxAttemptsForRule,
      totalAttemptsForTurn,
      maxTotalAttemptsPerTurn,
      delayMs: undefined,
      exhausted: true,
      retryMode: rule.retry.mode ?? "same_model",
    };
  }
  const delaySec = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
  return {
    rule,
    attempt,
    maxAttemptsForRule,
    totalAttemptsForTurn,
    maxTotalAttemptsPerTurn,
    delayMs: Math.round(delaySec * 1000),
    exhausted: false,
    retryMode: rule.retry.mode ?? "same_model",
  };
}

/**
 * Per-turn attempt accounting keyed by `(turnKey, ruleId)` so a mid-turn status
 * change (e.g. 429 -> 502) cleanly switches tracks to the new rule without
 * inheriting the old rule's attempt index. Non-error progress resets the turn.
 */
export class ErrorAttemptTracker {
  private readonly attempts = new Map<string, number>();
  private readonly turnTotals = new Map<string, number>();

  private key(turnKey: string, ruleId: string): string {
    return `${turnKey}\u0000${ruleId}`;
  }

  getAttempt(turnKey: string, ruleId: string): number {
    return this.attempts.get(this.key(turnKey, ruleId)) ?? 0;
  }

  getTurnTotal(turnKey: string): number {
    return this.turnTotals.get(turnKey) ?? 0;
  }

  recordAttempt(turnKey: string, ruleId: string): number {
    const key = this.key(turnKey, ruleId);
    const next = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, next);
    this.turnTotals.set(turnKey, (this.turnTotals.get(turnKey) ?? 0) + 1);
    return next;
  }

  /** Non-error reply, tool progress, or new dispatch clears all attempt state. */
  resetTurn(turnKey: string): void {
    for (const key of [...this.attempts.keys()]) {
      if (key.startsWith(`${turnKey}\u0000`)) this.attempts.delete(key);
    }
    this.turnTotals.delete(turnKey);
  }

  resetAll(): void {
    this.attempts.clear();
    this.turnTotals.clear();
  }
}

/** Validate a complete error-handling config (used by the /delegation errors editor). */
export function validateErrorHandlingConfig(config: unknown): { ok: boolean; error?: string } {
  if (!isRecord(config) || !Array.isArray(config.rules)) {
    return { ok: false, error: "Config must be an object with a rules array" };
  }
  if (config.maxTotalAttemptsPerTurn !== undefined &&
      (typeof config.maxTotalAttemptsPerTurn !== "number" ||
        !Number.isFinite(config.maxTotalAttemptsPerTurn) ||
        config.maxTotalAttemptsPerTurn < 1)) {
    return { ok: false, error: "maxTotalAttemptsPerTurn must be a positive number" };
  }
  const seen = new Set<string>();
  for (const rule of config.rules) {
    if (!isRecord(rule) || typeof rule.id !== "string" || !rule.id.trim()) {
      return { ok: false, error: "Every rule requires a non-empty id" };
    }
    if (seen.has(rule.id)) return { ok: false, error: `Duplicate rule id: ${rule.id}` };
    seen.add(rule.id);
    if (typeof rule.priority !== "number" || !Number.isFinite(rule.priority)) {
      return { ok: false, error: `Rule ${rule.id} requires a numeric priority` };
    }
    const check = validateErrorRulePatch(rule as unknown as Partial<ErrorRule>);
    if (!check.ok) return { ok: false, error: `Rule ${rule.id}: ${check.error}` };
  }
  return { ok: true };
}
