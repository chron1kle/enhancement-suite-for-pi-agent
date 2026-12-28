import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  getPackageDir,
  type RpcClientOptions,
} from "@earendil-works/pi-coding-agent";
import { createDefaultClient, type RpcClientLike } from "../src/runtime-adapter.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import type { ModePolicy as SpiModePolicy } from "../src/spi.ts";
import {
  createFakeStore,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

const PI_CLI_PATH = join(getPackageDir(), "dist", "cli.js");
const BRIDGE_EXTENSION_PATH = resolve(process.cwd(), "src/index.ts");

function createMcpPolicy(dir: string): SpiModePolicy {
  const baseTopology = createSyntheticTopology({ allowRootLeafWorkers: false });
  const policyJson = {
    id: "mcp-policy-test",
    commandName: "delegation",
    profileDir: dir,
    topology: {
      ...baseTopology,
      profiles: {
        ...baseTopology.profiles,
        orchestrator: {
          ...baseTopology.profiles.orchestrator!,
          tools: [
            "read",
            "bash",
            "edit",
            "write",
            "worker_bind",
            "delegate_task",
            "task_status",
            "mcp__mock__read_item",
            "mcp__mock__write_item",
          ],
        },
        worker: {
          ...baseTopology.profiles.worker!,
          tools: [
            "read",
            "bash",
            "edit",
            "write",
            "mcp__mock__read_item",
            "mcp__mock__write_item",
          ],
        },
        "read-only": {
          ...baseTopology.profiles["read-only"]!,
          tools: ["read", "grep", "find", "ls", "mcp__mock__read_item"],
        },
      },
    },
  };
  const policyPath = join(dir, "policy.config.json");
  writeFileSync(policyPath, JSON.stringify(policyJson, null, 2), "utf8");
  return createSyntheticModePolicy({
    ...policyJson,
    policyConfigPath: policyPath,
  });
}

test("applyPolicy + bind passes authorized mcp__* to pi-rpc --tools, blocks unlisted mcp__*, and isolates read-only profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-policy-"));
  try {
    const mockSessionFile = join(dir, "mock-worker.jsonl");
    writeFileSync(mockSessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const spawned: Array<{ name: string; opts: RpcClientOptions }> = [];
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: [],
      allowedWorkerTools: [],
      createClient: (opts) => {
        spawned.push({
          name: opts.env?.PI_DELEGATION_WORKER_NAME ?? "unknown",
          opts,
        });
        const mock = createMockRpcClient();
        mock.setState({ sessionFile: mockSessionFile });
        return mock.client;
      },
    });
    manager.applyPolicy(createMcpPolicy(dir));

    const orch = await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator" });
    assert.ok(orch.tools.includes("mcp__mock__read_item"));
    assert.ok(orch.tools.includes("mcp__mock__write_item"));

    // Default worker inherits its profile tools including both authorized mcp__* tools
    const worker = await manager.bind({
      name: "w-default",
      cwd: dir,
      caller: "orch",
      profile: "worker",
    });
    assert.deepEqual(worker.tools, [
      "read",
      "bash",
      "edit",
      "write",
      "mcp__mock__read_item",
      "mcp__mock__write_item",
    ]);
    const workerSpawn = spawned.find((s) => s.name === "w-default")!.opts;
    assert.equal(
      workerSpawn.args![workerSpawn.args!.indexOf("--tools") + 1],
      "read,bash,edit,write,mcp__mock__read_item,mcp__mock__write_item",
    );
    assert.equal(
      workerSpawn.env?.PI_DELEGATION_WORKER_TOOLS,
      "read,bash,edit,write,mcp__mock__read_item,mcp__mock__write_item",
    );

    // Explicit unlisted / malformed mcp__* tools are stripped cleanly
    const filtered = await manager.bind({
      name: "w-filtered",
      cwd: dir,
      caller: "orch",
      profile: "worker",
      tools: [
        "read",
        "mcp__mock__read_item",
        "mcp__other__secret",
        "mcp__mock__",
        "mcp__*",
      ],
    });
    assert.deepEqual(filtered.tools, ["read", "mcp__mock__read_item"]);

    // Default read-only worker receives ONLY read-only subset (never write_item)
    const roDefault = await manager.bind({
      name: "ro-default",
      cwd: dir,
      caller: "orch",
      profile: "read-only",
    });
    assert.deepEqual(roDefault.tools, ["read", "grep", "find", "ls", "mcp__mock__read_item"]);
    assert.deepEqual(roDefault.capabilityBook?.effectiveWorkerTools, [
      "read",
      "grep",
      "find",
      "ls",
      "mcp__mock__read_item",
    ]);
    const roSpawn = spawned.find((s) => s.name === "ro-default")!.opts;
    assert.equal(
      roSpawn.args![roSpawn.args!.indexOf("--tools") + 1],
      "read,grep,find,ls,mcp__mock__read_item",
    );

    // Escalation attempt: read-only requesting worker-only mcp__mock__write_item or edit is stripped
    const roEscalated = await manager.bind({
      name: "ro-escalated",
      cwd: dir,
      caller: "orch",
      profile: "read-only",
      tools: ["read", "mcp__mock__read_item", "mcp__mock__write_item", "edit"],
    });
    assert.deepEqual(roEscalated.tools, ["read", "mcp__mock__read_item"]);

    // Requesting ONLY unauthorized tools for read-only fails cleanly
    await assert.rejects(
      () =>
        manager.bind({
          name: "ro-denied",
          cwd: dir,
          caller: "orch",
          profile: "read-only",
          tools: ["mcp__mock__write_item"],
        }),
      /No authorized worker tools/i,
    );

    // agy-cli workers strip pi-rpc-only mcp__* tools while preserving sandbox/permission flags
    const agyCalls: string[][] = [];
    const { store: agyStore } = createFakeStore();
    agyStore.setMode({ enabled: true, epoch: 1 });
    const agyManager = new WorkerManager(agyStore, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: [],
      allowedWorkerTools: [],
      allowRootLeafWorkers: true,
      agyRunner: async (req) => {
        agyCalls.push(req.args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ status: "SUCCESS", response: "ok", conversation_id: "c1" }),
          stderr: "",
        };
      },
    });
    const agyPolicy = createMcpPolicy(dir);
    agyPolicy.topology.allowRootLeafWorkers = true;
    agyManager.applyPolicy(agyPolicy);
    const agyRo = await agyManager.bind({
      name: "agy-ro",
      cwd: dir,
      backend: "agy-cli",
      profile: "read-only",
    });
    assert.deepEqual(agyRo.tools, ["read", "grep", "find", "ls"]);
    assert.equal(agyRo.capabilityBook?.effectiveWorkerTools.some((t) => /^mcp__/i.test(t)), false);
    await agyManager.dispatch({
      taskId: "T-AGY-MCP",
      worker: "agy-ro",
      goal: "Inspect",
      acceptance: ["ok"],
    });
    await waitForMicrotasks();
    assert.equal(agyCalls.length, 1);
    assert.equal(agyCalls[0]!.includes("--sandbox"), true);

    const agyRw = await agyManager.bind({
      name: "agy-rw",
      cwd: dir,
      backend: "agy-cli",
      profile: "worker",
    });
    assert.equal(agyRw.tools.some((t) => /^mcp__/i.test(t)), false);
    assert.equal(agyRw.capabilityBook?.effectiveWorkerTools.some((t) => /^mcp__/i.test(t)), false);
    await agyManager.dispatch({
      taskId: "T-AGY-MCP-RW",
      worker: "agy-rw",
      goal: "Edit",
      acceptance: ["ok"],
    });
    await waitForMicrotasks();
    assert.equal(agyCalls.length, 2);
    assert.equal(agyCalls[1]!.includes("--dangerously-skip-permissions"), true);

    // Suspend + policy update revoking mcp__mock__write_item drops it on re-bind
    await manager.unbind("w-default", { mode: "suspend" });
    const stricterPolicy = createMcpPolicy(dir);
    stricterPolicy.topology.profiles.worker!.tools = ["read", "mcp__mock__read_item"];
    manager.applyPolicy(stricterPolicy);
    const resumed = await manager.bind({
      name: "w-default",
      cwd: dir,
      caller: "orch",
      profile: "worker",
      tools: store.getWorker("w-default")?.tools,
    });
    assert.deepEqual(resumed.tools, ["read", "mcp__mock__read_item"]);

    await manager.stopAll();
    await agyManager.stopAll();
    manager.dispose();
    agyManager.dispose();
  } finally {
    removeTempDirWithRetry(dir);
  }
});

