/**
 * web-intent.test.ts — what a question has to say to earn the internet.
 *
 * The web is the least authoritative route the product has, so the gate that
 * opens it is the thing under test: an explicit request, or wording that is
 * unmistakably about the outside world. Everything else is the tenant's own
 * business and belongs to the corpus.
 *
 * The reported defect is the first case: "cos'è Arcanode e di cosa si occupa?"
 * was answered from the internet with a stranger's answer, while the corpus
 * held the right one.
 */

import { describe, expect, it } from "bun:test";
import { explicitWebRequest, looksExternal, webIntent } from "../../src/domain/web/web-intent";

describe("the gate — a question earns the web by asking for it", () => {
  it("reads an English request", () => {
    expect(webIntent("search the web for the latest news")).toBe("explicit");
    expect(webIntent("look it up on the internet")).toBe("explicit");
    expect(webIntent("do a web search for the Odoo release notes")).toBe("explicit");
  });

  it("reads an Italian request", () => {
    expect(webIntent("cerca online le notizie di oggi")).toBe("explicit");
    expect(webIntent("guarda su internet chi ha vinto")).toBe("explicit");
  });

  it("reads a request in every shipped language", () => {
    expect(webIntent("suche im internet nach den neuesten Nachrichten")).toBe("explicit");
    expect(webIntent("cherche sur le web les dernières nouvelles")).toBe("explicit");
    expect(webIntent("busca en la web las últimas noticias")).toBe("explicit");
    expect(webIntent("procure na web as últimas notícias")).toBe("explicit");
    expect(webIntent("zoek op internet naar het nieuws")).toBe("explicit");
    expect(webIntent("sök på internet efter nyheter")).toBe("explicit");
    expect(webIntent("インターネットで最新ニュースを検索")).toBe("explicit");
    expect(webIntent("在互联网上搜索最新新闻")).toBe("explicit");
  });

  it('reads "google it" as the request it is', () => {
    expect(webIntent("google Arcanode")).toBe("explicit");
  });

  it("answers the question the reader asked, not the interface language", () => {
    // The interface may be Italian while the question is English — the lists
    // are multilingual so neither language loses the web.
    expect(explicitWebRequest("search the web for the weather")).toBe(true);
    expect(explicitWebRequest("cerca online il meteo")).toBe(true);
  });
});

describe("the gate — the outside world earns the web on its own", () => {
  it("reads the facts that change over time", () => {
    expect(webIntent("who won the championship yesterday")).toBe("external");
    expect(webIntent("what is the weather in Milan today")).toBe("external");
    expect(webIntent("latest news about the merger")).toBe("external");
  });

  it("reads them in every shipped language", () => {
    expect(webIntent("chi ha vinto ieri")).toBe("external");
    expect(webIntent("che tempo fa a Milano")).toBe("external");
    expect(webIntent("wie ist das Wetter heute")).toBe("external");
    expect(webIntent("qui a gagné hier")).toBe("external");
    expect(webIntent("qué hora es hoy en Madrid")).toBe("external");
    expect(webIntent("quem ganhou ontem")).toBe("external");
    expect(webIntent("wat is het nieuws van vandaag")).toBe("external");
    expect(webIntent("vem vann i går")).toBe("external");
    expect(webIntent("今日のニュース")).toBe("external");
    expect(webIntent("今天的新闻")).toBe("external");
  });
});

describe("the gate — the tenant's own business does not", () => {
  it("refuses the question the corpus answers", () => {
    // The reported turn: a company question that reads like a public company.
    expect(webIntent("cos'e' arcanode e di cosa si occupa?")).toBe("none");
    expect(webIntent("cosa fa Arcanode")).toBe("none");
    expect(webIntent("what is Arcanode")).toBe("none");
    expect(webIntent("quale e' l'azienda Arcanode")).toBe("none");
  });

  it("refuses a question about the reader's own records", () => {
    expect(webIntent("quanti ordini oggi?")).toBe("none");
    expect(webIntent("how many orders do we have")).toBe("none");
    expect(webIntent("was sind die Preise unserer Pläne")).toBe("none");
    expect(webIntent("wie viele Kunden haben wir")).toBe("none");
    expect(webIntent("combien de clients avons-nous")).toBe("none");
    expect(webIntent("我们的订单有多少")).toBe("none");
  });

  it("lets an explicit request win over the guard", () => {
    // The reader named the internet, so the internet it is — even when the
    // question also names their own data.
    expect(webIntent("cerca online i miei clienti")).toBe("explicit");
  });

  it("leaves a question with nothing outside in it alone", () => {
    expect(webIntent("elaborate on the alpine glacier survey")).toBe("none");
    expect(webIntent("presenta i dati del report")).toBe("none");
  });
});

describe("the gate — the two readers of it", () => {
  it("agrees with itself about the outside world", () => {
    expect(looksExternal("who won the championship yesterday")).toBe(true);
    expect(looksExternal("cos'e' arcanode e di cosa si occupa?")).toBe(false);
    expect(looksExternal("quanti ordini oggi?")).toBe(false);
  });
});
