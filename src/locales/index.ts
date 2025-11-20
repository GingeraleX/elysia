/**
 * Backend locale helpers.
 *
 * Structure:
 *   src/locales/
 *     types.ts   — shared Messages interface + Locale type
 *     en.ts      — English translations
 *     it.ts      — Italian translations
 *     de.ts      — German translations
 *     fr.ts      — French translations
 *     es.ts      — Spanish translations
 *     pt.ts      — Portuguese translations
 *     ja.ts      — Japanese translations
 *     nl.ts      — Dutch translations
 *     sv.ts      — Swedish translations
 *     zh.ts      — Simplified Chinese translations
 *     index.ts   — getMessage / getMessages / detectLocale (this file)
 *
 * To add a new language: create <lang>.ts, add it to the Locale union in
 * types.ts, and register it in the `translations` map below.
 */

import type { Locale, Messages } from "./types";
import en from "./en";
import it from "./it";
import de from "./de";
import fr from "./fr";
import es from "./es";
import pt from "./pt";
import ja from "./ja";
import nl from "./nl";
import sv from "./sv";
import zh from "./zh";

export type { Locale, Messages };

const translations: Record<Locale, Messages> = { en, it, de, fr, es, pt, ja, nl, sv, zh };

/**
 * Get a single translated string by dot-notation key.
 * Falls back to English when the key is missing in the requested locale.
 */
export function getMessage(locale: Locale, key: string): string {
  const parts = key.split(".");

  const resolve = (obj: Messages): string | undefined => {
    let current: unknown = obj;
    for (const part of parts) {
      if (typeof current !== "object" || current === null) return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return typeof current === "string" ? current : undefined;
  };

  return (
    resolve(translations[locale] ?? translations.en) ??
    resolve(translations.en) ??
    key
  );
}

/** Return the full Messages object for a locale (falls back to English). */
export function getMessages(locale: Locale): Messages {
  return translations[locale] ?? translations.en;
}

/**
 * Detect locale from an Accept-Language header value.
 * Defaults to "en" when the header is absent or unrecognised.
 */
export function detectLocale(acceptLanguage?: string): Locale {
  if (!acceptLanguage) return "en";
  const lower = acceptLanguage.toLowerCase();
  if (lower.includes("de")) return "de";
  if (lower.includes("fr")) return "fr";
  if (lower.includes("es")) return "es";
  if (lower.includes("pt")) return "pt";
  if (lower.includes("ja")) return "ja";
  if (lower.includes("nl")) return "nl";
  if (lower.includes("sv")) return "sv";
  if (lower.includes("zh")) return "zh";
  if (lower.includes("it")) return "it";
  return "en";
}

