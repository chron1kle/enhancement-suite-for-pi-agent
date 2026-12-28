import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { RpcClientLike } from "../src/runtime-adapter.ts";
import type { WorkerBinding } from "../src/types.ts";
import {
  DEFAULT_STARTUP_HANDSHAKE_TIMEOUT_MS,
  type BindWorkerOptions,
} from "../src/worker-manager.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticTopology } from "./helpers.ts";
const HANDSHAKE_TIMEOUT_MESSAGE = "Timeout waiting for response to get_state. Stderr:";

function handshakeTimeout(): Error {
  return new Error(HANDSHAKE_TIMEOUT_MESSAGE);
}

/** Subset of environment variables that can reroute extension registration in tests. */
function sanitizeDelegationEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_")) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function hasAdapter(manager: unknown, name: string): boolean {
  return (manager as { adapters: Map<string, unknown> }).adapters.has(name);
}

function residentTopology() {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles["resident-probe"] = {
    id: "resident-probe",
    description: "Generic resident node for isolated mechanism tests",
    tools: ["read", "grep", "find", "ls"],
    readOnly: true,
    canSpawnChildren: false,
    controlPlane: false,
    allowedParents: ["proxy"],
    observationScope: "all",
    resident: true,
    residentDefaultName: "resident-node",
  };
  return topology;
}

function historicalBinding(sessionFile: string): WorkerBinding {
  return {
    name: "resident-node",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    sessionFile,
    tools: ["read"],
    backend: "pi-rpc",
    profile: "resident-probe",
    status: "offline",
    lifecycle: "suspended",
    offlineReason: "suspended",
    parent: "proxy",
    children: [],
    boundAt: 1,
    lastSeen: 1,
    stateUpdatedAt: 1,
  };
}

