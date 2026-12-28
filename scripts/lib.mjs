import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGES_DIR = join(ROOT, "packages");
export const PACKAGES = [
  "intersession-bridge",
  "self-compaction",
  "enhanced-tree",
  "branch-memory",
  "delegation-mode",
];
export const META_NAME = ".build-meta.json";
export const LOCALE_FILE_NAME = "locale.json";
export const SUPPORTED_LOCALES = ["en", "zh"];
export const DEFAULT_LOCALE = "en";

/** Resolve locale: --locale=<val> (CLI) > PI_SUITE_LOCALE (env) > "en". Fail-closed on any other value. */
export function resolveLocale(argv = process.argv.slice(2), env = process.env) {
  let cliLocale;
  for (const arg of argv) {
    if (arg.startsWith("--locale=")) {
      cliLocale = arg.slice("--locale=".length);
    }
  }
  const raw = cliLocale !== undefined ? cliLocale : env.PI_SUITE_LOCALE;
  const locale = raw === undefined ? DEFAULT_LOCALE : raw;
  if (!SUPPORTED_LOCALES.includes(locale)) {
    throw new Error(
      `invalid locale ${JSON.stringify(String(locale))}; expected one of ${SUPPORTED_LOCALES.join("|")} ` +
        `(via --locale=<val> or PI_SUITE_LOCALE)`,
    );
  }
  return locale;
}

/** Read and validate the `locale` field of a build meta file; fail-closed on missing/invalid values. */
export function readMetaLocale(metaPath, label = metaPath) {
  if (!existsSync(metaPath)) {
    throw new Error(`missing build metadata ${label}: ${metaPath}`);
  }
  let meta;
  try {
    meta = readJson(metaPath);
  } catch (err) {
    throw new Error(`invalid JSON in build metadata ${label}: ${metaPath} (${err.message})`);
  }
  const locale = meta?.locale;
  if (!SUPPORTED_LOCALES.includes(locale)) {
    throw new Error(
      `invalid or missing locale in ${label} (${metaPath}): ${JSON.stringify(locale)}; ` +
        `expected one of ${SUPPORTED_LOCALES.join("|")}`,
    );
  }
  return locale;
}

/** Assert that every provided [label, metaPath] pair has the same valid locale; return that locale. */
export function assertUniformMetaLocales(entries, contextLabel) {
  let expected;
  const observed = [];
  for (const [label, metaPath] of entries) {
    const locale = readMetaLocale(metaPath, label);
    observed.push(`${label}=${locale}`);
    if (expected === undefined) expected = locale;
    else if (locale !== expected) {
      throw new Error(
        `locale mismatch detected for ${contextLabel}: ${observed.join(", ")}; ` +
          `refusing mixed-locale promotion/bundle (rebuild all packages with the same --locale)`,
      );
    }
  }
  if (expected === undefined) {
    throw new Error(`no build metadata entries supplied for ${contextLabel}`);
  }
  return expected;
}

/** Return sorted relative POSIX paths of all regular files under `dir`. */
export function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      out.push(relative(base, full).split(sep).join("/"));
    }
  }
  return out.sort();
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function selectPackagesFromArgv(argv = process.argv.slice(2)) {
  const filters = [];
  for (const arg of argv) {
    if (arg.startsWith("--package=")) {
      filters.push(arg.slice("--package=".length));
    }
  }
  if (filters.length === 0) return PACKAGES;
  const selected = PACKAGES.filter((pkg) => {
    const name = readJson(join(PACKAGES_DIR, pkg, "package.json")).name;
    return filters.includes(pkg) || filters.includes(name);
  });
  if (selected.length === 0) {
    throw new Error(`no packages matched --package=${filters.join(",")}`);
  }
  return selected;
}

export function gitHead() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}
