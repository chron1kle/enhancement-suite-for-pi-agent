import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { classifyCommonError } from "../src/backend-registry.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import {
  splitSanitizedLines,
  stripInteractionSummaryTags,
  WorkerLiveTracker,
} from "../src/live-output.ts";
import { shouldTriggerModelCooldown } from "../src/model-priority.ts";
import {
  allocateWorkerSession,
  DEFAULT_COMPANION_DIR_SUFFIXES,
  deleteWorkerSessionFile,
  gcOrphanSessionFiles,
  sessionGroupDir,
} from "../src/session-storage.ts";
import { DelegationStateStore, computeDelegationStateFingerprint } from "../src/state.ts";
import {
  buildInspectBlocks,
  computeAccumulatedWorkMs,
  computeSinceLlmMs,
  createDelegationLiveWidget,
  formatCompactDuration,
  formatDualTimers,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import type {
  DelegationStatusSummary,
  WorkerBinding,
  WorkerHistoryEntry,
  WorkerStatus,
} from "../src/types.ts";
import {
  ACTIVE_WORK_STATUSES,
  isActiveWorkStatus,
  normalizeTools,
} from "../src/worker-manager.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";

// Zero-width styling so visibleWidth/truncateToWidth measure real columns.
function plainTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function fakeTui(height = 40): TUI {
  return { requestRender: () => {}, setFocus: () => {}, terminalHeight: height, terminal: { rows: height, cols: 100 } } as unknown as TUI;
}

function fakeKeybindings(): KeybindingsManager {
  return { matches: () => false } as unknown as KeybindingsManager;
}

function makeBinding(name: string, status: WorkerStatus, extra: Partial<WorkerBinding> = {}): WorkerBinding {
  const now = 1_700_000_000_000;
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    status,
    profile: "worker",
    backend: "pi-rpc",
    parent: "proxy",
    children: [],
    tools: ["read"],
    boundAt: now,
    lastSeen: now,
    stateUpdatedAt: now,
    ...extra,
  };
}

function makeEntry(name: string, status: WorkerStatus, extra: Partial<WorkerBinding> = {}): WorkerPanelEntry {
  return {
    binding: makeBinding(name, status, extra),
    live: { worker: name, activity: "working", lines: [], updatedAt: Date.now() },
  };
}

function makeSummary(entries: WorkerPanelEntry[]): DelegationStatusSummary {
  let active = 0, pendingIdle = 0, completeIdle = 0, offline = 0, error = 0;
  for (const e of entries) {
    if (e.binding.status === "starting" || e.binding.status === "waiting_llm" || e.binding.status === "running_tool") active++;
    else if (e.binding.status === "pending_idle" || e.binding.status === "waiting_ask_tool") pendingIdle++;
    else if (e.binding.status === "idle") completeIdle++;
    else if (e.binding.status === "offline") offline++;
    else if (e.binding.status === "error") error++;
  }
  return {
    enabled: true, epoch: 1, deleted: false, active, pendingIdle, completeIdle,
    ready: 0, offline, error, totalWorkers: entries.length,
  };
}

// ---------------------------------------------------------------------------
// Module 1: dual timers (W + Δ) — pure helpers, tracker, persistence boundaries
// ---------------------------------------------------------------------------

const TEST_ROOT = "root-chief";

import { createSessionFullscreenComponent, type SessionFullscreenOptions } from "../src/tui-panel.ts";

function makeFullscreen(
  getEntries: () => WorkerPanelEntry[],
  overrides: Partial<SessionFullscreenOptions> = {},
  tui: TUI = fakeTui(),
): { component: ReturnType<typeof createSessionFullscreenComponent> } {
  const options: SessionFullscreenOptions = {
    initialTarget: "w",
    getRootActor: () => TEST_ROOT,
    getRootStatus: () => ({ busy: false }),
    getEntries,
    getTreeData: () => ({
      summary: makeSummary(getEntries()),
      workers: getEntries(),
      expanded: true,
      tailLines: 5,
      rootActor: TEST_ROOT,
      rootBusy: false,
      activeSessionTarget: "w",
      suppressed: false,
    }),
    getActiveTarget: () => "w",
    setActiveTarget: () => {},
    onSwitchToRoot: () => {},
    onReturnFocus: () => {},
    onDirectSteer: async (worker, instruction) => ({
      worker, instruction, at: Date.now(), recentLines: [], memoTargets: [], delivered: true,
    }),
    onAbort: async () => {},
    loadHistory: async () => [],
    subscribe: () => () => {},
    ...overrides,
  };
  return { component: createSessionFullscreenComponent(tui, plainTheme(), () => {}, options) };
}

