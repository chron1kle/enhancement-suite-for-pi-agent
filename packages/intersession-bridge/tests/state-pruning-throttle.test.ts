import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildPersistedDelegationState,
  computeDelegationStateFingerprint,
  DelegationStateStore,
  LAST_ASSISTANT_TEXT_MAX_LENGTH,
  LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX,
  MAX_PERSISTED_TERMINAL_TASKS,
  SPEC_SCOPE_MAX_LENGTH,
  SPEC_SCOPE_TRUNCATION_SUFFIX,
  truncateWithSuffix,
} from "../src/state.ts";
import type { PersistedDelegationState, TaskRecord, WorkerBinding } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

function makeWorker(name: string, overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    children: [],
    depth: 1,
    boundAt: 1_000,
    lastSeen: 1_000,
    stateUpdatedAt: 1_000,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  status: TaskRecord["status"],
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  return {
    taskId,
    worker: "w1",
    spec: {
      taskId,
      worker: "w1",
      goal: `Goal for ${taskId}`,
      scope: "short scope",
      acceptance: ["tests pass"],
    },
    status,
    dispatchedAt: 1_000,
    ...overrides,
  };
}

test("persisted snapshot truncates spec.scope (<=600) and lastAssistantText (<=500) without affecting runtime memory or dispatch prompt", async () => {
  const { store, appended } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const sentPrompts: string[] = [];
  const mock = createMockRpcClient();
  const client = {
    ...mock.client,
    prompt: async (text: string) => {
      sentPrompts.push(text);
      return "started" as const;
    },
  };
  const manager = createManager(store, client);
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });

  const longScope = `SCOPE_HEAD_${"A".repeat(1200)}_SCOPE_TAIL`;
  const longAssistant = `OUT_HEAD_${"B".repeat(900)}_OUT_TAIL`;

  await manager.dispatch({
    taskId: "T-BIG",
    worker: "w1",
    goal: "Run slimmed dispatch",
    scope: longScope,
    acceptance: ["ok"],
  });

  // Runtime dispatch must deliver the full untruncated scope to the worker.
  assert.equal(sentPrompts.length, 1);
  assert.ok(sentPrompts[0]!.includes(longScope), "worker receives full untruncated scope");

  // Runtime in-memory store keeps the full scope and lastAssistantText.
  store.updateTask("T-BIG", { lastAssistantText: longAssistant, status: "SETTLED", settledAt: 2_000 });
  assert.equal(store.getTask("T-BIG")?.spec.scope, longScope);
  assert.equal(store.getTask("T-BIG")?.lastAssistantText, longAssistant);

  // Flush trailing-edge structural write before synchronously inspecting appended entries.
  store.flushSync();
  const latest = appended.at(-1)?.data as PersistedDelegationState;
  const persistedTask = latest.tasks["T-BIG"]!;
  assert.ok(persistedTask, "task is persisted");
  assert.ok(persistedTask.spec.scope!.length <= SPEC_SCOPE_MAX_LENGTH);
  assert.ok(persistedTask.spec.scope!.endsWith(SPEC_SCOPE_TRUNCATION_SUFFIX));
  assert.ok(persistedTask.spec.scope!.startsWith("SCOPE_HEAD_"));
  assert.equal(persistedTask.spec.scope!.includes("SCOPE_TAIL"), false);

  assert.ok(persistedTask.lastAssistantText!.length <= LAST_ASSISTANT_TEXT_MAX_LENGTH);
  assert.ok(persistedTask.lastAssistantText!.endsWith(LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX));
  assert.ok(persistedTask.lastAssistantText!.startsWith("OUT_HEAD_"));
  assert.equal(persistedTask.lastAssistantText!.includes("OUT_TAIL"), false);

  // Boundary values at exact limits are kept verbatim without truncation suffix.
  const exactScope = "S".repeat(SPEC_SCOPE_MAX_LENGTH);
  const exactAssistant = "R".repeat(LAST_ASSISTANT_TEXT_MAX_LENGTH);
  store.setTask(
    makeTask("T-EXACT", "SETTLED", {
      spec: { taskId: "T-EXACT", worker: "w1", goal: "exact", scope: exactScope, acceptance: ["ok"] },
      lastAssistantText: exactAssistant,
      settledAt: 3_000,
    }),
  );
  store.flushSync();
  const exactPersisted = (appended.at(-1)?.data as PersistedDelegationState).tasks["T-EXACT"]!;
  assert.equal(exactPersisted.spec.scope, exactScope);
  assert.equal(exactPersisted.lastAssistantText, exactAssistant);
});

