import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

/**
 * Cross-platform, non-intrusive process tree sample rooted at a single PID.
 * Shared by the adapter-level activity probe and the generic Bridge SPI health API.
 */
export interface AgyProcessTreeSample {
  alive: boolean;
  childPids: number[];
  cpuTimeMs: number;
  ioBytes: number;
  probeOk?: boolean;
  detail?: string;
}

export type AgyProcessTreeProber = (
  pid: number,
) => Promise<AgyProcessTreeSample> | AgyProcessTreeSample;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function execFileText(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

export function parsePsCpuTimeMs(raw: string): number {
  const text = raw.trim();
  if (!text) return 0;
  let days = 0;
  let rest = text;
  const dashIdx = rest.indexOf("-");
  if (dashIdx >= 0) {
    days = Number.parseInt(rest.slice(0, dashIdx), 10) || 0;
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(":");
  if (parts.length === 2) {
    const mins = Number.parseInt(parts[0]!, 10) || 0;
    const secs = Number.parseFloat(parts[1]!) || 0;
    return Math.round(((days * 86_400) + (mins * 60) + secs) * 1_000);
  }
  if (parts.length === 3) {
    const hours = Number.parseInt(parts[0]!, 10) || 0;
    const mins = Number.parseInt(parts[1]!, 10) || 0;
    const secs = Number.parseFloat(parts[2]!) || 0;
    return Math.round(((days * 86_400) + (hours * 3_600) + (mins * 60) + secs) * 1_000);
  }
  return 0;
}

async function readLinuxProcIoBytes(pids: readonly number[]): Promise<number> {
  if (process.platform !== "linux" || pids.length === 0) return 0;
  let total = 0;
  await Promise.all(
    pids.map(async (p) => {
      try {
        const text = await readFile(`/proc/${p}/io`, "utf8");
        let rchar = 0;
        let wchar = 0;
        let readBytes = 0;
        let writeBytes = 0;
        let sawChar = false;
        for (const line of text.split(/\r?\n/)) {
          const idx = line.indexOf(":");
          if (idx <= 0) continue;
          const key = line.slice(0, idx).trim();
          const val = Number(line.slice(idx + 1).trim());
          if (!Number.isFinite(val) || val < 0) continue;
          if (key === "rchar") {
            rchar = val;
            sawChar = true;
          } else if (key === "wchar") {
            wchar = val;
            sawChar = true;
          } else if (key === "read_bytes") {
            readBytes = val;
          } else if (key === "write_bytes") {
            writeBytes = val;
          }
        }
        total += sawChar ? rchar + wchar : readBytes + writeBytes;
      } catch {
        // Ignore unreadable/exited /proc/<pid>/io entries.
      }
    }),
  );
  return Math.round(total);
}

/**
 * Non-intrusive, windowless cross-platform process tree sampler rooted at `pid`.
 * Summarizes recursive descendant PIDs, cumulative CPU time (ms), and cumulative I/O bytes.
 */
export const sampleProcessTree: AgyProcessTreeProber = async (
  pid: number,
): Promise<AgyProcessTreeSample> => {
  if (!isPidAlive(pid)) {
    return {
      alive: false,
      childPids: [],
      cpuTimeMs: 0,
      ioBytes: 0,
      probeOk: true,
      detail: "root process not alive",
    };
  }

  if (process.platform === "win32") {
    const psScript = [
      `$rootPid = ${Math.floor(pid)};`,
      `$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,UserModeTime,KernelModeTime,ReadTransferCount,WriteTransferCount;`,
      `$byPid = @{};`,
      `$children = @{};`,
      `foreach ($p in $all) {`,
      `  $id = [int]$p.ProcessId;`,
      `  $ppid = [int]$p.ParentProcessId;`,
      `  $byPid[$id] = $p;`,
      `  if (-not $children.ContainsKey($ppid)) { $children[$ppid] = New-Object System.Collections.Generic.List[int] }`,
      `  $children[$ppid].Add($id) | Out-Null;`,
      `}`,
      `if (-not $byPid.ContainsKey($rootPid)) {`,
      `  @{ alive = $false; childPids = @(); cpuTimeMs = 0; ioBytes = 0 } | ConvertTo-Json -Compress;`,
      `  exit 0;`,
      `}`,
      `$queue = New-Object System.Collections.Generic.Queue[int];`,
      `$seen = New-Object System.Collections.Generic.HashSet[int];`,
      `$queue.Enqueue($rootPid);`,
      `$seen.Add($rootPid) | Out-Null;`,
      `$childPids = New-Object System.Collections.Generic.List[int];`,
      `[double]$cpuMs = 0;`,
      `[double]$io = 0;`,
      `while ($queue.Count -gt 0) {`,
      `  $cur = $queue.Dequeue();`,
      `  $proc = $byPid[$cur];`,
      `  if ($null -ne $proc) {`,
      `    $u = if ($null -ne $proc.UserModeTime) { [double]$proc.UserModeTime } else { 0 };`,
      `    $k = if ($null -ne $proc.KernelModeTime) { [double]$proc.KernelModeTime } else { 0 };`,
      `    $r = if ($null -ne $proc.ReadTransferCount) { [double]$proc.ReadTransferCount } else { 0 };`,
      `    $w = if ($null -ne $proc.WriteTransferCount) { [double]$proc.WriteTransferCount } else { 0 };`,
      `    $cpuMs += ($u + $k) / 10000.0;`,
      `    $io += ($r + $w);`,
      `  }`,
      `  if ($cur -ne $rootPid) { $childPids.Add($cur) | Out-Null }`,
      `  if ($children.ContainsKey($cur)) {`,
      `    foreach ($cid in $children[$cur]) {`,
      `      $cproc = $byPid[$cid];`,
      `      $validBirth = ($null -eq $proc) -or ($null -eq $proc.CreationDate) -or ($null -eq $cproc) -or ($null -eq $cproc.CreationDate) -or ($cproc.CreationDate -ge $proc.CreationDate);`,
      `      if ($validBirth -and $seen.Add($cid)) { $queue.Enqueue($cid) }`,
      `    }`,
      `  }`,
      `}`,
      `@{ alive = $true; childPids = @($childPids); cpuTimeMs = [math]::Round($cpuMs, 3); ioBytes = [math]::Round($io) } | ConvertTo-Json -Compress`,
    ].join(" ");
    try {
      const { stdout } = await execFileText(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        10_000,
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("{") && line.endsWith("}"));
      const lastJson = lines[lines.length - 1];
      if (!lastJson) {
        throw new Error("empty Win32_Process JSON output");
      }
      const parsed = JSON.parse(lastJson) as {
        alive?: unknown;
        childPids?: unknown;
        cpuTimeMs?: unknown;
        ioBytes?: unknown;
      };
      const rawChildren = Array.isArray(parsed.childPids)
        ? parsed.childPids
        : typeof parsed.childPids === "number"
          ? [parsed.childPids]
          : [];
      const childPids = rawChildren.filter(
        (id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0,
      );
      return {
        alive: Boolean(parsed.alive),
        childPids,
        cpuTimeMs:
          typeof parsed.cpuTimeMs === "number" && Number.isFinite(parsed.cpuTimeMs)
            ? Math.max(0, parsed.cpuTimeMs)
            : 0,
        ioBytes:
          typeof parsed.ioBytes === "number" && Number.isFinite(parsed.ioBytes)
            ? Math.max(0, Math.round(parsed.ioBytes))
            : 0,
        probeOk: true,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const stillAlive = isPidAlive(pid);
      return {
        alive: stillAlive,
        childPids: [],
        cpuTimeMs: 0,
        ioBytes: 0,
        probeOk: false,
        detail: `win32 probe ${stillAlive ? "fallback" : "dead"}: ${msg}`,
      };
    }
  }

  try {
    const { stdout } = await execFileText("ps", ["-eo", "pid=,ppid=,stat=,time="], 5_000);
    const byPid = new Map<number, { pid: number; ppid: number; stat: string; cpuTimeMs: number }>();
    const children = new Map<number, number[]>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)$/);
      if (!match) continue;
      const procPid = Number.parseInt(match[1]!, 10);
      const ppid = Number.parseInt(match[2]!, 10);
      const statText = match[3]!;
      const cpuTimeMs = parsePsCpuTimeMs(match[4]!);
      byPid.set(procPid, { pid: procPid, ppid, stat: statText, cpuTimeMs });
      const list = children.get(ppid) ?? [];
      list.push(procPid);
      children.set(ppid, list);
    }
    const rootProc = byPid.get(pid);
    if (!rootProc || rootProc.stat.toUpperCase().startsWith("Z")) {
      return {
        alive: false,
        childPids: [],
        cpuTimeMs: 0,
        ioBytes: 0,
        probeOk: true,
        detail: rootProc ? "root process is zombie" : "root process missing from ps",
      };
    }

    const queue = [pid];
    const seen = new Set<number>([pid]);
    const treePids: number[] = [];
    const childPids: number[] = [];
    let totalCpuMs = 0;

    while (queue.length > 0) {
      const cur = queue.shift()!;
      const proc = byPid.get(cur);
      if (proc) {
        totalCpuMs += proc.cpuTimeMs;
        treePids.push(cur);
        if (cur !== pid && !proc.stat.toUpperCase().startsWith("Z")) {
          childPids.push(cur);
        }
      }
      for (const cid of children.get(cur) ?? []) {
        if (!seen.has(cid)) {
          seen.add(cid);
          queue.push(cid);
        }
      }
    }

    const ioBytes = await readLinuxProcIoBytes(treePids);
    return {
      alive: true,
      childPids,
      cpuTimeMs: Math.round(totalCpuMs * 1000) / 1000,
      ioBytes,
      probeOk: true,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const stillAlive = isPidAlive(pid);
    return {
      alive: stillAlive,
      childPids: [],
      cpuTimeMs: 0,
      ioBytes: 0,
      probeOk: false,
      detail: `posix probe ${stillAlive ? "fallback" : "dead"}: ${msg}`,
    };
  }
};

/** Compatibility alias used by the adapter-level probe controller. */
export const defaultAgyProcessTreeProber: AgyProcessTreeProber = sampleProcessTree;

function runAsyncTaskkill(pid: number, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolvePromise) => {
    try {
      const child = execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: timeoutMs },
        () => resolvePromise(),
      );
      child.unref?.();
    } catch {
      resolvePromise();
    }
  });
}

