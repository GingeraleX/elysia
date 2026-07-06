/**
 * The plan of a turn's search — what to search, how, and with what.
 *
 * Upstream's `query.py` is the same idea in a different order: it asks a model
 * for a query, reads the answer against the schema, and only then asks the
 * database. Here the three steps are separated, because each of them fails in
 * its own way and each failure has its own answer:
 *
 *   - the schema is read from the database, for this turn — a model cannot
 *     filter on a property it does not know exists;
 *   - the model is asked for the shape, and an answer that does not fit leaves
 *     the turn with the search it has always run;
 *   - the question is embedded, but only when the search it chose ranks by
 *     meaning — and a question that cannot be embedded is asked in words.
 *
 * The plan is the result: what to search, in which mode, with which filter and
 * which order. The tool that runs it does not decide anything.
 */

import type { CollectionShape } from "@enviria/contracts";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import {
  compileFilters,
  compileSort,
  type CompiledFilter,
  type CompiledSort,
  type SearchType,
} from "../../../../domain/retrieval/filter-compiler";
import type { FilterNode } from "../../../../domain/retrieval/filter-model";
import type { QueryShape, ShapeFallback } from "../../../../domain/retrieval/query-shape";
import { resolveSearchMode } from "../../../../domain/retrieval/search-mode";
import type { TraceRecorder } from "../../../../domain/trace";
import { plog } from "../../../../shared/pipeline-logger";
import type { ChatTurnService } from "../../chat-turn-port";
import { authorQueryShape } from "./query-shape";
import { resolveCollectionTargets, type ChunkedCollectionProbe } from "./collection-target";
import { embedWithLocalModel, type QueryEmbedder } from "./tool-contract";

/** What one collection is searched with. */
export interface CollectionPlan {
  /** The collection, under the name the reader knows it by. */
  readonly name: string;
  /** The class to search: the collection itself, or the class its chunks live in. */
  readonly target: string;
  /** The shape the collection is searched in. */
  readonly shape: CollectionShape;
  /** The filter to apply, compiled against this collection's own schema. */
  readonly filter: CompiledFilter | null;
  /** The order to ask for. Only a filter-only search has one. */
  readonly sort: CompiledSort | null;
}

/** The search a turn is going to run. */
export interface SearchPlan {
  /** The shape the search was built from. */
  readonly shape: QueryShape;
  /** Whether the model's own shape was honoured. */
  readonly authored: boolean;
  /** Why the model's shape was not used. Absent when it was. */
  readonly fallback?: ShapeFallback;
  /** The mode to run. */
  readonly mode: SearchType;
  /** Whether the mode asked for was not the mode that could run. */
  readonly degraded: boolean;
  /** The text to search for. */
  readonly query: string;
  /** The question's embedding, for the searches that rank by meaning. */
  readonly queryVector?: number[];
  /** The collections to search, and what each of them is searched with. */
  readonly collections: readonly CollectionPlan[];
}

/** What the planning needs to know. */
export interface PlanInput {
  /** The data layer: the schema is read from it. */
  readonly service: ChatTurnService;
  /** The model to ask for the shape. */
  readonly endpoint: ModelEndpoint;
  /** The question the turn is answering. */
  readonly question: string;
  /** The collections the turn may search. */
  readonly collectionNames: readonly string[];
  /** The turn's settings. */
  readonly settings: Record<string, unknown>;
  /**
   * The schema, when the caller has already read it.
   *
   * Absent: the plan reads it for itself. A caller that read the schema for
   * another reason — to know which strategies the data supports — passes it
   * here rather than paying for the read twice.
   */
  readonly schema?: Readonly<Record<string, PropertyTypes>>;
  /** The embedder, when the turn has one. */
  readonly embedQuery?: QueryEmbedder;
  /** Where the authoring call is recorded. */
  readonly recorder?: TraceRecorder;
  /** The turn's cancellation signal, handed to the authoring call. */
  readonly signal?: AbortSignal;
}

/**
 * Plan the turn's search.
 *
 * Never throws: a turn always has a search to run, and the search it has
 * always run is a working one.
 */
export async function planSearch(input: PlanInput): Promise<SearchPlan> {
  const schema = input.schema ?? (await readSchema(input.service, input.collectionNames));

  const outcome = await authorQueryShape({
    endpoint: input.endpoint,
    question: input.question,
    collections: input.collectionNames.map((name) => ({
      name,
      propertyTypes: schema[name] ?? {},
    })),
    recorder: input.recorder,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const shape = outcome.shape;

  const queryVector = await embedQuestion(input, shape.searchType, shape.searchQuery);
  const resolved = resolveSearchMode(shape.searchType, queryVector !== undefined);
  const sort = compileSort(shape.sort, resolved.mode);

  return {
    shape,
    authored: outcome.authored,
    ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
    mode: resolved.mode,
    degraded: resolved.degraded,
    query: shape.searchQuery,
    ...(queryVector ? { queryVector } : {}),
    collections: await planCollections(
      input.service,
      shape.collections,
      shape.filters,
      schema,
      sort,
    ),
  };
}

/**
 * The tenant's current schema, read for this turn.
 *
 * A collection that cannot be read has no properties: a turn that cannot see
 * the schema asks fewer questions, and a turn that cannot see it at all still
 * answers.
 */
async function readSchema(
  service: ChatTurnService,
  collectionNames: readonly string[],
): Promise<Record<string, PropertyTypes>> {
  const schema: Record<string, PropertyTypes> = {};
  for (const name of collectionNames) {
    try {
      schema[name] = await service.collectionPropertyTypes(name);
    } catch {
      schema[name] = {};
    }
  }
  return schema;
}

/**
 * The question's embedding — but only for a search that ranks by meaning.
 *
 * A keyword search and a filter-only search do not need one, and asking for
 * one anyway would load a model for nothing.
 */
async function embedQuestion(
  input: PlanInput,
  searchType: SearchType,
  text: string,
): Promise<number[] | undefined> {
  if (searchType !== "hybrid" && searchType !== "vector") return undefined;
  try {
    return await (input.embedQuery ?? embedWithLocalModel)(text, input.settings);
  } catch (err) {
    // Not fatal: the mode degrades to the words, which is a search that runs.
    plog("QUERY_EMBED_SKIP", { reason: err instanceof Error ? err.message : String(err) }, "warn");
    return undefined;
  }
}

/**
 * The collections to search, and what each of them is searched with.
 *
 * The filter is compiled against each collection's own schema, because a filter
 * that one collection cannot run must not be run against it as if it could: the
 * collection is left out rather than searched without the filter it was asked
 * for.
 *
 * The class a collection is searched through is resolved here as well: a
 * collection that has been chunked is searched through its chunks, and the
 * chunk class carries the collection's own properties, so the filter that was
 * compiled against the collection applies to its chunks unchanged.
 */
async function planCollections(
  service: ChunkedCollectionProbe,
  collections: readonly string[],
  filters: readonly FilterNode[],
  schema: Readonly<Record<string, PropertyTypes>>,
  sort: CompiledSort | null,
): Promise<CollectionPlan[]> {
  const plans: CollectionPlan[] = [];
  for (const target of await resolveCollectionTargets(service, collections)) {
    const compiled = compileFilters(filters, schema[target.collection] ?? {});
    if (!compiled.ok) {
      plog(
        "QUERY_FILTER_SKIPPED",
        { collection: target.collection, reason: compiled.error.kind },
        "warn",
      );
      continue;
    }
    plans.push({
      name: target.collection,
      target: target.target,
      shape: target.shape,
      filter: compiled.filter,
      sort,
    });
  }
  return plans;
}
