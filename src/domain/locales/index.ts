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

import { isLocale } from "@enviria/contracts/locale";
import type { Locale, Messages } from "./types";
import { LOCALE_NATIVE_NAMES } from "./native-names";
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
export { LOCALE_NATIVE_NAMES } from "./native-names";

const translations: Record<Locale, Messages> = { en, it, de, fr, es, pt, ja, nl, sv, zh };

/**
 * The "answer in the reader's language" instruction, resolved for a locale.
 *
 * Every auxiliary naming call (pipeline title, /util/title, follow-ups, starters)
 * appends this same sentence, so it is built here once rather than each caller
 * repeating the respondInLanguage placeholder substitution.
 */
export function languageInstruction(locale: Locale): string {
  return getMessages(locale).chat.respondInLanguage.replace(
    "{language}",
    LOCALE_NATIVE_NAMES[locale] ?? LOCALE_NATIVE_NAMES.en,
  );
}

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

  return resolve(translations[locale] ?? translations.en) ?? resolve(translations.en) ?? key;
}

/** Return the full Messages object for a locale (falls back to English). */
export function getMessages(locale: Locale): Messages {
  return translations[locale] ?? translations.en;
}

/**
 * Detect locale from an Accept-Language header value.
 *
 * The header is a ranked list: `en-US,it;q=0.8` is an English reader who also
 * accepts Italian, not an Italian one. Walking a fixed priority order and
 * returning the first code found anywhere in the string got that backwards, so
 * the ranges are parsed, sorted by quality, and matched against the locales we
 * ship — whole tag first, then its primary subtag.
 *
 * Defaults to "en" when the header is absent or offers nothing we can serve.
 */
export function detectLocale(acceptLanguage?: string): Locale {
  if (!acceptLanguage) return "en";

  const ranges = acceptLanguage
    .split(",")
    .map((part, order) => {
      const [tag = "", ...parameters] = part.trim().toLowerCase().split(";");
      const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
      const parsed = quality ? Number.parseFloat(quality.trim().slice(2)) : 1;
      return {
        tag: tag.trim(),
        // An unparseable quality is treated as the default rather than dropping
        // a language the client did ask for.
        quality: Number.isFinite(parsed) ? parsed : 1,
        order,
      };
    })
    .filter((range) => range.tag.length > 0 && range.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.order - b.order);

  for (const { tag } of ranges) {
    if (isLocale(tag)) return tag;
    const primary = tag.split("-")[0];
    if (isLocale(primary)) return primary;
  }
  return "en";
}
