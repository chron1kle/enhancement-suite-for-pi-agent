import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedBackgroundJob } from "./types.ts";

interface ManagedJob extends ManagedBackgroundJob {
  child?: ChildProcess;
  stopped: boolean;
  notified: boolean;
  fd?: number;
  fdClosed: boolean;
  drainTimer?: ReturnType<typeof setTimeout>;
  pendingExit?: { code: number | null; signal: NodeJS.Signals | null };
  deadPidDetectedAt?: number;
}

export interface ManagedBackgroundManagerOptions {
  /** Called only when a managed job exits on its own (not via bg_stop/shutdown). */
  onJobFinished?: (job: ManagedBackgroundJob) => void;
  /** Grace period after `exit` before closing even if `close` never arrives (default 1500ms). */
  closeDrainTimeoutMs?: number;
}

/** Conservative OS PID liveness probe: EPERM means alive, ESRCH means gone. */
export function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return false;
    // EPERM (owned by another user) or unexpected errors: never declare dead prematurely.
    return true;
  }
}

function jobId(): string {
  return `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function safeLabel(label?: string): string {
  const cleaned = (label ?? "job").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 40) || "job";
}

function terminate(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null) return;
  if (!child.pid) {
    child.kill();
    return;
  }
  if (process.platform === "win32") {
    const fallbackKill = (): void => {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // Ignore already-exited child.
      }
    };
    try {
      const killer = execFile(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        (error) => {
          if (error) fallbackKill();
        },
      );
      killer.unref?.();
    } catch {
      fallbackKill();
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}

/**
 * Worker-side registry for harness-managed background processes.
 * Jobs live in a separate process but are always owned by this manager so the
 * worker session can clean them up on shutdown and report them as objective state.
 */
export class ManagedBackgroundManager {
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly closeDrainTimeoutMs: number;

  constructor(private readonly options: ManagedBackgroundManagerOptions = {}) {
    this.closeDrainTimeoutMs = options.closeDrainTimeoutMs ?? 1_500;
  }

  run(command: string, label?: string, cwd?: string, detach?: boolean): ManagedBackgroundJob {
    const trimmed = command.trim();
    if (!trimmed) throw new Error("command is required");

    const id = jobId();
    const logPath = join(tmpdir(), `pi-bg-${safeLabel(label)}-${id}.log`);
    const startedAt = Date.now();
    const fd = openSync(logPath, "a");
    writeSync(fd, `[${new Date(startedAt).toISOString()}] bg_run ${id} ${label ? `(${label}) ` : ""}$ ${trimmed}\n`);

    const job: ManagedJob = {
      id,
      jobId: id,
      ...(label?.trim() ? { label: label.trim() } : {}),
      ...(detach === true ? { detach: true } : {}),
      command: trimmed,
      cwd: cwd?.trim() || process.cwd(),
      logPath,
      status: "running",
      startedAt,
      exitCode: null,
      elapsedMs: 0,
      stopped: false,
      notified: false,
      fd,
      fdClosed: false,
    };

    const finalize = (code: number | null, signal: NodeJS.Signals | null, reason: "exit" | "close" | "pid"): void => {
      if (job.drainTimer) {
        clearTimeout(job.drainTimer);
        job.drainTimer = undefined;
      }
      if (job.status === "running") {
        job.finishedAt = Date.now();
        job.elapsedMs = job.finishedAt - job.startedAt;
        job.exitCode = typeof code === "number" ? code : signal ? -1 : reason === "pid" ? -1 : null;
        job.status = job.exitCode === 0 ? "exited" : "failed";
        try {
          writeSync(fd, `[${new Date(job.finishedAt).toISOString()}] exit=${job.exitCode ?? signal ?? "unknown"} (${reason})\n`);
        } catch {
          // Best-effort log line.
        }
      }
      this.closeFd(job);
      this.notifyFinished(job);
    };

    try {
      const child = spawn(trimmed, {
        shell: true,
        cwd: job.cwd,
        stdio: ["ignore", fd, fd],
        detached: process.platform !== "win32",
      });
      job.child = child;
      child.unref?.();
      child.once("error", (error) => {
        if (job.status !== "running") return;
        job.finishedAt = Date.now();
        job.elapsedMs = job.finishedAt - job.startedAt;
        job.exitCode = -1;
        job.status = "failed";
        try {
          writeSync(fd, `[${new Date(job.finishedAt).toISOString()}] spawn error: ${error.message}\n`);
        } catch {
          // Best-effort log line.
        }
        this.closeFd(job);
        this.notifyFinished(job);
      });
      child.once("exit", (code, signal) => {
        job.pendingExit = { code, signal };
        // Windows `shell: true` grandchildren may inherit the shared fd so `close`
        // never fires. The exit event is authoritative for process termination;
        // give stdio a short drain window, then force finalization.
        if (!job.drainTimer && job.status === "running") {
          job.drainTimer = setTimeout(() => {
            job.drainTimer = undefined;
            finalize(code, signal, "exit");
          }, this.closeDrainTimeoutMs);
          job.drainTimer.unref?.();
        }
      });
      child.once("close", (code, signal) => {
        finalize(code, signal, "close");
      });
    } catch (error) {
      if (job.drainTimer) clearTimeout(job.drainTimer);
      this.closeFd(job);
      job.status = "failed";
      job.finishedAt = Date.now();
      job.elapsedMs = job.finishedAt - job.startedAt;
      job.exitCode = -1;
      throw error;
    } finally {
      this.jobs.set(id, job);
    }

    return this.view(job);
  }

  /** Synchronous snapshot for CustomEntry emission; excludes finished and stopped jobs. */
  getActiveJobs(): ManagedBackgroundJob[] {
    return [...this.jobs.values()]
      .filter((job) => {
        if (job.status !== "running") return false;
        // OS PID liveness check prevents dead PIDs from pinning a job as `running`
        // when neither `exit` nor `close` was delivered. Allow libuv's imminent
        // `exit`/`close` callback a brief grace window so healthy exit=0 children
        // are not misclassified as failed/-1 during rapid status polling.
        if (job.child?.pid && !isPidAlive(job.child.pid)) {
          if (job.pendingExit) {
            if (job.drainTimer) {
              clearTimeout(job.drainTimer);
              job.drainTimer = undefined;
            }
            const { code, signal } = job.pendingExit;
            job.finishedAt = Date.now();
            job.elapsedMs = job.finishedAt - job.startedAt;
            job.exitCode = typeof code === "number" ? code : signal ? -1 : null;
            job.status = job.exitCode === 0 ? "exited" : "failed";
            try {
              writeSync(job.fd!, `[${new Date(job.finishedAt).toISOString()}] exit=${job.exitCode ?? signal ?? "unknown"} (exit)\n`);
            } catch {
              // Best-effort log line.
            }
            this.closeFd(job);
            this.notifyFinished(job);
            return false;
          }
          const now = Date.now();
          if (job.deadPidDetectedAt === undefined) {
            job.deadPidDetectedAt = now;
            return true;
          }
          if (now - job.deadPidDetectedAt < Math.min(this.closeDrainTimeoutMs, 500)) {
            return true;
          }
          if (job.drainTimer) {
            clearTimeout(job.drainTimer);
            job.drainTimer = undefined;
          }
          job.finishedAt = now;
          job.elapsedMs = job.finishedAt - job.startedAt;
          job.exitCode = -1;
          job.status = "failed";
          try {
            writeSync(job.fd!, `[${new Date(job.finishedAt).toISOString()}] pid ${job.child.pid} no longer alive\n`);
          } catch {
            // Best-effort log line.
          }
          this.closeFd(job);
          this.notifyFinished(job);
          return false;
        }
        job.deadPidDetectedAt = undefined;
        return job.status === "running";
      })
      .map((job) => this.view(job));
  }

  async status(jobIdValue?: string, tailLines = 12, updateDetach?: boolean): Promise<{
    job?: ManagedBackgroundJob;
    jobs: ManagedBackgroundJob[];
    activeJobs: ManagedBackgroundJob[];
  }> {
    // Reconcile dead PIDs before serving a status snapshot.
    this.getActiveJobs();
    if (jobIdValue?.trim() && updateDetach !== undefined) {
      const job = this.requireJob(jobIdValue.trim());
      job.detach = updateDetach;
    }
    const selected = jobIdValue?.trim()
      ? [this.requireJob(jobIdValue.trim())]
      : [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
    const views = await Promise.all(
      selected.map(async (job) => {
        const view = this.view(job);
        if (tailLines > 0) view.tail = await this.tailLog(job, tailLines);
        return view;
      }),
    );
    return {
      ...(jobIdValue?.trim() ? { job: views[0] } : {}),
      jobs: views,
      activeJobs: views.filter((job) => job.status === "running"),
    };
  }

  stop(jobIdValue: string): ManagedBackgroundJob {
    const job = this.requireJob(jobIdValue.trim());
    if (job.status === "running") {
      job.stopped = true;
      if (job.drainTimer) {
        clearTimeout(job.drainTimer);
        job.drainTimer = undefined;
      }
      terminate(job.child);
      job.status = "stopped";
      job.finishedAt = Date.now();
      job.elapsedMs = job.finishedAt - job.startedAt;
      job.exitCode = null;
      this.closeFd(job);
    }
    return this.view(job);
  }

  /** Terminate every surviving non-detached child. Used on worker session_shutdown. */
  shutdown(): void {
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (job.drainTimer) {
        clearTimeout(job.drainTimer);
        job.drainTimer = undefined;
      }
      if (job.detach === true) {
        // Detached long-running services outlive the worker session; only release local handles.
        this.closeFd(job);
        continue;
      }
      job.stopped = true;
      terminate(job.child);
      job.status = "stopped";
      job.finishedAt = Date.now();
      job.elapsedMs = job.finishedAt - job.startedAt;
      job.exitCode = null;
      this.closeFd(job);
    }
  }

  private closeFd(job: ManagedJob): void {
    if (job.fdClosed || job.fd === undefined) return;
    job.fdClosed = true;
    try {
      closeSync(job.fd);
    } catch {
      // Already closed by the child pipe or a prior finalize path.
    }
  }

  private notifyFinished(job: ManagedJob): void {
    if (job.stopped || job.notified || job.finishedAt === undefined) return;
    job.notified = true;
    this.options.onJobFinished?.(this.view(job));
  }

  private requireJob(id: string): ManagedJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown background job: ${id}`);
    return job;
  }

  private view(job: ManagedJob): ManagedBackgroundJob {
    const finishedAt = job.finishedAt;
    return {
      id: job.id,
      jobId: job.jobId,
      ...(job.label ? { label: job.label } : {}),
      ...(job.detach === true ? { detach: true } : {}),
      command: job.command,
      cwd: job.cwd,
      ...(job.child?.pid ? { pid: job.child.pid } : {}),
      logPath: job.logPath,
      status: job.status,
      startedAt: job.startedAt,
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      elapsedMs: finishedAt !== undefined ? finishedAt - job.startedAt : Date.now() - job.startedAt,
    };
  }

  private async tailLog(job: ManagedJob, tailLines: number): Promise<string[]> {
    try {
      const raw = await readFile(job.logPath, "utf8");
      const lines = raw.replace(/\r\n/g, "\n").split("\n").filter((line) => line.trim().length > 0);
      return lines.slice(-Math.max(1, Math.min(200, Math.floor(tailLines))));
    } catch {
      return [];
    }
  }
}