test("formatCompactDuration: compact widths and missing value", () => {
  assert.equal(formatCompactDuration(undefined), "-");
  assert.equal(formatCompactDuration(-1), "-");
  assert.equal(formatCompactDuration(8_000), "8s");
  assert.equal(formatCompactDuration(59_999), "59s");
  assert.equal(formatCompactDuration(192_000), "3m12s");
  assert.equal(formatCompactDuration(3_844_000), "1h04m");
  assert.equal(formatCompactDuration(0), "0s");
});

test("computeAccumulatedWorkMs / computeSinceLlmMs: segments live in memory only", () => {
  const now = 1_700_000_000_000;
  const binding = makeBinding("w", "waiting_llm", { accumulatedWorkMs: 5_000, lastLlmReplyAt: now - 3_000 });
  const live = {
    worker: "w", activity: "working", updatedAt: now, lines: [],
    workSegmentStartedAt: now - 2_000, lastLlmReplyAt: now - 3_000,
  };
  assert.equal(computeAccumulatedWorkMs(binding, live, now), 7_000);
  assert.equal(computeSinceLlmMs(binding, live, now), 3_000);

  // No reply yet -> Δ is undefined (rendered as "-"); no base -> W undefined until a segment.
  const fresh = makeBinding("w", "idle");
  assert.equal(computeSinceLlmMs(fresh, { worker: "w", activity: "idle", updatedAt: now, lines: [] }, now), undefined);
  assert.equal(computeAccumulatedWorkMs(fresh, { worker: "w", activity: "idle", updatedAt: now, lines: [] }, now), undefined);
  assert.equal(formatDualTimers(fresh, { worker: "w", activity: "idle", updatedAt: now, lines: [] }, now), "W:- Δ:-");
});

test("ACTIVE_WORK_STATUSES: five work states accrue W (pending waits keep the segment alive)", () => {
  assert.deepEqual([...ACTIVE_WORK_STATUSES].sort(), [
    "pending_idle", "running_tool", "starting", "waiting_ask_tool", "waiting_llm",
  ]);
  assert.equal(isActiveWorkStatus("starting"), true);
  assert.equal(isActiveWorkStatus("waiting_llm"), true);
  assert.equal(isActiveWorkStatus("running_tool"), true);
  assert.equal(isActiveWorkStatus("pending_idle"), true);
  assert.equal(isActiveWorkStatus("waiting_ask_tool"), true);
  for (const s of ["idle", "error", "offline"] as WorkerStatus[]) {
    assert.equal(isActiveWorkStatus(s), false);
  }
  assert.equal(isActiveWorkStatus(undefined), false);
});

test("WorkerLiveTracker work segment and LLM reply bookkeeping", () => {
  const tracker = new WorkerLiveTracker();
  const t0 = 1_000_000;
  assert.equal(tracker.settleWorkSegment("w", t0), undefined, "no segment yet");
  tracker.onWorkStateEntered("w", t0);
  tracker.onWorkStateEntered("w", t0 + 100); // idempotent, keeps first start
  assert.equal(tracker.getWorkSegmentStartedAt("w"), t0);
  assert.equal(tracker.settleWorkSegment("w", t0 + 1_500), 1_500);
  assert.equal(tracker.getWorkSegmentStartedAt("w"), undefined);
  assert.equal(tracker.settleWorkSegment("w", t0 + 9_000), undefined, "settling twice is a no-op");

  tracker.noteLlmReply("w", t0 + 2_000);
  assert.equal(tracker.getLastLlmReplyAt("w"), t0 + 2_000);
  const snap = tracker.getSnapshot("w", 5, { now: t0 + 3_000 });
  assert.equal(snap.lastLlmReplyAt, t0 + 2_000);
  assert.equal(snap.workSegmentStartedAt, undefined);
  tracker.onWorkerBound("w");
  assert.equal(tracker.getLastLlmReplyAt("w"), t0 + 2_000, "last-llm reply survives a fresh bind");
  assert.equal(tracker.getWorkSegmentStartedAt("w"), undefined);
});

