import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "./en.ts";
import { zh } from "./zh.ts";
import type { BuildLocale, SelfCompactionMessages } from "./types.ts";

export type { BuildLocale, SelfCompactionMessages } from "./types.ts";
export { en } from "./en.ts";
export { zh } from "./zh.ts";

function isBuildLocale(value: unknown): value is BuildLocale {
  return value === "en" || value === "zh";
}

/**
 * Resolve the build locale from `../locale.json` (written by build-dev.mjs),
 * falling back to `process.env.PI_SUITE_LOCALE` and finally `"en"`.
 * Zero cross-package dependencies.
 */
export function getBuildLocale(): BuildLocale {
  const localePath = join(dirname(fileURLToPath(import.meta.url)), "..", "locale.json");
  if (existsSync(localePath)) {
    try {
      const parsed = JSON.parse(readFileSync(localePath, "utf8")) as { locale?: unknown };
      if (isBuildLocale(parsed.locale)) return parsed.locale;
    } catch {
      // Ignore malformed locale.json and fall back to env/default.
    }
  }
  const envLocale = process.env.PI_SUITE_LOCALE;
  return isBuildLocale(envLocale) ? envLocale : "en";
}

/** Return the message bundle for the build locale or an explicit override. */
export function getMessages(localeOverride?: BuildLocale): SelfCompactionMessages {
  const locale = localeOverride ?? getBuildLocale();
  return locale === "zh" ? zh : en;
}
