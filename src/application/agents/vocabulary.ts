/**
 * Routing vocabulary hints
 *
 * The two degraded-routing heuristics and the word lists behind them.
 * Consulted only when the decision agent is unavailable or when the
 * deployment has no internet tool, which is why they stay deliberately
 * narrow — a wrong guess here is worse than the documents default.
 *
 * Moved verbatim out of `agent-service.ts` in the Phase-4 split;
 * only the `export` keyword was added to the names the orchestrator calls.
 */

/**
 * Degraded-routing hint: ONLY consulted when the decision agent is unavailable.
 * Deliberately narrow — with a working model this never runs, and a wrong guess
 * here is worse than the documents default.
 */
export function looksExternal(q: string): boolean {
  // Internal-data wording wins: "quanti ordini ieri?" is about their records
  // even though it carries a date, and the web cannot answer it.
  const internal =
    /\b(my|our|nostr[oi]|mie[io]|mio|mia|company|azienda|cliente|clienti|order|orders|ordine|ordini|invoice|fattura|fatture|report|document|documento|documenti|quanti|quante|how many)\b/i;
  if (internal.test(q)) return false;
  return /\b(news|notizie|latest|breaking|today|oggi|yesterday|ieri|current|attuale|who won|chi ha vinto|weather|meteo|bitcoin|crypto|ethereum|stock price|exchange rate)\b/i.test(
    q,
  );
}

/**
 * Vocabulary of the user's own business data.
 *
 * A question like "what are the pricing differences between the Business plan
 * and the On-Premise plan?" is about the tenant's documents — the collection is
 * even called Business — but the decision agent reads "Business plan" as a
 * public product and sent the turn to the internet, answering with a
 * competitor's SaaS pricing. When the wording is clearly about offers, prices,
 * contracts, clients, tickets or documents, the documents win and the model is
 * not asked.
 */
const INTERNAL_TERMS =
  /\b(pricing|price list|listino|prezzi|price|plan|plans|piano|piani|offerta|offering|contract|contratto|invoice|fattura|fatture|order|ordine|ordini|client|cliente|clienti|customer|prodotto|prodotti|product|products|licen[cs]e|licenza|maintenance|manutenzione|canone|sla|ticket|support|supporto|document|documento|documenti|report|procedur|policy|tenant|feature|funzionalità|module|modulo)\b/i;

/** Requests shaped like chart/table/count work belong to the analysis tools. */
const ANALYSIS_TERMS =
  /\b(plot|chart|graph|visuali[sz]e?|grafico|dashboard|table|tabella|list|elenco|elenca|count|conta|quanti|quante|how many|average|media|sum|totale|breakdown|distribution|distribuzione|trend|compare|confronta)\b/i;

export function looksInternal(q: string): boolean {
  // "plot the price trend" is a chart request, not a lookup — leave those to
  // the decision agent so visualize/aggregate/retrieve_structured stay reachable.
  return INTERNAL_TERMS.test(q) && !looksExternal(q) && !ANALYSIS_TERMS.test(q);
}