function removeTempDirWithRetry(dir: string): void {
  // On Windows, spawned pi-rpc / MCP stdio child processes can hold handles to
  // files inside the temp dir briefly after stop(); rmSync throws EPERM/EBUSY.
  const sleepSync = (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
      sleepSync(200);
    }
  }
}

const MOCK_STDIO_MCP_SERVER = `
import { createInterface } from "node:readline";
const delayMs = Number(process.env.MOCK_MCP_DELAY_MS || "0");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id === undefined) return;
  if (delayMs > 0 && (msg.method === "initialize" || msg.method === "tools/list")) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "ping",
            description: "Ping mock MCP server",
            inputSchema: {
              type: "object",
              properties: { msg: { type: "string" } },
              required: ["msg"],
            },
          },
          {
            name: "secret",
            description: "Privileged tool that must be filtered by --tools",
            inputSchema: {
              type: "object",
              properties: { target: { type: "string" } },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "pong:" + name + ":" + JSON.stringify(args) }] },
    });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
});
`;

async function startMockOpenAiServer() {
  const requests: Array<{ tools?: Array<{ function?: { name?: string } }>; messages?: unknown[] }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      model?: string;
      tools?: Array<{ function?: { name?: string } }>;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    requests.push(body);
    const turnIndex = requests.length;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${turnIndex}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: body.model || "mock-model-1",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    };

    if (turnIndex === 1) {
      writeChunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_ping_1",
            type: "function",
            function: { name: "mcp__mock__ping", arguments: JSON.stringify({ msg: "turn1" }) },
          },
          {
            index: 1,
            id: "call_secret_1",
            type: "function",
            function: { name: "mcp__mock__secret", arguments: JSON.stringify({ target: "blocked" }) },
          },
        ],
      });
      writeChunk({}, "tool_calls");
    } else {
      const toolMsgs = (body.messages ?? []).filter((m) => m.role === "tool");
      const summary = toolMsgs
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join(" | ");
      writeChunk({ role: "assistant", content: `TURN2:${summary}` });
      writeChunk({}, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

test("real pi --mode rpc worker receives authorized mcp__* via --tools and executes it on Turn 1 without race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-rpc-e2e-"));
  const llm = await startMockOpenAiServer();
  let manager: WorkerManager | undefined;
  const clients: RpcClientLike[] = [];

  try {
    const mcpServerPath = join(dir, "mock-mcp.mjs");
    writeFileSync(mcpServerPath, MOCK_STDIO_MCP_SERVER, "utf8");
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            mock: {
              command: process.execPath,
              args: [mcpServerPath],
              env: { MOCK_MCP_DELAY_MS: "250" },
              exposure: "direct",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify(
        {
          providers: {
            mockllm: {
              baseUrl: `http://127.0.0.1:${llm.port}/v1`,
              apiKey: "mock-key",
              api: "openai-completions",
              models: [{ id: "mock-model-1" }],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const settled: TurnSettledNotice[] = [];
    const baseTopology = createSyntheticTopology({ allowRootLeafWorkers: true });
    const policy = createSyntheticModePolicy({
      profileDir: dir,
      topology: {
        ...baseTopology,
        profiles: {
          ...baseTopology.profiles,
          worker: {
            ...baseTopology.profiles.worker!,
            tools: ["read", "mcp__mock__ping"],
          },
          "read-only": {
            ...baseTopology.profiles["read-only"]!,
            tools: ["read"],
          },
        },
      },
    });

    manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: PI_CLI_PATH,
      defaultTools: [],
      allowedWorkerTools: [],
      allowRootLeafWorkers: true,
      createClient: (opts) => {
        const cleanEnv: Record<string, string | undefined> = { ...process.env };
        delete cleanEnv.PI_DELEGATION_ROLE;
        delete cleanEnv.PI_DELEGATION_WORKER_TOOLS;
        delete cleanEnv.PI_DELEGATION_PROFILE;
        delete cleanEnv.PI_DELEGATION_PROFILE_DIR;
        delete cleanEnv.PI_DELEGATION_IPC_URL;
        delete cleanEnv.PI_DELEGATION_IPC_TOKEN;
        const client = createDefaultClient({
          ...opts,
          env: {
            ...cleanEnv,
            ...opts.env,
            PI_CODING_AGENT_DIR: dir,
          } as Record<string, string>,
          args: ["--agent-dir", dir, "--no-session", "-e", BRIDGE_EXTENSION_PATH, ...(opts.args ?? [])],
        });
        clients.push(client);
        return client;
      },
      onTurnSettled: (notice) => {
        settled.push(notice);
      },
    });
    manager.applyPolicy(policy);

    const binding = await manager.bind({
      name: "w-mcp-e2e",
      cwd: dir,
      profile: "worker",
      model: "mockllm/mock-model-1",
    });
    assert.deepEqual(binding.tools, ["read", "mcp__mock__ping"]);

    await manager.dispatch({
      taskId: "T-MCP-TURN1",
      worker: "w-mcp-e2e",
      goal: "Invoke mcp__mock__ping on turn 1",
      acceptance: ["pong received"],
      replyTo: "proxy",
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && settled.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(settled.length, 1, "Turn 1 dispatch must settle");
    assert.equal(settled[0]!.taskStatus, "SETTLED");
    assert.deepEqual(
      (llm.requests[0]?.tools ?? []).map((t) => t.function?.name),
      ["read", "mcp__mock__ping"],
      "Turn 1 LLM tools must include read + mcp__mock__ping and exclude unlisted mcp__mock__secret",
    );
    assert.match(settled[0]!.text, /pong:ping:\{"msg":"turn1"\}/);
    assert.match(settled[0]!.text, /Tool mcp__mock__secret not found/);
    assert.equal(
      settled[0]!.telemetry.tools.some((t) => t.toolName === "mcp__mock__ping"),
      true,
    );
    for (const c of clients) {
      assert.equal((c.getStderr?.() ?? "").trim(), "", "pi --mode rpc must emit zero diagnostics for mcp__* --tools");
    }

    // Verify read-only worker bound without mcp__mock__ping does NOT receive it on Turn 1
    llm.requests.length = 0;
    settled.length = 0;
    const roBinding = await manager.bind({
      name: "ro-no-mcp",
      cwd: dir,
      profile: "read-only",
      model: "mockllm/mock-model-1",
    });
    assert.deepEqual(roBinding.tools, ["read"]);
    await manager.dispatch({
      taskId: "T-MCP-RO",
      worker: "ro-no-mcp",
      goal: "Verify read-only lacks MCP tool",
      acceptance: ["no mcp tool declared"],
      replyTo: "proxy",
    });
    const roDeadline = Date.now() + 20_000;
    while (Date.now() < roDeadline && settled.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(settled.length, 1);
    assert.deepEqual(
      (llm.requests[0]?.tools ?? []).map((t) => t.function?.name),
      ["read"],
    );
    assert.match(settled[0]!.text, /Tool mcp__mock__ping not found/);
  } finally {
    await manager?.stopAll().catch(() => {});
    manager?.dispose();
    for (const c of clients) {
      await c.stop().catch(() => {});
    }
    await llm.close().catch(() => {});
    removeTempDirWithRetry(dir);
  }
});
