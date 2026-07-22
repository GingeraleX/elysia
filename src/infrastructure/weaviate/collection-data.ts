/**
 * The objects inside a tenant's data class: the paged read, hybrid search, a
 * single object by id, document insertion and the class's own deletion.
 *
 * The filter builder lives at the bottom of this file because the paged read is
 * its only caller. It is also the one place that must refuse rather than
 * approximate: an operator Weaviate cannot express throws, because returning the
 * unfiltered rows would look like a filter that matched everything.
 */

import { Filters, Sorting } from "weaviate-client";
import type { Filter, FilterValue } from "weaviate-client";
import { logInfo } from "../../shared/pipeline-logger";
import { toComparable, toProperties } from "./collection-row-fields";
import type { Row } from "./collection-row-fields";
import { ChunkCollection } from "./chunk-collection";
import type { DocumentConfig, FilterConfig } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

/** Reads and writes of the objects a tenant's registry row points at. */
export class CollectionData {
  /** The class a collection's chunks live in — dropped with the collection. */
  private readonly chunks: ChunkCollection;

  constructor(private readonly port: WeaviateQueryPort) {
    this.chunks = new ChunkCollection(port);
  }

  /**
   * One page of a tenant's class, optionally BM25-matched and filtered.
   *
   * The filter is built by `buildFilterClause` from the UI's filter config; the
   * whole filter surface is here because this is its only reader.
   */

  async getPaginatedCollectionData(opts: {
    collection_name: string;
    page_size?: number;
    page_number?: number;
    query?: string;
    sort_on?: string;
    ascending?: boolean;
    filter_config?: unknown;
  }): Promise<{ properties: Record<string, string>; items: unknown[] }> {
    return this.port.retry(async () => {
      const { collection_name, page_size = 20, page_number = 1, query = "", filter_config } = opts;
      const offset = (page_number - 1) * page_size;

      // Get schema to know field names and their types
      const client = await this.port.v3();
      let schemaProps: string[];
      // Only single-value text properties are valid for BM25 keyword search.
      // Including non-text fields (numbers, text[], int[]) causes Weaviate to
      // return a query error that is silently caught, resulting in 0 records
      // and the LLM receiving no context to answer questions from the collection.
      let textOnlyProps: string[];
      try {
        const config = await client.collections.get<Row>(collection_name).config.get();
        schemaProps = config.properties.map((property) => property.name);
        textOnlyProps = config.properties
          .filter((property) => property.dataType === "text" || property.dataType === "string")
          .map((property) => property.name);
      } catch {
        schemaProps = [];
        textOnlyProps = [];
      }

      // Build a flat { fieldName: displayLabel } map — matches CollectionDataPayload on the frontend
      const propertiesMap: Record<string, string> = {};
      for (const p of schemaProps) propertiesMap[p] = p;

      const collection = client.collections.get<Row>(collection_name);
      const filters = this.buildFilterClause(filter_config, collection.filter);

      // Apply sorting — the Data page's column headers send sort_on/ascending.
      //
      // These were accepted by this method (and forwarded by the route) but never
      // used, so clicking a header only flipped the arrow: the rows came back in
      // Weaviate's default order every time. Weaviate sorts indexed properties
      // only, so an unknown or nested name is ignored instead of failing the
      // whole query.
      const sortProp = opts.sort_on && schemaProps.includes(opts.sort_on) ? opts.sort_on : null;

      const search = {
        limit: page_size,
        offset,
        ...(filters ? { filters } : {}),
        ...(sortProp
          ? { sort: new Sorting<Row>().byProperty(sortProp, opts.ascending !== false) }
          : {}),
      };

      const bm25Props = query && query.trim() ? textOnlyProps.filter((p) => p !== "uuid") : [];
      const result =
        bm25Props.length > 0
          ? await collection.query.bm25(query, { ...search, queryProperties: bm25Props })
          : await collection.query.fetchObjects(search);

      const items = result.objects.map((object) => ({ ...object.properties, _uuid: object.uuid }));

      return { properties: propertiesMap, items };
    });
  }

  /**
   * Semantic (hybrid) search — uses Weaviate's built-in hybrid search which combines
   * BM25 keyword matching with vector similarity. Returns results ranked by relevance
   * to the query, with distance scores for filtering truly relevant results.
   *
   * This is the primary RAG retrieval method for the chat pipeline.
   * Unlike getPaginatedCollectionData (BM25-only), this uses the vector index
   * to find semantically similar records even when keywords don't match exactly.
   */

  async semanticSearch(opts: {
    collection_name: string;
    query: string;
    limit?: number;
    alpha?: number; // 0 = pure BM25, 1 = pure vector, 0.5 = balanced hybrid
    /** Pre-computed query embedding — required for collections with vectorizer:"none" to enable the vector half of hybrid search */
    queryVector?: number[];
  }): Promise<{ items: unknown[] }> {
    return this.port.retry(async () => {
      const { collection_name, query, limit = 5, alpha = 0.6, queryVector } = opts;

      // The GraphQL version fetched the schema only to spell out the property list
      // in the query string. The collection API returns every property by itself,
      // so that read is gone rather than translated.
      const collection = (await this.port.v3()).collections.get<Row>(collection_name);

      const result = await collection.query.hybrid(query, {
        alpha,
        limit,
        // When a queryVector is provided (collections with vectorizer:"none" + stored vectors),
        // pass it explicitly so Weaviate can use both BM25 + stored vector similarity.
        // Without it, a vectorizer:"none" class REJECTS the hybrid query outright
        // ("VectorFromInput was called without vectorizer") — verified against the
        // server, and the GraphQL query this replaces failed the same way, so the
        // "degrades to BM25-only" this comment used to claim was never true.
        ...(queryVector ? { vector: queryVector } : {}),
        returnMetadata: ["distance", "score"],
      });

      const items = result.objects.map((object) => ({
        ...object.properties,
        _uuid: object.uuid,
        _distance: object.metadata?.distance,
        _score: object.metadata?.score,
      }));

      return { items };
    });
  }

