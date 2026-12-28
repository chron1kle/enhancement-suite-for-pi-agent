import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ManagedBackgroundManager } from "./bg-manager.ts";
import {
  getActiveStopController,
  STW_STOP_POLL_INTERVAL_MS,
  type StwStopController,
} from "./stw-stop.ts";
import { getMessages } from "./i18n/index.ts";
import type { ManagedBackgroundJob } from "./types.ts";

const ASK_USER_PREFIX = "[ask_user]";

export function parseWorkerToolsEnv(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env.PI_DELEGATION_WORKER_TOOLS;
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);
}

export function formatAskUserTitle(
  question: string,
  options: { urgency?: "normal" | "high"; allowFreeText?: boolean } = {},
): string {
  const urgency = options.urgency === "high" ? "[urgency=high]" : "";
  const freeText = options.allowFreeText ? "[freeText]" : "";
  return `${ASK_USER_PREFIX}${urgency}${freeText} ${question}`;
}

export function parseAskUserTitle(title: string): {
  question: string;
  urgency: "normal" | "high";
  allowFreeText: boolean;
} | undefined {
  if (!title.startsWith(ASK_USER_PREFIX)) return undefined;
  let rest = title.slice(ASK_USER_PREFIX.length);
  let urgency: "normal" | "high" = "normal";
  let allowFreeText = false;
  const urgencyMatch = rest.match(/^\[urgency=(normal|high)\]/);
  if (urgencyMatch) {
    urgency = urgencyMatch[1] as "normal" | "high";
    rest = rest.slice(urgencyMatch[0].length);
  }
  if (rest.startsWith("[freeText]")) {
    allowFreeText = true;
    rest = rest.slice("[freeText]".length);
  }
  return { question: rest.trim(), urgency, allowFreeText };
}

type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike };

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  structuredContent: JsonLike;
  isError?: boolean;
}

function asJson(details: Record<string, unknown>): JsonLike {
  return JSON.parse(JSON.stringify(details)) as JsonLike;
}

function ok(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details, structuredContent: asJson(details) };
}

function fail(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details, structuredContent: asJson(details), isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const AskUserParams = Type.Object(
  {
    question: Type.String({ minLength: 1, description: "The question to ask the human" }),
    options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Optional choices" })),
    allowFreeText: Type.Optional(Type.Boolean({ description: "Allow an answer outside the choices" })),
    urgency: Type.Optional(
      Type.Union([Type.Literal("normal"), Type.Literal("high")], { default: "normal" }),
    ),
  },
  { additionalProperties: false },
);

const BgRunParams = Type.Object(
  {
    command: Type.String({ minLength: 1, description: "Shell command to keep running in the background" }),
    label: Type.Optional(Type.String({ description: "Short human-readable label" })),
    cwd: Type.Optional(Type.String({ description: "Working directory for the command" })),
    detach: Type.Optional(Type.Boolean({ description: "Mark as a detached long-running service (does not block task completion)" })),
  },
  { additionalProperties: false },
);

const BgStatusParams = Type.Object(
  {
    jobId: Type.Optional(Type.String({ description: "Managed job id; omit to list all jobs" })),
    tailLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 200, default: 12 })),
    detach: Type.Optional(Type.Boolean({ description: "Change the detach status of the specified job" })),
  },
  { additionalProperties: false },
);

const BgStopParams = Type.Object(
  {
    jobId: Type.String({ minLength: 1, description: "Managed job id to terminate or detach" }),
    detach: Type.Optional(Type.Boolean({ description: "If true, mark the job as a detached long-running service instead of terminating it" })),
  },
  { additionalProperties: false },
);

export interface WorkerToolRegistrationOptions {
  /** Effective allowlist. Falls back to PI_DELEGATION_WORKER_TOOLS. */
  allowedTools?: string[];
  /** Optional stop-gate controller override (defaults to active process controller). */
  stopController?: StwStopController;
  /** Optional worker identity for stop-gate lookup (defaults to PI_DELEGATION_WORKER_NAME). */
  workerName?: string;
}

/**
 * Register only the controlled tools authorized for this worker process.
 * The UI dialogs are Pi-native: ctx.ui.select/input emit extension_ui_request and
 * resolve when the harness writes extension_ui_response back to RPC stdin.
 */
