import http from "node:http";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  formatActiveCooldownsSummary,
  formatContextUsage,
  formatProfileModelTiers,
  formatWorkerStatus,
} from "./topology.ts";
import { parseWorkerToolsEnv } from "./worker-tools.ts";
import { formatWorkerHistoryText } from "./history-format.ts";
import type { IpcAction, TopologySnapshot, WorkerHistoryEntry, WorkerHistoryResult } from "./types.ts";

export interface IpcClientOptions {
  url: string;
  token: string;
  workerName: string;
  profile: string;
  allowedTools?: string[];
  allowedActions?: IpcAction[];
}

type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike };

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  structuredContent: JsonLike;
  isError?: boolean;
}

function ok(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details, structuredContent: JSON.parse(JSON.stringify(details)) };
}

function fail(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { ...ok(text, details), isError: true };
}

function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const IPC_TOOL_ACTIONS: Record<string, string> = {
  worker_bind: "bind",
  worker_unbind: "unbind",
  worker_model: "model",
  delegate_task: "delegate",
  task_status: "status",
  task_steer: "steer",
  task_abort: "abort",
  worker_history: "history",
  worker_answer: "answer",
  advisory_steer: "advisory_steer",
  context_guidance: "context_guidance",
  session_report: "session_report",
};

const ThinkingLevel = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

/**
 * Local IPC uses node:http rather than global fetch/undici to avoid undici header timeout limits.
 */
