/**
 * The question shapes that decide an ERP hop without asking the model.
 *
 * The sampled router sent "elenca tutti i clienti" to a document search, which
 * rendered unrelated rows. A question that names the ERP, or lists the records
 * it holds, is about live business data — but documents can contain the same
 * kind nouns, so the rule claims only unambiguous shapes: document wording and
 * write verbs stay with the router, which can weigh the sources.
 *
 * Patterns cover Italian and English, the languages the pilot ships in; a
 * question in another language falls through to the router, never to a guess.
 */

import type { ToolName } from "../graph/tool-registry";
import { asksForChart } from "../display/chart-request";

/** The source the question names outright. */
const ERP_MARKERS = /\b(silkode|gestionale|crm|erp|odoo)\b/i;

/** The kinds of record the ERP holds, as the reader names them. */
export type ErpKind = "partners" | "leads" | "orders" | "invoices" | "products";

const KIND_PATTERNS: Record<ErpKind, RegExp> = {
  partners:
    /\b(cliente|clienti|client|clients|contatto|contatti|partner|partners|customer|customers|anagrafica|anagrafiche)\b/i,
  // \b is ASCII-only: it finds no boundary after "à", so the accented form
  // ends with a lookahead instead.
  leads: /\b(lead|leads|deal|deals|opportunity|opportunities)\b|\bopportunit[àa](?!\w)/i,
  orders:
    /\b(ordine|ordini|order|orders|preventivo|preventivi|quotation|quotations|quote|quotes)\b/i,
  invoices: /\b(fattura|fatture|invoice|invoices|bill|bills)\b/i,
  products: /\b(prodotto|prodotti|product|products|articolo|articoli|article|articles)\b/i,
};

/** The Odoo models a kind of record lives in, in preference order. */
const KIND_MODELS: Record<ErpKind, readonly string[]> = {
  partners: ["res.partner"],
  leads: ["crm.lead"],
  orders: ["sale.order"],
  invoices: ["account.move"],
  products: ["product.product", "product.template"],
};

/** The kind an Odoo model holds, the other way round. */
const MODEL_KINDS: Record<string, ErpKind> = {
  "res.partner": "partners",
  "crm.lead": "leads",
  "sale.order": "orders",
  "account.move": "invoices",
  "product.product": "products",
  "product.template": "products",
};

/**
 * The kind of record a model holds, or null for a model with no everyday name
 * (a custom model, a settings model). The answer to a count names the kind the
 * reader asked about — "customers", not "res.partner" — and a model with no
 * name of its own is named by its model instead.
 */
export function erpRecordKind(model: string): ErpKind | null {
  return MODEL_KINDS[model] ?? null;
}

/** Wording that asks about indexed documents, not live records. */
const DOCUMENT_SHAPE =
  /\b(documento|documenti|document|documents|pdf|pdfs|file|files|allegato|allegati|attachment|attachments|manuale|manuali|manual|manuals|wiki)\b|knowledge base|base di conoscenza/i;

/**
 * Verbs that change records rather than read them. A write must reach the
 * selection hop so the action is chosen, never pinned to a read. Adjectives
 * ("new clients", "nuovi clienti") are deliberately absent: they describe a
 * listing, not an operation.
 */
const WRITE_SHAPE =
  /\b(crea|create|aggiungi|add|modifica|edit|update|cambia|change|imposta|registra|register|inserisci|insert|scrivi|write|compila|fill|rinomina|rename|elimina|delete|cancella|remove|conferma|confirm|invia|send|approva|approve)\b/i;

/**
 * Wording that reasons about records rather than enumerating them: a count, a
 * cause, a comparison, a superlative pick or an aggregate. These need a prose
 * answer synthesized from the rows, not the rows rendered verbatim — so they
 * are not a listing, and the ERP read hands its records to the answer model
 * instead of streaming a deterministic table. \b is ASCII-only, so accented
 * tails end with a lookahead (as the leads pattern does).
 */
const ANALYTICAL_SHAPE =
  /\b(quanti|quante|how many|quale|quali|which|who|confronta|compare|comparison|media|average|avg|totale|total|sum|percentuale|percent|frenano|impatto|impact|effetto|effect|relazione|correlazione|correlation|dipende|depend|why|meno|most|least|biggest|smallest|hottest|coldest|best|worst|maggiore|minore|migliore|peggiore|massimo|minimo|highest|lowest|largest)\b|qual è|come mai|\bvs\b|\bpiù(?!\w)|\bperch[ée](?!\w)|\bprobabilit[àa](?!\w)/i;

