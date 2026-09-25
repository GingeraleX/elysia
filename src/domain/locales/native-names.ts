import type { Locale } from "./types";

/**
 * Native language names for the "Respond in <Language>" LLM instruction.
 * Models follow the endonym (e.g. "Italiano") more reliably than the
 * English exonym for non-English targets. Shared by the util routes and the
 * chat pipeline so every naming/answer call asks for the language the same way.
 */
export const LOCALE_NATIVE_NAMES: Record<Locale, string> = {
  en: "English",
  it: "Italiano",
  de: "Deutsch",
  fr: "français",
  es: "español",
  pt: "português",
  ja: "日本語",
  nl: "Nederlands",
  sv: "svenska",
  zh: "中文",
};
