import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  applyToolRetention,
  buildTemporaryWorkingMemoryMessage,
  classifyToolResult,
  clearRetentionKvCache,
  computeBranchRetentionSavings,
  createSelfCompactionExtension,
  DEFAULT_CONTROL_TOOL_NAMES,
  DEFAULT_EPHEMERAL_TOOL_NAMES,
  estimateTextTokens,
  estimateWorkingMemory,
  extractLineSnippets,
  extractPayloadText,
  formatTierACompactedText,
  formatTierARetainedText,
  formatWorkingMemoryLine,
  getRetentionKvCacheStats,
  getSyntheticUserPrefixes,
  HEAVY_OUTPUT_MIN_CHARS,
  isExternalUserMessage,
  matchesDirective,
  parseLineRanges,
  parseRetainDirectives,
  RETENTION_KV_MAX_ENTRIES_PER_SESSION,
  RETENTION_KV_MAX_SESSIONS,
  shouldKeepTierAGrace,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SYNTHETIC_USER_HEADER_PATTERNS,
  SYNTHETIC_USER_PREFIXES,
  STUBBED_TOOL_RESULT_MARKER_KEY,
} from "../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

function makeUser(text: string, ts = Date.now()): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function makeAssistantText(
  text: string,
  ts = Date.now(),
  stopReason: AssistantMessage["stopReason"] = "stop",
  usageOverride?: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  const input = usageOverride?.input ?? 0;
  const output = usageOverride?.output ?? 0;
  const cacheRead = usageOverride?.cacheRead ?? 0;
  const cacheWrite = usageOverride?.cacheWrite ?? 0;
  const totalTokens =
    usageOverride?.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ts,
  };
}

function makeAssistantToolCall(
  call: { id: string; name: string; arguments: JsonObject },
  text = "",
  stopReason: AssistantMessage["stopReason"] = "toolUse",
  thinking = "",
  ts = Date.now(),
  usageOverride?: Partial<AssistantMessage["usage"]>,
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (thinking) {
    content.push({ type: "thinking", thinking } as unknown as AssistantMessage["content"][number]);
  }
  if (text) {
    content.push({ type: "text", text });
  }
  content.push({
    type: "toolCall",
    id: call.id,
    name: call.name,
    arguments: call.arguments,
  });

  const input = usageOverride?.input ?? 0;
  const output = usageOverride?.output ?? 0;
  const cacheRead = usageOverride?.cacheRead ?? 0;
  const cacheWrite = usageOverride?.cacheWrite ?? 0;
  const totalTokens =
    usageOverride?.totalTokens ?? input + output + cacheRead + cacheWrite;

  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ts,
  };
}

function makeToolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  ts = Date.now(),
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

function generateLines(count: number, prefix = "line"): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    lines.push(`${prefix} ${i}: payload content item ${i}`);
  }
  return lines.join("\n");
}

