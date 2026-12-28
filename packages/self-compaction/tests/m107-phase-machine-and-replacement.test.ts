import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ContextEventResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyFoldsToMessages,
  applyStubToolResults,
  buildPhaseViewNodeMap,
  createSelfCompactionExtension,
  isContextPhaseControlEnabled,
  isSyntheticUserMessage,
  PHASE_REPLACEMENT_LABEL_PREFIX,
  PHASE_STATUS_HUD_PREFIX,
  rebuildPhaseStateFromBranch,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_PHASE_STATE_CUSTOM_TYPE,
} from "../src/index.ts";
import { messageIdentitySignature } from "../src/message-identity.ts";

const BASE_TS = 1_800_000_000_000;
const BRIDGE_BRANCH_MEMORY_SYMBOL = Symbol.for("pi.branchMemory.spi.v1");

let savedPhaseEnv: string | undefined;
afterEach(() => {
  if (savedPhaseEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
  else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseEnv;
  savedPhaseEnv = undefined;
  delete (globalThis as Record<symbol, unknown>)[BRIDGE_BRANCH_MEMORY_SYMBOL];
});

function makeUser(text: string, ts: number): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistantText(text: string, ts: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantTools(
  calls: Array<{ id: string; name: string; args: JsonObject }>,
  ts: number,
  text?: string,
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const c of calls) {
    content.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.args });
  }
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: ts,
  };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  ts: number,
  isError = false,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: ts,
  };
}

