import { Filters, Sorting } from "weaviate-client";
import type { Filter, FilterValue, WeaviateField } from "weaviate-client";
import { asIsoString, asNumber, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import { logInfo } from "../../shared/pipeline-logger";
import type { CollectionMetadata, CollectionRow, DocumentConfig, FilterConfig } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

/**
 * Narrow an arbitrary payload value to something Weaviate can store.
 *
 * Documents arrive as `Record<string, unknown>`; WeaviateField is a closed union,
 * so a value outside it (a function, a symbol, an infinite number) becomes null
 * rather than travelling halfway and failing the whole insert.
 */
const isStringField = (value: WeaviateField): value is string => typeof value === "string";
const isNumberField = (value: WeaviateField): value is number => typeof value === "number";
const isBooleanField = (value: WeaviateField): value is boolean => typeof value === "boolean";
const isDateField = (value: WeaviateField): value is Date => value instanceof Date;
const isNestedField = (value: WeaviateField): value is Record<string, WeaviateField> =>
  typeof value === "object" && value !== null && !(value instanceof Date) && !Array.isArray(value);

/**
 * An array is only storable when every item shares one primitive type — Weaviate
 * has text[]/number[]/boolean[]/date[]/object[], and no tuple type. A mixed array
 * has no representation, so it becomes null instead of a half-typed property.
 */
function toFieldArray(items: unknown[]): WeaviateField {
  const mapped = items.map(toField);
  if (mapped.every(isStringField)) return mapped;
  if (mapped.every(isNumberField)) return mapped;
  if (mapped.every(isBooleanField)) return mapped;
  if (mapped.every(isDateField)) return mapped;
  if (mapped.every(isNestedField)) return mapped;
  return null;
}

function toField(value: unknown): WeaviateField {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return toFieldArray(value);
  if (typeof value === "object") {
    const nested: Record<string, WeaviateField> = {};
    for (const [key, inner] of Object.entries(value)) nested[key] = toField(inner);
    return nested;
  }
  return null;
}

function toProperties(record: Record<string, unknown>): Row {
  const properties: Row = {};
  for (const [key, value] of Object.entries(record)) properties[key] = toField(value);
  return properties;
}

function toCollectionRow(row: GraphQLRow): CollectionRow {
  return {
    uuid: asString(row, "uuid") ?? "",
    tenant_id: asString(row, "tenant_id"),
    name: asString(row, "name") ?? "",
    weaviate_collection_name: asString(row, "weaviate_collection_name") ?? "",
    owner_user_id: asString(row, "owner_user_id"),
    record_count: asNumber(row, "record_count"),
    status: asString(row, "status"),
    embedder_provider: asString(row, "embedder_provider"),
    embedder_model: asString(row, "embedder_model"),
    vector_field: asString(row, "vector_field"),
    metadata_json: asString(row, "metadata_json"),
    created_at: asIsoString(row, "created_at"),
    updated_at: asIsoString(row, "updated_at"),
  };
}

/** Oldest first, so a duplicated registry row resolves to the original. */
function oldestFirst(rows: CollectionRow[]): CollectionRow[] {
  return [...rows].sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
  );
}

/**
 * A value the collection API will accept for an ordering filter.
 *
 * The GraphQL builder used to pass these through as valueString or valueNumber
 * and let the server interpret them. v3 types ordering operators as number | Date
 * only, so a numeric string becomes a number and a date string becomes a Date. A
 * value that is neither is rejected rather than coerced into an accidental date —
 * `new Date("10")` is 2001, not ten.
 */
function toComparable(value: unknown): number | Date | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const asNumber = Number(trimmed);
  if (Number.isFinite(asNumber)) return asNumber;
  const asDate = new Date(trimmed);
  return Number.isNaN(asDate.getTime()) ? null : asDate;
}

function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** field_display_types is a flat { fieldName: displayType } map. */
function parseDisplayTypes(text: string | undefined): Record<string, string> {
  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const types: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") types[key] = value;
  }
  return types;
}

