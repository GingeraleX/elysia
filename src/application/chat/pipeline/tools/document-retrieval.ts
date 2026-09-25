/**
 * The document retrieval — the records themselves.
 *
 * Upstream's `DocumentRetrieval` (`objects.py` 191): the records the search
 * brought back, read as documents. It is the strategy a question about content
 * is answered with, and the one every collection supports — a table of orders
 * can be read as documents, and a document can be read as documents.
 *
 * The search it runs is R8's: a model is asked for the shape of the question,
 * and the search runs what the shape says — which collections, which mode,
 * which filter, which order. So the document retrieval and the query tool
 * retrieve the same records; they differ in the card they show.
 *
 * The card is the one the request asked for. The keyword rules name it — a
 * table, a ticket, a product, a document — and the records are shown as that
 * card. A request that named a thread cannot be shown as documents, so it is
 * shown as documents: the card the data can carry.
 */

import { toDocumentPayload } from "../payload-builders";
import { nothing, type StrategyRunner } from "./tool-contract";
import { retrievedAs } from "./strategy-reasoning";
import { runShapeSearch } from "./shape-search";

/**
 * The cards the document strategy can show the records as.
 *
 * A card that carries a thread of messages cannot carry a document, so it is
 * not one of these: the records are shown as documents instead.
 */
const DOCUMENT_CARD_TYPES = ["ticket", "ecommerce", "table", "document"] as const;

/** The document retrieval — the records, read through the shape of the search. */
export const documentRetrieval: StrategyRunner = async ({ ctx, schema }) => {
  const search = await runShapeSearch({ ctx, schema });
  const cardType = documentCardType(ctx.decision.displayHint);

  for (const collection of search.collections) {
    const objects = cardsFor(collection.hits, collection.collection, cardType);
    if (objects.length === 0) continue;
    ctx.emit({
      type: "result",
      id: `str-${ctx.queryId}-${collection.collection}`,
      user_id: ctx.userId,
      conversation_id: ctx.conversationId,
      query_id: ctx.queryId,
      payload: {
        type: cardType,
        objects,
        metadata: {
          collection_name: collection.collection,
          query_text: ctx.query,
          return_type: "objects",
          output_type: "original",
        },
      },
    });
  }

  return {
    ...nothing(),
    envRecords: search.envRecords,
    toolMessage: retrievedAs(ctx.messages, search.envRecords.length, "document"),
    ...(search.filter ? { filter: search.filter } : {}),
    shape: search.shape,
  };
};

/**
 * The card the records are shown as.
 *
 * A hint the records cannot be shown as is not a hint: the records are shown
 * as documents, which every collection supports.
 */
export function documentCardType(hint: string | undefined): string {
  if (hint === undefined) return "document";
  return (DOCUMENT_CARD_TYPES as readonly string[]).includes(hint) ? hint : "document";
}

/**
 * The cards of one collection.
 *
 * A document card carries the title, the author and the body of the record,
 * because that is what a reader reads. The other cards carry the record
 * itself, because a table of rows and a ticket card are the record's own
 * fields and nothing else.
 */
function cardsFor(
  hits: readonly Record<string, unknown>[],
  collection: string,
  cardType: string,
): Record<string, unknown>[] {
  if (cardType === "document") {
    return hits.slice(0, 10).map((hit) => toDocumentPayload(hit, collection));
  }
  return hits.slice(0, 50).map((hit) => ({ ...hit }));
}