test("persisted snapshot keeps all non-terminal tasks plus at most the 30 most recent terminal tasks", () => {
  const { store, appended } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  // Add 3 non-terminal tasks with old timestamps.
  store.setTask(makeTask("ACTIVE-1", "DISPATCHED", { dispatchedAt: 10 }));
  store.setTask(makeTask("ACTIVE-2", "RUNNING", { dispatchedAt: 20 }));
  store.setTask(makeTask("ACTIVE-3", "RUNNING", { dispatchedAt: 30 }));

  // Add 40 terminal tasks across terminal statuses with varying settledAt timestamps.
  const statuses: TaskRecord["status"][] = ["SETTLED", "FAILED", "ABORTED", "BLOCKED", "NEED_DECISION"];
  for (let i = 1; i <= 40; i += 1) {
    store.setTask(
      makeTask(`TERM-${String(i).padStart(2, "0")}`, statuses[i % statuses.length]!, {
        dispatchedAt: i * 10,
        settledAt: i * 100,
      }),
    );
  }

  // Runtime memory still contains all 43 tasks.
  assert.equal(store.listTasks().length, 43);

  // Flush trailing-edge structural write before inspecting persisted tasks.
  store.flushSync();
  const persisted = appended.at(-1)?.data as PersistedDelegationState;
  const persistedIds = Object.keys(persisted.tasks);
  assert.equal(persistedIds.length, 3 + MAX_PERSISTED_TERMINAL_TASKS);
  assert.ok(persisted.tasks["ACTIVE-1"]);
  assert.ok(persisted.tasks["ACTIVE-2"]);
  assert.ok(persisted.tasks["ACTIVE-3"]);
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(
      persisted.tasks[`TERM-${String(i).padStart(2, "0")}`],
      undefined,
      `oldest terminal task TERM-${i} should be pruned`,
    );
  }
  for (let i = 11; i <= 40; i += 1) {
    assert.ok(
      persisted.tasks[`TERM-${String(i).padStart(2, "0")}`],
      `recent terminal task TERM-${i} should be kept`,
    );
  }
});

