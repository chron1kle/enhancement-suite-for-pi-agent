import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgyCliAdapter } from "../src/agy-adapter.ts";
import {
  agyCliBackendPlugin,
  BackendRegistry,
  piRpcBackendPlugin,
  type BackendAdapterContext,
} from "../src/backend-registry.ts";
import {
  refreshPolicySnapshot,
  resolveSnapshotPromptPath,
  writeDeterministicPromptCache,
} from "../src/runtime-profile.ts";
import type { ModePolicy, ResolvedSystemPrompt, SystemPromptResolveContext } from "../src/spi.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticModePolicy, createSyntheticTopology } from "./helpers.ts";

async function withIsolatedSessions<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "pi-m97-prompt-spi-"));
  const prev = process.env.PI_DELEGATION_SESSIONS_DIR;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(root, "sessions");
  try {
    return await fn(root);
  } finally {
    if (prev === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prev;
    await rm(root, { recursive: true, force: true });
  }
}

function captureBackendManager(
  root: string,
  policyOverrides: Partial<ModePolicy>,
  captured: Array<{ backend: string; ctx: BackendAdapterContext }>,
) {
  const profileDir = join(root, "profile");
  const snapshotDir = join(root, "snapshot");
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(snapshotDir, { recursive: true });
  const registry = new BackendRegistry();
  const wrap = (plugin: typeof piRpcBackendPlugin) =>
    registry.register({
      ...plugin,
      createAdapter: (ctx) => {
        captured.push({ backend: plugin.id, ctx });
        return plugin.createAdapter(ctx);
      },
    });
  wrap(piRpcBackendPlugin);
  wrap(agyCliBackendPlugin);
  const { store } = createFakeStore();
  const { client } = createMockRpcClient();
  const manager = createManager(store, client, {
    profileDir,
    backendRegistry: registry,
    allowRootLeafWorkers: true,
  });
  const policy = createSyntheticModePolicy({
    profileDir,
    topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
    ...policyOverrides,
  });
  manager.applyPolicy(policy);
  manager.setRuntimePaths({ policySnapshotDir: snapshotDir });
  return { manager, profileDir, snapshotDir };
}

test("refreshPolicySnapshot recursively freezes nested prompts/*.md and resolveSnapshotPromptPath prefers mirror", async () => {
  await withIsolatedSessions(async (root) => {
    const profileDir = join(root, "profile");
    const snapshotDir = join(root, "snapshot");
    mkdirSync(join(profileDir, "prompts"), { recursive: true });
    writeFileSync(join(profileDir, "worker.md"), "top", "utf8");
    writeFileSync(join(profileDir, "prompts", "leaf-core.md"), "nested core", "utf8");
    writeFileSync(join(profileDir, "prompts", "leaf-worker-pi-rpc.md"), "nested pi-rpc", "utf8");
    writeFileSync(join(profileDir, "prompts", "ignore.txt"), "not markdown", "utf8");

    const snapshot = refreshPolicySnapshot(snapshotDir, createSyntheticModePolicy({ profileDir }));
    assert.deepEqual([...snapshot.copied].sort(), [
      "prompts/leaf-core.md",
      "prompts/leaf-worker-pi-rpc.md",
      "worker.md",
    ]);
    assert.equal(readFileSync(join(snapshotDir, "prompts", "leaf-core.md"), "utf8"), "nested core");

    // Frozen snapshot immutability across /reload-like source mutation.
    writeFileSync(join(profileDir, "prompts", "leaf-core.md"), "mutated", "utf8");
    assert.equal(
      resolveSnapshotPromptPath(join(profileDir, "prompts", "leaf-core.md"), snapshotDir, profileDir),
      join(snapshotDir, "prompts", "leaf-core.md"),
    );
    assert.equal(readFileSync(join(snapshotDir, "prompts", "leaf-core.md"), "utf8"), "nested core");
  });
});

