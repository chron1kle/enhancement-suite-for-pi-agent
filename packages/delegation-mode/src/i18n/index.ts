/**
 * Package-local i18n resolver for pi-delegation-mode-extension (zero cross-package imports).
 *
 * Precedence for `getBuildLocale()`:
 *   1. `../locale.json` next to compiled module (written by build scripts)
 *   2. `process.env.PI_SUITE_LOCALE` (only `"en"` | `"zh"`)
 *   3. `"en"` default
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enMessages } from "./en.ts";
import { zhMessages, type DelegationMessages } from "./zh.ts";

export type SupportedLocale = "en" | "zh";
export type { DelegationMessages };

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD_LOCALE_PATH = join(HERE, "..", "locale.json");

function normalizeLocale(value: unknown): SupportedLocale | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "en" || trimmed === "zh") return trimmed;
  return undefined;
}

export function getBuildLocale(): SupportedLocale {
  try {
    if (existsSync(BUILD_LOCALE_PATH)) {
      const raw = JSON.parse(readFileSync(BUILD_LOCALE_PATH, "utf8")) as { locale?: unknown };
      const parsed = normalizeLocale(raw?.locale);
      if (parsed) return parsed;
    }
  } catch {
    // Ignore corrupt or unreadable locale.json and fall through to env/default.
  }
  const envLocale = normalizeLocale(process.env.PI_SUITE_LOCALE);
  if (envLocale) return envLocale;
  return "en";
}

export function getMessages(localeOverride?: SupportedLocale): DelegationMessages {
  const locale = normalizeLocale(localeOverride) ?? getBuildLocale();
  return locale === "zh" ? zhMessages : enMessages;
}
