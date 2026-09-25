/**
 * The question shapes that decide an ERP hop without asking the model.
 *
 * The reported defect: "elenca tutti i clienti" was sampled into a document
 * search and rendered three unrelated rows. A question that names the ERP, or
 * lists the records it holds, is about live business data — but documents can
 * contain the same kind nouns, so the rule claims only unambiguous shapes:
 * document/chart wording and write verbs are left to the router.
 */
import { describe, expect, it } from "bun:test";
import {
  erpRouteIntent,
  fanoutErpSources,
  isErpAnalytical,
  pinnedErpModel,
} from "../../src/domain/erp/erp-intent";

describe("erpRouteIntent — explicit source markers", () => {
  it.each([
    "mostra i lead in silkode",
    "what does the CRM say about Acme",
    "gestionale: quanti ordini abbiamo",
    "list the odoo invoices",
    "che cosa dice l'ERP",
  ])("claims %s", (question) => {
    expect(erpRouteIntent(question)).toBe("explicit");
  });

  it("claims an explicit write for the tool to stage, not the rule to author", () => {
    expect(erpRouteIntent("crea un lead su silkode")).toBe("explicit");
  });

  it("leaves an explicit marker about a document to the router", () => {
    expect(erpRouteIntent("trova il manuale CRM nel knowledge base")).toBeNull();
    expect(erpRouteIntent("the CRM contract pdf")).toBeNull();
  });
});

describe("erpRouteIntent — record listings", () => {
  it.each([
    "elenca tutti i clienti",
    "list all the clients",
    "show the products",
    "mostra gli articoli",
    "tutte le opportunità",
    "dammi l'elenco dei lead",
  ])("claims %s", (question) => {
    expect(erpRouteIntent(question)).toBe("listing");
  });

  it.each([
    "elenca tutti i documenti sui clienti",
    "list all client documents",
    "il pdf delle fatture",
    "aggiungi un lead",
    "create a customer",
    "modifica la fattura 42",
    "rename lead 42",
    "delete the order",
    "che tempo fa oggi",
    "tell me a joke",
  ])("does not claim %s", (question) => {
    expect(erpRouteIntent(question)).toBeNull();
  });

  it("does not mistake an adjective for a write verb", () => {
    expect(erpRouteIntent("list all new clients")).toBe("listing");
    expect(erpRouteIntent("elenca i nuovi clienti")).toBe("listing");
  });
});

describe("erpRouteIntent — a chart of live records", () => {
  it.each([
    "grafico dei lead",
    "chart of orders",
    "fammi un istogramma dei preventivi",
    "plot the open invoices",
    "visualizza i clienti in un dashboard",
  ])("claims %s, because a chart is drawn from the records it lists", (question) => {
    expect(erpRouteIntent(question)).toBe("listing");
  });

  it("leaves a chart of documents to the router", () => {
    expect(erpRouteIntent("grafico dei documenti")).toBeNull();
    expect(erpRouteIntent("chart of the pdfs")).toBeNull();
  });

  it("leaves a chart that names no kind of record to the router", () => {
    // Nothing here names what is being charted, so the router weighs the
    // sources the way it does for every other open question.
    expect(erpRouteIntent("grafico del fatturato")).toBeNull();
    expect(erpRouteIntent("plot the trend")).toBeNull();
  });

  it("claims a chart that names the ERP as the ERP's own", () => {
    expect(erpRouteIntent("grafico dei preventivi sul gestionale")).toBe("explicit");
  });
});

describe("erpRouteIntent — analytical questions need prose, not a listing", () => {
  it.each([
    "I ticket aperti frenano la chiusura dei preventivi?",
    "Qual è il cliente con la spesa totale maggiore?",
    "Perché i clienti abbandonano il preventivo?",
    "Confronta i preventivi vinti e persi",
    "quante fatture abbiamo",
    "how many orders this month",
    "i lead più caldi",
    "the hottest leads",
    "the biggest deals",
    "qual è il prodotto più venduto",
    "media delle fatture per cliente",
  ])("reads %s as analytical", (question) => {
    expect(erpRouteIntent(question)).toBe("analytical");
  });

  it("stays analytical even when the source is named outright", () => {
    expect(erpRouteIntent("quanti ordini sul gestionale")).toBe("explicit");
    expect(isErpAnalytical("quanti ordini sul gestionale")).toBe(true);
    expect(isErpAnalytical("elenca i clienti sul gestionale")).toBe(false);
  });

  it("does not fan out an analytical question", () => {
    const both = { erpAvailable: true, hasCollections: true };
    expect(
      fanoutErpSources("I ticket aperti frenano la chiusura dei preventivi?", both),
    ).toBeNull();
    expect(fanoutErpSources("quante fatture abbiamo", both)).toBeNull();
  });

  it("pins an analytical read to the one exposed model; the author still shapes it", () => {
    const partner = { id: "demo", models: ["res.partner"] };
    expect(
      pinnedErpModel("qual è il cliente con la spesa totale maggiore?", [partner], "demo"),
    ).toEqual({
      connectionId: "demo",
      model: "res.partner",
    });
  });
});