test("refreshPolicySnapshot never copies unknown subdirectories or private runtime markdown", async () => {
  await withIsolatedSessions(async (root) => {
    const profileDir = join(root, "profile");
    const snapshotDir = join(root, "snapshot");
    mkdirSync(join(profileDir, "prompts", "sub"), { recursive: true });
    mkdirSync(join(profileDir, "sessions", "g", "w"), { recursive: true });
    mkdirSync(join(profileDir, "private-runtime"), { recursive: true });
    writeFileSync(join(profileDir, "worker.md"), "top", "utf8");
    writeFileSync(join(profileDir, "prompts", "sub", "nested.md"), "nested", "utf8");
    writeFileSync(join(profileDir, "sessions", "g", "w", "HANDBOOK.md"), "private", "utf8");
    writeFileSync(join(profileDir, "private-runtime", "notes.md"), "private", "utf8");

    const snapshot = refreshPolicySnapshot(snapshotDir, createSyntheticModePolicy({ profileDir }));
    assert.deepEqual([...snapshot.copied].sort(), [
      "prompts/sub/nested.md",
      "worker.md",
    ]);
    assert.equal(existsSync(join(snapshotDir, "sessions", "g", "w", "HANDBOOK.md")), false);
    assert.equal(existsSync(join(snapshotDir, "private-runtime")), false);

    // Generic allowlist override copies only explicitly listed subdirectories,
    // silently rejecting traversal / absolute entries.
    const customDir = join(root, "custom-snapshot");
    mkdirSync(join(profileDir, "custom-prompts"), { recursive: true });
    writeFileSync(join(profileDir, "custom-prompts", "extra.md"), "extra", "utf8");
    writeFileSync(join(root, "outside.md"), "outside", "utf8");
    const custom = refreshPolicySnapshot(
      customDir,
      createSyntheticModePolicy({ profileDir, promptSubdirs: ["custom-prompts", "../", root] }),
    );
    assert.deepEqual([...custom.copied].sort(), ["custom-prompts/extra.md", "worker.md"]);
    assert.equal(existsSync(join(customDir, "outside.md")), false);
    assert.equal(existsSync(join(customDir, "prompts")), false);
  });
});

test("resolveSnapshotPromptPath blocks relative traversal and normalizes Windows drive casing", async () => {
  await withIsolatedSessions(async (root) => {
    const profileDir = join(root, "profile");
    const snapshotDir = join(root, "snapshot");
    mkdirSync(join(profileDir, "prompts"), { recursive: true });
    mkdirSync(join(snapshotDir, "prompts"), { recursive: true });
    writeFileSync(join(profileDir, "prompts", "leaf.md"), "profile", "utf8");
    writeFileSync(join(snapshotDir, "prompts", "leaf.md"), "snapshot", "utf8");
    writeFileSync(join(root, "escape.md"), "escape", "utf8");

    const traversal = "../escape.md";
    assert.equal(resolveSnapshotPromptPath(traversal, snapshotDir, profileDir), traversal);
    assert.equal(
      resolveSnapshotPromptPath("../../escape.md", snapshotDir, profileDir),
      "../../escape.md",
    );

    // Absolute profile path resolves to the frozen snapshot mirror.
    assert.equal(
      resolveSnapshotPromptPath(join(profileDir, "prompts", "leaf.md"), snapshotDir, profileDir),
      join(snapshotDir, "prompts", "leaf.md"),
    );
    // Absolute path outside both roots is never mirrored from an arbitrary sibling.
    assert.equal(
      resolveSnapshotPromptPath(join(root, "escape.md"), snapshotDir, profileDir),
      join(root, "escape.md"),
    );

    if (process.platform === "win32" && /^[A-Za-z]:/.test(snapshotDir)) {
      const flippedDrive = `${snapshotDir[0].toLowerCase() === snapshotDir[0] ? snapshotDir[0].toUpperCase() : snapshotDir[0].toLowerCase()}${snapshotDir.slice(1)}`;
      assert.equal(
        resolveSnapshotPromptPath(join(flippedDrive, "prompts", "leaf.md"), snapshotDir, profileDir),
        join(snapshotDir, "prompts", "leaf.md"),
      );
    }
  });
});