/**
 * field_metadata is stored in two different shapes.
 *
 * The analyser writes an ARRAY of FieldStat objects. updateCollectionMetadata
 * writes back the display DICTIONARY it was handed. The read path assumed the
 * array unconditionally, so the first metadata update made every later read throw
 * "{} is not iterable" — the collection's metadata became unreadable until the
 * row was re-analysed. Both shapes are accepted here, and a dictionary is passed
 * through unchanged so an edit cannot flatten stats it never saw.
 */
function metadataFieldsFrom(parsed: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  if (Array.isArray(parsed)) {
    for (const rawField of parsed) {
      const isObject = typeof rawField === "object" && rawField !== null;
      const record = (isObject ? rawField : {}) as Record<string, unknown>;
      const name = typeof rawField === "string" ? rawField : (record.name ?? rawField);
      const stat: Record<string, unknown> = isObject ? record : { name };
      const inferredType = stat.inferred_type ?? stat.type ?? "text";

      // Build groups from top_values (frequency distribution)
      const groups: Record<string, { value: string; count: number }> = {};
      if (Array.isArray(stat.top_values)) {
        for (let i = 0; i < stat.top_values.length; i++) {
          const tv = stat.top_values[i];
          groups[String(i)] = { value: String(tv.value ?? tv), count: tv.count ?? 0 };
        }
      }

      fields[String(name)] = {
        type: inferredType,
        name,
        description: stat.description ?? "",
        groups,
        mean: stat.mean ?? 0,
        range: [stat.min ?? 0, stat.max ?? 0],
        date_range: [],
        date_mean: "",
        unique_count: stat.unique_count ?? 0,
        null_count: stat.null_count ?? 0,
        sample_text_lengths: stat.sample_text_lengths ?? null,
      };
    }
    return fields;
  }

  if (parsed && typeof parsed === "object") {
    for (const [name, stat] of Object.entries(parsed)) fields[name] = stat;
  }
  return fields;
}

/**
 * Collections: registry rows mapping a tenant's collection to a Weaviate class,
 * its metadata, the paged and semantic reads over it, and the writes that
 * manage the class. The filter builder lives here because its only caller is
 * the paged read.
 */
