/**
 * The follow-up markers of every locale the product ships.
 *
 * A `Record<Locale, …>` on purpose: adding a language to
 * `@enviria/contracts/locale` is a compile error here until its markers exist,
 * which is the same guarantee the backend's `translations` map gives for
 * reader-facing strings. The two are kept apart because these are patterns for
 * recognising a question, not text anyone reads.
 */

import type { Locale } from "@enviria/contracts/locale";
import type { FollowUpVocabulary } from "../follow-up";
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

const vocabularies: Record<Locale, FollowUpVocabulary> = {
  en,
  it,
  de,
  fr,
  es,
  pt,
  ja,
  nl,
  sv,
  zh,
};

export function vocabularyFor(locale: Locale): FollowUpVocabulary {
  return vocabularies[locale];
}
