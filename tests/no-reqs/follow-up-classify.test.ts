import { describe, expect, it } from "bun:test";
import { classifyFollowUp } from "../../src/domain/conversation/follow-up";
import { vocabularyFor } from "../../src/domain/conversation/vocabulary";
import { LOCALES, type Locale } from "@enviria/contracts/locale";

/**
 * The classifier that replaces the two drifted regex gates.
 *
 * The turn that prompted this: "impaginali come 3 prodotti" matched neither the
 * English-only history gate nor the partially Italian retrieval gate, so the
 * answer model saw no history and retrieval searched for "products". Every case
 * below is a statement about which class a real question belongs to.
 */

/** One question per class, in every locale the product ships. */
const CASES: Record<Locale, { recall: string; transform: string; extend: string; fresh: string }> =
  {
    en: {
      recall: "what did you say about the maintenance price?",
      transform: "show them as 3 products",
      extend: "and for customers over 20 people?",
      fresh: "list the contracts signed in 2024",
    },
    it: {
      recall: "qual era il prezzo del piano Large?",
      transform: "impaginali come 3 prodotti",
      extend: "e per i clienti sopra le 20 persone?",
      fresh: "elenca i pacchetti di enviria",
    },
    de: {
      recall: "was hast du über den Preis gesagt?",
      transform: "zeig sie als 3 Produkte",
      extend: "und für Kunden über 20 Personen?",
      fresh: "liste die Verträge aus 2024",
    },
    fr: {
      recall: "qu'as-tu dit sur le prix ?",
      transform: "montre-les comme 3 produits",
      extend: "et pour les clients de plus de 20 personnes ?",
      fresh: "liste les contrats de 2024",
    },
    es: {
      recall: "¿qué dijiste sobre el precio?",
      transform: "muéstralos como 3 productos",
      extend: "¿y para clientes de más de 20 personas?",
      fresh: "lista los contratos de 2024",
    },
    pt: {
      recall: "o que você disse sobre o preço?",
      transform: "mostre-os como 3 produtos",
      extend: "e para clientes com mais de 20 pessoas?",
      fresh: "liste os contratos de 2024",
    },
    ja: {
      recall: "価格について何と言いましたか？",
      transform: "それを3つの製品として表示して",
      extend: "20人以上の顧客については？",
      fresh: "2024年の契約を一覧表示",
    },
    nl: {
      recall: "wat zei je over de prijs?",
      transform: "toon ze als 3 producten",
      extend: "en voor klanten met meer dan 20 mensen?",
      fresh: "lijst de contracten van 2024",
    },
    sv: {
      recall: "vad sa du om priset?",
      transform: "visa dem som 3 produkter",
      extend: "och för kunder med över 20 personer?",
      fresh: "lista kontrakten från 2024",
    },
    zh: {
      recall: "你刚才说的价格是多少？",
      transform: "把它们显示为3个产品",
      extend: "那超过20人的客户呢？",
      fresh: "列出2024年的合同",
    },
  };

describe("classifyFollowUp", () => {
  it("ships a vocabulary for every locale the contract declares", () => {
    for (const locale of LOCALES) {
      expect(vocabularyFor(locale)).toBeDefined();
    }
  });

  for (const locale of LOCALES) {
    const cases = CASES[locale];

    describe(locale, () => {
      it("reads a question about what was said as recall", () => {
        expect(classifyFollowUp(cases.recall, vocabularyFor(locale))).toBe("recall");
      });

      it("reads a request to re-present prior content as transform", () => {
        expect(classifyFollowUp(cases.transform, vocabularyFor(locale))).toBe("transform");
      });

      it("reads a request for more on the same subject as extend", () => {
        expect(classifyFollowUp(cases.extend, vocabularyFor(locale))).toBe("extend");
      });

      it("leaves a self-contained question fresh", () => {
        expect(classifyFollowUp(cases.fresh, vocabularyFor(locale))).toBe("fresh");
      });
    });
  }

  it("classifies the reported turn as transform, not fresh", () => {
    expect(classifyFollowUp("impaginali come 3 prodotti", vocabularyFor("it"))).toBe("transform");
  });

  it("classifies the English equivalent the same way", () => {
    expect(classifyFollowUp("show them as 3 products", vocabularyFor("en"))).toBe("transform");
  });

  it("reads the locale, not a union of every language", () => {
    // The Italian turn is fresh under an English vocabulary: a gate that matched
    // every language at once is the drift this module exists to end.
    expect(classifyFollowUp("impaginali come 3 prodotti", vocabularyFor("en"))).toBe("fresh");
  });

  describe("Italian enclitic pronouns", () => {
    const verbs = ["mostrali", "trasformali", "convertili", "mettili", "elencali", "formattali"];
    for (const verb of verbs) {
      it(`reads "${verb}" as referring back`, () => {
        expect(classifyFollowUp(`${verb} come tabella`, vocabularyFor("it"))).toBe("transform");
      });
    }

    it("does not read an ordinary word ending in -le as a clitic", () => {
      expect(classifyFollowUp("elenca le parole del contratto", vocabularyFor("it"))).toBe("fresh");
    });
  });

  describe("a presentation verb alone is not a transform", () => {
    it("leaves a fresh retrieval request that merely wants a table", () => {
      expect(classifyFollowUp("make a table of the contracts", vocabularyFor("en"))).toBe("fresh");
    });

    it("leaves an Italian list request fresh", () => {
      expect(classifyFollowUp("elenca i pacchetti di enviria", vocabularyFor("it"))).toBe("fresh");
    });
  });

  describe("boundaries", () => {
    it("reads an empty question as fresh", () => {
      expect(classifyFollowUp("", vocabularyFor("it"))).toBe("fresh");
    });

    it("reads whitespace as fresh", () => {
      expect(classifyFollowUp("   ", vocabularyFor("en"))).toBe("fresh");
    });

    it("ignores surrounding whitespace and case", () => {
      expect(classifyFollowUp("  IMPAGINALI come 3 prodotti  ", vocabularyFor("it"))).toBe(
        "transform",
      );
    });
  });
});