test("load() is backward-compatible with legacy giant snapshots and auto-slims on next persist()", () => {
  const giantScope = `LEGACY_${"X".repeat(2_000)}`;
  const giantAssistant = `LEGACY_OUT_${"Y".repeat(1_500)}`;
  const legacyTasks: Record<string, TaskRecord> = {
    "LIVE-1": makeTask("LIVE-1", "RUNNING", {
      spec: { taskId: "LIVE-1", worker: "w1", goal: "live", scope: giantScope, acceptance: ["ok"] },
      lastAssistantText: giantAssistant,
      dispatchedAt: 50,
    }),
  };
  for (let i = 1; i <= 42; i += 1) {
    legacyTasks[`OLD-${i}`] = makeTask(`OLD-${i}`, "SETTLED", {
      spec: { taskId: `OLD-${i}`, worker: "w1", goal: `old ${i}`, scope: giantScope, acceptance: ["ok"] },
      lastAssistantText: giantAssistant,
      dispatchedAt: i,
      settledAt: i * 100,
    });
  }

  const entryData: PersistedDelegationState = {
    mode: { enabled: true, epoch: 3, updatedAt: 100, deleted: false },
    workers: { w1: makeWorker("w1") },
    tasks: legacyTasks,
  };
  const entries = [{ id: "legacy-1", type: "custom", customType: "delegation-state", data: entryData }];
  const { store, appended, context } = createFakeStore(entries);

  store.load(context);
  // Load succeeds smoothly without mutating the source entry or discarding loaded tasks in memory.
  assert.equal(store.listTasks().length, 43);
  assert.equal(store.getTask("LIVE-1")?.spec.scope, giantScope);
  assert.equal(entryData.tasks["LIVE-1"]?.spec.scope, giantScope);
  assert.equal(appended.length, 0);

  // Next persist() sees the structural delta between legacy giant state and slimmed shape -> writes slimmed once.
  assert.equal(store.persist(), true);
  assert.equal(appended.length, 1);
  const slimmed = appended[0]!.data as PersistedDelegationState;
  assert.equal(Object.keys(slimmed.tasks).length, 1 + MAX_PERSISTED_TERMINAL_TASKS);
  assert.ok(slimmed.tasks["LIVE-1"]!.spec.scope!.length <= SPEC_SCOPE_MAX_LENGTH);
  assert.ok(slimmed.tasks["LIVE-1"]!.spec.scope!.endsWith(SPEC_SCOPE_TRUNCATION_SUFFIX));
  assert.ok(slimmed.tasks["LIVE-1"]!.lastAssistantText!.length <= LAST_ASSISTANT_TEXT_MAX_LENGTH);
  assert.equal(slimmed.tasks["OLD-1"], undefined);
  assert.ok(slimmed.tasks["OLD-42"]);

  // Subsequent no-op persist is throttled because the slimmed fingerprint is now anchored.
  assert.equal(store.persist(), false);
  assert.equal(appended.length, 1);
});

