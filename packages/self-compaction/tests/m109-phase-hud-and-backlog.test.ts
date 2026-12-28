import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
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
  collectHeavyPhaseNodes,
  computePhaseNodeGroups,
  createSelfCompactionExtension,
  findArchivableSubwaveTasks,
  formatHeavyPhaseNodeIndex,
  formatPhaseStatusHud,
  PHASE_STATUS_HUD_PREFIX,
  rebuildPhaseStateFromBranch,
} from "../src/index.ts";

const BASE_TS = 1_900_000_000_000;
const BRIDGE_SYMBOL = Symbol.for("pi.intersession.bridge.v1");

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[BRIDGE_SYMBOL];
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});

function makeUsage(): AssistantMessage["usage"] {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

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
    usage: makeUsage(),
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
    usage: makeUsage(),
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

function createHarness(options: { contextPhaseControl?: boolean } = {}) {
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
      return await tool.execute("tc-phase", params, undefined, undefined, makeCtx() as ExtensionToolContext);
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

describe("M10.9 Track 2 gap 2: [Phase Status] HUD heavy closed-node index", () => {
  it("indexes heavy closed nodes with toolName and ~NNk size while excluding protected tail nodes", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("[TASK-PROMPT] Active macro task", ++ts));
    appendToolStep(sm, "heavy-bash", "bash", "B".repeat(12_200), ++ts);
    appendToolStep(sm, "small-read", "read", "tiny payload", ++ts);
    appendToolStep(sm, "heavy-read", "read", "R".repeat(9_400), ++ts);
    // Protected tail: 4 complete tool steps including a heavy one that must be excluded.
    for (let i = 0; i < 4; i++) {
      appendToolStep(sm, `tail-${i}`, "bash", "T".repeat(i === 0 ? 20_000 : 20), ++ts);
    }

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const groups = computePhaseNodeGroups(analysis, { protectedTailSteps: 4 });
    const heavy = collectHeavyPhaseNodes(analysis, groups);
    assert.equal(heavy.length, 2, "only the 2 heavy non-protected closed nodes are indexed");
    assert.equal(heavy[0]!.toolName, "bash");
    assert.equal(heavy[1]!.toolName, "read");
    assert.equal(heavy.every((h) => groups[h.node - 1]!.info.protected !== true), true);

    const index = formatHeavyPhaseNodeIndex(heavy);
    assert.match(index!, /^heavy=\[#\d+:bash\(~12k\), #\d+:read\(~9k\)\]$/);

    const snapshot = rebuildPhaseStateFromBranch(sm, { protectedTailSteps: 4, analysis });
    const hud = formatPhaseStatusHud(snapshot, groups.length, Date.now(), heavy);
    assert.ok(hud.startsWith(PHASE_STATUS_HUD_PREFIX));
    assert.ok(hud.includes(index!));
    assert.match(hud, /visible_nodes=#1\.\.#\d+/);
    assert.ok(hud.includes(" | tip: call phase_transition"));
  });

  it("completely omits the heavy= field when no closed node meets the size threshold", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("Small prompt", ++ts));
    appendToolStep(sm, "s1", "read", "short", ++ts);
    sm.appendMessage(makeAssistantText("Small answer", ++ts));

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const groups = computePhaseNodeGroups(analysis, { protectedTailSteps: 4 });
    const heavy = collectHeavyPhaseNodes(analysis, groups);
    assert.equal(heavy.length, 0);
    assert.equal(formatHeavyPhaseNodeIndex(heavy), undefined);

    const snapshot = rebuildPhaseStateFromBranch(sm, { protectedTailSteps: 4, analysis });
    const hud = formatPhaseStatusHud(snapshot, groups.length, Date.now(), heavy);
    assert.doesNotMatch(hud, /heavy=/);
  });

  it("surfaces the heavy index in the projected [Phase Status] tail HUD", async () => {
    const h = createHarness({ contextPhaseControl: true });
    let ts = BASE_TS;
    h.sm.appendMessage(makeUser("[TASK-PROMPT] Active macro task", ++ts));
    appendToolStep(h.sm, "h1", "bash", "X".repeat(13_000), ++ts);
    appendToolStep(h.sm, "h2", "read", "Y".repeat(10_000), ++ts);
    // 4 complete tool steps form the protected tail, leaving h1/h2 as closed history nodes.
    for (let i = 0; i < 4; i++) {
      appendToolStep(h.sm, `tail-${i}`, "bash", "ok", ++ts);
    }
    h.sm.appendMessage(makeAssistantText("Working", ++ts));

    const out = await h.runContext();
    const hud = getMessageText(out.at(-1)!);
    assert.ok(hud.startsWith(PHASE_STATUS_HUD_PREFIX));
    assert.match(hud, /heavy=\[#\d+:bash\(~13k\), #\d+:read\(~10k\)\]/);
  });
});

describe("M10.9 Track 2 gap 2: backlog hint on consecutive omitted replacements", () => {
  it("emits a one-line non-blocking hint only on >=2 consecutive omissions under backlog and resets after valid replacements", async () => {
    const h = createHarness({ contextPhaseControl: true });
    let ts = BASE_TS;
    // Terminal historical task with archivable task ID.
    h.sm.appendMessage(makeUser("[Task #T-OLD] Historical work", ++ts));
    h.sm.appendMessage(makeAssistantText("Finished historical work", ++ts));
    // Two heavy closed nodes outside the protected tail.
    appendToolStep(h.sm, "old-1", "bash", "A".repeat(11_000), ++ts);
    appendToolStep(h.sm, "old-2", "read", "B".repeat(9_000), ++ts);
    h.sm.appendMessage(makeUser("[TASK-PROMPT] Current active task", ++ts));
    // 4 complete tool steps form the protected tail, leaving historical nodes foldable.
    for (let i = 0; i < 4; i++) {
      appendToolStep(h.sm, `tail-${i}`, "read", "ok", ++ts);
    }
    h.sm.appendMessage(makeAssistantText("Active work", ++ts));

    const first = await h.callTool("phase_transition", { phase: "execute" });
    assert.equal(first.isError, undefined);
    assert.equal(first.details.transitioned, true);
    assert.equal(first.details.backlogHint, undefined);
    assert.doesNotMatch((first.content[0] as any).text, /Tip \(optional\): pruneable backlog/);

    const second = await h.callTool("phase_transition", { phase: "verify" });
    assert.equal(second.isError, undefined);
    const hint = second.details.backlogHint as string | undefined;
    assert.ok(hint, "hint must be present on 2nd consecutive omission under backlog");
    assert.equal((second.content[0] as any).text.split("\n").at(-1), hint, "hint is the final single line");
    assert.match(hint, /Tip \(optional\): pruneable backlog/);
    assert.match(hint, /#[1-9]\d*/, "points to concrete view node numbers");
    assert.match(hint, /T-OLD/, "points to concrete archivable task ID");
    assert.match(hint, /replacements/);
    assert.match(hint, /archiveTasks/);
    assert.match(hint, /stubToolResults/);

    // Valid replacements reset the omission counter.
    const third = await h.callTool("phase_transition", {
      phase: "reflect_plan",
      replacements: [{ startNode: 1, endNode: 1 }],
    });
    assert.equal(third.isError, undefined);
    assert.equal(third.details.backlogHint, undefined);

    // One omission after reset: no hint yet.
    const fourth = await h.callTool("phase_transition", { phase: "execute" });
    assert.equal(fourth.details.backlogHint, undefined);

    // Two omissions after reset: hint returns.
    const fifth = await h.callTool("phase_transition", { phase: "verify" });
    assert.ok(fifth.details.backlogHint);
  });

  it("triggers purely on ctx >= 120k tokens via buildPhaseBacklogHint without heavy nodes or tasks", () => {
    const h = createHarness({ contextPhaseControl: true });
    h.sm.appendMessage(makeUser("Small prompt", BASE_TS + 1));
    h.sm.appendMessage(makeAssistantText("Small reply", BASE_TS + 2));

    const analysis = analyzeBranch(h.sm);
    const groups = computePhaseNodeGroups(analysis);
    assert.equal(
      buildPhaseBacklogHint({
        analysis,
        groups,
        consecutiveOmittedReplacements: 1,
        estimatedTokens: 150_000,
      }),
      undefined,
    );
    const hint = buildPhaseBacklogHint({
      analysis,
      groups,
      consecutiveOmittedReplacements: 2,
      estimatedTokens: 150_000,
    });
    assert.match(hint!, /ctx ~150k/);
    assert.match(hint!, /Tip \(optional\): pruneable backlog/);
    assert.equal(
      buildPhaseBacklogHint({
        analysis,
        groups,
        consecutiveOmittedReplacements: 2,
        estimatedTokens: 80_000,
        heavyNodes: [],
        archivableTaskIds: [],
      }),
      undefined,
    );
  });

  it("leaves proxy behavior untouched when PI_CONTEXT_PHASE_CONTROL is not enabled", async () => {
    const h = createHarness();
    h.sm.appendMessage(makeUser("Prompt", BASE_TS + 1));
    h.sm.appendMessage(makeAssistantText("Reply", BASE_TS + 2));
    assert.equal(h.tools.has("phase_transition"), false);
    const out = await h.runContext();
    assert.equal(out.some((m) => getMessageText(m).startsWith(PHASE_STATUS_HUD_PREFIX)), false);
  });
});

describe("M10.9 Track 2 gap 4: packed subwave candidate top-level status/goal summary", () => {
  it("refreshes status and goal on the merged packed candidate", () => {
    (globalThis as any)[BRIDGE_SYMBOL] = {
      getSubwaveArchiveCandidates() {
        return [
          {
            taskId: "T-W1",
            worker: "worker-a",
            isTerminal: true,
            status: "completed",
            goal: "Implement archive fast path",
            subworkers: [],
          },
          {
            taskId: "T-W2",
            worker: "worker-b",
            isTerminal: true,
            status: "failed",
            goal: "Verify cross-wave evaporation",
            subworkers: [],
          },
        ];
      },
    };

    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++ts));
    // Interleaved parallel subwaves
    sm.appendMessage(makeAssistantTools([{ id: "c1", name: "delegate_task", args: { taskId: "T-W1" } }], ++ts));
    sm.appendMessage(makeToolResult("c1", "delegate_task", "delegated", ++ts));
    sm.appendMessage(makeAssistantTools([{ id: "c2", name: "delegate_task", args: { taskId: "T-W2" } }], ++ts));
    sm.appendMessage(makeToolResult("c2", "delegate_task", "delegated", ++ts));
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-W1", ++ts));
    sm.appendMessage(makeUser("[Subworker Error] taskId=T-W2", ++ts));
    // Protected tail K=4
    for (let i = 0; i < 4; i++) {
      appendToolStep(sm, `tail-${i}`, "read", "ok", ++ts);
    }

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const packed = findArchivableSubwaveTasks(analysis);
    assert.equal(packed.length, 1);
    const candidate = packed[0]!;
    assert.deepEqual(candidate.memberTaskIds, ["T-W1", "T-W2"]);
    assert.equal(candidate.status, "completed,failed");
    assert.match(candidate.goal!, /Subwave group \(2 tasks: T-W1, T-W2\)/);
    assert.match(candidate.goal!, /Implement archive fast path/);
    assert.match(candidate.goal!, /Verify cross-wave evaporation/);
    assert.equal(candidate.members.length, 2);
  });
});
