/**
 * The query shape — what a turn asked the database for.
 *
 * Upstream's `QueryOutput` (util.py 144) is the model's answer to "how should
 * this question be asked of the database", and upstream reads it with a Pydantic
 * model: the answer is either a well-formed query or an error. A model that
 * answers with prose is an error upstream too.
 *
 * Here the answer comes from a model that was asked in plain words, so it is
 * read the way any untrusted answer is read: field by field, with a refusal for
 * every field that does not fit. Three rules make the shape safe to run:
 *
 *   - a shape that names a collection the caller may not search, a search type
 *     this app does not have, a sort on a property the schema does not have, or
 *     a filter that cannot be compiled is **not run at all** — the turn falls
 *     back to the search it has always run, which is a working search rather
 *     than a failed one;
 *   - a filter whose *kind* does not fit its property is **repaired**, not
 *     refused: the compiler's repair (R7) turns an integer filter on a number
 *     property into a number filter, because that is the mistake a model makes
 *     when it cannot see the schema — and the repaired filter is what the shape
 *     carries, so the reader sees what was actually asked for;
 *   - a sort is kept only for a search that ranks by relevance no longer: a
 *     filter-only search has no order of its own, so the sort is the order.
 *
 * The shape knows nothing about Weaviate and nothing about how the model was
 * asked. The authoring — the model call, the prompt, the fallback — lives in
 * the application layer.
 */

import { type ShapeFallback } from "@enviria/contracts";
import { isRecord } from "../../shared/json-object";
import { compileFilters, type SearchType, type SortBy } from "./filter-compiler";
import type { FilterNode, PropertyTypes } from "./filter-model";
import { readCollectionNames, readFilterNodes } from "./shape-fields";
import { sharedSchema } from "./shared-schema";

/**
 * The most a query may ask for.
 *
 * Upstream's cap (util.py 543): `min(limit, 100)`. A model that asks for more
 * gets the cap rather than an error, because the number it asked for is a
 * preference and the cap is the rule.
 */
export const MAX_QUERY_LIMIT = 100;

/**
 * The limit a query asks for when the model named none.
 *
 * Upstream's default is five (util.py 144). This app's fixed search has always
 * asked for twenty — a specific row often ranks eleventh to twentieth and was
 * silently missing from the context — so twenty is the default here for both
 * the authored shape and the fallback. One default for both: the number of
 * records a question sees must not depend on whether the model was reachable.
 */
export const DEFAULT_QUERY_LIMIT = 20;

/**
 * Why the model's shape was not used.
 *
 * A fact rather than a sentence: the trace carries it and the reader renders
 * it in their own language. The vocabulary lives in the contracts, because the
 * trace carries it and the reader renders it — a second spelling here would be
 * a second spelling the reader could not read.
 */
export type { ShapeFallback };

/** How a search ranks its results. */
export type { SearchType } from "./filter-compiler";

/**
 * What the turn asked the database for.
 *
 * The shape is what was asked for, not what came back: the records are the
 * answer's business, and the shape is the question's.
 */
export interface QueryShape {
  /** The collections to search. */
  readonly collections: readonly string[];
  /** How to search them. */
  readonly searchType: SearchType;
  /** The text to search for. */
  readonly searchQuery: string;
  /** The order to ask for, when the search type has an order of its own. */
  readonly sort: SortBy | undefined;
  /** The filters to apply. */
  readonly filters: readonly FilterNode[];
  /** How many records to ask for. */
  readonly limit: number;
}

/**
 * What the shape is read against.
 *
 * The collections are the ones the caller may search — the shape may not name
 * another — and the property types are the tenant's *current* schema, read
 * from the database rather than remembered, because a model cannot filter on a
 * property it does not know exists.
 */
export interface QueryShapeContext {
  /** The collections the caller may search. */
  readonly collections: readonly string[];
  /** The property types of each collection, by collection name. */
  readonly propertyTypes: Readonly<Record<string, PropertyTypes>>;
  /** The question, used when the model named no search query. */
  readonly question: string;
}

/**
 * What came of reading the model's answer.
 *
 * The shape is always there — a turn always has a search to run — and the
 * outcome says whether it is the model's own shape or the fallback.
 */
export interface QueryShapeOutcome {
  /** The shape the turn runs. */
  readonly shape: QueryShape;
  /** Whether the model's own shape was honoured. */
  readonly authored: boolean;
  /** Why the model's shape was not used. Absent when it was. */
  readonly fallback?: ShapeFallback;
}

