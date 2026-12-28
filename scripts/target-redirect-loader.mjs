import { existsSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TARGET = process.env.PI_SUITE_BUILD_TARGET;
if (TARGET !== "dist-dev" && TARGET !== "dist") {
  throw new Error(
    `target-redirect-loader requires PI_SUITE_BUILD_TARGET=dist-dev|dist (got ${String(TARGET)})`,
  );
}

const PKG_SRC_RE = /[/\\]packages[/\\]([^/\\]+)[/\\]src[/\\](.+?)\.(?:ts|mts|cts|js|mjs|cjs)$/;
const PACKAGES_ROOT_MARKER = /[/\\]packages[/\\][^/\\]+[/\\]src[/\\]/;

function toPosix(p) {
  return p.split("\\").join("/");
}

/**
 * ESM resolve hook registered *after* tsx via `module.register()`.
 * Node invokes loader resolve hooks in LIFO order, so this hook sees the
 * original `../src/*.ts` specifier before tsx can resolve the source file.
 */
export async function resolve(specifier, context, nextResolve) {
  const parentURL = context?.parentURL;
  if (parentURL && parentURL.startsWith("file:")) {
    let absolute;
    try {
      if (specifier.startsWith("file:")) {
        absolute = fileURLToPath(specifier);
      } else if (specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:[\\/]/.test(specifier)) {
        absolute = fileURLToPath(new URL(specifier, parentURL));
      }
    } catch {
      absolute = undefined;
    }

    if (absolute) {
      const normalized = toPosix(resolvePath(absolute));
      const match = PKG_SRC_RE.exec(normalized);
      if (match && PACKAGES_ROOT_MARKER.test(normalized)) {
        const pkg = match[1];
        const rel = match[2];
        const prefix = normalized.slice(0, normalized.indexOf(`/packages/${pkg}/src/`));
        const targetPath = resolvePath(prefix, "packages", pkg, TARGET, `${rel}.js`);
        if (!existsSync(targetPath)) {
          throw new Error(
            `[target-redirect] missing compiled artifact for ${pkg}: expected ${toPosix(targetPath)} ` +
              `(PI_SUITE_BUILD_TARGET=${TARGET}); refusing to fall back to src/*.ts`,
          );
        }
        return { url: pathToFileURL(targetPath).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
