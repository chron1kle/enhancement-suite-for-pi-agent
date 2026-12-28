import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatAskUserTitle, parseAskUserTitle, registerWorkerTools } from "../src/worker-tools.ts";
import { getMessages } from "../src/i18n/index.ts";

type AnyTool = {
  name: string;
  execute: (...args: any[]) => Promise<any>;
};

function createFakePi() {
  const tools = new Map<string, AnyTool>();
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const userMessages: Array<{ text: string; options?: unknown }> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const pi = {
    on(event: string, handler: (...args: any[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: AnyTool) {
      tools.set(tool.name, tool);
    },
    sendUserMessage(text: string, options?: unknown) {
      userMessages.push({ text, options });
    },
    sendMessage() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, handlers, userMessages, entries };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for worker tool state");
}

test("ask_user encodes the question and returns the verbatim native UI answer", async () => {
  const { pi, tools } = createFakePi();
  registerWorkerTools(pi, { allowedTools: ["ask_user"] });
  const tool = tools.get("ask_user");
  assert.ok(tool);

  let captured: { title: string; options: string[] } | undefined;
  const ctx = {
    hasUI: true,
    ui: {
      select: async (title: string, options: string[]) => {
        captured = { title, options };
        return "Choose B";
      },
    },
  };
  const result = await tool!.execute(
    "tc-ask",
    { question: "Which approach?", options: ["A", "B"], urgency: "high", allowFreeText: true },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(result.content[0].text, "Choose B");
  assert.equal(result.details.answer, "Choose B");
  assert.equal(result.details.method, "select");
  assert.ok(captured?.title.startsWith("[ask_user][urgency=high][freeText] Which approach?"));
  assert.equal(captured?.options.at(-1)?.includes(getMessages().workerTools.freeTextSuffix.trim()), true);
  assert.deepEqual(parseAskUserTitle(formatAskUserTitle("Q?", { urgency: "high" })), {
    question: "Q?",
    urgency: "high",
    allowFreeText: false,
  });
});

test("worker background tools expose activeJobs and clean up on shutdown", async () => {
  const { pi, tools, handlers, userMessages, entries } = createFakePi();
  registerWorkerTools(pi, {
    allowedTools: ["bg_run", "bg_status", "bg_stop"],
  });
  for (const handler of handlers.get("agent_start") ?? []) handler();
  const runTool = tools.get("bg_run");
  const statusTool = tools.get("bg_status");
  const stopTool = tools.get("bg_stop");
  assert.ok(runTool && statusTool && stopTool);

  const started = await runTool!.execute(
    "tc-run",
    { command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`, label: "watcher" },
    undefined,
    undefined,
    {},
  );
  const jobId = started.details.job.id as string;
  assert.equal(started.details.job.status, "running");
  assert.equal(started.details.activeJobs.length, 1);
  assert.ok(started.structuredContent.activeJobs);

  const stopped = await stopTool!.execute("tc-stop", { jobId }, undefined, undefined, {});
  assert.equal(stopped.details.job.status, "stopped");
  assert.equal(stopped.details.activeJobs.length, 0);

  const listed = await statusTool!.execute("tc-status", { jobId }, undefined, undefined, {});
  assert.equal(listed.details.job.id, jobId);
  assert.equal(listed.details.activeJobs.length, 0);

  const short = await runTool!.execute(
    "tc-run-short",
    { command: `"${process.execPath}" -e "process.stdout.write('done')"`, label: "short" },
    undefined,
    undefined,
    {},
  );
  await waitUntil(() => entries.some((entry) => entry.customType === "delegation-bg-state"));
  const bgState = entries.find((entry) => entry.customType === "delegation-bg-state");
  assert.ok(bgState, "natural exit must append delegation-bg-state");
  assert.equal((bgState?.data as { activeJobs: unknown[] }).activeJobs.length, 0);
  assert.ok(short.details.job.id);

  const survivor = await runTool!.execute(
    "tc-run-2",
    { command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`, label: "survivor" },
    undefined,
    undefined,
    {},
  );
  for (const handler of handlers.get("agent_settled") ?? []) handler();
  for (const handler of handlers.get("session_shutdown") ?? []) handler();
  const survivorStatus = await statusTool!.execute(
    "tc-status-2",
    { jobId: survivor.details.job.id },
    undefined,
    undefined,
    {},
  );
  assert.equal(survivorStatus.details.job.status, "stopped");
  assert.equal(userMessages.length, 1, "queued mid-turn completion wakeup must flush on agent_settled");
  assert.ok(
    userMessages[0]?.text.includes(short.details.job.id),
    "flushed wakeup must be for the naturally exited short job",
  );
  assert.ok(
    !userMessages.some((msg) => msg.text.includes(survivor.details.job.id)),
    "stopped jobs must not fabricate wake-up messages",
  );
});

test("worker tools are gated by the effective allowlist", () => {
  const { pi, tools } = createFakePi();
  registerWorkerTools(pi, { allowedTools: ["read"] });
  assert.equal(tools.size, 0);

  const envPi = createFakePi();
  const previous = process.env.PI_DELEGATION_WORKER_TOOLS;
  process.env.PI_DELEGATION_WORKER_TOOLS = "bg_status";
  try {
    registerWorkerTools(envPi.pi);
  } finally {
    if (previous === undefined) delete process.env.PI_DELEGATION_WORKER_TOOLS;
    else process.env.PI_DELEGATION_WORKER_TOOLS = previous;
  }
  assert.deepEqual([...envPi.tools.keys()], ["bg_status"]);
});