test("writeDeterministicPromptCache is content-addressed and never rewrites unchanged content", async () => {
  await withIsolatedSessions(async (root) => {
    const dir = join(root, "cache");
    mkdirSync(dir, { recursive: true });
    const first = writeDeterministicPromptCache(dir, "worker", "pi-rpc", "same body");
    const second = writeDeterministicPromptCache(dir, "worker", "pi-rpc", "same body");
    assert.equal(first, second);
    assert.match(first, /worker--pi-rpc--[0-9a-f]{20}\.md$/);
    assert.equal(readFileSync(first, "utf8"), "same body");
    const mtime = statSync(first).mtimeMs;
    writeDeterministicPromptCache(dir, "worker", "pi-rpc", "same body");
    assert.equal(statSync(first).mtimeMs, mtime, "unchanged content must not be rewritten");
    const changed = writeDeterministicPromptCache(dir, "worker", "pi-rpc", "other body");
    assert.notEqual(changed, first);
    const readonly = writeDeterministicPromptCache(dir, "read-only", "pi-rpc", "same body");
    assert.notEqual(readonly, first);
  });
});

test("resolveSystemPrompt content resolves to deterministic cache file for pi-rpc and inline content for agy-cli", async () => {
  await withIsolatedSessions(async (root) => {
    const captured: Array<{ backend: string; ctx: BackendAdapterContext }> = [];
    const seen: SystemPromptResolveContext[] = [];
    const body = "composed system prompt for worker";
    const { manager, snapshotDir } = captureBackendManager(
      root,
      {
        resolveSystemPrompt: (ctx) => {
          seen.push(ctx);
          return { content: body };
        },
      },
      captured,
    );
    await manager.bind({ name: "w-pi", cwd: root, backend: "pi-rpc", profile: "worker", tools: ["read"] });
    await manager.bind({ name: "w-agy", cwd: root, backend: "agy-cli", profile: "worker", tools: ["read"] });

    assert.equal(captured.length, 2);
    const piCtx = captured.find((item) => item.backend === "pi-rpc")!.ctx;
    const agyCtx = captured.find((item) => item.backend === "agy-cli")!.ctx;
    assert.ok(piCtx.systemPromptPath.startsWith(snapshotDir));
    assert.equal(readFileSync(piCtx.systemPromptPath, "utf8"), body);
    assert.equal(agyCtx.agyFirstTurnPromptContent, body);
    assert.ok(agyCtx.agyFirstTurnPromptFile?.startsWith(snapshotDir));
    assert.equal(readFileSync(agyCtx.agyFirstTurnPromptFile!, "utf8"), body);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].profile, "worker");
    assert.equal(seen[0].backend, "pi-rpc");
    assert.equal(seen[0].snapshotDir, snapshotDir);
    assert.equal(seen[0].readOnly, false);
    assert.deepEqual(seen[0].tools, [
      "read",
      "compact_prepare",
      "compact_commit",
    ], "explicit tools whitelist retains profile-authorized governance tools");
  });
});

test("resolveSystemPrompt filePath and string path prefer snapshot mirror for both backends", async () => {
  await withIsolatedSessions(async (root) => {
    const captured: Array<{ backend: string; ctx: BackendAdapterContext }> = [];
    const { manager, profileDir, snapshotDir } = captureBackendManager(
      root,
      {
        resolveSystemPrompt: (ctx): ResolvedSystemPrompt =>
          ctx.backend === "pi-rpc"
            ? { filePath: join(profileDir, "prompts", "leaf-worker-pi-rpc.md") }
            : "prompts/leaf-worker-agy-cli.md",
      },
      captured,
    );
    mkdirSync(join(profileDir, "prompts"), { recursive: true });
    writeFileSync(join(profileDir, "prompts", "leaf-worker-pi-rpc.md"), "pi-rpc prompt", "utf8");
    writeFileSync(join(profileDir, "prompts", "leaf-worker-agy-cli.md"), "agy-cli prompt", "utf8");
    refreshPolicySnapshot(snapshotDir, createSyntheticModePolicy({ profileDir }));

    await manager.bind({ name: "w-pi", cwd: root, backend: "pi-rpc", profile: "worker" });
    await manager.bind({ name: "w-agy", cwd: root, backend: "agy-cli", profile: "worker" });

    const piCtx = captured.find((item) => item.backend === "pi-rpc")!.ctx;
    const agyCtx = captured.find((item) => item.backend === "agy-cli")!.ctx;
    assert.equal(piCtx.systemPromptPath, join(snapshotDir, "prompts", "leaf-worker-pi-rpc.md"));
    assert.equal(agyCtx.agyFirstTurnPromptFile, join(snapshotDir, "prompts", "leaf-worker-agy-cli.md"));
    assert.equal(agyCtx.systemPromptPath, join(snapshotDir, "prompts", "leaf-worker-agy-cli.md"));
    assert.equal(agyCtx.agyFirstTurnPromptContent, undefined);
  });
});

