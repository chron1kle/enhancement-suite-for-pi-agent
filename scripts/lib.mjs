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