test("structural fingerprint skips pi.appendEntry on telemetry/online-status jitter and syncs on load()", () => {
  const { store, appended } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  store.setWorker(
    "w1",
    makeWorker("w1", {
      contextUsage: { usedTokens: 12_000, contextWindow: 1_000_000, percent: 1, updatedAt: 100 },
    }),
  );
  store.setTask(makeTask("T-1", "RUNNING", { stateUpdatedAt: 100 }));
  store.flushSync();
  const countAfterInit = appended.length;

  // High-frequency telemetry and online status flips must NOT append any delegation-state entry.
  store.setMode({ enabled: true, updatedAt: 9_999 });
  store.updateWorker("w1", { status: "idle", lastSeen: 9_999, stateUpdatedAt: 9_999 });
  store.updateWorker("w1", { status: "waiting_llm" });
  store.updateWorker("w1", { status: "running_tool" });
  store.updateWorker("w1", { status: "pending_idle" });
  store.updateWorker("w1", { status: "waiting_ask_tool" });
  store.updateWorker("w1", { status: "starting" });
  store.updateWorker("w1", {
    contextUsage: { usedTokens: 25_000, contextWindow: 1_000_000, percent: 3, updatedAt: 10_000 },
    accumulatedWorkMs: 42_000,
    lastLlmReplyAt: 10_001,
    messageCount: 15,
  });
  store.updateTask("T-1", { stateUpdatedAt: 9_999 });
  assert.equal(store.persist(), false);
  assert.equal(appended.length, countAfterInit, "telemetry & online status flips must never trigger appendEntry");

  // Real structural changes MUST persist (flushSync flushes within the 200ms coalescing window).
  store.updateWorker("w1", { lastProcessedOutputAt: 5_555, lastProcessedOutputKey: "msg-1" });
  store.flushSync();
  assert.equal(appended.length, countAfterInit + 1);

  store.updateWorker("w1", { status: "error", lastError: "HTTP 502" });
  store.flushSync();
  assert.equal(appended.length, countAfterInit + 2);

  store.updateTask("T-1", { status: "SETTLED", settledAt: 6_000 });
  store.flushSync();
  assert.equal(appended.length, countAfterInit + 3);

  store.updateWorker("w1", { status: "offline", lifecycle: "suspended", offlineReason: "suspended" });
  store.flushSync();
  assert.equal(appended.length, countAfterInit + 4);

  // Reloading from the latest slimmed snapshot initializes the fingerprint so telemetry/timestamp-only
  // writes right after reload are also suppressed.
  const persistedEntries = appended.map((item, idx) => ({
    id: `entry-${idx}`,
    type: "custom",
    customType: item.customType,
    data: item.data,
  }));
  const reloadedAppended: Array<{ customType: string; data: unknown }> = [];
  const reloadedStore = new DelegationStateStore({
    appendEntry: (customType: string, data: unknown) => {
      reloadedAppended.push({ customType, data });
    },
  } as unknown as ExtensionAPI);
  const reloadedCtx = {
    sessionManager: {
      getBranch: () => persistedEntries,
    },
  } as unknown as ExtensionContext;

  reloadedStore.load(reloadedCtx);
  reloadedStore.setMode({ enabled: true });
  reloadedStore.updateWorker("w1", { lastSeen: 99_999, stateUpdatedAt: 99_999, accumulatedWorkMs: 99_000 });
  reloadedStore.updateTask("T-1", { stateUpdatedAt: 99_999 });
  reloadedStore.flushSync();
  assert.equal(reloadedAppended.length, 0, "post-load telemetry & timestamp jitter must be suppressed");

  // Fingerprint ignores volatile timestamps and telemetry directly.
  const snapA = buildPersistedDelegationState(reloadedStore.getSnapshot());
  const snapB = buildPersistedDelegationState(reloadedStore.getSnapshot());
  snapB.mode.updatedAt += 10_000;
  snapB.workers.w1!.lastSeen += 10_000;
  snapB.workers.w1!.stateUpdatedAt += 10_000;
  snapB.workers.w1!.contextUsage!.updatedAt += 10_000;
  snapB.workers.w1!.contextUsage!.usedTokens += 5_000;
  snapB.workers.w1!.accumulatedWorkMs = 123_456;
  snapB.workers.w1!.lastLlmReplyAt = 999_999;
  snapB.workers.w1!.messageCount = 99;
  snapB.tasks["T-1"]!.stateUpdatedAt = (snapB.tasks["T-1"]!.stateUpdatedAt ?? 0) + 10_000;
  assert.equal(computeDelegationStateFingerprint(snapA), computeDelegationStateFingerprint(snapB));
});

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("P2 #3: truncateWithSuffix avoids splitting UTF-16 surrogate pairs and guards maxLength <= suffix.length", () => {
  // 1. maxLength <= suffix.length returns a safe prefix <= maxLength without overflowing.
  assert.equal(truncateWithSuffix("abcdef", 0, "..."), "");
  assert.equal(truncateWithSuffix("abcdef", -5, "..."), "");
  assert.equal(truncateWithSuffix("abcdef", 3, "..."), "abc");
  assert.equal(truncateWithSuffix("abcdef", 2, "...[long]"), "ab");
  const tinyEmojiCut = truncateWithSuffix("a😀b", 2, "...[long]");
  assert.equal(tinyEmojiCut, "a");
  assert.equal(hasLoneSurrogate(tinyEmojiCut), false);
  assert.ok(tinyEmojiCut.length <= 2);

  // 2. Cut point landing directly on the high surrogate of an emoji backs up by 1.
  const scopeHeadLen = SPEC_SCOPE_MAX_LENGTH - SPEC_SCOPE_TRUNCATION_SUFFIX.length;
  const scopeSplitEmoji = `${"A".repeat(scopeHeadLen - 1)}😀${"Z".repeat(50)}`;
  const truncatedScope = truncateWithSuffix(
    scopeSplitEmoji,
    SPEC_SCOPE_MAX_LENGTH,
    SPEC_SCOPE_TRUNCATION_SUFFIX,
  );
  assert.equal(hasLoneSurrogate(truncatedScope), false, "scope truncation must not leave a lone high surrogate");
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(truncatedScope)), truncatedScope);
  assert.equal(truncatedScope.length, SPEC_SCOPE_MAX_LENGTH - 1);
  assert.ok(truncatedScope.length <= SPEC_SCOPE_MAX_LENGTH);
  assert.equal(truncatedScope, `${"A".repeat(scopeHeadLen - 1)}${SPEC_SCOPE_TRUNCATION_SUFFIX}`);

  // 3. Complete surrogate pair ending right at the cut point stays intact.
  const scopeFitEmoji = `${"A".repeat(scopeHeadLen - 2)}😀${"Z".repeat(50)}`;
  const truncatedScopeFit = truncateWithSuffix(
    scopeFitEmoji,
    SPEC_SCOPE_MAX_LENGTH,
    SPEC_SCOPE_TRUNCATION_SUFFIX,
  );
  assert.equal(hasLoneSurrogate(truncatedScopeFit), false);
  assert.equal(truncatedScopeFit.length, SPEC_SCOPE_MAX_LENGTH);
  assert.equal(truncatedScopeFit, `${"A".repeat(scopeHeadLen - 2)}😀${SPEC_SCOPE_TRUNCATION_SUFFIX}`);

  // 4. End-to-end buildPersistedDelegationState at both 600 (spec.scope) and 500 (lastAssistantText) cut points.
  const assistantHeadLen = LAST_ASSISTANT_TEXT_MAX_LENGTH - LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX.length;
  const assistantSplitEmoji = `${"B".repeat(assistantHeadLen - 1)}🚀${"Y".repeat(50)}`;

  const state: PersistedDelegationState = {
    mode: { enabled: true, epoch: 1, updatedAt: 100 },
    workers: { w1: makeWorker("w1") },
    tasks: {
      "T-EMOJI": makeTask("T-EMOJI", "SETTLED", {
        spec: {
          taskId: "T-EMOJI",
          worker: "w1",
          goal: "emoji safety",
          scope: scopeSplitEmoji,
          acceptance: ["well-formed utf-16"],
        },
        lastAssistantText: assistantSplitEmoji,
        settledAt: 200,
      }),
    },
  };

  const persisted = buildPersistedDelegationState(state);
  const persistedTask = persisted.tasks["T-EMOJI"]!;
  assert.equal(hasLoneSurrogate(persistedTask.spec.scope!), false);
  assert.equal(
    new TextDecoder().decode(new TextEncoder().encode(persistedTask.spec.scope!)),
    persistedTask.spec.scope!,
  );
  assert.ok(persistedTask.spec.scope!.length <= SPEC_SCOPE_MAX_LENGTH);
  assert.ok(persistedTask.spec.scope!.endsWith(SPEC_SCOPE_TRUNCATION_SUFFIX));

  assert.equal(hasLoneSurrogate(persistedTask.lastAssistantText!), false);
  assert.equal(
    new TextDecoder().decode(new TextEncoder().encode(persistedTask.lastAssistantText!)),
    persistedTask.lastAssistantText!,
  );
  assert.ok(persistedTask.lastAssistantText!.length <= LAST_ASSISTANT_TEXT_MAX_LENGTH);
  assert.ok(persistedTask.lastAssistantText!.endsWith(LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX));
  assert.equal(
    persistedTask.lastAssistantText,
    `${"B".repeat(assistantHeadLen - 1)}${LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX}`,
  );
  // Original runtime state stays completely untouched.
  assert.equal(state.tasks["T-EMOJI"]!.spec.scope, scopeSplitEmoji);
  assert.equal(state.tasks["T-EMOJI"]!.lastAssistantText, assistantSplitEmoji);
});
