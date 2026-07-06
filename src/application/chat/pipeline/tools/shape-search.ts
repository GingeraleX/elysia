/**
 * The search a shape asks for, run over the tenant's collections.
 *
 * The shape is a decision about *how* to ask the database — which collections,
 * which mode, which filter, which order — and two things run it: the query
 * tool, which shows the records as document cards, and the document retrieval,
 * which shows them as the card the request asked for. The search itself is the
 * same in both, so it lives here, once: a second copy of it would drift, and a
 * drift would show up as a filter the query tool understands and the document
 * retrieval does not.
 *
 * What comes back is what the caller needs, not what the caller wants: the
 * records of each collection, the filter the search applied and the shape it
 * ran. The cards are the caller's business — the same records are shown as
 * documents by one and as rows by the other.
 */

import type {
  AppliedFilter,
  AppliedShape,
  CollectionShape,
  RerankOutcome,
} from "@enviria/contracts";
import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { appliedFilter } from "../../../../domain/retrieval/filter-display";
import { appliedShape } from "../../../../domain/retrieval/shape-display";
import { CHUNK_REFERENCE_PROPERTY } from "../../../../domain/retrieval/chunked-collection";
import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import { createReranker, rerankRecords } from "../../../reranking/rerank-records";
import { planSearch } from "./query-plan";
import type { ToolContext } from "./tool-contract";

/** What one collection brought back. */
export interface SearchedCollection {
  /** The collection, under the name the reader knows it by. */
  readonly collection: string;
  /** The shape the collection was searched in. */
  readonly shape: CollectionShape;
  /** The records the search brought back, in the order it ranked them. */
  readonly hits: EnvRecord[];
}

/** What the search brought back. */
export interface ShapeSearchOutcome {
  /** What each collection brought back. */
  readonly collections: readonly SearchedCollection[];
  /** Every record, in the order the collections were searched. */
  readonly envRecords: EnvRecord[];
  /** The filter the search applied, as the reader sees it. Absent without one. */
  readonly filter: AppliedFilter | null;
  /** The shape the search ran, as the reader sees it. */
  readonly shape: AppliedShape;
}

/** What the search needs to know. */
export interface ShapeSearchInput {
  /** The turn the search runs in. */
  readonly ctx: ToolContext;
  /**
   * The schema the caller has already read.
   *
   * Absent: the plan reads it for itself. A caller that has read the schema
   * already — because it needed it to decide something else — passes it here
   * rather than paying for it twice.
   */
  readonly schema?: Readonly<Record<string, PropertyTypes>>;
}

/**
 * Run the search the shape named.
 *
 * Never throws: a collection that cannot be searched is left out, and the turn
 * retrieves what the other collections hold.
 */
