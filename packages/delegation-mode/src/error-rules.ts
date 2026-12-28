/**
 * 1A+2A+3A configurable error-rule engine for Delegation Mode.
 * Shared contract with seat-bridge: rule evaluation, hot layer merge, safe regex
 * validation, web/studio pairing, and implicit-degeneration detection.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { getPausedAtWall, isStwPaused } from "./pause-clock.ts";

export const MAX_ERROR_RULE_REGEX_LENGTH = 200;

/**
 * Shared TTL predicate for policy override layers (mirrors `DaemonL0Control.readOverrides`):
 * an entry with `expiresAt` is active only when `expiresAt > effectiveNow`, with STW pause-clock
 * awareness. Legacy entries without `expiresAt` are non-expiring.
 */
export function isUnexpiredPolicyOverride(
  entry: unknown,
  now: number = Date.now(),
): boolean {
  const expiresAt = (entry as { expiresAt?: unknown } | null | undefined)?.expiresAt;
  const effectiveNow = isStwPaused() ? (getPausedAtWall(now) ?? now) : now;
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > effectiveNow;
}

export function isActivePolicyOverride(
  entry: unknown,
  now: number = Date.now(),
): boolean {
  const expiresAt = (entry as { expiresAt?: unknown } | null | undefined)?.expiresAt;
  return expiresAt === undefined || expiresAt === null ? true : isUnexpiredPolicyOverride(entry, now);
}

export type ErrorRuleAction =
  | "downgrade_thinking"
  | "studio_hold_and_recover"
  | "quota_fallback"
  | "fallback_and_recover"
  | "halt_and_escalate";

export interface ErrorRuleOnExhausted {
  action: ErrorRuleAction;
  modelCooldownSec: number;
}

export interface ErrorRuleNestedDegenerationMatch {
  stopReasons?: readonly string[];
  requireZeroTools?: boolean;
  minContextTokens?: number;
  minMessages?: number;
  promptPrefixes?: readonly string[];
  emptyResponse?: boolean;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
}

export interface ErrorRuleNestedMatch {
  statusCodes?: readonly (number | "4xx" | "5xx")[];
  messageAny?: readonly string[];
  messageRegex?: readonly string[];
  excludeMessageAny?: readonly string[];
  models?: readonly string[];
  profiles?: readonly string[];
  profilesExclude?: readonly string[];
  degeneration?: ErrorRuleNestedDegenerationMatch;
}

export interface ErrorRule {
  id: string;
  priority: number;
  enabled?: boolean;
  source?: "static" | "global" | "local";
  /** Nested bridge-aligned matcher (takes precedence when flat fields are omitted). */
  match?: ErrorRuleNestedMatch;
  retry?: { mode?: "same_model" | "downgrade_thinking"; delaysSec: readonly number[] };
  statusCodes?: Array<number | "4xx" | "5xx">;
  stopReason?: string;
  toolCallCount?: number;
  minContextChars?: number;
  minMessageCount?: number;
  promptMarkers?: readonly string[];
  messageAny?: readonly string[];
  messageRegex?: readonly string[];
  excludeMessageAny?: readonly string[];
  models?: readonly string[];
  profiles?: readonly string[];
  profilesExclude?: readonly string[];
  /** `optional` means statusCodes OR message matches (used by Rules 3/4/5); default requires both. */
  messageMatchMode?: "require" | "optional";
  delaysSec: readonly number[];
  action: ErrorRuleAction;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
  onExhausted: ErrorRuleOnExhausted;
  description?: string;
}

export interface WebStudioPairs {
  [webModel: string]: string;
}

export interface ErrorHandlingConfig {
  disablePiNativeAutoRetry?: boolean;
  maxTotalAttemptsPerTurn?: number;
  freeTierModels?: readonly string[];
  webToStudioPairs?: WebStudioPairs;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
  degenerationJudgeModel?: string;
  degenerationJudgeTimeoutMs?: number;
  degenerationMaxReplays?: number;
  rules?: readonly ErrorRule[];
}

export interface ErrorRuleMatchContext {
  stopReason?: string;
  toolCallCount?: number;
  contextChars?: number;
  messageCount?: number;
  promptText?: string;
  model?: string;
  profile?: string;
}

export interface ErrorRuleMatch {
  rule: ErrorRule;
  statusCodes: number[];
  delaysSec: readonly number[];
  action: ErrorRuleAction;
  modelCooldownSec: number;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
}