export class CollectionRepository {
  constructor(private readonly port: WeaviateQueryPort) {}

  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string,
  ): Promise<CollectionRow | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("weaviate_collection_name").equal(weaviateCollectionName),
          collection.filter.byProperty("tenant_id").equal(tenantId),
        ),
      });

      const rows = objects.map((object) => toCollectionRow(object.properties));
      if (rows.length === 0) return null;
      const [oldest] = oldestFirst(rows);
      return oldest ?? null;
    });
  }

  /**
   * Registry row for a collection, by Weaviate class name alone.
   *
   * findCollectionMetadata() needs the tenant id up front, which is exactly the
   * thing callers sometimes don't have (the Data Dashboard button knows the user,
   * not the tenant). The row carries `tenant_id`/`owner_user_id`, so reading it
   * here is how the owning tenant gets discovered.
   */

  async getCollectionRegistryEntry(weaviateCollectionName: string): Promise<CollectionRow | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter
          .byProperty("weaviate_collection_name")
          .equal(weaviateCollectionName),
      });

      const rows = objects.map((object) => toCollectionRow(object.properties));
      if (rows.length === 0) return null;
      const [oldest] = oldestFirst(rows);
      return oldest ?? null;
    });
  }

  /**
   * Create collection metadata
   */

  async createCollectionMetadata(collection: {
    id: string;
    tenant_id: string;
    name: string;
    weaviate_collection_name: string;
    owner_user_id: string;
    embedder_provider: string;
    embedder_model: string;
    vector_field: string;
    metadata_json?: string;
  }): Promise<void> {
    return this.port.retry(async () => {
      logInfo(`   [Weaviate] Creating Collection object:`);
      logInfo(`      ID: ${collection.id}`);
      logInfo(`      Name: ${collection.name}`);
      logInfo(`      Tenant: ${collection.tenant_id}`);
      logInfo(`      Owner: ${collection.owner_user_id}`);
      logInfo(`      Embedder: ${collection.embedder_provider}/${collection.embedder_model}`);

      const result = await (await this.port.v3()).collections.get<Row>("Collection").data.insert({
        properties: {
          uuid: collection.id,
          tenant_id: collection.tenant_id,
          name: collection.name,
          weaviate_collection_name: collection.weaviate_collection_name,
          owner_user_id: collection.owner_user_id,
          record_count: 0,
          embedder_provider: collection.embedder_provider,
          embedder_model: collection.embedder_model,
          vector_field: collection.vector_field,
          status: "analyzed",
          ...(collection.metadata_json ? { metadata_json: collection.metadata_json } : {}),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });

      logInfo(`   [Weaviate] Collection object created with ID: ${result}`);
    });
  }

  /**
   * Update collection metadata (e.g., record count)
   */

  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    try {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(collectionId),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        // data.update is a PATCH (HTTP PATCH). data.replace is the PUT that would
        // wipe tenant_id, name, etc. and make the collection invisible.
        await collection.data.update({
          id: row.uuid,
          properties: {
            record_count: recordCount,
            updated_at: new Date().toISOString(),
          },
        });
      }
    } catch (error) {
      console.warn(
        `Failed to update collection record count: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  /**
   * Update Collection.status and optionally record_count for a given collection name
   */

  async updateCollectionStatus(collectionName: string, status: string): Promise<void> {
    try {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        await collection.data.update({
          id: row.uuid,
          properties: { status, updated_at: new Date().toISOString() },
        });
      }
    } catch (error) {
      console.warn(
        `Failed to update collection status: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Store analysis results
   */

  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.port.retry(async () => {
      logInfo(`   [Weaviate] Querying Collection class for tenant: ${tenantId}`);

      const client = await this.port.v3();
      const collection = client.collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
      });

      const collections = objects.map((object) => toCollectionRow(object.properties));
      logInfo(`   [Weaviate] Query result: ${collections.length} collections found`);

      if (collections.length > 0) {
        logInfo(
          `   [Weaviate] Collections:`,
          collections.map((c) => ({
            name: c.name,
            tenant_id: c.tenant_id,
            uuid: c.uuid,
          })),
        );
      }

      // Enrich each collection with a live object count from the actual data class.
      // The stored record_count is often 0 because the update-after-import silently
      // fails (tokenization mismatch on the uuid field lookup in updateCollectionRecordCount).
      // A live Aggregate query is the only reliable source of truth.
      //
      // The patch needs the object id, which v3 exposes as `uuid` on the fetched
      // object rather than inside _additional — hence indexing into `objects`
      // alongside the mapped rows, which are produced in the same order.
      const enriched = await Promise.all(
        collections.map(async (col, index) => {
          const dataClassName = col.weaviate_collection_name || col.name;
          if (!dataClassName) return col;
          const objectId = objects[index]?.uuid;

          try {
            const aggregate = await client.collections.get<Row>(dataClassName).aggregate.overAll();
            const liveCount = aggregate.totalCount;

            // Patch the stale stored count in the background (fire-and-forget)
            if (liveCount !== (col.record_count ?? 0) && objectId) {
              void collection.data
                .update({
                  id: objectId,
                  properties: {
                    record_count: liveCount,
                    updated_at: new Date().toISOString(),
                  },
                })
                .catch((e: unknown) =>
                  console.warn(
                    `[getTenantCollections] Failed to patch record_count for ${dataClassName}:`,
                    e,
                  ),
                );
            }

            return { ...col, record_count: liveCount };
          } catch {
            // Data class not found or aggregate failed — keep stored count
            return col;
          }
        }),
      );

      return enriched;
    });
  }

  /**
   * Clear the is_default flag on all configs for a tenant except the given configId.
   * Call this before setting a new default to ensure only one config is default at a time.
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
   * Get preprocessed metadata for a collection (stored in Analysis class)
   */

  async getCollectionMetadata(collectionName: string): Promise<CollectionMetadata | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0]?.properties;
      if (!row) return null;

      const fieldDisplayTypes = parseDisplayTypes(asString(row, "field_display_types"));

      // { [fieldName]: MetadataField } dictionary that the frontend MetadataCollection
      // type expects, from whichever shape is stored.
      const fields = metadataFieldsFrom(parseJson(asString(row, "field_metadata")));

      // Build mappings in the format MetadataMappingsEditor expects:
      //   { displayType: { dataFieldName: dataFieldName } }
      // The card key is the display type; each row is a field that maps to that type.
      // (Semantic-role–aware mapping requires a richer LLM prompt and is done via the editor.)
      const mappings: Record<string, Record<string, string>> = {};
      for (const [fieldName, displayType] of Object.entries(fieldDisplayTypes)) {
        const dt = displayType as string;
        if (!mappings[dt]) mappings[dt] = {};
        mappings[dt][fieldName] = fieldName; // data field → same value (passthrough)
      }

      return {
        name: collectionName,
        fields,
        mappings,
        field_display_types: fieldDisplayTypes,
        length: asNumber(row, "field_count") || 0,
        summary: asString(row, "summary") || "",
        named_vectors: [],
        vectorizer: { vectorizer: "none", model: "none" },
      };
    });
  }

  /**
   * Update collection metadata
   */

  async updateCollectionMetadata(
    collectionName: string,
    updates: object,
  ): Promise<CollectionMetadata | null> {
    return this.port.retry(async () => {
      const existing = await this.getCollectionMetadata(collectionName);
      if (!existing) return null;
      const patch = updates as Record<string, unknown>;

      // Re-fetch with id for update
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (!row) return existing;

      const updatedFields = (patch.fields as Record<string, unknown>) || existing.fields;
      const updatedSummary = (patch.summary as string) ?? existing.summary;
      let updatedFieldDisplayTypes = existing.field_display_types ?? {};
      if (patch.field_display_types) {
        updatedFieldDisplayTypes = {
          ...updatedFieldDisplayTypes,
          ...(patch.field_display_types as Record<string, string>),
        };
      }
      // Also accept `mappings` (AnalysisResult shape) as field_display_types
      if (patch.mappings && typeof patch.mappings === "object") {
        updatedFieldDisplayTypes = {
          ...updatedFieldDisplayTypes,
          ...(patch.mappings as Record<string, string>),
        };
      }

      await collection.data.update({
        id: row.uuid,
        properties: {
          field_metadata: JSON.stringify(updatedFields),
          field_display_types: JSON.stringify(updatedFieldDisplayTypes),
          summary: updatedSummary,
        },
      });

      return {
        ...existing,
        fields: updatedFields,
        summary: updatedSummary,
        field_display_types: updatedFieldDisplayTypes,
      };
    });
  }

  /**
   * Delete collection metadata
   */

  async deleteCollectionMetadata(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        await collection.data.deleteById(row.uuid);
      }
    });
  }

  /**
   * Delete the Collection registry object (removes it from the Data page list).
   * Does NOT delete the actual Weaviate data class.
   */

  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 10,
      });

      for (const object of objects) {
        await collection.data.deleteById(object.uuid);
      }
    });
  }

  /**
   * Delete the actual Weaviate data class and all its objects (irreversible).
   */

  async deleteWeaviateClass(className: string): Promise<void> {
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
   * Patch metadata_json on a Collection registry object.
   * Used after file-level delete to update source_files and record_count.
   */

  async updateCollectionMetadataJson(
    collectionName: string,
    newMetadataJson: string,
  ): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (!row) {
        console.warn(
          `[WeaviateService] updateCollectionMetadataJson: no Collection found for "${collectionName}"`,
        );
        return;
      }

      await collection.data.update({
        id: row.uuid,
        properties: { metadata_json: newMetadataJson },
      });

      logInfo(`[WeaviateService] Updated metadata_json for "${collectionName}"`);
    });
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

  /**
   * Get paginated data from any Weaviate collection
   * Mirrors: elysia/util/collection.py paginated_collection()
   */
}