describe("startup get_state handshake mechanism", () => {
  let root: string;
  let sessionsRoot: string;
  let cwd: string;
  let restoreEnv: () => void;

  before(() => {
    restoreEnv = sanitizeDelegationEnv();
    root = mkdtempSync(join(tmpdir(), "pi-startup-handshake-test-"));
    sessionsRoot = join(root, "sessions");
    cwd = join(root, "cwd");
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(cwd, { recursive: true });
  });

  after(() => {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  });

  it("decouples the cold-start handshake default (90s) from short runtime probe timeouts", async () => {
    assert.equal(DEFAULT_STARTUP_HANDSHAKE_TIMEOUT_MS, 90_000);
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    let getStateCalls = 0;
    let stopCalls = 0;
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        getStateCalls += 1;
        if (getStateCalls <= 2) throw handshakeTimeout();
        return base.client.getState();
      },
    };
    // probeTimeoutMs controls runtime health probes only; startup handshake has its own budget.
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      sessionsRoot,
      parentSessionId: "test-root",
      parentSessionFile: join(sessionsRoot, "root.jsonl"),
      probeTimeoutMs: 5,
      startupHandshakeTimeoutMs: 300,
      startupHandshakeRetryDelayMs: 10,
    });
    const budget = (
      manager as unknown as {
        resolveStartupHandshakeBudget: (o: BindWorkerOptions) => { timeoutMs: number; retryDelayMs: number };
      }
    ).resolveStartupHandshakeBudget({ name: "cold-node", cwd, profile: "worker" });
    assert.equal(budget.timeoutMs, 300);
    assert.equal(budget.retryDelayMs, 10);

    const binding = await manager.bind({ name: "cold-node", cwd, profile: "worker", parent: "proxy" });
    assert.equal(binding.status, "idle");
    assert.equal(getStateCalls, 3);
    assert.equal(stopCalls, 0);
    assert.ok(hasAdapter(manager, "cold-node"));
    manager.dispose();
  });

  it("resolves explicit timeout / startupHandshakeTimeoutMs override boundaries without collapsing cold start", () => {
    const { store } = createFakeStore();
    const { client } = createMockRpcClient();
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      probeTimeoutMs: 3_000,
    });
    const resolve = (
      manager as unknown as {
        resolveStartupHandshakeBudget: (o: BindWorkerOptions) => { timeoutMs: number };
      }
    ).resolveStartupHandshakeBudget.bind(manager);

    assert.equal(resolve({ name: "n", cwd }).timeoutMs, 90_000);
    // Short backend duration (e.g. "10s") must not collapse the cold-start handshake.
    assert.equal(resolve({ name: "n", cwd, timeout: "10s" }).timeoutMs, 90_000);
    // The reported 90s caller timeout maps to the same cold-start handshake budget.
    assert.equal(resolve({ name: "n", cwd, timeout: "90s" }).timeoutMs, 90_000);
    // Larger caller-declared timeout extends the cold-start budget.
    assert.equal(resolve({ name: "n", cwd, timeout: "120s" }).timeoutMs, 120_000);
    assert.equal(resolve({ name: "n", cwd, timeout: "2m" }).timeoutMs, 120_000);
    // Explicit handshake override is authoritative.
    assert.equal(
      resolve({ name: "n", cwd, timeout: "120s", startupHandshakeTimeoutMs: 45_000 }).timeoutMs,
      45_000,
    );
    manager.dispose();
  });

  it("rolls back a never-succeeded worker on first-handshake timeout so same-name rebind succeeds", async () => {
    const localSessions = join(root, "fresh-rollback");
    mkdirSync(localSessions, { recursive: true });
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    let stopCalls = 0;
    let failHandshake = true;
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        if (failHandshake) throw handshakeTimeout();
        return base.client.getState();
      },
    };
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      sessionsRoot: localSessions,
      parentSessionId: "test-root",
      parentSessionFile: join(localSessions, "root.jsonl"),
      startupHandshakeTimeoutMs: 120,
      startupHandshakeRetryDelayMs: 10,
    });

    await assert.rejects(
      manager.bind({ name: "fresh-node", cwd, profile: "worker", parent: "proxy" }),
      /Timeout waiting for response to get_state/,
    );
    assert.equal(stopCalls, 1, "failed child process must be reaped");
    assert.equal(store.getWorker("fresh-node"), undefined, "ledger entry must be rolled back");
    assert.equal(store.listWorkers().length, 0);
    assert.equal(hasAdapter(manager, "fresh-node"), false);
    const groupDir = join(localSessions, "test-root");
    const files = readdirSync(groupDir).filter((f) => f.includes("fresh-node"));
    assert.equal(files.length, 0, "freshly allocated empty session file must be cleaned");

    failHandshake = false;
    const rebound = await manager.bind({ name: "fresh-node", cwd, profile: "worker", parent: "proxy" });
    assert.equal(rebound.status, "idle");
    assert.equal(store.getWorker("fresh-node")?.status, "idle");
    manager.dispose();
  });

  it("never deletes an existing non-empty sessionFile passed explicitly on first-handshake timeout", async () => {
    const localSessions = join(root, "explicit-session-file");
    mkdirSync(localSessions, { recursive: true });
    const sessionFile = join(localSessions, "existing-worker.jsonl");
    const originalContent = '{"type":"session_info"}\n{"type":"message","role":"user"}\n';
    writeFileSync(sessionFile, originalContent, "utf8");
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    let stopCalls = 0;
    let failHandshake = true;
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        if (failHandshake) throw handshakeTimeout();
        return { ...(await base.client.getState()), sessionFile };
      },
    };
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      sessionsRoot: localSessions,
      parentSessionId: "test-root",
      parentSessionFile: join(localSessions, "root.jsonl"),
      startupHandshakeTimeoutMs: 120,
      startupHandshakeRetryDelayMs: 10,
    });
    assert.equal(store.getWorker("explicit-node"), undefined);

    await assert.rejects(
      manager.bind({ name: "explicit-node", cwd, profile: "worker", parent: "proxy", sessionFile }),
      /Timeout waiting for response to get_state/,
    );
    assert.equal(stopCalls, 1, "failed child process must be reaped");
    assert.equal(store.getWorker("explicit-node"), undefined, "ledger entry must be rolled back");
    assert.equal(hasAdapter(manager, "explicit-node"), false);
    assert.equal(existsSync(sessionFile), true, "pre-existing session file must not be deleted");
    assert.equal(readFileSync(sessionFile, "utf8"), originalContent, "pre-existing session bytes must be untouched");

    failHandshake = false;
    const rebound = await manager.bind({
      name: "explicit-node",
      cwd,
      profile: "worker",
      parent: "proxy",
      sessionFile,
    });
    assert.equal(rebound.status, "idle");
    assert.equal(rebound.sessionFile, sessionFile);
    assert.equal(readFileSync(sessionFile, "utf8"), originalContent);
    manager.dispose();
  });

  it("preserves historical offline(suspended) binding and session file when resident resume times out", async () => {
    const localSessions = join(root, "historical-resume");
    mkdirSync(localSessions, { recursive: true });
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    let stopCalls = 0;
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        throw handshakeTimeout();
      },
    };
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      topology: residentTopology(),
      sessionsRoot: localSessions,
      parentSessionId: "test-root",
      parentSessionFile: join(localSessions, "root.jsonl"),
      startupHandshakeTimeoutMs: 60,
      startupHandshakeRetryDelayMs: 5,
      residentResumeRetryDelayMs: 5,
      residentResumeMaxAttempts: 2,
    });
    const sessionFile = join(localSessions, "historical-node.jsonl");
    writeFileSync(sessionFile, '{"type":"session_info"}\n', "utf8");
    const historical = historicalBinding(sessionFile);
    historical.children = ["historical-child"];
    store.setWorker("resident-node", historical);

    const result = await manager.ensureResidentWorkers();
    assert.deepEqual(result, { bound: [], resumed: [], skipped: ["resident-node"] });
    const afterBinding = store.getWorker("resident-node");
    assert.ok(afterBinding, "historical binding must never be deleted");
    assert.equal(afterBinding.status, "offline");
    assert.equal(afterBinding.lifecycle, "suspended");
    assert.equal(afterBinding.offlineReason, "suspended");
    assert.equal(afterBinding.sessionFile, sessionFile);
    assert.equal(afterBinding.parent, "proxy", "historical parent link must be preserved");
    assert.deepEqual(afterBinding.children, ["historical-child"], "historical children links must be preserved");
    assert.match(afterBinding.lastError ?? "", /Timeout waiting for response to get_state/);
    assert.equal(readFileSync(sessionFile, "utf8"), '{"type":"session_info"}\n');
    assert.equal(stopCalls, 2, "both failed attempts must reap the child");
    assert.equal(hasAdapter(manager, "resident-node"), false);
    manager.dispose();
  });

  it("retries resident resume once with backoff after cold-start handshake timeout", async () => {
    const localSessions = join(root, "resident-retry");
    mkdirSync(localSessions, { recursive: true });
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    const sessionFile = join(localSessions, "historical-node.jsonl");
    writeFileSync(sessionFile, '{"type":"session_info"}\n', "utf8");
    base.setState({ sessionFile });
    let stopCalls = 0;
    let getStateCalls = 0;
    // Deterministic cold-start stall: the first get_state never settles, so the first
    // bind's handshake budget expires; only the retried bind sees a responsive child.
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        getStateCalls += 1;
        if (getStateCalls === 1) return new Promise(() => {});
        return base.client.getState();
      },
    };
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      topology: residentTopology(),
      sessionsRoot: localSessions,
      parentSessionId: "test-root",
      parentSessionFile: join(localSessions, "root.jsonl"),
      startupHandshakeTimeoutMs: 200,
      startupHandshakeRetryDelayMs: 5,
      residentResumeRetryDelayMs: 5,
      residentResumeMaxAttempts: 2,
    });
    store.setWorker("resident-node", historicalBinding(sessionFile));

    const result = await manager.ensureResidentWorkers();
    assert.deepEqual(result, { bound: [], resumed: ["resident-node"], skipped: [] });
    assert.equal(getStateCalls, 2, "first bind times out, second (retried) bind succeeds");
    assert.equal(stopCalls, 1, "failed child from first attempt must be reaped before retry");
    const afterBinding = store.getWorker("resident-node");
    assert.equal(afterBinding?.status, "idle");
    assert.equal(afterBinding?.sessionFile, sessionFile);
    assert.equal(readFileSync(sessionFile, "utf8"), '{"type":"session_info"}\n');
    manager.dispose();
  });

  it("fails fast on non-timeout get_state errors without handshake retries", async () => {
    const { store } = createFakeStore();
    const base = createMockRpcClient();
    let getStateCalls = 0;
    let stopCalls = 0;
    const client: RpcClientLike = {
      ...base.client,
      stop: async () => {
        stopCalls += 1;
      },
      getState: async () => {
        getStateCalls += 1;
        throw new Error("child crashed before ready");
      },
    };
    const manager = createManager(store, client, {
      profileDir: join(root, "profiles"),
      sessionsRoot,
      parentSessionId: "test-root",
      parentSessionFile: join(sessionsRoot, "root.jsonl"),
      startupHandshakeTimeoutMs: 200,
      startupHandshakeRetryDelayMs: 5,
    });

    await assert.rejects(
      manager.bind({ name: "crash-node", cwd, profile: "worker", parent: "proxy" }),
      /child crashed before ready/,
    );
    assert.equal(getStateCalls, 1);
    assert.equal(stopCalls, 1);
    assert.equal(store.getWorker("crash-node"), undefined);
    manager.dispose();
  });
});
