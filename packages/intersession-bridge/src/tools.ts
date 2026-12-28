import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { WorkerManager } from "./worker-manager.ts";
import { generateTaskId, normalizeHistoryRole } from "./worker-manager.ts";
import { formatCapabilitySummary } from "./capability-book.ts";
import { formatCooldownStatusLines } from "./model-priority.ts";
import { DelegationControlParamsSchema } from "./schemas.ts";
import { formatWorkerHistoryText } from "./history-format.ts";
import type {
  DelegationGcResult,
  TaskSpec,
  WorkerGcOptions,
  WorkerHistoryResult,
  WorkerThinkingLevel,
} from "./types.ts";

export interface DelegationControls {
  isEnabled(): boolean;
  enter(ctx: ExtensionContext, option?: string): Promise<void>;
  exit(ctx: ExtensionContext): Promise<void>;
  remove(ctx: ExtensionContext, confirmed: boolean): Promise<void>;
  /** True when this host holds the single-writer session lease (read-only secondary must not mutate). */
  isWritable?(): boolean;
  status(): Promise<string[]>;
  gc(options?: WorkerGcOptions, ctx?: ExtensionContext): Promise<DelegationGcResult>;
  getWorkerNames(): string[];
  /** Called when a tool runs on an already-live session after a cancelled same-file switch. */
  onLiveSessionActivity?(): void;
}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

function ok(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function fail(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details, isError: true };
}