describe("pinnedErpModel", () => {
  const partner = { id: "demo", models: ["res.partner"] };
  const lead = { id: "demo", models: ["crm.lead"] };
  const both = { id: "demo", models: ["product.product", "product.template"] };

  it("pins one kind to the one exposed model", () => {
    expect(pinnedErpModel("elenca tutti i clienti", [partner], "demo")).toEqual({
      connectionId: "demo",
      model: "res.partner",
    });
  });

  it("does not pin when the kind's model is not exposed", () => {
    expect(pinnedErpModel("elenca tutti i clienti", [lead], "demo")).toBeNull();
  });

  it("does not pin a kind with two exposed candidates", () => {
    expect(pinnedErpModel("show the products", [both], "demo")).toBeNull();
  });

  it("pins a product kind when only one candidate is exposed", () => {
    expect(
      pinnedErpModel("show the products", [{ id: "demo", models: ["product.template"] }], "demo"),
    ).toEqual({ connectionId: "demo", model: "product.template" });
  });

  it("does not pin a question naming two kinds", () => {
    const multi = { id: "demo", models: ["res.partner", "sale.order"] };
    expect(pinnedErpModel("clienti e ordini", [multi], "demo")).toBeNull();
  });

  it("prefers the default connection", () => {
    const other = { id: "other", models: ["crm.lead"] };
    expect(pinnedErpModel("show the leads", [other, lead], "demo")).toEqual({
      connectionId: "demo",
      model: "crm.lead",
    });
  });

  it("falls back to a connection that exposes the model when the default does not", () => {
    const other = { id: "other", models: ["crm.lead"] };
    expect(
      pinnedErpModel("show the leads", [{ id: "demo", models: ["res.partner"] }, other], "demo"),
    ).toEqual({ connectionId: "other", model: "crm.lead" });
  });

  it("does not pin a write question: the selection must choose the action", () => {
    expect(pinnedErpModel("aggiungi un cliente", [partner], "demo")).toBeNull();
  });

  it("does not pin an explicit-marker question: it may be a write", () => {
    expect(pinnedErpModel("mostra i lead in silkode", [lead], "demo")).toBeNull();
  });
});

describe("fanoutErpSources", () => {
  const both = { erpAvailable: true, hasCollections: true };

  it("gathers from documents and the ERP for an ambiguous listing", () => {
    expect(fanoutErpSources("elenca tutti i clienti", both)).toEqual(["query", "silkode"]);
    expect(fanoutErpSources("show the leads", both)).toEqual(["query", "silkode"]);
  });

  it("leaves an explicit-source question single-source", () => {
    expect(fanoutErpSources("mostra i lead in silkode", both)).toBeNull();
    expect(fanoutErpSources("what does the CRM say", both)).toBeNull();
  });

  it("does not fan out when there are no collections to gather from", () => {
    expect(
      fanoutErpSources("elenca tutti i clienti", { erpAvailable: true, hasCollections: false }),
    ).toBeNull();
  });

  it("does not fan out when the ERP is not configured", () => {
    expect(
      fanoutErpSources("elenca tutti i clienti", { erpAvailable: false, hasCollections: true }),
    ).toBeNull();
  });

  it.each(["elenca i documenti dei clienti", "aggiungi un cliente", "che tempo fa oggi"])(
    "does not fan out %s",
    (question) => {
      expect(fanoutErpSources(question, both)).toBeNull();
    },
  );

  it("gathers from both sources for a chart of live records", () => {
    // A chart is drawn from the records it lists, and a listing of live
    // records that names no source reads the documents and the ERP alike.
    expect(fanoutErpSources("grafico dei preventivi", both)).toEqual(["query", "silkode"]);
  });
});