  /**
   * Get a single object by UUID from any Weaviate collection
   */

  async getObjectById(
    collectionName: string,
    uuid: string,
  ): Promise<{
    properties: { name: string; dataType: string }[];
    item: Record<string, unknown>;
  } | null> {
    return this.port.retry(async () => {
      try {
        const object = await (
          await this.port.v3()
        ).collections
          .get<Row>(collectionName)
          .query.fetchObjectById(uuid);

        if (!object) return null;

        const properties = Object.keys(object.properties).map((name) => ({
          name,
          dataType: "text",
        }));
        return { properties, item: { ...object.properties, _uuid: object.uuid } };
      } catch {
        return null;
      }
    });
  }

  /**
   * Delete the actual Weaviate data class and all its objects (irreversible).
   */

  async deleteWeaviateClass(className: string): Promise<void> {
    // The chunk class goes first, because it is the class that points at this
    // one — and a chunk class left behind after its collection is gone is an
    // orphan that nothing else drops.
    await this.chunks.drop(className);
    try {
      await (await this.port.v3()).collections.delete(className);
      logInfo(`\u2705 Deleted Weaviate class: ${className}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("not found") || msg.includes("doesn't exist") || msg.includes("404")) {
        logInfo(`\u2139\uFE0F  Class ${className} not found (already deleted or never created)`);
        return;
      }
      throw error;
    }
  }

  /**
   * Create a document in a tenant collection (with tenant isolation)
   */

  async createDocument(
    config: DocumentConfig,
    tenantId: string,
    documentData: Record<string, unknown>,
  ): Promise<unknown> {
    // Use the collection name from config or from the document's intended collection
    const collectionName = config.weaviateCollectionName || "Documents";
    const tenancyField = config.weaviateTenancyField || "tenant_id";

    // Automatically add tenant_id to document
    const dataWithTenant = {
      ...documentData,
      [tenancyField]: tenantId,
    };

    return this.port.retry(async () => {
      const result = await (await this.port.v3()).collections.get<Row>(collectionName).data.insert({
        properties: toProperties(dataWithTenant),
      });

      return { id: result, properties: dataWithTenant };
    });
  }

  /**
   * Save user feedback on a query result
   */

  private buildFilterClause(filterConfig: unknown, filter: Filter<Row>): FilterValue | null {
    if (!filterConfig) return null;
    const cfg = filterConfig as FilterConfig;

    // Compound filter: { type: "all" | "any", filters: [...] }
    if (cfg.type === "all" || cfg.type === "any") {
      const operands = (cfg.filters || [])
        .map((f) => this.buildFilterClause(f, filter))
        .filter((clause): clause is FilterValue => clause !== null);
      if (operands.length === 0) return null;
      if (operands.length === 1) {
        const [only] = operands;
        return only ?? null;
      }
      return cfg.type === "all" ? Filters.and(...operands) : Filters.or(...operands);
    }

    // Leaf filter: { property, operator, value }. The frontend's Filter type
    // spells the target `field`, so accept both names.
    const { property: rawProperty, field, operator: op, value } = cfg;
    const property = rawProperty ?? field;
    if (!property || !op) return null;

    const byProperty = filter.byProperty(property);
    const text = String(value ?? "");

    switch (op) {
      case "equal":
        return typeof value === "number" ? byProperty.equal(value) : byProperty.equal(text);
      case "not_equal":
        return typeof value === "number" ? byProperty.notEqual(value) : byProperty.notEqual(text);
      case "greater_than":
      case "less_than":
      case "greater_or_equal":
      case "greater_than_or_equal":
      case "less_or_equal":
      case "less_than_or_equal": {
        const comparable = toComparable(value);
        if (comparable === null) return null;
        if (op === "greater_than") return byProperty.greaterThan(comparable);
        if (op === "less_than") return byProperty.lessThan(comparable);
        if (op === "greater_or_equal" || op === "greater_than_or_equal")
          return byProperty.greaterOrEqual(comparable);
        return byProperty.lessOrEqual(comparable);
      }
      case "contains":
        // Weaviate "Like" supports wildcard matching — wrap value in wildcards
        return byProperty.like(`*${text}*`);
      case "not_contains":
        // Not expressible through this client build. v3's Filters.not() serialises
        // into a gRPC Not the server rejects for ANY inner filter
        // ("paths needs to have a uneven number of components ... got []"), and the
        // v2 builder this replaces threw on its negate flag outright ("unrecognized
        // key 'negate'"), so this operator has never filtered anything. Failing
        // loudly beats returning unfiltered rows that look filtered.
        throw new Error(
          `Unsupported filter operator "not_contains" on "${property}": the Weaviate client cannot express a negated Like.`,
        );
      case "is_empty":
      case "is_not_empty":
        // Not supported by this filter surface — skip silently
        return null;
      default:
        return null;
    }
  }
}
