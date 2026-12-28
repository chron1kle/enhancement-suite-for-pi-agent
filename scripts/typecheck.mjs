import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PACKAGES, ROOT, selectPackagesFromArgv } from "./lib.mjs";
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");
export { PACKAGES };

export function runTsconfig(pkg, configName, extraArgs = []) {
  const project = join(ROOT, "packages", pkg, configName);
  if (!existsSync(project)) {
    throw new Error(`missing tsconfig for ${pkg}: ${project}`);
  }
  const args = [TSC, "--project", project, ...extraArgs];
  const result = spawnSync(process.execPath, args, {
    cwd: join(ROOT, "packages", pkg),
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tsc failed for ${pkg} (${configName}) with exit code ${result.status}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const pkg of selectPackagesFromArgv()) {
    console.log(`[typecheck] ${pkg}`);
    runTsconfig(pkg, "tsconfig.json", ["--noEmit"]);
  }
  console.log("[typecheck] selected packages OK");
}