export interface ErrorRuleOverride {
  id: string;
  enabled?: boolean;
  delaysSec?: readonly number[];
  action?: ErrorRuleAction;
  modelCooldownSec?: number;
  studioHoldSec?: number;
  progressiveHoldSec?: readonly number[];
  messageAny?: readonly string[];
  messageRegex?: readonly string[];
  statusCodes?: Array<number | "4xx" | "5xx">;
  priority?: number;
}

/** Neutral by default: concrete provider/model pairs are supplied by external profile/config. */
export const DEFAULT_WEB_TO_STUDIO_PAIRS: WebStudioPairs = {};

/** Neutral by default: concrete free-tier model ids are supplied by external profile/config. */
export const DEFAULT_FREE_TIER_MODELS: readonly string[] = [];

export const DEFAULT_STUDIO_HOLD_SEC = 300;
export const DEFAULT_PROGRESSIVE_HOLD_SEC = [300, 600, 900] as const;
export const DEFAULT_DEGENERATION_JUDGE_TIMEOUT_MS = 8_000;
export const DEFAULT_DEGENERATION_MAX_REPLAYS = 2;

export const IMPLICIT_DEGENERATION_PHRASES: readonly string[] = [
  "what would you like to work on today",
  "what can i help you with",
  "hi! what can i help",
  "how can i help you",
  "what can i do for you",
  "how may assist",
  "how may i assist",
  "please let me know what you would like",
  "i am here and ready",
  "i'm here and ready",
  "how can i assist you",
  "let me know how i can help",
  "你好！请问有什么可以帮",
  "有什么我可以帮您",
  "请问今天想做什么",
];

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
  "greetings",
  "howdy",
  "yo",
  "你好",
  "您好",
  "嗨",
  "哈喽",
]);

/** Return true if non-empty text matches an amnesia/greeting degeneration phrase or pure short greeting. */
export function isDegenerationGreeting(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized || normalized.length > 400) return false;
  if (IMPLICIT_DEGENERATION_PHRASES.some((phrase) => normalized.includes(phrase))) return true;
  const stripped = normalized.replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
  return SHORT_DEGENERATION_GREETINGS.has(stripped);
}

const IMPLICIT_DEGENERATION_MARKERS: readonly string[] = [
  "[Task",
  "[Task Steer",
  "[Subworker",
  "[Steer",
];

export const DEFAULT_ERROR_RULES: readonly ErrorRule[] = [
  {
    id: "thinking-downgrade-400",
    priority: 10,
    statusCodes: [400],
    messageRegex: [
      "thinking",
      "reasoning[\\s_-]*(?:effort|level|budget)",
      "level\\s+[\"']?[\\w.-]+[\"']?\\s+(?:is\\s+)?(?:not\\s+supported|unsupported|invalid)",
    ],
    delaysSec: [0],
    action: "downgrade_thinking",
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 0 },
    description: "HTTP 400 thinking/reasoning unsupported -> step down thinking level",
  },
  {
    id: "implicit-degeneration-http200",
    priority: 15,
    statusCodes: [200],
    stopReason: "stop",
    toolCallCount: 0,
    minContextChars: 8000,
    minMessageCount: 4,
    promptMarkers: IMPLICIT_DEGENERATION_MARKERS,
    messageAny: IMPLICIT_DEGENERATION_PHRASES,
    delaysSec: [0],
    action: "studio_hold_and_recover",
    studioHoldSec: DEFAULT_STUDIO_HOLD_SEC,
    progressiveHoldSec: [...DEFAULT_PROGRESSIVE_HOLD_SEC],
    onExhausted: { action: "studio_hold_and_recover", modelCooldownSec: 0 },
    description: "HTTP 200 implicit degeneration -> switch to paired -studio with progressive hold",
  },
  {
    id: "rate-limit-or-quota-429",
    priority: 20,
    messageMatchMode: "optional",
    statusCodes: [429, 402],
    messageAny: [
      "quota",
      "RESOURCE_EXHAUSTED",
      "daily limit",
      "rate_limit",
      "Too Many Requests",
      "free tier",
      "cooling down",
      "insufficient balance",
      "usage limit",
      "credits exhausted",
      "out of credits",
      "额度",
      "余额不足",
      "次数已用尽",
    ],
    delaysSec: [8, 8, 8, 8, 8],
    action: "quota_fallback",
    onExhausted: { action: "quota_fallback", modelCooldownSec: 7200 },
    description: "429/402 quota -> 8s x 5 with free-tier mutual backup before paid halt",
  },
  {
    id: "upstream-5xx-progressive",
    priority: 30,
    messageMatchMode: "optional",
    statusCodes: ["5xx", 408],
    messageAny: [
      "Bad Gateway",
      "Service Unavailable",
      "Gateway Timeout",
      "Internal server error: EOF",
      "read upstream stream: unexpected EOF",
      "unexpected EOF",
      "stream reading error",
      "upstream stream",
      "host_call_failed",
      "Protected request network error",
    ],
    delaysSec: [15, 30, 45],
    action: "fallback_and_recover",
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 480 },
    description: "5xx/408/EOF -> 15/30/45s progressive in-place retries then fallback_and_recover",
  },
  {
    id: "fatal-auth-or-context-overflow",
    priority: 40,
    messageMatchMode: "optional",
    statusCodes: [401, 403, 404, 413],
    messageAny: [
      "unauthorized",
      "forbidden",
      "invalid api key",
      "authentication failed",
      "permission denied",
      "account suspended",
      "banned",
      "model not found",
      "context length",
      "maximum context",
      "prompt is too long",
      "too many tokens",
    ],
    delaysSec: [],
    action: "halt_and_escalate",
    onExhausted: { action: "halt_and_escalate", modelCooldownSec: 7200 },
    description: "Fatal auth/404/context overflow -> halt and escalate (context overflow cooldown 0)",
  },
  {
    id: "default-fallback",
    priority: 1000,
    delaysSec: [10, 20],
    action: "fallback_and_recover",
    onExhausted: { action: "fallback_and_recover", modelCooldownSec: 480 },
    description: "Default catch-all rule",
  },
];