export type ErpRouteIntent = "explicit" | "listing" | "analytical";

/**
 * The ERP intent a question carries unambiguously, or null to leave it to the
 * router. "explicit" names the source (and may be a write); "listing" asks to
 * enumerate records without naming either source; "analytical" reasons about
 * records (count, cause, comparison, superlative) and needs a prose answer.
 *
 * A chart is a listing: the reader asked for the records drawn rather than
 * read, and the tool that gathers them draws them from the same rows. Chart
 * wording used to be left to the router, because the ERP read could only
 * return rows and a row is not a chart — now that the read can draw them, a
 * chart question that names a kind of record is about live business data, and
 * leaving it out meant the reader's own records were charted from the
 * documents alone.
 */
export function erpRouteIntent(question: string): ErpRouteIntent | null {
  if (DOCUMENT_SHAPE.test(question)) return null;
  if (ERP_MARKERS.test(question)) return "explicit";
  if (WRITE_SHAPE.test(question)) return null;
  if (matchedKinds(question).length === 0) return null;
  if (asksForChart(question)) return "listing";
  return isErpAnalytical(question) ? "analytical" : "listing";
}

/**
 * Whether a question reasons about ERP records rather than listing them. Kept
 * independent of the explicit-source marker so the ERP read can decide prose
 * vs deterministic table for "quanti ordini sul gestionale" (explicit, yet
 * analytical) just as for "quanti ordini" (ambiguous).
 */
export function isErpAnalytical(question: string): boolean {
  return matchedKinds(question).length > 0 && ANALYTICAL_SHAPE.test(question);
}

function matchedKinds(question: string): ErpKind[] {
  return (Object.keys(KIND_PATTERNS) as ErpKind[]).filter((kind) =>
    KIND_PATTERNS[kind].test(question),
  );
}

export interface ErpModelPin {
  connectionId: string;
  model: string;
}

/**
 * The connection and model a read question pins, when exactly one kind is
 * named and exactly one candidate model is exposed. Two exposed candidates
 * (product.product vs product.template) are a choice, not a pin: the selection
 * hop makes it. The default connection is preferred, then catalog order. Both
 * listings and analytical reads pin — the read author still shapes the query
 * (filters, ordering) after the pin; only explicit-source questions stay
 * unpinned, since they may be a write.
 */
export function pinnedErpModel(
  question: string,
  connections: readonly { id: string; models: readonly string[] }[],
  defaultConnectionId: string,
): ErpModelPin | null {
  const intent = erpRouteIntent(question);
  if (intent !== "listing" && intent !== "analytical") return null;
  const kinds = matchedKinds(question);
  if (kinds.length !== 1) return null;
  const kind = kinds[0];
  if (!kind) return null;
  const candidates = KIND_MODELS[kind];
  const ordered = [
    ...connections.filter((connection) => connection.id === defaultConnectionId),
    ...connections.filter((connection) => connection.id !== defaultConnectionId),
  ];
  for (const connection of ordered) {
    const exposed = candidates.filter((model) => connection.models.includes(model));
    const model = exposed[0];
    if (exposed.length === 1 && model !== undefined) {
      return { connectionId: connection.id, model };
    }
  }
  return null;
}

/**
 * The sources an ambiguous listing gathers from in parallel, or null to stay
 * single-source.
 *
 * A listing names a kind of record but not its source, and documents can hold
 * the same kind nouns — so the turn asks both the knowledge base and the ERP
 * and merges what they find. The explicit ends stay single-source: a question
 * that names the ERP is the ERP's alone (the routing gate claims it), and a
 * question with no collections has nothing to gather from documents. With the
 * ERP unconfigured the turn is documents-only, exactly as before.
 */
export function fanoutErpSources(
  question: string,
  opts: { erpAvailable: boolean; hasCollections: boolean },
): ToolName[] | null {
  if (!opts.erpAvailable || !opts.hasCollections) return null;
  if (erpRouteIntent(question) !== "listing") return null;
  return ["query", "silkode"];
}
