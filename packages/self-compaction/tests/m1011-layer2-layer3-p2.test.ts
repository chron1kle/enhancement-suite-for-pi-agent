import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  buildPhaseBacklogHint,
  buildPhaseStatusHudMessage,
  collectHeavyPhaseNodes,
  computePhaseNodeGroups,
  createSelfCompactionExtension,
  formatPhaseStatusHud,
  formatWorkingMemoryLine,
  PHASE_STATUS_HUD_PREFIX,
  rebuildPhaseStateFromBranch,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_PHASE_STATE_CUSTOM_TYPE,
  WORKING_MEMORY_HIGH_WATER_TOKENS,
} from "../src/index.ts";
import { getMessages } from "../src/i18n/index.ts";
import type { WorkingMemorySnapshot } from "../src/types.ts";

const BASE_TS = 1_900_000_000_000;

afterEach(() => {
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});

function makeUsage(totalTokens: number): AssistantMessage["usage"] {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeUser(text: string, ts: number): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistantText(text: string, ts: number, totalTokens = 15): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(totalTokens),
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantTools(
  calls: Array<{ id: string; name: string; args: JsonObject }>,
  ts: number,
): AssistantMessage {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
    api: "anthropic-messages",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(15),
    stopReason: "toolUse",
    timestamp: ts,
  };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  ts: number,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}

function appendToolStep(
  sm: SessionManager,
  id: string,
  toolName: string,
  text: string,
  ts: number,
): void {
  sm.appendMessage(makeAssistantTools([{ id, name: toolName, args: {} }], ts));
  sm.appendMessage(makeToolResult(id, toolName, text, ts + 1));
}

