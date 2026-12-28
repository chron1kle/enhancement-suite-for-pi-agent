import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { deriveLiveTelemetryPath } from "../src/state.ts";
import { sessionGroupDir } from "../src/session-storage.ts";
import { createSyntheticModePolicy } from "./helpers.ts";

interface DeleteHarness {
  ctx: ExtensionContext;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  mainFile: string;
  livePath: string;
  tmpPath: string;
  groupDir: string;
  restoreEnv: () => void;
}

async function makeDeleteHarness(dir: string): Promise<DeleteHarness> {
  const sessionsRoot = join(dir, "sessions");
  const sm = SessionManager.create(dir, dir);
  const mainFile = sm.getSessionFile()!;
  const livePath = deriveLiveTelemetryPath(mainFile)!;
  const tmpPath = `${livePath}.tmp.4242.abc` as const;
  const groupDir = sessionGroupDir(sessionsRoot, sm.getSessionId());

  // Pre-existing root live-telemetry sidecars. The worker entry makes the
  // merged fingerprint differ from the empty state that markDeleted() writes,
  // so the old (buggy) ordering is guaranteed to recreate the sidecar.
  await writeFile(
    livePath,
    `${JSON.stringify({
      version: 1,
      sessionId: sm.getSessionId(),
      updatedAt: 1,
      workers: { ghost: { status: "idle", stateUpdatedAt: 1, lastSeen: 1 } },
    })}\n`,
    "utf8",
  );
  await writeFile(tmpPath, "{}", "utf8");
  // A live/discarded worker group directory with a persisted worker session file.
  await mkdir(groupDir, { recursive: true });
  await writeFile(join(groupDir, "worker.jsonl"), "", "utf8");
  await writeFile(
    join(groupDir, "discard-ledger.json"),
    `${JSON.stringify({
      version: 1,
      entries: {
        ghost: { name: "ghost", profile: "worker", backend: "pi-rpc", discardedAt: 1 },
      },
    })}\n`,
    "utf8",
  );

  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, opts);
    },
    registerShortcut() {},
    appendEntry() {},
    getActiveTools: () => ["read"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = sessionsRoot;

  resetBridgeSpiRegistry();
  delegationPolicyExtension(pi);
  getBridgeSpiRegistry().registerPolicy(
    createSyntheticModePolicy({ profileDir: dir, sessionsRoot }),
  );

  const ctx = {
    sessionManager: sm,
    cwd: dir,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      addAutocompleteProvider() {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;

  // Bind the main session and load store state (sets the store's sessionFile so
  // markDeleted()'s flush actually targets <stem>.delegation-live.json).
  for (const h of handlers.get("session_start") ?? []) {
    await h({ reason: "start" }, ctx);
  }

  const restoreEnv = () => {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
  };

  return { ctx, commands, handlers, mainFile, livePath, tmpPath, groupDir, restoreEnv };
}

test("/delegation delete --confirm removes root live sidecars and worker group after the markDeleted flush", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-p2-delete-sidecar-"));
  try {
    const h = await makeDeleteHarness(dir);
    try {
      // Preconditions: all three artifacts exist before delete.
      assert.ok(existsSync(h.livePath), "root live sidecar must exist before delete");
      assert.ok(existsSync(h.tmpPath), "root live tmp sidecar must exist before delete");
      assert.ok(existsSync(h.groupDir), "worker group directory must exist before delete");

      const deleteCmd = h.commands.get("delegation");
      assert.ok(deleteCmd?.handler, "delegation command must be registered");
      await deleteCmd!.handler("delete --confirm", h.ctx);

      // markDeleted() recreates the live sidecar synchronously; the fix strips it
      // afterwards, so all three must be gone immediately upon command return.
      assert.equal(existsSync(h.livePath), false, "root live sidecar must be removed after delete");
      assert.equal(existsSync(h.tmpPath), false, "root live tmp sidecar must be removed after delete");
      assert.equal(existsSync(h.groupDir), false, "worker group directory must be removed after delete");

      // No delayed live-sync timer may recreate the sidecar on a later tick.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(existsSync(h.livePath), false, "live sidecar must not reappear on a later tick");
      assert.equal(existsSync(h.tmpPath), false, "tmp sidecar must not reappear on a later tick");
      assert.equal(existsSync(h.groupDir), false, "worker group directory must not reappear");
    } finally {
      h.restoreEnv();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
