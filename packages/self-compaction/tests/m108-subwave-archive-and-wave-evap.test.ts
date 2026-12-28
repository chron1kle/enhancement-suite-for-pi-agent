import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import selfCompactionExtension, {
  formatWorkingMemoryLine,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
} from "../src/index.ts";
import {
  estimateWorkingMemory,
  analyzeBranch,
  findArchivableSubwaveTasks,
  isSubwaveSettlementText,
} from "../src/tree-analysis.ts";
import {
  findWaveBoundaryMessageIndexes,
  applyThinkingEvaporation,
} from "../src/thinking-evaporation.ts";

const BASE_TS = 1_700_000_000_000;

function makeUsage(totalTokens = 20): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeUser(text: string, ts = BASE_TS): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function makeAssistantText(text: string, ts = BASE_TS): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(20),
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantWithThinking(thinking: string, text: string, ts = BASE_TS): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "thinking" as any, thinking },
      { type: "text", text },
    ],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(20),
    stopReason: "stop",
    timestamp: ts,
  };
}

function makeAssistantToolCall(
  callId: string,
  name: string,
  args: JsonObject,
  ts = BASE_TS,
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: callId,
        name,
        arguments: args,
      },
    ],
    api: "openai-responses",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(20),
    stopReason: "toolUse",
    timestamp: ts,
  };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  details?: any,
  ts = BASE_TS,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
    ...(details !== undefined ? { details } : {}),
  };
}

function appendClosedToolStep(
  sm: SessionManager,
  id: string,
  toolName: string,
  payload: string,
  details?: any,
  ts = BASE_TS,
): void {
  sm.appendMessage(makeAssistantToolCall(id, toolName, {}, ts));
  sm.appendMessage(makeToolResult(id, toolName, payload, details, ts + 1));
}

function getFoldEntries(sm: SessionManager): Array<{ data: any }> {
  return sm
    .getBranch()
    .filter((e: any) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) as any[];
}

interface Harness {
  sm: SessionManager;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  checkToolCall(toolName: string): Promise<{ block?: boolean; reason?: string } | undefined>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
}

