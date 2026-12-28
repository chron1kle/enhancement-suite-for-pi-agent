/**
 * Daemon Pulse Engine v3 unit tests (1A + 2A + 3A).
 *
 * Covers: daemon_triggers (one-shot / periodic timers, anti-ReDoS output-stream watchers,
 * worker_unbound discarded cleanup, autoPauseWhenTreeIdle, agy-cli 3A observability),
 * daemon_memory_pin (pins + set_turn_note), pulse-memory.json rolling single-line ledger,
 * Coalescing Wakeup Inbox (350ms debounce / busy deferral / overflow merge), dispose() zero
 * leaks, reverse-default traceless context projection, IPC-first policy-action with 404
 * degraded fallback, and wire-level integration with wireDaemonRuntime / index.ts hooks.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {DAEMON_PULSE_AGY_CLI_HINT, DAEMON_PULSE_DEFAULT_COOLDOWN_SEC, DAEMON_PULSE_DEFAULT_MAX_HITS, DAEMON_PULSE_DEFAULT_MAX_RUNS, DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES, DAEMON_PULSE_DEFAULT_TTL_MINUTES, DAEMON_PULSE_DEFAULT_WATCH_SOURCES, DAEMON_PULSE_DEBOUNCE_MS, DAEMON_PULSE_HARD_MAX_HITS, DAEMON_PULSE_HARD_MAX_RUNS, DAEMON_PULSE_INBOX_LIMIT, DAEMON_PULSE_LEDGER_LIMIT, DAEMON_PULSE_MAX_PINS, DAEMON_PULSE_MAX_TIMERS, DAEMON_PULSE_MAX_TTL_MINUTES, DAEMON_PULSE_MAX_WATCHES, DAEMON_PULSE_MIN_COOLDOWN_SEC, DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC, DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC, DAEMON_PULSE_PIN_CHAR_BUDGET, DAEMON_PULSE_PROMPT_MAX, DAEMON_PULSE_ROTATE_OPTIONS, DAEMON_PULSE_SAMPLE_MAX, DAEMON_PULSE_TEXT_TRUNCATE, DAEMON_PULSE_TURN_NOTE_MAX, DAEMON_PULSE_WATCH_REGEX_MAX_LENGTH, DaemonPulseEngine, appendPulseLedger, applyMemoryPinAction, applyTriggerAction, buildDaemonPulseSnapshot, callPolicyAction, clipText, formatDaemonPulseLedgerBlock, formatDaemonWorkingSetBlock, formatPulseLedgerLine, formatPulseWakeupMessage, projectDaemonPulseContext, pulseMemoryFilePath, readPulseMemoryFile, readTriggersFile, sanitizeSingleLine, triggersFilePath, validateWatchRegex, watchMatchesFrame, type DaemonPulseHostLike, type DaemonPulseListedWorker, type DaemonPulseSnapshot, type DaemonPulseWakeupEntry, type PulseWatch, type WorkerOutputFrame} from "../src/daemon-pulse.ts";
import {DaemonL0Control, DaemonMetaMemory, daemonToolDefinitions, resetDaemonTools, type DaemonToolRegistration} from "../src/daemon-tools.ts";
import delegationModePolicyExtension, {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, getOrCreateBridgeSpiRegistry, type BridgeHost, type ModePolicy} from "../src/index.ts";
import {refreshPolicyWithOverrides, wireDaemonRuntime} from "../src/daemon-runtime.ts";

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const T = 1_700_600_000_000;

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function tempRoot(prefix = "daemon-pulse-unit-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface FakeTimer {
  delayMs: number;
  onFire: () => void;
  cancelled: boolean;
  fired: boolean;
}

class FakeScheduler {
  timers: FakeTimer[] = [];
  schedule = (delayMs: number, onFire: () => void): FakeTimer => {
    const timer: FakeTimer = { delayMs, onFire, cancelled: false, fired: false };
    this.timers.push(timer);
    return timer;
  };
  cancel = (handle: unknown): void => {
    if (handle && typeof handle === "object") (handle as FakeTimer).cancelled = true;
  };
  pending(): FakeTimer[] {
    return this.timers.filter((t) => !t.cancelled && !t.fired);
  }
  fireDelay(delayMs: number): boolean {
    const next = this.pending().find((t) => t.delayMs === delayMs);
    if (!next) return false;
    next.fired = true;
    next.onFire();
    return true;
  }
}

interface MockIpc {
  url: string;
  requests: Array<{
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>;
  close: () => Promise<void>;
}

async function startMockIpc(
  handler: (
    req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: string },
    res: ServerResponse,
  ) => void,
): Promise<MockIpc> {
  const requests: MockIpc["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured = {
        method: req.method,
        url: req.url,
        headers: req.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      try {
        handler(captured, res);
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: String(error) }));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

async function withEnvAsync(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

async function withCleanRegistryAsync(fn: () => Promise<void>): Promise<void> {
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    await fn();
  } finally {
    try {
      getOrCreateBridgeSpiRegistry().dispose();
    } catch {
      // ignore
    }
    if (saved === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = saved;
  }
}

function makeWatch(overrides: Partial<PulseWatch> = {}): PulseWatch {
  return {
    id: "w-test",
    targetWorker: "*",
    sources: ["assistant", "tool_result", "stderr"],
    matchMode: "any",
    caseSensitive: false,
    once: false,
    cooldownSec: 30,
    ttlMinutes: 60,
    maxHits: 20,
    hits: 0,
    createdAt: T,
    expiresAt: T + 3_600_000,
    ...overrides,
  };
}

function makeFrame(overrides: Partial<WorkerOutputFrame> = {}): WorkerOutputFrame {
  return {
    worker: "worker-1",
    profile: "worker",
    source: "assistant",
    text: "hello",
    at: T,
    ...overrides,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. Constants sanity
// ---------------------------------------------------------------------------

test("PULSE-CONST: v3 limits and defaults match the agreed contract", () => {
  assert.equal(DAEMON_PULSE_MAX_TIMERS, 32);
  assert.equal(DAEMON_PULSE_MAX_WATCHES, 32);
  assert.equal(DAEMON_PULSE_MAX_PINS, 12);
  assert.equal(DAEMON_PULSE_PIN_CHAR_BUDGET, 4000);
  assert.equal(DAEMON_PULSE_LEDGER_LIMIT, 40);
  assert.equal(DAEMON_PULSE_TURN_NOTE_MAX, 160);
  assert.equal(DAEMON_PULSE_PROMPT_MAX, 500);
  assert.equal(DAEMON_PULSE_SAMPLE_MAX, 300);
  assert.equal(DAEMON_PULSE_TEXT_TRUNCATE, 4096);
  assert.equal(DAEMON_PULSE_DEBOUNCE_MS, 350);
  assert.equal(DAEMON_PULSE_INBOX_LIMIT, 32);
  assert.equal(DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC, 5);
  assert.equal(DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC, 15);
  assert.equal(DAEMON_PULSE_MIN_COOLDOWN_SEC, 5);
  assert.equal(DAEMON_PULSE_DEFAULT_MAX_RUNS, 20);
  assert.equal(DAEMON_PULSE_HARD_MAX_RUNS, 100);
  assert.equal(DAEMON_PULSE_DEFAULT_TTL_MINUTES, 60);
  assert.equal(DAEMON_PULSE_MAX_TTL_MINUTES, 1440);
  assert.equal(DAEMON_PULSE_DEFAULT_COOLDOWN_SEC, 30);
  assert.equal(DAEMON_PULSE_DEFAULT_MAX_HITS, 20);
  assert.equal(DAEMON_PULSE_HARD_MAX_HITS, 100);
  assert.equal(DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES, 120);
  assert.equal(DAEMON_PULSE_WATCH_REGEX_MAX_LENGTH, 160);
  assert.deepEqual([...DAEMON_PULSE_DEFAULT_WATCH_SOURCES], ["assistant", "tool_result", "stderr"]);
  assert.deepEqual({ ...DAEMON_PULSE_ROTATE_OPTIONS }, {
    minBytes: 8 * 1024 * 1024,
    minEntries: 400,
    maxArchiveShards: 2,
    reason: "daemon_pulse_rotation",
  });
  assert.match(DAEMON_PULSE_AGY_CLI_HINT, /agy-cli/);
  assert.match(DAEMON_PULSE_AGY_CLI_HINT, /advisory_steer/);
  assert.match(DAEMON_PULSE_AGY_CLI_HINT, /orchestrator/);
});

test("PULSE-HELPERS: clipText / sanitizeSingleLine bound text safely", () => {
  assert.equal(clipText("abcdef", 4), "abc…");
  assert.equal(clipText("abc", 4), "abc");
  assert.equal(sanitizeSingleLine("\n  first   line\t here \nsecond", 40), "first line here");
  assert.equal(sanitizeSingleLine("x".repeat(200), 140).length, 140);
  assert.equal(sanitizeSingleLine(undefined, 10), "");
});

// ---------------------------------------------------------------------------
// 2. Anti-ReDoS watcher regex validation
// ---------------------------------------------------------------------------

test("PULSE-REGEX: rejects catastrophic-backtracking patterns, backrefs and >160 chars", () => {
  const dangerous = ["(a+)+", "([a-z]+)*", "(.*a){2,}", "(a|b+)+", "(\\w+)+", ".*.*", "\\w+\\w+"];
  for (const pattern of dangerous) {
    const result = validateWatchRegex(pattern);
    assert.equal(result.ok, false, `pattern ${pattern} must be rejected`);
    assert.ok(result.reason && result.reason.startsWith("regex_"), `pattern ${pattern} reason=${result.reason}`);
  }
  const backref = validateWatchRegex("(a)\\1");
  assert.equal(backref.ok, false);
  assert.equal(backref.reason, "regex_backreference_not_allowed");
  const namedBackref = validateWatchRegex("(?<x>a)\\k<x>");
  assert.equal(namedBackref.ok, false);
  assert.equal(namedBackref.reason, "regex_backreference_not_allowed");

  const tooLong = validateWatchRegex("a".repeat(161));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reason, "regex_too_long");
  assert.equal(validateWatchRegex("a".repeat(160)).ok, true);

  assert.equal(validateWatchRegex("").ok, false);
  assert.equal(validateWatchRegex("   ").reason, "regex_empty");
  const invalid = validateWatchRegex("([a-z");
  assert.equal(invalid.ok, false);
  assert.match(invalid.reason ?? "", /^regex_invalid_syntax/);
});

test("PULSE-REGEX: accepts ordinary bounded patterns and honours caseSensitive", () => {
  const ok1 = validateWatchRegex("ERROR|FATAL");
  assert.equal(ok1.ok, true);
  assert.ok(ok1.regex instanceof RegExp);
  assert.equal(ok1.regex!.test("fatal crash"), true, "default case-insensitive");

  const ok2 = validateWatchRegex("task\\s+failed\\s+\\d+", true);
  assert.equal(ok2.ok, true);
  assert.equal(ok2.regex!.test("task   failed 42"), true);
  assert.equal(ok2.regex!.test("TASK   failed 42"), false, "caseSensitive=true");

  assert.equal(validateWatchRegex("^DONE\\b").ok, true);
  assert.equal(validateWatchRegex("[0-9]{2,4}ms").ok, true);
  assert.equal(validateWatchRegex("a+b").ok, true, "single quantifier is fine");
});

// ---------------------------------------------------------------------------
// 3. watchMatchesFrame + formatPulseWakeupMessage
// ---------------------------------------------------------------------------

test("PULSE-MATCH: keywords any/all, caseSensitive, excludeKeywords, target filters and sources", () => {
  const anyWatch = makeWatch({ keywords: ["error", "timeout"] });
  assert.equal(watchMatchesFrame(anyWatch, makeFrame(), "assistant", "An ERROR happened"), true);
  assert.equal(watchMatchesFrame(anyWatch, makeFrame(), "assistant", "all fine"), false);

  const allWatch = makeWatch({ keywords: ["error", "timeout"], matchMode: "all" });
  assert.equal(watchMatchesFrame(allWatch, makeFrame(), "assistant", "error then timeout"), true);
  assert.equal(watchMatchesFrame(allWatch, makeFrame(), "assistant", "only error"), false);

  const caseWatch = makeWatch({ keywords: ["Error"], caseSensitive: true });
  assert.equal(watchMatchesFrame(caseWatch, makeFrame(), "assistant", "Error!"), true);
  assert.equal(watchMatchesFrame(caseWatch, makeFrame(), "assistant", "error!"), false);

  const excludeWatch = makeWatch({ keywords: ["error"], excludeKeywords: ["ignored"] });
  assert.equal(watchMatchesFrame(excludeWatch, makeFrame(), "assistant", "error but ignored"), false);
  assert.equal(watchMatchesFrame(excludeWatch, makeFrame(), "assistant", "error and kept"), true);

  const targetWatch = makeWatch({ targetWorker: "worker-2", keywords: ["x"] });
  assert.equal(watchMatchesFrame(targetWatch, makeFrame({ worker: "worker-1" }), "assistant", "x"), false);
  assert.equal(watchMatchesFrame(targetWatch, makeFrame({ worker: "worker-2" }), "assistant", "x"), true);

  const profileWatch = makeWatch({ targetProfile: "read-only", keywords: ["x"] });
  assert.equal(watchMatchesFrame(profileWatch, makeFrame({ profile: "worker" }), "assistant", "x"), false);
  assert.equal(watchMatchesFrame(profileWatch, makeFrame({ profile: "read-only" }), "assistant", "x"), true);

  // Default sources are assistant + tool_result + stderr (tool_call is opt-in).
  const defaultSources = makeWatch({ keywords: ["x"] });
  assert.equal(watchMatchesFrame(defaultSources, makeFrame(), "assistant", "x"), true);
  assert.equal(watchMatchesFrame(defaultSources, makeFrame(), "tool_result", "x"), true);
  assert.equal(watchMatchesFrame(defaultSources, makeFrame(), "stderr", "x"), true);
  assert.equal(watchMatchesFrame(defaultSources, makeFrame(), "tool_call", "x"), false);
});

test("PULSE-MATCH: regex only, and keywords+regex combine with AND", () => {
  const regexWatch = makeWatch({ regex: "ERR-\\d{3}" });
  assert.equal(watchMatchesFrame(regexWatch, makeFrame(), "assistant", "got ERR-404"), true);
  assert.equal(watchMatchesFrame(regexWatch, makeFrame(), "assistant", "got OK-200"), false);

  const combined = makeWatch({ keywords: ["deploy"], regex: "fail(ed|ure)?" });
  assert.equal(watchMatchesFrame(combined, makeFrame(), "assistant", "deploy failed"), true);
  assert.equal(watchMatchesFrame(combined, makeFrame(), "assistant", "deploy ok"), false);
  assert.equal(watchMatchesFrame(combined, makeFrame(), "assistant", "build failed"), false);
});

test("PULSE-WAKEUP: message carries entries, hits, overflow and the agy-cli 3A hint", () => {
  const entries: DaemonPulseWakeupEntry[] = [
    {
      kind: "timer",
      id: "t-1",
      label: "timer-label",
      hitCount: 1,
      firstAt: T,
      lastAt: T,
      prompt: "check queue",
      targetWorker: "worker-1",
    },
    {
      kind: "watch",
      id: "w-1",
      hitCount: 3,
      firstAt: T,
      lastAt: T,
      worker: "agy-1",
      profile: "worker",
      backend: "agy-cli",
      parent: "orch-1",
      source: "stderr",
      toolName: "bash",
      sample: "ERROR boom",
      note: "watch note",
    },
    {
      kind: "patrol",
      id: "patrol:leaf_context_high_water:360000",
      hitCount: 2,
      firstAt: T,
      lastAt: T,
      summary: "leaf high-water 360000 tokens: worker-1",
    },
  ];
  const message = formatPulseWakeupMessage(entries, 2, T);
  assert.match(message, /^\[Daemon Pulse Wakeup\] at=/);
  assert.match(message, /entries=3/);
  assert.match(message, /hits=6/);
  assert.match(message, /overflow=2/);
  assert.match(message, /1\) \[timer\] id=t-1 label=timer-label prompt="check queue" target=worker-1/);
  assert.match(message, /2\) \[watch\] id=w-1/);
  assert.match(message, /worker=agy-1/);
  assert.match(message, /backend=agy-cli/);
  assert.match(message, /parent=orch-1/);
  assert.match(message, /source=stderr/);
  assert.match(message, /tool=bash/);
  assert.match(message, /hitCount=3/);
  assert.match(message, /sample="ERROR boom"/);
  assert.match(message, /note="watch note"/);
  assert.ok(message.includes(`⚠ backend=agy-cli, parent=orch-1 — ${DAEMON_PULSE_AGY_CLI_HINT}`));
  assert.match(message, /3\) \[patrol\] id=patrol:leaf_context_high_water:360000/);
  assert.match(message, /summary="leaf high-water 360000 tokens: worker-1"/);
  assert.match(message, /hitCount=2/);
  assert.match(message, /daemon_memory_pin\(set_turn_note\)/);
});

test("PULSE-LEDGER: formatPulseLedgerLine builds a single line with all fields", () => {
  const line = formatPulseLedgerLine({
    at: T,
    sources: ["timer:t-1", "watch:w-1x2"],
    toolCallCount: 4,
    recentToolSummary: "task_status -> ok",
    actions: ["advisory_steer", "daemon_triggers.add_timer"],
    note: "handled",
    eventType: "worker_error",
  });
  assert.equal(line.includes("\n"), false);
  assert.match(line, /event=worker_error/);
  assert.match(line, /wake=timer:t-1\+watch:w-1x2/);
  assert.match(line, /tools=4/);
  assert.match(line, /recent=task_status -> ok/);
  assert.match(line, /actions=advisory_steer,daemon_triggers\.add_timer/);
  assert.match(line, /note=handled/);
});

// ---------------------------------------------------------------------------
// 4. applyTriggerAction — timers & watches validation
// ---------------------------------------------------------------------------

test("PULSE-TRIGGERS: add_timer validates kind / delay / interval / prompt / ids", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    assert.equal(applyTriggerAction(stateDir, { action: "add_timer", kind: "bogus" }, T).error, "invalid_timer_kind");
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", prompt: "x", delaySec: 4 }, T).error,
      `delaySec must be >= ${DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC}`,
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "periodic", prompt: "x", intervalSec: 14 }, T).error,
      `intervalSec must be >= ${DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC}`,
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", delaySec: 10 }, T).error,
      "prompt_required",
    );
    assert.equal(
      applyTriggerAction(
        stateDir,
        { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "p".repeat(DAEMON_PULSE_PROMPT_MAX + 1) },
        T,
      ).error,
      "prompt_too_long",
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "x", id: "bad id!" }, T).error,
      "invalid_id",
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "x", id: "t-ok" }, T).ok,
      true,
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "x", id: "t-ok" }, T).error,
      "duplicate_id",
    );
    assert.equal(applyTriggerAction(stateDir, { action: "bogus_action" }, T).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TRIGGERS: one_shot & periodic defaults, clamps and expiry", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const oneShot = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "one_shot", delaySec: 12, prompt: "ping once", label: "once", targetWorker: "w1" },
      T,
    );
    assert.equal(oneShot.ok, true);
    const timer = oneShot.timer as Record<string, unknown>;
    assert.equal(timer.kind, "one_shot");
    assert.equal(timer.maxRuns, 1);
    assert.equal(timer.runs, 0);
    assert.equal(timer.nextRunAt, T + 12_000);
    assert.equal(timer.expiresAt, T + 60 * 60_000);
    assert.equal(timer.autoPauseWhenTreeIdle, false);
    assert.equal(timer.targetWorker, "w1");
    assert.match(String(timer.id), /^t-/);

    const periodic = applyTriggerAction(
      stateDir,
      {
        action: "add_timer",
        kind: "periodic",
        intervalSec: 30,
        prompt: "poll inbox",
        maxRuns: 500,
        ttlMinutes: 99_999,
      },
      T,
    );
    assert.equal(periodic.ok, true);
    const pTimer = periodic.timer as Record<string, unknown>;
    assert.equal(pTimer.maxRuns, DAEMON_PULSE_HARD_MAX_RUNS, "maxRuns clamped to hard cap 100");
    assert.equal(pTimer.ttlMinutes, DAEMON_PULSE_MAX_TTL_MINUTES, "ttlMinutes clamped to 1440");
    assert.equal(pTimer.autoPauseWhenTreeIdle, true, "autoPauseWhenTreeIdle defaults true");
    assert.equal(pTimer.nextRunAt, T + 30_000);
    assert.equal(pTimer.expiresAt, T + DAEMON_PULSE_MAX_TTL_MINUTES * 60_000);

    const defaults = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "defaults" },
      T,
    );
    const dTimer = defaults.timer as Record<string, unknown>;
    assert.equal(dTimer.maxRuns, DAEMON_PULSE_DEFAULT_MAX_RUNS);
    assert.equal(dTimer.ttlMinutes, DAEMON_PULSE_DEFAULT_TTL_MINUTES);

    const pausedOff = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "no pause", autoPauseWhenTreeIdle: false },
      T,
    );
    assert.equal((pausedOff.timer as Record<string, unknown>).autoPauseWhenTreeIdle, false);

    const file = readTriggersFile(stateDir);
    assert.equal(file.timers.length, 4);
    assert.equal(existsSync(triggersFilePath(stateDir)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TRIGGERS: timer cap 32 rejects the 33rd timer", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    for (let i = 0; i < DAEMON_PULSE_MAX_TIMERS; i += 1) {
      const result = applyTriggerAction(
        stateDir,
        { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: `t${i}`, id: `t-${i}` },
        T,
      );
      assert.equal(result.ok, true, `timer ${i} should be accepted`);
    }
    const overflow = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "too many" },
      T,
    );
    assert.equal(overflow.ok, false);
    assert.equal(overflow.error, "timer_limit_reached");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TRIGGERS: add_watch validation, defaults, cooldown clamp and ReDoS rejection", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    assert.equal(applyTriggerAction(stateDir, { action: "add_watch" }, T).error, "keywords_or_regex_required");
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_watch", keywords: ["ok"], sources: ["bogus"] }, T).error,
      "invalid_source:bogus",
    );
    assert.equal(applyTriggerAction(stateDir, { action: "add_watch", keywords: ["ok"], sources: [] }, T).error, "sources_empty");
    assert.equal(applyTriggerAction(stateDir, { action: "add_watch", keywords: ["", "x"] }, T).error, "keywords_invalid_entry");
    assert.equal(applyTriggerAction(stateDir, { action: "add_watch", keywords: "not-array" }, T).error, "keywords_must_be_array");
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_watch", regex: "(a+)+" }, T).error,
      "regex_nested_quantifier_not_allowed",
    );
    assert.equal(
      applyTriggerAction(stateDir, { action: "add_watch", regex: "a".repeat(161) }, T).error,
      "regex_too_long",
    );

    const watchResult = applyTriggerAction(stateDir, { action: "add_watch", keywords: ["ERROR"] }, T);
    assert.equal(watchResult.ok, true);
    const watch = watchResult.watch as unknown as PulseWatch;
    assert.equal(watch.targetWorker, "*");
    assert.deepEqual(watch.sources, ["assistant", "tool_result", "stderr"]);
    assert.equal(watch.matchMode, "any");
    assert.equal(watch.caseSensitive, false);
    assert.equal(watch.once, false);
    assert.equal(watch.cooldownSec, DAEMON_PULSE_DEFAULT_COOLDOWN_SEC);
    assert.equal(watch.ttlMinutes, DAEMON_PULSE_DEFAULT_TTL_MINUTES);
    assert.equal(watch.maxHits, DAEMON_PULSE_DEFAULT_MAX_HITS);
    assert.equal(watch.expiresAt, T + 60 * 60_000);
    assert.match(watch.id, /^w-/);

    const clampedCooldown = applyTriggerAction(
      stateDir,
      { action: "add_watch", keywords: ["X"], cooldownSec: 1, maxHits: 999, ttlMinutes: 5000, matchMode: "all", caseSensitive: true },
      T,
    );
    const cWatch = clampedCooldown.watch as unknown as PulseWatch;
    assert.equal(cWatch.cooldownSec, DAEMON_PULSE_MIN_COOLDOWN_SEC, "non-once cooldown clamped to >= 5s");
    assert.equal(cWatch.maxHits, DAEMON_PULSE_HARD_MAX_HITS);
    assert.equal(cWatch.ttlMinutes, DAEMON_PULSE_MAX_TTL_MINUTES);
    assert.equal(cWatch.matchMode, "all");
    assert.equal(cWatch.caseSensitive, true);

    const onceWatch = applyTriggerAction(
      stateDir,
      { action: "add_watch", keywords: ["DONE"], once: true, cooldownSec: 2, targetWorker: "w1", targetProfile: "worker" },
      T,
    );
    const oWatch = onceWatch.watch as unknown as PulseWatch;
    assert.equal(oWatch.once, true);
    assert.equal(oWatch.cooldownSec, 0);
    assert.equal(oWatch.targetWorker, "w1");
    assert.equal(oWatch.targetProfile, "worker");

    const regexWatch = applyTriggerAction(
      stateDir,
      { action: "add_watch", regex: "ERR-\\d+", excludeKeywords: ["ignore"], note: "err watch", label: "errors" },
      T,
    );
    assert.equal(regexWatch.ok, true);
    assert.equal((regexWatch.watch as unknown as PulseWatch).regex, "ERR-\\d+");
    assert.deepEqual((regexWatch.watch as unknown as PulseWatch).excludeKeywords, ["ignore"]);

    const listed = applyTriggerAction(stateDir, { action: "list" }, T);
    assert.equal(listed.ok, true);
    assert.equal((listed.timers as unknown[]).length, 0);
    assert.equal((listed.watches as unknown[]).length, 4);

    const removed = applyTriggerAction(stateDir, { action: "remove", id: oWatch.id }, T);
    assert.equal(removed.ok, true);
    assert.equal(removed.kind, "watch");
    assert.equal(applyTriggerAction(stateDir, { action: "remove", id: "nope" }, T).error, "trigger_not_found");
    assert.equal(applyTriggerAction(stateDir, { action: "remove" }, T).error, "id_required");

    assert.equal(applyTriggerAction(stateDir, { action: "clear", kind: "bogus" }, T).error, "invalid_clear_kind");
    const clearedWatches = applyTriggerAction(stateDir, { action: "clear", kind: "watches" }, T);
    assert.equal(clearedWatches.ok, true);
    assert.equal(clearedWatches.removedWatches, 3);
    assert.equal(readTriggersFile(stateDir).watches.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TRIGGERS: watch cap 32 and clear(all) resets both lists", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    for (let i = 0; i < DAEMON_PULSE_MAX_WATCHES; i += 1) {
      const result = applyTriggerAction(stateDir, { action: "add_watch", keywords: [`k${i}`], id: `w-${i}` }, T);
      assert.equal(result.ok, true);
    }
    const overflow = applyTriggerAction(stateDir, { action: "add_watch", keywords: ["over"] }, T);
    assert.equal(overflow.error, "watch_limit_reached");
    applyTriggerAction(stateDir, { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "x" }, T);
    const cleared = applyTriggerAction(stateDir, { action: "clear" }, T);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removedTimers, 1);
    assert.equal(cleared.removedWatches, DAEMON_PULSE_MAX_WATCHES);
    const file = readTriggersFile(stateDir);
    assert.equal(file.timers.length, 0);
    assert.equal(file.watches.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. applyMemoryPinAction — pins + set_turn_note
// ---------------------------------------------------------------------------

test("PULSE-PINS: pin / update_pin / unpin / list_pins / clear_pins with limits and TTL", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    assert.equal(applyMemoryPinAction(stateDir, { action: "pin" }, T).error, "content_required");

    const first = applyMemoryPinAction(stateDir, { action: "pin", content: "keep this fact", label: "fact" }, T);
    assert.equal(first.ok, true);
    const pin = first.pin as Record<string, unknown>;
    assert.equal(pin.content, "keep this fact");
    assert.equal(pin.label, "fact");
    assert.equal(pin.expiresAt, T + DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES * 60_000);
    assert.match(String(pin.id), /^p-/);

    const updated = applyMemoryPinAction(
      stateDir,
      { action: "update_pin", id: pin.id, content: "updated fact", ttlMinutes: 30 },
      T + 1000,
    );
    assert.equal(updated.ok, true);
    assert.equal((updated.pin as Record<string, unknown>).content, "updated fact");
    assert.equal((updated.pin as Record<string, unknown>).expiresAt, T + 1000 + 30 * 60_000);
    assert.equal(applyMemoryPinAction(stateDir, { action: "update_pin", id: "missing", content: "x" }, T).error, "pin_not_found");
    assert.equal(applyMemoryPinAction(stateDir, { action: "update_pin" }, T).error, "id_required");

    assert.equal(applyMemoryPinAction(stateDir, { action: "unpin", id: "missing" }, T).error, "pin_not_found");
    assert.equal(applyMemoryPinAction(stateDir, { action: "unpin", id: pin.id }, T).ok, true);
    assert.equal((applyMemoryPinAction(stateDir, { action: "list_pins" }, T).pins as unknown[]).length, 0);

    // Budget: a single 4001-char pin is rejected.
    assert.equal(
      applyMemoryPinAction(stateDir, { action: "pin", content: "x".repeat(DAEMON_PULSE_PIN_CHAR_BUDGET + 1) }, T).error,
      "pin_char_budget_exceeded",
    );

    // 12 active pins max.
    for (let i = 0; i < DAEMON_PULSE_MAX_PINS; i += 1) {
      const result = applyMemoryPinAction(stateDir, { action: "pin", content: `pin ${i}`, id: `p-${i}` }, T);
      assert.equal(result.ok, true, `pin ${i} should be accepted`);
    }
    const overflow = applyMemoryPinAction(stateDir, { action: "pin", content: "pin 13" }, T);
    assert.equal(overflow.error, "pin_limit_reached");

    // Combined char budget across all pins.
    const listed = applyMemoryPinAction(stateDir, { action: "list_pins" }, T);
    assert.equal((listed.pins as unknown[]).length, DAEMON_PULSE_MAX_PINS);
    applyMemoryPinAction(stateDir, { action: "clear_pins" }, T);
    assert.equal(applyMemoryPinAction(stateDir, { action: "pin", content: "a".repeat(2500) }, T).ok, true);
    assert.equal(applyMemoryPinAction(stateDir, { action: "pin", content: "b".repeat(1600) }, T).error, "pin_char_budget_exceeded");

    // TTL expiry: pins vanish after expiresAt.
    applyMemoryPinAction(stateDir, { action: "clear_pins" }, T);
    applyMemoryPinAction(stateDir, { action: "pin", content: "short lived", ttlMinutes: 1 }, T);
    assert.equal((applyMemoryPinAction(stateDir, { action: "list_pins" }, T + 59_000).pins as unknown[]).length, 1);
    assert.equal((applyMemoryPinAction(stateDir, { action: "list_pins" }, T + 61_000).pins as unknown[]).length, 0);

    const cleared = applyMemoryPinAction(stateDir, { action: "clear_pins" }, T);
    assert.equal(cleared.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-PINS: set_turn_note collapses newlines, enforces 160 chars and clears on empty", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const note = applyMemoryPinAction(stateDir, { action: "set_turn_note", note: "line one\nline two" }, T);
    assert.equal(note.ok, true);
    assert.equal(note.note, "line one line two");
    assert.equal(readPulseMemoryFile(stateDir).pendingTurnNote, "line one line two");

    const viaContent = applyMemoryPinAction(stateDir, { action: "set_turn_note", content: "via content" }, T);
    assert.equal(viaContent.ok, true);
    assert.equal(readPulseMemoryFile(stateDir).pendingTurnNote, "via content");

    const tooLong = applyMemoryPinAction(
      stateDir,
      { action: "set_turn_note", note: "n".repeat(DAEMON_PULSE_TURN_NOTE_MAX + 1) },
      T,
    );
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.error, "turn_note_too_long");

    const exact = applyMemoryPinAction(
      stateDir,
      { action: "set_turn_note", note: "n".repeat(DAEMON_PULSE_TURN_NOTE_MAX) },
      T,
    );
    assert.equal(exact.ok, true);

    const cleared = applyMemoryPinAction(stateDir, { action: "set_turn_note", note: "" }, T);
    assert.equal(cleared.ok, true);
    assert.equal(readPulseMemoryFile(stateDir).pendingTurnNote, undefined);
    assert.equal(applyMemoryPinAction(stateDir, { action: "bogus" }, T).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. DaemonPulseEngine — timers
// ---------------------------------------------------------------------------

function newEngine(
  stateDir: string,
  scheduler: FakeScheduler,
  options: {
    now: () => number;
    host?: () => DaemonPulseHostLike | undefined;
    deliver?: (message: string, target?: string) => void;
    metrics?: (event: Record<string, unknown>) => void;
  },
) {
  return new DaemonPulseEngine({
    stateDir,
    now: options.now,
    host: options.host,
    deliver: options.deliver,
    metrics: options.metrics,
    scheduleTimer: scheduler.schedule,
    cancelTimer: scheduler.cancel,
  });
}

test("PULSE-ENGINE: one_shot timer fires once, wakes daemon and is removed", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message, target) => delivered.push({ message, target }),
      metrics: (event) => metrics.push(event),
    });

    const result = engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "ping once", label: "one", id: "t-one" },
    }) as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.degraded, false);
    assert.equal(scheduler.pending().length, 1);
    assert.equal(scheduler.pending()[0]!.delayMs, 5_000);

    clock = T + 5_000;
    assert.equal(scheduler.fireDelay(5_000), true);
    // Timer entry enqueued -> debounce window scheduled (350ms).
    assert.equal(scheduler.pending().length, 1);
    assert.equal(scheduler.pending()[0]!.delayMs, DAEMON_PULSE_DEBOUNCE_MS);
    assert.equal(delivered.length, 0, "wakeup is debounced, not immediate");

    clock = T + 5_350;
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.target, "daemon");
    assert.match(delivered[0]!.message, /^\[Daemon Pulse Wakeup\]/);
    assert.match(delivered[0]!.message, /\[timer\] id=t-one label=one prompt="ping once"/);

    const file = readTriggersFile(stateDir);
    assert.equal(file.timers.length, 0, "one_shot timer removed after firing");
    assert.ok(metrics.some((m) => m.type === "pulse_timer_fired" && m.id === "t-one"));
    assert.ok(metrics.some((m) => m.type === "pulse_wakeup_delivered"));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: periodic timer advances runs, reschedules and stops at maxRuns", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "poll", maxRuns: 2, id: "t-per" },
    });
    assert.equal(scheduler.pending()[0]!.delayMs, 15_000);

    // Run 1
    clock = T + 15_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1);
    let timer = readTriggersFile(stateDir).timers[0]!;
    assert.equal(timer.runs, 1);
    assert.equal(timer.nextRunAt, T + 30_000);
    assert.equal(scheduler.pending()[0]!.delayMs, 15_000);

    // Turn boundary resets daemonInFlight so the next wakeup can be delivered.
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });

    // Run 2 — reaches maxRuns and is removed.
    clock = T + 30_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 2);
    assert.equal(readTriggersFile(stateDir).timers.length, 0, "periodic timer removed at maxRuns");
    assert.equal(scheduler.pending().length, 0);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: autoPauseWhenTreeIdle skips idle trees without consuming maxRuns", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const metrics: Array<Record<string, unknown>> = [];
    let workers: DaemonPulseListedWorker[] = [
      { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
      { name: "w-idle", profile: "worker", status: "idle", lifecycle: "active", resident: false },
      { name: "w-old", profile: "worker", status: "running_tool", lifecycle: "discarded", resident: false },
    ];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({ listWorkers: () => workers }),
      deliver: (message) => delivered.push(message),
      metrics: (event) => metrics.push(event),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "idle-aware", maxRuns: 3, id: "t-idle" },
    });

    // Idle tree: skipped, runs untouched, only rescheduled.
    clock = T + 15_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    let timer = readTriggersFile(stateDir).timers[0]!;
    assert.equal(timer.runs, 0, "idle skip must not consume maxRuns");
    assert.equal(timer.nextRunAt, T + 30_000);
    assert.equal(delivered.length, 0);
    assert.ok(metrics.some((m) => m.type === "pulse_timer_skipped_idle" && m.id === "t-idle"));
    assert.equal(scheduler.pending().length, 1);
    assert.equal(scheduler.pending()[0]!.delayMs, 15_000);

    // Active business worker in waiting_llm -> wakeup fires.
    workers = [
      { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
      { name: "w-busy", profile: "worker", status: "waiting_llm", lifecycle: "active", resident: false },
    ];
    clock = T + 30_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1);
    timer = readTriggersFile(stateDir).timers[0]!;
    assert.equal(timer.runs, 1);
    assert.equal(timer.nextRunAt, T + 45_000);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: autoPauseWhenTreeIdle falls back to normal firing when host has no listWorkers", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({}),
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "fallback", maxRuns: 1, id: "t-fb" },
    });
    clock = T + 15_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1, "no listWorkers => graceful normal trigger");
    assert.equal(readTriggersFile(stateDir).timers.length, 0);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: expired timer is pruned without firing", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "ttl", ttlMinutes: 1, id: "t-ttl" },
    });
    clock = T + 60_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(delivered.length, 0);
    assert.equal(readTriggersFile(stateDir).timers.length, 0);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: reload rearms timers with max(0, nextRunAt - now)", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "periodic", intervalSec: 60, prompt: "reload", id: "t-reload" },
      T,
    );
    const scheduler = new FakeScheduler();
    const engine = newEngine(stateDir, scheduler, { now: () => T + 10_000 });
    assert.equal(scheduler.pending().length, 1);
    assert.equal(scheduler.pending()[0]!.delayMs, 50_000, "remaining = nextRunAt - now");
    engine.dispose();

    // Already-due timer is armed at 0ms (Math.max(0, ...)).
    const schedulerLate = new FakeScheduler();
    const lateEngine = newEngine(stateDir, schedulerLate, { now: () => T + 70_000 });
    assert.equal(schedulerLate.pending().length, 1);
    assert.equal(schedulerLate.pending()[0]!.delayMs, 0);
    lateEngine.dispose();

    // Expired triggers are pruned at load time.
    applyTriggerAction(stateDir, { action: "clear" }, T);
    applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "expired", ttlMinutes: 1, id: "t-exp" },
      T,
    );
    const schedulerExpired = new FakeScheduler();
    const expiredEngine = newEngine(stateDir, schedulerExpired, { now: () => T + 61_000 });
    assert.equal(schedulerExpired.pending().length, 0);
    assert.equal(readTriggersFile(stateDir).timers.length, 0);
    expiredEngine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. DaemonPulseEngine — watchers, coalescing inbox, busy deferral
// ---------------------------------------------------------------------------

test("PULSE-ENGINE: watcher frame match -> 350ms debounce -> coalesced wakeup with merged hits", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["DONE"], sources: ["assistant"], cooldownSec: 30, id: "w-done" },
    });
    assert.equal(engine.hasActiveOutputWatchers(), true);

    // Non-matching frame does nothing.
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "still working", at: clock }));
    assert.equal(scheduler.pending().length, 0);

    // First matching frame -> inbox entry + debounce timer.
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "DONE first sample", at: clock }));
    assert.equal(scheduler.pending().length, 1);
    assert.equal(scheduler.pending()[0]!.delayMs, DAEMON_PULSE_DEBOUNCE_MS);

    // Second matching frame while debounce pending -> same entry merged, latest sample kept.
    clock = T + 100;
    engine.onWorkerOutputFrame(
      makeFrame({ source: "assistant", text: "DONE second-sample " + "x".repeat(500), at: clock }),
    );
    assert.equal(scheduler.pending().length, 1, "coalesced into the same debounce window");

    clock = T + 350;
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /\[watch\] id=w-done/);
    assert.match(delivered[0]!, /worker=worker-1/);
    assert.match(delivered[0]!, /hitCount=2/);
    const sampleMatch = /sample="([^"]*)"/.exec(delivered[0]!);
    assert.ok(sampleMatch, "wakeup must carry a sample");
    assert.ok(sampleMatch![1]!.startsWith("DONE second-sample"), "latest sample wins");
    assert.ok(sampleMatch![1]!.length <= DAEMON_PULSE_SAMPLE_MAX, "sample bounded to <= 300 chars");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: watcher text is truncated to 4096 chars before matching", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["NEEDLE"], sources: ["assistant"], once: true, id: "w-needle" },
    });

    // Keyword beyond the 4096-char cutoff must NOT match.
    engine.onWorkerOutputFrame(
      makeFrame({ source: "assistant", text: "y".repeat(DAEMON_PULSE_TEXT_TRUNCATE) + " NEEDLE", at: clock }),
    );
    assert.equal(scheduler.pending().length, 0, "beyond 4096 chars is never matched");
    assert.equal(readTriggersFile(stateDir).watches.length, 1, "once-watch still armed");

    // Keyword within the first 4096 chars matches and consumes the once-watch.
    clock = T + 1000;
    engine.onWorkerOutputFrame(
      makeFrame({ source: "assistant", text: "NEEDLE at start " + "y".repeat(5000), at: clock }),
    );
    assert.equal(scheduler.pending().length, 1);
    clock = T + 1350;
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1);
    assert.equal(readTriggersFile(stateDir).watches.length, 0, "once watch removed after hit");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: non-once watcher honours cooldown and maxHits", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: {
        action: "add_watch",
        keywords: ["PING"],
        sources: ["assistant"],
        cooldownSec: 30,
        maxHits: 3,
        id: "w-ping",
      },
    });

    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "PING 1", at: clock }));
    clock = T + 350;
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1);
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });

    // Inside 30s cooldown: hit counted but no new wakeup.
    clock = T + 1_000;
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "PING 2", at: clock }));
    assert.equal(scheduler.pending().length, 0, "cooldown suppresses new wakeups");
    assert.equal(delivered.length, 1);
    assert.equal(readTriggersFile(stateDir).watches[0]!.hits, 2);

    // After cooldown: third hit wakes again and reaches maxHits=3 -> watch removed.
    clock = T + 31_000;
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "PING 3", at: clock }));
    assert.equal(scheduler.pending().length, 1);
    clock = T + 31_350;
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 2);
    assert.equal(readTriggersFile(stateDir).watches.length, 0, "maxHits reached -> watch removed");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: agy-cli frames are captured (not filtered) and annotated with parent hint", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["ERROR"], sources: ["stderr"], once: true, id: "w-agy" },
    });
    engine.onWorkerOutputFrame(
      makeFrame({
        worker: "agy-worker-1",
        profile: "worker",
        backend: "agy-cli",
        parent: "orch-main",
        source: "stderr",
        text: "ERROR: crash",
        at: clock,
      }),
    );
    clock = T + 350;
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1, "agy-cli frames must be observed by watchers");
    const message = delivered[0]!;
    assert.match(message, /worker=agy-worker-1/);
    assert.match(message, /backend=agy-cli/);
    assert.match(message, /parent=orch-main/);
    assert.match(message, /source=stderr/);
    assert.ok(message.includes("backend=agy-cli, parent=orch-main"), "entry explicitly tags backend + parent");
    assert.ok(message.includes(DAEMON_PULSE_AGY_CLI_HINT), "wakeup carries the 3A routing hint");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: busy daemon queues wakeups and flushes at the turn_settled boundary", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    let daemonStatus = "running_tool";
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: daemonStatus, lifecycle: "active", resident: true },
        ],
      }),
      deliver: (message) => delivered.push(message),
    });

    assert.equal(engine.isDaemonBusy(), true);
    engine.enqueuePatrolWakeup({ reason: "leaf_context_high_water:360000", summary: "leaf high-water 360000 tokens: w1" });
    assert.equal(scheduler.pending().length, 0, "busy daemon must not be interrupted mid-reasoning");
    assert.equal(engine.getStatusSnapshot().inbox, 1);

    // Same patrol reason merges into one entry.
    engine.enqueuePatrolWakeup({ reason: "leaf_context_high_water:360000", summary: "leaf high-water 360000 tokens: w1" });
    assert.equal(engine.getStatusSnapshot().inbox, 1);

    // Turn boundary: daemon idle again -> immediate flush (no debounce).
    daemonStatus = "idle";
    clock = T + 1_000;
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    assert.equal(delivered.length, 1, "queued wakeups flush at turn boundary");
    assert.match(delivered[0]!, /\[patrol\] id=patrol:leaf_context_high_water:360000/);
    assert.match(delivered[0]!, /hitCount=2/);
    assert.equal(engine.getStatusSnapshot().inbox, 0);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: in-flight delivery defers next wakeup until worker_error boundary", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["EVT"], sources: ["assistant"], once: true, id: "w-a" },
    });
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "EVT one", at: clock }));
    clock = T + 350;
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1);
    assert.equal(engine.getStatusSnapshot().daemonInFlight, true, "delivery marks daemon in flight");

    // Second wakeup source while in flight -> queued, no debounce timer.
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["EVT"], sources: ["assistant"], once: true, id: "w-b" },
    });
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "EVT two", at: clock + 10 }));
    assert.equal(scheduler.pending().length, 0);
    assert.equal(engine.getStatusSnapshot().inbox, 1);

    // worker_error also resets in-flight and flushes the queue.
    clock = T + 2_000;
    engine.onBridgeEvent({
      type: "worker_error",
      worker: "daemon",
      profile: "daemon",
      at: clock,
      errorMessage: "boom failure",
    });
    assert.equal(delivered.length, 2);
    assert.match(delivered[1]!, /\[watch\] id=w-b/);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: inbox caps at 32 entries and merges overflow into the last entry", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const metrics: Array<Record<string, unknown>> = [];
    let daemonStatus = "waiting_llm";
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: daemonStatus, lifecycle: "active", resident: true },
        ],
      }),
      deliver: (message) => delivered.push(message),
      metrics: (event) => metrics.push(event),
    });

    for (let i = 0; i < DAEMON_PULSE_INBOX_LIMIT + 1; i += 1) {
      engine.enqueuePatrolWakeup({ reason: `patrol-${i}`, summary: `patrol summary ${i}` });
    }
    const status = engine.getStatusSnapshot();
    assert.equal(status.inbox, DAEMON_PULSE_INBOX_LIMIT);
    assert.ok(metrics.some((m) => m.type === "pulse_inbox_overflow" && m.overflow === 1));

    daemonStatus = "idle";
    clock = T + 500;
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /entries=32/);
    assert.match(delivered[0]!, /overflow=1/);
    assert.match(delivered[0]!, /hitCount=2/, "overflow merges into the last entry");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. DaemonPulseEngine — worker_unbound, ledger, rotation, policy actions, dispose
// ---------------------------------------------------------------------------

test("PULSE-ENGINE: worker_unbound(discarded) unregisters that worker's timers & watches and logs", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      metrics: (event) => metrics.push(event),
    });
    const addTrigger = (payload: Record<string, unknown>) =>
      engine.onPolicyAction({ worker: "daemon", profile: "daemon", action: "daemon_triggers", payload });
    addTrigger({ action: "add_timer", kind: "periodic", intervalSec: 30, prompt: "w1 timer", targetWorker: "w1", id: "t-w1" });
    addTrigger({ action: "add_timer", kind: "periodic", intervalSec: 30, prompt: "global timer", id: "t-global" });
    addTrigger({ action: "add_watch", keywords: ["a"], targetWorker: "w1", id: "w-w1" });
    addTrigger({ action: "add_watch", keywords: ["b"], targetWorker: "*", id: "w-all" });
    addTrigger({ action: "add_watch", keywords: ["c"], targetWorker: "w2", id: "w-w2" });
    assert.equal(scheduler.pending().length, 2);

    engine.onBridgeEvent({ type: "worker_unbound", worker: "w1", lifecycle: "discarded", at: clock });

    const file = readTriggersFile(stateDir);
    assert.deepEqual(file.timers.map((t) => t.id), ["t-global"]);
    assert.deepEqual(file.watches.map((w) => w.id), ["w-all", "w-w2"]);
    assert.equal(scheduler.pending().length, 1, "removed worker's timer is cancelled");

    const memory = readPulseMemoryFile(stateDir);
    const lastLine = memory.ledger[memory.ledger.length - 1]!;
    assert.match(lastLine, /event=worker_unbound worker=w1 lifecycle=discarded removed=timers:1,watches:1/);
    assert.ok(
      metrics.some(
        (m) =>
          m.type === "pulse_worker_unbound_cleanup" &&
          m.worker === "w1" &&
          m.timersRemoved === 1 &&
          m.watchesRemoved === 1,
      ),
    );

    // suspended lifecycle must NOT clean up triggers.
    engine.onBridgeEvent({ type: "worker_unbound", worker: "w2", lifecycle: "suspended", at: clock });
    assert.deepEqual(readTriggersFile(stateDir).watches.map((w) => w.id), ["w-all", "w-w2"]);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: turn_settled writes mixed single-line ledger (pendingTurnNote first) and rolls at 40", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      metrics: (event) => metrics.push(event),
    });
    // Wakeup sources are captured from the last delivered wakeup; here we test note/actions/tools.
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_memory_pin",
      payload: { action: "set_turn_note", note: "pulse conclusion: all good" },
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "one_shot", delaySec: 30, prompt: "follow up", id: "t-follow" },
    });
    engine.onBridgeEvent({ type: "model_detoured", worker: "daemon", profile: "daemon", at: clock });
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "daemon",
      profile: "daemon",
      at: clock,
      toolCallCount: 3,
      recentToolSummary: "task_status -> ok; worker_model -> switched",
    });

    let memory = readPulseMemoryFile(stateDir);
    assert.equal(memory.ledger.length, 1);
    const line = memory.ledger[0]!;
    assert.match(line, /tools=3/);
    assert.match(line, /recent=task_status -> ok; worker_model -> switched/);
    assert.match(line, /actions=daemon_memory_pin\.set_turn_note,daemon_triggers\.add_timer,model_detoured,worker_model/);
    assert.match(line, /note=pulse conclusion: all good/);
    assert.equal(memory.pendingTurnNote, undefined, "pendingTurnNote cleared after settlement");

    // Without a pending note the first sanitized reply line is used (<=140 chars).
    clock = T + 1_000;
    engine.onBridgeEvent({
      type: "turn_settled",
      worker: "daemon",
      profile: "daemon",
      at: clock,
      toolCallCount: 1,
      replyText: "first reply line that is kept\nsecond line dropped",
    });
    memory = readPulseMemoryFile(stateDir);
    assert.match(memory.ledger[1]!, /note=first reply line that is kept/);

    // worker_error records event=worker_error with the error preview as note.
    clock = T + 2_000;
    engine.onBridgeEvent({
      type: "worker_error",
      worker: "daemon",
      profile: "daemon",
      at: clock,
      errorMessage: "provider crashed\nstack line",
    });
    memory = readPulseMemoryFile(stateDir);
    assert.match(memory.ledger[2]!, /event=worker_error/);
    assert.match(memory.ledger[2]!, /note=provider crashed/);

    // Rolling cap of 40.
    for (let i = 0; i < 45; i += 1) {
      clock = T + 10_000 + i * 100;
      engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock, toolCallCount: i });
    }
    memory = readPulseMemoryFile(stateDir);
    assert.equal(memory.ledger.length, DAEMON_PULSE_LEDGER_LIMIT);
    assert.match(memory.ledger[memory.ledger.length - 1]!, /tools=44/);
    assert.ok(metrics.some((m) => m.type === "pulse_ledger_append"));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: turn_settled triggers idle JSONL rotation with agreed options", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const rotateCalls: Array<{ target: string; options?: Record<string, unknown> }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        rotateWorkerSession: async (target, options) => {
          rotateCalls.push({ target, options: options as Record<string, unknown> });
          return { rotated: true, worker: target };
        },
      }),
      metrics: (event) => metrics.push(event),
    });
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    assert.equal(rotateCalls.length, 1);
    assert.equal(rotateCalls[0]!.target, "daemon");
    assert.deepEqual(rotateCalls[0]!.options, {
      minBytes: 8 * 1024 * 1024,
      minEntries: 400,
      maxArchiveShards: 2,
      reason: "daemon_pulse_rotation",
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(metrics.some((m) => m.type === "pulse_rotation_result" && m.rotated === true));

    // worker_error must not trigger rotation; non-daemon events are ignored.
    clock = T + 1_000;
    engine.onBridgeEvent({ type: "worker_error", worker: "daemon", profile: "daemon", at: clock, errorMessage: "x" });
    engine.onBridgeEvent({ type: "turn_settled", worker: "w1", profile: "worker", at: clock });
    assert.equal(rotateCalls.length, 1);
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: onPolicyAction handles daemon_triggers/daemon_memory_pin/resolve_worker_meta/status and guards profile", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const workers: DaemonPulseListedWorker[] = [
      { name: "agy-1", profile: "worker", backend: "agy-cli", parent: "orch-1", status: "running_tool", lifecycle: "active" },
      { name: "w-2", profile: "worker", backend: "pi-rpc", status: "idle", lifecycle: "active" },
    ];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({ listWorkers: () => workers }),
    });
    const triggerResult = engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["X"], id: "w-1" },
    }) as Record<string, unknown>;
    assert.equal(triggerResult.ok, true);
    assert.equal(triggerResult.degraded, false);

    const pinResult = engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_memory_pin",
      payload: { action: "pin", content: "important", id: "p-1" },
    }) as Record<string, unknown>;
    assert.equal(pinResult.ok, true);
    assert.equal(pinResult.degraded, false);

    const meta = engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "resolve_worker_meta",
      payload: { target: "agy-1" },
    }) as Record<string, unknown>;
    assert.equal(meta.found, true);
    assert.equal(meta.backend, "agy-cli");
    assert.equal(meta.parent, "orch-1");
    assert.equal(meta.resident, false);
    assert.equal(
      (engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "resolve_worker_meta",
        payload: { target: "ghost" },
      }) as Record<string, unknown>).found,
      false,
    );
    assert.equal(
      (engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "resolve_worker_meta",
        payload: {},
      }) as Record<string, unknown>).error,
      "target_required",
    );

    const status = engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_pulse_status",
    }) as Record<string, unknown>;
    assert.equal((status.watches as unknown[]).length, 1);
    assert.equal((status.pins as unknown[]).length, 1);
    assert.equal(status.inbox, 0);
    assert.equal(status.daemonInFlight, false);

    assert.throws(
      () => engine.onPolicyAction({ worker: "w-2", profile: "worker", action: "daemon_pulse_status" }),
      /policy_action_not_allowed_for_profile:worker/,
    );
    assert.throws(
      () => engine.onPolicyAction({ worker: "daemon", profile: "daemon", action: "nope" }),
      /unknown_policy_action:nope/,
    );

    // No listWorkers host -> unsupported marker (3A check degrades gracefully).
    const plainEngine = newEngine(join(root, "plain"), new FakeScheduler(), { now: () => clock });
    const unsupported = plainEngine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "resolve_worker_meta",
      payload: { target: "agy-1" },
    }) as Record<string, unknown>;
    assert.equal(unsupported.found, false);
    assert.equal(unsupported.unsupported, true);
    plainEngine.dispose();
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENGINE: dispose() clears every timer, the debounce and all in-memory queue state", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 60, prompt: "keep firing", id: "t-1" },
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["NOW"], sources: ["assistant"], once: true, id: "w-1" },
    });
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "NOW", at: clock }));
    assert.equal(scheduler.pending().length, 2, "user timer + debounce timer armed");

    engine.dispose();
    assert.equal(engine.isDisposed(), true);
    assert.equal(scheduler.pending().length, 0, "dispose must cancel every armed timer");
    assert.equal(engine.hasActiveOutputWatchers(), false);
    assert.deepEqual(engine.getStatusSnapshot(), {
      timers: [],
      watches: [],
      metricWatches: [],
      pins: [],
      ledger: [],
      inbox: 0,
      daemonInFlight: false,
    });
    assert.throws(() => engine.onPolicyAction({ worker: "daemon", profile: "daemon", action: "daemon_pulse_status" }), /daemon_pulse_disposed/);

    // Post-dispose calls are safe no-ops.
    engine.onWorkerOutputFrame(makeFrame({ source: "assistant", text: "NOW", at: clock }));
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    engine.enqueuePatrolWakeup({ reason: "after-dispose" });
    engine.dispose();
    assert.equal(scheduler.pending().length, 0);
    assert.equal(delivered.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Snapshot formatting + 2A traceless context projection
// ---------------------------------------------------------------------------

test("PULSE-PROJECT: snapshot blocks render active timers/watches/pins and ledger; empty shows none", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const empty: DaemonPulseSnapshot = { timers: [], watches: [], pins: [], ledger: [], generatedAt: T };
    const emptyWorking = formatDaemonWorkingSetBlock(empty);
    assert.match(emptyWorking, /^\[Daemon Working Set\] generatedAt=/);
    assert.match(emptyWorking, /Timers: none/);
    assert.match(emptyWorking, /Watchers: none/);
    assert.match(emptyWorking, /Pins: none/);
    assert.equal(formatDaemonPulseLedgerBlock([]), "[Daemon Recent Pulse Ledger]\nnone");

    applyTriggerAction(stateDir, { action: "add_timer", kind: "periodic", intervalSec: 30, prompt: "poll", label: "p", id: "t-s" }, T);
    applyTriggerAction(stateDir, { action: "add_watch", keywords: ["ERR"], label: "err", id: "w-s" }, T);
    applyMemoryPinAction(stateDir, { action: "pin", content: "remember this", label: "mem", id: "p-s" }, T);
    appendPulseLedger(stateDir, "[2023-11-14T00:00:00.000Z] wake=timer:t-s | tools=1 | note=ok", T);
    const snapshot = buildDaemonPulseSnapshot(stateDir, T + 1_000);
    assert.equal(snapshot.timers.length, 1);
    assert.equal(snapshot.watches.length, 1);
    assert.equal(snapshot.pins.length, 1);
    assert.equal(snapshot.ledger.length, 1);

    const working = formatDaemonWorkingSetBlock(snapshot);
    assert.match(working, /Timers \(1\):/);
    assert.match(working, /\[t-s\] periodic every=30s runs=0\/20 label=p prompt="poll"/);
    assert.match(working, /Watchers \(1\):/);
    assert.match(working, /\[w-s\] target=\* sources=assistant,tool_result,stderr keywords\(any\)=ERR hits=0\/20 cooldown=30s label=err/);
    assert.match(working, /Pins \(1\):/);
    assert.match(working, /\[p-s\] \(mem\) ttlUntil=/);
    assert.match(working, /remember this/);

    const ledgerBlock = formatDaemonPulseLedgerBlock(snapshot.ledger);
    assert.match(ledgerBlock, /^\[Daemon Recent Pulse Ledger\]\n- \[2023-11-14T00:00:00\.000Z\] wake=timer:t-s \| tools=1 \| note=ok$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-PROJECT: old settled toolResults evaporate 100%, current turn toolCall/toolResult pair + topology snapshot stay intact", () => {
  const snapshot: DaemonPulseSnapshot = {
    timers: [
      {
        id: "t-1",
        kind: "periodic",
        prompt: "check queue",
        maxRuns: 20,
        runs: 1,
        ttlMinutes: 60,
        autoPauseWhenTreeIdle: true,
        createdAt: T,
        expiresAt: T + 3_600_000,
        nextRunAt: T + 30_000,
        intervalSec: 30,
      },
    ],
    watches: [],
    pins: [
      { id: "p-1", content: "keep the deploy freeze", createdAt: T, updatedAt: T, expiresAt: T + 7_200_000 },
    ],
    ledger: ["[2023-11-14T00:00:00.000Z] wake=timer:t-1 | tools=2 | note=handled"],
    generatedAt: T,
  };
  const messages = [
    { role: "user", content: "old task that must vanish", timestamp: T - 90_000 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "old-call", name: "worker_history", arguments: {} }],
      timestamp: T - 80_000,
    },
    {
      role: "toolResult",
      toolCallId: "old-call",
      toolName: "worker_history",
      content: [{ type: "text", text: "OLD_TOOL_RESULT_SHOULD_EVAPORATE" }],
      isError: false,
      timestamp: T - 79_000,
    },
    { role: "assistant", content: [{ type: "text", text: "old answer" }], timestamp: T - 78_000 },
    { role: "user", content: "current pulse wakeup prompt", timestamp: T - 10_000 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "checking now" },
        { type: "toolCall", id: "call-1", name: "task_status", arguments: { worker: "w1" } },
      ],
      timestamp: T - 9_000,
    },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "task_status",
      content: [{ type: "text", text: "CURRENT_TOOL_RESULT_KEPT" }],
      isError: false,
      timestamp: T - 8_000,
    },
    { role: "assistant", content: [{ type: "text", text: "current answer" }], timestamp: T - 7_000 },
    {
      role: "user",
      content: [{ type: "text", text: "[Subtree Topology Status] generatedAt=1700600000000 currentMaxDepth=3\n- daemon idle" }],
      timestamp: T - 6_000,
    },
  ];

  const projected = projectDaemonPulseContext(messages, snapshot, T);
  // header + 5 kept messages (current user, assistant call, toolResult, assistant answer, topology snapshot)
  assert.equal(projected.length, 6);
  assert.equal(projected[0]!.role, "user");
  const header = String(projected[0]!.content);
  assert.match(header, /^\[Daemon Working Set\]/);
  assert.match(header, /Timers \(1\):/);
  assert.match(header, /prompt="check queue"/);
  assert.match(header, /Pins \(1\):/);
  assert.match(header, /keep the deploy freeze/);
  assert.match(header, /\[Daemon Recent Pulse Ledger\]/);
  assert.match(header, /wake=timer:t-1 \| tools=2 \| note=handled/);

  // Every old settled message is gone.
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("OLD_TOOL_RESULT_SHOULD_EVAPORATE"), false);
  assert.equal(serialized.includes("old task that must vanish"), false);
  assert.equal(serialized.includes("old-call"), false);
  assert.equal(serialized.includes("old answer"), false);

  // Current pulse turn kept in order with a complete toolCall/toolResult pair.
  assert.equal(projected[1]!.role, "user");
  assert.match(String(projected[1]!.content), /current pulse wakeup prompt/);
  const callMsg = projected[2] as { role: string; content: Array<Record<string, unknown>> };
  assert.equal(callMsg.role, "assistant");
  assert.equal(callMsg.content.some((b) => b.type === "toolCall" && b.id === "call-1"), true);
  const resultMsg = projected[3] as { role: string; toolCallId: string; content?: unknown };
  assert.equal(resultMsg.role, "toolResult");
  assert.equal(resultMsg.toolCallId, "call-1");
  assert.match(JSON.stringify(resultMsg.content), /CURRENT_TOOL_RESULT_KEPT/);
  assert.equal(projected[4]!.role, "assistant");
  const topology = projected[5] as { role: string; content: Array<Record<string, unknown>> };
  assert.equal(topology.role, "user");
  assert.match(JSON.stringify(topology.content), /\[Subtree Topology Status\]/);

  // Idempotent: projecting an already-projected context keeps the same shape.
  const again = projectDaemonPulseContext(projected, snapshot, T + 1_000);
  assert.equal(again.length, 6);
  assert.match(String(again[0]!.content), /^\[Daemon Working Set\]/);
  assert.equal(String(again[1]!.content), "current pulse wakeup prompt");
});

test("PULSE-PROJECT: empty snapshot projects none markers; walk-back keeps an orphan toolResult pair intact", () => {
  const empty: DaemonPulseSnapshot = { timers: [], watches: [], pins: [], ledger: [], generatedAt: T };
  // toolCall sits BEFORE the current pulse user message, but its toolResult is kept after it.
  const messages = [
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "x-call", name: "worker_history", arguments: {} }],
      timestamp: T - 5_000,
    },
    { role: "user", content: "pulse start", timestamp: T - 4_000 },
    { role: "toolResult", toolCallId: "x-call", toolName: "worker_history", content: "X_RESULT", timestamp: T - 3_000 },
    { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: T - 2_000 },
  ];
  const projected = projectDaemonPulseContext(messages, empty, T);
  assert.equal(projected.length, 5, "header + the whole assistant/toolCall..toolResult pair");
  const header = String(projected[0]!.content);
  assert.match(header, /Timers: none/);
  assert.match(header, /Watchers: none/);
  assert.match(header, /Pins: none/);
  assert.match(header, /\[Daemon Recent Pulse Ledger\]\nnone/);
  assert.equal(projected[1]!.role, "assistant");
  assert.equal(projected[2]!.role, "user");
  assert.equal(projected[3]!.role, "toolResult");
  assert.equal(projected[4]!.role, "assistant");

  // No user message at all -> header prepended, everything preserved.
  const noUser = [{ role: "assistant", content: [{ type: "text", text: "only assistant" }], timestamp: T }];
  const projectedNoUser = projectDaemonPulseContext(noUser, empty, T);
  assert.equal(projectedNoUser.length, 2);
  assert.match(String(projectedNoUser[0]!.content), /^\[Daemon Working Set\]/);
  assert.equal(projectDaemonPulseContext([], empty, T).length, 0);
});

// ---------------------------------------------------------------------------
// 10. callPolicyAction IPC contract
// ---------------------------------------------------------------------------

test("PULSE-IPC: POST /ipc/policy-action sends Bearer token + {action,payload} and parses {ok:true,result}", async () => {
  const mock = await startMockIpc((req, res) => {
    const body = JSON.parse(req.body) as { action: string; payload: Record<string, unknown> };
    respondJson(res, 200, { ok: true, result: { echoAction: body.action, echoPayload: body.payload } });
  });
  try {
    const result = await callPolicyAction(
      "daemon_triggers",
      { action: "list" },
      { ipcUrl: mock.url, ipcToken: "tok-123" },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { echoAction: "daemon_triggers", echoPayload: { action: "list" } });
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0]!.method, "POST");
    assert.equal(mock.requests[0]!.url, "/ipc/policy-action");
    assert.equal(mock.requests[0]!.headers.authorization, "Bearer tok-123");
    assert.deepEqual(JSON.parse(mock.requests[0]!.body), {
      action: "daemon_triggers",
      payload: { action: "list" },
    });
  } finally {
    await mock.close();
  }
});

test("PULSE-IPC: 404 -> notFound, {ok:false} -> error, transport failure -> transport, unset env -> transport", async () => {
  const notFoundMock = await startMockIpc((_req, res) => respondJson(res, 404, { ok: false, error: "not_found" }));
  try {
    const result = await callPolicyAction("daemon_triggers", { action: "list" }, { ipcUrl: notFoundMock.url, ipcToken: "t" });
    assert.equal(result.ok, false);
    assert.equal(result.notFound, true);
    assert.equal(result.status, 404);
  } finally {
    await notFoundMock.close();
  }

  const errorMock = await startMockIpc((_req, res) => respondJson(res, 200, { ok: false, error: "denied_by_policy" }));
  try {
    const result = await callPolicyAction("daemon_triggers", { action: "list" }, { ipcUrl: errorMock.url, ipcToken: "t" });
    assert.equal(result.ok, false);
    assert.equal(result.error, "denied_by_policy");
    assert.equal(result.notFound, undefined);
  } finally {
    await errorMock.close();
  }

  // Closed port -> transport failure.
  const closedMock = await startMockIpc((_req, res) => respondJson(res, 200, { ok: true, result: {} }));
  const closedUrl = closedMock.url;
  await closedMock.close();
  const transport = await callPolicyAction("daemon_triggers", { action: "list" }, { ipcUrl: closedUrl, ipcToken: "t", timeoutMs: 2000 });
  assert.equal(transport.ok, false);
  assert.equal(transport.transport, true);

  await withEnvAsync({ PI_DELEGATION_IPC_URL: undefined, PI_DELEGATION_IPC_TOKEN: undefined }, async () => {
    const unset = await callPolicyAction("daemon_triggers", { action: "list" });
    assert.equal(unset.ok, false);
    assert.equal(unset.transport, true);
    assert.equal(unset.error, "ipc_env_unset");
  });
});

// ---------------------------------------------------------------------------
// 11. daemon_triggers / daemon_memory_pin tools: IPC-first + 404 degraded fallback
// ---------------------------------------------------------------------------

function makeRegistration(root: string, pulse: DaemonToolRegistration["pulse"]): DaemonToolRegistration {
  const stateDir = join(root, "state");
  return {
    daemon_l0_control: new DaemonL0Control({ stateDir, now: () => T }),
    daemon_meta_memory: new DaemonMetaMemory({
      stateDir,
      metaMemoryDir: join(root, "meta"),
      now: () => T,
    }),
    pulse,
  };
}

interface ToolDefLike {
  name: string;
  execute: (
    toolCallId: string,
    raw: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

function getToolDefs(registration: DaemonToolRegistration): Record<string, ToolDefLike> {
  const defs = daemonToolDefinitions(registration as never) as unknown as ToolDefLike[];
  const map: Record<string, ToolDefLike> = {};
  for (const def of defs) map[def.name] = def;
  return map;
}

test("PULSE-TOOLS: daemon_triggers & daemon_memory_pin degrade to local atomic disk on old host 404", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  const mock = await startMockIpc((_req, res) => respondJson(res, 404, { ok: false, error: "route_missing" }));
  try {
    const defs = getToolDefs(
      makeRegistration(root, { stateDir, now: () => T, ipcUrl: mock.url, ipcToken: "tok-404" }),
    );
    assert.ok(defs.daemon_triggers);
    assert.ok(defs.daemon_memory_pin);

    const timerResult = await defs.daemon_triggers!.execute("call-1", {
      action: "add_timer",
      kind: "one_shot",
      delaySec: 10,
      prompt: "degraded ping",
      id: "t-deg",
    });
    assert.equal(timerResult.details.ok, true);
    assert.equal(timerResult.details.degraded, true, "404 => degraded local fallback");
    assert.equal((timerResult.details.timer as Record<string, unknown>).id, "t-deg");
    assert.equal(readTriggersFile(stateDir).timers.length, 1, "trigger persisted locally via atomic write");
    assert.equal(mock.requests.length, 1, "IPC was attempted first");
    assert.equal(mock.requests[0]!.url, "/ipc/policy-action");

    const pinResult = await defs.daemon_memory_pin!.execute("call-2", {
      action: "pin",
      content: "degraded pin content",
      id: "p-deg",
    });
    assert.equal(pinResult.details.ok, true);
    assert.equal(pinResult.details.degraded, true);
    assert.equal(readPulseMemoryFile(stateDir).pins.length, 1);

    const noteResult = await defs.daemon_memory_pin!.execute("call-3", {
      action: "set_turn_note",
      note: "degraded note",
    });
    assert.equal(noteResult.details.ok, true);
    assert.equal(readPulseMemoryFile(stateDir).pendingTurnNote, "degraded note");

    // Validation errors still surface from the degraded path without throwing.
    const rejected = await defs.daemon_triggers!.execute("call-4", { action: "add_timer", kind: "one_shot", delaySec: 1, prompt: "x" });
    assert.equal(rejected.details.ok, false);
    assert.equal(rejected.details.degraded, true);
    assert.equal(rejected.details.error, "delaySec must be >= 5");
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TOOLS: live host IPC result wins (degraded:false) and non-404 errors do not fall back", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  let mode: "ok" | "boom" = "ok";
  const mock = await startMockIpc((req, res) => {
    if (mode === "boom") {
      respondJson(res, 500, { ok: false, error: "frontstage_exploded" });
      return;
    }
    const body = JSON.parse(req.body) as { action: string; payload: Record<string, unknown> };
    respondJson(res, 200, { ok: true, result: { ok: true, handledBy: "frontstage", action: body.action, inner: body.payload.action } });
  });
  try {
    const defs = getToolDefs(
      makeRegistration(root, { stateDir, now: () => T, ipcUrl: mock.url, ipcToken: "tok-live" }),
    );
    const okResult = await defs.daemon_triggers!.execute("call-1", { action: "list" });
    assert.equal(okResult.details.ok, true);
    assert.equal(okResult.details.degraded, false);
    assert.equal(okResult.details.handledBy, "frontstage");
    assert.equal(okResult.details.action, "daemon_triggers");
    assert.equal(okResult.details.inner, "list");
    assert.equal(existsSync(triggersFilePath(stateDir)), false, "live IPC path must not write local disk");
    assert.equal(mock.requests[0]!.headers.authorization, "Bearer tok-live");

    mode = "boom";
    const failed = await defs.daemon_memory_pin!.execute("call-2", { action: "list_pins" });
    assert.equal(failed.details.ok, false);
    assert.equal(failed.details.degraded, false);
    assert.equal(failed.details.error, "frontstage_exploded");
    assert.equal(existsSync(pulseMemoryFilePath(stateDir)), false);
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-TOOLS: no IPC env at all degrades directly to local disk (degraded:true)", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    await withEnvAsync({ PI_DELEGATION_IPC_URL: undefined, PI_DELEGATION_IPC_TOKEN: undefined }, async () => {
      const defs = getToolDefs(makeRegistration(root, { stateDir, now: () => T }));
      const result = await defs.daemon_memory_pin!.execute("call-1", { action: "pin", content: "offline pin" });
      assert.equal(result.details.ok, true);
      assert.equal(result.details.degraded, true);
      assert.equal(readPulseMemoryFile(stateDir).pins.length, 1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. Wire-level integration: wireDaemonRuntime + index.ts hooks
// ---------------------------------------------------------------------------

test("PULSE-WIRE: wireDaemonRuntime mounts pulse SPI methods, debounces real wakeups and disposes cleanly", async () => {
  await withCleanRegistryAsync(async () => {
    const root = tempRoot();
    const delivered: Array<{ message: string; target?: string }> = [];
    let clock = T;
    let daemonStatus = "idle";
    try {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        deliverAdvisory: () => {},
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: daemonStatus, lifecycle: "active", resident: true },
        ],
      } as unknown as BridgeHost);
      const policy: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, {
        rootDir: root,
        now: () => clock,
        onAdvisory: (message: string, target?: string) => delivered.push({ message, target }),
      });

      assert.equal(typeof policy.hasActiveOutputWatchers, "function");
      assert.equal(typeof policy.onWorkerOutputFrame, "function");
      assert.equal(typeof policy.onPolicyAction, "function");
      assert.equal(typeof policy.dispose, "function");
      assert.equal(policy.hasActiveOutputWatchers!(), false, "no watchers yet");

      const addWatch = policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["READY"], sources: ["assistant"], once: true, id: "w-ready" },
      }) as Record<string, unknown>;
      assert.equal(addWatch.ok, true);
      assert.equal(addWatch.degraded, false);
      assert.equal(policy.hasActiveOutputWatchers!(), true);

      const status = policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_pulse_status",
      }) as Record<string, unknown>;
      assert.equal((status.watches as unknown[]).length, 1);

      // Frame match -> real 350ms debounce -> advisory delivered to daemon.
      policy.onWorkerOutputFrame!({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "READY now",
        at: clock,
      });
      await wait(450);
      assert.equal(delivered.length, 1, "350ms debounce must deliver one coalesced wakeup");
      assert.equal(delivered[0]!.target, "daemon");
      assert.match(delivered[0]!.message, /^\[Daemon Pulse Wakeup\]/);
      assert.match(delivered[0]!.message, /\[watch\] id=w-ready/);
      assert.match(delivered[0]!.message, /sample="READY now"/);

      // Busy daemon (listWorkers reports running_tool): queued, never delivered mid-reasoning.
      daemonStatus = "running_tool";
      policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["GO"], sources: ["assistant"], once: true, id: "w-go" },
      });
      policy.onWorkerOutputFrame!({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "GO go go",
        at: clock + 500,
      });
      await wait(450);
      assert.equal(delivered.length, 1, "busy daemon must not be interrupted");
      const queuedStatus = policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_pulse_status",
      }) as Record<string, unknown>;
      assert.equal(queuedStatus.inbox, 1);

      // Turn boundary flushes immediately.
      daemonStatus = "idle";
      clock = T + 1_000;
      policy.onBridgeEvent!({
        type: "turn_settled",
        worker: "daemon",
        profile: "daemon",
        at: clock,
        toolCallCount: 2,
      });
      assert.equal(delivered.length, 2, "queued wakeup flushes at the turn_settled boundary");
      assert.match(delivered[1]!.message, /\[watch\] id=w-go/);

      // Ledger was written by the turn settlement.
      const memory = readPulseMemoryFile(join(root, "state"));
      assert.ok(memory.ledger.length >= 1);
      assert.match(memory.ledger[memory.ledger.length - 1]!, /tools=2/);

      const engine = handle.getPulseEngine()!;
      assert.equal(engine.isDisposed(), false);
      policy.dispose!();
      assert.equal(engine.isDisposed(), true, "policy.dispose() must tear down the pulse engine");
      assert.equal(policy.hasActiveOutputWatchers!(), false);
      handle.dispose();
      handle.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("PULSE-WIRE: switchSession(fork) disposes old engine, wipes forked daemon-state; before_fork / same-session guarded", () => {
  withCleanRegistryAsyncSync(() => {
    const root = tempRoot();
    const groupDir = join(root, "group");
    const stateDir = join(root, "state");
    try {
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, { rootDir: root, stateDir, now: () => T });

      // Source session state carries a live timer.
      applyTriggerAction(stateDir, { action: "add_timer", kind: "periodic", intervalSec: 60, prompt: "source", id: "t-src" }, T);
      assert.equal(readTriggersFile(stateDir).timers.length, 1);

      // Fork copies the group dir including stale daemon-state.
      mkdirSync(join(groupDir, "daemon-state"), { recursive: true });
      writeFileSync(join(groupDir, "daemon-state", "triggers.json"), '{"version":1,"updatedAt":0,"timers":[],"watches":[]}', "utf8");
      writeFileSync(
        join(groupDir, "daemon-state", "pulse-memory.json"),
        JSON.stringify({ version: 1, updatedAt: 0, pins: [], ledger: ["stale-fork-ledger"] }),
        "utf8",
      );

      const engineBefore = handle.getPulseEngine()!;
      assert.equal(engineBefore.isDisposed(), false);

      handle.switchSession({ reason: "fork", sessionGroupDir: groupDir, rootSessionId: "root-new", persistentRoot: root });
      assert.equal(engineBefore.isDisposed(), true, "fork must dispose the old pulse engine first");
      assert.equal(handle.getStateDir(), join(groupDir, "daemon-state"));
      assert.equal(existsSync(join(groupDir, "daemon-state", "triggers.json")), false, "fork wipes stale triggers");
      assert.equal(existsSync(join(groupDir, "daemon-state", "pulse-memory.json")), false, "fork wipes stale ledger");
      const engineAfter = handle.getPulseEngine()!;
      assert.notEqual(engineAfter, engineBefore);
      assert.equal(engineAfter.isDisposed(), false);

      // before_fork is ignored: the source session is still live.
      handle.switchSession({ reason: "before_fork", sessionGroupDir: groupDir, rootSessionId: "root-new", persistentRoot: root });
      assert.equal(handle.getPulseEngine(), engineAfter);
      assert.equal(engineAfter.isDisposed(), false);

      // Same-session fork signal: same rootSessionId + same state dir => never wipe.
      mkdirSync(join(groupDir, "daemon-state"), { recursive: true });
      writeFileSync(join(groupDir, "daemon-state", "marker.txt"), "keep-me", "utf8");
      handle.switchSession({ reason: "fork", sessionGroupDir: groupDir, rootSessionId: "root-new", persistentRoot: root });
      assert.equal(existsSync(join(groupDir, "daemon-state", "marker.txt")), true, "same live session must not be wiped");
      assert.equal(engineAfter.isDisposed(), true, "rebuild still disposes the previous engine");

      handle.dispose();
      assert.equal(handle.getPulseEngine(), undefined);
      handle.switchSession({ reason: "fork", sessionGroupDir: groupDir, rootSessionId: "root-late", persistentRoot: root });
      assert.equal(handle.getPulseEngine(), undefined, "disposed handle ignores later session switches");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function withCleanRegistryAsyncSync(fn: () => void): void {
  const g = globalThis as Record<symbol, unknown>;
  const saved = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    fn();
  } finally {
    try {
      getOrCreateBridgeSpiRegistry().dispose();
    } catch {
      // ignore
    }
    if (saved === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = saved;
  }
}

test("PULSE-WIRE: dispose() leaves zero real timers behind (user timer + inbox debounce cleared)", () => {
  withCleanRegistryAsyncSync(() => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const created = new Set<unknown>();
    const cleared = new Set<unknown>();
    try {
      (globalThis as unknown as Record<string, unknown>).setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = realSetTimeout(() => {
          created.delete(handle);
          fn(...args);
        }, ms);
        created.add(handle);
        return handle;
      }) as unknown as typeof setTimeout;
      (globalThis as unknown as Record<string, unknown>).clearTimeout = ((handle: unknown) => {
        if (created.has(handle)) {
          created.delete(handle);
          cleared.add(handle);
        }
        return realClearTimeout(handle as ReturnType<typeof setTimeout>);
      }) as unknown as typeof clearTimeout;

      applyTriggerAction(stateDir, { action: "add_timer", kind: "periodic", intervalSec: 60, prompt: "leak check", id: "t-leak" }, Date.now());
      const policy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, {
        rootDir: root,
        stateDir,
        now: () => Date.now(),
        onAdvisory: () => {},
      });
      // Real timer armed for the 60s periodic trigger.
      assert.ok(created.size >= 1, "engine arms a real timer for the persisted periodic trigger");

      // Add a watch and feed a matching frame so the 350ms debounce timer is also armed.
      policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["LEAK"], sources: ["assistant"], once: true, id: "w-leak" },
      });
      policy.onWorkerOutputFrame!({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "LEAK now",
        at: Date.now(),
      });
      assert.ok(created.size >= 2, "debounce timer armed as well");

      handle.dispose();
      assert.equal(created.size, 0, "dispose() must clear every armed real timer (zero leaks)");
      assert.ok(cleared.size >= 2);
    } finally {
      (globalThis as unknown as Record<string, unknown>).setTimeout = realSetTimeout;
      (globalThis as unknown as Record<string, unknown>).clearTimeout = realClearTimeout;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("PULSE-HOOKS: daemon context hook projects messages; tool_call soft-blocks agy-cli advisory_steer via IPC", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  const metaDir = join(root, "meta");
  const mock = await startMockIpc((req, res) => {
    const body = JSON.parse(req.body) as { action: string; payload: Record<string, unknown> };
    if (body.action !== "resolve_worker_meta") {
      respondJson(res, 404, { ok: false, error: "unexpected_action" });
      return;
    }
    const target = String(body.payload?.target ?? "");
    if (target === "agy-1") {
      respondJson(res, 200, {
        ok: true,
        result: { found: true, target, backend: "agy-cli", parent: "orch-main", status: "running_tool", lifecycle: "active" },
      });
      return;
    }
    if (target === "plain-1") {
      respondJson(res, 200, { ok: true, result: { found: true, target, backend: "pi-rpc", parent: "orch-main" } });
      return;
    }
    respondJson(res, 404, { ok: false, error: "not_found" });
  });

  try {
    // Seed pulse state before the context hook reads it (the hook snapshots with real Date.now()).
    const seedNow = Date.now();
    applyTriggerAction(stateDir, { action: "add_timer", kind: "periodic", intervalSec: 30, prompt: "hook timer", id: "t-hook" }, seedNow);
    applyMemoryPinAction(stateDir, { action: "pin", content: "hook pin content", label: "hook-pin", id: "p-hook" }, seedNow);
    appendPulseLedger(stateDir, "[2023-11-14T00:00:00.000Z] wake=timer:t-hook | tools=1 | note=hook ledger line", seedNow);

    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
    const pi = {
      registerTool: () => {},
      on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    };

    await withEnvAsync(
      {
        PI_DELEGATION_PROFILE: "daemon",
        PI_DELEGATION_ROLE: "worker", // daemon worker subprocess: tools + hooks only, no frontstage wiring
        PI_DELEGATION_SESSION_STATE_DIR: stateDir,
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
        PI_DELEGATION_IPC_URL: mock.url,
        PI_DELEGATION_IPC_TOKEN: "tok-hook",
      },
      async () => {
        resetDaemonTools();
        try {
          delegationModePolicyExtension(pi);
          const contextHandlers = handlers.get("context") ?? [];
          const toolCallHandlers = handlers.get("tool_call") ?? [];
          assert.equal(contextHandlers.length, 1, "daemon profile must register the context projection hook");
          assert.equal(toolCallHandlers.length, 1, "daemon profile must register the tool_call guard hook");

          // --- context hook: old settled history evaporates, working set + ledger mounted ---
          const messages = [
            { role: "user", content: "old prompt", timestamp: T - 50_000 },
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "old-call", name: "worker_history", arguments: {} }],
              timestamp: T - 49_000,
            },
            {
              role: "toolResult",
              toolCallId: "old-call",
              toolName: "worker_history",
              content: [{ type: "text", text: "OLD_HOOK_RESULT_EVAPORATE" }],
              isError: false,
              timestamp: T - 48_000,
            },
            { role: "user", content: "current pulse prompt", timestamp: T - 1_000 },
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "new-call", name: "task_status", arguments: {} }],
              timestamp: T - 900,
            },
            {
              role: "toolResult",
              toolCallId: "new-call",
              toolName: "task_status",
              content: [{ type: "text", text: "CURRENT_HOOK_RESULT_KEEP" }],
              isError: false,
              timestamp: T - 800,
            },
            { role: "user", content: "[Subtree Topology Status] generatedAt=1700600000000", timestamp: T - 700 },
          ];
          const contextResult = (await contextHandlers[0]!({ type: "context", messages }, {})) as {
            messages?: Array<Record<string, unknown>>;
          };
          assert.ok(contextResult && Array.isArray(contextResult.messages), "context hook returns projected messages");
          const projected = contextResult!.messages!;
          assert.equal(projected.length, 5, "header + current turn (user, call, result) + topology snapshot");
          const header = String(projected[0]!.content);
          assert.match(header, /^\[Daemon Working Set\]/);
          assert.match(header, /hook timer/);
          assert.match(header, /hook pin content/);
          assert.match(header, /\[Daemon Recent Pulse Ledger\]/);
          assert.match(header, /hook ledger line/);
          const serialized = JSON.stringify(projected);
          assert.equal(serialized.includes("OLD_HOOK_RESULT_EVAPORATE"), false, "old toolResult 100% evaporated");
          assert.equal(serialized.includes("old-call"), false);
          assert.equal(serialized.includes("CURRENT_HOOK_RESULT_KEEP"), true);
          assert.equal(serialized.includes("new-call"), true);
          assert.equal(projected[projected.length - 1]!.role, "user");
          assert.match(String(projected[projected.length - 1]!.content), /\[Subtree Topology Status\]/);

          // --- tool_call hook: agy-cli target -> soft block pointing to its parent orchestrator ---
          const blocked = (await toolCallHandlers[0]!(
            { toolName: "advisory_steer", input: { worker: "agy-1", message: "please verify the failing test" } },
            {},
          )) as { block?: boolean; reason?: string } | undefined;
          assert.ok(blocked && blocked.block === true, "direct advisory_steer to agy-cli must be soft-blocked");
          assert.match(blocked!.reason ?? "", /agy-cli/);
          assert.match(blocked!.reason ?? "", /orch-main/);
          assert.match(blocked!.reason ?? "", /advisory_steer worker="orch-main"/);
          const metaRequest = mock.requests.find((r) => r.body.includes("resolve_worker_meta"));
          assert.ok(metaRequest, "guard queries resolve_worker_meta over IPC");
          assert.equal(metaRequest!.url, "/ipc/policy-action");
          assert.equal(metaRequest!.headers.authorization, "Bearer tok-hook");
          assert.deepEqual(JSON.parse(metaRequest!.body), {
            action: "resolve_worker_meta",
            payload: { target: "agy-1" },
          });

          // Non-agy-cli target passes through untouched.
          const allowed = await toolCallHandlers[0]!(
            { toolName: "advisory_steer", input: { worker: "plain-1", message: "check status" } },
            {},
          );
          assert.equal(allowed, undefined);

          // Unknown target -> old-host 404 -> graceful skip (no block, no throw).
          const notFound = await toolCallHandlers[0]!(
            { toolName: "advisory_steer", input: { worker: "ghost", message: "check status" } },
            {},
          );
          assert.equal(notFound, undefined);

          // Non-advisory tools skip the agy-cli check entirely.
          const otherTool = await toolCallHandlers[0]!(
            { toolName: "task_status", input: { worker: "agy-1" } },
            {},
          );
          assert.equal(otherTool, undefined);
        } finally {
          resetDaemonTools();
        }
      },
    );

    // No IPC env: guard degrades gracefully (undefined) instead of throwing.
    await withEnvAsync(
      {
        PI_DELEGATION_PROFILE: "daemon",
        PI_DELEGATION_ROLE: "worker",
        PI_DELEGATION_SESSION_STATE_DIR: stateDir,
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
        PI_DELEGATION_IPC_URL: undefined,
        PI_DELEGATION_IPC_TOKEN: undefined,
      },
      async () => {
        const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
        const pi = {
          registerTool: () => {},
          on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        };
        resetDaemonTools();
        try {
          delegationModePolicyExtension(pi);
          const toolCall = (handlers.get("tool_call") ?? [])[0]!;
          const result = await toolCall(
            { toolName: "advisory_steer", input: { worker: "agy-1", message: "no ipc env" } },
            {},
          );
          assert.equal(result, undefined, "missing IPC env => graceful skip");
        } finally {
          resetDaemonTools();
        }
      },
    );
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-ENV: extraWorkerEnv injects PI_SELF_COMPACTION_DISABLED only for the daemon profile", () => {
  const root = tempRoot();
  try {
    const policy = buildTestPolicy({ profileDir: POLICY_DIR });
    assert.equal(typeof policy.extraWorkerEnv, "function");
    const daemonEnv = policy.extraWorkerEnv!({
      workerName: "daemon",
      profile: "daemon",
      persistentRoot: root,
      sessionGroupDir: join(root, "group"),
    }) as Record<string, string>;
    assert.equal(daemonEnv.PI_SELF_COMPACTION_DISABLED, "1");
    assert.equal(daemonEnv.PI_DELEGATION_SESSION_STATE_DIR, join(root, "group", "daemon-state"));
    assert.equal(daemonEnv.PI_DELEGATION_META_MEMORY_DIR, join(root, "daemon", "meta-memory"));

    const workerEnv = policy.extraWorkerEnv!({
      workerName: "w1",
      profile: "worker",
      persistentRoot: root,
      sessionGroupDir: join(root, "group"),
    }) as Record<string, string>;
    assert.equal("PI_SELF_COMPACTION_DISABLED" in workerEnv, false, "only daemon disables the self-compaction extension");

    const orchestratorEnv = policy.extraWorkerEnv!({
      workerName: "orch",
      profile: "orchestrator",
      persistentRoot: root,
      sessionGroupDir: join(root, "group"),
    }) as Record<string, string>;
    assert.equal("PI_SELF_COMPACTION_DISABLED" in orchestratorEnv, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-CONFIG: daemon profile keeps exactly 8 tools, allowPolicyAction and policy_action IPC", () => {
  const config = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8")) as {
    topology: { profiles: Record<string, { tools: string[]; allowPolicyAction?: boolean; allowedIpcActions?: string[] }> };
  };
  const daemon = config.topology.profiles.daemon!;
  assert.deepEqual(daemon.tools, [
    "task_status",
    "worker_history",
    "worker_model",
    "advisory_steer",
    "daemon_l0_control",
    "daemon_meta_memory",
    "daemon_triggers",
    "daemon_memory_pin",
  ]);
  assert.equal(daemon.tools.length, 8);
  assert.equal(daemon.tools.includes("compact_prepare"), false);
  assert.equal(daemon.tools.includes("compact_commit"), false);
  assert.equal(daemon.allowPolicyAction, true);
  assert.ok((daemon.allowedIpcActions ?? []).includes("policy_action"));
});

// ---------------------------------------------------------------------------
// Regression tests for the P1 / P2 review fixes
// ---------------------------------------------------------------------------

test("PULSE-P1-1: turn_settled defers the queue flush until a pending rotation settles", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: Array<{ message: string; target?: string }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    let rotateCalls = 0;
    let resolveRotation!: (value: { rotated: boolean; worker: string }) => void;
    const rotationPromise = new Promise<{ rotated: boolean; worker: string }>((resolve) => {
      resolveRotation = resolve;
    });
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      host: () => ({
        rotateWorkerSession: () => {
          rotateCalls += 1;
          return rotationPromise;
        },
      }),
      deliver: (message, target) => delivered.push({ message, target }),
      metrics: (event) => metrics.push(event),
    });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["P11_HIT"], sources: ["assistant"], once: true, id: "w-p11" },
    });
    engine.onWorkerOutputFrame({
      worker: "w1",
      profile: "worker",
      source: "assistant",
      text: "P11_HIT now",
      at: clock,
    });
    assert.equal(scheduler.pending().length, 1, "watch hit schedules the 350ms debounce");

    clock = T + 100;
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    assert.equal(rotateCalls, 1);
    assert.equal(delivered.length, 0, "queued wakeup must wait for the rotation to settle");
    assert.equal(engine.isDaemonBusy(), true, "rotationPending keeps the daemon busy");

    // A second turn_settled while the rotation is pending must not start a second rotation.
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock + 1 });
    assert.equal(rotateCalls, 1, "concurrent rotation attempt is deduped");

    // Firing the debounce while rotationPending must not flush the queue.
    clock = T + 500;
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 0, "debounce must not flush while rotationPending");

    resolveRotation({ rotated: true, worker: "daemon" });
    await wait(5);
    assert.equal(delivered.length, 1, "rotation finally() flushes the queued wakeup");
    assert.match(delivered[0]!.message, /id=w-p11/);
    const afterFlush = engine.getStatusSnapshot();
    assert.equal(afterFlush.inbox, 0, "queued wakeup was drained by the deferred flush");
    assert.equal(afterFlush.daemonInFlight, true, "the flushed wakeup marks the daemon in flight again");
    assert.ok(metrics.some((m) => m.type === "pulse_rotation_result" && m.rotated === true));
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-P1-2: deliver failures reset daemonInFlight and never deadlock the pulse loop", async () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const cases: Array<{ name: string; deliver: () => unknown }> = [
      {
        name: "sync-throw",
        deliver: () => {
          throw new Error("boom");
        },
      },
      { name: "return-false", deliver: () => false },
      { name: "resolve-false", deliver: () => Promise.resolve(false) },
      { name: "reject", deliver: () => Promise.reject(new Error("nope")) },
    ];
    for (const c of cases) {
      let clock = T;
      const scheduler = new FakeScheduler();
      const metrics: Array<Record<string, unknown>> = [];
      const engine = newEngine(stateDir, scheduler, {
        now: () => clock,
        deliver: c.deliver,
        metrics: (event) => metrics.push(event),
      });
      engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["FAILCASE"], sources: ["assistant"], once: true, id: `w-${c.name}` },
      });
      engine.onWorkerOutputFrame({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "FAILCASE hit",
        at: clock,
      });
      clock += DAEMON_PULSE_DEBOUNCE_MS;
      assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true, `${c.name}: debounce scheduled`);
      await wait(5);
      const status = engine.getStatusSnapshot();
      assert.equal(status.daemonInFlight, false, `${c.name}: daemonInFlight must reset`);
      assert.ok(metrics.some((m) => m.type === "pulse_wakeup_deliver_failed"), `${c.name}: failure metric`);
      engine.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-WIRE-P1-2: advisory sink failures reset daemonInFlight and record fallback metrics", async () => {
  await withCleanRegistryAsync(async () => {
    const root = tempRoot();
    try {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        deliverAdvisory: () => ({ ok: false, reason: "sink_unavailable" }),
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
        ],
      } as unknown as BridgeHost);
      const policy: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, { rootDir: root });
      policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["SINK_FAIL"], sources: ["assistant"], once: true, id: "w-sink" },
      });
      policy.onWorkerOutputFrame!({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "SINK_FAIL now",
        at: Date.now(),
      });
      await wait(450);
      const status = policy.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_pulse_status",
      }) as Record<string, unknown>;
      assert.equal(status.daemonInFlight, false, "semantic host failure must reset daemonInFlight");
      const metricsText = readFileSync(join(root, "state", "metrics.jsonl"), "utf8");
      assert.match(metricsText, /advisory_steer_fallback/);
      assert.match(metricsText, /pulse_wakeup_deliver_failed/);
      policy.dispose!();
      handle.dispose();

      // Variant: explicit onAdvisory returning false.
      const policy2: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle2 = wireDaemonRuntime(policy2, { rootDir: root, onAdvisory: () => false });
      policy2.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["SINK_FAIL_2"], sources: ["assistant"], once: true, id: "w-sink-2" },
      });
      policy2.onWorkerOutputFrame!({
        worker: "w1",
        profile: "worker",
        source: "assistant",
        text: "SINK_FAIL_2 now",
        at: Date.now(),
      });
      await wait(450);
      const status2 = policy2.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_pulse_status",
      }) as Record<string, unknown>;
      assert.equal(status2.daemonInFlight, false, "onAdvisory returning false must reset daemonInFlight");
      policy2.dispose!();
      handle2.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("PULSE-P1-3: regex validator rejects alternation/unbounded overlaps and accepts safe bounded nesting", () => {
  const rejected = [
    "(a|a)+",
    "(a|aa)+",
    "(\\w|\\d)+",
    "(.|.)+",
    "([a-z]|a)+",
    "(a|aa){2,10}",
    "(a+){3}",
    "(\\w{1,2})+",
    ".*.{0,}",
    "\\w+\\w{0,}",
    "[a-z]*[a-z]{0,}",
    "([a-z]+)[a-z]+",
    "(.*).*",
    "(a{10}){10}",
    // Round 2 P1: nested bracket layers must not hide alternation / trailing unbounded wildcards.
    "((a|a))+",
    "((a|aa))+",
    "(?:(\\w|\\d))+",
    "((.|.))+",
    "((a|aa)?)+",
    "((a|aa)){2,10}",
    "((?:[a-z]+))[a-z]+",
    "(([a-z]+))[a-z]+",
    "((.*)).*",
    "([a-z]+){1}[a-z]+",
    "([a-z]+)?[a-z]+",
  ];
  for (const pattern of rejected) {
    const result = validateWatchRegex(pattern);
    assert.equal(result.ok, false, `pattern ${pattern} must be rejected`);
    assert.match(result.reason ?? "", /^regex_/);
  }
  const allowed = [
    "(\\d{1,3}\\.){3}\\d{1,3}",
    "(?:[0-9]{2}:){2}[0-9]{2}",
    "(error|warn|fatal)",
    "fail(ed|ure)?",
    "(?:foo|bar)\\d+",
    "((?:foo|bar))\\d+",
  ];
  for (const pattern of allowed) {
    const result = validateWatchRegex(pattern);
    assert.equal(result.ok, true, `pattern ${pattern} must be accepted (${result.reason ?? "ok"})`);
  }
  const ipv4 = validateWatchRegex("(\\d{1,3}\\.){3}\\d{1,3}").regex!;
  assert.equal(ipv4.test("10.0.0.1"), true);
  const ts = validateWatchRegex("(?:[0-9]{2}:){2}[0-9]{2}").regex!;
  assert.equal(ts.test("12:34:56"), true);
});

test("PULSE-P1-4: one_shot longer than the default TTL keeps a 60s grace window and fires", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const res = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "one_shot", delaySec: 3600, prompt: "hourly ping", id: "t-long" },
      T,
    );
    assert.equal(res.ok, true);
    const timer = res.timer as Record<string, unknown>;
    assert.equal(timer.nextRunAt, T + 3_600_000);
    assert.equal(timer.expiresAt, T + 3_600_000 + 60_000, "one_shot grace window = nextRunAt + 60s");

    let clock = T;
    const scheduler = new FakeScheduler();
    const delivered: string[] = [];
    const engine = newEngine(stateDir, scheduler, {
      now: () => clock,
      deliver: (message) => delivered.push(message),
    });
    clock = T + 3_600_000;
    assert.equal(scheduler.fireDelay(3_600_000), true);
    clock += DAEMON_PULSE_DEBOUNCE_MS;
    assert.equal(scheduler.fireDelay(DAEMON_PULSE_DEBOUNCE_MS), true);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /id=t-long/);
    assert.equal(readTriggersFile(stateDir).timers.length, 0, "fired one_shot timer is removed");
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-P2-1: daemon_triggers schema exposes clear kinds and clear(timers) works via the tool", async () => {
  const root = tempRoot();
  try {
    const stateDir = join(root, "state");
    const registration = makeRegistration(root, { stateDir, now: () => T });
    const raw = daemonToolDefinitions(registration as never) as unknown as Array<{
      name: string;
      parameters?: { properties?: { kind?: { enum?: string[] } } };
    }>;
    const def = raw.find((entry) => entry.name === "daemon_triggers");
    assert.ok(def, "daemon_triggers must be defined");
    assert.deepEqual(def!.parameters?.properties?.kind?.enum, [
      "one_shot",
      "periodic",
      "all",
      "timers",
      "watches",
      "metric_watches",
    ]);

    await withEnvAsync({ PI_DELEGATION_IPC_URL: undefined, PI_DELEGATION_IPC_TOKEN: undefined }, async () => {
      const defs = getToolDefs(registration);
      assert.equal(
        (await defs.daemon_triggers!.execute("c1", { action: "add_timer", kind: "one_shot", delaySec: 10, prompt: "t" }))
          .details.ok,
        true,
      );
      assert.equal(
        (await defs.daemon_triggers!.execute("c2", { action: "add_watch", keywords: ["K"] })).details.ok,
        true,
      );
      const cleared = await defs.daemon_triggers!.execute("c3", { action: "clear", kind: "timers" });
      assert.equal(cleared.details.ok, true);
      assert.equal(cleared.details.degraded, true);
      assert.equal(readTriggersFile(stateDir).timers.length, 0);
      assert.equal(readTriggersFile(stateDir).watches.length, 1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-P2-7: refreshPolicyWithOverrides re-wires the pulse engine and disposes the old handle", async () => {
  await withCleanRegistryAsync(async () => {
    const root = tempRoot();
    try {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        deliverAdvisory: () => ({ ok: true }),
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
        ],
      } as unknown as BridgeHost);
      const policy: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, {
        rootDir: root,
        now: () => Date.now(),
        onAdvisory: (message: string, target?: string) => deliveredForRefresh.push({ message, target }),
      });
      registry.registerPolicy(policy);
      const oldEngine = handle.getPulseEngine();
      assert.ok(oldEngine, "wired policy must own a pulse engine");

      const refreshed = refreshPolicyWithOverrides([]);
      assert.equal(typeof refreshed.onBridgeEvent, "function");
      assert.equal(typeof refreshed.hasActiveOutputWatchers, "function");
      assert.equal(typeof refreshed.onWorkerOutputFrame, "function");
      assert.equal(typeof refreshed.onPolicyAction, "function");
      assert.equal(typeof refreshed.dispose, "function");
      assert.equal(oldEngine!.isDisposed(), true, "previous handle must be disposed on refresh");
      assert.equal(registry.getLatestPolicy(), refreshed);

      const added = refreshed.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: { action: "add_watch", keywords: ["AFTER_REFRESH"], sources: ["assistant"], once: true, id: "w-after" },
      }) as Record<string, unknown>;
      assert.equal(added.ok, true);
      assert.equal(refreshed.hasActiveOutputWatchers!(), true);
      refreshed.dispose!();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const deliveredForRefresh: Array<{ message: string; target?: string }> = [];

test("PULSE-P2-7B: refreshPolicyWithOverrides keeps the stateDir switched by switchSession", async () => {
  await withCleanRegistryAsync(async () => {
    const root = tempRoot();
    try {
      const registry = getOrCreateBridgeSpiRegistry();
      registry.registerBridgeHost({
        mountPolicy: () => {},
        dispose: () => {},
        deliverAdvisory: () => ({ ok: true }),
        listWorkers: () => [
          { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
        ],
      } as unknown as BridgeHost);
      const startupStateDir = join(root, "daemon", "state");
      const switchedGroupDir = join(root, "sessions", "group-b");
      const switchedStateDir = join(switchedGroupDir, "daemon-state");
      const policy: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      const handle = wireDaemonRuntime(policy, {
        rootDir: root,
        stateDir: startupStateDir,
        now: () => Date.now(),
        onAdvisory: () => {},
      });
      registry.registerPolicy(policy);
      assert.equal(handle.getStateDir(), startupStateDir, "wiring starts at the configured stateDir");

      handle.switchSession({
        reason: "session_start",
        rootSessionId: "root-b",
        persistentRoot: root,
        sessionGroupDir: switchedGroupDir,
      });
      assert.equal(handle.getStateDir(), switchedStateDir, "switchSession moves the active stateDir");
      const oldEngine = handle.getPulseEngine();
      assert.ok(oldEngine, "switched handle owns a pulse engine");

      const refreshed = refreshPolicyWithOverrides([]);
      assert.equal(oldEngine!.isDisposed(), true, "the switched handle is disposed on refresh");
      const added = refreshed.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: {
          action: "add_watch",
          keywords: ["NEW_DIR"],
          sources: ["assistant"],
          once: true,
          id: "w-newdir",
        },
      }) as Record<string, unknown>;
      assert.equal(added.ok, true);
      assert.equal(
        existsSync(join(switchedStateDir, "triggers.json")),
        true,
        "the refreshed engine persists into the switched session group dir",
      );
      assert.equal(
        existsSync(join(startupStateDir, "triggers.json")),
        false,
        "the refreshed engine must not fall back to the startup stateDir",
      );
      const status = refreshed.onPolicyAction!({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_pulse_status",
      }) as { watches?: unknown[] };
      assert.equal(status.watches?.length, 1);
      refreshed.dispose!();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("PULSE-P2-8: onWorkerOutputFrame merges hit updates into the freshest triggers.json", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    let clock = T;
    const engine = newEngine(stateDir, scheduler, { now: () => clock });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["OLD_HIT"], sources: ["assistant"], id: "w-old" },
    });
    assert.equal(engine.hasActiveOutputWatchers(), true);

    // Another writer adds a watch + timer within the 1000ms sync throttle window.
    const addedWatch = applyTriggerAction(
      stateDir,
      { action: "add_watch", keywords: ["NEW_HIT"], sources: ["assistant"], id: "w-new" },
      clock,
    );
    const addedTimer = applyTriggerAction(
      stateDir,
      { action: "add_timer", kind: "one_shot", delaySec: 30, prompt: "new timer", id: "t-new" },
      clock,
    );
    assert.equal(addedWatch.ok, true);
    assert.equal(addedTimer.ok, true);

    // Engine memory is still throttled to the old snapshot; a hit on w-old must merge, not clobber.
    engine.onWorkerOutputFrame({
      worker: "w1",
      profile: "worker",
      source: "assistant",
      text: "OLD_HIT here",
      at: clock,
    });
    const file = readTriggersFile(stateDir);
    assert.equal(file.watches.length, 2);
    assert.equal(file.watches.find((w) => w.id === "w-old")!.hits, 1);
    assert.ok(file.watches.find((w) => w.id === "w-new"), "watch added within the throttle window must survive");
    assert.equal(file.timers.length, 1);
    assert.equal(file.timers[0]!.id, "t-new", "timer added within the throttle window must survive");
    assert.ok(
      scheduler.pending().some((t) => t.delayMs === 30_000),
      "newly discovered disk timer must be armed",
    );
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-P2-8B: a watch deleted from disk inside the 1000ms sync window is never resurrected", () => {
  const root = tempRoot();
  const stateDir = join(root, "state");
  try {
    const scheduler = new FakeScheduler();
    let clock = T;
    const engine = newEngine(stateDir, scheduler, { now: () => clock });
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["KILL_ME"], sources: ["assistant"], id: "w-del" },
    });
    assert.equal(readTriggersFile(stateDir).watches.length, 1);

    // Another writer (e.g. `daemon_triggers remove`) deletes the watch from disk inside the
    // 1000ms sync throttle window; this engine's memory still holds the stale copy.
    const removed = applyTriggerAction(stateDir, { action: "remove", id: "w-del" }, clock);
    assert.equal(removed.ok, true);
    assert.equal(readTriggersFile(stateDir).watches.length, 0);

    engine.onWorkerOutputFrame({
      worker: "w1",
      profile: "worker",
      source: "assistant",
      text: "KILL_ME arrives on a stale frame",
      at: clock,
    });
    const file = readTriggersFile(stateDir);
    assert.equal(file.watches.length, 0, "the deleted watch must not be resurrected in triggers.json");
    assert.equal(
      engine.getStatusSnapshot().watches.length,
      0,
      "engine memory follows the merged disk state",
    );
    engine.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PULSE-P2-9: topology snapshot detection is a strict trimmed prefix match", () => {
  const snapshot: DaemonPulseSnapshot = { timers: [], watches: [], pins: [], ledger: [], generatedAt: T };
  const messages = [
    { role: "user", content: "old pulse wake" },
    { role: "assistant", content: [{ type: "text", text: "old answer" }] },
    { role: "user", content: "please review the [Subtree Topology Status] doc" },
    { role: "assistant", content: [{ type: "text", text: "current answer" }] },
    { role: "user", content: "  [Subtree Topology Status]\n- w1 idle" },
  ];
  const projected = projectDaemonPulseContext(messages, snapshot, T);
  assert.equal(projected.length, 4, "header + the mid-text user message, its answer and the topology tail");
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("old pulse wake"), false, "settled messages before the real pulse start evaporate");
  assert.equal(serialized.includes("please review the [Subtree Topology Status] doc"), true);
});

test("PULSE-P2-10: formatDaemonWorkingSetBlock renders full pin content (no 400-char clipping)", () => {
  const content = `PIN_START_${"a".repeat(520)}_PIN_TAIL`;
  const snapshot: DaemonPulseSnapshot = {
    timers: [],
    watches: [],
    ledger: [],
    generatedAt: T,
    pins: [{ id: "p-big", content, label: "big", createdAt: T, updatedAt: T, expiresAt: T + 7_200_000 }],
  };
  const working = formatDaemonWorkingSetBlock(snapshot);
  assert.ok(working.includes(content), "full pin content must be rendered");
  assert.equal(working.includes("…"), false, "no silent truncation marker");
});
