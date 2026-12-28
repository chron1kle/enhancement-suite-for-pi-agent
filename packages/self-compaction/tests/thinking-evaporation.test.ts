import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ContextEvent,
  type ContextEventResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyThinkingEvaporation,
  createSelfCompactionExtension,
  findActiveTaskStartMessageIndex,
  isThinkingEvaporationDisabledByEnv,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  stripThinkingBlocksFromAssistantMessage,
  type SelfCompactionOptions,
} from "../src/index.ts";

const THINKING_EVAP_ENV_KEY = "PI_THINKING_EVAPORATION_DISABLED";

// M10.7.1 managed leaf sessions inject PI_CONTEXT_PHASE_CONTROL=1; legacy tests
// assume the default-off phase-control baseline. Isolate per file.
let savedPhaseControlEnv: string | undefined;
before(() => {
  savedPhaseControlEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});
after(() => {
  if (savedPhaseControlEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
  else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseControlEnv;
});

function makeUser(text: string, ts: number): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function makeAssistant(
  content: AssistantMessage["content"],
  ts: number,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ts,
  };
}

function makeToolResult(toolCallId: string, toolName: string, text: string, ts: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}

function hasThinkingBlock(msg: AgentMessage): boolean {
  const content = (msg as unknown as Record<string, unknown>).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "thinking",
  );
}

interface Harness {
  sm: SessionManager;
  tools: Map<string, ToolDefinition<any, any, any>>;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  callTool(name: string, params: Record<string, unknown>): Promise<any>;
  runContext(overrideMessages?: AgentMessage[]): Promise<AgentMessage[]>;
}

