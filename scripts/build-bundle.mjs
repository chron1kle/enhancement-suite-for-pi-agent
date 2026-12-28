import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { META_NAME, PACKAGES_DIR, ROOT, assertUniformMetaLocales, readJson } from "./lib.mjs";

const BUNDLE_DIR = join(ROOT, "bundle");
const BUNDLE_ORDER = [
  "intersession-bridge",
  "delegation-mode",
  "enhanced-tree",
  "branch-memory",
  "self-compaction",
];

const EXCLUDED_DIR_NAMES = new Set(["state", "sessions", "logs"]);
const EXCLUDED_FILE_NAMES = new Set([META_NAME, "runtime-state.json"]);

const STATIC_DAEMON_ASSETS = [
  "meta-memory/cases.json",
  "meta-memory/core-axioms.json",
  "meta-memory/DAEMON-PLAYBOOK.md",
];

function shouldExcludeEntry(name, isDirectory) {
  if (isDirectory) return EXCLUDED_DIR_NAMES.has(name);
  if (EXCLUDED_FILE_NAMES.has(name)) return true;
  if (name.endsWith(".jsonl")) return true;
  return false;
}

function copyDirFiltered(srcDir, dstDir) {
  if (!existsSync(srcDir)) {
    throw new Error(`missing source directory: ${srcDir}`);
  }
  mkdirSync(dstDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  let count = 0;
  for (const entry of entries) {
    if (shouldExcludeEntry(entry.name, entry.isDirectory())) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      count += copyDirFiltered(srcPath, dstPath);
    } else if (entry.isFile()) {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
      count++;
    }
  }
  return count;
}

function copyDaemonStaticAssets(srcDaemonRoot, dstDaemonRoot) {
  let count = 0;
  for (const rel of STATIC_DAEMON_ASSETS) {
    const srcPath = join(srcDaemonRoot, rel);
    if (!existsSync(srcPath)) {
      throw new Error(`missing required static daemon asset: ${srcPath}`);
    }
    const dstPath = join(dstDaemonRoot, rel);
    mkdirSync(dirname(dstPath), { recursive: true });
    copyFileSync(srcPath, dstPath);
    count++;
  }
  return count;
}

function buildBundleManifest(rootPkg, locale) {
  const peerDependencies = {};
  for (const key of Object.keys(rootPkg.peerDependencies ?? {}).sort()) {
    peerDependencies[key] = "*";
  }
  return {
    name: "enhancement-suite-for-pi-agent",
    version: rootPkg.version,
    description:
      "An extensions package for Pi Agent, enhancing its multi-agents coordination capability, including delegation, branch-scoped memory, self-compaction, segmented compaction tree, and daemon resilience.",
    type: "module",
    private: true,
    license: "MIT",
    author: "chron1kle",
    repository: {
      type: "git",
      url: "https://github.com/chron1kle/enhancement-suite-for-pi-agent.git",
    },
    homepage: "https://github.com/chron1kle/enhancement-suite-for-pi-agent#readme",
    keywords: [
      "pi-package",
      "pi-agent",
      "delegation-mode",
      "multi-agent",
      "orchestration",
    ],
    peerDependencies,
    piSuiteLocale: locale,
    pi: {
      extensions: BUNDLE_ORDER.map((pkg) => `./${pkg}/dist/index.js`),
    },
  };
}

function main() {
  const rootPkg = readJson(join(ROOT, "package.json"));
  const rootLicense = join(ROOT, "LICENSE");
  if (!existsSync(rootLicense)) {
    throw new Error(`missing root LICENSE: ${rootLicense}`);
  }

  const locale = assertUniformMetaLocales(
    BUNDLE_ORDER.map((pkg) => [pkg, join(PACKAGES_DIR, pkg, "dist", META_NAME)]),
    "bundle",
  );

  for (const pkg of BUNDLE_ORDER) {
    const entry = join(PACKAGES_DIR, pkg, "dist", "index.js");
    if (!existsSync(entry)) {
      throw new Error(
        `missing ${entry}; run npm run build:dev && npm run promote first`,
      );
    }
  }

  // Always rebuild bundle/ from scratch without touching packages/*/dist/.
  rmSync(BUNDLE_DIR, { recursive: true, force: true });
  mkdirSync(BUNDLE_DIR, { recursive: true });

  let totalFiles = 0;
  for (const pkg of BUNDLE_ORDER) {
    const srcDist = join(PACKAGES_DIR, pkg, "dist");
    const dstDist = join(BUNDLE_DIR, pkg, "dist");
    const copied = copyDirFiltered(srcDist, dstDist);
    console.log(`[build:bundle] ${pkg}: copied ${copied} file(s)`);
    totalFiles += copied;
  }

  const localizedDaemonRoot = join(
    PACKAGES_DIR,
    "delegation-mode",
    "locales",
    locale,
    "daemon",
  );
  const defaultDaemonRoot = join(PACKAGES_DIR, "delegation-mode", "daemon");
  const daemonSource = existsSync(localizedDaemonRoot)
    ? localizedDaemonRoot
    : defaultDaemonRoot;
  const daemonCopied = copyDaemonStaticAssets(
    daemonSource,
    join(BUNDLE_DIR, "delegation-mode", "dist", "daemon"),
  );
  console.log(
    `[build:bundle] delegation-mode/dist/daemon: copied ${daemonCopied} static asset(s) from ${daemonSource}`,
  );
  totalFiles += daemonCopied;

  copyFileSync(rootLicense, join(BUNDLE_DIR, "LICENSE"));
  totalFiles++;

  const manifest = buildBundleManifest(rootPkg, locale);
  writeFileSync(
    join(BUNDLE_DIR, "package.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  totalFiles++;

  console.log(`[build:bundle] bundle/ ready (${totalFiles} total files, locale=${locale})`);
}

main();
