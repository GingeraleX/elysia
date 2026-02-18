import type { WhereFilter } from "weaviate-ts-client";
import { logInfo } from "../services/pipeline-logger";
import type {
  AnalysisRow,
  CollectionMetadata,
  CollectionRow,
  DocumentConfig,
  FilterConfig,
  SchemaClass,
  SchemaProperty,
  WeaviateDataObject,
  WhereClause,
} from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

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
    tenantId: string
  ): Promise<CollectionRow | null> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["weaviate_collection_name"], operator: "Equal", valueString: weaviateCollectionName },
            { path: ["tenant_id"], operator: "Equal", valueString: tenantId },
          ],
        })
        .withFields("uuid tenant_id name weaviate_collection_name owner_user_id record_count status embedder_provider embedder_model metadata_json created_at _additional { id }")
        .do();

      const rows = (result.data?.Get?.Collection || []) as CollectionRow[];
      if (rows.length === 0) return null;

      rows.sort((a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))
      );
      return rows[0];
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
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["weaviate_collection_name"],
          operator: "Equal",
          valueString: weaviateCollectionName,
        })
        .withFields("uuid tenant_id name weaviate_collection_name owner_user_id record_count status metadata_json created_at _additional { id }")
        .do();

      const rows = (result.data?.Get?.Collection || []) as CollectionRow[];
      if (rows.length === 0) return null;
      rows.sort((a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))
      );
      return rows[0];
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
      
      const result = await this.port.client.data
        .creator()
        .withClassName("Collection")
        .withProperties({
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
        })
        .do();
      
      logInfo(`   [Weaviate] Collection object created with ID: ${result.id}`);
    });
  }

  /**
   * Update collection metadata (e.g., record count)
   */

  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    try {
      // Get collection to find its Weaviate object ID
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: collectionId,
        })
        .withFields("_additional { id }")
        .do();

      const collection = result.data?.Get?.Collection?.[0];
      
      if (collection?._additional?.id) {
        // Use merger (PATCH) not updater (PUT) — updater replaces ALL properties,
        // which would wipe tenant_id, name, etc. and make the collection invisible.
        await this.port.client.data
          .merger()
          .withClassName("Collection")
          .withId(collection._additional.id)
          .withProperties({
            record_count: recordCount,
            updated_at: new Date().toISOString(),
          })
          .do();
      }
    } catch (error) {
      console.warn(`Failed to update collection record count: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Update Collection.status and optionally record_count for a given collection name
   */

  async updateCollectionStatus(collectionName: string, status: string): Promise<void> {
    try {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["weaviate_collection_name"],
          operator: "Equal",
          valueString: collectionName,
        })
        .withFields("_additional { id }")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Collection?.[0];
      if (obj?._additional?.id) {
        await this.port.client.data
          .merger()
          .withClassName("Collection")
          .withId(obj._additional.id)
          .withProperties({ status, updated_at: new Date().toISOString() })
          .do();
      }
    } catch (error) {
      console.warn(`Failed to update collection status: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * Store analysis results
   */

  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.port.retry(async () => {
      logInfo(`   [Weaviate] Querying Collection class for tenant: ${tenantId}`);
      
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["tenant_id"],
          operator: "Equal",
          valueString: tenantId,
        })
        .withFields("uuid tenant_id name weaviate_collection_name owner_user_id record_count status embedder_provider embedder_model metadata_json created_at _additional { id }")
        .do();

      const collections = (result.data?.Get?.Collection || []) as CollectionRow[];
      logInfo(`   [Weaviate] Query result: ${collections.length} collections found`);
      
      if (collections.length > 0) {
        logInfo(`   [Weaviate] Collections:`, collections.map((c) => ({
          name: c.name,
          tenant_id: c.tenant_id,
          uuid: c.uuid
        })));
      }

      // Enrich each collection with a live object count from the actual data class.
      // The stored record_count is often 0 because the update-after-import silently
      // fails (tokenization mismatch on the uuid field lookup in updateCollectionRecordCount).
      // A live Aggregate query is the only reliable source of truth.
      const enriched = await Promise.all(
        collections.map(async (col) => {
          const dataClassName = col.weaviate_collection_name || col.name;
          if (!dataClassName) return col;

          try {
            const aggResult = await this.port.client.graphql
              .aggregate()
              .withClassName(dataClassName)
              .withFields("meta { count }")
              .do();

            const liveCount: number =
              aggResult?.data?.Aggregate?.[dataClassName]?.[0]?.meta?.count ?? col.record_count ?? 0;

            // Patch the stale stored count in the background (fire-and-forget)
            if (liveCount !== (col.record_count ?? 0) && col._additional?.id) {
              this.port.client.data
                .merger()
                .withClassName("Collection")
                .withId(col._additional.id)
                .withProperties({
                  record_count: liveCount,
                  updated_at: new Date().toISOString(),
                })
                .do()
                .catch((e: unknown) =>
                  console.warn(`[getTenantCollections] Failed to patch record_count for ${dataClassName}:`, e)
                );
            }

            return { ...col, record_count: liveCount };
          } catch {
            // Data class not found or aggregate failed — keep stored count
            return col;
          }
        })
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
      let schemaProps: string[] = [];
      // Only single-value text properties are valid for BM25 keyword search.
      // Including non-text fields (numbers, text[], int[]) causes Weaviate to
      // return a query error that is silently caught, resulting in 0 records
      // and the LLM receiving no context to answer questions from the collection.
      let textOnlyProps: string[] = [];
      try {
        const schema = (await this.port.client.schema.classGetter().withClassName(collection_name).do()) as unknown as SchemaClass;
        const allProps: SchemaProperty[] = schema.properties || [];
        schemaProps = allProps.map((p) => p.name);
        textOnlyProps = allProps
          .filter((p) => {
            const dt = Array.isArray(p.dataType) ? p.dataType[0] : p.dataType;
            return dt === "text" || dt === "string";
          })
          .map((p) => p.name);
      } catch {
        schemaProps = [];
        textOnlyProps = [];
      }

      // Build a flat { fieldName: displayLabel } map — matches CollectionDataPayload on the frontend
      const propertiesMap: Record<string, string> = {};
      for (const p of schemaProps) propertiesMap[p] = p;
      const fieldsStr = schemaProps.length > 0 ? schemaProps.join(" ") + " _additional { id }" : "_additional { id }";

      let gqlQuery = this.port.client.graphql
        .get()
        .withClassName(collection_name)
        .withFields(fieldsStr)
        .withLimit(page_size)
        .withOffset(offset);

      if (query && query.trim()) {
        const bm25Props = textOnlyProps.filter((p) => p !== "uuid");
        if (bm25Props.length > 0) {
          gqlQuery = gqlQuery.withBm25({ query, properties: bm25Props });
        }
      }

      // Apply filter_config if provided
      const whereClause = this.buildFilterClause(filter_config);
      if (whereClause) {
        gqlQuery = gqlQuery.withWhere(whereClause as WhereFilter);
      }

      // Apply sorting — the Data page's column headers send sort_on/ascending.
      //
      // These were accepted by this method (and forwarded by the route) but never
      // used, so clicking a header only flipped the arrow: the rows came back in
      // Weaviate's default order every time. Weaviate sorts indexed properties
      // only, so an unknown or nested name is ignored instead of failing the
      // whole query.
      const sortProp =
        opts.sort_on && schemaProps.includes(opts.sort_on) ? opts.sort_on : null;
      if (sortProp) {
        gqlQuery = gqlQuery.withSort([
          { path: [sortProp], order: opts.ascending === false ? "desc" : "asc" },
        ]);
      }

      const result = await gqlQuery.do();
      const items = ((result.data?.Get?.[collection_name] || []) as WeaviateDataObject[]).map((obj) => {
        const { _additional, ...rest } = obj;
        return { ...rest, _uuid: _additional?.id };
      });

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

      // Get schema for field names
      let schemaProps: string[] = [];
      try {
        const schema = (await this.port.client.schema.classGetter().withClassName(collection_name).do()) as unknown as SchemaClass;
        const declared: SchemaProperty[] = Array.isArray(schema.properties) ? schema.properties : [];
        schemaProps = declared.map((p) => p.name);
      } catch {
        schemaProps = [];
      }

      const fieldsStr = schemaProps.length > 0
        ? schemaProps.join(" ") + " _additional { id distance score }"
        : "_additional { id distance score }";

      const result = await this.port.client.graphql
        .get()
        .withClassName(collection_name)
        .withFields(fieldsStr)
        // When a queryVector is provided (collections with vectorizer:"none" + stored vectors),
        // pass it explicitly so Weaviate can use both BM25 + stored vector similarity.
        // Without it, Weaviate degrades to BM25-only for vectorizer:"none" collections.
        .withHybrid(queryVector ? { query, alpha, vector: queryVector } : { query, alpha })
        .withLimit(limit)
        .do();

      const items = ((result.data?.Get?.[collection_name] || []) as WeaviateDataObject[]).map((obj) => {
        const { _additional, ...rest } = obj;
        return {
          ...rest,
          _uuid: _additional?.id,
          _distance: _additional?.distance,
          _score: _additional?.score,
        };
      });

      return { items };
    });
  }

  /**
   * Get a single object by UUID from any Weaviate collection
   */

  async getObjectById(collectionName: string, uuid: string): Promise<{ properties: { name: string; dataType: string }[]; item: Record<string, unknown> } | null> {
    return this.port.retry(async () => {
      try {
        const obj = await this.port.client.data
          .getterById()
          .withClassName(collectionName)
          .withId(uuid)
          .do();

        if (!obj) return null;

        const properties = Object.keys(obj.properties || {}).map((name) => ({ name, dataType: "text" }));
        return { properties, item: { ...obj.properties, _uuid: obj.id } as Record<string, unknown> };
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
      const result = await this.port.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("uuid collection_id tenant_id field_metadata field_display_types summary sample_records field_count analyzed_at")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0] as AnalysisRow | undefined;
      if (!obj) return null;

      let rawFields: unknown[] = [];
      let fieldDisplayTypes: Record<string, string> = {};
      try { rawFields = JSON.parse(obj.field_metadata || "[]") as unknown[]; } catch { /* ignore malformed field_metadata */ }
      try { fieldDisplayTypes = JSON.parse(obj.field_display_types || "{}") as Record<string, string>; } catch { /* ignore malformed field_display_types */ }

      // Transform FieldStat[] array into { [fieldName]: MetadataField } dictionary
      // that the frontend MetadataCollection type expects
      const fields: Record<string, unknown> = {};
      for (const rawField of rawFields) {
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
        length: obj.field_count || 0,
        summary: obj.summary || "",
        named_vectors: [],
        vectorizer: { vectorizer: "none", model: "none" },
      };
    });
  }

  /**
   * Update collection metadata
   */

  async updateCollectionMetadata(collectionName: string, updates: object): Promise<CollectionMetadata | null> {
    return this.port.retry(async () => {
      const existing = await this.getCollectionMetadata(collectionName);
      if (!existing) return null;
      const patch = updates as Record<string, unknown>;

      // Re-fetch with id for update
      const result = await this.port.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id } field_metadata field_display_types summary")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0];
      if (!obj?._additional?.id) return existing;

      const updatedFields = (patch.fields as Record<string, unknown>) || existing.fields;
      const updatedSummary = (patch.summary as string) ?? existing.summary;
      let updatedFieldDisplayTypes = existing.field_display_types ?? {};
      if (patch.field_display_types) {
        updatedFieldDisplayTypes = { ...updatedFieldDisplayTypes, ...(patch.field_display_types as Record<string, string>) };
      }
      // Also accept `mappings` (AnalysisResult shape) as field_display_types
      if (patch.mappings && typeof patch.mappings === "object") {
        updatedFieldDisplayTypes = { ...updatedFieldDisplayTypes, ...(patch.mappings as Record<string, string>) };
      }

      await this.port.client.data
        .merger()
        .withClassName("Analysis")
        .withId(obj._additional.id)
        .withProperties({
          field_metadata: JSON.stringify(updatedFields),
          field_display_types: JSON.stringify(updatedFieldDisplayTypes),
          summary: updatedSummary,
        })
        .do();

      return { ...existing, fields: updatedFields, summary: updatedSummary, field_display_types: updatedFieldDisplayTypes };
    });
  }

  /**
   * Delete collection metadata
   */

  async deleteCollectionMetadata(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id }")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0];
      if (obj?._additional?.id) {
        await this.port.client.data.deleter().withClassName("Analysis").withId(obj._additional.id).do();
      }
    });
  }

  /**
   * Delete the Collection registry object (removes it from the Data page list).
   * Does NOT delete the actual Weaviate data class.
   */

  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({ path: ["weaviate_collection_name"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id }")
        .withLimit(10)
        .do();

      const objects = (result.data?.Get?.Collection || []) as CollectionRow[];
      for (const obj of objects) {
        if (obj._additional?.id) {
          await this.port.client.data
            .deleter()
            .withClassName("Collection")
            .withId(obj._additional.id)
            .do();
        }
      }
    });
  }

  /**
   * Delete the actual Weaviate data class and all its objects (irreversible).
   */

  async deleteWeaviateClass(className: string): Promise<void> {
    try {
      await this.port.client.schema.classDeleter().withClassName(className).do();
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

  async updateCollectionMetadataJson(collectionName: string, newMetadataJson: string): Promise<void> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({ path: ["weaviate_collection_name"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id } metadata_json")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Collection?.[0];
      if (!obj?._additional?.id) {
        console.warn(`[WeaviateService] updateCollectionMetadataJson: no Collection found for "${collectionName}"`);
        return;
      }

      await this.port.client.data
        .merger()
        .withClassName("Collection")
        .withId(obj._additional.id)
        .withProperties({ metadata_json: newMetadataJson })
        .do();

      logInfo(`[WeaviateService] Updated metadata_json for "${collectionName}"`);
    });
  }

  /**
   * Create a document in a tenant collection (with tenant isolation)
   */

  async createDocument(
    config: DocumentConfig,
    tenantId: string,
    documentData: Record<string, unknown>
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
      const result = await this.port.client.data
        .creator()
        .withClassName(collectionName)
        .withProperties(dataWithTenant)
        .do();

      return result;
    });
  }

  /**
   * Save user feedback on a query result
   */

  private buildFilterClause(filterConfig: unknown): WhereClause | null {
    if (!filterConfig) return null;
    const cfg = filterConfig as FilterConfig;

    // Compound filter: { type: "all" | "any", filters: [...] }
    if (cfg.type === "all" || cfg.type === "any") {
      const operator = cfg.type === "all" ? "And" : "Or";
      const operands = (cfg.filters || [])
        .map((f) => this.buildFilterClause(f))
        .filter((clause): clause is WhereClause => clause !== null);
      if (operands.length === 0) return null;
      if (operands.length === 1) return operands[0];
      return { operator, operands };
    }

    // Leaf filter: { property, operator, value }. The frontend's Filter type
    // spells the target `field`, so accept both names.
    const { property: rawProperty, field, operator: op, value } = cfg;
    const property = rawProperty ?? field;
    if (!property || !op) return null;

    const isNumeric = typeof value === "number";
    const valueKey = isNumeric ? "valueNumber" : "valueString";
    const valueVal = isNumeric ? value : String(value ?? "");

    switch (op) {
      case "equal":
        return { path: [property], operator: "Equal", [valueKey]: valueVal };
      case "not_equal":
        return { path: [property], operator: "NotEqual", [valueKey]: valueVal };
      case "greater_than":
        return { path: [property], operator: "GreaterThan", [valueKey]: valueVal };
      case "less_than":
        return { path: [property], operator: "LessThan", [valueKey]: valueVal };
      case "greater_or_equal":
      case "greater_than_or_equal":
        return { path: [property], operator: "GreaterThanEqual", [valueKey]: valueVal };
      case "less_or_equal":
      case "less_than_or_equal":
        return { path: [property], operator: "LessThanEqual", [valueKey]: valueVal };
      case "contains":
        // Weaviate "Like" supports wildcard matching — wrap value in wildcards
        return { path: [property], operator: "Like", valueString: `*${String(value ?? "")}*` };
      case "not_contains":
        // Negate a Like filter using an outer Not (Not is an operator in Weaviate v3 GraphQL)
        return {
          operator: "And",
          operands: [
            { path: [property], operator: "Like", valueString: `*${String(value ?? "")}*` },
          ].map((f) => ({ ...f, negate: true })),
        };
      case "is_empty":
      case "is_not_empty":
        // Not supported by Weaviate v3 TS GraphQL client — skip silently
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
