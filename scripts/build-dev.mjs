import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { META_NAME, PACKAGES, PACKAGES_DIR, gitHead, listFiles, readJson, selectPackagesFromArgv } from "./lib.mjs";
import { runTsconfig } from "./typecheck.mjs";

const STATIC_DIRS = ["schemas", "prompts", "examples"];
const STATIC_ROOT_JSON = new Set(["policy.config.json"]);
const IGNORED_ROOT_JSON = new Set(["package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json", META_NAME]);
const IGNORED_ROOT_MD = new Set(["README.md", "CHANGELOG.md"]);

function copyStaticAssets(pkgDir, distDev) {
  const copied = [];
  const copyOne = (srcPath, relPath) => {
    const target = join(distDev, relPath);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(srcPath, target);
    copied.push(relPath.split("\\").join("/"));
  };

  for (const dirName of STATIC_DIRS) {
    const srcDir = join(pkgDir, dirName);
    if (!existsSync(srcDir)) continue;
    const files = listFiles(srcDir);
    for (const rel of files) {
      copyOne(join(srcDir, rel), join(dirName, rel));
    }
  }

  for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const isStaticJson =
      name.endsWith(".json") && (STATIC_ROOT_JSON.has(name) || !IGNORED_ROOT_JSON.has(name));
    const isRoleTemplate = name.endsWith(".md") && !IGNORED_ROOT_MD.has(name);
    if (isStaticJson || isRoleTemplate) {
      copyOne(join(pkgDir, name), name);
    }
  }
  return copied.sort();
}

function buildPackage(pkg) {
  const pkgDir = join(PACKAGES_DIR, pkg);
  const distDev = join(pkgDir, "dist-dev");
  console.log(`[build:dev] ${pkg}`);
  rmSync(distDev, { recursive: true, force: true });
  mkdirSync(distDev, { recursive: true });

  runTsconfig(pkg, "tsconfig.build.json");
  const staticAssets = copyStaticAssets(pkgDir, distDev);
  if (staticAssets.length > 0) {
    console.log(`[build:dev] ${pkg} static assets: ${staticAssets.join(", ")}`);
  }

  const files = listFiles(distDev).filter((f) => f !== META_NAME);
  const meta = {
    package: readJson(join(pkgDir, "package.json")).name,
    directory: pkg,
    stage: "dist-dev",
    gitHead: gitHead(),
    builtAt: new Date().toISOString(),
    files,
  };
  writeFileSync(join(distDev, META_NAME), JSON.stringify(meta, null, 2) + "\n");
}

for (const pkg of selectPackagesFromArgv()) {
  buildPackage(pkg);
}
console.log("[build:dev] selected packages OK");
