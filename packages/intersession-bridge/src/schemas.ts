import { Static, Type } from "typebox";

export const TaskSpecSchema = Type.Object(
  {
    taskId: Type.Optional(Type.String({ description: "Optional caller-supplied task id" })),
    worker: Type.String({ description: "Bound worker name", minLength: 1 }),
    goal: Type.String({ description: "One-sentence task goal", minLength: 1 }),
    scope: Type.Optional(Type.String({ description: "Scope and context for the task" })),
    constraints: Type.Optional(
      Type.Array(Type.String({ description: "Forbidden actions or paths" })),
    ),
    acceptance: Type.Array(Type.String({ description: "Verification criteria" }), {
      minItems: 1,
    }),
    artifactPath: Type.Optional(Type.String({ description: "Optional path for a long report" })),
    replyTo: Type.Optional(Type.String({ description: "Logical reply target", default: "proxy" })),
    unitRationale: Type.Optional(Type.String({ description: "Indivisible unit-task information/acceptance closure rationale" })),
    taskKind: Type.Optional(
      Type.Union([Type.Literal("macro"), Type.Literal("unit"), Type.Literal("rework")], {
        description: "Task boundary kind: macro, unit, or rework",
      }),
    ),
  },
  { additionalProperties: false },
);

export type TaskSpecInput = Static<typeof TaskSpecSchema>;

export const DelegationControlParamsSchema = Type.Object(
  {
    action: Type.Union([
      Type.Literal("on"),
      Type.Literal("off"),
      Type.Literal("status"),
      Type.Literal("discard"),
      Type.Literal("delete"),
      Type.Literal("gc"),
    ]),
    option: Type.Optional(
      Type.Union([Type.Literal("resume"), Type.Literal("renew")]),
    ),
    workers: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { description: "Worker names to discard or collect" }),
    ),
    allOffline: Type.Optional(
      Type.Boolean({ description: "Discard all offline(suspended) workers when action is discard" }),
    ),
    scope: Type.Optional(
      Type.Union([Type.Literal("discarded"), Type.Literal("all")], {
        description:
          'GC ledger collection scope: "discarded" (default) or "all" (also collects offline(suspended) workers)',
      }),
    ),
    includeSuspended: Type.Optional(
      Type.Boolean({ description: "Include offline(suspended) workers during gc" }),
    ),
    discardedOnly: Type.Optional(
      Type.Boolean({ description: "Only collect lifecycle=discarded offline workers (default)" }),
    ),
    retiredOnly: Type.Optional(
      Type.Boolean({ description: "Deprecated alias for discardedOnly: only collect lifecycle=discarded workers" }),
    ),
    keepFiles: Type.Optional(Type.Boolean({ description: "Keep worker .jsonl session files" })),
    keepTasks: Type.Optional(Type.Boolean({ description: "Keep terminal tasks of removed workers" })),
    ignoreBranches: Type.Optional(
      Type.Boolean({
        description:
          "Skip other-branch reference protection and sweep discarded offline .jsonl files by active branch state only (still protects online nodes, controlled sessions/<parentSessionId> directory, and keepFiles)",
      }),
    ),
    dryRun: Type.Optional(Type.Boolean({ description: "Report planned removals without persisting" })),
    force: Type.Optional(
      Type.Boolean({ description: "Bypass the discard grace window and collect freshly discarded workers immediately" }),
    ),
    graceMs: Type.Optional(
      Type.Integer({ minimum: 0, description: "Override the discard grace window in milliseconds" }),
    ),
    now: Type.Optional(
      Type.Integer({ description: "Override current time (ms) for deterministic grace evaluation" }),
    ),
    confirm: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export type DelegationControlParamsInput = Static<typeof DelegationControlParamsSchema>;

/**
 * Worker telemetry fields that are refreshed on every status transition. `statusEnteredAt`
 * is only advanced when the worker actually changes status, never on delta heartbeats.
 */
export const WorkerStatusTelemetrySchema = Type.Object(
  {
    status: Type.String({ minLength: 1 }),
    stateUpdatedAt: Type.Number({ minimum: 0 }),
    statusEnteredAt: Type.Optional(Type.Number({ minimum: 0 })),
  },
  { additionalProperties: true },
);

export type WorkerStatusTelemetry = Static<typeof WorkerStatusTelemetrySchema>;
