import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { en, type Messages } from "./en.ts";
import { zh } from "./zh.ts";

export type { Messages } from "./en.ts";
export type Locale = "en" | "zh";

const DICTIONARIES: Record<Locale, Messages> = { en, zh };

function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "zh";
}

/**
 * Resolve the build-time locale from `../locale.json` (written next to the
 * compiled entry by the build script), falling back to PI_SUITE_LOCALE and
 * finally to English.
 */
export function getBuildLocale(): Locale {
  try {
    const localeFile = join(dirname(fileURLToPath(import.meta.url)), "..", "locale.json");
    if (existsSync(localeFile)) {
      const raw = JSON.parse(readFileSync(localeFile, "utf8")) as unknown;
      const candidate =
        typeof raw === "string"
          ? raw
          : raw && typeof raw === "object" && "locale" in raw
            ? (raw as { locale?: unknown }).locale
            : undefined;
      if (isLocale(candidate)) return candidate;
    }
  } catch {
    // Missing or malformed locale.json falls through to env / default.
  }
  if (isLocale(process.env.PI_SUITE_LOCALE)) return process.env.PI_SUITE_LOCALE;
  return "en";
}

export function getMessages(localeOverride?: Locale): Messages {
  const locale = localeOverride ?? getBuildLocale();
  return DICTIONARIES[isLocale(locale) ? locale : "en"];
}