/**
 * The search a turn runs when it has no shape of its own.
 *
 * The search this app has always run: hybrid over every collection the caller
 * may see, no filter, no sort, and the limit it has always asked for.
 */
export function fixedQueryShape(collections: readonly string[], question: string): QueryShape {
  return {
    collections,
    searchType: "hybrid",
    searchQuery: question,
    sort: undefined,
    filters: [],
    limit: DEFAULT_QUERY_LIMIT,
  };
}

/**
 * Read the model's answer as a shape.
 *
 * The answer is read field by field, and the first field that does not fit
 * ends the reading: the shape the model wrote cannot be half-trusted, so the
 * turn runs the search it always ran instead.
 */
export function readQueryShape(raw: unknown, context: QueryShapeContext): QueryShapeOutcome {
  const fallback = (reason: ShapeFallback): QueryShapeOutcome => ({
    shape: fixedQueryShape(context.collections, context.question),
    authored: false,
    fallback: reason,
  });

  if (!isRecord(raw)) return fallback("unreadable");

  const collections = readCollectionNames(raw.target_collections);
  if (collections === null) return fallback("unreadable");
  if (!collections.every((name) => context.collections.includes(name))) {
    return fallback("unknownCollection");
  }

  const searchType = readSearchType(raw.search_type);
  if (!searchType.ok) return fallback(searchType.reason);

  const schema = sharedSchema(collections, context.propertyTypes);

  const sort = readSort(raw.sort_by, schema, searchType.value);
  if (!sort.ok) return fallback(sort.reason);

  const filters = readFilterNodes(raw.filter_buckets);
  if (filters === null) return fallback("uncompilableFilter");

  // The compiler repairs the filters and refuses the ones it cannot make. A
  // refusal here is the whole shape's refusal: a filter the database cannot
  // read is not a filter to run without.
  const compiled = compileFilters(filters, schema);
  if (!compiled.ok) return fallback("uncompilableFilter");

  return {
    shape: {
      collections: collections,
      searchType: searchType.value,
      searchQuery: readSearchQuery(raw.search_query, context.question),
      sort: sort.value,
      filters: compiled.clauses,
      limit: readLimit(raw.limit),
    },
    authored: true,
  };
}

/**
 * The search types, as the model names them.
 *
 * The model answers in upstream's spelling (`filter_only`); this app's own
 * spelling is the camel case the compiler already speaks.
 */
const SEARCH_TYPES: Readonly<Record<string, SearchType>> = {
  hybrid: "hybrid",
  keyword: "keyword",
  vector: "vector",
  filter_only: "filterOnly",
};

/** The result of reading one field of the answer. */
type Read<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ShapeFallback };

/** The search type the model named, or the reason there is none this app knows. */
function readSearchType(value: unknown): Read<SearchType> {
  if (typeof value !== "string") return { ok: false, reason: "unknownSearchType" };
  const type = SEARCH_TYPES[value];
  if (type === undefined) return { ok: false, reason: "unknownSearchType" };
  return { ok: true, value: type };
}

/** The text to search for: the model's own, or the question it was asked. */
function readSearchQuery(value: unknown, question: string): string {
  if (typeof value !== "string" || value.trim() === "") return question;
  return value;
}

/**
 * The sort the model asked for.
 *
 * A search that ranks by relevance has an order of its own, so a sort on one
 * is dropped rather than honoured. A filter-only search has no order of its
 * own, so the sort *is* the order — and a sort we cannot honour would quietly
 * change which records the question is answered with, so a sort on a property
 * the schema does not have ends the shape.
 */
function readSort(
  value: unknown,
  schema: PropertyTypes,
  searchType: SearchType,
): Read<SortBy | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (!isRecord(value)) return { ok: false, reason: "unknownSortProperty" };
  const propertyName = value.property_name;
  const direction = value.direction;
  if (typeof propertyName !== "string" || propertyName.trim() === "") {
    return { ok: false, reason: "unknownSortProperty" };
  }
  if (direction !== "ascending" && direction !== "descending") {
    return { ok: false, reason: "unknownSortProperty" };
  }
  if (searchType !== "filterOnly") return { ok: true, value: undefined };
  if (schema[propertyName.trim()] === undefined)
    return { ok: false, reason: "unknownSortProperty" };
  return { ok: true, value: { propertyName: propertyName.trim(), direction } };
}

/**
 * The limit the model asked for.
 *
 * The cap is upstream's, and the floor is this app's: a query that asks for
 * nothing is a query that finds nothing, which is not what anyone meant.
 */
function readLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_QUERY_LIMIT;
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.trunc(value)));
}