export function registerWorkerTools(
  pi: ExtensionAPI,
  options: WorkerToolRegistrationOptions = {},
): void {
  const allowed = new Set(options.allowedTools?.length ? options.allowedTools : parseWorkerToolsEnv());
  const resolveWorkerName = (): string =>
    (options.workerName ?? process.env.PI_DELEGATION_WORKER_NAME ?? "").trim();
  const resolveStopController = (): StwStopController | undefined =>
    options.stopController ?? getActiveStopController();
  const isStopLatched = (): boolean => {
    const controller = resolveStopController();
    const workerName = resolveWorkerName();
    if (!controller || !workerName) return false;
    return controller.isWorkerStopped(workerName);
  };
  let busy = false;
  let stopPollTimer: ReturnType<typeof setInterval> | undefined;
  let stopUnsubscribe: (() => void) | undefined;
  let subscribedController: StwStopController | undefined;
  const pendingWakeups: ManagedBackgroundJob[] = [];
  const clearStopPollTimer = (): void => {
    if (stopPollTimer) {
      clearInterval(stopPollTimer);
      stopPollTimer = undefined;
    }
  };
  const detachStopListener = (): void => {
    stopUnsubscribe?.();
    stopUnsubscribe = undefined;
    subscribedController = undefined;
  };
  const ensureStopWatch = (): void => {
    const controller = resolveStopController();
    if (controller && controller !== subscribedController) {
      detachStopListener();
      subscribedController = controller;
      stopUnsubscribe = controller.onChange(() => {
        if (!busy && !isStopLatched() && pendingWakeups.length > 0) {
          flushPendingWakeups();
        }
      });
    }
    if (!stopPollTimer && pendingWakeups.length > 0 && isStopLatched()) {
      stopPollTimer = setInterval(() => {
        if (pendingWakeups.length === 0) {
          clearStopPollTimer();
          return;
        }
        if (busy || isStopLatched()) return;
        flushPendingWakeups();
      }, STW_STOP_POLL_INTERVAL_MS);
      stopPollTimer.unref?.();
    }
  };
  const flushPendingWakeups = (): void => {
    if (busy) return;
    if (isStopLatched()) {
      if (pendingWakeups.length > 0) ensureStopWatch();
      return;
    }
    clearStopPollTimer();
    while (pendingWakeups.length > 0) {
      const job = pendingWakeups.shift()!;
      const label = job.label ? `${job.label} (${job.id})` : job.id;
      const m = getMessages().workerTools;
      pi.sendUserMessage(
        m.backgroundJobDone(label, job.id, job.exitCode, job.logPath),
        { deliverAs: "followUp" },
      );
    }
  };
  pi.on("agent_start", () => {
    busy = true;
  });
  pi.on("agent_end", () => {
    busy = false;
    flushPendingWakeups();
  });
  pi.on("agent_settled", () => {
    busy = false;
    flushPendingWakeups();
  });

  const bg = new ManagedBackgroundManager({
    onJobFinished: (job) => {
      // Detached long-running services must not wake an idle node on exit.
      if (job.detach === true) {
        pi.appendEntry("delegation-bg-state", {
          activeJobs: bg.getActiveJobs(),
          followUpPending: pendingWakeups.length > 0,
        });
        return;
      }
      // Non-detached jobs always enqueue (deduped) so both busy mid-turn exits and
      // pending_idle (busy === false) exits deliver their followUp wakeup reliably.
      // Enqueue BEFORE publishing delegation-bg-state so the outer bridge can see
      // followUpPending and never settle the active TaskRecord ahead of the wakeup.
      if (!pendingWakeups.some((queued) => queued.id === job.id)) pendingWakeups.push(job);
      pi.appendEntry("delegation-bg-state", {
        activeJobs: bg.getActiveJobs(),
        followUpPending: pendingWakeups.length > 0,
      });
      if (isStopLatched()) {
        ensureStopWatch();
        return;
      }
      if (busy) return;
      flushPendingWakeups();
    },
  });
  pi.on("session_shutdown", () => {
    clearStopPollTimer();
    detachStopListener();
    bg.shutdown();
  });

  if (allowed.has("ask_user")) {
    pi.registerTool({
      name: "ask_user",
      label: "Ask User",
      defaultActive: true,
      description:
        "Ask the human a question when a real decision, ambiguity, or missing authorization blocks progress. Returns the answer verbatim.",
      promptSnippet: "Ask the human a blocking question with optional choices",
      promptGuidelines: [
        "Use ask_user only for genuine blockers; do not use it to announce progress.",
        "Prefer concise questions; include enough context for a human to decide.",
      ],
      parameters: AskUserParams,
      async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionToolContext) {
        if (signal?.aborted) return fail("ask_user aborted");
        const question = params.question.trim();
        if (!question) return fail("question is required");
        if (!ctx.hasUI) return fail("The current worker session has no UI channel for questions.");

        const opts = (params.options ?? []).map((option) => option.trim()).filter(Boolean);
        const urgency = params.urgency ?? "normal";
        const allowFreeText = params.allowFreeText === true;
        const title = formatAskUserTitle(question, { urgency, allowFreeText });
        const method = opts.length > 0 ? "select" : "input";
        const freeTextSuffix = getMessages().workerTools.freeTextSuffix;
        const displayOptions = allowFreeText
          ? [...opts, `${freeTextSuffix}${getMessages().workerTools.freeTextHint}`]
          : opts;

        try {
          const answer =
            method === "select"
              ? await ctx.ui.select(title, displayOptions)
              : await ctx.ui.input(title, "Type your answer");
          if (answer === undefined) {
            return fail("Question was cancelled by the human.", {
              question,
              options: opts,
              urgency,
              method,
              cancelled: true,
            });
          }
          return ok(answer, {
            question,
            answer,
            ...(opts.length ? { options: opts } : {}),
            urgency,
            method,
            allowFreeText,
            cancelled: false,
          });
        } catch (error) {
          return fail(`ask_user failed: ${errorMessage(error)}`, { question, urgency, method });
        }
      },
    });
  }

  if (allowed.has("bg_run")) {
    pi.registerTool({
      name: "bg_run",
      label: "Background Run",
      defaultActive: true,
      description:
        "Start a managed long-running command in the background. Returns jobId, pid, logPath and the current running jobs immediately.",
      promptSnippet: "Start a managed background command",
      promptGuidelines: [
        "Use bg_run for long-running builds, servers, or watchers that would otherwise block reasoning.",
        "Read results with bg_status and stop leftovers with bg_stop before finishing.",
      ],
      parameters: BgRunParams,
      async execute(_toolCallId, params) {
        try {
          const job = bg.run(params.command, params.label, params.cwd, params.detach);
          const { activeJobs } = await bg.status(undefined, 0);
          const detachNote = params.detach ? " [DETACHED SERVICE - will not block task completion]" : "";
          return ok(
            `Started background job ${job.id}${job.pid ? ` (pid=${job.pid})` : ""}${detachNote}. Log: ${job.logPath}. Active jobs: ${activeJobs.length}.`,
            { job, activeJobs, jobs: [job] },
          );
        } catch (error) {
          return fail(`bg_run failed: ${errorMessage(error)}`);
        }
      },
    });
  }

  if (allowed.has("bg_status")) {
    pi.registerTool({
      name: "bg_status",
      label: "Background Status",
      defaultActive: true,
      description:
        "Inspect one or all managed background jobs: status, exit code, elapsed time, log tail, and the normalized activeJobs list.",
      promptSnippet: "Inspect managed background jobs and log tails",
      parameters: BgStatusParams,
      async execute(_toolCallId, params) {
        try {
          const result = await bg.status(params.jobId, params.tailLines ?? 12, params.detach);
          const job = result.job ?? result.jobs[result.jobs.length - 1];
          const text = result.jobs.length
            ? result.jobs
                .map((item) => {
                  const tail = item.tail?.length ? `\n${item.tail.map((line) => `  | ${line}`).join("\n")}` : "";
                  const dtag = item.detach ? " [DETACHED]" : "";
                  return `${item.id}${item.label ? ` (${item.label})` : ""}${dtag}: ${item.status} exit=${item.exitCode ?? "pending"} elapsed=${item.elapsedMs}ms log=${item.logPath}${tail}`;
                })
                .join("\n")
            : "No managed background jobs.";
          return ok(text, { ...result, ...(job ? { job } : {}) });
        } catch (error) {
          return fail(`bg_status failed: ${errorMessage(error)}`);
        }
      },
    });
  }

  if (allowed.has("bg_stop")) {
    pi.registerTool({
      name: "bg_stop",
      label: "Background Stop",
      defaultActive: true,
      description:
        "Terminate a managed background job and return its latest status plus the remaining activeJobs list.",
      promptSnippet: "Stop a managed background job",
      parameters: BgStopParams,
      async execute(_toolCallId, params) {
        try {
          if (params.detach === true) {
            const result = await bg.status(params.jobId, 0, true);
            const job = result.job ?? result.jobs[0];
            return ok(`Detached background job ${params.jobId}: marked as detached service`, {
              job,
              activeJobs: result.activeJobs,
            });
          }
          const job = bg.stop(params.jobId);
          const { activeJobs } = await bg.status(undefined, 0);
          return ok(`Stopped background job ${job.id}: ${job.status}`, { job, activeJobs });
        } catch (error) {
          return fail(`bg_stop failed: ${errorMessage(error)}`);
        }
      },
    });
  }
}