describe("Tool Result Selective Retention", () => {
  beforeEach(() => {
    clearRetentionKvCache();
    delete process.env.PI_EPHEMERAL_TOOL_NAMES;
    delete process.env.PI_CONTROL_TOOL_NAMES;
    delete process.env.PI_RETAIN_CONTROL_TOOLS;
    delete process.env.PI_CONTROL_TOOL_PREFIXES;
    delete process.env.PI_RETAIN_CONTROL_PREFIXES;
    delete process.env.PI_TOOL_RETENTION_DISABLED;
  });

  describe("1. Directive parser ([[retain: ...]])", () => {
    it("parses single directive with items, lines, and note", () => {
      const text = "Processing subtasks [[retain: worker_history | items=task-1,task-2 | lines=L2-L4,L7 | note=preserved subtasks]] done.";
      const directives = parseRetainDirectives(text);

      assert.equal(directives.length, 1);
      assert.equal(directives[0].target, "worker_history");
      assert.equal(directives[0].items, "task-1,task-2");
      assert.equal(directives[0].lines, "L2-L4,L7");
      assert.equal(directives[0].note, "preserved subtasks");
      assert.deepEqual(directives[0].lineRanges, [
        { start: 2, end: 4 },
        { start: 7, end: 7 },
      ]);
    });

    it("parses multiple directives in a single assistant message", () => {
      const text = [
        "First check: [[retain: worker_history | note=subtasks checkpoint]]",
        "Also retaining code: [[retain: read | lines=10-25 | note=critical helper]]",
      ].join("\n");

      const directives = parseRetainDirectives(text);
      assert.equal(directives.length, 2);
      assert.equal(directives[0].target, "worker_history");
      assert.equal(directives[0].note, "subtasks checkpoint");
      assert.equal(directives[1].target, "read");
      assert.equal(directives[1].note, "critical helper");
      assert.deepEqual(directives[1].lineRanges, [{ start: 10, end: 25 }]);
    });

    it("is tolerant of whitespace, colon separators, and optional keys", () => {
      const text = "[[retain:   call_abc123  |  items: item1, item2  |  lines: L15-L20, L30  |  note: note text   ]]";
      const directives = parseRetainDirectives(text);

      assert.equal(directives.length, 1);
      assert.equal(directives[0].target, "call_abc123");
      assert.equal(directives[0].items, "item1, item2");
      assert.equal(directives[0].note, "note text");
      assert.deepEqual(directives[0].lineRanges, [
        { start: 15, end: 20 },
        { start: 30, end: 30 },
      ]);
    });

    it("parses bare line ranges without lines= prefix", () => {
      const text = "[[retain: bash | L5-L10 | note=error stack]]";
      const directives = parseRetainDirectives(text);

      assert.equal(directives.length, 1);
      assert.equal(directives[0].target, "bash");
      assert.equal(directives[0].note, "error stack");
      assert.deepEqual(directives[0].lineRanges, [{ start: 5, end: 10 }]);
    });

    it("extracts line snippets with L<n>: labels cleanly", () => {
      const payload = ["alpha", "beta", "gamma", "delta", "theta", "zeta", "eta"].join("\n");
      const snippets = extractLineSnippets(payload, [{ start: 2, end: 4 }, { start: 6, end: 6 }]);

      assert.equal(snippets, ["L2: beta", "L3: gamma", "L4: delta", "L6: zeta"].join("\n"));
    });
  });

  describe("2. Tier A classification & ephemeral handling", () => {
    it("classifies worker_history >600 chars as tier_a", () => {
      assert.equal(classifyToolResult("worker_history", 700, false), "tier_a");
      assert.equal(classifyToolResult("worker_history", 600, false), "tier_c");
      assert.equal(classifyToolResult("worker_history", 200, false), "tier_c");
      assert.equal(classifyToolResult("worker_history", 1500, true), "tier_c"); // isError stays tier_c
    });

    it("supports PI_EPHEMERAL_TOOL_NAMES environment variable override", () => {
      process.env.PI_EPHEMERAL_TOOL_NAMES = "worker_history,custom_ephemeral";
      assert.equal(classifyToolResult("custom_ephemeral", 800, false), "tier_a");
      assert.equal(classifyToolResult("custom_ephemeral", 400, false), "tier_c");
    });

    it("grants 1-hop grace when next assistant has empty visible text and stopReason === 'toolUse'", () => {
      const longHistory = generateLines(30, "task"); // >600 chars
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        // Immediate next assistant emits a tool call without visible text and stopReason = toolUse
        makeAssistantToolCall({ id: "call_read1", name: "read", arguments: { path: "foo.ts" } }, "", "toolUse"),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), true);

      // Running applyToolRetention preserves 100% of payload during 1-hop grace
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), longHistory);
    });

    it("grants 1-hop grace even when assistant includes thinking blocks before tool call", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeAssistantToolCall(
          { id: "call_read1", name: "read", arguments: { path: "foo.ts" } },
          "",
          "toolUse",
          "Thinking through history first...",
        ),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), true);
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
    });

    it("collapses immediately when assistant emits visible non-empty text", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeAssistantText("I inspected the history. Moving on.", Date.now(), "stop"),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), false);

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 1);
      const stub = extractPayloadText((result.messages[2] as ToolResultMessage).content);
      assert.match(stub, /\[ToolResult compacted \(Tier A: worker_history, ~\d+ chars, \d+ lines\); no \[\[retain\]\] directive\]/);
      assert.doesNotMatch(stub, /<[^>]+>/); // Zero XML tags
    });

    it("P2-4: terminal stopReason values error/aborted/length terminate Tier A grace", () => {
      const longHistory = generateLines(30, "task");
      for (const stopReason of ["error", "aborted", "length"] as const) {
        clearRetentionKvCache();
        const withToolCall = makeAssistantToolCall(
          { id: "call_after_err", name: "read", arguments: {} },
          "",
          stopReason,
        );
        const messages: AgentMessage[] = [
          makeUser("run tasks"),
          makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
          makeToolResult("call_wh1", "worker_history", longHistory),
          withToolCall,
        ];
        assert.equal(shouldKeepTierAGrace(messages, 2), false, `stopReason=${stopReason} must terminate grace`);
        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 1);
        assert.match(
          extractPayloadText((result.messages[2] as ToolResultMessage).content),
          /\[ToolResult compacted \(Tier A: worker_history/,
        );
      }
    });

    it("P2-4: undefined stopReason continues grace only when a toolCall content block is present", () => {
      const longHistory = generateLines(30, "task");

      const withToolCall = makeAssistantToolCall({ id: "call_undefined_sr", name: "read", arguments: {} });
      delete (withToolCall as unknown as Record<string, unknown>).stopReason;
      const continueMessages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        withToolCall,
      ];
      assert.equal(shouldKeepTierAGrace(continueMessages, 2), true);
      assert.equal(applyToolRetention(continueMessages).appliedCount, 0);

      clearRetentionKvCache();
      const withoutToolCall = makeAssistantText("Final reply without stopReason", Date.now(), "stop");
      delete (withoutToolCall as unknown as Record<string, unknown>).stopReason;
      const endMessages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh2", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh2", "worker_history", longHistory),
        withoutToolCall,
      ];
      assert.equal(shouldKeepTierAGrace(endMessages, 2), false);
      assert.equal(applyToolRetention(endMessages).appliedCount, 1);
    });

    it("grants same-turn multi-step grace when consecutive assistant messages are toolUse continuations", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeAssistantToolCall({ id: "call_read1", name: "read", arguments: {} }, "", "toolUse"),
        makeToolResult("call_read1", "read", "file content"),
        makeAssistantToolCall({ id: "call_read2", name: "read", arguments: {} }, "", "toolUse"),
        makeToolResult("call_read2", "read", "more content"),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), true);
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), longHistory);
    });

    it("collapses after multi-step toolUse once a final non-toolUse assistant reply appears", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeAssistantToolCall({ id: "call_read1", name: "read", arguments: {} }, "", "toolUse"),
        makeToolResult("call_read1", "read", "file content"),
        makeAssistantToolCall({ id: "call_read2", name: "read", arguments: {} }, "", "toolUse"),
        makeToolResult("call_read2", "read", "more content"),
        makeAssistantText("I inspected the history and files. Moving on.", Date.now(), "stop"),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), false);
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 1);
      assert.match(
        extractPayloadText((result.messages[2] as ToolResultMessage).content),
        /\[ToolResult compacted \(Tier A: worker_history/,
      );
    });

    it("keeps Tier A grace across synthetic notices and custom messages within the same external user turn", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        {
          role: "custom",
          customType: "delegation-advisory",
          content: "[delegation-advisory] consider step 2",
          display: true,
          timestamp: 1,
        } as unknown as AgentMessage,
        makeUser("[Delegation Control Snapshot] pending=1", 2),
        makeAssistantToolCall({ id: "call_read1", name: "read", arguments: {} }, "continuing", "toolUse", "", 3),
        makeToolResult("call_read1", "read", "file content", false, 4),
        makeUser("[Branch Handbook] rules", 5),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), true);
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), longHistory);
    });

    it("collapses immediately when a subsequent external user message starts a new turn", () => {
      const longHistory = generateLines(30, "task");
      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeUser("what is next?"),
      ];

      assert.equal(shouldKeepTierAGrace(messages, 2), false);
      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 1);
    });

    it("preserves retained items, extracted line snippets, and note when [[retain]] matches", () => {
      const lines = [
        "Header status: active",
        "task-1: init database schema",
        "task-2: build migration scripts",
        "task-3: populate seed data",
        "Footer summary: done",
      ];
      while (lines.length < 30) {
        lines.push(`filler item ${lines.length + 1} with extra details`);
      }
      const longPayload = lines.join("\n");

      const messages: AgentMessage[] = [
        makeUser("run tasks"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longPayload),
        makeAssistantText(
          "Reviewing history: [[retain: worker_history | items=task-1,task-2 | lines=L2-L4 | note=preserved migrations]]",
        ),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 1);
      const stub = extractPayloadText((result.messages[2] as ToolResultMessage).content);

      assert.match(stub, /\[ToolResult retained \(Tier A: worker_history \| items=task-1,task-2 \| note=preserved migrations\)\]/);
      assert.match(stub, /L2: task-1: init database schema/);
      assert.match(stub, /L3: task-2: build migration scripts/);
      assert.match(stub, /L4: task-3: populate seed data/);
      assert.doesNotMatch(stub, /filler item 15/);
      assert.doesNotMatch(stub, /<[^>]+>/);
    });

    it("pins stub text in KV cache write-once so subsequent hops remain byte-for-byte identical", () => {
      const longHistory = generateLines(30, "task");
      const sessionKey = "session_test_pin";

      const hop1Messages: AgentMessage[] = [
        makeUser("step 1"),
        makeAssistantToolCall({ id: "call_wh1", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh1", "worker_history", longHistory),
        makeAssistantText("Hop 1 complete without retain directive."),
      ];

      const resHop1 = applyToolRetention(hop1Messages, { sessionKey });
      const stub1 = extractPayloadText((resHop1.messages[2] as ToolResultMessage).content);
      assert.match(stub1, /no \[\[retain\]\] directive/);

      // Hop 2 tries to inject a directive later for the same toolCallId
      const hop2Messages: AgentMessage[] = [
        ...hop1Messages,
        makeAssistantText("Hop 2 adding directive: [[retain: worker_history | note=too late!]]"),
      ];

      const resHop2 = applyToolRetention(hop2Messages, { sessionKey });
      const stub2 = extractPayloadText((resHop2.messages[2] as ToolResultMessage).content);

      // Must be byte-for-byte identical to hop1 stub!
      assert.equal(stub1, stub2);
    });
  });

  describe("3. Tier B abolition: regular tool outputs stay verbatim across turns", () => {
    it("classifies only ephemeral inspect tools as Tier A; all regular outputs are Tier C", () => {
      assert.equal(classifyToolResult("worker_history", 50_000, false), "tier_a");
      assert.equal(classifyToolResult("read", 50_000, false), "tier_c");
      assert.equal(classifyToolResult("bash", 20_000, false), "tier_c");
      assert.equal(classifyToolResult("grep", 9_000, false), "tier_c");
      assert.equal(classifyToolResult("worker_history", 50_000, true), "tier_c");
    });

    it("keeps >8000 char regular toolResult intact in the open turn with no reminder injection", () => {
      const hugeRead = generateLines(350, "export function helper"); // >8000 chars
      assert(hugeRead.length > 8000);

      const messages: AgentMessage[] = [
        makeUser("read source file"),
        makeAssistantToolCall({ id: "call_r1", name: "read", arguments: { path: "big.ts" } }),
        makeToolResult("call_r1", "read", hugeRead),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(result.messages.length, messages.length, "no synthetic [Notice:] reminder may be appended");
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeRead);
      assert.doesNotMatch(JSON.stringify(result.messages), /\[Notice: Large tool output detected/);
    });

    it("never collapses settled >24000 char regular toolResult across real user turns", () => {
      const hugeRead = generateLines(700, "code_line");
      assert(hugeRead.length > 24_000);
      const messages: AgentMessage[] = [
        makeUser("turn 1: read file"),
        makeAssistantToolCall({ id: "call_r1", name: "read", arguments: { path: "big.ts" } }),
        makeToolResult("call_r1", "read", hugeRead),
        makeAssistantText("Read completed."),
        makeUser("turn 2: next task starts"),
        makeAssistantText("Working on turn 2."),
        makeUser("turn 3: another task"),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(result.messages.length, messages.length);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeRead);
      assert.doesNotMatch(JSON.stringify(result.messages), /\[Notice: Large tool output detected/);
    });

    it("does not collapse regular tool outputs even when a [[retain]] directive is emitted", () => {
      const hugeBash = generateLines(300, "log_entry");
      const messages: AgentMessage[] = [
        makeUser("turn 1: run test suite"),
        makeAssistantToolCall({ id: "call_b1", name: "bash", arguments: { command: "npm test" } }),
        makeToolResult("call_b1", "bash", hugeBash),
        makeAssistantText("Found issue: [[retain: bash | lines=L50-L52 | note=test failure stack]]"),
        makeUser("turn 2: please fix it"),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeBash);
    });

    it("keeps <= 24000 char non-Tier-A outputs verbatim (Tier C untouched)", () => {
      const mediumRead = generateLines(100, "line");
      assert(mediumRead.length < 8000);

      const messages: AgentMessage[] = [
        makeUser("turn 1"),
        makeAssistantToolCall({ id: "call_r1", name: "read", arguments: {} }),
        makeToolResult("call_r1", "read", mediumRead),
        makeUser("turn 2"),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), mediumRead);
    });
  });

  describe("4. Tier C control tools & error preservation", () => {
    it("preserves control tools untouched regardless of length (>8000 chars)", () => {
      const controlTools = [
        "edit",
        "write",
        "apply_patch",
        "delegate_task",
        "worker_bind",
        "worker_unbind",
        "worker_model",
        "worker_answer",
        "task_steer",
        "task_abort",
        "advisory_steer",
        "ask_user",
        "bg_run",
        "bg_status",
        "bg_stop",
        "handbook_update",
        "memory_query",
        "compact_prepare",
        "compact_commit",
      ];

      const hugeOutput = generateLines(350, "control_payload"); // >8000 chars

      for (const tool of controlTools) {
        assert.equal(classifyToolResult(tool, hugeOutput.length, false), "tier_c");

        const messages: AgentMessage[] = [
          makeUser("execute control"),
          makeAssistantToolCall({ id: `call_${tool}`, name: tool, arguments: {} }),
          makeToolResult(`call_${tool}`, tool, hugeOutput),
          makeUser("next turn"),
        ];

        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 0);
        assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeOutput);
      }
    });

    it("preserves isError === true outputs untouched regardless of tool name or length", () => {
      const hugeError = generateLines(350, "error_trace");
      const messages: AgentMessage[] = [
        makeUser("turn 1"),
        makeAssistantToolCall({ id: "call_err", name: "read", arguments: {} }),
        makeToolResult("call_err", "read", hugeError, true), // isError = true
        makeUser("turn 2"),
      ];

      const result = applyToolRetention(messages);
      assert.equal(result.appliedCount, 0);
      assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeError);
    });
  });

  describe("5. Working Memory token calculation subtraction in tree-analysis.ts", () => {
    it("subtracts Tier A compacted token savings from estimateWorkingMemory", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();

      // Add user turn
      sm.appendMessage(makeUser("hello task"));

      // Add assistant calling worker_history
      sm.appendMessage(makeAssistantToolCall({ id: "call_wh", name: "worker_history", arguments: {} }));

      // Add large worker_history toolResult (>600 chars, ~30 lines)
      const historyPayload = generateLines(30, "history_item");
      sm.appendMessage(makeToolResult("call_wh", "worker_history", historyPayload));

      // Add assistant finishing with text (grace expired)
      sm.appendMessage(makeAssistantText("History checked. Moving to next phase."));

      const analysis = analyzeBranch(sm);
      const snapshot = estimateWorkingMemory(sm, analysis);

      // Snapshot fields
      assert.equal(typeof snapshot.estimatedTokens, "number");
      assert.equal(snapshot.contextTokens, snapshot.estimatedTokens);
      assert.equal(typeof snapshot.projectedTokens, "number");

      // Verify that savings were computed and applied
      const rawSavings = computeBranchRetentionSavings(analysis);
      assert.equal(rawSavings.size, 1);
      const saved = Array.from(rawSavings.values())[0];
      assert(saved > 100, `Expected savings > 100, got ${saved}`);

      // When tool retention is disabled, estimateWorkingMemory reflects un-compacted tokens
      process.env.PI_TOOL_RETENTION_DISABLED = "1";
      const uncompactedSnapshot = estimateWorkingMemory(sm, analysis);
      delete process.env.PI_TOOL_RETENTION_DISABLED;

      assert(
        snapshot.estimatedTokens < uncompactedSnapshot.estimatedTokens,
        `Expected ${snapshot.estimatedTokens} < ${uncompactedSnapshot.estimatedTokens}`,
      );
      assert(
        snapshot.projectedTokens! < uncompactedSnapshot.projectedTokens!,
        `Expected ${snapshot.projectedTokens} < ${uncompactedSnapshot.projectedTokens}`,
      );
    });

    it("never subtracts retention savings for regular tool outputs (Tier B abolished)", () => {
      const sm = SessionManager.inMemory();
      sm.newSession();

      // Turn 1
      sm.appendMessage(makeUser("turn 1: read file"));
      sm.appendMessage(makeAssistantToolCall({ id: "call_r", name: "read", arguments: {} }));
      const hugeRead = generateLines(700, "content_line"); // >24000 chars
      sm.appendMessage(makeToolResult("call_r", "read", hugeRead));
      sm.appendMessage(makeAssistantText("File read."));

      // Turn 2
      sm.appendMessage(makeUser("turn 2: perform operations"));
      sm.appendMessage(makeAssistantToolCall({ id: "call_edit", name: "edit", arguments: {} }));
      sm.appendMessage(makeToolResult("call_edit", "edit", "edited OK"));
      sm.appendMessage(makeAssistantText("Edit completed."));

      const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
      const snapshot = estimateWorkingMemory(sm, analysis);

      const savings = computeBranchRetentionSavings(analysis);
      assert.equal(savings.size, 0, "regular tool outputs produce no Tier B savings");
      assert.equal(snapshot.heavyOutputCount, 1, "heavy read is reported objectively in the HUD snapshot");
      assert.ok(snapshot.heavyOutputTokens > 1000);

      process.env.PI_TOOL_RETENTION_DISABLED = "1";
      const uncompactedSnapshot = estimateWorkingMemory(sm, analysis);
      delete process.env.PI_TOOL_RETENTION_DISABLED;

      assert.equal(snapshot.estimatedTokens, uncompactedSnapshot.estimatedTokens);
      assert.equal(snapshot.compressibleEstimatedTokens, uncompactedSnapshot.compressibleEstimatedTokens);
    });
  });

  describe("6. Pure mechanism & forbidden literals scan", () => {
    it("confirms zero forbidden words, private role/model names or personal paths across all files in src/", () => {
      const files = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith(".ts"));
      assert(files.length > 0, "Expected .ts files in src");

      const forbiddenLiterals = [
        "daemon",
        "orchestrator",
        "proxy",
        "claude",
        "sonnet",
        "opus",
        "gpt-4",
        "gpt-5",
        "deepseek",
        "qwen",
      ];

      for (const file of files) {
        const filePath = path.join(SRC_DIR, file);
        const content = fs.readFileSync(filePath, "utf-8");

        for (const word of forbiddenLiterals) {
          const regex = new RegExp(`\\b${word}\\b`, "i");
          assert(
            !regex.test(content),
            `Found forbidden literal "${word}" in ${file}`,
          );
        }

        // Verify zero personal paths
        assert(!content.includes("C:\\Users\\"), `Found personal Windows user path in ${file}`);
        assert(!content.includes("D:/repos/"), `Found hardcoded repo path in ${file}`);
        assert(!content.includes("D:/workspace/"), `Found hardcoded workspace path in ${file}`);
        assert(!content.includes("/home/"), `Found personal Linux user path in ${file}`);
      }

      // Verify that all retention templates produce zero XML tags
      const compactedShell = formatTierACompactedText("worker_history", 1200, 30);
      assert.doesNotMatch(compactedShell, /<[^>]+>/, "Tier A compacted shell must not contain XML tags");

      const retainedShell = formatTierARetainedText("worker_history", {
        target: "worker_history",
        note: "keep",
        raw: "[[retain: worker_history | note=keep]]",
      });
      assert.doesNotMatch(retainedShell, /<[^>]+>/, "Tier A retained shell must not contain XML tags");
    });
  });

  describe("7. SC_WT audit regressions (P1-13, P1-14, P2-20)", () => {
    describe("P1-13: directional & scoped [[retain]] matching", () => {
      it("matches directives only when emitted after the toolResult index", () => {
        const directive = parseRetainDirectives("[[retain: worker_history | note=x]]")[0];
        assert.equal(
          matchesDirective(directive, "worker_history", "call_1", "payload", undefined, {
            directiveIndex: 1,
            toolResultIndex: 2,
          }),
          false,
        );
        assert.equal(
          matchesDirective(directive, "worker_history", "call_1", "payload", undefined, {
            directiveIndex: 3,
            toolResultIndex: 2,
          }),
          true,
        );
      });

      it("never lets an earlier-turn [[retain: worker_history]] hijack a later worker_history call", () => {
        const historyA = generateLines(30, "turn_one_history");
        const historyB = generateLines(30, "turn_two_history");

        const messages: AgentMessage[] = [
          makeUser("turn 1: read history"),
          makeAssistantToolCall({ id: "call_wh_t1", name: "worker_history", arguments: { worker: "leaf" } }),
          makeToolResult("call_wh_t1", "worker_history", historyA),
          makeAssistantText("Turn 1: [[retain: worker_history | lines=L2-L3 | note=turn-one-old]]"),
          makeUser("turn 2: read history again"),
          makeAssistantToolCall({ id: "call_wh_t2", name: "worker_history", arguments: { worker: "leaf" } }),
          makeToolResult("call_wh_t2", "worker_history", historyB),
          makeAssistantText("Turn 2 complete."),
        ];

        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 2);

        const stubA = extractPayloadText((result.messages[2] as ToolResultMessage).content);
        const stubB = extractPayloadText((result.messages[6] as ToolResultMessage).content);

        assert.match(stubA, /note=turn-one-old/);
        assert.match(stubA, /L2: turn_one_history 2:/);
        assert.match(stubB, /no \[\[retain\]\] directive/);
        assert.doesNotMatch(stubB, /turn-one-old/);
      });

      it("scopes bare toolName fallback to the same turn so a new directive cannot hijack an old result", () => {
        const messages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({ id: "call_wh_old", name: "worker_history", arguments: {} }),
          makeToolResult("call_wh_old", "worker_history", generateLines(30, "old_history")),
          makeAssistantText("Turn 1 done."),
          makeUser("turn 2"),
          makeAssistantToolCall({ id: "call_wh_new", name: "worker_history", arguments: {} }),
          makeToolResult("call_wh_new", "worker_history", generateLines(30, "new_history")),
          makeAssistantText("Turn 2: [[retain: worker_history | lines=L2-L3 | note=turn-two-new]]"),
        ];

        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 2);

        const stubOld = extractPayloadText((result.messages[2] as ToolResultMessage).content);
        const stubNew = extractPayloadText((result.messages[6] as ToolResultMessage).content);

        assert.match(stubOld, /no \[\[retain\]\] directive/);
        assert.doesNotMatch(stubOld, /turn-two-new/);
        assert.match(stubNew, /note=turn-two-new/);
      });

      it("prefers items tokens matched against result metadata and never falls back to bare toolName when items misses", () => {
        const payload = generateLines(30, "history_payload");
        assert.equal(payload.toLowerCase().includes("e1"), false, "fixture payload must not contain the item token");

        const matchingMessages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({
            id: "call_meta_e1",
            name: "worker_history",
            arguments: { worker: "leaf", entryId: "e1" },
          }),
          makeToolResult("call_meta_e1", "worker_history", payload),
          makeAssistantText("[[retain: worker_history | items=entryId=e1 | lines=L2-L3 | note=entry-e1]]"),
        ];
        const matched = applyToolRetention(matchingMessages);
        const matchedStub = extractPayloadText((matched.messages[2] as ToolResultMessage).content);
        assert.match(matchedStub, /note=entry-e1/);
        assert.match(matchedStub, /L2: history_payload 2:/);

        const missingMessages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({
            id: "call_meta_e2",
            name: "worker_history",
            arguments: { worker: "leaf", entryId: "e2" },
          }),
          makeToolResult("call_meta_e2", "worker_history", payload),
          makeAssistantText("[[retain: worker_history | items=entryId=e1 | lines=L2-L3 | note=entry-e1]]"),
        ];
        const missing = applyToolRetention(missingMessages);
        const missingStub = extractPayloadText((missing.messages[2] as ToolResultMessage).content);
        assert.match(missingStub, /no \[\[retain\]\] directive/);
        assert.doesNotMatch(missingStub, /note=entry-e1/);
      });

      it("matches an explicit toolCallId target to its exact result only", () => {
        const messages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({ id: "call_id_a", name: "worker_history", arguments: {} }),
          makeToolResult("call_id_a", "worker_history", generateLines(30, "first_hist")),
          makeAssistantToolCall({ id: "call_id_b", name: "worker_history", arguments: {} }),
          makeToolResult("call_id_b", "worker_history", generateLines(30, "second_hist")),
          makeAssistantText("[[retain: call_id_b | lines=L2-L3 | note=only-b]]"),
        ];

        const result = applyToolRetention(messages);
        const stubA = extractPayloadText((result.messages[2] as ToolResultMessage).content);
        const stubB = extractPayloadText((result.messages[4] as ToolResultMessage).content);

        assert.match(stubA, /no \[\[retain\]\] directive/);
        assert.match(stubB, /note=only-b/);
      });
    });

    describe("P1-13: explicit L<n>: line extraction", () => {
      it("extracts explicit L<n>: labels without header shift or double prefix", () => {
        const payload = [
          "leaf (1/1 matched, total 3):",
          "[4] 2026-01-01T00:00:00Z (assistant,stop=stop)",
          "L1: first body line",
          "L2: second body line",
          "L3: third body line",
        ].join("\n");

        assert.equal(
          extractLineSnippets(payload, [{ start: 1, end: 3 }]),
          ["L1: first body line", "L2: second body line", "L3: third body line"].join("\n"),
        );
        const partial = extractLineSnippets(payload, [{ start: 2, end: 10 }]);
        assert.equal(partial, ["L2: second body line", "L3: third body line"].join("\n"));
        assert.doesNotMatch(partial, /L2: L2:/);

        // Fallback: no explicit labels -> physical 1-based lines
        assert.equal(extractLineSnippets("alpha\nbeta\ngamma", [{ start: 2, end: 2 }]), "L2: beta");
      });

      it("uses explicit L<n>: labels when collapsing a worker_history single-entry payload", () => {
        const body: string[] = [];
        for (let i = 1; i <= 60; i++) {
          body.push(`L${i}: body line ${i} ${"payload ".repeat(24)}`);
        }
        const payload = [
          "leaf (1/1 matched, total 3):",
          "[4] 2026-01-01T00:00:00Z (assistant,stop=stop)",
          ...body,
          "[[retain: worker_history | items=entryId=e1 | lines=L1-L60 | note=history]]",
        ].join("\n");
        assert.ok(payload.length > 8000);

        const directive = parseRetainDirectives("[[retain: worker_history | lines=L5-L6 | note=explicit labels]]")[0];
        const snippets = extractLineSnippets(payload, directive.lineRanges ?? []);
        const retained = formatTierARetainedText("worker_history", directive, snippets);
        const snippetSection = retained.split("\n").slice(1).join("\n");

        assert.match(snippetSection, /L5: body line 5/);
        assert.match(snippetSection, /L6: body line 6/);
        assert.doesNotMatch(snippetSection, /L5: L5:/);
        assert.doesNotMatch(snippetSection, /leaf \(1\/1 matched/);
        assert.match(retained, /note=explicit labels/);
      });
    });

    describe("P1-13: bounded KV-cache & lifecycle cleanup", () => {
      const longHistory = generateLines(20, "hist");

      function runTierA(sessionKey: string, toolCallId: string, directiveText?: string): AgentMessage[] {
        const messages: AgentMessage[] = [
          makeUser("turn"),
          makeAssistantToolCall({ id: toolCallId, name: "worker_history", arguments: {} }),
          makeToolResult(toolCallId, "worker_history", longHistory),
          makeAssistantText(directiveText ?? "done"),
        ];
        return applyToolRetention(messages, { sessionKey }).messages;
      }

      it("bounds per-session KV-cache entries with LRU eviction", () => {
        assert.ok(longHistory.length > 600);

        const first = runTierA("sess_lru_entries", "call_lru_0");
        assert.match(
          extractPayloadText((first[2] as ToolResultMessage).content),
          /no \[\[retain\]\] directive/,
        );

        for (let i = 1; i <= RETENTION_KV_MAX_ENTRIES_PER_SESSION; i++) {
          runTierA("sess_lru_entries", `call_lru_${i}`);
        }

        const stats = getRetentionKvCacheStats();
        assert.equal(stats.sessions, 1);
        assert.equal(stats.entries, RETENTION_KV_MAX_ENTRIES_PER_SESSION);

        // The oldest entry was evicted: a later directive now recomputes a fresh stub.
        const rerun = runTierA(
          "sess_lru_entries",
          "call_lru_0",
          "[[retain: worker_history | note=evicted-recompute]]",
        );
        assert.match(
          extractPayloadText((rerun[2] as ToolResultMessage).content),
          /note=evicted-recompute/,
        );
      });

      it("bounds the number of sessions tracked in the KV-cache", () => {
        for (let s = 0; s < RETENTION_KV_MAX_SESSIONS + 5; s++) {
          runTierA(`sess_lru_${s}`, `call_s_${s}`);
        }
        const stats = getRetentionKvCacheStats();
        assert.equal(stats.sessions, RETENTION_KV_MAX_SESSIONS);
        assert.equal(stats.entries, RETENTION_KV_MAX_SESSIONS);
      });

      it("clears the session KV-cache on session_before_switch and session_shutdown in full mode", () => {
        const prevSelf = process.env.PI_SELF_COMPACTION_DISABLED;
        delete process.env.PI_SELF_COMPACTION_DISABLED;
        try {
          const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
          const pi = {
            registerTool() {},
            registerCommand() {},
            on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
              const list = handlers.get(event) ?? [];
              list.push(handler);
              handlers.set(event, list);
              return () => {};
            },
            appendEntry() {},
            setActiveTools() {},
          } as unknown as ExtensionAPI;

          createSelfCompactionExtension()(pi);

          const sessionKey = "sess_cleanup_full";
          const ctx = { sessionManager: { getSessionId: () => sessionKey } };

          runTierA(sessionKey, "call_cleanup_1");
          assert.ok(getRetentionKvCacheStats().entries > 0);
          for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
          assert.equal(getRetentionKvCacheStats().entries, 0);

          runTierA(sessionKey, "call_cleanup_2");
          assert.ok(getRetentionKvCacheStats().entries > 0);
          for (const handler of handlers.get("session_before_switch") ?? []) handler({}, ctx);
          assert.equal(getRetentionKvCacheStats().entries, 0);
        } finally {
          if (prevSelf === undefined) delete process.env.PI_SELF_COMPACTION_DISABLED;
          else process.env.PI_SELF_COMPACTION_DISABLED = prevSelf;
        }
      });
    });

    describe("P1-14: estimateWorkingMemory & retention alignment", () => {
      it("produces no Tier B savings after a new external user turn follows a huge regular read", () => {
        const sm = SessionManager.inMemory();
        sm.newSession();
        sm.appendMessage(makeUser("turn 1: read file"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_big_read", name: "read", arguments: { path: "big.ts" } }));
        const hugeRead = generateLines(700, "content_line");
        sm.appendMessage(makeToolResult("call_big_read", "read", hugeRead));
        sm.appendMessage(makeAssistantText("Read complete.", Date.now(), "stop", { input: 20_000, output: 500 }));
        sm.appendMessage(makeUser("turn 2: continue"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_follow_bash", name: "bash", arguments: { command: "ls" } }));
        sm.appendMessage(makeToolResult("call_follow_bash", "bash", "ok"));
        sm.appendMessage(makeUser("turn 3"));

        const analysis = analyzeBranch(sm, undefined, { protectedTailSteps: 1 });
        const savings = computeBranchRetentionSavings(analysis);
        assert.equal(savings.size, 0);

        const snapshot = estimateWorkingMemory(sm, analysis);
        process.env.PI_TOOL_RETENTION_DISABLED = "1";
        const uncompacted = estimateWorkingMemory(sm, analysis);
        delete process.env.PI_TOOL_RETENTION_DISABLED;

        assert.equal(snapshot.usedProviderUsage, true);
        assert.equal(uncompacted.estimatedTokens, snapshot.estimatedTokens);
        assert.equal(snapshot.heavyOutputCount, 1);
      });

      it("subtracts Tier A savings newly triggered after latestUsageIndex grace expires", () => {
        const sm = SessionManager.inMemory();
        sm.newSession();
        sm.appendMessage(makeUser("turn 1: pull history"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_wh_grace", name: "worker_history", arguments: {} }));
        const longHistory = generateLines(30, "history_item");
        sm.appendMessage(makeToolResult("call_wh_grace", "worker_history", longHistory));
        // Assistant with real usage while the Tier A result is still inside its 1-hop grace.
        sm.appendMessage(
          makeAssistantToolCall(
            { id: "call_follow_read", name: "read", arguments: { path: "a.ts" } },
            "",
            "toolUse",
            "",
            Date.now(),
            { input: 5_000, output: 200 },
          ),
        );
        sm.appendMessage(makeToolResult("call_follow_read", "read", "file content"));
        sm.appendMessage(makeAssistantText("All done."));

        const analysis = analyzeBranch(sm);
        const savings = computeBranchRetentionSavings(analysis);
        assert.equal(savings.size, 1);
        const saved = Array.from(savings.values())[0];
        assert.ok(saved > 100, `Expected saved > 100, got ${saved}`);

        const snapshot = estimateWorkingMemory(sm, analysis);
        process.env.PI_TOOL_RETENTION_DISABLED = "1";
        const uncompacted = estimateWorkingMemory(sm, analysis);
        delete process.env.PI_TOOL_RETENTION_DISABLED;

        assert.equal(snapshot.usedProviderUsage, true);
        assert.equal(uncompacted.estimatedTokens - snapshot.estimatedTokens, saved);
      });

      it("does not double-subtract entries already compacted at latestUsageIndex", () => {
        const sm = SessionManager.inMemory();
        sm.newSession();
        sm.appendMessage(makeUser("turn 1"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_wh_usage", name: "worker_history", arguments: {} }));
        const longHistory = generateLines(30, "content_line");
        sm.appendMessage(makeToolResult("call_wh_usage", "worker_history", longHistory));
        sm.appendMessage(makeUser("turn 2"));
        sm.appendMessage(makeAssistantText("Turn 2 reply", Date.now(), "stop", { input: 9_000, output: 500 }));

        const analysis = analyzeBranch(sm);
        const savings = computeBranchRetentionSavings(analysis);
        assert.equal(savings.size, 1);
        assert.ok(Array.from(savings.values())[0] > 100);

        const snapshot = estimateWorkingMemory(sm, analysis);
        assert.equal(snapshot.usedProviderUsage, true);
        assert.equal(snapshot.estimatedTokens, 9_500);
      });

      it("reads KV-pinned Tier A stubs in computeBranchRetentionSavings for byte-for-byte parity", () => {
        const sessionKey = "session_kv_parity";
        const longHistory = generateLines(30, "line");
        const directiveText = "[[retain: worker_history | lines=L5-L8 | note=late directive]]";
        const hop1Messages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({ id: "call_parity", name: "worker_history", arguments: {} }),
          makeToolResult("call_parity", "worker_history", longHistory),
          makeAssistantText(`Notes: ${directiveText}`),
          makeUser("turn 2"),
        ];
        const hop1 = applyToolRetention(hop1Messages, { sessionKey });
        const pinnedStub = extractPayloadText((hop1.messages[2] as ToolResultMessage).content);
        assert.match(pinnedStub, /Retained snippets|note=late directive/);

        const sm = SessionManager.inMemory();
        sm.newSession();
        sm.appendMessage(makeUser("turn 1"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_parity", name: "worker_history", arguments: {} }));
        const toolResultId = sm.appendMessage(makeToolResult("call_parity", "worker_history", longHistory));
        sm.appendMessage(makeAssistantText(`Notes: ${directiveText}`));
        sm.appendMessage(makeUser("turn 2"));

        const analysis = analyzeBranch(sm);
        const slot = analysis.slots.find((s) => s.entry.id === toolResultId);
        assert.ok(slot);
        const expectedPinned = Math.max(0, slot!.estimatedTokens - estimateTextTokens(pinnedStub));

        const pinnedSavings = computeBranchRetentionSavings(analysis, { sessionKey });
        const freshSavings = computeBranchRetentionSavings(analysis, { sessionKey: "session_kv_other" });

        assert.equal(pinnedSavings.get(toolResultId), expectedPinned);
        assert.equal(freshSavings.get(toolResultId), expectedPinned);
      });

      it("forwards toolRetention options through outline's buildTemporaryWorkingMemoryMessage", () => {
        const sm = SessionManager.inMemory();
        sm.newSession();
        sm.appendMessage(makeUser("turn 1"));
        sm.appendMessage(makeAssistantToolCall({ id: "call_big_edit", name: "custom_probe", arguments: {} }));
        sm.appendMessage(makeToolResult("call_big_edit", "custom_probe", generateLines(30, "content_line")));
        sm.appendMessage(makeUser("turn 2"));
        const analysis = analyzeBranch(sm);

        const defaultSnapshot = estimateWorkingMemory(sm, analysis, 1_000_000);
        const ephemeralSnapshot = estimateWorkingMemory(sm, analysis, 1_000_000, {
          ephemeralToolNames: ["custom_probe"],
        });
        assert.ok(defaultSnapshot.estimatedTokens > ephemeralSnapshot.estimatedTokens);

        const wmOptions = {};
        const defaultMsg = buildTemporaryWorkingMemoryMessage(sm, analysis, 1_000_000, wmOptions);
        const ephemeralMsg = buildTemporaryWorkingMemoryMessage(sm, analysis, 1_000_000, wmOptions, {
          ephemeralToolNames: ["custom_probe"],
        });
        assert.ok(defaultMsg && ephemeralMsg);
        const defaultText = extractPayloadText((defaultMsg as UserMessage).content);
        const ephemeralText = extractPayloadText((ephemeralMsg as UserMessage).content);
        assert.notEqual(defaultText, ephemeralText);
      });
    });

    describe("P2-20: synthetic user messages and Tier A grace (Tier B removed)", () => {
      it("ignores synthetic/telemetry user messages and bracket snapshots", () => {
        assert.equal(isExternalUserMessage(makeUser("real user question")), true);
        assert.equal(isExternalUserMessage(makeUser("[Task #impl] Implement feature")), true, "real delegation task prompt must remain external");
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: [{ type: "text", text: "[Subtree Topology Status] root=active" }],
            timestamp: 1,
          } as UserMessage),
          false,
        );
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: "[Branch Handbook] rules",
            timestamp: 1,
          } as unknown as AgentMessage),
          false,
        );
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: "[Self-Compaction Brief] done",
            timestamp: 1,
          } as unknown as AgentMessage),
          false,
        );
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: "[Direct-Steer] queued note",
            timestamp: 1,
          } as unknown as AgentMessage),
          false,
        );
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: "hello",
            timestamp: 1,
            synthetic: true,
          } as unknown as AgentMessage),
          false,
        );
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: "hello",
            timestamp: 1,
            customType: "topology-status",
          } as unknown as AgentMessage),
          false,
        );
      });

      it("keeps regular huge tool outputs verbatim and Tier A grace when a topology snapshot user message appears", () => {
        const hugeRead = generateLines(350, "code_line");
        const openTurnMessages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({ id: "call_r_topology", name: "read", arguments: {} }),
          makeToolResult("call_r_topology", "read", hugeRead),
          {
            role: "user",
            content: [{ type: "text", text: "[Subtree Topology Status] live snapshot" }],
            timestamp: Date.now(),
          } as UserMessage,
        ];
        const result = applyToolRetention(openTurnMessages);
        assert.equal(result.appliedCount, 0);
        assert.equal(result.messages.length, openTurnMessages.length);
        assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), hugeRead);

        const graceMessages: AgentMessage[] = [
          makeUser("turn"),
          makeAssistantToolCall({ id: "call_wh_topo", name: "worker_history", arguments: {} }),
          makeToolResult("call_wh_topo", "worker_history", generateLines(30, "task")),
          {
            role: "user",
            content: [{ type: "text", text: "[Subtree Topology Status] live snapshot" }],
            timestamp: Date.now(),
          } as UserMessage,
          makeAssistantToolCall({ id: "call_next", name: "read", arguments: {} }, "", "toolUse"),
        ];
        assert.equal(shouldKeepTierAGrace(graceMessages, 2), true);
      });

      it("never injects a [Notice: Large tool output detected] reminder for large regular tool outputs", () => {
        const hugeRead = generateLines(350, "code_line");
        const toolTs = 1_700_000_000_000;
        const messages: AgentMessage[] = [
          makeUser("turn 1", toolTs - 10),
          makeAssistantToolCall({ id: "call_r_ts", name: "read", arguments: {} }, "", "toolUse", "", toolTs - 5),
          makeToolResult("call_r_ts", "read", hugeRead, false, toolTs),
          makeAssistantText("Done.", toolTs + 1),
          makeUser("turn 2", toolTs + 2),
        ];

        const first = applyToolRetention(messages);
        const second = applyToolRetention(first.messages);
        assert.equal(first.appliedCount, 0);
        assert.equal(first.messages.length, messages.length);
        assert.equal(second.appliedCount, 0);
        assert.equal(second.messages.length, messages.length);
        for (const msg of second.messages) {
          assert.doesNotMatch(JSON.stringify(msg), /\[Notice: Large tool output detected/);
        }
        assert.equal(extractPayloadText((second.messages[2] as ToolResultMessage).content), hugeRead);
      });

      it("never silently rewrites oversized regular outputs across turns (zero cross-turn KV-cache breakage)", () => {
        const longLine = "x".repeat(5000);
        const lines: string[] = [];
        for (let i = 1; i <= 17; i++) {
          lines.push(`entry ${i}: ${longLine}`);
        }
        const huge = lines.join("\n");
        assert.ok(huge.length > 24_000);

        const messages: AgentMessage[] = [
          makeUser("turn 1"),
          makeAssistantToolCall({ id: "call_huge", name: "bash", arguments: { command: "npm test" } }),
          makeToolResult("call_huge", "bash", huge),
          makeAssistantText("Done."),
          makeUser("turn 2"),
        ];

        const hop1 = applyToolRetention(messages);
        const hop2 = applyToolRetention([...hop1.messages, makeAssistantText("Next."), makeUser("turn 3")]);
        assert.equal(hop1.appliedCount, 0);
        assert.equal(hop2.appliedCount, 0);
        assert.equal(extractPayloadText((hop2.messages[2] as ToolResultMessage).content), huge);
        assert.equal(hop2.messages.length, 7);
      });
    });
  });

  describe("8. Tail synthetic user block regressions (Tier A hop-0 grace & hop-1 shell)", () => {
    const TAIL_BLOCKS = [
      "[Delegation Control Snapshot] pending=2 active=1",
      "[Offline Memory Summary Request] include=branch-summary",
    ];
    const longHistory = generateLines(30, "task");

    function makeTailUser(text: string): UserMessage {
      return makeUser(text, 1_700_000_000_000);
    }

    function hop0Messages(tailText: string): AgentMessage[] {
      return [
        makeUser("inspect subagent history", 1_700_000_000_000),
        makeAssistantToolCall({ id: "call_wh_tail", name: "worker_history", arguments: {} }),
        makeToolResult("call_wh_tail", "worker_history", longHistory),
        makeTailUser(tailText),
      ];
    }

    it("does not treat tail synthetic user blocks as external user messages", () => {
      for (const tailText of TAIL_BLOCKS) {
        assert.equal(isExternalUserMessage(makeTailUser(tailText)), false, tailText);
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: tailText,
            timestamp: 1_700_000_000_000,
          } as unknown as AgentMessage),
          false,
          tailText,
        );
      }
      assert.equal(isExternalUserMessage(makeUser("[Delegation Control Snapshot] follow-up question")), false);
      assert.equal(isExternalUserMessage(makeUser("real external follow-up")), true);
    });

    it("keeps hop-0 Tier A full payload when a tail synthetic user block immediately follows worker_history", () => {
      for (const tailText of TAIL_BLOCKS) {
        clearRetentionKvCache();
        const messages = hop0Messages(tailText);

        assert.equal(shouldKeepTierAGrace(messages, 2), true, tailText);
        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 0, tailText);
        assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), longHistory, tailText);
      }
    });

    it("collapses Tier A on the next hop with a retained shell when [[retain]] is emitted", () => {
      for (const tailText of TAIL_BLOCKS) {
        clearRetentionKvCache();
        const hop0 = hop0Messages(tailText);
        const hop0Result = applyToolRetention(hop0);
        assert.equal(hop0Result.appliedCount, 0, tailText);
        assert.equal(extractPayloadText((hop0Result.messages[2] as ToolResultMessage).content), longHistory, tailText);

        const hop1: AgentMessage[] = [
          ...hop0,
          makeAssistantText(
            "History reviewed. [[retain: worker_history | lines=L2-L3 | note=keep-migrations]]",
            1_700_000_000_001,
          ),
          makeTailUser(tailText),
        ];

        assert.equal(shouldKeepTierAGrace(hop1, 2), false, tailText);
        const hop1Result = applyToolRetention(hop1);
        assert.equal(hop1Result.appliedCount, 1, tailText);
        const stub = extractPayloadText((hop1Result.messages[2] as ToolResultMessage).content);
        assert.match(stub, /\[ToolResult retained \(Tier A: worker_history \| note=keep-migrations\)\]/);
        assert.match(stub, /L2: task 2:/);
        assert.match(stub, /L3: task 3:/);
        assert.doesNotMatch(stub, /task 15:/);
        assert.doesNotMatch(stub, /<[^>]+>/);
      }
    });

    it("collapses Tier A on the next hop to a compacted shell when no [[retain]] is emitted", () => {
      for (const tailText of TAIL_BLOCKS) {
        clearRetentionKvCache();
        const hop0 = hop0Messages(tailText);
        const hop0Result = applyToolRetention(hop0);
        assert.equal(hop0Result.appliedCount, 0, tailText);
        assert.equal(extractPayloadText((hop0Result.messages[2] as ToolResultMessage).content), longHistory, tailText);

        const hop1: AgentMessage[] = [
          ...hop0,
          makeAssistantText("History reviewed. Moving on.", 1_700_000_000_001),
          makeTailUser(tailText),
        ];

        assert.equal(shouldKeepTierAGrace(hop1, 2), false, tailText);
        const hop1Result = applyToolRetention(hop1);
        assert.equal(hop1Result.appliedCount, 1, tailText);
        const stub = extractPayloadText((hop1Result.messages[2] as ToolResultMessage).content);
        assert.match(
          stub,
          /\[ToolResult compacted \(Tier A: worker_history, ~\d+ chars, \d+ lines\); no \[\[retain\]\] directive\]/,
        );
        assert.doesNotMatch(stub, /task 15:/);
        assert.doesNotMatch(stub, /<[^>]+>/);
      }
    });
  });

  describe("9. M9.7 full synthetic user prefix coverage & Tier A 1-hop grace integrity", () => {
    const SYNTHETIC_HEADERS = [
      "[Turn #T-42] SETTLED | replyTo=lead | source=1",
      "[Subworker Turn Settled] worker-1 #T-42 SETTLED: done",
      "[Subworker Error] worker-1 #T-42: failed",
      "[Subworker Question] worker-1: choose? | requestId=r1",
      "[Subworker Aborted] worker-1 #T-42 ABORTED",
      "[Steer from Coordinator] task note",
      "[Advisory Steer] consider X",
      "[External Direct-Steer] urgent",
      "[Direct-Steer] note",
      "[Direct-Steer Memo] from=caller",
      "[Direct-Steer First-Turn Report] from=caller",
      "[Task Steer #T-9] redirect",
      "[Task Aborted: worker-1] task=#T-9",
      "[Worker Error: worker-1] failed",
      "[Worker Question: worker-1] requestId=r1",
      "[Session Report] from=caller",
      "↳ [Session Report -> target] (memo) hello",
      "[Delegation Control Snapshot] pending=2 active=1",
      "[Delegation Handshake] established",
      "[DELEGATION MODE ACTIVE]",
      "[Resident Monitor] status ok",
      "[Subtree Topology Status] generatedAt=now",
      "[Branch Handbook] rules",
      "[Working Memory] ctx=~94k/1000k (9.4%) | unfolded=157 (tasks=8) | heavy_outputs=0 (~0k tok) | folds=0",
      "[Offline Memory] summary",
      "[Offline Memory Summary Request] include=branch-summary",
      "[Notice: Large tool output detected (read).]",
      "[System Reminder] read-only",
      "[Background Job] job-1 running",
      "[Auto-Retry] attempt 2/3",
      "[Hot Model Recovery] switched backend",
      "[Auto-Metric] id=watch-1",
      "[Compacted Context Block: fold-1] archived",
      "[Session Tree Outline] entry ids",
      "[Self-Compaction Brief] batch=fold-1",
      "[Custom Role Pulse Wakeup] at=12:00 entries=3",
      "[Custom Role Working Set] generatedAt=12:00",
      "[Custom Role Recent Pulse Ledger] hits=1",
      "[Custom Role Recovery Reconciliation] mode=recover",
      "[Custom Role Steer] advisory",
      "[delegation-advisory] consider X",
      "[delegation-turn] worker-1 continue",
      "[Advisory Steer #T-4] refine scope",
      "[Steer from Coordinator] task note",
      "[Subworker Turn Settled] worker-1 #T-42 SETTLED: done",
      "[Session Report] from=caller",
      "[Delegation Control Snapshot] pending=2 active=1",
    ];

    it("recognizes every synthetic user header as non-external while keeping real delegation prompts external", () => {
      for (const header of SYNTHETIC_HEADERS) {
        assert.equal(isExternalUserMessage(makeUser(header)), false, header);
        assert.equal(
          isExternalUserMessage({ role: "user", content: header, timestamp: 1 } as unknown as AgentMessage),
          false,
          header,
        );
      }
      assert.ok(SYNTHETIC_USER_PREFIXES.includes("[Task Steer"));
      assert.ok(SYNTHETIC_USER_HEADER_PATTERNS.length > 0);
      assert.equal(isExternalUserMessage(makeUser("[Task #T-7] Implement M9.7")), true);
      assert.equal(isExternalUserMessage(makeUser("Continue with the implementation")), true);
    });

    it("supports env and options hook prefixes without hardcoding private role words", () => {
      const prev = process.env.PI_SYNTHETIC_USER_PREFIXES;
      try {
        process.env.PI_SYNTHETIC_USER_PREFIXES = "[Custom Bridge Notice]";
        assert.equal(isExternalUserMessage(makeUser("[Custom Bridge Notice] payload")), false);
        assert.ok(getSyntheticUserPrefixes().includes("[Custom Bridge Notice]"));
        assert.equal(isExternalUserMessage(makeUser("[Options Hook Notice] payload"), {
          syntheticUserPrefixes: ["[Options Hook Notice]"],
        }), false);
      } finally {
        if (prev === undefined) delete process.env.PI_SYNTHETIC_USER_PREFIXES;
        else process.env.PI_SYNTHETIC_USER_PREFIXES = prev;
      }
    });

    it("never lets any synthetic user header trigger Tier A hop-0 collapse", () => {
      const longHistory = generateLines(30, "task");
      for (const header of SYNTHETIC_HEADERS) {
        clearRetentionKvCache();
        const messages: AgentMessage[] = [
          makeUser("inspect history", 1_700_000_000_000),
          makeAssistantToolCall({ id: "call_wh_m97", name: "worker_history", arguments: {} }),
          makeToolResult("call_wh_m97", "worker_history", longHistory),
          makeUser(header, 1_700_000_000_001),
        ];
        assert.equal(shouldKeepTierAGrace(messages, 2), true, header);
        const result = applyToolRetention(messages);
        assert.equal(result.appliedCount, 0, header);
        assert.equal(extractPayloadText((result.messages[2] as ToolResultMessage).content), longHistory, header);
      }
    });
  });

  describe("10. M9.7 audit fixes (P0-1, P1-1, P1-2, P1-3)", () => {
    const heavyPayload = generateLines(700, "content_line");
    const analysisOptions = { protectedTailSteps: 1 };

    function buildHeavyBranch(
      payload: string,
      opts?: { toolName?: string; directive?: string },
    ): { sm: SessionManager; heavyId: string } {
      const toolName = opts?.toolName ?? "read";
      const directive = opts?.directive ?? "";
      const sm = SessionManager.inMemory();
      sm.newSession();
      let ts = 1;
      sm.appendMessage(makeUser("turn 1: read file", ts++));
      sm.appendMessage(makeAssistantToolCall(
        { id: "call_heavy", name: toolName, arguments: {} },
        "",
        "toolUse",
        "",
        ts++,
      ));
      const heavyId = sm.appendMessage(makeToolResult("call_heavy", toolName, payload, false, ts++));
      sm.appendMessage(makeAssistantText(`Read done.${directive ? ` ${directive}` : ""}`, ts++));
      sm.appendMessage(makeUser("turn 2", ts++));
      // A later closed tool-call span keeps the heavy toolResult outside the protected tail.
      sm.appendMessage(makeAssistantToolCall(
        { id: "call_tail", name: "bash", arguments: {} },
        "",
        "toolUse",
        "",
        ts++,
      ));
      sm.appendMessage(makeToolResult("call_tail", "bash", "ok", false, ts++));
      sm.appendMessage(makeUser("turn 3", ts++));
      return { sm, heavyId };
    }

    it("P1-1: counts unfolded heavy toolResult >24,000 chars with original token estimate", () => {
      assert.ok(heavyPayload.length > HEAVY_OUTPUT_MIN_CHARS);
      const { sm } = buildHeavyBranch(heavyPayload);
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 1);
      assert.equal(snapshot.heavyOutputTokens, estimateTextTokens(heavyPayload));
    });

    it("P1-1: excludes toolResult with exactly 24,000 chars", () => {
      const boundaryPayload = "x".repeat(HEAVY_OUTPUT_MIN_CHARS);
      const { sm } = buildHeavyBranch(boundaryPayload);
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 0);
      assert.equal(snapshot.heavyOutputTokens, 0);
    });

    it("P1-1: excludes folded heavy toolResult", () => {
      const { sm, heavyId } = buildHeavyBranch(heavyPayload);
      sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 1,
        batchId: "b-heavy-fold",
        createdAt: "2026-01-01T00:00:00.000Z",
        induction: "fold heavy read",
        ranges: [{
          startId: heavyId,
          endId: heavyId,
          summary: "Heavy read archived.",
          originalEntryCount: 1,
          originalTokens: 8000,
          summaryTokens: 5,
        }],
      });
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 0);
      assert.equal(snapshot.heavyOutputTokens, 0);
    });

    it("P1-1: excludes logicalStub heavy toolResult", () => {
      const { sm, heavyId } = buildHeavyBranch(heavyPayload);
      sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
        version: 2,
        batchId: "b-heavy-stub",
        createdAt: "2026-01-01T00:00:00.000Z",
        induction: "stub heavy read",
        ranges: [],
        stubToolResults: [{
          entryId: heavyId,
          toolCallId: "call_heavy",
          toolName: "read",
          summary: "[ToolResult compacted]",
          originalTokens: 8000,
          summaryTokens: 5,
        }],
      });
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      assert.equal(analysis.slots[analysis.indexById.get(heavyId)!].isBakedStub, false);
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 0);
      assert.equal(snapshot.heavyOutputTokens, 0);
    });

    it("P1-1: excludes physically baked stub heavy toolResult", () => {
      const { sm, heavyId } = buildHeavyBranch(heavyPayload);
      const entry = sm.getBranch().find((e) => e.id === heavyId);
      assert.ok(entry && entry.type === "message");
      (entry.message as unknown as Record<string, unknown>).details = {
        [STUBBED_TOOL_RESULT_MARKER_KEY]: {
          batchId: "b-baked",
          originalEntryId: "orig-heavy",
          originalTokens: 8000,
          summaryTokens: 5,
        },
      };
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      assert.equal(analysis.slots[analysis.indexById.get(heavyId)!].isBakedStub, true);
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 0);
      assert.equal(snapshot.heavyOutputTokens, 0);
    });

    it("P1-1: excludes Tier A compacted shell but counts oversized [[retain]] residual by residual tokens", () => {
      const { sm } = buildHeavyBranch(heavyPayload, { toolName: "worker_history" });
      const analysis = analyzeBranch(sm, undefined, analysisOptions);
      const savings = computeBranchRetentionSavings(analysis);
      assert.equal(savings.size, 1, "Tier A compaction applies to worker_history");
      const snapshot = estimateWorkingMemory(sm, analysis);
      assert.equal(snapshot.heavyOutputCount, 0, "compacted <=24,000 char shell is not a heavy output");
      assert.equal(snapshot.heavyOutputTokens, 0);

      const directive = `[[retain: worker_history | lines=L1-L600 | note=keep-all]]`;
      const { sm: pinnedSm } = buildHeavyBranch(heavyPayload, { toolName: "worker_history", directive });
      const pinnedAnalysis = analyzeBranch(pinnedSm, undefined, analysisOptions);
      const pinnedSnapshot = estimateWorkingMemory(pinnedSm, pinnedAnalysis);
      assert.equal(pinnedSnapshot.heavyOutputCount, 1, "oversized retained residual still counts");
      assert.ok(pinnedSnapshot.heavyOutputTokens > 0);
      assert.ok(
        pinnedSnapshot.heavyOutputTokens < estimateTextTokens(heavyPayload),
        "retained residual tokens must reflect compression rather than the full original payload",
      );
    });

    it("P1-2: recognizes [后台任务完成] and [READ-ONLY ...] bridge synthetic headers", () => {
      for (const header of [
        "[后台任务完成] task=T-42 status=settled",
        "[READ-ONLY SESSION CONSTRAINT] do not write",
        "[READ-ONLY REMINDER] read-only mode active",
      ]) {
        assert.equal(isExternalUserMessage(makeUser(header)), false, header);
        assert.equal(
          isExternalUserMessage({
            role: "user",
            content: header,
            timestamp: 1,
          } as unknown as AgentMessage),
          false,
          header,
        );
      }
      assert.ok(SYNTHETIC_USER_PREFIXES.includes("[后台任务完成]"));
      assert.ok(SYNTHETIC_USER_PREFIXES.includes("[READ-ONLY "));
      assert.equal(isExternalUserMessage(makeUser("real user request")), true);
    });

    it("P1-3: threads options.syntheticUserPrefixes through grace, turn boundaries, anchors and HUD tasks", () => {
      const customOptions = { syntheticUserPrefixes: ["[Custom Synthetic]"] };
      const customHeader = "[Custom Synthetic] injected notice";
      const longHistory = generateLines(30, "task");

      const graceMessages: AgentMessage[] = [
        makeUser("inspect history", 1),
        makeAssistantToolCall({ id: "call_opt", name: "worker_history", arguments: {} }, "", "toolUse", "", 2),
        makeToolResult("call_opt", "worker_history", longHistory, false, 3),
        makeUser(customHeader, 4),
      ];
      assert.equal(shouldKeepTierAGrace(graceMessages, 2, customOptions), true);
      assert.equal(shouldKeepTierAGrace(graceMessages, 2), false, "without the hook the header is an external turn");
      const graceApplied = applyToolRetention(graceMessages, customOptions);
      assert.equal(graceApplied.appliedCount, 0);
      assert.equal(extractPayloadText((graceApplied.messages[2] as ToolResultMessage).content), longHistory);

      const directionalMessages: AgentMessage[] = [
        makeUser("turn 1", 1),
        makeAssistantToolCall({ id: "call_dir_opt", name: "worker_history", arguments: {} }, "", "toolUse", "", 2),
        makeToolResult("call_dir_opt", "worker_history", longHistory, false, 3),
        makeUser(customHeader, 4),
        makeAssistantText("[[retain: worker_history | lines=L5-L6 | note=custom-hook]]", 5),
      ];
      const directionalWithHook = applyToolRetention(directionalMessages, customOptions);
      clearRetentionKvCache();
      const directionalWithoutHook = applyToolRetention(directionalMessages);
      assert.equal(directionalWithHook.appliedCount, 1);
      assert.match(
        extractPayloadText((directionalWithHook.messages[2] as ToolResultMessage).content),
        /note=custom-hook/,
      );
      assert.equal(directionalWithoutHook.appliedCount, 1);
      assert.doesNotMatch(
        extractPayloadText((directionalWithoutHook.messages[2] as ToolResultMessage).content),
        /note=custom-hook/,
        "without the hook the synthetic header is a real turn boundary that invalidates the late directive",
      );

      const sm = SessionManager.inMemory();
      sm.newSession();
      sm.appendMessage(makeUser("[Task #T-1] Old task", 1000));
      const activeTask = sm.appendMessage(makeUser("[Task #T-2] Active task", 1001));
      const injectedEntryId = sm.appendMessage(makeUser("[Custom Synthetic] [Task #T-99] injected anchor", 1002));
      sm.appendMessage(makeAssistantText("Working on active task.", 1003));
      sm.appendMessage(makeUser("Current active turn", 2000));

      const withHook = analyzeBranch(sm, undefined, { ...analysisOptions, ...customOptions });
      const withoutHook = analyzeBranch(sm, undefined, analysisOptions);
      assert.ok(injectedEntryId);
      assert.deepEqual(withHook.anchorEntryIds, [activeTask]);
      assert.deepEqual(withoutHook.anchorEntryIds, [injectedEntryId]);

      const snapshotWithHook = estimateWorkingMemory(sm, withHook, 1_000_000, customOptions);
      const snapshotWithoutHook = estimateWorkingMemory(sm, withoutHook, 1_000_000);
      assert.equal(snapshotWithHook.taskTurns, 2);
      assert.equal(snapshotWithoutHook.taskTurns, 3);
      assert.match(formatWorkingMemoryLine(snapshotWithHook)!, /\(tasks=2\)/);
      assert.match(formatWorkingMemoryLine(snapshotWithoutHook)!, /\(tasks=3\)/);

      const hudMsg = buildTemporaryWorkingMemoryMessage(sm, withHook, 1_000_000, {}, customOptions);
      assert.ok(hudMsg);
      assert.match(extractPayloadText((hudMsg as UserMessage).content), /\(tasks=2\)/);
    });
  });
});
