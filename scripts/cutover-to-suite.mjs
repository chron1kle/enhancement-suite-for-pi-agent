import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_ROOT_DEFAULT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SETTINGS_DEFAULT = join(homedir(), ".pi", "agent", "settings.json");
const POINTER_DEFAULT = join(homedir(), ".pi", "agent", "delegation-profile.json");
const BACKUP_DIR_DEFAULT = join(homedir(), ".pi", "agent", "backups");

const PROXY_RETRY_BASELINE = {
  enabled: true,
  maxRetries: 4,
  baseDelayMs: 6000,
};

const SUITE_PACKAGE_DIRS = [
  "intersession-bridge",
  "delegation-mode",
  "enhanced-tree",
  "branch-memory",
  "self-compaction",
];
const LEGACY_EXTENSION_MARKERS = [
  ...SUITE_PACKAGE_DIRS,
  "pi-intersession-communication-extension",
  "pi-self-compaction-extension",
  "pi-enhanced-tree-extension",
  "pi-branch-memory-extension",
  "pi-delegation-mode-extension",
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseArgs(argv) {
  const options = {
    mode: "dry-run",
    settingsPath: SETTINGS_DEFAULT,
    pointerPath: POINTER_DEFAULT,
    profile: undefined,
    suiteRoot: SUITE_ROOT_DEFAULT,
    backupDir: BACKUP_DIR_DEFAULT,
    backup: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = () => inlineValue ?? argv[++i];
    switch (key) {
      case "--dry-run":
        options.mode = "dry-run";
        break;
      case "--apply":
        options.mode = "apply";
        break;
      case "--rollback":
        options.mode = "rollback";
        break;
      case "--settings":
        options.settingsPath = resolve(takeValue());
        break;
      case "--pointer":
        options.pointerPath = resolve(takeValue());
        break;
      case "--profile":
        options.profile = takeValue();
        break;
      case "--suite-root":
        options.suiteRoot = resolve(takeValue());
        break;
      case "--backup-dir":
        options.backupDir = resolve(takeValue());
        break;
      case "--backup":
        options.backup = resolve(takeValue());
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (!valueOrUndefined(options.settingsPath) || !valueOrUndefined(options.pointerPath)) {
    throw new Error("settings and pointer paths are required");
  }
  return options;
}

function valueOrUndefined(value) {
  return value === undefined || value === "" ? undefined : value;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function atomicWriteBytes(targetPath, bytes) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, bytes);
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, targetPath);
        break;
      } catch (err) {
        // Windows renameSync can transiently fail with EPERM/EACCES while another
        // process scans or holds the target; brief backoff avoids spurious cutover failures.
        if ((err?.code === "EPERM" || err?.code === "EACCES") && attempt < 19) {
          sleepSync(25);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    throw err;
  }
}

function atomicWriteJson(targetPath, value) {
  atomicWriteBytes(targetPath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
}

function readJsonSafe(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function suiteExtensionPaths(suiteRoot) {
  return SUITE_PACKAGE_DIRS.map(
    (pkg) => `${join(suiteRoot, "packages", pkg, "dist", "index.js").split("\\").join("/")}`,
  );
}

function isSuiteRelatedExtension(entry) {
  if (typeof entry !== "string") return false;
  const normalized = entry.replace(/\\/g, "/").toLowerCase();
  return LEGACY_EXTENSION_MARKERS.some((marker) => normalized.includes(marker.toLowerCase()));
}

function planExtensions(existingExtensions, suiteRoot) {
  const base = Array.isArray(existingExtensions)
    ? existingExtensions.filter((entry) => !isSuiteRelatedExtension(entry))
    : [];
  return [...new Set([...base, ...suiteExtensionPaths(suiteRoot)])];
}

function planSettings(existingSettings, suiteRoot) {
  return {
    ...existingSettings,
    retry: { ...PROXY_RETRY_BASELINE, ...(existingSettings.retry ?? {}) },
    extensions: planExtensions(existingSettings.extensions, suiteRoot),
  };
}

function resolveProfilePath(input, settingsPath) {
  if (!input) return undefined;
  return resolve(dirname(settingsPath), input);
}

function runIdNow() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function findLatestManifestInDir(dir) {
  const entries = readdirSync(dir)
    .filter((entry) => entry.startsWith("cutover-"))
    .sort();
  for (let i = entries.length - 1; i >= 0; i--) {
    const candidate = join(dir, entries[i]);
    if (statSync(candidate).isDirectory()) {
      const nested = join(candidate, "manifest.json");
      if (existsSync(nested)) return nested;
    } else if (entries[i].endsWith(".json")) {
      return candidate;
    }
  }
  return undefined;
}

function resolveBackupManifest(options) {
  if (options.backup) {
    const target = options.backup;
    if (existsSync(target) && statSync(target).isDirectory()) {
      const direct = join(target, "manifest.json");
      if (existsSync(direct)) return direct;
      return findLatestManifestInDir(target);
    }
    return target;
  }
  if (!existsSync(options.backupDir)) return undefined;
  return findLatestManifestInDir(options.backupDir);
}

function validateSuiteArtifacts(suiteRoot) {
  const missing = suiteExtensionPaths(suiteRoot).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(`missing compiled suite extensions (run build:dev && promote):\n  ${missing.join("\n  ")}`);
  }
}

function doDryRun(options) {
  validateSuiteArtifacts(options.suiteRoot);
  const settings = readJsonSafe(options.settingsPath, {});
  const pointer = readJsonSafe(options.pointerPath, undefined);
  const nextSettings = planSettings(settings, options.suiteRoot);
  const nextExtensions = nextSettings.extensions;
  const resolvedProfile =
    resolveProfilePath(options.profile, options.settingsPath) ??
    (typeof pointer?.profilePath === "string"
      ? resolveProfilePath(pointer.profilePath, options.settingsPath)
      : undefined);
  const backupManifest = resolveBackupManifest(options);

  console.log("[cutover] mode=dry-run (zero writes)");
  console.log(`  settings: ${options.settingsPath} (exists=${existsSync(options.settingsPath)})`);
  console.log(`  pointer: ${options.pointerPath} (exists=${existsSync(options.pointerPath)})`);
  console.log(`  suiteRoot: ${options.suiteRoot}`);
  console.log(`  backupDir: ${options.backupDir}`);
  console.log(`  rollbackManifest: ${backupManifest ?? "(none)"}`);
  console.log(`  profile: ${resolvedProfile ?? "(missing: --apply would refuse)"}`);
  console.log(`  retry baseline: ${JSON.stringify(nextSettings.retry)}`);
  console.log("  extensions after apply:");
  for (const ext of nextExtensions) console.log(`    - ${ext}`);
  return { settings, nextExtensions, resolvedProfile };
}

function doApply(options) {
  validateSuiteArtifacts(options.suiteRoot);
  const settingsExists = existsSync(options.settingsPath);
  const pointerExists = existsSync(options.pointerPath);
  const settingsBytes = settingsExists ? readFileSync(options.settingsPath) : Buffer.alloc(0);
  const pointerBytes = pointerExists ? readFileSync(options.pointerPath) : Buffer.alloc(0);
  const settings = settingsExists ? readJsonSafe(options.settingsPath, {}) : {};
  const pointer = pointerExists ? readJsonSafe(options.pointerPath, undefined) : undefined;

  const profileCandidate = options.profile ?? (typeof pointer?.profilePath === "string" ? pointer.profilePath : undefined);
  if (!profileCandidate) {
    throw new Error("--apply refused: no --profile provided and no existing pointer.profilePath found");
  }
  const resolvedProfile = resolveProfilePath(profileCandidate, options.settingsPath);
  if (!existsSync(resolvedProfile)) {
    throw new Error(`--apply refused: profile file not found: ${resolvedProfile}`);
  }

  const runId = runIdNow();
  const backupDir = join(options.backupDir, `cutover-${runId}`);
  mkdirSync(backupDir, { recursive: true });
  if (settingsExists) {
    copyFileSync(options.settingsPath, join(backupDir, "settings.json"));
  }
  if (pointerExists) {
    copyFileSync(options.pointerPath, join(backupDir, "pointer.json"));
  }
  const manifest = {
    runId,
    createdAt: new Date().toISOString(),
    settingsPath: options.settingsPath,
    pointerPath: options.pointerPath,
    suiteRoot: options.suiteRoot,
    hadSettings: settingsExists,
    hadPointer: pointerExists,
    settingsSha256: settingsExists ? sha256(settingsBytes) : undefined,
    pointerSha256: pointerExists ? sha256(pointerBytes) : undefined,
    settingsBackup: settingsExists ? join(backupDir, "settings.json") : undefined,
    pointerBackup: pointerExists ? join(backupDir, "pointer.json") : undefined,
    profilePath: resolvedProfile,
  };
  const manifestPath = join(backupDir, "manifest.json");
  atomicWriteJson(manifestPath, manifest);

  const nextSettings = planSettings(settings, options.suiteRoot);
  atomicWriteJson(options.settingsPath, nextSettings);
  atomicWriteJson(options.pointerPath, {
    profilePath: resolvedProfile.split("\\").join("/"),
    updatedAt: new Date().toISOString(),
    backup: {
      runId,
      manifestPath,
      settingsBackup: manifest.settingsBackup,
    },
  });

  console.log(`[cutover] mode=apply runId=${runId}`);
  console.log(`  settings updated: ${options.settingsPath}`);
  console.log(`  pointer updated: ${options.pointerPath}`);
  console.log(`  backup manifest: ${manifestPath}`);
  console.log(`  profile: ${resolvedProfile}`);
  return manifest;
}

function doRollback(options) {
  const manifestPath = resolveBackupManifest(options);
  if (!manifestPath || !existsSync(manifestPath)) {
    throw new Error("--rollback refused: no backup manifest found (use --backup=<manifest-or-dir>)");
  }
  const manifest = readJsonSafe(manifestPath, undefined);
  if (!manifest || (manifest.hadSettings !== false && typeof manifest.settingsBackup !== "string")) {
    throw new Error(`invalid backup manifest: ${manifestPath}`);
  }
  const settingsPath = options.settingsPath === SETTINGS_DEFAULT ? manifest.settingsPath : options.settingsPath;
  const pointerPath = options.pointerPath === POINTER_DEFAULT ? manifest.pointerPath : options.pointerPath;
  if (manifest.hadSettings === false && !manifest.settingsBackup) {
    rmSync(settingsPath, { force: true });
  } else {
    if (!manifest.settingsBackup || !existsSync(manifest.settingsBackup)) {
      throw new Error(`missing settings backup: ${manifest.settingsBackup ?? "(none)"}`);
    }
    const restoredBytes = readFileSync(manifest.settingsBackup);
    if (manifest.settingsSha256 && sha256(restoredBytes) !== manifest.settingsSha256) {
      throw new Error(`settings backup checksum mismatch: ${manifest.settingsBackup}`);
    }
    atomicWriteBytes(settingsPath, restoredBytes);
  }

  if (manifest.hadPointer) {
    if (!manifest.pointerBackup || !existsSync(manifest.pointerBackup)) {
      throw new Error(
        `--rollback refused: manifest records an existing pointer but backup is missing: ${manifest.pointerBackup ?? "(none)"}`,
      );
    }
    const pointerBytes = readFileSync(manifest.pointerBackup);
    if (manifest.pointerSha256 && sha256(pointerBytes) !== manifest.pointerSha256) {
      throw new Error(`pointer backup checksum mismatch: ${manifest.pointerBackup}`);
    }
    atomicWriteBytes(pointerPath, pointerBytes);
  } else if (existsSync(pointerPath)) {
    rmSync(pointerPath, { force: true });
  }

  console.log(`[cutover] mode=rollback runId=${manifest.runId}`);
  console.log(`  restored settings: ${settingsPath} (${manifest.hadSettings === false ? "removed" : `${readFileSync(settingsPath).length} bytes`})`);
  console.log(`  pointer: ${manifest.hadPointer ? "restored" : "removed"} ${pointerPath}`);
  return manifest;
}

export function runCutover(argv = []) {
  const options = parseArgs(argv);
  if (options.mode === "apply") return doApply(options);
  if (options.mode === "rollback") return doRollback(options);
  return doDryRun(options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCutover(process.argv.slice(2));
}
