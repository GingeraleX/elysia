/**
 * The name of each language, in English.
 *
 * The name is what a prompt says when it tells the model which language to
 * answer in: "Respond in Italian" is an instruction every model understands,
 * whatever the reader's own language is.
 *
 * Every locale the app serves is named here. A locale that is missing falls
 * back to English, and a turn in that locale is answered in English — which is
 * how a Japanese reader was told to answer in English until the name was
 * added.
 */

export const LANGUAGE_NAMES: Record<string, string> = {
  en: "English",
  it: "Italian",
  de: "German",
  fr: "French",
  es: "Spanish",
  pt: "Portuguese",
  ja: "Japanese",
  nl: "Dutch",
  sv: "Swedish",
  zh: "Chinese",
};

/**
 * The name of the language a locale reads in.
 *
 * A locale the app does not serve has no name here, and the reader is
 * assumed to read English.
 */
export function languageName(locale: string | undefined): string {
  if (!locale) return LANGUAGE_NAMES.en ?? "English";
  return LANGUAGE_NAMES[locale] ?? LANGUAGE_NAMES.en ?? "English";
}
