import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { summarizeSelectedRange } from "../src/summarizer.ts";
import type { SnappedRangeSuccess } from "../src/types.ts";

interface CapturedCompleteOptions {
  maxTokens?: number;
  reasoning?: unknown;
  signal?: AbortSignal;
  cacheRetention?: string;
  sessionId?: string;
}

function makeRange(): SnappedRangeSuccess {
  return {
    valid: true,
    anchorId: "a1",
    cursorId: "a2",
    startIndex: 0,
    endIndex: 1,
    startEntryId: "a1",
    endEntryId: "a2",
    branchParentId: null,
    snapped: false,
    rangeEntryIds: new Set(["a1", "a2"]),
    rangeEntries: [],
    headEntries: [],
    tailEntries: [],
    messagesToSummarize: [
      { role: "user", content: "Inspect the middle segment", timestamp: 1 },
    ],
    estimatedTokens: 10,
    readFiles: [],
    modifiedFiles: [],
    graftKind: "branch_summary",
  };
}

function makeUsage(output: number): Usage {
  return {
    input: 100,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 100 + output,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function makeResponse(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Summary text" }],
    api: "anthropic-messages",
    provider: "test-provider",
    model: "test-model",
    usage: makeUsage(7777),
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

async function runSummarize(
  model: Model<Api>,
  response: AssistantMessage,
): Promise<{
  options: CapturedCompleteOptions | undefined;
  summary?: string;
  error?: Error;
}> {
  let capturedOptions: CapturedCompleteOptions | undefined;
  const registry = {
    complete: async (
      _model: Model<Api>,
      _context: unknown,
      options?: CapturedCompleteOptions,
    ) => {
      capturedOptions = options;
      return response;
    },
  } as unknown as ModelRegistry;

  try {
    const result = await summarizeSelectedRange(makeRange(), {
      model,
      modelRegistry: registry,
    });
    return { options: capturedOptions, summary: result.summary };
  } catch (err) {
    return { options: capturedOptions, error: err as Error };
  }
}

test("summarizeSelectedRange passes large model.maxTokens through without an 8192 clamp", async () => {
  const model = { id: "test-model", maxTokens: 65000 } as Model<Api>;
  const { options, summary, error } = await runSummarize(model, makeResponse());

  assert.equal(error, undefined);
  assert.equal(summary, "Summary text");
  assert.equal(options?.maxTokens, 65000);
  assert.equal("reasoning" in (options ?? {}), false);
});

test("summarizeSelectedRange does not impose an 8192 maxTokens fallback for missing or invalid model.maxTokens", async () => {
  const invalidModels: Array<Record<string, unknown>> = [
    {},
    { maxTokens: undefined },
    { maxTokens: 0 },
    { maxTokens: -100 },
    { maxTokens: Number.NaN },
    { maxTokens: Number.POSITIVE_INFINITY },
  ];

  for (const fields of invalidModels) {
    const model = { id: "test-model", ...fields } as unknown as Model<Api>;
    const { options, error } = await runSummarize(model, makeResponse());
    const label = JSON.stringify(fields);

    assert.equal(error, undefined, label);
    assert.equal(options?.maxTokens, undefined, label);
    assert.equal("maxTokens" in (options ?? {}), false, label);
    assert.equal("reasoning" in (options ?? {}), false, label);
  }
});

test("summarizeSelectedRange length guard includes model id, maxTokens and output token diagnostics", async () => {
  const model = { id: "mock-reasoning-model", maxTokens: 65000 } as Model<Api>;
  const { error } = await runSummarize(
    model,
    makeResponse({ stopReason: "length", usage: makeUsage(65000) }),
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /^Range summarization hit the output token limit and is incomplete/,
  );
  assert.match(error.message, /model=mock-reasoning-model/);
  assert.match(error.message, /maxTokens=65000/);
  assert.match(error.message, /outputTokens=65000/);
  assert.doesNotMatch(error.message, /undefined/);
});

test("summarizeSelectedRange length diagnostics degrade cleanly when maxTokens and usage are absent", async () => {
  const model = { id: "test-model" } as unknown as Model<Api>;
  const { error } = await runSummarize(
    model,
    makeResponse({ stopReason: "length", usage: undefined as unknown as Usage }),
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /^Range summarization hit the output token limit and is incomplete/,
  );
  assert.match(error.message, /model=test-model/);
  assert.match(error.message, /maxTokens=default/);
  assert.match(error.message, /outputTokens=unknown/);
  assert.doesNotMatch(error.message, /undefined/);
});