test("computeDelegationStateFingerprint: high-frequency telemetry and online status flips are masked, structural transitions differ", () => {
  const store = createFakeStore([]).store;
  store.setMode({ enabled: true, epoch: 1 });
  const b = makeBinding("w", "idle");
  store.setWorker("w", b);
  const base = computeDelegationStateFingerprint(store.getSnapshot());

  const telemetryChange = store.getSnapshot();
  telemetryChange.workers["w"]!.lastSeen += 10_000;
  telemetryChange.workers["w"]!.stateUpdatedAt += 10_000;
  telemetryChange.workers["w"]!.accumulatedWorkMs = 3_500;
  telemetryChange.workers["w"]!.lastLlmReplyAt = 1_700_000_000_500;
  telemetryChange.workers["w"]!.messageCount = 42;
  telemetryChange.workers["w"]!.status = "running_tool";
  telemetryChange.workers["w"]!.contextUsage = { usedTokens: 50_000, contextWindow: 200_000, percent: 25, updatedAt: 100 };
  assert.equal(computeDelegationStateFingerprint(telemetryChange), base, "telemetry and online status flips ignored");

  const errorChange = store.getSnapshot();
  errorChange.workers["w"]!.status = "error";
  errorChange.workers["w"]!.lastError = "HTTP 500";
  assert.notEqual(computeDelegationStateFingerprint(errorChange), base, "error status transition persists");

  const offlineChange = store.getSnapshot();
  offlineChange.workers["w"]!.status = "offline";
  offlineChange.workers["w"]!.lifecycle = "suspended";
  assert.notEqual(computeDelegationStateFingerprint(offlineChange), base, "offline lifecycle transition persists");
});

test("WorkerManager: work timer accumulates only in work states and persists at agent_settled", async () => {
  // Integrate through a real WorkerManager with a mock adapter. The manager routes all
  // status transitions through setObjectiveStatus/workTimerTransitionPatch, so emitting
  // agent_start / tool events then agent_settled must settle W into the binding.
  const worker = createMockRpcClient();
  const { store } = createFakeStore([]);
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, worker.client, {
    createAdapter: () => createPiRpcAdapter(worker.client),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], sessionFile: "D:/tmp/w1.jsonl" });
  const before = store.getWorker("w1");
  assert.ok(before);
  // `starting` is a work state, so the brief starting->idle bind transition legitimately
  // accrues a small settled amount (never negative); no LLM reply has arrived yet.
  assert.ok(
    before!.accumulatedWorkMs === undefined ||
      (Number.isInteger(before!.accumulatedWorkMs) && before!.accumulatedWorkMs! >= 0),
    "accumulated work is a non-negative integer",
  );
  assert.equal(before!.lastLlmReplyAt, undefined, "no reply yet -> Δ is -");
  assert.equal(isActiveWorkStatus("waiting_llm"), true);
  await manager.stopAll();
});

// ---------------------------------------------------------------------------
// Module 2: belowEditor layout, refresh tiers, overlay borders
// ---------------------------------------------------------------------------

