import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import test from "node:test";
import { runDelegationGc } from "../src/index.ts";
import {
  isDangerousCleanupRoot,
  isSafeCleanupTarget,
  isSourceOrRepositoryDir,
  isValidCompanionSuffix,
  safeCompanionDirForFile,
  safeRmSync,
} from "../src/cleanup-guards.ts";
import {
  getProcExitHookDir,
  registerProcExitHook,
  runStartupOrphanSweep,
  writeSessionProfile,
} from "../src/runtime-profile.ts";
import {
  deleteSessionGroup,
  gcOrphanSessionFiles,
  gcOrphanSessions,
} from "../src/session-storage.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

function makeSourcePackage(parent: string, name: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"fixture"}', "utf8");
  writeFileSync(join(dir, "tsconfig.json"), "{}", "utf8");
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

function withSuppressedWarnings<T>(fn: () => T): { value: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = original;
  }
}

async function withSuppressedWarningsAsync<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test("cleanup guards reject relative, drive-root, cwd-ancestor and source-package roots", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-cleanup-guard-roots-"));
  try {
    const packagesDir = join(sandbox, "packages");
    const branchMemory = makeSourcePackage(packagesDir, "branch-memory");
    const delegationMode = makeSourcePackage(packagesDir, "delegation-mode");
    assert.equal(isSourceOrRepositoryDir(branchMemory), true);
    assert.equal(isSourceOrRepositoryDir(delegationMode), true);
    assert.equal(isSourceOrRepositoryDir(packagesDir), false);

    for (const bad of ["", ".", "..", "../..", parse(resolve(".")).root, process.cwd(), dirname(process.cwd())]) {
      assert.equal(isDangerousCleanupRoot(bad), true, `expected dangerous root: ${bad}`);
    }
    assert.equal(isDangerousCleanupRoot(branchMemory), true, "source package must be a dangerous root");
    assert.equal(isDangerousCleanupRoot(sandbox), false);
    assert.equal(isSafeCleanupTarget(branchMemory), false);
    assert.equal(isSafeCleanupTarget(join(sandbox, "sessions", "orphan"), join(sandbox, "sessions")), true);
    assert.equal(isSafeCleanupTarget(join(sandbox, "sessions", "..", "escape"), join(sandbox, "sessions")), false);

    const guardCheck = withSuppressedWarnings(() => isSafeCleanupTarget(branchMemory));
    assert.equal(guardCheck.value, false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("gcOrphanSessions / runStartupOrphanSweep / runDelegationGc hard-reject source package dirs and return kept", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-cleanup-guard-gc-"));
  try {
    const packagesDir = join(sandbox, "packages");
    const branchMemory = makeSourcePackage(packagesDir, "branch-memory");
    const delegationMode = makeSourcePackage(packagesDir, "delegation-mode");
    const cwdPackage = makeSourcePackage(packagesDir, "intersession-bridge");
    // Simulate stale session metadata pointing to a vanished parent .jsonl,
    // which previously caused unconditional rmSync/rm of the whole directory.
    writeSessionProfile(
      packagesDir,
      "branch-memory",
      join(sandbox, "gone-branch.jsonl"),
      999_999_991,
    );
    writeSessionProfile(
      packagesDir,
      "delegation-mode",
      join(sandbox, "gone-delegation.jsonl"),
      999_999_992,
    );
    const marker = "package.json";
    const nestedMarker = join(branchMemory, marker);
    const delegationMarker = join(delegationMode, marker);

    const sweep = await withSuppressedWarningsAsync(() =>
      runStartupOrphanSweep({
        sessionsRoot: packagesDir,
        currentPid: process.pid,
        isPidAlive: () => false,
      }),
    );
    assert.deepEqual(sweep.value.removedSessionGroups, []);
    assert.equal(existsSync(nestedMarker), true);
    assert.equal(existsSync(delegationMarker), true);
    assert.equal(sweep.warnings.some((w) => w.includes("cleanup-guard")), true);

    const gc = withSuppressedWarnings(() => gcOrphanSessions(packagesDir, "intersession-bridge"));
    assert.deepEqual((await gc.value).removed, []);
    assert.ok((await gc.value).kept.includes("branch-memory"));
    assert.ok((await gc.value).kept.includes("delegation-mode"));
    assert.ok((await gc.value).kept.includes("intersession-bridge"));
    assert.equal(existsSync(nestedMarker), true);
    assert.equal(existsSync(delegationMarker), true);
    assert.equal(existsSync(join(cwdPackage, "tsconfig.json")), true);

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: packagesDir });
    const delegationGc = withSuppressedWarnings(() =>
      runDelegationGc(undefined, manager, packagesDir, { scope: "all" }),
    );
    assert.deepEqual((await delegationGc.value).groups.removed, []);
    assert.ok((await delegationGc.value).groups.kept.includes("branch-memory"));
    assert.ok((await delegationGc.value).groups.kept.includes("delegation-mode"));
    assert.equal(existsSync(nestedMarker), true);
    assert.equal(existsSync(delegationMarker), true);

    // Relative roots from a package cwd must never delete anything.
    const beforeSrc = existsSync(join(process.cwd(), "src"));
    const relativeGc = withSuppressedWarnings(() => gcOrphanSessions("..", "intersession-bridge"));
    assert.deepEqual((await relativeGc.value).removed, []);
    assert.equal(existsSync(join(process.cwd(), "src")), beforeSrc);
    assert.equal(await deleteSessionGroup("..", "branch-memory"), false);
    assert.equal(deleteSessionGroupSyncGuard("..", "delegation-mode"), false);
    assert.equal(withSuppressedWarnings(() => safeRmSync(branchMemory, { recursive: true, force: true })).value, false);
    assert.equal(existsSync(nestedMarker), true);
    assert.equal(existsSync(delegationMarker), true);

    const relativeStartup = await withSuppressedWarningsAsync(() =>
      runStartupOrphanSweep({ sessionsRoot: "..", currentPid: process.pid, isPidAlive: () => false }),
    );
    assert.deepEqual(relativeStartup.value.removedSessionGroups, []);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

function deleteSessionGroupSyncGuard(root: string, parentSessionId: string): boolean {
  const target = join(root, parentSessionId);
  return safeRmSync(target, { recursive: true, force: true });
}

test("companion suffix guard enforces non-empty stem and dot-prefixed separator-free suffix", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-cleanup-guard-companion-"));
  try {
    assert.equal(isValidCompanionSuffix(".branch-memory"), true);
    assert.equal(isValidCompanionSuffix(".delegation"), true);
    assert.equal(isValidCompanionSuffix(".my-suffix"), true);
    for (const bad of ["", "branch-memory", "..", "../.branch-memory", ".branch/memory", ".branch\\memory", ".branch..memory"]) {
      assert.equal(isValidCompanionSuffix(bad), false, `expected invalid suffix: ${bad}`);
    }

    const group = join(sandbox, "main");
    mkdirSync(group, { recursive: true });
    const file = join(group, "w.jsonl");
    writeFileSync(file, "", "utf8");
    assert.equal(safeCompanionDirForFile(file, ".branch-memory", group), join(group, "w.branch-memory"));
    assert.equal(safeCompanionDirForFile(join(group, ".jsonl"), ".branch-memory", group), undefined);
    assert.equal(safeCompanionDirForFile(join(group, "..jsonl"), ".branch-memory", group), undefined);
    assert.equal(safeCompanionDirForFile(file, "branch-memory", group), undefined);
    assert.equal(safeCompanionDirForFile(file, "../.branch-memory", group), undefined);

    const fakeSource = makeSourcePackage(group, "orphan.branch-memory");
    const marker = join(fakeSource, "package.json");
    const removed = await withSuppressedWarningsAsync(() =>
      gcOrphanSessionFiles(sandbox, "main", new Set(), false, ["/../branch-memory", "", "branch-memory", ".."]),
    );
    assert.equal(removed.value.includes(fakeSource), false);
    assert.equal(existsSync(marker), true);

    // With a valid suffix, a real companion dir inside a temp sandbox is still cleaned.
    const realCompanion = join(group, "real.branch-memory");
    mkdirSync(realCompanion, { recursive: true });
    const cleaned = await withSuppressedWarningsAsync(() =>
      gcOrphanSessionFiles(sandbox, "main", new Set(), false, [".branch-memory"]),
    );
    assert.ok(cleaned.value.includes(realCompanion));
    assert.equal(existsSync(realCompanion), false);
    assert.equal(existsSync(marker), true, "source package marker must survive companion cleanup");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("exit hook refuses to remove protected source package dirs", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-cleanup-guard-exit-"));
  const previous = getProcExitHookDir();
  try {
    const sourceDir = makeSourcePackage(sandbox, "branch-memory");
    const marker = join(sourceDir, "package.json");
    withSuppressedWarnings(() => registerProcExitHook(sourceDir));
    assert.equal(getProcExitHookDir(), sourceDir);
    assert.equal(safeRmSync(sourceDir, { recursive: true, force: true }), false);
    assert.equal(existsSync(marker), true);
    assert.equal(basename(sourceDir), "branch-memory");
    assert.ok(dirname(sourceDir).startsWith(tmpdir()));
    assert.ok(!String(sourceDir).includes(`${sep}..${sep}`));
  } finally {
    withSuppressedWarnings(() => registerProcExitHook(previous ?? join(tmpdir(), "pi-cleanup-guard-noop")));
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("test fixtures isolate all cleanup roots under os.tmpdir()", () => {
  const testsDir = join(process.cwd(), "tests");
  const files = readdirSync(testsDir).filter(
    (name) => name.endsWith(".test.ts") && name !== "cleanup-guards-regression.test.ts",
  );
  assert.ok(files.length > 20);
  for (const name of files) {
    const src = readFileSync(join(testsDir, name), "utf8");
    const suspicious = /(?:sessionsRoot|root)\s*[:=]\s*["'](?:\.|..|\.\.|\/)["']/.exec(src);
    assert.equal(suspicious, null, `${name} must not point a cleanup root at a relative path`);
  }
});