export const DEFAULT_ERROR_HANDLING_CONFIG: ErrorHandlingConfig = {
  disablePiNativeAutoRetry: true,
  maxTotalAttemptsPerTurn: 12,
  freeTierModels: [...DEFAULT_FREE_TIER_MODELS],
  webToStudioPairs: { ...DEFAULT_WEB_TO_STUDIO_PAIRS },
  studioHoldSec: DEFAULT_STUDIO_HOLD_SEC,
  progressiveHoldSec: [...DEFAULT_PROGRESSIVE_HOLD_SEC],
  rules: DEFAULT_ERROR_RULES.map((r) => ({ ...r })),
};

/** Extract explicit HTTP status codes from gateway error text (excluding duration/byte/token units). */
export function extractHttpStatusCodes(text: string): number[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const found = new Set<number>();
  const patterns: readonly RegExp[] = [
    /\bhttp(?:\/[\d.]+)?\s*[:=]?\s*([45]\d{2})\b/gi,
    /\bstatus(?:[\s_]+code|code)?\s*[:=]\s*([45]\d{2})\b/gi,
    /"status(?:_?code)?"\s*:\s*([45]\d{2})\b/gi,
    /\bretry\s+failed\s+after\s+\d+\s+attempts?\s*:\s*([45]\d{2})\b/gi,
    /(?:^|[\s,;|(\["])([45]\d{2})\s*[:\-]\s*(?:\{|\[|"|Bad\b|Internal\b|Service\b|Gateway\b|Too\b|Upstream\b|Error\b|Failed\b|<html>|<)/gim,
    /\b(200|400|401|402|403|404|408|409|413|422|425|429|500|502|503|504)\b(?=\s+(?:bad\s+request|unauthorized|payment\s+required|forbidden|not\s+found|request\s+timeout|timeout|too\s+many\s+requests|rate\s+limit|internal\s+server|bad\s+gateway|service\s+unavailable|gateway\s+timeout))/gi,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const candidate = match[1] ?? match[0];
      const code = Number(String(candidate).replace(/\D/g, ""));
      const hasUnit = new RegExp(`^\\s*${code}\\s*(?:ms|s|sec|seconds|m|min|kb|mb|gb|bytes|tokens|chars)\\b`, "i").test(
        text.slice(match.index),
      );
      if (!hasUnit && Number.isInteger(code) && code >= 100 && code <= 599) {
        found.add(code);
      }
    }
  }
  return [...found].sort((a, b) => a - b);
}

/** Reject regexes with catastrophic backtracking / unsafe constructs before compiling. */
export function validateSafeRegex(pattern: string): { ok: true } | { ok: false; error: string } {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: "regex pattern must be a non-empty string" };
  }
  if (pattern.length > MAX_ERROR_RULE_REGEX_LENGTH) {
    return { ok: false, error: `regex pattern exceeds ${MAX_ERROR_RULE_REGEX_LENGTH} characters` };
  }
  if (/\(\?<=|\(\?<!/.test(pattern)) {
    return { ok: false, error: "lookbehind is not allowed" };
  }
  if (/\\\d/.test(pattern)) {
    return { ok: false, error: "backreferences are not allowed" };
  }
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern) || /(\.\*|\.\+)\s*\*/.test(pattern)) {
    return { ok: false, error: "nested quantifiers are not allowed" };
  }
  // Quantified alternation groups such as (a|aa)+ or (foo|foobar)* cause exponential backtracking.
  if (/\([^)]*\|[^)]*\)\s*[+*{]/.test(pattern)) {
    return { ok: false, error: "quantified alternation groups are not allowed" };
  }
  if (/[+*][^()[\]]{0,12}[+*]/.test(pattern)) {
    return { ok: false, error: "overlapping quantifiers are not allowed" };
  }
  if (/(\.\*|\.\+)\s*(\.\*|\.\+)/.test(pattern)) {
    return { ok: false, error: "overlapping quantifiers are not allowed" };
  }
  try {
    new RegExp(pattern, "i");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function normalizedRuleFields(rule: ErrorRule): {
  statusCodes: readonly (number | "4xx" | "5xx")[] | undefined;
  messageAny: readonly string[] | undefined;
  messageRegex: readonly string[] | undefined;
  excludeMessageAny: readonly string[] | undefined;
  models: readonly string[] | undefined;
  profiles: readonly string[] | undefined;
  profilesExclude: readonly string[] | undefined;
  stopReason: string | undefined;
  toolCallCount: number | undefined;
  minContextChars: number | undefined;
  minMessageCount: number | undefined;
  promptMarkers: readonly string[] | undefined;
  messageMatchMode: "require" | "optional";
  delaysSec: readonly number[];
  action: ErrorRuleAction;
  modelCooldownSec: number | undefined;
  studioHoldSec: number | undefined;
  progressiveHoldSec: readonly number[] | undefined;
} {
  const m = rule.match;
  const deg = m?.degeneration;
  const action: ErrorRuleAction =
    rule.action ??
    (rule.retry?.mode === "downgrade_thinking"
      ? "downgrade_thinking"
      : deg
        ? "studio_hold_and_recover"
        : rule.onExhausted?.action ?? "fallback_and_recover");
  return {
    statusCodes: rule.statusCodes ?? m?.statusCodes,
    messageAny: rule.messageAny ?? m?.messageAny,
    messageRegex: rule.messageRegex ?? m?.messageRegex,
    excludeMessageAny: rule.excludeMessageAny ?? m?.excludeMessageAny,
    models: rule.models ?? m?.models,
    profiles: rule.profiles ?? m?.profiles,
    profilesExclude: rule.profilesExclude ?? m?.profilesExclude,
    stopReason: rule.stopReason ?? deg?.stopReasons?.[0],
    toolCallCount: rule.toolCallCount ?? (deg?.requireZeroTools ? 0 : undefined),
    minContextChars: rule.minContextChars ?? (deg?.minContextTokens !== undefined ? deg.minContextTokens * 4 : undefined),
    minMessageCount: rule.minMessageCount ?? deg?.minMessages,
    promptMarkers: rule.promptMarkers ?? deg?.promptPrefixes,
    messageMatchMode: rule.messageMatchMode ?? "require",
    delaysSec: Array.isArray(rule.delaysSec) ? rule.delaysSec : (rule.retry?.delaysSec ?? []),
    action,
    modelCooldownSec: rule.onExhausted?.modelCooldownSec,
    studioHoldSec: rule.studioHoldSec ?? deg?.studioHoldSec,
    progressiveHoldSec: rule.progressiveHoldSec ?? deg?.progressiveHoldSec,
  };
}

function matchModelGlobSimple(model: string, pattern: string): boolean {
  const normalized = model.trim().toLowerCase();
  const glob = pattern.trim().toLowerCase();
  if (!glob) return false;
  if (!glob.includes("*") && !glob.includes("?")) return normalized === glob;
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(normalized);
}

function isContextOverflowSignal(text: string, codes: readonly number[]): boolean {
  if (codes.includes(413)) return true;
  return /context\s+length|maximum\s+context|prompt\s+is\s+too\s+long|too\s+many\s+tokens|context\s+overflow/i.test(text);
}

/**
 * Flat fields derived from nested `match` / `retry` / `onExhausted` structures.
 * Canonicalization keeps flat and nested representations in sync so overrides
 * expressed in either shape cannot be shadowed by stale flat fields.
 */
const NESTED_DERIVED_FLAT_KEYS = [
  "statusCodes", "messageAny", "messageRegex", "excludeMessageAny",
  "models", "profiles", "profilesExclude", "stopReason", "toolCallCount",
  "minContextChars", "minMessageCount", "promptMarkers", "messageMatchMode",
  "delaysSec", "action", "studioHoldSec", "progressiveHoldSec",
] as const;

/** Reproject a rule's normalized nested+flat fields onto its flat fields (no double-write drift). */
function canonicalizeRule(rule: ErrorRule): ErrorRule {
  const f = normalizedRuleFields(rule);
  const out: ErrorRule = {
    ...rule,
    messageMatchMode: f.messageMatchMode,
    delaysSec: [...f.delaysSec],
    action: f.action,
    ...(f.modelCooldownSec !== undefined
      ? { onExhausted: { ...rule.onExhausted, modelCooldownSec: f.modelCooldownSec } }
      : {}),
  };
  const flat: Record<string, unknown> = {
    statusCodes: f.statusCodes,
    messageAny: f.messageAny,
    messageRegex: f.messageRegex,
    excludeMessageAny: f.excludeMessageAny,
    models: f.models,
    profiles: f.profiles,
    profilesExclude: f.profilesExclude,
    stopReason: f.stopReason,
    toolCallCount: f.toolCallCount,
    minContextChars: f.minContextChars,
    minMessageCount: f.minMessageCount,
    promptMarkers: f.promptMarkers,
    studioHoldSec: f.studioHoldSec,
    progressiveHoldSec: f.progressiveHoldSec,
  };
  const target = out as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(flat)) {
    if (value === undefined) delete target[key];
    else target[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

function shallowMerge<T extends object>(a: T | undefined, b: T | undefined): T | undefined {
  return a || b ? { ...(a ?? ({} as T)), ...(b ?? ({} as T)) } : undefined;
}

function mergeRules(
  base: readonly ErrorRule[],
  override: readonly ErrorRule[] | undefined,
): ErrorRule[] {
  if (!override) return base.map((r) => canonicalizeRule(r));
  const byId = new Map<string, ErrorRule>(base.map((r) => [r.id, canonicalizeRule(r)]));
  for (const rule of override) {
    if (!rule?.id) continue;
    const existing = byId.get(rule.id);
    if (!existing) {
      byId.set(rule.id, canonicalizeRule(rule));
      continue;
    }
    const mergedMatch = shallowMerge(
      existing.match,
      rule.match
        ? {
            ...rule.match,
            ...(shallowMerge(existing.match?.degeneration, rule.match.degeneration)
              ? { degeneration: shallowMerge(existing.match?.degeneration, rule.match.degeneration) }
              : {}),
          }
        : undefined,
    );
    const mergedRetry = shallowMerge(existing.retry, rule.retry);
    const mergedOnExhausted = shallowMerge(existing.onExhausted, rule.onExhausted);
    // Strip inherited flat derived fields first; otherwise they shadow nested overrides
    // in `normalizedRuleFields` (which prefers flat fields over `match.*`).
    const strippedExisting: ErrorRule = { ...existing };
    for (const key of NESTED_DERIVED_FLAT_KEYS) {
      delete (strippedExisting as unknown as Record<string, unknown>)[key];
    }
    const provisional: ErrorRule = {
      ...strippedExisting,
      ...rule,
      ...(mergedMatch ? { match: mergedMatch } : {}),
      ...(mergedRetry ? { retry: mergedRetry } : {}),
      ...(mergedOnExhausted ? { onExhausted: mergedOnExhausted } : {}),
      // When the override expresses action via nested onExhausted/retry/degeneration,
      // derive it from the merged nested shape instead of inheriting a stale flat action.
      action: rule.action ?? normalizedRuleFields({
        ...strippedExisting,
        ...rule,
        match: mergedMatch,
        retry: mergedRetry,
        onExhausted: mergedOnExhausted,
        action: undefined,
      } as unknown as ErrorRule).action,
      delaysSec: Array.isArray(rule.delaysSec)
        ? [...rule.delaysSec]
        : Array.isArray(rule.retry?.delaysSec)
          ? [...rule.retry.delaysSec]
          : [...(mergedRetry?.delaysSec ?? existing.delaysSec)],
    };
    byId.set(rule.id, canonicalizeRule(provisional));
  }
  return [...byId.values()].sort((a, b) => a.priority - b.priority);
}

/** Merge base <- global <- local errorHandling layers without mutating inputs. */
export function mergeErrorHandlingLayers(
  base: ErrorHandlingConfig = DEFAULT_ERROR_HANDLING_CONFIG,
  globalLayer?: ErrorHandlingConfig,
  localLayer?: ErrorHandlingConfig,
): ErrorHandlingConfig {
  const merged: ErrorHandlingConfig = {
    ...base,
    ...(globalLayer ?? {}),
    ...(localLayer ?? {}),
    webToStudioPairs: {
      ...(base.webToStudioPairs ?? {}),
      ...(globalLayer?.webToStudioPairs ?? {}),
      ...(localLayer?.webToStudioPairs ?? {}),
    },
    freeTierModels: localLayer?.freeTierModels ?? globalLayer?.freeTierModels ?? base.freeTierModels,
    progressiveHoldSec:
      localLayer?.progressiveHoldSec ??
      globalLayer?.progressiveHoldSec ??
      base.progressiveHoldSec,
    rules: mergeRules(
      mergeRules(base.rules ?? DEFAULT_ERROR_RULES, globalLayer?.rules),
      localLayer?.rules,
    ),
  };
  return merged;
}

function messageMatches(
  messageAny: readonly string[] | undefined,
  messageRegex: readonly string[] | undefined,
  text: string,
): boolean {
  if (!messageAny?.length && !messageRegex?.length) return true;
  if (messageAny?.length) {
    const lower = text.toLowerCase();
    if (!messageAny.some((needle) => lower.includes(needle.toLowerCase()))) return false;
  }
  if (messageRegex?.length) {
    const compiled = messageRegex
      .filter((pattern) => validateSafeRegex(pattern).ok)
      .map((pattern) => new RegExp(pattern, "i"));
    // Fail-closed: if every configured regex is invalid/unsafe, never match arbitrary text.
    if (compiled.length === 0) return false;
    if (!compiled.some((re) => re.test(text))) return false;
  }
  return true;
}

function ruleMatches(
  rule: ErrorRule,
  text: string,
  context: ErrorRuleMatchContext,
  codes: number[],
): boolean {
  if (rule.enabled === false) return false;
  const f = normalizedRuleFields(rule);
  if (f.excludeMessageAny?.length) {
    const lower = text.toLowerCase();
    if (f.excludeMessageAny.some((needle) => lower.includes(needle.toLowerCase()))) return false;
  }
  if (f.models?.length && (!context.model || !f.models.some((p) => matchModelGlobSimple(context.model!, p)))) {
    return false;
  }
  if (f.profiles?.length && (!context.profile || !f.profiles.includes(context.profile))) return false;
  if (f.profilesExclude?.length && context.profile && f.profilesExclude.includes(context.profile)) {
    return false;
  }

  let statusMatched = false;
  if (f.statusCodes && f.statusCodes.length > 0) {
    if (codes.length > 0) {
      statusMatched = f.statusCodes.some((expected) => {
        if (expected === "4xx") return codes.some((c) => c >= 400 && c < 500);
        if (expected === "5xx") return codes.some((c) => c >= 500 && c < 600);
        return codes.includes(expected);
      });
      // Explicit status code mismatch -> reject (prevent messageAny from cross-code hijacking)
      if (!statusMatched) return false;
    }
  }

  const hasMsgReq = Boolean(f.messageAny?.length || f.messageRegex?.length);
  const msgMatch = messageMatches(f.messageAny, f.messageRegex, text);

  if (f.messageMatchMode === "optional") {
    // optional means: matching status code OR matching message satisfies the predicate.
    if (!statusMatched && !(codes.length === 0 && msgMatch)) return false;
  } else {
    // require mode: if rule specifies statusCodes and message req, both must match.
    if (f.statusCodes?.length && !statusMatched && codes.length > 0) return false;
    if (hasMsgReq && !msgMatch) return false;
  }

  if (f.stopReason && context.stopReason !== f.stopReason) return false;
  if (f.toolCallCount !== undefined && context.toolCallCount !== f.toolCallCount) return false;
  if (f.minContextChars !== undefined && (context.contextChars ?? 0) < f.minContextChars) {
    return false;
  }
  if (f.minMessageCount !== undefined && (context.messageCount ?? 0) < f.minMessageCount) {
    return false;
  }
  if (f.promptMarkers?.length) {
    const prompt = context.promptText ?? "";
    if (!f.promptMarkers.some((marker) => prompt.includes(marker))) return false;
  }
  return true;
}

/** Evaluate the first matching rule by ascending priority. */
export function testErrorAgainstRules(
  errorText: string,
  config: ErrorHandlingConfig = DEFAULT_ERROR_HANDLING_CONFIG,
  context: ErrorRuleMatchContext = {},
): ErrorRuleMatch | undefined {
  const rules = [...(config.rules ?? DEFAULT_ERROR_RULES)].sort((a, b) => a.priority - b.priority);
  let codes = extractHttpStatusCodes(errorText);
  if (codes.length === 0 && /bad\s+gateway|service\s+unavailable|gateway\s+timeout|unexpected\s+eof|internal\s+server\s+error:\s*eof|stream\s+reading\s+error|upstream\s+stream|host_call_failed[^\n]{0,160}eof|protected\s+request\s+network\s+error|retry\s+failed\s+after\s+\d+\s+attempts?\s*:[^\n]{0,160}(?:5\d{2}|unexpected\s+eof|bad\s+gateway|service\s+unavailable|gateway\s+timeout)/i.test(errorText)) {
    codes = [502];
  }
  for (const rule of rules) {
    if (!ruleMatches(rule, errorText, context, codes)) continue;
    const f = normalizedRuleFields(rule);
    const modelCooldownSec =
      rule.id === "fatal-auth-or-context-overflow" && isContextOverflowSignal(errorText, codes)
        ? 0
        : (f.modelCooldownSec ?? 480);
    return {
      rule,
      statusCodes: codes,
      delaysSec: f.delaysSec,
      action: f.action,
      modelCooldownSec,
      ...(f.studioHoldSec !== undefined ? { studioHoldSec: f.studioHoldSec } : {}),
      ...(f.progressiveHoldSec ? { progressiveHoldSec: f.progressiveHoldSec } : {}),
    };
  }
  return undefined;
}

/** Apply a single runtime override to a rule id (used by daemon_l0_control set_error_rule). */
export function applyErrorRuleOverride(
  config: ErrorHandlingConfig,
  override: ErrorRuleOverride,
): ErrorHandlingConfig {
  const rules = [...(config.rules ?? DEFAULT_ERROR_RULES)].map((rule) => {
    if (rule.id !== override.id) return rule;
    return {
      ...rule,
      ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
      ...(override.delaysSec !== undefined ? { delaysSec: [...override.delaysSec] } : {}),
      ...(override.action !== undefined ? { action: override.action } : {}),
      ...(override.studioHoldSec !== undefined ? { studioHoldSec: override.studioHoldSec } : {}),
      ...(override.progressiveHoldSec
        ? { progressiveHoldSec: [...override.progressiveHoldSec] }
        : {}),
      ...(override.messageAny !== undefined ? { messageAny: [...override.messageAny] } : {}),
      ...(override.messageRegex !== undefined ? { messageRegex: [...override.messageRegex] } : {}),
      ...(override.statusCodes !== undefined ? { statusCodes: [...override.statusCodes] } : {}),
      ...(override.priority !== undefined ? { priority: override.priority } : {}),
      onExhausted: {
        ...rule.onExhausted,
        ...(override.action !== undefined ? { action: override.action } : {}),
        ...(override.modelCooldownSec !== undefined
          ? { modelCooldownSec: override.modelCooldownSec }
          : {}),
      },
    };
  });
  return { ...config, rules };
}

/** Resolve the paired `-studio` for a `-web` model (or `-web` for `-studio`), suffix-generic. */
export function resolveWebStudioPair(
  model: string | undefined,
  pairs: WebStudioPairs = DEFAULT_WEB_TO_STUDIO_PAIRS,
  direction: "any" | "toStudio" | "toWeb" = "any",
): string | undefined {
  if (!model) return undefined;
  const target = pairs[model];
  if (target) {
    if (direction === "toWeb" && !target.endsWith("-web")) return undefined;
    if (direction === "toStudio" && !target.endsWith("-studio")) return undefined;
    return target;
  }
  if (direction !== "toStudio") {
    for (const [web, studio] of Object.entries(pairs)) {
      if (studio === model) return web;
    }
  }
  if (direction !== "toWeb" && model.endsWith("-web")) {
    return `${model.slice(0, -4)}-studio`;
  }
  if (direction !== "toStudio" && model.endsWith("-studio")) {
    return `${model.slice(0, -7)}-web`;
  }
  return undefined;
}

/** Detect implicit HTTP-200 degeneration from a final assistant reply. */
export function isImplicitDegeneration(
  input: {
    text?: string;
    hasThinking?: boolean;
    stopReason?: string;
    toolCallCount?: number;
    contextChars?: number;
    messageCount?: number;
    promptText?: string;
  },
  config: ErrorHandlingConfig = DEFAULT_ERROR_HANDLING_CONFIG,
): boolean {
  const text = (input.text ?? "").trim();
  const emptyReply = text.length === 0 && input.hasThinking !== true;
  const greeting = isDegenerationGreeting(text);
  if (!emptyReply && !greeting) return false;
  const contextLarge = (input.contextChars ?? 0) >= 8000;
  const manyMessages = (input.messageCount ?? 0) >= 4;
  const marker = IMPLICIT_DEGENERATION_MARKERS.some((m) => (input.promptText ?? "").includes(m));
  // Require either large context or an explicit task-prompt marker (with or without manyMessages),
  // avoiding false positives on short casual chats with messageCount >= 4 and no task context.
  if (!(contextLarge || (manyMessages && marker) || marker)) return false;
  const rule = (config.rules ?? DEFAULT_ERROR_RULES).find(
    (r) => r.id === "implicit-degeneration-http200",
  );
  if (rule && rule.enabled === false) return false;
  return (input.stopReason ?? "stop") === "stop" && (input.toolCallCount ?? 0) === 0;
}

export interface ErrorHandlingLayerSnapshot {
  config: ErrorHandlingConfig;
  signature: string;
  changed: boolean;
}

function fileSignature(filePath: string): string {
  if (!existsSync(filePath)) return "missing";
  try {
    const stat = statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

/**
 * Hot-reload global/local `errorHandling` override layers using `statSync` mtime/size
 * signatures. Pure function of disk state — never resets in-memory cooldowns or in-flight state.
 */
export function loadErrorHandlingLayers(options: {
  base?: ErrorHandlingConfig;
  globalPath: string;
  localPath: string;
  lastSignature?: string;
}): ErrorHandlingLayerSnapshot {
  const globalSig = fileSignature(options.globalPath);
  const localSig = fileSignature(options.localPath);
  const readLayer = (path: string): ErrorHandlingConfig | undefined => {
    if (!existsSync(path)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      const candidates = [
        raw?.errorHandling,
        ...(Array.isArray(raw?.overrides)
          ? raw.overrides
              .filter(
                (o: unknown) =>
                  o &&
                  typeof o === "object" &&
                  (o as { kind?: unknown }).kind === "errorHandling" &&
                  isActivePolicyOverride(o),
              )
              .map((o: { value?: unknown }) => o.value)
          : []),
      ].filter((v: unknown): v is ErrorHandlingConfig => Boolean(v && typeof v === "object"));
      return candidates.length > 0
        ? mergeErrorHandlingLayers({} as ErrorHandlingConfig, ...candidates)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const config = mergeErrorHandlingLayers(
    options.base ?? DEFAULT_ERROR_HANDLING_CONFIG,
    readLayer(options.globalPath),
    readLayer(options.localPath),
  );
  // TTL expiry can change the effective config without changing file mtime/size.
  // Fold the active-layer config fingerprint into the signature so hot refresh detects expiry.
  const activeFingerprint = JSON.stringify(config);
  const signature = `${globalSig}|${localSig}|${activeFingerprint}`;
  return { config, signature, changed: signature !== options.lastSignature };
}