export async function runShapeSearch(input: ShapeSearchInput): Promise<ShapeSearchOutcome> {
  const { ctx } = input;

  // ── The shape of the search ─────────────────────────────────────────
  const search = await planSearch({
    service: ctx.service,
    endpoint: ctx.baseEndpoint,
    question: ctx.searchQuery,
    collectionNames: ctx.collectionNames,
    settings: ctx.settings,
    ...(ctx.embedQuery ? { embedQuery: ctx.embedQuery } : {}),
    ...(input.schema ? { schema: input.schema } : {}),
    ...(ctx.recorder ? { recorder: ctx.recorder } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  plog("QUERY_SHAPE", {
    mode: search.mode,
    authored: search.authored,
    ...(search.fallback ? { fallback: search.fallback } : {}),
    collections: search.collections.map((collection) => collection.name),
    limit: search.shape.limit,
  });

  // The tenant's re-ranker, if they chose one. Built once for the turn: the
  // model is the expensive part, and the local one is cached for the process.
  const rerankPlan = createReranker(ctx.settings, ctx.recorder, ctx.signal);
  // A filter-only search has an order of its own — the sort the shape asked
  // for — so there is nothing for a re-ranker to decide, and the sort stands.
  const ranks = search.mode !== "filterOnly";
  // What the turn's re-rank amounted to, and how long it took. The trace says
  // both, so a reader sees that a re-ranker ran — or why none did.
  let rerankOutcome: RerankOutcome = ranks ? (rerankPlan.unavailable ?? "applied") : "off";
  let rerankMs = 0;

  const collections: SearchedCollection[] = [];
  const envRecords: EnvRecord[] = [];

  for (const collection of search.collections) {
    // A cancelled turn does not search another collection. The read itself
    // cannot be aborted, so this is where a stop lands mid-search.
    if (ctx.signal?.aborted) break;
    const colName = collection.name;
    // A collection that has been chunked is searched through its chunks, and
    // every hit is a piece of a record rather than the record itself.
    const chunked = collection.shape === "chunked";
    try {
      plog("RAG_RETRIEVE", {
        tool: "query",
        collection: colName,
        ...(chunked ? { target: collection.target } : {}),
        method: search.mode,
        limit: search.shape.limit,
      });
      const retrieveTs = Date.now();
      // The search the shape asked for, with the filter it asked for and the
      // order it asked for. The limit is the shape's: twenty by default and a
      // hundred at most — on a real corpus a specific row (a price, a single
      // incident) often ranks eleventh to twentieth and was silently missing
      // from the context. Local models run with a 160K window, so the extra
      // records cost nothing.
      const { items } = await ctx.service.searchCollection({
        collection_name: collection.target,
        mode: search.mode,
        query: search.query,
        ...(search.queryVector ? { queryVector: search.queryVector } : {}),
        limit: search.shape.limit,
        filter: collection.filter,
        sort: collection.sort,
        // A chunk carries the record it was cut from. The search asks for that
        // link, so a hit can be shown with the record behind it.
        ...(chunked ? { returnReferences: [CHUNK_REFERENCE_PROPERTY] } : {}),
      });
      plog("RAG_RETRIEVE_DONE", {
        tool: "query",
        collection: colName,
        records: items.length,
        method: search.mode,
        durationMs: Date.now() - retrieveTs,
      });
      // The search's order is a guess about relevance; a re-ranker reads the
      // records against the question and puts the ones that answer it first.
      // It happens before the slice, so the five cards the user sees are the
      // five that best answer the question, and the rest feed the model in
      // the same order. A filter-only search is not re-ranked: its order is
      // the one the shape asked for.
      let hits = items as EnvRecord[];
      if (ranks) {
        const rerankStartedAt = Date.now();
        const reranked = await rerankRecords(ctx.searchQuery, hits, rerankPlan);
        rerankMs += Date.now() - rerankStartedAt;
        if (reranked.outcome === "failed") rerankOutcome = "failed";
        hits = reranked.records;
        plog("RAG_RERANK", {
          tool: "query",
          collection: colName,
          model: rerankPlan.model,
          records: hits.length,
        });
      }
      for (const hit of hits) envRecords.push(hit);
      collections.push({ collection: colName, shape: collection.shape, hits });
    } catch (e) {
      const errMsg = (e as Error).message;
      plog("RAG_RETRIEVE_ERROR", { tool: "query", collection: colName, error: errMsg }, "error");
      // Surface search errors as status warnings so the user knows why data is missing
      ctx.emit({
        type: "status",
        id: ctx.queryId,
        user_id: ctx.userId,
        conversation_id: ctx.conversationId,
        query_id: ctx.queryId,
        payload: {
          text: ctx.messages.chat.searchFailed
            .replace("{collection}", colName)
            .replace("{error}", errMsg.slice(0, 120)),
          error: errMsg,
        },
      });
    }
  }

  // ── The turn's re-rank step ──────────────────────────────────────────
  // Which re-ranker ran, and what it came to. Recorded on both stacks — a
  // local re-rank is a step as much as a hosted one — and recorded even when
  // there was none, so a reader learns why the records kept their hybrid
  // order instead of wondering whether re-ranking happened at all.
  ctx.recorder?.recordStep({
    kind: "rerank",
    model: rerankPlan.model ?? undefined,
    provider: rerankPlan.provider ?? undefined,
    rerank_outcome: rerankOutcome,
    duration_ms: rerankMs,
  });

  // If no records at all were retrieved, hint the user — avoids confusing "Data not available" responses
  if (envRecords.length === 0 && ctx.collectionNames.length > 0) {
    plog("RAG_EMPTY", { collections: ctx.collectionNames, query: ctx.query.slice(0, 100) }, "warn");
  }

  // The filter the shape asked for, as the reader sees it: what was asked for,
  // not what the compiler coerced it into.
  const filter = appliedFilter(search.shape.filters);
  // The shape the search ran, as the reader sees it: the collections, the mode
  // it ran in, the order it asked for and — when the model's own shape was not
  // used, or the mode it asked for could not run — why.
  const shape = appliedShape(search.shape, {
    mode: search.mode,
    ...(search.fallback ? { fallback: search.fallback } : {}),
    // The shape each collection was searched in: a chunked collection is
    // searched through its chunks, and the reader is told that it was.
    collectionShapes: search.collections.map((collection) => ({
      collection: collection.name,
      shape: collection.shape,
    })),
  });

  return { collections, envRecords, filter, shape };
}
