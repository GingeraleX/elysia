import { describe, expect, it } from "bun:test";
import type { Locale } from "@enviria/contracts/locale";
import { detectLocale } from "../../src/domain/locales";

/**
 * Accept-Language is a ranked list, not a bag of substrings.
 *
 * The previous implementation walked a fixed priority order and returned the
 * first code it could find anywhere in the header, so `"en-US,it;q=0.8"` — an
 * English reader who also accepts Italian — was served Italian. Every case
 * below is a header a browser actually sends.
 */
describe("detectLocale", () => {
  describe("quality values decide, not position in a hardcoded list", () => {
    it("serves the first choice when a lower-ranked one is also present", () => {
      expect(detectLocale("en-US,it;q=0.8")).toBe("en");
    });

    it("serves English ahead of a German fallback", () => {
      expect(detectLocale("en-US,de;q=0.9")).toBe("en");
    });

    it("serves the higher-quality tag even when it comes second", () => {
      expect(detectLocale("en;q=0.2,it;q=0.9")).toBe("it");
    });

    it("treats an unqualified tag as quality 1", () => {
      expect(detectLocale("it,en;q=0.9")).toBe("it");
    });

    it("breaks a tie by the order the client sent", () => {
      expect(detectLocale("en,it")).toBe("en");
      expect(detectLocale("it,en")).toBe("it");
    });
  });

  describe("regional tags resolve to the language we ship", () => {
    const headers: ReadonlyArray<readonly [string, Locale]> = [
      ["it-IT,it;q=0.9,en;q=0.8", "it"],
      ["de-DE,de;q=0.9,en;q=0.5", "de"],
      ["fr-FR,de;q=0.9", "fr"],
      ["es-419,es;q=0.9", "es"],
      ["pt-BR,pt;q=0.9", "pt"],
      ["nl-NL,nl;q=0.9", "nl"],
      ["sv-SE", "sv"],
      ["zh-CN", "zh"],
      ["ja-JP", "ja"],
      ["en-GB", "en"],
    ];
    for (const [header, expected] of headers) {
      it(`reads "${header}" as ${expected}`, () => {
        expect(detectLocale(header)).toBe(expected);
      });
    }
  });

  describe("a tag the client refuses is not an option", () => {
    it("skips a zero-quality tag", () => {
      expect(detectLocale("ja;q=0,en;q=0.5")).toBe("en");
    });

    it("skips every zero-quality tag", () => {
      expect(detectLocale("it;q=0,de;q=0.0")).toBe("en");
    });
  });

  describe("nothing usable falls back to English", () => {
    const unusable: ReadonlyArray<string | undefined> = [
      undefined,
      "",
      "   ",
      "xx-YY",
      "*",
      "klingon;q=0.9",
    ];
    for (const header of unusable) {
      it(`reads ${JSON.stringify(header)} as en`, () => {
        expect(detectLocale(header)).toBe("en");
      });
    }
  });

  it("ignores case and surrounding whitespace", () => {
    expect(detectLocale("  EN-us , IT ; q=0.8  ")).toBe("en");
  });

  it("ignores a malformed quality value rather than throwing", () => {
    expect(detectLocale("it;q=banana,en;q=0.5")).toBe("it");
  });
});