function ipcRequest(
  options: IpcClientOptions,
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const endpoint = new URL(`${options.url.replace(/\/$/, "")}/${action}`);
  const body = JSON.stringify(args);
  return new Promise<unknown>((resolve, reject) => {
    const req = http.request(
      endpoint,
      {
        method: "POST",
        headers: {
          "authorization": `Bearer ${options.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.once("end", () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              ok?: boolean;
              result?: unknown;
              error?: string;
            };
            const status = res.statusCode ?? 200;
            if (status < 200 || status >= 300 || payload.ok !== true) {
              reject(new Error(payload.error ?? `IPC ${action} failed (${status})`));
              return;
            }
            resolve(payload.result);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(0);
    const onAbort = (): void => {
      req.destroy(new Error(`IPC ${action} aborted`));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    req.once("close", () => {
      signal?.removeEventListener("abort", onAbort);
    });
    req.end(body);
  });
}

export function formatTopologySnapshot(snapshot: TopologySnapshot): string {
  const currentMaxDepth = snapshot.nodes.reduce((max, node) => Math.max(max, node.depth ?? 1), 0);
  const depthThreshold = snapshot.depthNoticeThreshold;
  const hasDeepBranching =
    depthThreshold !== undefined &&
    depthThreshold > 0 &&
    snapshot.nodes.some((node) => node.canSpawnChildren && (node.depth ?? 1) >= depthThreshold);
  const lines = [
    `[Subtree Topology Status] generatedAt=${new Date(snapshot.generatedAt).toISOString()} currentMaxDepth=${currentMaxDepth}`,
  ];
  if (snapshot.modelPriority) {
    const mp = snapshot.modelPriority;
    const cooldownMin = Math.max(1, Math.round(mp.cooldownMs / 60_000));
    const tiersText = formatProfileModelTiers(mp.profileChains);
    const cooldownText = formatActiveCooldownsSummary(mp.activeCooldowns);
    lines.push(
      `modelTiers (pi-rpc, ${cooldownMin}m cooldown): ${tiersText || "(none)"} | activeCooldown: ${cooldownText}`,
    );
  }
  const walk = (nodes: TopologySnapshot["root"], depth: number): void => {
    for (const node of nodes) {
      const task = node.activeTasks[0];
      const ctxLabel = formatContextUsage(node.contextUsage);
      const modelTag = node.model
        ? `model=${node.model}${node.thinkingLevel ? `:${node.thinkingLevel}` : ""}${node.fallbackFrom ? "(fallback)" : ""}`
        : "";
      const tags = [
        `depth=${node.depth ?? depth + 1}`,
        `status=${formatWorkerStatus({ status: node.status, lifecycle: node.lifecycle })}`,
        `profile=${node.profile}`,
        node.backend ? `backend=${node.backend}` : "",
        modelTag,
        node.capabilitySummary ? `cap=[${node.capabilitySummary}]` : "",
        ctxLabel ?? "",
        node.messageCount !== undefined ? `msgs=${node.messageCount}` : "",
        task ? `task=${task.taskId}:${task.workerState ?? task.status}` : "",
        node.pendingAsk ? `ask=${node.pendingAsk.requestId}:${node.pendingAsk.question}` : "",
        node.error ? `error=${node.error}` : "",
        node.directSteerPhase ? `directSteer=${node.directSteerPhase}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`${"  ".repeat(depth)}${depth === 0 ? "└─ " : "├─ "}${node.name} [${tags}]`);
      for (const extra of node.activeTasks.slice(1)) {
        lines.push(`${"  ".repeat(depth + 1)}task=${extra.taskId}:${extra.workerState ?? extra.status}`);
      }
      walk(node.children, depth + 1);
    }
  };
  walk(snapshot.root, 0);
  if (hasDeepBranching) {
    lines.push(`[DEPTH_NOTICE] Deep nesting detected (depth >= ${depthThreshold}); audit whether intermediate pass-through coordinators can be consolidated.`);
  }
  return lines.join("\n");
}

/** Register control-plane tools and the temporary context-tail topology injection. */
export function registerIpcTools(pi: ExtensionAPI, options: IpcClientOptions): void {
  const allowedTools = new Set(options.allowedTools?.length ? options.allowedTools : parseWorkerToolsEnv());
  const allowedActionSet = options.allowedActions
    ? new Set<string>(options.allowedActions)
    : undefined;
  const allowed = new Set(
    Object.keys(IPC_TOOL_ACTIONS).filter(
      (name) =>
        allowedTools.has(name) &&
        (!allowedActionSet || allowedActionSet.has(IPC_TOOL_ACTIONS[name]!)),
    ),
  );
  const actions = [...allowed];
  if (actions.length === 0) return;

  const call = async (
    action: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> => {
    try {
      const result = await ipcRequest(options, action, args, signal);
      const isError =
        typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
      return { ...ok(asJson(result), { action, result }), ...(isError ? { isError: true } : {}) };
    } catch (error) {
      return fail(`IPC ${action} failed: ${error instanceof Error ? error.message : String(error)}`, { action });
    }
  };

  if (allowed.has("worker_bind")) {
    pi.registerTool({
      name: "worker_bind",
      label: "Bind Subworker",
      defaultActive: true,
      description: "Create or resume a child worker. The parent is always anchored to this worker.",
      parameters: Type.Object({
        name: Type.String({ minLength: 1 }),
        cwd: Type.Optional(Type.String()),
        session: Type.Optional(Type.String()),
        backend: Type.Optional(
          Type.String({ description: "Runtime backend: 'pi-rpc' (default) or 'agy-cli'" }),
        ),
        profile: Type.Optional(Type.String()),
        model: Type.Optional(Type.String()),
        thinkingLevel: Type.Optional(ThinkingLevel),
        observeScope: Type.Optional(Type.Union([Type.Literal("subtree"), Type.Literal("all")])),
        timeout: Type.Optional(Type.String()),
        tools: Type.Optional(Type.Array(Type.String())),
      }, { additionalProperties: false }),
      async execute(_id, params) {
        return call("bind", { ...params, parent: options.workerName });
      },
    });
  }

  if (allowed.has("worker_unbind")) {
    pi.registerTool({
      name: "worker_unbind",
      label: "Unbind Subworker",
      defaultActive: true,
      description:
        'Stop and unbind one of your descendant workers with cascade cleanup. Default mode="discard" is irreversible; pass mode="suspend" to retain parent-child linkage for later resume.',
      parameters: Type.Object(
        {
          name: Type.String({ minLength: 1 }),
          mode: Type.Optional(
            Type.Union([Type.Literal("discard"), Type.Literal("suspend")], {
              description: 'Offline target state: "discard" (default, irreversible) or "suspend" (recoverable).',
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_id, params) {
        return call("unbind", {
          worker: params.name,
          ...(params.mode ? { mode: params.mode } : {}),
        });
      },
    });
  }

  if (allowed.has("worker_model")) {
    pi.registerTool({
      name: "worker_model",
      label: "Worker Model",
      defaultActive: true,
      description: "Inspect or switch the model of a worker you are allowed to control.",
      parameters: Type.Object({
        worker: Type.String({ minLength: 1 }),
        action: Type.Optional(
          Type.Union([Type.Literal("get"), Type.Literal("list"), Type.Literal("set")]),
        ),
        model: Type.Optional(Type.String()),
        thinkingLevel: Type.Optional(ThinkingLevel),
        filter: Type.Optional(Type.String()),
        reason: Type.Optional(Type.String()),
        cooldownMinutes: Type.Optional(Type.Number({ minimum: 0.1, maximum: 120 })),
        pin: Type.Optional(Type.Boolean()),
        interrupt: Type.Optional(Type.Boolean()),
        recover: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      async execute(_id, params) {
        return call("model", params);
      },
    });
  }

  if (allowed.has("delegate_task")) {
    pi.registerTool({
      name: "delegate_task",
      label: "Delegate Task",
      defaultActive: true,
      description:
        "Delegate a concrete task to a descendant worker. Non-blocking: returns immediately with taskId; settlement, errors, ask_user, and aborts push automatically.",
      parameters: Type.Object({
        worker: Type.String({ minLength: 1 }),
        goal: Type.String({ minLength: 1 }),
        scope: Type.Optional(Type.String()),
        constraints: Type.Optional(Type.Array(Type.String())),
        acceptance: Type.Array(Type.String(), { minItems: 1 }),
        artifactPath: Type.Optional(Type.String()),
        taskId: Type.Optional(Type.String()),
        replyTo: Type.Optional(Type.String()),
        contextGuidance: Type.Optional(
          Type.Object(
            {
              disposable: Type.Optional(Type.String()),
              retain: Type.Optional(Type.String()),
              note: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
          ),
        ),
        unitRationale: Type.Optional(
          Type.String({ description: "Why this task is an indivisible unit-task (information + acceptance closure)" }),
        ),
        taskKind: Type.Optional(
          Type.Union([Type.Literal("macro"), Type.Literal("unit"), Type.Literal("rework")], {
            description: "Task boundary kind: macro, unit, or rework",
          }),
        ),
      }, { additionalProperties: false }),
      async execute(_id, params, signal) {
        return call("delegate", params, signal);
      },
    });
  }

  if (allowed.has("task_status")) {
    pi.registerTool({
      name: "task_status",
      label: "Task Status",
      defaultActive: true,
      description: "Read objective status for a visible worker.",
      parameters: Type.Object(
        {
          worker: Type.Optional(Type.String()),
          taskId: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
      async execute(_id, params) {
        return call("status", params);
      },
    });
  }

  if (allowed.has("task_steer")) {
    pi.registerTool({
      name: "task_steer",
      label: "Task Steer",
      defaultActive: true,
      description: "Steer a task running in a descendant worker.",
      parameters: Type.Object({ taskId: Type.String(), message: Type.String() }, { additionalProperties: false }),
      async execute(_id, params) {
        return call("steer", params);
      },
    });
  }

  if (allowed.has("task_abort")) {
    pi.registerTool({
      name: "task_abort",
      label: "Task Abort",
      defaultActive: true,
      description: "Abort a task running in a descendant worker.",
      parameters: Type.Object({ taskId: Type.String() }, { additionalProperties: false }),
      async execute(_id, params) {
        return call("abort", params);
      },
    });
  }

  if (allowed.has("worker_history")) {
    pi.registerTool({
      name: "worker_history",
      label: "Worker History",
      defaultActive: true,
      description: "Read a visible worker's history through the controlled IPC bridge.",
      parameters: Type.Object({
        worker: Type.String({ minLength: 1 }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        since: Type.Optional(Type.Union([Type.String(), Type.Integer()])),
        role: Type.Optional(Type.String()),
        onlyErrors: Type.Optional(Type.Boolean()),
        includeTools: Type.Optional(Type.Boolean()),
        tail: Type.Optional(Type.Boolean()),
        grep: Type.Optional(Type.String()),
        entryId: Type.Optional(Type.String({ description: "Inspect single entry by short id or [index] ordinal up to 60k chars" })),
        raw: Type.Optional(Type.Boolean({ description: "When true with limit<=3, exempts 280-char single-line slicing and renders full multi-line entry text (up to 60k chars)" })),
        skeleton: Type.Optional(Type.Boolean({ description: "Return an ultra-light structured context skeleton (<=1600 chars, zero raw body text)" })),
      }, { additionalProperties: false }),
      async execute(_id, params) {
        const result = await call("history", params);
        if (result.isError) return result;
        const raw = (result.details as { result?: unknown } | undefined)?.result;
        if (
          params.skeleton === true &&
          raw &&
          typeof raw === "object" &&
          typeof (raw as { skeleton?: unknown }).skeleton === "string"
        ) {
          return ok((raw as { skeleton: string }).skeleton, {
            ...result.details,
          });
        }
        if (!raw || typeof raw !== "object" || !Array.isArray((raw as { entries?: unknown }).entries)) {
          return result;
        }
        const payload = raw as WorkerHistoryResult;
        if (!Array.isArray(payload.entries)) return result;
        const formatted = formatWorkerHistoryText({
          worker: typeof params.worker === "string" ? params.worker : "worker",
          entries: payload.entries as WorkerHistoryEntry[],
          meta: payload,
          entryId: typeof params.entryId === "string" ? params.entryId : undefined,
          raw: params.raw === true,
          skeleton: params.skeleton === true,
          ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
          queryScope: typeof params.entryId === "string"
            ? `entryId=${params.entryId}`
            : `worker=${String(params.worker ?? "")}:limit=${String(params.limit ?? 20)}`,
        });
        return ok(formatted.output, {
          ...result.details,
          ...(formatted.footer ? { retainFooter: formatted.footer } : {}),
        });
      },
    });
  }

  if (allowed.has("worker_answer")) {
    pi.registerTool({
      name: "worker_answer",
      label: "Worker Answer",
      defaultActive: true,
      description: "Answer or cancel a question asked by a descendant worker. Non-blocking; returns immediately after delivering the answer.",
      parameters: Type.Object({
        worker: Type.String({ minLength: 1 }),
        answer: Type.Optional(Type.String()),
        requestId: Type.Optional(Type.String()),
        cancel: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      async execute(_id, params, signal) {
        return call("answer", params, signal);
      },
    });
  }

  if (allowed.has("advisory_steer")) {
    pi.registerTool({
      name: "advisory_steer",
      label: "Advisory Steer",
      defaultActive: true,
      description:
        "Deliver a non-blocking advisory steer to another worker or the root session. Running pi-rpc targets are steered live; dormant targets queue a memo (urgent wakes immediately).",
      parameters: Type.Object(
        {
          worker: Type.Optional(Type.String({ minLength: 1 })),
          message: Type.String({ minLength: 1 }),
          urgent: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      async execute(_id, params, signal) {
        return call("advisory_steer", params, signal);
      },
    });
  }

  if (allowed.has("context_guidance")) {
    pi.registerTool({
      name: "context_guidance",
      label: "Context Guidance",
      defaultActive: true,
      description:
        "Send non-binding advisory context management guidance (disposable / retain / note) to a descendant worker. Respects the worker's autonomous judgment. Pass wakeIdle: true to wake an idle worker for silent t1 settlement housekeeping prep.",
      parameters: Type.Object(
        {
          worker: Type.String({ minLength: 1 }),
          disposable: Type.Optional(Type.String()),
          retain: Type.Optional(Type.String()),
          note: Type.Optional(Type.String()),
          wakeIdle: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      async execute(_id, params, signal) {
        return call("context_guidance", params, signal);
      },
    });
  }

  if (allowed.has("session_report")) {
    pi.registerTool({
      name: "session_report",
      label: "Session Report",
      defaultActive: true,
      description:
        'Controlled NON-BLOCKING mid-flight report to your direct parent (default) or an online resident monitor node. STRICT negative list: use ONLY to flag a real progress milestone, contract drift, risk warning, or to ack/request a resident monitor; NEVER for routine step-by-step chatter or right before settling. If you are blocked waiting for a supervisor decision, call ask_user instead. Default mode="memo" (0 extra LLM wakeup); use "alert" only for a genuine rate-limited wakeup (60s cooldown & max 5/task to parent). Prefer mode="memo" for monitor acks.',
      parameters: Type.Object(
        {
          target: Type.Optional(
            Type.String({
              minLength: 1,
              default: "parent",
              description:
                'Target recipient: "parent" (default, direct parent) or an online resident monitor node name.',
            }),
          ),
          mode: Type.Optional(
            Type.Union([Type.Literal("memo"), Type.Literal("alert")], {
              default: "memo",
              description:
                '"memo" (default, 0 extra LLM wakeup) or "alert" (rate-limited wakeup: 60s cooldown & max 5/task to parent).',
            }),
          ),
          category: Type.Optional(
            Type.Union([
              Type.Literal("progress_milestone"),
              Type.Literal("contract_drift"),
              Type.Literal("risk_warning"),
              Type.Literal("monitor_ack"),
              Type.Literal("monitor_request"),
            ]),
          ),
          message: Type.String({ minLength: 1, maxLength: 1200 }),
        },
        { additionalProperties: false },
      ),
      async execute(_id, params, signal) {
        return call("session_report", params, signal);
      },
    });
  }

  // Leaf workers granted ONLY session_report must never poll /subtree on every
  // turn or receive the [Subtree Topology Status] context injection.
  const hasSubtreeObserver = !allowedActionSet
    ? actions.some((a) => a !== "session_report")
    : allowedActionSet.has("subtree");
  if (hasSubtreeObserver) {
    pi.on("context", async (event) => {
      let snapshot: TopologySnapshot;
      try {
        // Context injection is a read-only peek: do not ACK Direct-Steer memos here.
        snapshot = (await ipcRequest(options, "subtree", { acknowledgeMemos: false })) as TopologySnapshot;
      } catch {
        return undefined;
      }
      const pendingMemos = snapshot.pendingMemos ?? [];
      const hasSubtree = snapshot.nodes.length > 1;
      if (!hasSubtree && pendingMemos.length === 0) return undefined;
      const injection = [formatTopologySnapshot(snapshot), ...pendingMemos].join("\n\n");
      return {
        messages: [
          ...event.messages,
          { role: "user" as const, content: injection, timestamp: Date.now() },
        ],
      };
    });
  }
}
