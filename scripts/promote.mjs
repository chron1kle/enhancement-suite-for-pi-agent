import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { META_NAME, PACKAGES_DIR, assertUniformMetaLocales, listFiles, readJson, selectPackagesFromArgv } from "./lib.mjs";

let seq = 0;

function atomicWrite(srcPath, targetPath) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${++seq}`;
  try {
    writeFileSync(tmpPath, readFileSync(srcPath));
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    throw err;
  }
}

function removeEmptyDirs(dir, root) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirs(join(dir, entry.name), root);
    }
  }
  if (dir !== root && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true, force: true });
  }
}

function cleanStale(dist, keepSet) {
  const current = listFiles(dist);
  let removed = 0;
  for (const rel of current) {
    if (keepSet.has(rel)) continue;
    const target = join(dist, rel);
    rmSync(target, { force: true });
    removed++;
  }
  removeEmptyDirs(dist, dist);
  return removed;
}

function promotePackage(pkg, expectedLocale) {
  const pkgDir = join(PACKAGES_DIR, pkg);
  const distDev = join(pkgDir, "dist-dev");
  const dist = join(pkgDir, "dist");
  const metaPath = join(distDev, META_NAME);
  if (!existsSync(metaPath)) {
    throw new Error(`cannot promote ${pkg}: missing ${metaPath}; run npm run build:dev first`);
  }
  const meta = readJson(metaPath);
  if (meta.stage !== "dist-dev") {
    throw new Error(`cannot promote ${pkg}: unexpected stage ${meta.stage}`);
  }
  if (meta.locale !== expectedLocale) {
    throw new Error(
      `cannot promote ${pkg}: locale ${JSON.stringify(meta.locale)} does not match promotion locale ${JSON.stringify(expectedLocale)}`,
    );
  }

  console.log(`[promote] ${pkg} (locale=${expectedLocale})`);
  mkdirSync(dist, { recursive: true });
  const devFiles = listFiles(distDev).filter((f) => f !== META_NAME);
  const keepSet = new Set([...devFiles, META_NAME]);

  for (const rel of devFiles) {
    const relOs = rel.split("/").join(sep);
    atomicWrite(join(distDev, relOs), join(dist, relOs));
  }

  const promotedMeta = {
    ...meta,
    stage: "dist",
    promotedAt: new Date().toISOString(),
    files: devFiles,
  };
  const promotedMetaPath = join(dist, META_NAME);
  const tmpMeta = `${promotedMetaPath}.tmp.${process.pid}.${++seq}`;
  try {
    writeFileSync(tmpMeta, JSON.stringify(promotedMeta, null, 2) + "\n");
    renameSync(tmpMeta, promotedMetaPath);
  } catch (err) {
    if (existsSync(tmpMeta)) rmSync(tmpMeta, { force: true });
    throw err;
  }
  // Keep dist-dev metadata describing its own stage while recording promotion time.
  writeFileSync(metaPath, JSON.stringify({ ...meta, promotedAt: promotedMeta.promotedAt }, null, 2) + "\n");

  const removed = cleanStale(dist, keepSet);
  if (removed > 0) {
    console.log(`[promote] ${pkg} removed ${removed} stale file(s)`);
  }
}

const selected = selectPackagesFromArgv();
const locale = assertUniformMetaLocales(
  selected.map((pkg) => [pkg, join(PACKAGES_DIR, pkg, "dist-dev", META_NAME)]),
  "promotion",
);
for (const pkg of selected) {
  promotePackage(pkg, locale);
}
console.log(`[promote] selected packages OK (locale=${locale})`);
