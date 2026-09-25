/**
 * The context a web search hands the model.
 *
 * The model mirrors the language of its context: an English context in an
 * Italian turn comes back as an English answer, which is what a reader of the
 * Italian interface saw — a web answer in English, about the wrong thing.
 *
 * These cases pin three things: the context is written in the reader's
 * language, it says which language the answer must be in, and every locale
 * the app serves resolves it.
 */
import { describe, expect, it } from "bun:test";
import {
  buildWebSearchContext,
  type WebSearchResult,
} from "../../src/infrastructure/web-search/searxng-service";
import { getMessages, type Locale } from "../../src/domain/locales";
import { languageName } from "../../src/domain/locales/language-names";

const LOCALES: Locale[] = ["en", "it", "de", "fr", "es", "pt", "nl", "sv", "ja", "zh"];

const RESULTS: WebSearchResult[] = [
  {
    title: "Arcanode",
    url: "https://arcanode.io",
    snippet: "Arcanode builds agentic systems.",
    engine: "google",
    publishedDate: "2026-01-02",
  },
];

/** The context of a turn that ran a web search in one locale. */
function context(locale: Locale, results: WebSearchResult[] = RESULTS): string {
  return buildWebSearchContext(results, {
    query: "arcanode attività",
    locale,
    messages: getMessages(locale),
  });
}

describe("the web context", () => {
  it("is written in the reader's language", () => {
    const italian = context("it");

    expect(italian).toContain("RICERCA SUL WEB");
    expect(italian).not.toContain("WEB SEARCH RESULTS");
  });

  it("names the query the pages came back for", () => {
    expect(context("it")).toContain("arcanode attività");
  });

  it("carries the pages themselves", () => {
    const text = context("it");

    expect(text).toContain("[WEB RESULT #1]");
    expect(text).toContain("https://arcanode.io");
    expect(text).toContain("Arcanode builds agentic systems.");
  });

  it("tells the model which language to answer in", () => {
    const italian = context("it");
    const japanese = context("ja");

    expect(italian).toContain("Scrivi la risposta in Italian");
    expect(japanese).toContain("回答はJapaneseで書いてください");
  });

  it("says the answer's language even when the pages came back empty", () => {
    const text = buildWebSearchContext([], {
      query: "arcanode attività",
      error: "SearXNG timed out after 12s",
      locale: "it",
      messages: getMessages("it"),
    });

    expect(text).toContain("Nessun risultato restituito");
    expect(text).toContain("SearXNG timed out after 12s");
    expect(text).toContain("Scrivi la risposta in Italian");
  });

  it("tells the model not to invent anything when the pages came back empty", () => {
    const text = buildWebSearchContext([], {
      query: "arcanode attività",
      locale: "it",
      messages: getMessages("it"),
    });

    expect(text).toContain("NON inventare fonti");
  });
});

describe("the web context in every locale", () => {
  it("resolves to a non-empty context that names the answer's language", () => {
    for (const locale of LOCALES) {
      const text = context(locale);

      expect(text.length).toBeGreaterThan(0);
      expect(text).toContain(languageName(locale));
      expect(text).toContain("arcanode attività");
    }
  });

  it("has every string it needs, in every locale", () => {
    for (const locale of LOCALES) {
      const web = getMessages(locale).web;

      expect(web.heading.length).toBeGreaterThan(0);
      expect(web.retrievedFor.length).toBeGreaterThan(0);
      expect(web.noResults.length).toBeGreaterThan(0);
      expect(web.instructionsHeading.length).toBeGreaterThan(0);
      expect(web.instructions.length).toBeGreaterThan(0);
      expect(web.emptyInstructions.length).toBeGreaterThan(0);
      expect(web.answerIn.length).toBeGreaterThan(0);
      // The placeholders are filled by the builder, so they must be there.
      expect(web.retrievedFor).toContain("{query}");
      expect(web.answerIn).toContain("{language}");
    }
  });
});