function killSinglePidPosix(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      try {
        if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
      } catch {
        // Already exited or inaccessible.
      }
      resolvePromise();
    }, 150);
    timer.unref?.();
  });
}

/**
 * Asynchronously terminate an entire process tree rooted at `rootPid` (Windows `taskkill /T /F`
 * or POSIX signal). Strictly refuses invalid PIDs and the current host PID.
 */
export async function killProcessTreeAsync(
  rootPid: number,
  options: {
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    killPid?: (pid: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || rootPid === process.pid) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  if (options.killPid) {
    try {
      await options.killPid(rootPid);
      return true;
    } catch {
      return false;
    }
  }
  if (platform === "win32") {
    await runAsyncTaskkill(rootPid, options.timeoutMs ?? 5_000);
    return true;
  }
  await killSinglePidPosix(rootPid);
  return true;
}

/**
 * Asynchronously terminate ONLY the descendant tool subtree rooted under `rootPid`
 * (e.g. `bash.exe` -> `find.exe`), leaving `rootPid` itself (the healthy `pi-rpc`
 * worker), the host process, and unrelated workers untouched.
 *
 * Descendants are killed in reverse BFS order (deepest grandchildren first) so
 * MSYS2 grandchildren cannot become unreachable orphans holding stdout pipe handles.
 */
export async function killDescendantProcesses(
  rootPid: number,
  options: {
    prober?: AgyProcessTreeProber;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    killTree?: (pid: number) => Promise<void>;
  } = {},
): Promise<{ killedPids: number[]; probeOk: boolean }> {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || rootPid === process.pid) {
    return { killedPids: [], probeOk: false };
  }
  const prober = options.prober ?? sampleProcessTree;
  let sample: AgyProcessTreeSample;
  try {
    sample = await prober(rootPid);
  } catch {
    return { killedPids: [], probeOk: false };
  }
  if (!sample.alive) {
    return { killedPids: [], probeOk: sample.probeOk !== false };
  }
  const seen = new Set<number>([rootPid, process.pid]);
  const targets: number[] = [];
  for (const rawPid of sample.childPids) {
    if (!Number.isInteger(rawPid) || rawPid <= 0 || seen.has(rawPid)) continue;
    seen.add(rawPid);
    targets.push(rawPid);
  }
  // Reverse BFS order so grandchildren (e.g. find.exe) terminate before their parent shell.
  targets.reverse();
  const platform = options.platform ?? process.platform;
  const killOne = options.killTree
    ? options.killTree
    : platform === "win32"
      ? (pid: number) => runAsyncTaskkill(pid, options.timeoutMs ?? 5_000)
      : killSinglePidPosix;
  const killedPids: number[] = [];
  for (const pid of targets) {
    try {
      await killOne(pid);
      killedPids.push(pid);
    } catch {
      // Best-effort per-descendant termination; keep draining remaining descendants.
    }
  }
  return { killedPids, probeOk: sample.probeOk !== false };
}