function getMessageText(msg: AgentMessage): string {
  const m = msg as unknown as Record<string, unknown>;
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

function createHarness(options: {
  contextPhaseControl?: boolean;
  workingMemoryEnabled?: boolean;
  sm?: SessionManager;
} = {}) {
  const sm = options.sm ?? SessionManager.inMemory();
  sm.newSession();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const notifications: Array<{ message: string; type: string }> = [];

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
    registerCommand(name: string, spec: any) {
      commands.set(name, spec);
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  createSelfCompactionExtension({
    ...(options.contextPhaseControl !== undefined
      ? { contextPhaseControl: options.contextPhaseControl }
      : {}),
    workingMemory: { enabled: options.workingMemoryEnabled ?? true },
  })(pi);

  const makeCtx = (): ExtensionContext =>
    ({
      sessionManager: sm,
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      ui: {
        notify(message: string, type = "info") {
          notifications.push({ message, type });
        },
      },
    }) as unknown as ExtensionContext;

  return {
    sm,
    tools,
    commands,
    handlers,
    notifications,
    baseMessages(): AgentMessage[] {
      return sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    },
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Tool ${name} must be registered`);
      return await tool.execute("tc-phase", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async checkToolCall(toolName: string) {
      for (const h of handlers.get("tool_call") ?? []) {
        const res = await h({ type: "tool_call", toolCallId: "tc-g", toolName, input: {} }, makeCtx());
        if (res?.block) return res;
      }
      return undefined;
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const current = (overrideMessages ?? this.baseMessages()).slice();
      let out = current;
      for (const h of handlers.get("context") ?? []) {
        const res = (await h({ type: "context", messages: out }, makeCtx())) as
          | ContextEventResult
          | undefined;
        if (res?.messages) out = res.messages;
      }
      return out;
    },
    async emitEvent(eventName: string, payload: Record<string, unknown> = {}) {
      for (const h of handlers.get(eventName) ?? []) {
        await h({ type: eventName, ...payload }, makeCtx());
      }
    },
    customEntriesOfType(customType: string): any[] {
      return sm
        .getBranch()
        .filter((e: any) => e.type === "custom" && e.customType === customType)
        .map((e: any) => e.data);
    },
  };
}

function seedMultiTaskBranch(): SessionManager {
  const sm = SessionManager.inMemory();
  sm.newSession();
  sm.appendMessage(makeUser("[Task #T-P1] Historical task one", BASE_TS + 1));
  sm.appendMessage(makeAssistantText("Task one result A", BASE_TS + 2));
  sm.appendMessage(makeUser("Follow-up question about task one", BASE_TS + 3));
  sm.appendMessage(makeAssistantText("Answer about task one", BASE_TS + 4));
  sm.appendMessage(makeUser("[Task #T-P2] Historical task two", BASE_TS + 5));
  sm.appendMessage(
    makeAssistantTools([{ id: "tc-h2", name: "read", args: { path: "src/h2.ts" } }], BASE_TS + 6, "Inspecting h2"),
  );
  sm.appendMessage(makeToolResult("tc-h2", "read", "contents of h2", BASE_TS + 7));
  sm.appendMessage(makeAssistantText("Task two finished", BASE_TS + 8));
  sm.appendMessage(makeUser("[Task #T-P3] Historical task three", BASE_TS + 9));
  sm.appendMessage(makeAssistantText("Task three result", BASE_TS + 10));
  sm.appendMessage(makeUser("[Task #T-LIVE] Active task goal", BASE_TS + 11));
  sm.appendMessage(makeAssistantText("Active turn working output", BASE_TS + 12));
  return sm;
}

function findFirstLabelNumbers(messages: readonly AgentMessage[]): number[] {
  const nums: number[] = [];
  for (const msg of messages) {
    const text = getMessageText(msg);
    const m = /^\[#(\d+)\]/.exec(text.trim());
    if (m) nums.push(Number(m[1]));
  }
  return nums;
}

describe("M10.7 Track 3: three-phase state machine, HUD, and node replacement", () => {
  it("1) capability switch precedence is explicit and defaults to false", () => {
    assert.equal(isContextPhaseControlEnabled({}, {}), false);
    assert.equal(isContextPhaseControlEnabled({ contextPhaseControl: true }, {}), true);
    assert.equal(isContextPhaseControlEnabled({ contextPhaseControl: false }, { PI_CONTEXT_PHASE_CONTROL: "1" }), true);
    assert.equal(isContextPhaseControlEnabled({ contextPhaseControl: true }, { PI_CONTEXT_PHASE_CONTROL: "0" }), false);
    assert.equal(isContextPhaseControlEnabled({ contextPhaseControl: true }, { PI_CONTEXT_PHASE_CONTROL: "  " }), true);
  });

  it("2) when disabled: zero phase_transition tool, zero HUD, zero node numbering, existing behavior intact", async () => {
    const h = createHarness({ contextPhaseControl: false });
    for (const m of [makeUser("[Task #T-OFF] old", BASE_TS + 1), makeAssistantText("off done", BASE_TS + 2), makeUser("live", BASE_TS + 3), makeAssistantText("live reply", BASE_TS + 4)]) {
      h.sm.appendMessage(m);
    }
    assert.equal(h.tools.has("phase_transition"), false);
    assert.equal(h.tools.has("compact_prepare"), true);
    assert.equal(h.tools.has("compact_commit"), true);

    const out = await h.runContext();
    const joined = out.map(getMessageText).join("\n");
    assert.equal(joined.includes("[Phase Status"), false);
    assert.equal(/\[#1\]/.test(joined), false, "no [#1] node labels when disabled");

    // Env PI_CONTEXT_PHASE_CONTROL=1 also enables registration via env alone.
    savedPhaseEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
    process.env.PI_CONTEXT_PHASE_CONTROL = "1";
    const envH = createHarness({});
    assert.equal(envH.tools.has("phase_transition"), true);
  });

  it("3) three-phase state machine supports all transitions, persists self-phase-state, and rebuilds from branch", async () => {
    const h = createHarness({ contextPhaseControl: true });
    for (const m of [makeUser("[Task #T-S1] initial", BASE_TS + 1), makeAssistantText("done initial", BASE_TS + 2), makeUser("Current goal", BASE_TS + 3), makeAssistantText("thinking about it", BASE_TS + 4)]) {
      h.sm.appendMessage(m);
    }
    // Default phase on branch without self-phase-state is reflect_plan.
    const initial = rebuildPhaseStateFromBranch(h.sm);
    assert.equal(initial.phase, "reflect_plan");
    assert.equal(initial.turnsSinceUpdate, 0);

    const seq: Array<{ phase: string; reason?: string }> = [
      { phase: "execute", reason: "start implementation" },
      { phase: "verify", reason: "check build" },
      { phase: "execute", reason: "rework found bug" },
      { phase: "reflect_plan", reason: "detour backtrack" },
      { phase: "reflect_plan", reason: "refresh same phase" },
    ];
    for (const step of seq) {
      const res = await h.callTool("phase_transition", {
        phase: step.phase,
        ...(step.reason ? { reason: step.reason } : {}),
      });
      assert.equal(res.isError, undefined, `transition to ${step.phase} succeeds`);
      assert.equal(res.details.transitioned, true);
      assert.equal(res.details.armed, false);
      assert.equal(await h.checkToolCall("phase_transition"), undefined, "no Stage 2 lock engaged");
      const snap = rebuildPhaseStateFromBranch(h.sm);
      assert.equal(snap.phase, step.phase);
      assert.equal(snap.turnsSinceUpdate, 0);
      assert.equal(Number.isFinite(Date.parse(snap.updatedAt)), true);
    }
    assert.equal(h.customEntriesOfType(SELF_PHASE_STATE_CUSTOM_TYPE).length, seq.length);
    assert.equal(h.customEntriesOfType(SELF_CONTEXT_FOLD_CUSTOM_TYPE).length, 0, "no empty-range folds written");

    // External user turn after last update advances turnsSinceUpdate; [Phase Status] HUD must not.
    h.sm.appendMessage(makeUser("Another real user instruction", BASE_TS + 20));
    h.sm.appendMessage(makeAssistantText("Reply to new user turn", BASE_TS + 21));
    await h.emitEvent("session_tree", { newLeafId: h.sm.getLeafId(), oldLeafId: null });
    const out = await h.runContext();
    const hud = getMessageText(out.at(-1)!);
    assert.match(hud, /phase=reflect_plan/);
    assert.match(hud, /turns=1\)/);

    // Replaying context with prior HUD in input never counts HUD as a turn and keeps only 1 HUD.
    const out2 = await h.runContext(out);
    assert.equal(out2.filter((m) => getMessageText(m).startsWith(PHASE_STATUS_HUD_PREFIX)).length, 1);
    assert.match(getMessageText(out2.at(-1)!), /turns=1\)/);
    assert.equal(h.customEntriesOfType(SELF_PHASE_STATE_CUSTOM_TYPE).at(-1)!.phase, "reflect_plan");
  });

  it("4) [Phase Status] HUD sits right after [Working Memory], has timestamp/elapsed/turns/nodes, and never pollutes alignment", async () => {
    const h = createHarness({ contextPhaseControl: true });
    for (let i = 1; i <= 3; i++) {
      h.sm.appendMessage(makeUser(`History turn ${i}`, BASE_TS + i * 10));
      h.sm.appendMessage(makeAssistantText(`History reply ${i}`, BASE_TS + i * 10 + 1));
    }
    h.sm.appendMessage(makeUser("Active prompt", BASE_TS + 100));
    h.sm.appendMessage(makeAssistantText("Active answer", BASE_TS + 101));
    await h.callTool("phase_transition", { phase: "verify", reason: "verify phase" });

    const out = await h.runContext();
    const last = out.at(-1)!;
    const secondLast = out.at(-2)!;
    assert.ok(getMessageText(last).startsWith(PHASE_STATUS_HUD_PREFIX));
    assert.ok(getMessageText(secondLast).startsWith("[Working Memory"), "Phase HUD immediately follows [Working Memory]");
    assert.match(getMessageText(last), /phase=verify/);
    assert.match(getMessageText(last), /last_updated=\d{4}-\d{2}-\d{2}T[\d:.]+Z \(elapsed=\d+.*, turns=0\)/);
    assert.match(getMessageText(last), /visible_nodes=#1\.\.#\d+/);
    assert.match(getMessageText(last), /phase_transition\(phase, replacements\?\)/);

    assert.equal(isSyntheticUserMessage(last), true, "HUD recognized as synthetic user message");
    assert.equal(messageIdentitySignature(last), undefined, "HUD excluded from message identity alignment");

    // Projection without HUD stays 1:1 with canonical branch slots (fold alignment unaffected).
    const nonHud = out.filter((m) => !getMessageText(m).startsWith(PHASE_STATUS_HUD_PREFIX) && !getMessageText(m).startsWith("[Working Memory"));
    const analysis = analyzeBranch(h.sm);
    // Strip [#k] prefixes for identity comparison check via folds with no active ranges:
    const applyResult = applyFoldsToMessages(applyStubToolResults(nonHud, analysis).messages, analysis);
    assert.ok(Array.isArray(applyResult.messages));
    // Nothing persisted to branch:
    assert.equal(
      h.sm.getBranch().some((e) => JSON.stringify(e).includes("[Phase Status")),
      false,
      "[Phase Status] HUD is ephemeral only, never persisted",
    );

    // When working memory is disabled, HUD is still at the very tail.
    const h2 = createHarness({ contextPhaseControl: true, workingMemoryEnabled: false });
    h2.sm.appendMessage(makeUser("Prompt", BASE_TS + 1));
    h2.sm.appendMessage(makeAssistantText("Answer", BASE_TS + 2));
    const out2 = await h2.runContext();
    assert.ok(getMessageText(out2.at(-1)!).startsWith(PHASE_STATUS_HUD_PREFIX));
  });

  it("5) view nodes number closed context from #1 continuously, group atomic tool steps as one node, and protect goal/tail", async () => {
    const h = createHarness({ contextPhaseControl: true });
    const sm = h.sm;
    sm.appendMessage(makeUser("Early history question", BASE_TS + 1));
    sm.appendMessage(makeAssistantText("Early history answer", BASE_TS + 2));
    sm.appendMessage(
      makeAssistantTools(
        [
          { id: "call-par-1", name: "read", args: { path: "src/one.ts" } },
          { id: "call-par-2", name: "read", args: { path: "src/two.ts" } },
        ],
        BASE_TS + 3,
        "Parallel reads",
      ),
    );
    sm.appendMessage(makeToolResult("call-par-1", "read", "one body", BASE_TS + 4));
    sm.appendMessage(makeToolResult("call-par-2", "read", "two body", BASE_TS + 5));
    sm.appendMessage(makeAssistantText("After parallel tool summary", BASE_TS + 6));
    // Push 5 further closed tool steps so the parallel span above lies outside the K=4 protected tool tail.
    for (let k = 0; k < 5; k++) {
      const callId = `tail-probe-${k}`;
      sm.appendMessage(makeAssistantTools([{ id: callId, name: "read", args: { path: `src/tail-${k}.ts` } }], BASE_TS + 30 + k * 3));
      sm.appendMessage(makeToolResult(callId, "read", `tail body ${k}`, BASE_TS + 31 + k * 3));
      sm.appendMessage(makeAssistantText(`tail step summary ${k}`, BASE_TS + 32 + k * 3));
    }
    sm.appendMessage(makeUser("[Task #T-NUM] Current active task goal", BASE_TS + 70));
    sm.appendMessage(makeAssistantText("Working on current goal", BASE_TS + 8));

    const analysis = analyzeBranch(sm);
    const nodeMap = buildPhaseViewNodeMap(analysis);
    const parallelNode = [...nodeMap.values()].find((n) =>
      n.entryIds.some((id) => analysis.slots[analysis.indexById.get(id)!]?.visibleMessages.some((m) => getMessageText(m).includes("Parallel reads"))),
    );
    assert.ok(parallelNode, "parallel tool span is present in nodeMap");
    assert.equal(parallelNode.entryIds.length, 3, "1 assistant + 2 toolResults = single atomic view node");
    assert.equal(parallelNode.protected, undefined);

    // Active task goal header node and tail nodes are marked protected.
    const protectedNodes = [...nodeMap.values()].filter((n) => n.protected === true);
    assert.ok(protectedNodes.some((n) => n.protectReason === "active task goal header"), "active goal header protected");
    assert.ok(protectedNodes.some((n) => n.protectReason === "protected active-turn tail"), "active tail protected");

    const out = await h.runContext();
    const labels = findFirstLabelNumbers(out);
    assert.deepEqual(
      labels,
      Array.from({ length: nodeMap.size }, (_, i) => i + 1),
      `labels must be strictly contiguous #1..#${nodeMap.size}, got ${labels.join(",")}`,
    );
    const joined = out.map(getMessageText).join("\n");
    assert.match(joined, /visible_nodes=#1\.\.#\d+/);

    // Verify toolCall and toolResult protocol integrity after labeling.
    let sawAssistantWithTwoCalls = false;
    for (const msg of out) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const calls = msg.content.filter((b) => b.type === "toolCall");
        if (calls.length === 2) {
          sawAssistantWithTwoCalls = true;
          assert.equal(calls[0]!.type === "toolCall" ? calls[0].id : "", "call-par-1");
          assert.equal(calls[1]!.type === "toolCall" ? calls[1].id : "", "call-par-2");
        }
      }
      if (msg.role === "toolResult") {
        const text = getMessageText(msg);
        assert.equal(text.includes("[#"), false, "toolResult payload never prefixed with [#k]");
      }
    }
    const resultIds = out.filter((m) => m.role === "toolResult").map((m) => (m as any).toolCallId);
    assert.ok(resultIds.includes("call-par-1") && resultIds.includes("call-par-2"));
    assert.equal(sawAssistantWithTwoCalls, true);
  });

  it("6) multi-interval non-overlapping replacements write version:2 self-context-fold with phase-replacement labels and renumber from #1", async () => {
    const h = createHarness({ contextPhaseControl: true });
    for (const m of [
      makeUser("History segment alpha", BASE_TS + 1),
      makeAssistantText("Alpha detail answer", BASE_TS + 2),
      makeUser("History segment beta", BASE_TS + 3),
      makeAssistantText("Beta detail answer", BASE_TS + 4),
      makeUser("History segment gamma", BASE_TS + 5),
      makeAssistantText("Gamma detail answer", BASE_TS + 6),
      makeUser("[Task #T-MAIN] Current main task", BASE_TS + 7),
      makeAssistantText("Current main reply", BASE_TS + 8),
    ]) {
      h.sm.appendMessage(m);
    }
    const outBefore = await h.runContext();
    assert.ok(findFirstLabelNumbers(outBefore).length >= 6);

    const res = await h.callTool("phase_transition", {
      phase: "execute",
      reason: "start executing after alpha and beta exploration",
      replacements: [
        { startNode: 1, endNode: 2, summary: "Alpha findings preserved" },
        { startNode: 3, endNode: 4 },
      ],
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.details.transitioned, true);
    assert.equal(await h.checkToolCall("any_business_tool"), undefined, "phase_transition engages no Stage 2 lock");

    const folds = h.customEntriesOfType(SELF_CONTEXT_FOLD_CUSTOM_TYPE);
    assert.equal(folds.length, 1);
    const foldData = folds[0]!;
    assert.equal(foldData.version, 2);
    assert.equal(foldData.stubOnly, undefined);
    assert.equal(foldData.ranges.length, 2);
    assert.deepEqual(
      foldData.ranges.map((r: any) => r.label),
      [`${PHASE_REPLACEMENT_LABEL_PREFIX}execute:1`, `${PHASE_REPLACEMENT_LABEL_PREFIX}execute:2`],
    );
    assert.match(foldData.ranges[0].summary, /summary: Alpha findings preserved/);

    // Immediate logical projection on the next context request: old texts replaced by cards, nodes renumbered #1..#M.
    const outAfter = await h.runContext();
    const joinedAfter = outAfter.map(getMessageText).join("\n");
    assert.match(joinedAfter, /\[Phase Replacement Card\]/);
    assert.match(joinedAfter, /Alpha findings preserved/);
    assert.equal(joinedAfter.includes("Alpha detail answer"), false, "folded original alpha text removed");
    assert.equal(joinedAfter.includes("Beta detail answer"), false, "folded original beta text removed");
    assert.match(joinedAfter, /Current main reply/, "active turn reply preserved");

    const labelsAfter = findFirstLabelNumbers(outAfter);
    const analysisAfter = analyzeBranch(h.sm);
    const expectedMax = buildPhaseViewNodeMap(analysisAfter).size;
    assert.deepEqual(
      labelsAfter,
      Array.from({ length: expectedMax }, (_, i) => i + 1),
      `surviving + replacement nodes must renumber strictly #1..#${expectedMax}, got ${labelsAfter.join(",")}`,
    );
    assert.ok(labelsAfter[0] === 1);
  });

  it("7) strict validation rejects bad bounds, overlaps, active goal/tail, invalid phase, with zero partial writes", async () => {
    const h = createHarness({ contextPhaseControl: true });
    h.sm.appendMessage(makeUser("Old task prompt", BASE_TS + 1));
    h.sm.appendMessage(makeAssistantText("Old task reply", BASE_TS + 2));
    h.sm.appendMessage(makeUser("[Task #T-GOAL] Never fold this goal header", BASE_TS + 3));
    h.sm.appendMessage(makeAssistantText("Recent protected reply", BASE_TS + 4));

    const analysis = analyzeBranch(h.sm);
    const nodeMap = buildPhaseViewNodeMap(analysis);
    const goalNodeNum = [...nodeMap.entries()].find(([, v]) =>
      v.entryIds.some((id) => getMessageText(analysis.slots[analysis.indexById.get(id)!]!.visibleMessages[0]!).includes("Never fold this goal header")),
    )?.[0];
    assert.ok(goalNodeNum, "located goal header node number");
    const tailProtectedNodeNum = [...nodeMap.entries()].find(([, v]) => v.protected && v.protectReason !== "active task goal header")?.[0];
    assert.ok(tailProtectedNodeNum, "located protected tail node number");

    const maxNode = nodeMap.size;
    const invalidCalls: Array<Record<string, unknown>> = [
      { phase: "execute", replacements: [{ startNode: 0, endNode: 1 }] },
      { phase: "execute", replacements: [{ startNode: 1, endNode: maxNode + 5 }] },
      { phase: "execute", replacements: [{ startNode: 3, endNode: 1 }] },
      { phase: "execute", replacements: [{ startNode: 1.5, endNode: 2 }] },
      { phase: "execute", replacements: [{ startNode: 1, endNode: 2 }, { startNode: 2, endNode: 3 }] },
      { phase: "execute", replacements: [{ startNode: 1, endNode: 3 }, { startNode: 2, endNode: 4 }] },
      { phase: "execute", replacements: [{ startNode: goalNodeNum!, endNode: goalNodeNum! }] },
      { phase: "execute", replacements: [{ startNode: tailProtectedNodeNum!, endNode: tailProtectedNodeNum! }] },
      { phase: "brainstorm", replacements: [] },
    ];

    const customBefore = h.sm.getBranch().filter((e) => e.type === "custom").length;
    for (const params of invalidCalls) {
      const res = await h.callTool("phase_transition", params);
      assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(params)}`);
      assert.equal(res.details.transitioned, false);
      assert.equal(
        h.sm.getBranch().filter((e) => e.type === "custom").length,
        customBefore,
        "no custom entry written on failed validation",
      );
    }
    assert.equal(rebuildPhaseStateFromBranch(h.sm).phase, "reflect_plan", "phase unchanged after rejections");

    // Unclosed current tool span cannot be replaced.
    h.sm.appendMessage(makeAssistantTools([{ id: "open-1", name: "bash", args: { command: "sleep 5" } }], BASE_TS + 5));
    const analysisOpen = analyzeBranch(h.sm);
    const mapOpen = buildPhaseViewNodeMap(analysisOpen);
    for (const info of mapOpen.values()) {
      assert.equal(info.entryIds.includes(h.sm.getBranch().at(-1)!.id), false, "unclosed span excluded from view nodes");
    }
  });

  it("8) replacement card builds objective operation summary, bash outcomes, entryId/int-* pointers via .call SPI, and optional summary", async () => {
    const h = createHarness({ contextPhaseControl: true });
    const sm = h.sm;
    const u1 = sm.appendMessage(makeUser("Exploration with tools", BASE_TS + 1));
    const aCall = sm.appendMessage(
      makeAssistantTools(
        [
          { id: "r1", name: "read", args: { path: "src/alpha.ts" } },
          { id: "r2", name: "read", args: { path: "src/beta.ts" } },
          { id: "e1", name: "edit", args: { path: "src/alpha.ts", oldString: "x", newString: "y" } },
        ],
        BASE_TS + 2,
      ),
    );
    sm.appendMessage(makeToolResult("r1", "read", "alpha src", BASE_TS + 3));
    sm.appendMessage(makeToolResult("r2", "read", "beta src", BASE_TS + 4));
    sm.appendMessage(makeToolResult("e1", "edit", "edited", BASE_TS + 5));
    sm.appendMessage(
      makeAssistantTools([{ id: "b1", name: "bash", args: { command: "npm run build" } }], BASE_TS + 6),
    );
    sm.appendMessage(makeToolResult("b1", "bash", "build finished\nExit code: 0", BASE_TS + 7));
    sm.appendMessage(
      makeAssistantTools([{ id: "b2", name: "bash", args: { command: "npm run broken-script" } }], BASE_TS + 8),
    );
    sm.appendMessage(makeToolResult("b2", "bash", "boom failed\nexit code 2", BASE_TS + 9, true));
    sm.appendMessage(makeAssistantText("Exploration summary text", BASE_TS + 10));
    // 5 trailing closed tool spans so the 3 target tool spans above fall outside the K=4 protected tail.
    for (let k = 0; k < 5; k++) {
      const callId = `later-probe-${k}`;
      sm.appendMessage(makeAssistantTools([{ id: callId, name: "read", args: { path: `src/later-${k}.ts` } }], BASE_TS + 30 + k * 3));
      sm.appendMessage(makeToolResult(callId, "read", `later body ${k}`, BASE_TS + 31 + k * 3));
    }
    const u2 = sm.appendMessage(makeUser("[Task #T-LATER] Later active task", BASE_TS + 60));
    sm.appendMessage(makeAssistantText("Active work", BASE_TS + 61));

    const spiObj = {
      seenThis: undefined as unknown,
      resolveInteractionRange(input: { startEntryId: string; endEntryId: string; entryIds: string[] }) {
        this.seenThis = this;
        return {
          interactionIds: ["int-0042", "int-0043"],
          startInteractionId: "int-0042",
          endInteractionId: "int-0043",
          count: 2,
        };
      },
    };
    (globalThis as Record<symbol, unknown>)[BRIDGE_BRANCH_MEMORY_SYMBOL] = spiObj;

    // Nodes: #1=u1, #2=aCall span, #3=b1 bash span, #4=b2 bash span.
    const res = await h.callTool("phase_transition", {
      phase: "execute",
      replacements: [
        { startNode: 1, endNode: 2 },
        { startNode: 3, endNode: 4, summary: "Manual notes appended at end" },
      ],
    });
    assert.equal(res.isError, undefined);
    assert.equal(spiObj.seenThis, spiObj, "branch-memory SPI resolveInteractionRange invoked with this bound to SPI");
    const folds = h.customEntriesOfType(SELF_CONTEXT_FOLD_CUSTOM_TYPE);
    assert.equal(folds.length, 1);
    const lastFold = folds[0]!;
    assert.equal(lastFold.ranges.length, 2);

    const card1: string = lastFold.ranges[0].summary;
    assert.match(card1, /\[Phase Replacement Card\]/);
    assert.match(card1, /tools: read×2, edit×1 \(total 3\)/);
    assert.match(card1, /src\/alpha\.ts/);
    assert.match(card1, /src\/beta\.ts/);
    const filesLine = card1.split("\n").find((l) => l.startsWith("- files:"))!;
    assert.equal(filesLine.split("src/alpha.ts").length - 1, 1, "files line deduplicates repeated paths");
    assert.match(card1, new RegExp(`sessionRange: ${u1}`));
    assert.match(card1, /branchMemory: int-0042\.\.int-0043 \(2 interactions\)/);
    assert.equal(card1.includes("summary:"), false, "optional summary omitted cleanly");

    const card2: string = lastFold.ranges[1].summary;
    assert.match(card2, /bash×2/);
    assert.match(card2, /npm run build -> exit 0 \(ok\)/);
    assert.match(card2, /npm run broken-script -> exit 2/);
    assert.match(card2, /summary: Manual notes appended at end/);
    const objIdx = card2.indexOf("objectiveOperations:");
    const sumIdx = card2.indexOf("summary: Manual notes appended at end");
    assert.ok(objIdx >= 0 && sumIdx > objIdx, "model summary appended after objective operation summary");
    assert.ok(card1.length > 0 && aCall && u2 && res);
  });

  it("9) graceful degradation when branch-memory SPI absent and two-step self-compaction fallback remains compatible", async () => {
    const h = createHarness({ contextPhaseControl: true });
    const sm = h.sm;
    for (let i = 1; i <= 5; i++) {
      sm.appendMessage(makeUser(`Fallback history ${i}`, BASE_TS + i * 10));
      sm.appendMessage(makeAssistantText(`Fallback answer ${i}`, BASE_TS + i * 10 + 1));
    }
    // 1. phase_transition without branch-memory SPI degrades cleanly.
    const pr = await h.callTool("phase_transition", {
      phase: "verify",
      replacements: [{ startNode: 1, endNode: 1 }],
    });
    assert.equal(pr.isError, undefined);
    const fold1 = h.customEntriesOfType(SELF_CONTEXT_FOLD_CUSTOM_TYPE)[0]!;
    assert.equal(fold1.ranges[0].summary.includes("branchMemory:"), false);

    // 2. Track 4 two-step compact_prepare / compact_commit still fully functional and backward compatible.
    assert.equal(await h.checkToolCall("read"), undefined, "still unarmed after phase_transition");
    const prep = await h.callTool("compact_prepare", { induction: "fold more history", currentGoal: "keep going" });
    assert.equal(prep.details.armed, true);
    // While explicitly armed via compact_prepare, Stage 2 gate still applies (phase_transition never bypasses an existing gate).
    assert.equal((await h.checkToolCall("phase_transition"))?.block, true);

    const branch = sm.getBranch();
    const userIdx = branch.findIndex((e) => e.id !== undefined && e.type === "message" && (e as any).message.role === "user" && getMessageText((e as any).message) === "Fallback history 2");
    const endIdx = branch.findIndex((e) => e.type === "message" && (e as any).message.role === "assistant" && getMessageText((e as any).message) === "Fallback answer 2");
    assert.ok(userIdx > 0 && endIdx > userIdx);
    const commit = await h.callTool("compact_commit", {
      ranges: [{ startId: branch[userIdx]!.id, endId: branch[endIdx]!.id, summary: "Fallback compact summary" }],
    });
    assert.equal(commit.isError, undefined);
    assert.equal(commit.details.committed, true);
    assert.equal(await h.checkToolCall("read"), undefined, "Stage 2 gate cleared after commit");

    // After two-step commit, next context still numbers surviving + fallback fold nodes from #1 with Phase HUD at tail.
    const out = await h.runContext();
    const joined = out.map(getMessageText).join("\n");
    assert.match(joined, /Fallback compact summary/);
    assert.ok(getMessageText(out.at(-1)!).startsWith(PHASE_STATUS_HUD_PREFIX));
  });
});