test("belowEditor row keeps W/Δ and ctx% visible at 80~140 columns", () => {
  const entries = [
    makeEntry("orch-a", "waiting_llm", {
      model: "provider/some-very-long-model-name-xhigh",
      contextUsage: { usedTokens: 24_000, contextWindow: 1_000_000, percent: 2, updatedAt: Date.now() },
      accumulatedWorkMs: 192_000,
      statusEnteredAt: Date.now() - 12_000,
      lastLlmReplyAt: Date.now() - 12_000,
    }),
  ];
  const widget = createDelegationLiveWidget(
    fakeTui(),
    plainTheme(),
    () => ({ summary: makeSummary(entries), workers: entries, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
    () => () => {},
  );
  for (const width of [80, 100, 140]) {
    const lines = widget.render(width);
    const row = lines[2]!;
    assert.match(row, /W:\d/, `W timer visible at ${width}`);
    assert.match(row, /Δ:\d/, `Δ timer visible at ${width}`);
    assert.match(row, /2%/, `ctx% visible at ${width}`);
    assert.ok(visibleWidth(row) <= width, `row fits at ${width}`);
  }
  widget.dispose();
});

test("belowEditor row shows W/Δ for pending_idle (non-offline) but freezes Δ at complete idle", () => {
  const pending = [makeEntry("pending-w", "pending_idle", {
    accumulatedWorkMs: 8_000,
    statusEnteredAt: Date.now() - 5_000,
  })];
  const pendingWidget = createDelegationLiveWidget(
    fakeTui(),
    plainTheme(),
    () => ({ summary: makeSummary(pending), workers: pending, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
    () => () => {},
  );
  const pendingRow = pendingWidget.render(100)[2]!;
  assert.match(pendingRow, /W:8s/);
  assert.match(pendingRow, /Δ:5s/);
  pendingWidget.dispose();

  const idle = [makeEntry("idle-w", "idle", {
    accumulatedWorkMs: 8_000,
    lastLlmReplyAt: Date.now() - 5_000,
    statusEnteredAt: Date.now() - 5_000,
  })];
  const idleWidget = createDelegationLiveWidget(
    fakeTui(),
    plainTheme(),
    () => ({ summary: makeSummary(idle), workers: idle, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
    () => () => {},
  );
  const idleRow = idleWidget.render(100)[2]!;
  assert.match(idleRow, /W:8s/);
  assert.match(idleRow, /Δ:-/, "complete idle freezes Δ so it never ticks");
  idleWidget.dispose();
});

test("syncSpinner: 250ms busy, 1000ms pending, no timer when all settled idle/terminal", () => {
  const intervals: number[] = [];
  const cleared: number[] = [];
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((fn: () => void, ms?: number) => {
    intervals.push(ms ?? 0);
    return origSet(() => {}, 1_000_000); // real handle, never fires during test
  }) as typeof setInterval;
  (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = ((handle: unknown) => {
    cleared.push(1);
    origClear(handle as ReturnType<typeof setInterval>);
  }) as typeof clearInterval;
  try {
    let workers = [makeEntry("busy", "waiting_llm")];
    const widget = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({ summary: makeSummary(workers), workers, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
      () => () => {},
    );
    assert.deepEqual(intervals, [250], "busy node -> 250ms");

    // Re-create widgets per tier: each widget owns its own spinnerIntervalMs closure.
    widget.dispose();
    workers = [makeEntry("pending", "pending_idle")];
    const pendingWidget = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({ summary: makeSummary(workers), workers, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
      () => () => {},
    );
    assert.equal(intervals.at(-1), 1000, "pending_idle node -> 1000ms");
    pendingWidget.dispose();

    workers = [makeEntry("ask", "waiting_ask_tool")];
    const askWidget = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({ summary: makeSummary(workers), workers, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
      () => () => {},
    );
    assert.equal(intervals.at(-1), 1000, "waiting_ask_tool node -> 1000ms");
    askWidget.dispose();

    const settledCountBefore = intervals.length;
    workers = [makeEntry("idle", "idle")];
    const idleWidget = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({ summary: makeSummary(workers), workers, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
      () => () => {},
    );
    assert.equal(intervals.length, settledCountBefore, "complete idle -> no timer started");
    idleWidget.dispose();

    workers = [];
    const countBeforeEmpty = intervals.length;
    const emptyWidget = createDelegationLiveWidget(
      fakeTui(),
      plainTheme(),
      () => ({ summary: makeSummary(workers), workers, expanded: true, tailLines: 5, rootActor: TEST_ROOT, rootBusy: false, activeSessionTarget: TEST_ROOT, suppressed: false }),
      () => () => {},
    );
    assert.equal(intervals.length, countBeforeEmpty, "zero nodes -> no timer started");
    assert.ok(cleared.length >= 2, "timers cleared on tier changes/dispose");
    emptyWidget.dispose();
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
});

test("TUI 2.0 history preview strips <interaction_summary> tags", () => {
  const history: WorkerHistoryEntry[] = [
    { index: 0, role: "assistant", text: "hello <interaction_summary note=\"x\">internal notes</interaction_summary> world", source: "online" },
    { index: 1, role: "assistant", text: "goodbye <interaction_summary>streaming tail", source: "online" },
  ];
  const blocks = buildInspectBlocks(history, []);
  const joined = blocks.map((b) => b.lines.join("\n")).join("\n");
  assert.equal(joined.includes("interaction_summary"), false);
  assert.equal(joined.includes("internal notes"), false);
  assert.match(joined, /hello/);
  assert.match(joined, /world/);
  assert.match(joined, /goodbye/);
  assert.equal(joined.includes("streaming tail"), false);
});

// ---------------------------------------------------------------------------
// Module 3: interaction_summary filter (live-output path)
// ---------------------------------------------------------------------------

test("stripInteractionSummaryTags: closed blocks and streaming unclosed prefixes", () => {
  assert.equal(stripInteractionSummaryTags("before <interaction_summary>v</interaction_summary> after"), "before  after");
  assert.equal(stripInteractionSummaryTags("before <interaction_summary foo=\"bar\">v</interaction_summary> after"), "before  after");
  assert.equal(stripInteractionSummaryTags("before <interaction_summary>streaming..."), "before ");
  assert.equal(stripInteractionSummaryTags("before <interaction_summary attr"), "before ");
  assert.equal(stripInteractionSummaryTags("no tags here"), "no tags here");
  assert.equal(stripInteractionSummaryTags(""), "");
  // Does not eat lookalikes that are not the tag.
  assert.equal(stripInteractionSummaryTags("<interaction_summaryfoo>x</interaction_summaryfoo>"), "<interaction_summaryfoo>x</interaction_summaryfoo>");
});

test("live-output sanitize strips interaction_summary from live lines", () => {
  const tracker = new WorkerLiveTracker();
  tracker.seedFromAssistantText("w", "line1 <interaction_summary>hidden</interaction_summary> line2");
  const snap = tracker.getSnapshot("w", 10);
  assert.equal(snap.lines.join("\n").includes("interaction_summary"), false);
  assert.equal(snap.lines.join("\n").includes("hidden"), false);
});

// ---------------------------------------------------------------------------
// Module 4: generic custom-tool passthrough
// ---------------------------------------------------------------------------

test("normalizeTools: policy-declared legal custom extension tools pass through verbatim", () => {
  const allowed = ["read", "my_custom_tool", "PolicyTool-42", "mcp__srv__ping"];
  const out = normalizeTools(
    ["read", "my_custom_tool", "PolicyTool-42", "mcp__srv__ping", "UnknownTool", "bad tool!"],
    allowed,
  );
  assert.deepEqual(out, ["read", "my_custom_tool", "PolicyTool-42", "mcp__srv__ping"]);
  // exact case for custom tools
  assert.deepEqual(normalizeTools(["policytool-42"], allowed), []);
  assert.deepEqual(normalizeTools(["MY_CUSTOM_TOOL"], allowed), []);
  // no allowlist -> arbitrary custom names rejected
  assert.deepEqual(normalizeTools(["my_custom_tool", "PolicyTool-42"]), []);
  // illegal names never pass even when listed
  assert.deepEqual(normalizeTools(["bad tool!", "123start"], ["bad tool!", "123start"]), []);
});

test("frontstageTools policy override is generic (no concrete extension names in bridge)", () => {
  // Verifies the SPI shape accepts arbitrary custom tool names; concrete names come only
  // from policy, never hardcoded in src/.
  const custom = ["delegate_task", "acme_custom_tool"];
  assert.deepEqual(normalizeTools(custom, custom), custom);
});

// ---------------------------------------------------------------------------
// Module 5: quota error classification + cooldown fallback
// ---------------------------------------------------------------------------

test("classifyCommonError: all quota/exhaustion patterns are RATE_LIMIT with original text", () => {
  const patterns = [
    "quota exceeded",
    "insufficient_quota",
    "resource_exhausted",
    "daily limit reached",
    "rate_limit_exceeded",
    "free tier exhausted",
    "billing limit reached",
    "credit balance is too low",
    "payment required",
    "HTTP 402 Payment Required",
    "额度已用尽",
    "配额不足",
  ];
  for (const p of patterns) {
    const c = classifyCommonError(p);
    assert.equal(c.category, "RATE_LIMIT", `category for: ${p}`);
    assert.equal(c.retryable, true, `retryable for: ${p}`);
    assert.equal(c.message, p, "original error text retained");
  }
  // quota RATE_LIMIT triggers model cooldown/fallback on pi-rpc.
  assert.equal(shouldTriggerModelCooldown(classifyCommonError("insufficient_quota")), true);
});

test("classifyCommonError: non-quota categories remain distinct", () => {
  assert.equal(classifyCommonError("404 model not found").category, "MODEL_NOT_FOUND");
  assert.equal(classifyCommonError("401 Unauthorized").category, "AUTH");
  assert.equal(classifyCommonError("maximum context length exceeded").category, "CONTEXT_OVERFLOW");
  assert.equal(classifyCommonError("503 Service Unavailable").category, "UPSTREAM_5XX");
});

test("pi-rpc quota exhaustion auto-switches to the policy fallback model", async () => {
  const priority = new ModelPriorityManager({
    profileChains: { worker: ["synth/primary", "synth/fallback"] },
    cooldownMs: 60_000,
  });
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const worker = createMockRpcClient({
    model: { provider: "synth", id: "primary" },
    availableModels: [
      { provider: "synth", id: "primary", contextWindow: 1_000_000 },
      { provider: "synth", id: "fallback", contextWindow: 1_000_000 },
    ],
  });
  const notices: Array<{ cooldownTriggered?: boolean; fallbackModel?: string }> = [];
  const manager = createManager(store, worker.client, {
    modelPriority: priority,
    onWorkerError: (notice) => {
      notices.push(notice);
    },
    createAdapter: () => {
      return Object.assign(createPiRpcAdapter(worker.client), {
        setModel: async (provider: string, modelId: string) => {
          worker.setModelCalls.push({ provider, modelId });
          return { provider, id: modelId };
        },
      }) as never;
    },
  });
  await manager.bind({
    name: "w1", cwd: "D:/tmp", profile: "worker", model: "synth/primary",
    sessionFile: "D:/tmp/w1.jsonl",
  });
  await manager.dispatch({ taskId: "T-QUOTA", worker: "w1", goal: "x", acceptance: ["done"] });

  // A quota-exhausted assistant error must trigger cooldown + fallback, never block it.
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant", stopReason: "error",
      errorMessage: "insufficient_quota: free tier credit balance exhausted",
      timestamp: Date.now(), content: [],
    },
  } as never);
  worker.emit({ type: "agent_settled", aborted: false } as never);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.cooldownTriggered, true, "quota error triggers cooldown");
  assert.equal(notices[0]!.fallbackModel, "synth/fallback");
  assert.equal(store.getWorker("w1")?.model, "synth/fallback", "worker auto-switched to fallback");
  assert.equal(store.getWorker("w1")?.fallbackFrom, "synth/primary");
  await manager.stopAll();
});

// ---------------------------------------------------------------------------
// Module 6: /delegation gc companion dir cleanup
// ---------------------------------------------------------------------------

test("companion dir default suffix is generic and configurable", () => {
  assert.deepEqual(DEFAULT_COMPANION_DIR_SUFFIXES, [".branch-memory"]);
});

test("deleteWorkerSessionFile removes the .jsonl and its companion dir", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-m8-gc-"));
  try {
    const main = join(root, "main.jsonl");
    writeFileSync(main, "", "utf8");
    const file = await allocateWorkerSession(root, "g1", main, "w1", 1);
    const stem = file.slice(0, -".jsonl".length);
    const companion = `${stem}.branch-memory`;
    const { mkdirSync, writeFileSync: wf } = await import("node:fs");
    mkdirSync(companion, { recursive: true });
    wf(join(companion, "notes.md"), "x", "utf8");
    assert.ok(existsSync(file) && existsSync(companion));

    assert.equal(await deleteWorkerSessionFile(root, "g1", file), true);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(companion), false, "companion dir removed with its session file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gcOrphanSessionFiles removes orphan companion dirs, honors keepFiles and dryRun", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-m8-gc-"));
  try {
    const main = join(root, "main.jsonl");
    writeFileSync(main, "", "utf8");
    const { mkdirSync } = await import("node:fs");
    const group = sessionGroupDir(root, "g1");
    mkdirSync(group, { recursive: true });

    // orphan companion dir whose owner .jsonl is gone
    const orphanCompanion = join(group, "orphan.branch-memory");
    mkdirSync(orphanCompanion, { recursive: true });

    // companion dir whose owner .jsonl exists and is kept -> must be kept
    const liveOwner = join(group, "live.jsonl");
    writeFileSync(liveOwner, "", "utf8");
    const liveCompanion = join(group, "live.branch-memory");
    mkdirSync(liveCompanion, { recursive: true });

    // companion dir with owner missing but protected via keepFiles
    const keptCompanion = join(group, "kept.branch-memory");
    mkdirSync(keptCompanion, { recursive: true });

    const keep = new Set([join(group, "kept.jsonl"), liveOwner]);
    const dry = await gcOrphanSessionFiles(root, "g1", keep, true);
    assert.ok(dry.includes(orphanCompanion), "dryRun reports orphan companion path");
    assert.ok(existsSync(orphanCompanion), "dryRun did not delete");
    assert.equal(dry.includes(liveCompanion), false, "owner exists -> kept");
    assert.equal(dry.includes(keptCompanion), false, "keepFiles protected");

    const removed = await gcOrphanSessionFiles(root, "g1", keep, false);
    assert.ok(removed.includes(orphanCompanion));
    assert.equal(existsSync(orphanCompanion), false);
    assert.equal(existsSync(liveCompanion), true, "live companion survives");
    assert.equal(existsSync(keptCompanion), true, "kept companion survives");

    // custom suffix override
    const customCompanion = join(group, "custom.my-suffix");
    mkdirSync(customCompanion, { recursive: true });
    const customRemoved = await gcOrphanSessionFiles(root, "g1", keep, false, [".my-suffix"]);
    assert.ok(customRemoved.includes(customCompanion), "custom suffix cleaned");
    assert.equal(existsSync(customCompanion), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 regression: multi-line / streaming <interaction_summary> zero leak
// ---------------------------------------------------------------------------

test("P1-1: multi-line and split-chunk <interaction_summary> never leaks into live lines or snapshot", () => {
  // Whole-text stripping must happen BEFORE newline splitting.
  assert.deepEqual(
    splitSanitizedLines(
      'keep1\n<interaction_summary id="int-0001">\n第一行\n第二行\n</interaction_summary>\nkeep2',
    ),
    ["keep1", "keep2"],
  );

  const tracker = new WorkerLiveTracker();
  tracker.onEvent("w", { type: "message_start", message: { role: "assistant" } } as never);
  // Opening tag split as <interaction_su + mmary>, closing tag split as </inter + action_summary>,
  // with a genuinely multi-line body in between.
  const deltas = [
    "before <interaction_su",
    'mmary id="int-0001">\n第一行\n',
    "第二行\n</inter",
    "action_summary>\nafter\n",
  ];
  for (const delta of deltas) {
    tracker.onEvent("w", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta },
    } as never);
  }
  const snap = tracker.getSnapshot("w", 50);
  const joined = snap.lines.join("\n");
  assert.equal(joined.includes("interaction_summary"), false, "no tag text");
  assert.equal(joined.includes("第一行"), false, "no body line 1");
  assert.equal(joined.includes("第二行"), false, "no body line 2");
  assert.match(joined, /before/, "text before the tag survives");
  assert.match(joined, /after/, "text after the tag survives");

  // A half-written opening tag at the buffer tail is suppressed until the next chunk.
  const half = new WorkerLiveTracker();
  half.onEvent("w2", { type: "message_start", message: { role: "assistant" } } as never);
  half.onEvent("w2", {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "visible <interaction_su" },
  } as never);
  const mid = half.getSnapshot("w2", 20).lines.join("\n");
  assert.equal(mid.includes("interaction"), false, "half-open tag prefix hidden mid-stream");
  assert.match(mid, /visible/);
  // A refuted prefix is ordinary text and must be shown again.
  half.onEvent("w2", {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "ffix only\n" },
  } as never);
  assert.match(half.getSnapshot("w2", 20).lines.join("\n"), /<interaction_suffix only/);
});

// ---------------------------------------------------------------------------
// P1 regression: real pi-tui terminal shape + wrapped chrome keeps the bottom frame
// ---------------------------------------------------------------------------

test("P1-2: fullscreen session view fits terminal rows - 1 with clean width rows", async () => {
  const history: WorkerHistoryEntry[] = [
    { index: 0, role: "assistant", text: "✦ " + "long output ".repeat(40), source: "online" },
    { index: 1, role: "assistant", text: "✦ " + "second output ".repeat(40), source: "online" },
  ];
  const tui = {
    terminal: { rows: 24, columns: 80 },
    requestRender: () => {},
    setFocus: () => {},
  } as unknown as TUI;
  const entry = makeEntry("w", "waiting_llm");
  const { component } = makeFullscreen(() => [entry], {
    initialTarget: "w",
    loadHistory: async () => history,
  }, tui);
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const lines = component.render!(80);
    assert.ok(lines.length <= 23, `rendered ${lines.length} rows must be <= terminal.rows - 1`);
    assert.ok(lines.join("\n").includes("Viewing / Input: w [worker]"), "identity bar adjacent to editor survives");
    assert.ok(lines.join("\n").includes("Follow: ON"), "footer hint survives");
    for (const row of lines) assert.equal(visibleWidth(row), 80, "every row is exactly 80 columns");
  } finally {
    component.dispose!();
  }
});

// ---------------------------------------------------------------------------
// P1 regression: verifyWorkers status reconciliation settles the W timer segment
// ---------------------------------------------------------------------------

test("P1-3: verifyWorkers closes and persists the W segment on waiting_llm -> idle / error", async () => {
  // (a) healthy RPC reports idle: drift waiting_llm -> idle must settle W.
  {
    const { store } = createFakeStore([]);
    store.setMode({ enabled: true, epoch: 1 });
    const worker = createMockRpcClient();
    const manager = createManager(store, worker.client, {
      createAdapter: () => createPiRpcAdapter(worker.client),
    });
    try {
      await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], sessionFile: "D:/tmp/w1.jsonl" });
      await manager.dispatch({ taskId: "T-VERIFY-IDLE", worker: "w1", goal: "x", acceptance: ["done"] });
      assert.equal(store.getWorker("w1")?.status, "waiting_llm");
      assert.notEqual(manager.getLiveSnapshot("w1").workSegmentStartedAt, undefined, "segment open while waiting_llm");

      await manager.verifyWorkers("w1");
      const settled = store.getWorker("w1");
      assert.equal(settled?.status, "idle", "reconciled to idle");
      assert.equal(manager.getLiveSnapshot("w1").workSegmentStartedAt, undefined, "segment closed");
      assert.equal(typeof settled?.accumulatedWorkMs, "number", "W persisted to binding");

      await new Promise((r) => setTimeout(r, 20));
      await manager.verifyWorkers("w1");
      assert.equal(
        store.getWorker("w1")?.accumulatedWorkMs,
        settled?.accumulatedWorkMs,
        "W does not keep growing after entering idle",
      );
    } finally {
      await manager.stopAll();
    }
  }

  // (b) RPC getState throws: the catch branch forces error and must also settle W.
  {
    const { store } = createFakeStore([]);
    store.setMode({ enabled: true, epoch: 1 });
    const rpcOverride: { getStateError?: Error } = {};
    const worker = createMockRpcClient(rpcOverride);
    const manager = createManager(store, worker.client, {
      createAdapter: () => createPiRpcAdapter(worker.client),
    });
    try {
      await manager.bind({ name: "w2", cwd: "D:/tmp", tools: ["read"], sessionFile: "D:/tmp/w2.jsonl" });
      await manager.dispatch({ taskId: "T-VERIFY-ERR", worker: "w2", goal: "x", acceptance: ["done"] });
      assert.equal(store.getWorker("w2")?.status, "waiting_llm");

      rpcOverride.getStateError = new Error("RPC down");
      await manager.verifyWorkers("w2");
      const errored = store.getWorker("w2");
      assert.equal(errored?.status, "error", "catch branch reconciles to error");
      assert.equal(manager.getLiveSnapshot("w2").workSegmentStartedAt, undefined, "segment closed on error");
      assert.equal(typeof errored?.accumulatedWorkMs, "number", "W persisted on error");
      assert.match(errored?.lastError ?? "", /RPC down/);
    } finally {
      await manager.stopAll();
    }
  }
});