test("legacy promptFile, promptFilesByBackend, profile.md, worker.md and firstTurnPromptFile fallback remain intact", async () => {
  await withIsolatedSessions(async (root) => {
    const captured: Array<{ backend: string; ctx: BackendAdapterContext }> = [];
    const { manager, profileDir, snapshotDir } = captureBackendManager(root, {}, captured);
    mkdirSync(join(profileDir, "prompts"), { recursive: true });
    writeFileSync(join(profileDir, "worker.md"), "legacy worker", "utf8");
    writeFileSync(join(profileDir, "worker.pi-rpc.md"), "legacy pi-rpc", "utf8");
    writeFileSync(join(profileDir, "prompts", "agy-first.md"), "legacy agy first", "utf8");
    refreshPolicySnapshot(snapshotDir, createSyntheticModePolicy({ profileDir }));
    manager.applyPolicy(
      createSyntheticModePolicy({
        profileDir,
        topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
        backends: {
          "pi-rpc": { firstTurnPromptFile: "prompts/agy-first.md" },
          "agy-cli": { firstTurnPromptFile: "prompts/agy-first.md" },
        },
      }),
    );
    await manager.bind({ name: "w-pi", cwd: root, backend: "pi-rpc", profile: "worker" });
    await manager.bind({ name: "w-agy", cwd: root, backend: "agy-cli", profile: "worker" });
    const piCtx = captured.find((item) => item.backend === "pi-rpc")!.ctx;
    const agyCtx = captured.find((item) => item.backend === "agy-cli")!.ctx;
    assert.equal(piCtx.systemPromptPath, join(snapshotDir, "worker.md"));
    assert.equal(agyCtx.agyFirstTurnPromptFile, join(snapshotDir, "prompts", "agy-first.md"));

    captured.length = 0;
    manager.applyPolicy(
      createSyntheticModePolicy({
        profileDir,
        topology: createSyntheticModePolicy({ profileDir }).topology,
        ...({
          topology: {
            ...createSyntheticTopology({ allowRootLeafWorkers: true }),
            profiles: {
              ...createSyntheticModePolicy({ profileDir }).topology.profiles,
              worker: {
                ...createSyntheticModePolicy({ profileDir }).topology.profiles.worker,
                promptFilesByBackend: { "pi-rpc": "worker.pi-rpc.md" },
              },
            },
          },
        } as Partial<ModePolicy>),
      }),
    );
    await manager.bind({ name: "w-pi2", cwd: root, backend: "pi-rpc", profile: "worker" });
    assert.equal(captured[0].ctx.systemPromptPath, join(snapshotDir, "worker.pi-rpc.md"));
  });
});

test("AgyCliAdapter uses firstTurnPromptContent as first-turn prompt when provided", async () => {
  await withIsolatedSessions(async (root) => {
    let promptArg = "";
    let resolveRunner: () => void = () => {};
    const runnerCalled = new Promise<void>((resolve) => {
      resolveRunner = resolve;
    });
    const adapter = createAgyCliAdapter({
      cwd: root,
      readOnly: false,
      firstTurnPromptContent: "inline agy prompt body",
      runner: async (req) => {
        const idx = req.args.indexOf("-p");
        promptArg = idx >= 0 ? req.args[idx + 1] : "";
        resolveRunner();
        return { exitCode: 0, stdout: "conversation-id: sess-1\n", stderr: "" };
      },
    });
    await adapter.start();
    await adapter.prompt("user turn");
    await runnerCalled;
    assert.ok(promptArg.startsWith("inline agy prompt body"));
    assert.ok(promptArg.includes("user turn"));
    assert.ok(existsSync(root));
  });
});