function createHarness(sm: SessionManager): Harness {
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

  selfCompactionExtension(pi);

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
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name} to be registered`);
      return await tool.execute("tc-test", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async checkToolCall(toolName: string) {
      for (const h of handlers.get("tool_call") ?? []) {
        const res = await h({ type: "tool_call", toolCallId: "tc-gate", toolName, input: {} }, makeCtx());
        if (res?.block) return res;
      }
      return undefined;
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const base =
        overrideMessages ??
        sm.buildSessionProjection().messages.filter((m: any) => m.role !== "system");
      let current = base.slice();
      for (const h of handlers.get("context") ?? []) {
        const res = await h({ type: "context", messages: current }, makeCtx());
        if (res?.messages) current = res.messages;
      }
      return current;
    },
  };
}

describe("M10.8 Track 1: Subwave Archive Fast Path and HUD Naming", () => {
  it("identifies all subwave synthetic settlement wake-up variants", () => {
    assert.equal(isSubwaveSettlementText("[Subworker Turn Settled] worker=w1 taskId=T-1"), true);
    assert.equal(isSubwaveSettlementText("[Subworker Aborted] worker=w2 taskId=T-2"), true);
    assert.equal(isSubwaveSettlementText("[Subworker Error] worker=w3 taskId=T-3"), true);
    assert.equal(isSubwaveSettlementText("[Turn #T-4]\nSETTLED with result"), true);
    assert.equal(isSubwaveSettlementText("[Turn #T-5] worker completed: ERROR occurred"), true);
    assert.equal(isSubwaveSettlementText("[Turn #T-6] subtask FAILED during step 2"), true);
    assert.equal(isSubwaveSettlementText("[Turn #T-7] subtask ABORTED by user"), true);
    assert.equal(isSubwaveSettlementText("[Turn #T-8] normal intermediate progress update"), false);
    assert.equal(isSubwaveSettlementText("Random user prompt without settlement header"), false);
  });

  it("finds archivable subwave tasks via closed delegate_task span + settlement wake-up with zero SPI (graceful fallback)", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    // Macro task prompt (protected anchor)
    sm.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++ts));
    // Wave 1: delegate_task T-SUB1
    sm.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-SUB1" }, ++ts));
    sm.appendMessage(makeToolResult("c1", "delegate_task", "Delegated to worker", { taskId: "T-SUB1" }, ++ts));
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-SUB1 finished successfully", ++ts));
    // Disjoint intermediate tool step separating wave 1 from wave 2
    appendClosedToolStep(sm, "mid-step", "read", "inspected config", {}, ++ts);
    // Wave 2: delegate_task T-SUB2
    sm.appendMessage(makeAssistantToolCall("c2", "delegate_task", { taskId: "T-SUB2" }, ++ts));
    sm.appendMessage(makeToolResult("c2", "delegate_task", "Delegated to worker", { taskId: "T-SUB2" }, ++ts));
    sm.appendMessage(makeUser("[Turn #T-SUB2] SETTLED", ++ts));

    // Tail: 4 active tool steps forming the protected tail (K=4)
    for (let i = 0; i < 4; i++) {
      appendClosedToolStep(sm, `tail-${i}`, "bash", "status ok", {}, ++ts);
    }

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const subwaves = findArchivableSubwaveTasks(analysis);
    assert.equal(subwaves.length, 2);
    assert.equal(subwaves[0]!.taskId, "T-SUB1");
    assert.equal(subwaves[1]!.taskId, "T-SUB2");
    assert.equal(subwaves[0]!.kind, "subwave");
  });

  it("vetoes subwave candidates when Bridge SPI reports isTerminal === false", () => {
    const bridgeSymbol = Symbol.for("pi.intersession.bridge.v1");
    const originalSpi = (globalThis as any)[bridgeSymbol];
    try {
      (globalThis as any)[bridgeSymbol] = {
        getTaskArchiveMetadata(taskId: string) {
          if (taskId === "T-SUB1") return { taskId, isTerminal: false, status: "running" };
          return { taskId, isTerminal: true, status: "completed" };
        },
      };

      const sm = SessionManager.inMemory();
      sm.newSession();
      let ts = BASE_TS;
      sm.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++ts));
      sm.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-SUB1" }, ++ts));
      sm.appendMessage(makeToolResult("c1", "delegate_task", "Delegated", {}, ++ts));
      sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-SUB1 finished", ++ts));
      // Protected tail padding (4 complete tool steps)
      for (let i = 0; i < 4; i++) {
        appendClosedToolStep(sm, `tail-${i}`, "read", "ok", {}, ++ts);
      }

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const subwaves = findArchivableSubwaveTasks(analysis);
      assert.equal(subwaves.length, 0, "T-SUB1 should be vetoed because isTerminal is false");
    } finally {
      (globalThis as any)[bridgeSymbol] = originalSpi;
    }
  });

  it("strictly excludes parent [TASK-PROMPT] anchor and protected tail K=4 from subwave archiving", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    // Anchor
    sm.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++ts));
    // Wave whose settlement wake-up falls inside protected tail K=4
    sm.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-SUB-TAIL" }, ++ts));
    sm.appendMessage(makeToolResult("c1", "delegate_task", "Delegated", {}, ++ts));
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-SUB-TAIL", ++ts));
    // Only 2 tool steps after settlement: so settlement falls inside the tail K=4
    appendClosedToolStep(sm, "tail-0", "read", "ok", {}, ++ts);
    appendClosedToolStep(sm, "tail-1", "read", "ok", {}, ++ts);

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const subwaves = findArchivableSubwaveTasks(analysis);
    assert.equal(subwaves.length, 0, "Subwave touching protected tail must be deferred");
  });

  it("packs interleaved parallel subwaves when safe and welds member task IDs and subworkers", async () => {
    const bridgeSymbol = Symbol.for("pi.intersession.bridge.v1");
    const originalSpi = (globalThis as any)[bridgeSymbol];
    try {
      (globalThis as any)[bridgeSymbol] = {
        getSubwaveArchiveCandidates() {
          return [
            {
              taskId: "T-P1",
              worker: "worker-a",
              isTerminal: true,
              status: "completed",
              sessionFile: "/sessions/p1.jsonl",
              artifactPath: "/artifacts/p1.txt",
              subworkers: [{ worker: "worker-a", taskId: "T-P1", status: "completed", sessionFile: "/sessions/p1.jsonl" }],
            },
            {
              taskId: "T-P2",
              worker: "worker-b",
              isTerminal: true,
              status: "completed",
              sessionFile: "/sessions/p2.jsonl",
              artifactPath: "/artifacts/p2.txt",
              subworkers: [{ worker: "worker-b", taskId: "T-P2", status: "completed", sessionFile: "/sessions/p2.jsonl" }],
            },
          ];
        },
      };

      const sm = SessionManager.inMemory();
      sm.newSession();
      let ts = BASE_TS;
      sm.appendMessage(makeUser("[TASK-PROMPT] Master Task", ++ts));
      // Interleaved launches
      sm.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-P1" }, ++ts));
      sm.appendMessage(makeToolResult("c1", "delegate_task", "Delegated P1", {}, ++ts));
      sm.appendMessage(makeAssistantToolCall("c2", "delegate_task", { taskId: "T-P2" }, ++ts));
      sm.appendMessage(makeToolResult("c2", "delegate_task", "Delegated P2", {}, ++ts));
      // Interleaved settlements
      sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-P1", ++ts));
      sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-P2", ++ts));
      // Protected tail padding (4 complete tool steps)
      for (let i = 0; i < 4; i++) {
        appendClosedToolStep(sm, `tail-${i}`, "read", "ok", {}, ++ts);
      }

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
      const subwaves = findArchivableSubwaveTasks(analysis);
      assert.equal(subwaves.length, 1, "Interleaved parallel subwaves must be packed into 1 contiguous range");
      assert.deepEqual(subwaves[0]!.memberTaskIds, ["T-P1", "T-P2"]);

      // Verify archiving via compact_commit({ archiveTasks })
      const h = createHarness(sm);
      // Can reference member taskId T-P2 to archive the packed subwave
      const res = await h.callTool("compact_commit", {
        archiveTasks: [
          {
            taskId: "T-P2",
            status: "completed",
            artifacts: ["/artifacts/p2.txt"],
            keyDecisions: ["Unified parallel wave execution"],
          },
        ],
      });
      assert.equal(res.isError, undefined);
      assert.equal(res.details.committed, true);

      // Verify fold entry
      const folds = getFoldEntries(sm);
      assert.equal(folds.length, 1);
      const data = folds[0]!.data;
      assert.equal(data.version, 2);
      assert.equal(data.stubOnly, undefined);
      assert.match(data.ranges[0].summary, /memberTaskIds: T-P1, T-P2/);
      assert.match(data.ranges[0].summary, /worker-a \| taskId=T-P1/);
      assert.match(data.ranges[0].summary, /worker-b \| taskId=T-P2/);
    } finally {
      (globalThis as any)[bridgeSymbol] = originalSpi;
    }
  });

  it("names archivable subwaves in Working Memory HUD when >= 2 subwaves or estimatedTokens >= 180k", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++ts));
    // Wave 1
    sm.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-S1" }, ++ts));
    sm.appendMessage(makeToolResult("c1", "delegate_task", "Delegated", {}, ++ts));
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-S1", ++ts));
    // Disjoint intermediate step
    appendClosedToolStep(sm, "mid-step", "read", "config ok", {}, ++ts);
    // Wave 2
    sm.appendMessage(makeAssistantToolCall("c2", "delegate_task", { taskId: "T-S2" }, ++ts));
    sm.appendMessage(makeToolResult("c2", "delegate_task", "Delegated", {}, ++ts));
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-S2", ++ts));
    // Tail K=4
    for (let i = 0; i < 4; i++) {
      appendClosedToolStep(sm, `tail-${i}`, "read", "ok", {}, ++ts);
    }

    const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 4 });
    const snap = estimateWorkingMemory(sm, analysis, 1_000_000);
    assert.equal(snap.archivableSubwaveCount, 2);
    const hud = formatWorkingMemoryLine(snap)!;
    assert.match(hud, /archivable=\[#T-S1\(~[^)]+\), #T-S2\(~[^)]+\)\]/);

    // Single subwave below 180k: omitted
    const smSingle = SessionManager.inMemory();
    smSingle.newSession();
    let tsSingle = BASE_TS;
    smSingle.appendMessage(makeUser("[TASK-PROMPT] Parent macro task", ++tsSingle));
    smSingle.appendMessage(makeAssistantToolCall("c1", "delegate_task", { taskId: "T-SINGLE" }, ++tsSingle));
    smSingle.appendMessage(makeToolResult("c1", "delegate_task", "Delegated", {}, ++tsSingle));
    smSingle.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-SINGLE", ++tsSingle));
    for (let i = 0; i < 4; i++) {
      appendClosedToolStep(smSingle, `tail-${i}`, "read", "ok", {}, ++tsSingle);
    }

    const analysisSingle = analyzeBranch(smSingle, undefined, { protectedTailSteps: 4 });
    const snapSingle = estimateWorkingMemory(smSingle, analysisSingle, 1_000_000);
    assert.equal(snapSingle.archivableSubwaveCount, 1);
    const hudSingle = formatWorkingMemoryLine(snapSingle)!;
    assert.doesNotMatch(hudSingle, /archivable=/);

    // Single subwave with >= 180k estimated tokens: named in HUD
    const snapBig = {
      ...snapSingle,
      estimatedTokens: 185_000,
      contextWindow: 1_000_000,
      percent: 18.5,
    };
    const hudBig = formatWorkingMemoryLine(snapBig)!;
    assert.match(hudBig, /archivable=\[#T-SINGLE\(~[^)]+\)\]/);
  });
});

describe("M10.8 Track 2a: Cross-Wave Thinking Evaporation and Tail Clamp", () => {
  it("locates wave boundaries with findWaveBoundaryMessageIndexes", () => {
    const messages = [
      makeUser("[Task #T-ROOT] Start macro task", BASE_TS + 1),
      makeAssistantText("First response", BASE_TS + 2),
      makeUser("[Subworker Turn Settled] taskId=T-SUB1", BASE_TS + 3),
      makeAssistantText("Subwave 1 processed", BASE_TS + 4),
      makeUser("[Turn #T-SUB2] SETTLED", BASE_TS + 5),
      makeAssistantText("Subwave 2 processed", BASE_TS + 6),
    ];

    const bounds = findWaveBoundaryMessageIndexes(messages as AgentMessage[]);
    assert.equal(bounds.activeTaskStartIndex, 0);
    assert.equal(bounds.latestSubwaveSettlementIndex, 4);
    assert.equal(bounds.waveBoundaryIndex, 4);
  });

  it("evaporates thinking from earlier waves while clamping to tail K=6 assistant turns of active wave", () => {
    const sm = SessionManager.inMemory();
    sm.newSession();
    let ts = BASE_TS;
    sm.appendMessage(makeUser("[TASK-PROMPT] Start macro task", ++ts));
    // Wave 1 with thinking
    sm.appendMessage(makeAssistantWithThinking("Wave 1 thinking content", "Wave 1 reply", ++ts));
    // Wave 2 settlement wake-up
    sm.appendMessage(makeUser("[Subworker Turn Settled] taskId=T-WAVE1", ++ts));
    // Wave 2 with 8 assistant messages (each with thinking and toolCall step)
    for (let i = 0; i < 8; i++) {
      sm.appendMessage(
        makeAssistantToolCall(`tc-${i}`, "read", { path: `p-${i}.ts` }, ++ts),
      );
      // Give the assistant message thinking content
      const lastEntry = sm.getBranch().at(-1)!;
      if (lastEntry.type === "message" && lastEntry.message.role === "assistant") {
        lastEntry.message.content.unshift({ type: "thinking" as any, thinking: `Wave 2 thinking ${i}` });
      }
      sm.appendMessage(makeToolResult(`tc-${i}`, "read", `read result ${i}`, undefined, ++ts));
    }

    const analysis = analyzeBranch(sm);
    const messages = sm.buildSessionProjection().messages.filter((m: any) => m.role !== "system");

    const result = applyThinkingEvaporation(messages, analysis, {
      thinkingEvaporation: { enabled: true, keepRecentAssistantTurns: 6 },
    });

    assert.ok(result.evaporatedTokens > 0);
    assert.equal(result.appliedCount, 3); // 1 in Wave 1 + 2 in Wave 2

    // Wave 1 assistant message (index 1) MUST have thinking stripped
    const w1Assistant = result.messages[1] as AssistantMessage;
    assert.equal(
      w1Assistant.content.some((b: any) => b.type === "thinking"),
      false,
      "Earlier wave thinking must be evaporated",
    );

    // Out of 8 assistant messages in wave 2, first 2 (earlier than tail K=6) are stripped,
    // while trailing 6 assistant messages MUST keep their thinking intact (clamp to tail K=6)
    const wave2Assistants = result.messages
      .filter((m: any) => m.role === "assistant")
      .slice(1); // skip wave 1 assistant
    assert.equal(wave2Assistants.length, 8);

    // First 2 in wave 2 stripped
    assert.equal((wave2Assistants[0] as AssistantMessage).content.some((b: any) => b.type === "thinking"), false);
    assert.equal((wave2Assistants[1] as AssistantMessage).content.some((b: any) => b.type === "thinking"), false);

    // Trailing 6 in wave 2 preserved byte-intact
    for (let k = 2; k < 8; k++) {
      const ast = wave2Assistants[k] as AssistantMessage;
      assert.equal(
        ast.content.some((b: any) => b.type === "thinking"),
        true,
        `Trailing assistant turn ${k} must retain thinking intact`,
      );
    }
  });
});
