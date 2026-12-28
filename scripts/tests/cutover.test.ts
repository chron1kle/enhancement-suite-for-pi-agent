import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CUTOVER = join(ROOT, "scripts", "cutover-to-suite.mjs");
const PACKAGES = [
  "intersession-bridge",
  "delegation-mode",
  "enhanced-tree",
  "branch-memory",
  "self-compaction",
];

function runCutoverCli(args) {
  return spawnSync(process.execPath, [CUTOVER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: process.env,
  });
}

test("cutover sandbox: dry-run -> apply -> 5-extension smoke load -> byte-exact rollback", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-suite-cutover-test-"));
  const settingsPath = join(sandbox, "settings.json");
  const pointerPath = join(sandbox, "delegation-profile.json");
  const profilePath = join(sandbox, "profile.local.json");
  const backupDir = join(sandbox, "backups");
  const originalSettings = {
    theme: "default",
    packages: [{ source: "./local-other-package" }],
    extensions: [
      "../pi-intersession-communication-extension/src/index.ts",
      "../pi-enhanced-tree-extension/src/index.ts",
      "./unrelated/keep-me.js",
    ],
  };
  const originalBytes = Buffer.from(`${JSON.stringify(originalSettings, null, 2)}\n`, "utf8");
  writeFileSync(settingsPath, originalBytes);
  writeFileSync(profilePath, `${JSON.stringify({ profile: "sandbox" }, null, 2)}\n`);

  const commonArgs = [
    `--settings=${settingsPath}`,
    `--pointer=${pointerPath}`,
    `--suite-root=${ROOT}`,
    `--backup-dir=${backupDir}`,
  ];

  try {
    // 1. Default dry-run must not write anything.
    const dry = runCutoverCli([...commonArgs, "--profile", profilePath]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /mode=dry-run/);
    assert.match(dry.stdout, /retry baseline:.*"enabled":true/);
    assert.deepEqual(readFileSync(settingsPath), originalBytes);
    assert.equal(existsSync(pointerPath), false);
    assert.equal(existsSync(backupDir), false);

    // 2. Apply writes pointer + 5 compiled suite extension paths + timestamped backup.
    const applied = runCutoverCli([...commonArgs, "--apply", "--profile=profile.local.json"]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /mode=apply/);
    const nextSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(nextSettings.theme, "default");
    assert.deepEqual(nextSettings.packages, originalSettings.packages);
    assert.deepEqual(nextSettings.retry, { enabled: true, maxRetries: 4, baseDelayMs: 6000 });
    const expected = PACKAGES.map(
      (pkg) => `${join(ROOT, "packages", pkg, "dist", "index.js").split("\\").join("/")}`,
    );
    for (const ext of expected) {
      assert.ok(nextSettings.extensions.includes(ext), `missing suite extension ${ext}`);
    }
    assert.ok(nextSettings.extensions.includes("./unrelated/keep-me.js"), "unrelated extension lost");
    assert.ok(!nextSettings.extensions.some((e) => String(e).includes("pi-enhanced-tree-extension")));

    const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
    assert.equal(pointer.profilePath.split("\\").join("/"), profilePath.split("\\").join("/"));
    assert.ok(typeof pointer.updatedAt === "string");
    assert.ok(existsSync(pointer.backup.manifestPath), "backup manifest missing");

    // 3. Smoke-load every dist/index.js listed in the updated settings.
    const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
    const prevIgnoreHome = process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
    const isolationDir = mkdtempSync(join(tmpdir(), "pi-suite-smoke-"));
    process.env.PI_DELEGATION_SESSIONS_DIR = isolationDir;
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    try {
      const suiteEntries = nextSettings.extensions.filter((e) =>
        PACKAGES.some((pkg) => String(e).endsWith(`packages/${pkg}/dist/index.js`)),
      );
      assert.equal(suiteEntries.length, 5);
      for (const entry of suiteEntries) {
        const mod = await import(pathToFileURL(entry).href);
        assert.equal(typeof mod, "object", `failed to import ${entry}`);
      }
    } finally {
      if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
      else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
      if (prevIgnoreHome === undefined) delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;
      else process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = prevIgnoreHome;
      rmSync(isolationDir, { recursive: true, force: true });
    }

    // 4. Rollback via explicit --backup=<dir> restores settings bytes exactly and removes pointer.
    const rollback = runCutoverCli([...commonArgs, "--rollback", `--backup=${backupDir}`]);
    assert.equal(rollback.status, 0, rollback.stderr);
    assert.match(rollback.stdout, /mode=rollback/);
    assert.deepEqual(readFileSync(settingsPath), originalBytes, "settings rollback is not byte-exact");
    assert.equal(existsSync(pointerPath), false, "newly created pointer was not removed");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover refuses --apply without profile when no pointer exists", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-suite-cutover-refuse-"));
  const settingsPath = join(sandbox, "settings.json");
  const pointerPath = join(sandbox, "delegation-profile.json");
  const backupDir = join(sandbox, "backups");
  const originalBytes = Buffer.from('{"extensions":[]}\n', "utf8");
  writeFileSync(settingsPath, originalBytes);
  try {
    const result = runCutoverCli([
      "--apply",
      `--settings=${settingsPath}`,
      `--pointer=${pointerPath}`,
      `--suite-root=${ROOT}`,
      `--backup-dir=${backupDir}`,
    ]);
    assert.notEqual(result.status, 0, "--apply must refuse without a profile");
    assert.match(result.stderr + result.stdout, /--profile/);
    assert.deepEqual(readFileSync(settingsPath), originalBytes);
    assert.equal(existsSync(pointerPath), false);
    assert.equal(existsSync(backupDir), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover P2-5: --backup=<dir> supports flat cutover-*.json manifests", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-suite-cutover-flat-"));
  const settingsPath = join(sandbox, "settings.json");
  const pointerPath = join(sandbox, "delegation-profile.json");
  const backupDir = join(sandbox, "flat-backups");
  const originalBytes = Buffer.from('{"theme":"flat"}\n', "utf8");
  const pointerBytes = Buffer.from('{"profilePath":"./profile.local.json"}\n', "utf8");
  writeFileSync(settingsPath, originalBytes);
  writeFileSync(pointerPath, pointerBytes);
  mkdirSync(backupDir, { recursive: true });
  try {
    const flatManifest = join(backupDir, "cutover-2026-12-24T00-00-00-000Z.json");
    const settingsBackup = join(backupDir, "settings.json");
    const pointerBackup = join(backupDir, "pointer.json");
    writeFileSync(settingsBackup, originalBytes);
    writeFileSync(pointerBackup, pointerBytes);
    writeFileSync(flatManifest, JSON.stringify({
      runId: "flat-run",
      settingsPath,
      pointerPath,
      hadSettings: true,
      hadPointer: true,
      settingsSha256: "",
      pointerSha256: "",
      settingsBackup,
      pointerBackup,
    }));
    writeFileSync(settingsPath, '{"extensions":["./suite"]}\n');
    const rollback = runCutoverCli(["--rollback", `--backup=${backupDir}`]);
    assert.equal(rollback.status, 0, rollback.stderr);
    assert.deepEqual(readFileSync(settingsPath), originalBytes);
    assert.deepEqual(readFileSync(pointerPath), pointerBytes);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover P2-5: apply without existing settings and rollback removes settings safely", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-suite-cutover-nosettings-"));
  const settingsPath = join(sandbox, "settings.json");
  const pointerPath = join(sandbox, "delegation-profile.json");
  const profilePath = join(sandbox, "profile.local.json");
  const backupDir = join(sandbox, "backups");
  writeFileSync(profilePath, '{}\n');
  const commonArgs = [
    `--settings=${settingsPath}`,
    `--pointer=${pointerPath}`,
    `--suite-root=${ROOT}`,
    `--backup-dir=${backupDir}`,
  ];
  try {
    const applied = runCutoverCli(["--apply", `--profile=${profilePath}`, ...commonArgs]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(existsSync(settingsPath), true);
    const rolledBack = runCutoverCli(["--rollback", ...commonArgs]);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    assert.equal(existsSync(settingsPath), false, "settings must be removed when hadSettings=false");
    assert.equal(existsSync(pointerPath), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover P2-5: rollback refuses missing pointerBackup and preserves current pointer", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-suite-cutover-pointer-"));
  const settingsPath = join(sandbox, "settings.json");
  const pointerPath = join(sandbox, "delegation-profile.json");
  const backupDir = join(sandbox, "backup");
  const originalBytes = Buffer.from('{"theme":"x"}\n', "utf8");
  const currentPointer = Buffer.from('{"profilePath":"./current.json"}\n', "utf8");
  writeFileSync(settingsPath, originalBytes);
  writeFileSync(pointerPath, currentPointer);
  mkdirSync(backupDir, { recursive: true });
  try {
    const settingsBackup = join(backupDir, "settings.json");
    writeFileSync(settingsBackup, originalBytes);
    const manifest = join(backupDir, "manifest.json");
    writeFileSync(manifest, JSON.stringify({
      runId: "missing-pointer-backup",
      settingsPath,
      pointerPath,
      hadSettings: true,
      hadPointer: true,
      settingsBackup,
      pointerBackup: join(backupDir, "pointer.json"),
    }));
    const rollback = runCutoverCli([
      "--rollback",
      `--settings=${settingsPath}`,
      `--pointer=${pointerPath}`,
      `--backup=${manifest}`,
    ]);
    assert.notEqual(rollback.status, 0, "rollback must refuse when pointerBackup is missing");
    assert.match(rollback.stderr + rollback.stdout, /pointerBackup|backup is missing/);
    assert.deepEqual(readFileSync(pointerPath), currentPointer, "existing pointer must not be deleted");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
