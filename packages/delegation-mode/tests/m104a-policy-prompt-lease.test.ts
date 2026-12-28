import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import {
  BRIDGE_SPI_SYMBOL,
  DelegationModelStrategy,
  buildDelegationModePolicy,
  default as delegationModePolicyExtension,
  getOrCreateBridgeSpiRegistry,
  type ModePolicy,
} from "../src/index.ts";
import {
  getDaemonRuntimeHandle,
  wireDaemonRuntime,
} from "../src/daemon-runtime.ts";
import {
  PROMPT_BLOCK_FILES,
  composeLeafPrompt,
  resolveRoleSystemPrompt,
} from "../src/prompt-composer.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const readDoc = (rel: string): string => readFileSync(join(POLICY_DIR, rel), "utf8");

function withCleanEnv<T>(fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  const keys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_PROFILE",
    "PI_DELEGATION_IGNORE_HOME_PROFILE",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_PROFILE_CONFIG_PATH",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_META_MEMORY_DIR",
    "PI_DELEGATION_PERSISTENT_ROOT",
    "PI_CODING_AGENT_DIR",
    "HOME",
    "USERPROFILE",
  ];
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  const g = globalThis as Record<symbol, unknown>;
  const savedSpi = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedSpi === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = savedSpi;
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createLocalOnlyProfileBundle(root: string): {
  homeDir: string;
  agentDir: string;
  pointerPath: string;
  profileDir: string;
  overlaysDir: string;
  sessionsDir: string;
  metaDir: string;
} {
  const homeDir = join(root, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const profileDir = join(root, "ext-profile");
  const overlaysDir = join(profileDir, "overlays");
  const sessionsDir = join(root, "ext-sessions");
  const metaDir = join(profileDir, "daemon", "meta-memory");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(overlaysDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(metaDir, { recursive: true });

  // Intentionally NO policy.config.json in profileDir.
  writeFileSync(
    join(profileDir, "profile.local.json"),
    JSON.stringify(
      {
        profileId: "synthetic-m104a",
        sessionsDir,
        metaMemoryDir: metaDir,
        overlaysDir: "./overlays",
        topologyOverrides: { maxTotalWorkers: 24 },
        extraToolsByProfile: {
          orchestrator: ["edit", "write", "mcp__demo__query"],
          worker: ["mcp__demo__query", "mcp__demo__write"],
          "read-only": ["mcp__demo__query"],
          daemon: [],
        },
        degenerationJudgeModel: "example-provider/judge-model",
        modelPolicy: {
          primaryModel: "example-provider/fast-free",
          modelDefaultThinkingLevels: {
            "example-provider/fast-free": "high",
            "example-provider/heavy-a": "max",
          },
          defaultThinkingByModel: { "example-provider/heavy-a": "max" },
          maxThinkingByModel: { "example-provider/heavy-a": "max" },
          heavySlots: [
            { model: "example-provider/heavy-a", maxConcurrent: 1, defaultThinkingLevel: "max" },
          ],
          fallbackChain: [
            "example-provider/fast-free",
            "example-provider/heavy-a",
            "example-provider/paid-tail",
          ],
          profileChains: {
            orchestrator: [
              "example-provider/orch-primary-web",
              "example-provider/heavy-a",
            ],
          },
          daemonChain: [
            "example-provider/daemon-primary",
            "example-provider/fast-free",
          ],
        },
        errorHandling: {
          freeTierModels: ["example-provider/fast-free", "example-provider/heavy-a"],
          webToStudioPairs: {
            "example-provider/orch-primary-web": "example-provider/orch-primary-studio",
          },
        },
        daemonConfig: {
          selfProtectModel: "example-provider/fast-free",
          selfProtectThinking: "high",
          selfProtectThreshold: 220000,
          selfHealFreeFallbackModel: "example-provider/paid-tail",
        },
        backendOverrides: {
          "agy-cli": {
            defaultModel: "agy/example-cli-xhigh",
            defaultProvider: "agy",
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(join(overlaysDir, "proxy.md"), "SYNTHETIC_PROXY_OVERLAY", "utf8");
  writeFileSync(join(overlaysDir, "worker.md"), "SYNTHETIC_WORKER_ROLE_OVERLAY", "utf8");
  writeFileSync(join(overlaysDir, "worker--pi-rpc.md"), "SYNTHETIC_WORKER_PIRPC_OVERLAY", "utf8");
  writeFileSync(join(overlaysDir, "worker--agy-cli.md"), "SYNTHETIC_WORKER_AGY_OVERLAY", "utf8");
  writeFileSync(join(overlaysDir, "read-only.md"), "SYNTHETIC_RO_ROLE_OVERLAY", "utf8");
  writeFileSync(join(overlaysDir, "read-only--agy-cli.md"), "SYNTHETIC_RO_AGY_OVERLAY", "utf8");

  const pointerPath = join(agentDir, "delegation-profile.json");
  writeFileSync(pointerPath, JSON.stringify({ profilePath: profileDir }, null, 2), "utf8");
  return { homeDir, agentDir, pointerPath, profileDir, overlaysDir, sessionsDir, metaDir };
}

test("M104A-4A-1: directory pointer without local policy.config.json uses package main config, keeps persistentRoot external, mirrors base snapshots & hard-strips orchestrator edit/write", () => {
  withCleanEnv(() => {
    const root = makeTempDir("m104a-local-only-");
    try {
      const fx = createLocalOnlyProfileBundle(root);
      process.env.PI_CODING_AGENT_DIR = fx.agentDir;
      assert.equal(existsSync(join(fx.profileDir, "policy.config.json")), false);

      delegationModePolicyExtension({});
      const policy = getOrCreateBridgeSpiRegistry().getLatestPolicy() as ModePolicy | undefined;
      assert.ok(policy);
      assert.equal(policy!.profileDir, resolve(fx.profileDir));
      assert.notEqual(resolve(dirname(policy!.policyConfigPath!)), resolve(fx.profileDir));
      assert.equal(policy!.policyConfigPath!.endsWith("policy.config.json"), true);
      assert.equal(policy!.sessionsRoot, resolve(fx.sessionsDir));
      assert.equal(policy!.topology.maxTotalWorkers, 24);
      assert.equal(policy!.topology.leafIdleSuspendMs, 180000);

      // persistentRoot must stay in the external profile directory, never dist/dist-dev.
      const handle = getDaemonRuntimeHandle(policy!);
      assert.equal(handle?.getPersistentRoot?.(), resolve(fx.profileDir));

      // extraSnapshotDirs mirrors overlays/, prompts/, and base-templates/.
      const subdirs = (policy!.extraSnapshotDirs ?? []).map((d) => d.targetSubdir).sort();
      assert.deepEqual(subdirs, ["base-templates", "overlays", "prompts"]);

      // Hard-strip edit/write from orchestrator even when extraToolsByProfile tried to inject them.
      const orchTools = policy!.topology.profiles.orchestrator!.tools;
      assert.equal(orchTools.includes("edit"), false);
      assert.equal(orchTools.includes("write"), false);
      assert.ok(orchTools.includes("read"));
      assert.ok(orchTools.includes("bash"));
      assert.ok(orchTools.includes("grep"));
      assert.ok(orchTools.includes("find"));
      assert.ok(orchTools.includes("ls"));
      assert.ok(orchTools.includes("context_guidance"));
      assert.ok(orchTools.includes("mcp__demo__query"));
      policy!.dispose?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("M104A-4A-2: legacy pointer referencing removed policy.config.json falls back cleanly to sibling directory", () => {
  withCleanEnv(() => {
    const root = makeTempDir("m104a-legacy-ptr-");
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      const fx = createLocalOnlyProfileBundle(root);
      writeFileSync(
        fx.pointerPath,
        JSON.stringify({ profilePath: join(fx.profileDir, "policy.config.json") }),
        "utf8",
      );
      process.env.PI_CODING_AGENT_DIR = fx.agentDir;

      const policy = buildDelegationModePolicy();
      assert.equal(policy.profileDir, resolve(fx.profileDir));
      assert.equal(policy.sessionsRoot, resolve(fx.sessionsDir));
      assert.ok(warnings.some((w) => w.includes("falling back to directory")));
    } finally {
      console.warn = origWarn;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("M104A-4A-3: explicit options.config still hard-strips edit/write from orchestrator", () => {
  withCleanEnv(() => {
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    const base = JSON.parse(readDoc("policy.config.json"));
    base.topology.profiles.orchestrator.tools.push("edit", "write");
    const policy = buildDelegationModePolicy({ config: base });
    assert.equal(policy.topology.profiles.orchestrator!.tools.includes("edit"), false);
    assert.equal(policy.topology.profiles.orchestrator!.tools.includes("write"), false);
    assert.ok(policy.topology.profiles.orchestrator!.tools.includes("read"));
    assert.ok(policy.topology.profiles.orchestrator!.tools.includes("bash"));
  });
});

test("M104A-4B-1: dynamic config card slices strictly by (profile, backend) and isolates agy-cli from pi-rpc strategy & overlays", () => {
  withCleanEnv(() => {
    const root = makeTempDir("m104a-card-");
    try {
      const fx = createLocalOnlyProfileBundle(root);
      process.env.PI_CODING_AGENT_DIR = fx.agentDir;
      const policy = buildDelegationModePolicy();
      const textOf = (ctx: Parameters<NonNullable<ModePolicy["resolveSystemPrompt"]>>[0]): string => {
        const res = policy.resolveSystemPrompt!(ctx);
        return typeof res === "string" ? res : res?.content ?? "";
      };

      const proxyText = textOf({
        profile: "proxy",
        backend: "pi-rpc",
        workerName: "proxy",
        profileDir: policy.profileDir,
        readOnly: false,
        tools: [],
      });
      const pm = getMessages().promptComposer;
      assert.ok(proxyText.includes(pm.cardTitle));
      assert.ok(proxyText.includes("SYNTHETIC_PROXY_OVERLAY"));
      assert.ok(proxyText.includes("maxTotalWorkers=24"));
      assert.ok(proxyText.includes(pm.minutesMs(180000, 3)));
      assert.ok(proxyText.includes("example-provider/orch-primary-web"));
      assert.ok(proxyText.includes("example-provider/daemon-primary"));
      assert.ok(proxyText.includes("example-provider/heavy-a"));
      assert.ok(proxyText.includes("example-provider/judge-model"));
      assert.ok(proxyText.includes("orchestrator: 3"));

      const workerPiText = textOf({
        profile: "worker",
        backend: "pi-rpc",
        workerName: "w1",
        profileDir: policy.profileDir,
        readOnly: false,
        tools: ["read", "edit", "write", "bash", "mcp__demo__query"],
      });
      assert.ok(workerPiText.includes("SYNTHETIC_WORKER_ROLE_OVERLAY"));
      assert.ok(workerPiText.includes("SYNTHETIC_WORKER_PIRPC_OVERLAY"));
      assert.ok(workerPiText.includes("example-provider/fast-free"));
      assert.ok(workerPiText.includes("example-provider/heavy-a"));
      assert.ok(workerPiText.includes("mcp__demo__query"));
      // Leaf must NOT receive orchestration chain, daemon chain, or Judge.
      assert.equal(workerPiText.includes("example-provider/orch-primary-web"), false);
      assert.equal(workerPiText.includes("example-provider/daemon-primary"), false);
      assert.equal(workerPiText.includes("example-provider/judge-model"), false);
      assert.equal(workerPiText.includes("maxTotalWorkers"), false);

      const workerAgyText = textOf({
        profile: "worker",
        backend: "agy-cli",
        workerName: "w-agy",
        profileDir: policy.profileDir,
        readOnly: false,
        tools: ["read", "edit", "write", "bash", "mcp__demo__inspect", "mcp__demo__tool"],
      });
      assert.ok(workerAgyText.includes("SYNTHETIC_WORKER_AGY_OVERLAY"));
      assert.equal(workerAgyText.includes("SYNTHETIC_WORKER_ROLE_OVERLAY"), false);
      assert.equal(workerAgyText.includes("SYNTHETIC_WORKER_PIRPC_OVERLAY"), false);
      assert.ok(workerAgyText.includes("agy/example-cli-xhigh"));
      assert.equal(workerAgyText.includes("example-provider/fast-free"), false);
      assert.equal(workerAgyText.includes("example-provider/heavy-a"), false);
      assert.equal(workerAgyText.includes("example-provider/orch-primary-web"), false);
      assert.equal(workerAgyText.includes("example-provider/daemon-primary"), false);
      assert.equal(workerAgyText.includes("example-provider/judge-model"), false);
      assert.equal(workerAgyText.includes("mcp__demo__query"), false);
      assert.equal(workerAgyText.includes("mcp__demo__inspect"), false);
      assert.equal(workerAgyText.includes("mcp__demo__tool"), false);
      assert.ok(workerAgyText.includes(pm.agyCliExtraTools));
      assert.equal(workerAgyText.includes(pm.freeTierPoolLeaf), false);

      const roAgyText = textOf({
        profile: "read-only",
        backend: "agy-cli",
        workerName: "ro-agy",
        profileDir: policy.profileDir,
        readOnly: true,
        tools: ["read", "grep", "find", "ls", "mcp__demo__inspect", "mcp__demo__tool"],
      });
      assert.ok(roAgyText.includes("SYNTHETIC_RO_AGY_OVERLAY"));
      assert.equal(roAgyText.includes("SYNTHETIC_RO_ROLE_OVERLAY"), false);
      assert.equal(roAgyText.includes("example-provider/fast-free"), false);
      assert.equal(roAgyText.includes("mcp__demo__query"), false);
      assert.equal(roAgyText.includes("mcp__demo__inspect"), false);
      assert.equal(roAgyText.includes("mcp__demo__tool"), false);
      assert.equal(roAgyText.includes("extraToolsByProfile"), false);
      assert.ok(
        roAgyText.includes(
          getBuildLocale() === "zh"
            ? "严禁臆造调用未挂载的外部工具"
            : "Never fabricate calls to unmounted external tools",
        ),
      );
      assert.ok(roAgyText.includes(pm.agyCliExtraTools));

      // Hot-mutating strategy errorHandling mid-session must NOT mutate the frozen config card.
      const beforeMutate = proxyText;
      (policy.modelStrategy as DelegationModelStrategy).updateErrorHandlingConfig({
        freeTierModels: ["example-provider/mutated-free"],
      });
      const afterMutate = textOf({
        profile: "proxy",
        backend: "pi-rpc",
        workerName: "proxy",
        profileDir: policy.profileDir,
        readOnly: false,
        tools: [],
      });
      assert.equal(afterMutate, beforeMutate);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("M104A-4B-2: snapshot base-templates/, prompts/ and overlays/ keep resolveRoleSystemPrompt byte-identical across live mutations", () => {
  const root = makeTempDir("m104a-snap-freeze-");
  try {
    const profileDir = join(root, "profile");
    const snapshotDir = join(root, "snapshot");
    mkdirSync(join(profileDir, "overlays"), { recursive: true });
    mkdirSync(join(snapshotDir, "base-templates"), { recursive: true });
    mkdirSync(join(snapshotDir, "prompts"), { recursive: true });
    mkdirSync(join(snapshotDir, "overlays"), { recursive: true });

    copyFileSync(join(POLICY_DIR, "proxy.md"), join(snapshotDir, "base-templates", "proxy.md"));
    copyFileSync(join(POLICY_DIR, "proxy.md"), join(profileDir, "proxy.md"));
    for (const fileName of Object.values(PROMPT_BLOCK_FILES)) {
      copyFileSync(join(POLICY_DIR, "prompts", fileName), join(snapshotDir, "prompts", fileName));
    }
    writeFileSync(join(snapshotDir, "overlays", "proxy.md"), "FROZEN_OVERLAY", "utf8");
    writeFileSync(join(profileDir, "overlays", "proxy.md"), "MUTATED_OVERLAY", "utf8");
    writeFileSync(join(profileDir, "proxy.md"), "MUTATED_BASE_TEMPLATE", "utf8");

    const resolved = resolveRoleSystemPrompt({
      profile: "proxy",
      backend: "pi-rpc",
      profileDir,
      snapshotDir,
    });
    assert.ok(resolved);
    assert.ok(resolved!.content.includes("FROZEN_OVERLAY"));
    assert.equal(resolved!.content.includes("MUTATED_OVERLAY"), false);
    assert.equal(resolved!.content.includes("MUTATED_BASE_TEMPLATE"), false);

    // Leaf isolation helper check.
    const agyComposed = composeLeafPrompt("worker", "agy-cli", { profileDir }, { overlaysDir: join(profileDir, "overlays") });
    assert.deepEqual(agyComposed.overlays, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M104A-4B-3: aligned prompts remove contradictions, wrong claims, duplicate sections, and bad chapter numbering", () => {
  const leafCore = readDoc("prompts/leaf-core.md");
  for (const leaked of ["maxThinkingByModel", "k-free", "heavy-free", "paid-fallback", "[QUOTA_EXHAUSTED_HALTED]"]) {
    assert.equal(leafCore.includes(leaked), false, `leaf-core.md must not leak ${leaked}`);
  }

  const leafTail = readDoc("prompts/leaf-tail-handbook.md");
  const workerMd = readDoc("worker.md");
  assert.equal(leafTail.includes("[Branch Handbook]"), false);
  assert.equal(workerMd.includes("[Branch Handbook]"), false);
  assert.equal(workerMd.includes("worker_history"), false);
  assert.equal((workerMd.match(/M10 编译态开发规范/g) ?? []).length, 1);
  assert.ok(workerMd.includes("allowFullFold: true` 绝不能覆写"));
  assert.ok(workerMd.includes("3m 自动休眠"));

  const orchMd = readDoc("orchestrator.md");
  assert.equal(orchMd.includes("/enhanced-compact"), false);
  assert.equal(orchMd.includes("pseudo-compact"), false);

  const proxyMd = readDoc("proxy.md");
  assert.ok(proxyMd.includes("含 `status=error`"));
  assert.ok(proxyMd.includes("无未发送草稿"));
  assert.ok(proxyMd.includes("ProxyWebStudioGuard"));

  const daemonMd = readDoc("daemon.md");
  const chapters = [...daemonMd.matchAll(/^##\s+([一二三四五六七八九十]+)、/gm)].map((m) => m[1]);
  assert.deepEqual(chapters, [
    "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二", "十三", "十四", "十五",
  ]);
  assert.equal(daemonMd.includes("350k 业务叶节点切模自保"), false);
  assert.ok(daemonMd.includes("Pending prune"));
  assert.ok(daemonMd.includes("60s 冷却"));

  const agyRuntime = readDoc("prompts/leaf-agy-cli-runtime.md");
  const agyAudit = readDoc("prompts/leaf-agy-cli-audit.md");
  assert.equal((agyRuntime.match(/外部语义工具纪律/g) ?? []).length, 1);
  assert.equal((agyAudit.match(/外部语义工具纪律/g) ?? []).length, 1);
  const readonlyAudit = readDoc("prompts/leaf-readonly-audit.md");
  assert.equal(readonlyAudit.includes("extraToolsByProfile"), false);
  assert.ok(readonlyAudit.includes("严禁臆造调用未挂载的外部工具"));

  for (const name of ["proxy.md", "orchestrator.md", "daemon.md", "README.md"]) {
    const doc = readDoc(name);
    assert.equal(doc.includes("fast-alt"), false, `${name} must drop obsolete fast-alt`);
    assert.equal(doc.includes("light-slot"), false, `${name} must drop obsolete light-slot`);
    assert.equal(doc.includes("5 秒原地重试 1 次"), false, `${name} must drop obsolete 5s x1 rule`);
    assert.equal(doc.includes("2s -> 4s"), false, `${name} must drop obsolete 2s->4s rule`);
  }
});

test("M104A-4C-1: daemon-runtime thoroughly disposes on lease_lost or isOwner===false and never rebuilds", () => {
  const root = makeTempDir("m104a-lease-lost-");
  try {
    const timers = new Map<number, () => void>();
    let nextId = 1;
    const base = JSON.parse(readDoc("policy.config.json"));
    const policy = buildDelegationModePolicy({ config: base });
    const handle = wireDaemonRuntime(policy, {
      stateDir: join(root, "state-a"),
      persistentRoot: root,
      scheduleTimer: (_delay, onFire) => {
        const id = nextId++;
        timers.set(id, onFire);
        return id;
      },
      cancelTimer: (h) => {
        timers.delete(h as number);
      },
    });
    assert.ok(handle.getController());
    assert.ok(handle.getObserver());
    assert.ok(handle.getPulseEngine());
    assert.ok(handle.getErrorRouting());
    const boundBeforeDispose = policy.modelStrategy!.evaluateTurnSettlement!.bind(policy.modelStrategy);

    // Lose lease via switchSession -> must thoroughly dispose without rebuilding.
    handle.switchSession({
      reason: "lease_lost",
      isOwner: false,
      rootSessionId: "root-a",
      sessionGroupDir: join(root, "group-a"),
      persistentRoot: root,
    });
    assert.equal(handle.getController(), undefined);
    assert.equal(handle.getObserver(), undefined);
    assert.equal(handle.getPulseEngine(), undefined);
    assert.equal(handle.getErrorRouting(), undefined);
    assert.equal(timers.size, 0);

    // Subsequent hooks are inert no-ops.
    assert.equal(policy.hasActiveOutputWatchers?.(), false);
    assert.equal(
      policy.evaluateErrorRouting?.({
        worker: "w1",
        errorMessage: "HTTP 502 Bad Gateway",
        profile: "worker",
        backend: "pi-rpc",
        resident: "daemon",
        attempt: 1,
        at: Date.now(),
      }),
      "deliver",
    );
    assert.deepEqual(
      policy.onPolicyAction?.({ worker: "daemon", profile: "daemon", action: "daemon_memory_pin", payload: {} }),
      { ok: false, error: "daemon_disposed" },
    );

    // strategy.evaluateTurnSettlement must return "deliver" and write nothing to stateDir after dispose.
    const stateDirA = join(root, "state-a");
    assert.equal(existsSync(stateDirA), false);
    const settleAfterDispose = policy.modelStrategy!.evaluateTurnSettlement!({
      worker: "w1",
      profile: "worker",
      backend: "pi-rpc",
      httpStatus: 200,
      toolCallCount: 0,
      turnOutputTokens: 0,
      attempt: 1,
    });
    assert.equal(settleAfterDispose, "deliver");
    assert.equal(
      boundBeforeDispose({
        worker: "w1",
        profile: "worker",
        backend: "pi-rpc",
        httpStatus: 200,
        toolCallCount: 0,
        turnOutputTokens: 0,
        attempt: 1,
      }),
      "deliver",
    );
    assert.equal(existsSync(stateDirA), false);

    // Later switchSession must NEVER rebuild the disposed daemon runtime.
    handle.switchSession({
      reason: "switch",
      isOwner: true,
      rootSessionId: "root-b",
      sessionGroupDir: join(root, "group-b"),
      persistentRoot: root,
    });
    assert.equal(handle.getController(), undefined);
    assert.equal(handle.getPulseEngine(), undefined);

    // Also verify isOwner === false alone (even with reason !== "lease_lost") disposes cleanly.
    const policy2 = buildDelegationModePolicy({ config: base });
    const handle2 = wireDaemonRuntime(policy2, {
      stateDir: join(root, "state-c"),
      persistentRoot: root,
      scheduleTimer: (_delay, onFire) => {
        const id = nextId++;
        timers.set(id, onFire);
        return id;
      },
      cancelTimer: (h) => {
        timers.delete(h as number);
      },
    });
    assert.ok(handle2.getPulseEngine());
    policy2.onSessionChanged?.({
      reason: "switch",
      isOwner: false,
      rootSessionId: "root-c",
      sessionGroupDir: join(root, "group-c"),
      persistentRoot: root,
    });
    assert.equal(handle2.getController(), undefined);
    assert.equal(handle2.getObserver(), undefined);
    assert.equal(handle2.getPulseEngine(), undefined);
    assert.equal(handle2.getErrorRouting(), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