function createHarness(options: { contextPhaseControl?: boolean } = {}) {
  process.env.PI_CONTEXT_PHASE_CONTROL = options.contextPhaseControl ? "1" : "0";
  const sm = SessionManager.inMemory();
  sm.newSession();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  const pi = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  createSelfCompactionExtension({
    ...(options.contextPhaseControl !== undefined
      ? { contextPhaseControl: options.contextPhaseControl }
      : {}),
    workingMemory: { enabled: false },
  })(pi);

  const makeCtx = (): ExtensionContext =>
    ({
      sessionManager: sm,
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      ui: { notify() {} },
    }) as unknown as ExtensionContext;

  return {
    sm,
    tools,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Tool ${name} must be registered`);
      return await tool.execute("tc-m1011", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async runContext() {
      let out = sm
        .buildSessionProjection()
        .messages.filter((m: any) => m.role !== "system");
      for (const h of handlers.get("context") ?? []) {
        const res = await h({ type: "context", messages: out }, makeCtx());
        if (res?.messages) out = res.messages;
      }
      return out;
    },
  };
}

function getMessageText(msg: unknown): string {
  const m = msg as Record<string, unknown>;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .filter(
        (b): b is { type: "text"; text: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
      )
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

describe("M10.11 U1-A layer 2 (2A): four-element soft summary skeleton without hard gates", () => {
  it("embeds the four-element soft hint in the targeted parameter descriptions for both en and zh", () => {
    for (const locale of ["en", "zh"] as const) {
      const msg = getMessages(locale);
      // Both locales must mention all four elements and forbid vague "done/investigated" prose.
      for (const hint of [msg.summarySoftStructure, msg.archiveTasksSoftStructure]) {
        assert.match(hint, /file:line/);
        assert.match(hint, /①|1\)/);
        if (locale === "zh") {
          assert.match(hint, /命令坐标/);
          assert.match(hint, /硬事实与关键决策/);
          assert.match(hint, /已证伪路径与根因/);
          assert.match(hint, /未决项或残余风险/);
          assert.match(hint, /已完成\/已排查/);
        } else {
          assert.match(hint, /command coordinate/i);
          assert.match(hint, /hard facts.*key decisions/i);
          assert.match(hint, /falsified paths.*root cause/i);
          assert.match(hint, /open items.*residual risks/i);
          assert.match(hint, /done\/investigated/i);
        }
      }
    }

    const h = createHarness({ contextPhaseControl: true });
    const msg = getMessages();
    const compactCommit = h.tools.get("compact_commit")!;
    const phaseTransition = h.tools.get("phase_transition")!;
    const ccProps = compactCommit.parameters.properties as Record<string, any>;
    const ptProps = phaseTransition.parameters.properties as Record<string, any>;

    assert.ok(ccProps.ranges.items.properties.summary.description.includes(msg.summarySoftStructure));
    assert.ok(
      ccProps.stubToolResults.items.properties.summary.description.includes(msg.summarySoftStructure),
    );
    assert.ok(ccProps.archiveTasks.description.includes(msg.archiveTasksSoftStructure));
    const archiveProps = ccProps.archiveTasks.items.properties as Record<string, any>;
    assert.ok(archiveProps.artifacts.description.includes(msg.archiveTasksSoftStructure));
    assert.ok(archiveProps.keyDecisions.description.includes(msg.archiveTasksSoftStructure));
    assert.ok(archiveProps.residualRisks.description.includes(msg.archiveTasksSoftStructure));
    assert.ok(
      ptProps.replacements.items.properties.summary.description.includes(msg.summarySoftStructure),
    );
    // Field names and types remain unchanged.
    assert.deepEqual(Object.keys(ccProps.ranges.items.properties).sort(), [
      "endId", "label", "startId", "summary",
    ]);
    assert.equal(ccProps.ranges.items.properties.summary.minLength, 1);
    assert.equal(ptProps.replacements.items.properties.summary.type, "string");
    assert.equal(compactCommit.parameters.required, undefined);
  });

  it("still accepts plain non-structured summaries (no hard regex rejection)", async () => {
    const h = createHarness({ contextPhaseControl: true });
    let ts = BASE_TS;
    h.sm.appendMessage(makeUser("[TASK-PROMPT] Active task", ++ts));
    appendToolStep(h.sm, "s1", "bash", "plain output", ++ts);
    for (let i = 0; i < 4; i++) appendToolStep(h.sm, `tail-${i}`, "read", "ok", ++ts);
    h.sm.appendMessage(makeAssistantText("Working", ++ts));

    const stub = await h.callTool("compact_commit", {
      stubToolResults: [{ tail: 5, summary: "done" }],
    });
    assert.equal(stub.isError, undefined, "plain 'done' summary must be accepted");
    assert.equal(stub.details.committed, true);

    const groups = computePhaseNodeGroups(
      analyzeBranch(h.sm, undefined, { protectedTailSteps: 4 }),
      { protectedTailSteps: 4 },
    );
    const foldableNode = groups.find((g) => !g.info.protected)!.node;
    const transition = await h.callTool("phase_transition", {
      phase: "verify",
      replacements: [{ startNode: foldableNode, endNode: foldableNode, summary: "已排查" }],
    });
    assert.equal(transition.isError, undefined, "plain '已排查' summary must be accepted");
    assert.equal(transition.details.transitioned, true);
  });
});

describe("M10.11 U1-A layer 3: high-water heavy_outputs=0 HUD blind-spot note", () => {
  function makeSnapshot(overrides: Partial<WorkingMemorySnapshot> = {}): WorkingMemorySnapshot {
    return {
      estimatedTokens: 60_000,
      contextWindow: 1_000_000,
      percent: 6,
      usedProviderUsage: true,
      isEstimatedAfterFold: false,
      unfoldedCount: 20,
      taskTurns: 4,
      heavyOutputCount: 0,
      heavyOutputTokens: 0,
      activeFoldCount: 0,
      compressibleEntries: 12,
      compressibleEstimatedTokens: 50_000,
      entriesSinceLastFold: 20,
      unfoldedClosedTasks: 0,
      archivableTasks: [],
      ...overrides,
    };
  }

  it("[Working Memory] appends the objective note only at high water with heavy_outputs=0", () => {
    assert.equal(WORKING_MEMORY_HIGH_WATER_TOKENS, 180_000);
    const note = getMessages().workingMemoryHighWaterZeroHeavy;
    const low = formatWorkingMemoryLine(makeSnapshot())!;
    assert.ok(low.startsWith("[Working Memory]"));
    assert.ok(!low.includes(note));

    const highZeroHeavy = formatWorkingMemoryLine(makeSnapshot({ estimatedTokens: 200_000, percent: 20 }))!;
    assert.ok(highZeroHeavy.includes(note));
    assert.match(highZeroHeavy, /archiveTasks/);
    assert.match(highZeroHeavy, /heavy_outputs=0/);

    const highWithHeavy = formatWorkingMemoryLine(
      makeSnapshot({ estimatedTokens: 200_000, percent: 20, heavyOutputCount: 2, heavyOutputTokens: 50_000 }),
    )!;
    assert.ok(!highWithHeavy.includes(note));
  });

  it("[Phase Status] appends the objective note only at high water with heavy_outputs=0", () => {
    const h = createHarness({ contextPhaseControl: true });
    const sm = SessionManager.inMemory();
    sm.newSession();
    sm.appendMessage(makeUser("[TASK-PROMPT] Active task", BASE_TS + 1));
    sm.appendMessage(makeAssistantText("Reply", BASE_TS + 2));
    const analysis = analyzeBranch(sm);
    const snapshot = rebuildPhaseStateFromBranch(sm, { analysis });
    const note = getMessages().phaseStatusHighWaterZeroHeavy;

    const lowHud = formatPhaseStatusHud(snapshot, 2, BASE_TS + 3, [], {
      estimatedTokens: 60_000,
      heavyOutputCount: 0,
    });
    assert.ok(lowHud.startsWith(PHASE_STATUS_HUD_PREFIX));
    assert.ok(!lowHud.includes(note));

    const highHud = formatPhaseStatusHud(snapshot, 2, BASE_TS + 3, [], {
      estimatedTokens: 200_000,
      heavyOutputCount: 0,
    });
    assert.ok(highHud.includes(note));
    assert.ok(highHud.includes(" | tip: call phase_transition"));

    const highHeavyHud = formatPhaseStatusHud(snapshot, 2, BASE_TS + 3, [], {
      estimatedTokens: 200_000,
      heavyOutputCount: 1,
    });
    assert.ok(!highHeavyHud.includes(note));

    const msg = buildPhaseStatusHudMessage(snapshot, 2, BASE_TS + 3, [], {
      estimatedTokens: 200_000,
      heavyOutputCount: 0,
    });
    assert.ok(getMessageText(msg).includes(note));
  });
});

describe("M10.11 U1-A 3A P2: collectHeavyPhaseNodes and pure high-water empty-transition hint", () => {
  it("skips folded groups and deducts stubbed payload volume", () => {
    const h = createHarness({ contextPhaseControl: true });
    let ts = BASE_TS;
    h.sm.appendMessage(makeUser("[TASK-PROMPT] Active task", ++ts));
    appendToolStep(h.sm, "stubbed", "bash", "S".repeat(12_000), ++ts);
    appendToolStep(h.sm, "real-heavy", "read", "R".repeat(10_000), ++ts);
    for (let i = 0; i < 4; i++) appendToolStep(h.sm, `tail-${i}`, "read", "ok", ++ts);
    h.sm.appendMessage(makeAssistantText("Working", ++ts));

    const firstAnalysis = analyzeBranch(h.sm, undefined, { protectedTailSteps: 4 });
    const stubbedSlot = firstAnalysis.slots.find(
      (s) => s.visibleMessages.some((m) => (m as any).toolCallId === "stubbed"),
    );
    assert.ok(stubbedSlot, "stubbed toolResult slot must exist");
    // Stub away ~11.5k tokens (~46k chars) of the 12k-char payload.
    h.sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 2,
      batchId: "fold-p2-test",
      createdAt: new Date(ts).toISOString(),
      induction: "P2 stub test",
      ranges: [],
      stubToolResults: [{
        entryId: stubbedSlot.entry.id,
        toolCallId: "stubbed",
        toolName: "bash",
        summary: "stubbed shell output",
        originalTokens: 3_000,
        summaryTokens: 500,
      }],
      stubOnly: true,
    });

    const analysis = analyzeBranch(h.sm, undefined, { protectedTailSteps: 4 });
    const groups = computePhaseNodeGroups(analysis, { protectedTailSteps: 4 });
    const heavy = collectHeavyPhaseNodes(analysis, groups, { minChars: 8_000 });
    assert.equal(heavy.length, 1, "stubbed payload must no longer be listed as heavy");
    assert.equal(heavy[0]!.toolName, "read");

    // A folded group is skipped regardless of contained payload size.
    const foldedAnalysis = {
      ...analysis,
      effectiveRanges: [{
        batchId: "fold-range-test",
        createdAt: new Date(ts).toISOString(),
        createdAtMs: ts,
        startIndex: groups[0]!.startSlotIndex,
        endIndex: groups[1]!.endSlotIndex,
        startId: groups[0]!.info.startEntryId,
        endId: groups[1]!.info.endEntryId,
        originalEntryCount: 2,
        originalTokens: 30_000,
        summaryTokens: 200,
        summary: "folded block",
        label: "phase-replacement:execute:1",
      }],
    };
    const foldedGroups = computePhaseNodeGroups(foldedAnalysis, { protectedTailSteps: 4 });
    assert.ok(foldedGroups.some((g) => g.isFold), "fold group must exist");
    const heavyAfterFold = collectHeavyPhaseNodes(foldedAnalysis, foldedGroups, { minChars: 8_000 });
    assert.equal(heavyAfterFold.some((n) => foldedGroups[n.node - 1]!.isFold), false);
    assert.equal(heavyAfterFold.length, 1, "the unfolded heavy read node remains; folded stubbed node is skipped");
    assert.equal(heavyAfterFold[0]!.toolName, "read");
  });

  it("refines the pure high-water empty-transition backlog hint and coordinates with HUD notes", () => {
    const h = createHarness({ contextPhaseControl: true });
    h.sm.appendMessage(makeUser("Small prompt", BASE_TS + 1));
    h.sm.appendMessage(makeAssistantText("Small reply", BASE_TS + 2));
    const analysis = analyzeBranch(h.sm);
    const groups = computePhaseNodeGroups(analysis);

    const hint = buildPhaseBacklogHint({
      analysis,
      groups,
      consecutiveOmittedReplacements: 2,
      estimatedTokens: 200_000,
      heavyNodes: [],
      archivableTaskIds: [],
    });
    assert.ok(hint);
    assert.match(hint!, /Tip \(optional\): pruneable backlog/);
    assert.match(hint!, /ctx ~200k/);
    assert.match(hint!, /heavy_outputs=0/);
    assert.match(hint!, /archiveTasks/);
    const msg = getMessages();
    assert.ok(hint!.includes(msg.phaseBacklogPureHighHint(200)));
    assert.match(hint!, /medium-sized history entries|多条中等历史累积/);

    // Still silent for pure high water when only 1 omission or below 180k.
    assert.equal(
      buildPhaseBacklogHint({
        analysis, groups, consecutiveOmittedReplacements: 1, estimatedTokens: 200_000,
        heavyNodes: [], archivableTaskIds: [],
      }),
      undefined,
    );
    assert.equal(
      buildPhaseBacklogHint({
        analysis, groups, consecutiveOmittedReplacements: 2, estimatedTokens: 110_000,
        heavyNodes: [], archivableTaskIds: [],
      }),
      undefined,
    );
    assert.equal(SELF_PHASE_STATE_CUSTOM_TYPE, "self-phase-state");
  });
});