function createHarness(
  sm: SessionManager = SessionManager.inMemory(),
  extOptions?: SelfCompactionOptions,
): Harness {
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

  createSelfCompactionExtension(extOptions)(pi);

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
    handlers,
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name}`);
      return await tool.execute("tc-think", params, undefined, undefined, makeCtx() as ExtensionToolContext);
    },
    async runContext(overrideMessages?: AgentMessage[]) {
      const visibleBase =
        overrideMessages ??
        sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      let current = visibleBase.slice();
      for (const h of handlers.get("context") ?? []) {
        const res = (await h({ type: "context", messages: current } as ContextEvent, makeCtx())) as
          | ContextEventResult
          | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
  };
}

describe("cache-preserving two-layer thinking evaporation", () => {
  it("supports env flag predicate and pure stripping helper with empty-text fallback", () => {
    assert.equal(isThinkingEvaporationDisabledByEnv({}), false);
    assert.equal(isThinkingEvaporationDisabledByEnv({ [THINKING_EVAP_ENV_KEY]: "1" }), true);
    assert.equal(isThinkingEvaporationDisabledByEnv({ [THINKING_EVAP_ENV_KEY]: "  TrUe " }), true);
    assert.equal(isThinkingEvaporationDisabledByEnv({ [THINKING_EVAP_ENV_KEY]: "0" }), false);

    // Thinking + text + toolCall preserves text and toolCall verbatim without mutating source
    const mixed = makeAssistant(
      [
        { type: "thinking", thinking: "internal reasoning" },
        { type: "text", text: "Visible answer" },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
      ],
      1001,
      "toolUse",
    );
    const strippedMixed = stripThinkingBlocksFromAssistantMessage(mixed);
    assert.equal(strippedMixed.stripped, true);
    assert.notEqual(strippedMixed.message, mixed);
    assert.equal(hasThinkingBlock(mixed), true, "source message must not be mutated");
    assert.deepEqual((strippedMixed.message as AssistantMessage).content, [
      { type: "text", text: "Visible answer" },
      { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
    ]);

    // Pure thinking message falls back to [{ type: "text", text: "" }]
    const thinkingOnly = makeAssistant([{ type: "thinking", thinking: "only thoughts" }], 1002);
    const strippedOnly = stripThinkingBlocksFromAssistantMessage(thinkingOnly);
    assert.equal(strippedOnly.stripped, true);
    assert.deepEqual((strippedOnly.message as AssistantMessage).content, [{ type: "text", text: "" }]);

    // Assistant without thinking returns the exact same reference
    const plain = makeAssistant([{ type: "text", text: "plain" }], 1003);
    const strippedPlain = stripThinkingBlocksFromAssistantMessage(plain);
    assert.equal(strippedPlain.stripped, false);
    assert.equal(strippedPlain.message, plain);
  });

  it("Layer 1 strips thinking strictly before latest real task boundary, ignores passive/synthetic injections, and keeps active task byte-identical", async () => {
    const h = createHarness();
    let ts = 1000;

    // Task 1 (historical)
    h.sm.appendMessage(makeUser("[TASK-PROMPT] [Task #1] Historical task", ts++));
    const t1ThinkingOnlyId = h.sm.appendMessage(
      makeAssistant([{ type: "thinking", thinking: "task1 pure thinking" }], ts++),
    );
    h.sm.appendMessage(
      makeAssistant(
        [
          { type: "thinking", thinking: "task1 tool reasoning" },
          { type: "toolCall", id: "tc-old", name: "read", arguments: { path: "old.ts" } },
        ],
        ts++,
        "toolUse",
      ),
    );
    h.sm.appendMessage(makeToolResult("tc-old", "read", "old contents", ts++));
    h.sm.appendMessage(
      makeAssistant(
        [
          { type: "thinking", thinking: "task1 final reasoning" },
          { type: "text", text: "Task 1 finished." },
        ],
        ts++,
      ),
    );

    // Task 2 (active) followed by passive injections and synthetic runtime notices
    h.sm.appendMessage(makeUser("[TASK-PROMPT] [Task #2] Active task", ts++));
    h.sm.appendCustomMessageEntry("delegation-mode-context", "passive context", false, undefined);
    h.sm.appendMessage(
      makeAssistant(
        [
          { type: "thinking", thinking: "active step 1 reasoning" },
          { type: "toolCall", id: "tc-live-1", name: "bash", arguments: { command: "ls" } },
        ],
        ts++,
        "toolUse",
      ),
    );
    h.sm.appendMessage(makeToolResult("tc-live-1", "bash", "a.ts", ts++));
    h.sm.appendCustomMessageEntry("delegation-advisory", "[delegation-advisory] hint", true, undefined);
    h.sm.appendMessage(makeUser("[Delegation Control Snapshot] pending=0", ts++));
    h.sm.appendMessage(
      makeAssistant(
        [
          { type: "thinking", thinking: "active step 2 reasoning" },
          { type: "text", text: "Still working on task 2." },
        ],
        ts++,
      ),
    );

    const baseMessages = h.sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    assert.equal(findActiveTaskStartMessageIndex(baseMessages), 5);

    const projected = await h.runContext(baseMessages);
    // Strip trailing [Working Memory] if appended
    const withoutHud =
      projected.at(-1)?.role === "user" &&
      JSON.stringify(projected.at(-1)).includes("[Working Memory]")
        ? projected.slice(0, -1)
        : projected;
    assert.equal(withoutHud.length, baseMessages.length);

    // Historical Task 1 assistants (indices 1, 2, 4): thinking stripped, text/toolCall kept, pure-thinking gets empty text
    assert.deepEqual((withoutHud[1] as AssistantMessage).content, [{ type: "text", text: "" }]);
    assert.deepEqual((withoutHud[2] as AssistantMessage).content, [
      { type: "toolCall", id: "tc-old", name: "read", arguments: { path: "old.ts" } },
    ]);
    assert.deepEqual((withoutHud[4] as AssistantMessage).content, [
      { type: "text", text: "Task 1 finished." },
    ]);

    // Active Task 2 assistants (indices 7, 11): exact object reference equality (byte-identical)
    assert.equal(withoutHud[7], baseMessages[7]);
    assert.equal(withoutHud[11], baseMessages[11]);
    assert.equal(hasThinkingBlock(withoutHud[7]!), true);
    assert.equal(hasThinkingBlock(withoutHud[11]!), true);

    // Source SessionManager entry tree was never mutated
    const rawEntry = h.sm.getEntry(t1ThinkingOnlyId);
    assert.equal(rawEntry?.type, "message");
    if (rawEntry?.type === "message") {
      assert.equal(hasThinkingBlock(rawEntry.message), true);
    }

    // Explicitly turn-triggering custom_message (triggerTurn: true) counts as a new task boundary
    const withTriggered: AgentMessage[] = [
      ...baseMessages,
      {
        role: "custom",
        customType: "orchestrator-dispatch",
        content: "New dispatched task",
        display: true,
        details: { triggerTurn: true },
        timestamp: ts++,
      } as AgentMessage,
      makeAssistant(
        [
          { type: "thinking", thinking: "dispatched task reasoning" },
          { type: "text", text: "Handling dispatch." },
        ],
        ts++,
      ),
    ];
    assert.equal(findActiveTaskStartMessageIndex(withTriggered), baseMessages.length);
    const analysis = analyzeBranch(h.sm);
    const triggeredRes = applyThinkingEvaporation(withTriggered, analysis);
    assert.equal(hasThinkingBlock(triggeredRes.messages[7]!), false);
    assert.equal(hasThinkingBlock(triggeredRes.messages[11]!), false);
    assert.equal(triggeredRes.messages.at(-1), withTriggered.at(-1));
  });

  it("respects options.enabled=false and PI_THINKING_EVAPORATION_DISABLED=1", async () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage(makeUser("Task 1", 1000));
    const oldAsst = makeAssistant([{ type: "thinking", thinking: "keep when disabled" }, { type: "text", text: "done" }], 1001);
    sm.appendMessage(oldAsst);
    sm.appendMessage(makeUser("Task 2", 1002));
    const base = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");

    const hOptOff = createHarness(sm, {
      thinkingEvaporation: { enabled: false },
      workingMemory: { enabled: false },
    });
    const outOptOff = await hOptOff.runContext(base);
    assert.equal(outOptOff[1], base[1]);
    assert.equal(hasThinkingBlock(outOptOff[1]!), true);

    const prevEnv = process.env[THINKING_EVAP_ENV_KEY];
    try {
      process.env[THINKING_EVAP_ENV_KEY] = "1";
      const hEnvOff = createHarness(sm, { workingMemory: { enabled: false } });
      const outEnvOff = await hEnvOff.runContext(base);
      assert.equal(outEnvOff[1], base[1]);
      assert.equal(hasThinkingBlock(outEnvOff[1]!), true);
    } finally {
      if (prevEnv === undefined) delete process.env[THINKING_EVAP_ENV_KEY];
      else process.env[THINKING_EVAP_ENV_KEY] = prevEnv;
    }
  });

  it("Layer 2 records persistent thinkingEvaporation anchor on compact_commit, keeps tail K=6 assistants intact across subsequent hops and reload, and honors rollback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-thinking-evap-"));
    try {
      const sm = SessionManager.create(dir, dir);
      const h = createHarness(sm, { workingMemory: { enabled: false } });
      let ts = 2000;

      // One earlier foldable turn (before the active task)
      const oldU = sm.appendMessage(makeUser("Historical setup", ts++));
      const oldA = sm.appendMessage(
        makeAssistant(
          [
            { type: "thinking", thinking: "setup thought" },
            { type: "text", text: "Setup done." },
          ],
          ts++,
        ),
      );

      // Long active task with 10 assistant turns (a1..a10), all carrying thinking blocks
      const taskStartId = sm.appendMessage(makeUser("[TASK-PROMPT] [Task #LONG] Long single task", ts++));
      const assistantIds: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const callId = `tc-${i}`;
        const content: AssistantMessage["content"] =
          i === 1
            ? [{ type: "thinking", thinking: `thought-${i}` }]
            : [
                { type: "thinking", thinking: `thought-${i}` },
                { type: "toolCall", id: callId, name: "bash", arguments: { command: `cmd-${i}` } },
              ];
        const aId = sm.appendMessage(makeAssistant(content, ts++, i === 1 ? "stop" : "toolUse"));
        assistantIds.push(aId);
        if (i > 1) {
          sm.appendMessage(makeToolResult(callId, "bash", `out-${i}`, ts++));
        }
      }

      // Before compact_commit: Layer 1 strips oldA, while ALL 10 active-task assistants keep thinking byte-identically
      const preBase = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const preProjected = await h.runContext(preBase);
      assert.equal(hasThinkingBlock(preProjected[1]!), false);
      const preAssts = preProjected.filter((m) => m.role === "assistant").slice(1);
      assert.equal(preAssts.length, 10);
      for (const msg of preAssts) {
        assert.equal(hasThinkingBlock(msg), true);
      }

      // Commit fold on historical turn -> records Layer 2 anchor keeping tail K=6 (a5..a10), evicting a1..a4
      const prep = await h.callTool("compact_prepare", { induction: "Fold historical setup" });
      assert.equal(prep.details.armed, true);
      const preCommitLeaf = sm.getLeafId()!;
      const commit = await h.callTool("compact_commit", {
        ranges: [{ startId: oldU, endId: oldA, summary: "Setup archived." }],
      });
      assert.equal(commit.isError, undefined);
      assert.equal(commit.content[0].text.split("\n").length, 4);
      assert.deepEqual(commit.details.thinkingEvaporation, {
        keepRecentAssistantTurns: 6,
        keepFromEntryId: assistantIds[4],
        cutoffEntryId: assistantIds[3],
        taskStartEntryId: taskStartId,
      });

      const foldEntry = sm
        .getBranch()
        .find((e) => e.type === "custom" && e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE);
      assert.ok(foldEntry && foldEntry.type === "custom");
      assert.deepEqual((foldEntry.data as Record<string, unknown>).thinkingEvaporation, {
        keepRecentAssistantTurns: 6,
        keepFromEntryId: assistantIds[4],
        cutoffEntryId: assistantIds[3],
        taskStartEntryId: taskStartId,
      });

      // Immediately after commit: a1..a4 stripped (a1 pure thinking gets empty text fallback), a5..a10 byte-identical
      const postBase = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const postProjected = await h.runContext(postBase);
      const postAssts = postProjected.filter((m) => m.role === "assistant");
      const origPostAssts = postBase.filter((m) => m.role === "assistant").slice(1);
      assert.equal(postAssts.length, 10);
      assert.deepEqual((postAssts[0] as AssistantMessage).content, [{ type: "text", text: "" }]);
      for (let i = 0; i < 4; i++) {
        assert.equal(hasThinkingBlock(postAssts[i]!), false, `a${i + 1} should evaporate`);
      }
      for (let i = 4; i < 10; i++) {
        assert.equal(postAssts[i], origPostAssts[i], `a${i + 1} must remain byte-identical`);
        assert.equal(hasThinkingBlock(postAssts[i]!), true);
      }

      // Subsequent hops (a11, a12) MUST NOT slide the cutoff (KV-Cache preserved until next compact_commit)
      for (let i = 11; i <= 12; i++) {
        const callId = `tc-${i}`;
        sm.appendMessage(
          makeAssistant(
            [
              { type: "thinking", thinking: `thought-${i}` },
              { type: "toolCall", id: callId, name: "bash", arguments: { command: `cmd-${i}` } },
            ],
            ts++,
            "toolUse",
          ),
        );
        sm.appendMessage(makeToolResult(callId, "bash", `out-${i}`, ts++));
      }
      const hopBase = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const hopProjected = await h.runContext(hopBase);
      const hopAssts = hopProjected.filter((m) => m.role === "assistant");
      const origHopAssts = hopBase.filter((m) => m.role === "assistant").slice(1);
      assert.equal(hopAssts.length, 12);
      for (let i = 0; i < 4; i++) {
        assert.equal(hasThinkingBlock(hopAssts[i]!), false);
      }
      for (let i = 4; i < 12; i++) {
        assert.equal(hopAssts[i], origHopAssts[i], `a${i + 1} must stay byte-identical across hops`);
      }

      // Reload from disk via SessionManager.open(): persisted anchor still replays identically
      const sessionFile = sm.getSessionFile()!;
      const reloaded = SessionManager.open(sessionFile, dir);
      const hReloaded = createHarness(reloaded, { workingMemory: { enabled: false } });
      const reloadBase = reloaded.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const reloadProjected = await hReloaded.runContext(reloadBase);
      const reloadAssts = reloadProjected.filter((m) => m.role === "assistant");
      assert.equal(reloadAssts.length, 12);
      for (let i = 0; i < 4; i++) {
        assert.equal(hasThinkingBlock(reloadAssts[i]!), false, `reloaded a${i + 1} stays evaporated`);
      }
      for (let i = 4; i < 12; i++) {
        assert.equal(hasThinkingBlock(reloadAssts[i]!), true, `reloaded a${i + 1} stays intact`);
      }

      // Branch rollback before compact_commit drops the anchor and restores active-task thinking
      sm.branch(preCommitLeaf);
      const rollbackBase = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
      const rollbackProjected = await h.runContext(rollbackBase);
      const rollbackAssts = rollbackProjected.filter((m) => m.role === "assistant").slice(1);
      assert.equal(rollbackAssts.length, 10);
      for (const msg of rollbackAssts) {
        assert.equal(hasThinkingBlock(msg), true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits thinkingEvaporation anchor when active task has <= 6 assistant turns and handles folded keepFromEntryId safely", async () => {
    const h = createHarness(SessionManager.inMemory(), { workingMemory: { enabled: false } });
    let ts = 3000;
    const oldU = h.sm.appendMessage(makeUser("Old", ts++));
    const oldA = h.sm.appendMessage(makeAssistant([{ type: "text", text: "Old reply" }], ts++));
    h.sm.appendMessage(makeUser("Short active task", ts++));
    for (let i = 1; i <= 6; i++) {
      const id = `tc-s-${i}`;
      h.sm.appendMessage(
        makeAssistant(
          [
            { type: "thinking", thinking: `short-${i}` },
            { type: "toolCall", id, name: "read", arguments: { path: `${i}.ts` } },
          ],
          ts++,
          "toolUse",
        ),
      );
      h.sm.appendMessage(makeToolResult(id, "read", "ok", ts++));
    }

    await h.callTool("compact_prepare", { induction: "Fold old" });
    const shortCommit = await h.callTool("compact_commit", {
      ranges: [{ startId: oldU, endId: oldA, summary: "Old archived." }],
    });
    assert.equal(shortCommit.details.thinkingEvaporation, undefined);

    // Folded keepFromEntryId fallback: simulate an anchor pointing at a later-folded entry
    const h2 = createHarness(SessionManager.inMemory(), {
      workingMemory: { enabled: false },
      protectedTailSteps: 2,
    });
    let ts2 = 4000;
    h2.sm.appendMessage(makeUser("Long task", ts2++));
    const ids: string[] = [];
    const resIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const id = `tc-f-${i}`;
      ids.push(
        h2.sm.appendMessage(
          makeAssistant(
            [
              { type: "thinking", thinking: `f-${i}` },
              { type: "toolCall", id, name: "bash", arguments: { command: `c${i}` } },
            ],
            ts2++,
            "toolUse",
          ),
        ),
      );
      resIds.push(h2.sm.appendMessage(makeToolResult(id, "bash", `r${i}`, ts2++)));
    }
    // Fold assistant #3..#4 (where keepFromEntryId points to assistant #3)
    h2.sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
      version: 1,
      batchId: "fold-anchor-resilience",
      createdAt: new Date(ts2++).toISOString(),
      induction: "test anchor resilience",
      ranges: [
        {
          startId: ids[2]!,
          endId: resIds[3]!,
          summary: "Folded 3 and 4.",
          originalEntryCount: 4,
          originalTokens: 100,
          summaryTokens: 10,
        },
      ],
      thinkingEvaporation: {
        keepRecentAssistantTurns: 6,
        keepFromEntryId: ids[2]!,
        cutoffEntryId: ids[1]!,
      },
    });
    const base2 = h2.sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const projected2 = await h2.runContext(base2);
    const assts2 = projected2.filter((m) => m.role === "assistant");
    // Remaining unfolded assistants: #1, #2 (evaporated) and #5, #6, #7, #8 (kept intact)
    assert.equal(assts2.length, 6);
    assert.equal(hasThinkingBlock(assts2[0]!), false);
    assert.equal(hasThinkingBlock(assts2[1]!), false);
    for (let i = 2; i < 6; i++) {
      assert.equal(hasThinkingBlock(assts2[i]!), true);
    }
  });

  it("reflects evaporated thinking tokens in [Working Memory] HUD without double-subtracting after provider usage updates", async () => {
    const sm = SessionManager.inMemory();
    const h = createHarness(sm, { workingMemory: { enabled: true } });
    const hugeThinking = "DEEP_REASONING_TOKEN ".repeat(200);
    let ts = 5000;

    // Task 1: assistant has huge thinking and provider usage recorded BEFORE Task 2 starts.
    sm.appendMessage(makeUser("Task 1", ts++));
    const a1 = makeAssistant(
      [
        { type: "thinking", thinking: hugeThinking },
        { type: "text", text: "Done." },
      ],
      ts++,
    );
    a1.usage = {
      input: 1000,
      output: 1500,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    sm.appendMessage(a1);

    // Task 2 starts -> Layer 1 evaporates a1 thinking; HUD must deduct evaporated tokens immediately!
    sm.appendMessage(makeUser("Task 2", ts++));
    const baseAfterTask2 = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const projectedTask2 = await h.runContext(baseAfterTask2);
    const hudLine1 = JSON.stringify(projectedTask2.at(-1));
    assert.match(hudLine1, /\[Working Memory\]/);
    const match1 = hudLine1.match(/ctx=~([\d.]+)(k?)/);
    assert.ok(match1, `Expected ctx token figure in ${hudLine1}`);
    const hudTokens1 = Number(match1[1]) * (match1[2] === "k" ? 1000 : 1);
    assert.ok(hudTokens1 < 2000, `Expected HUD tokens to drop below 2000 after evaporation, got ${hudTokens1}`);

    // Fresh assistant reply inside Task 2 carries provider usage already reflecting evaporation -> no double-subtract.
    const a2 = makeAssistant([{ type: "text", text: "Working on task 2." }], ts++);
    a2.usage = {
      input: 1200,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    sm.appendMessage(a2);
    const baseAfterReply = sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
    const projectedAfterReply = await h.runContext(baseAfterReply);
    const hudLine2 = JSON.stringify(projectedAfterReply.at(-1));
    assert.match(hudLine2, /ctx=~1\.3k/, `Expected fresh provider usage ~1.3k without double subtraction, got ${hudLine2}`);
  });
});