function formatDelegationGcResult(result: DelegationGcResult): string {
  const prefix = result.dryRun ? "Dry run: " : "";
  const summary = `${prefix}GC: workers=${result.workers.length} | tasks=${result.tasks.length} | files=${result.files.length} | orphanGroups=${result.groups.removed.length}`;
  const grace = result.graceProtected?.length
    ? ` | graceProtected=${result.graceProtected.length}`
    : "";
  const head = `${summary}${grace}`;
  const lines = [head];
  if (result.graceProtected?.length) {
    lines.push(
      `Grace-protected: ${result.graceProtected
        .map((entry) => `${entry.name} (~${entry.remainingMinutes}m)`)
        .join("; ")}`,
    );
  }
  if (result.skipped.length) lines.push(`Skipped: ${result.skipped.join("; ")}`);
  return lines.join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asStringArray(value: string[] | undefined): string[] | undefined {
  return value?.length ? value : undefined;
}

const DelegateTaskParams = Type.Object(
  {
    worker: Type.String({ description: "Bound RPC worker name", minLength: 1 }),
    goal: Type.String({ description: "One-sentence task goal", minLength: 1 }),
    scope: Type.Optional(Type.String({ description: "Scope, directories, and background context" })),
    constraints: Type.Optional(
      Type.Array(Type.String({ description: "Explicit forbidden actions or paths" })),
    ),
    acceptance: Type.Array(Type.String({ description: "Verification criteria" }), {
      minItems: 1,
    }),
    artifactPath: Type.Optional(Type.String({ description: "Optional path for a long report" })),
    taskId: Type.Optional(Type.String({ description: "Optional caller-supplied task id" })),
    replyTo: Type.Optional(
      Type.String({ description: "Logical reply target; defaults to binding.parent ?? root actor" }),
    ),
    contextGuidance: Type.Optional(
      Type.Object(
        {
          disposable: Type.Optional(Type.String({ description: "Older context hints that may be safe to fold" })),
          retain: Type.Optional(Type.String({ description: "Key facts or invariants worth retaining" })),
          note: Type.Optional(Type.String({ description: "Additional advisory context note" })),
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
  },
  { additionalProperties: false },
);

const TaskStatusParams = Type.Object(
  {
    taskId: Type.Optional(Type.String()),
    worker: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const TaskSteerParams = Type.Object(
  {
    taskId: Type.String({ minLength: 1 }),
    message: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const TaskAbortParams = Type.Object(
  {
    taskId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const AdvisorySteerParams = Type.Object(
  {
    worker: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Target worker name; omit to advise the root session",
      }),
    ),
    message: Type.String({ minLength: 1 }),
    urgent: Type.Optional(
      Type.Boolean({ description: "Wake an idle/pending_idle target immediately instead of queuing a memo" }),
    ),
  },
  { additionalProperties: false },
);

const WorkerAnswerParams = Type.Object(
  {
    worker: Type.String({ description: "Worker that asked the question", minLength: 1 }),
    answer: Type.Optional(
      Type.String({ description: "Verbatim answer to deliver to the worker" }),
    ),
    requestId: Type.Optional(
      Type.String({ description: "Pending request id; optional when only one question is pending" }),
    ),
    cancel: Type.Optional(Type.Boolean({ description: "Dismiss the question instead of answering" })),
  },
  { additionalProperties: false },
);

const DelegationControlParams = DelegationControlParamsSchema;

const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

const WorkerBindParams = Type.Object(
  {
    name: Type.String({ description: "Worker name", minLength: 1 }),
    cwd: Type.Optional(Type.String({ description: "Worker working directory" })),
    session: Type.Optional(Type.String({ description: "Existing worker session file to resume" })),
    tools: Type.Optional(Type.String({ description: "Comma-separated worker tool list" })),
    model: Type.Optional(Type.String({ description: "Optional provider/model[:thinking] override" })),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    timeout: Type.Optional(
      Type.String({ description: "Optional per-turn timeout override (e.g. '20m' for agy-cli)" }),
    ),
    parent: Type.Optional(Type.String({ description: "Parent session identity" })),
    backend: Type.Optional(
      Type.String({ description: "Runtime backend id (e.g. 'pi-rpc' or 'agy-cli')" }),
    ),
    profile: Type.Optional(
      Type.String({
        description: "Runtime profile configured by active topology policy",
      }),
    ),
  },
  { additionalProperties: false },
);

const WorkerHistoryParams = Type.Object(
  {
    worker: Type.String({ description: "Bound worker name", minLength: 1 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 20 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
    since: Type.Optional(
      Type.Union([Type.String(), Type.Integer()], {
        description: "Timestamp or entry id cursor",
      }),
    ),
    role: Type.Optional(
      Type.Union([
        Type.Literal("assistant"),
        Type.Literal("user"),
        Type.Literal("tool"),
        Type.Literal("bash"),
        Type.Literal("error"),
        Type.Literal("all"),
      ]),
    ),
    onlyErrors: Type.Optional(Type.Boolean({ default: false })),
    includeTools: Type.Optional(Type.Boolean({ default: false })),
    tail: Type.Optional(Type.Boolean({ default: false, description: "Slice newest entries in chronological order" })),
    grep: Type.Optional(Type.String({ description: "Case-insensitive substring match against text, tools, or metadata" })),
    entryId: Type.Optional(Type.String({ description: "Inspect single entry by short id or [index] ordinal up to 60k chars" })),
    raw: Type.Optional(Type.Boolean({ default: false, description: "When true with limit<=3, exempts 280-char single-line slicing and renders full multi-line entry text (up to 60k chars)" })),
    skeleton: Type.Optional(Type.Boolean({ default: false, description: "Return an ultra-light structured context skeleton (<=1600 chars, zero raw body text)" })),
  },
  { additionalProperties: false },
);

const WorkerModelParams = Type.Object(
  {
    worker: Type.String({ description: "Bound RPC worker name", minLength: 1 }),
    action: Type.Optional(
      Type.Union([
        Type.Literal("get"),
        Type.Literal("list"),
        Type.Literal("set"),
      ]),
    ),
    model: Type.Optional(
      Type.String({
        description: "Target model (provider/modelId, modelId, or provider/modelId:thinkingLevel) when action is set",
      }),
    ),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    filter: Type.Optional(
      Type.String({ description: "Optional substring filter when action is list" }),
    ),
    reason: Type.Optional(
      Type.String({ description: "Optional reason when switching model (recorded on cooldown fallback)" }),
    ),
    cooldownMinutes: Type.Optional(
      Type.Number({ minimum: 0.1, maximum: 120, description: "Optional cooldown duration in minutes for manual fallback" }),
    ),
    pin: Type.Optional(
      Type.Boolean({ description: "Pin this model on the worker and disable automatic cooldown recovery" }),
    ),
    interrupt: Type.Optional(
      Type.Boolean({
        description: "Abort an in-flight stalled stream before switching model while preserving the active task",
      }),
    ),
    recover: Type.Optional(
      Type.Boolean({
        description: "After switching model, automatically continue the active task on the new model",
      }),
    ),
  },
  { additionalProperties: false },
);

const WorkerUnbindParams = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union([Type.Literal("discard"), Type.Literal("suspend")], {
        description: 'Offline target state: "discard" (default, irreversible) or "suspend" (recoverable).',
      }),
    ),
  },
  { additionalProperties: false },
);

export function registerDelegationTools(
  pi: ExtensionAPI,
  manager: WorkerManager,
  controls: DelegationControls,
): void {
  pi.registerTool({
    name: "delegate_task",
    label: "Delegate Task",
    defaultActive: false,
    description:
      "Delegate a concrete task with complete background context to a bound worker. Returns immediately with a task id; settled turns are delivered later with natural output plus objective tool telemetry.",
    promptSnippet: "Delegate concrete work to a backend worker with full context",
    promptGuidelines: [
      "Use delegate_task for all concrete file, shell, code, test, and investigation work.",
      "In scope, include task origin, architecture/business motivation, aligned decisions, relevant files and constraints, and roadmap boundaries.",
      "Never try to perform delegated work directly when a worker is available.",
    ],
    parameters: DelegateTaskParams,
    async execute(_toolCallId, params, signal, _onUpdate, _ctx: ExtensionToolContext) {
      controls.onLiveSessionActivity?.();
      if (signal?.aborted) return fail("Delegation aborted before dispatch");

      const taskId = params.taskId?.trim() || generateTaskId();
      const spec: TaskSpec = {
        taskId,
        worker: params.worker,
        goal: params.goal,
        scope: params.scope,
        constraints: asStringArray(params.constraints),
        acceptance: params.acceptance,
        artifactPath: params.artifactPath,
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
        ...(params.contextGuidance ? { contextGuidance: params.contextGuidance } : {}),
        ...(params.unitRationale !== undefined ? { unitRationale: params.unitRationale } : {}),
        ...(params.taskKind !== undefined ? { taskKind: params.taskKind } : {}),
      };

      try {
        const task = await manager.dispatch(spec);
        return ok(
          `[Task #${task.taskId}] dispatched to ${task.worker}`,
          {
            taskId: task.taskId,
            worker: task.worker,
            status: task.status,
          },
        );
      } catch (error) {
        const bound = manager.listWorkerBindings().find((w) => w.name === params.worker);
        const hint =
          !bound || bound.status === "offline"
            ? "If no worker is bound or it is offline, call worker_bind first."
            : "Worker is already online; inspect with task_status, or use task_steer / task_abort on the active task (do not call worker_bind).";
        return fail(`Failed to dispatch task: ${errorMessage(error)}`, {
          taskId,
          worker: params.worker,
          availableWorkers: controls.getWorkerNames(),
          hint,
        });
      }
    },
  });

  pi.registerTool({
    name: "task_status",
    label: "Task Status",
    defaultActive: false,
    description:
      "Actively inspect bound workers against live runtime state, report objective states waiting_llm / running_tool / idle / error / offline(suspended) / offline(discarded), and mirror recent tool and transcript activity.",
    parameters: TaskStatusParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        const lines = await manager.status(params.worker);
        const summary = manager.getStatusSummary();
        const recentlyDiscarded = manager.getRecentlyDiscarded();
        let text = lines.join("\n") || "No workers bound";
        if (params.taskId) {
          text += `\nRequested task: ${params.taskId}`;
        }
        return ok(text, {
          workers: lines,
          taskId: params.taskId,
          summary,
          recentlyDiscarded,
          pendingAsks: manager.getPendingAsks(),
          pendingJobs: Object.fromEntries(
            controls
              .getWorkerNames()
              .map((worker) => [worker, manager.getActiveBgJobs(worker)]),
          ),
        });
      } catch (error) {
        return fail(`Failed to read status: ${errorMessage(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "task_steer",
    label: "Task Steer",
    defaultActive: false,
    description: "Queue a steering correction for a running delegation task.",
    parameters: TaskSteerParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        await manager.steer(params.taskId, params.message);
        return ok(`Steering queued for ${params.taskId}`, {
          taskId: params.taskId,
          queued: true,
        });
      } catch (error) {
        return fail(`Failed to steer task: ${errorMessage(error)}`, {
          taskId: params.taskId,
        });
      }
    },
  });

  pi.registerTool({
    name: "task_abort",
    label: "Task Abort",
    defaultActive: false,
    description: "Abort a running delegation task.",
    parameters: TaskAbortParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        await manager.abort(params.taskId, { caller: manager.getRootActor() });
        return ok(`Task ${params.taskId} aborted`, {
          taskId: params.taskId,
          status: "ABORTED",
        });
      } catch (error) {
        return fail(`Failed to abort task: ${errorMessage(error)}`, {
          taskId: params.taskId,
        });
      }
    },
  });

  pi.registerTool({
    name: "advisory_steer",
    label: "Advisory Steer",
    defaultActive: false,
    description:
      "Deliver a non-blocking advisory steer to another worker or the root session without interrupting in-flight turns.",
    parameters: AdvisorySteerParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      const target = params.worker?.trim() || manager.getRootActor();
      try {
        const result = await manager.advisorySteer(manager.getRootActor(), target, params.message, {
          urgent: params.urgent === true,
        });
        if (!result.delivered) {
          return fail(`Advisory not delivered to ${result.worker}: ${result.reason ?? result.mode}`, {
            ...result,
          });
        }
        return ok(`Advisory delivered to ${result.worker} (mode=${result.mode})`, { ...result });
      } catch (error) {
        return fail(`Failed to advisory-steer ${target}: ${errorMessage(error)}`, { worker: target });
      }
    },
  });

  pi.registerTool({
    name: "context_guidance",
    label: "Context Guidance",
    defaultActive: false,
    description:
      "Send non-binding advisory context management guidance (disposable / retain / note) to a bound worker. Respects the worker's autonomous judgment. Pass wakeIdle: true to wake an idle worker for a silent t1 settlement housekeeping turn (no business report to parent).",
    parameters: Type.Object(
      {
        worker: Type.String({ description: "Target worker name", minLength: 1 }),
        disposable: Type.Optional(Type.String({ description: "Older context hints that may be safe to fold" })),
        retain: Type.Optional(Type.String({ description: "Key facts or invariants worth retaining" })),
        note: Type.Optional(Type.String({ description: "Additional advisory context note" })),
        wakeIdle: Type.Optional(
          Type.Boolean({
            description:
              "Wake an idle worker for silent t1 settlement housekeeping prep; returns mode=wake. Idle only; other states keep steer/memo behavior.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        const result = await manager.contextGuidance(manager.getRootActor(), params.worker, {
          ...(params.disposable !== undefined ? { disposable: params.disposable } : {}),
          ...(params.retain !== undefined ? { retain: params.retain } : {}),
          ...(params.note !== undefined ? { note: params.note } : {}),
          ...(params.wakeIdle === true ? { wakeIdle: true } : {}),
        });
        if (!result.delivered) {
          return fail(`Context guidance not delivered to ${result.worker}: ${result.reason ?? result.mode}`, {
            ...result,
          });
        }
        return ok(`Context guidance delivered to ${result.worker} (mode=${result.mode})`, { ...result });
      } catch (error) {
        return fail(`Failed to send context guidance to ${params.worker}: ${errorMessage(error)}`, {
          worker: params.worker,
        });
      }
    },
  });

  pi.registerTool({
    name: "worker_answer",
    label: "Answer Worker Question",
    defaultActive: false,
    description:
      "Answer (or cancel) a question a worker asked through ask_user. Sends the answer through Pi's native RPC UI response channel and resumes the suspended worker.",
    promptSnippet: "Reply to a blocked worker question",
    promptGuidelines: [
      "Read the [Worker Question] notification for requestId, question and options before answering.",
      "When several questions are pending for the same worker, pass requestId explicitly.",
    ],
    parameters: WorkerAnswerParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        const ask = await manager.answerAsk(params.worker, {
          ...(params.answer !== undefined ? { answer: params.answer } : {}),
          ...(params.requestId ? { requestId: params.requestId } : {}),
          ...(params.cancel === true ? { cancel: true } : {}),
        });
        return ok(
          `${params.cancel ? "Cancelled" : "Answered"} question ${ask.requestId} for ${params.worker}: ${ask.question}`,
          {
            worker: params.worker,
            requestId: ask.requestId,
            question: ask.question,
            cancelled: params.cancel === true,
          },
        );
      } catch (error) {
        return fail(`Failed to answer worker question: ${errorMessage(error)}`, {
          ...(params.requestId ? { requestId: params.requestId } : {}),
          worker: params.worker,
          pendingAsks: manager.getPendingAsks(params.worker),
        });
      }
    },
  });

  pi.registerTool({
    name: "worker_history",
    label: "Worker History",
    defaultActive: false,
    description:
      "Read a bound worker's history online via RPC or offline from its JSONL session file. Use for progress/debug review, not as a substitute for settled-turn telemetry. Pass entryId (short id or [index] ordinal) for one full entry, or raw=true with limit<=3 to exempt 280-char single-line slicing.",
    parameters: WorkerHistoryParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        const entries = await manager.history(
          params.worker,
          {
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
            ...(params.since !== undefined ? { since: params.since } : {}),
            role: normalizeHistoryRole(params.role),
            onlyErrors: params.onlyErrors === true,
            includeTools: params.includeTools === true,
            tail: params.tail === true,
            ...(params.grep !== undefined ? { grep: params.grep } : {}),
            ...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
            raw: params.raw === true,
            skeleton: params.skeleton === true,
          },
        );
        const meta = entries as unknown as WorkerHistoryResult;
        const formatted = formatWorkerHistoryText({
          worker: params.worker,
          entries,
          meta,
          entryId: params.entryId,
          raw: params.raw === true,
          skeleton: params.skeleton === true,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          queryScope: params.entryId
            ? `entryId=${params.entryId}`
            : `worker=${params.worker}:limit=${params.limit ?? 20}`,
        });
        return ok(formatted.output, {
          worker: params.worker,
          entries: params.skeleton === true ? [] : entries,
          ...(params.skeleton === true ? { skeleton: true } : {}),
          totalCount: meta.totalCount ?? entries.length,
          matchedCount: meta.matchedCount ?? entries.length,
          hasMore: meta.hasMore === true,
          truncated: meta.truncated,
          budgetChars: meta.budgetChars,
          omittedEntryCount: meta.omittedEntryCount,
          ...(formatted.footer ? { retainFooter: formatted.footer } : {}),
        });
      } catch (error) {
        return fail(`Failed to read worker history: ${errorMessage(error)}`, {
          worker: params.worker,
        });
      }
    },
  });

  pi.registerTool({
    name: "delegation_control",
    label: "Delegation Control",
    defaultActive: true,
    description:
      "Control Delegation Mode lifecycle. Use only when the user explicitly asks to enter, exit, inspect, or delete delegation state.",
    promptSnippet: "Enter or exit Delegation Mode and inspect delegation state",
    promptGuidelines: [
      "Use delegation_control only for mode lifecycle actions requested by the user.",
      "Use worker_bind to create or resume a worker before calling delegate_task.",
    ],
    parameters: DelegationControlParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionToolContext) {
      controls.onLiveSessionActivity?.();
      if (signal?.aborted) return fail("Delegation control aborted");
      if (
        (params.action === "on" || params.action === "off" || params.action === "delete") &&
        controls.isWritable &&
        !controls.isWritable()
      ) {
        return fail(
          "Cannot execute delegation_control: session is in read-only secondary mode. Run /delegation takeover first.",
          { action: params.action },
        );
      }
      try {
        if (params.action === "on") {
          await controls.enter(ctx, params.option);
          return ok(`Delegation Mode on requested (${params.option ?? "auto"})`, {
            action: "on",
            option: params.option,
          });
        }
        if (params.action === "off") {
          await controls.exit(ctx);
          return ok("Delegation Mode off", { action: "off" });
        }
        if (params.action === "status") {
          const lines = await controls.status();
          return ok(lines.join("\n") || "No delegation state", {
            action: "status",
            lines,
          });
        }
        if (params.action === "discard") {
          const result = await manager.discardWorkers({
            ...(params.workers?.length ? { workers: params.workers } : {}),
            ...(params.allOffline === true ? { allOffline: true } : {}),
            caller: manager.getRootActor(),
          });
          const summary = `Discarded ${result.discarded.length} worker(s): ${result.discarded.join(", ") || "(none)"}`;
          const text = result.skipped.length ? `${summary}\nSkipped: ${result.skipped.join("; ")}` : summary;
          return ok(text, { action: "discard", ...result });
        }
        if (params.action === "gc") {
          const wantsDiscardedOnly =
            params.scope === "discarded" || params.discardedOnly === true || params.retiredOnly === true;
          const wantsAll = params.scope === "all" || params.includeSuspended === true;
          if (wantsDiscardedOnly && wantsAll) {
            return fail('Conflicting GC scope modifiers: cannot combine "discarded" and "all".', {
              action: "gc",
            });
          }
          const result = await controls.gc(
            {
              ...(params.workers?.length ? { workers: params.workers } : {}),
              ...(params.scope ? { scope: params.scope } : {}),
              ...(params.includeSuspended !== undefined ? { includeSuspended: params.includeSuspended } : {}),
              ...(params.discardedOnly !== undefined ? { discardedOnly: params.discardedOnly } : {}),
              ...(params.retiredOnly !== undefined ? { retiredOnly: params.retiredOnly } : {}),
              keepFiles: params.keepFiles === true,
              keepTasks: params.keepTasks === true,
              ignoreBranches: params.ignoreBranches === true,
              dryRun: params.dryRun === true,
              ...(params.force !== undefined ? { force: params.force } : {}),
              ...(params.graceMs !== undefined ? { graceMs: params.graceMs } : {}),
              ...(params.now !== undefined ? { now: params.now } : {}),
            },
            ctx,
          );
          return ok(formatDelegationGcResult(result), { action: "gc", ...result });
        }
        await controls.remove(ctx, params.confirm === true);
        return ok("Delegation delete requested", {
          action: "delete",
          confirmed: params.confirm === true,
        });
      } catch (error) {
        return fail(`Delegation control failed: ${errorMessage(error)}`, {
          action: params.action,
        });
      }
    },
  });

  pi.registerTool({
    name: "worker_bind",
    label: "Bind Worker",
    defaultActive: false,
    description:
      "Create or resume a long-lived RPC worker. Call this before delegate_task when no worker is bound.",
    promptSnippet: "Create or resume an RPC delegation worker",
    promptGuidelines: [
      "Use worker_bind when task_status reports no bound worker.",
      "After worker_bind succeeds, use delegate_task to submit the actual task.",
    ],
    parameters: WorkerBindParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionToolContext) {
      controls.onLiveSessionActivity?.();
      if (signal?.aborted) return fail("Worker bind aborted");
      if (!controls.isEnabled()) {
        return fail("Delegation Mode is off. Call delegation_control(action:'on') first.", {
          name: params.name,
        });
      }

      try {
        const bindParent = params.parent ?? manager.getRootActor();
        const binding = await manager.bind({
          name: params.name,
          cwd: params.cwd ?? ctx.cwd,
          sessionFile: params.session,
          tools: params.tools
            ? params.tools.split(",").map((tool) => tool.trim()).filter(Boolean)
            : undefined,
          model: params.model,
          thinkingLevel: params.thinkingLevel as WorkerThinkingLevel | undefined,
          ...(params.timeout ? { timeout: params.timeout } : {}),
          parent: bindParent,
          ...(params.backend ? { backend: params.backend } : {}),
          ...(params.profile ? { profile: params.profile } : {}),
        });
        const modelLabel = binding.model
          ? ` model=${binding.model}${binding.thinkingLevel ? `:${binding.thinkingLevel}` : ""}`
          : "";
        const capSummary = binding.capabilityBook
          ? ` cap=[${formatCapabilitySummary(binding.capabilityBook)}]`
          : "";
        return ok(
          `Worker ${binding.name} bound (${binding.status}, backend=${binding.backend}, profile=${binding.profile})${modelLabel}${capSummary}`,
          {
            name: binding.name,
            status: binding.status,
            backend: binding.backend,
            profile: binding.profile,
            model: binding.model,
            thinkingLevel: binding.thinkingLevel,
            sessionFile: binding.sessionFile,
            ...(binding.remoteSessionId ? { remoteSessionId: binding.remoteSessionId } : {}),
            ...(binding.capabilityBook ? { capabilityBook: binding.capabilityBook } : {}),
          },
        );
      } catch (error) {
        return fail(`Failed to bind worker ${params.name}: ${errorMessage(error)}`, {
          name: params.name,
          availableWorkers: controls.getWorkerNames(),
        });
      }
    },
  });

  pi.registerTool({
    name: "worker_unbind",
    label: "Unbind Worker",
    defaultActive: false,
    description:
      'Stop and unbind an RPC worker. Default mode="discard" enters irreversible offline(discarded) and detaches parent-child linkage; pass mode="suspend" for recoverable offline(suspended).',
    parameters: WorkerUnbindParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      try {
        const mode = params.mode === "suspend" ? "suspend" : "discard";
        await manager.unbind(params.name, { caller: manager.getRootActor(), mode });
        const lifecycle = mode === "suspend" ? "suspended" : "discarded";
        return ok(`Worker ${params.name} unbound (offline(${lifecycle}))`, {
          name: params.name,
          mode,
          status: "offline",
          lifecycle,
        });
      } catch (error) {
        return fail(`Failed to unbind worker: ${errorMessage(error)}`, {
          name: params.name,
        });
      }
    },
  });

  pi.registerTool({
    name: "worker_model",
    label: "Worker Model",
    defaultActive: false,
    description:
      "Inspect, list, or hot-switch an RPC worker's active model and thinkingLevel at runtime without restarting the worker session.",
    promptSnippet: "Inspect, list, or switch a worker's model and thinking level",
    promptGuidelines: [
      "Use worker_model(action:'list') to inspect available models when unsure of exact provider/modelId.",
      "Use worker_model(action:'set', model:...) to switch a worker to another model or recover from model/provider HTTP errors.",
    ],
    parameters: WorkerModelParams,
    async execute(_toolCallId, params) {
      controls.onLiveSessionActivity?.();
      const action =
        params.action ??
        (params.model ||
        params.thinkingLevel ||
        params.interrupt ||
        params.recover ||
        params.pin !== undefined
          ? "set"
          : "get");
      try {
        if (action === "get") {
          const info = await manager.getWorkerModel(params.worker);
          const modelStr = info.model ?? "(default)";
          const thinkingStr = info.thinkingLevel ? `:${info.thinkingLevel}` : "";
          const avail = info.availableThinkingLevels?.length
            ? ` | availableThinking=[${info.availableThinkingLevels.join(", ")}]`
            : "";
          const fallbackPart = info.fallbackFrom ? ` | fallbackFrom=${info.fallbackFrom}` : "";
          const pinnedPart = info.pinnedModel ? " | pinned=true" : "";
          const cooldownLines = info.cooldown ? formatCooldownStatusLines(info.cooldown) : [];
          return ok(
            [
              `${info.worker}: model=${modelStr}${thinkingStr} | online=${info.online}${info.isStreaming ? " | streaming=true" : ""}${fallbackPart}${pinnedPart}${avail}`,
              ...cooldownLines,
            ].join("\n"),
            { ...info },
          );
        }

        if (action === "list") {
          const listed = await manager.listWorkerModels(params.worker, params.filter);
          const header = `${listed.worker}: current=${listed.current ?? "(default)"}${listed.thinkingLevel ? `:${listed.thinkingLevel}` : ""} | matching models=${listed.models.length}`;
          const cooldownLines = listed.cooldown ? formatCooldownStatusLines(listed.cooldown) : [];
          const shown = listed.models.slice(0, 40);
          const rows = shown.map((m) => {
            const mark = listed.current === m.fullId ? "* " : "  ";
            const meta = [
              m.reasoning ? "reasoning" : undefined,
              m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : undefined,
            ]
              .filter(Boolean)
              .join(", ");
            return `${mark}${m.fullId}${meta ? ` (${meta})` : ""}`;
          });
          if (listed.models.length > shown.length) {
            rows.push(`  ... and ${listed.models.length - shown.length} more (pass filter to narrow)`);
          }
          return ok([header, ...cooldownLines, ...rows].join("\n"), { ...listed });
        }

        const updated = await manager.setWorkerModel(params.worker, {
          model: params.model,
          thinkingLevel: params.thinkingLevel as WorkerThinkingLevel | undefined,
          ...(params.reason ? { reason: params.reason } : {}),
          ...(params.cooldownMinutes !== undefined ? { cooldownMinutes: params.cooldownMinutes } : {}),
          ...(params.pin !== undefined ? { pin: params.pin } : {}),
          ...(params.interrupt !== undefined ? { interrupt: params.interrupt } : {}),
          ...(params.recover !== undefined ? { recover: params.recover } : {}),
        });
        const modelStr = updated.model ?? "(default)";
        const thinkingStr = updated.thinkingLevel ? `:${updated.thinkingLevel}` : "";
        const note = updated.note ? ` (${updated.note})` : "";
        return ok(
          `${updated.worker}: switched to ${modelStr}${thinkingStr}${note}`,
          { ...updated },
        );
      } catch (error) {
        return fail(`Failed to ${action} worker model for ${params.worker}: ${errorMessage(error)}`, {
          worker: params.worker,
          action,
        });
      }
    },
  });
}
