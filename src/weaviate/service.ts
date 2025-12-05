/**
 * Weaviate Service
 * Initialize schema and manage Weaviate collections
 */

import weaviate from "weaviate-ts-client";
import { WEAVIATE_CLASSES } from "./schemas";
import {
  COLLECTION_PROPERTIES,
  inferDisplayType,
  toDisplayType,
} from "./collectionSchema";
import {
  BackendConfig,
  FrontendConfig,
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
  Settings,
} from "../config/defaults";

/** Extra report columns unpacked from a legacy JSON payload — enough to be useful, not enough to drown the table. */
const MAX_FLATTENED_COLUMNS = 40;

/**
 * How many objects a report may scan to sort a column that only exists inside a
 * legacy JSON payload. Such a column is not in the Weaviate schema, so the
 * database cannot order by it; past this cap the order is best-effort.
 */
const MAX_SORT_SCAN = 2000;

/**
 * Parse a JSON-object string. Legacy collections stored each record as a JSON
 * string in `content` and only some of them carry a `raw_details` payload.
 */
function parseJsonPayload(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Numeric when both sides are numbers, text otherwise (numeric-aware, so 10 > 9). */
function compareReportValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/**
 * Promote the keys of legacy JSON payloads to real, typed report columns.
 *
 * Collections written before the canonical schema existed declare only the six
 * bookkeeping properties, so their report showed `content` as a single opaque
 * JSON blob while the business fields (primary value, dates, names, prices) sat
 * unread inside it. `raw_details` wins over `content` when both carry a key
 * because it is the verbatim extraction result. Mutates `items` in place and
 * returns `{ column: displayType }` for the columns it discovered.
 */
function flattenPayloadColumns(
  items: Record<string, any>[],
  knownColumns: readonly string[]
): Record<string, string> {
  const known = new Set(knownColumns);
  const types: Record<string, string> = {};
  let discovered = 0;

  for (const item of items) {
    for (const source of ["raw_details", "content"]) {
      const payload = parseJsonPayload(item[source]);
      if (!payload) continue;
      for (const [key, value] of Object.entries(payload)) {
        if (known.has(key) || key in types) continue;
        if (discovered >= MAX_FLATTENED_COLUMNS) break;
        types[key] = inferDisplayType(value);
        discovered += 1;
      }
    }
  }

  if (discovered === 0) return types;

  const columns = Object.keys(types);
  for (const item of items) {
    for (const source of ["raw_details", "content"]) {
      const payload = parseJsonPayload(item[source]);
      if (!payload) continue;
      for (const column of columns) {
        // First writer wins: raw_details is visited before content.
        if (item[column] === undefined && payload[column] !== undefined) {
          item[column] = payload[column];
        }
      }
    }
  }

  return types;
}

export class WeaviateService {
  private client: any;
  private weaviateUrl: string;

  constructor(weaviateUrl?: string) {
    // Prefer explicit arg, then WEAVIATE_URL env, then WEAVIATE_HOST env, then fallback
    this.weaviateUrl =
      weaviateUrl ??
      process.env.WEAVIATE_URL ??
      (process.env.WEAVIATE_HOST
        ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT ?? "8080"}`
        : "http://localhost:8080");
    this.client = weaviate.client({
      scheme: this.weaviateUrl.startsWith("https") ? "https" : "http",
      host: this.weaviateUrl.replace(/^https?:\/\//, ""),
    });
  }

  /**
   * Wait for Weaviate to be healthy and responsive
   * Polls the health endpoint until Weaviate is ready
   */
  async waitForWeaviate(maxAttempts: number = 30, delayMs: number = 1000): Promise<void> {
    console.log("🔄 Waiting for Weaviate to be ready...");
    
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(`${this.weaviateUrl}/v1/.well-known/ready`);
        if (response.ok) {
          console.log(`✅ Weaviate is ready (attempt ${attempt}/${maxAttempts})`);
          return;
        }
      } catch (error) {
        if (attempt % 5 === 0) {
          console.log(`⏳ Still waiting for Weaviate... (${attempt}/${maxAttempts})`);
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    
    throw new Error(`Weaviate did not become ready after ${maxAttempts} attempts (${maxAttempts * delayMs}ms)`);
  }

  /**
   * Initialize all Weaviate schema classes with retry logic for cluster stability.
   *
   * TOKENIZATION MIGRATION: If an existing class has text properties that lack
   * tokenization:"field" (required for exact-match filtering on IDs/UUIDs), the
   * class is exported, dropped, recreated with the correct schema, and objects
   * are re-imported. This is the only way to change tokenization in Weaviate —
   * it cannot be altered on an existing property.
   */
  async initializeSchema(): Promise<void> {
    console.log("\n📊 INITIALIZING WEAVIATE SCHEMA");
    console.log("=".repeat(60));

    try {
      await this.waitForWeaviate();
    } catch (error) {
      console.error("❌ Weaviate health check failed:", error);
      throw error;
    }

    const getSchemaWithRetry = async (maxRetries = 5): Promise<any> => {
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          return await this.client.schema.getter().do();
        } catch (error: any) {
          const errorStr = error?.message?.toLowerCase() || error?.toString?.().toLowerCase() || "";
          const isLeaderError = errorStr.includes("leader not found");
          const isConnectionError = errorStr.includes("econnreset") ||
            errorStr.includes("socket") || errorStr.includes("connection");
          if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
            const backoffMs = Math.pow(2, attempt - 1) * 500;
            console.log(`⚠️  ${isLeaderError ? "Leader not found" : "Connection reset"} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, backoffMs));
            continue;
          }
          throw error;
        }
      }
    };

    // Helper: check if any filterable text prop is missing tokenization:"field"
    const needsTokenizationFix = (existingClass: any, desiredProps: any[]): boolean => {
      const existingPropMap: Record<string, any> = {};
      for (const p of (existingClass.properties || [])) {
        existingPropMap[p.name] = p;
      }
      for (const desired of desiredProps) {
        if (!Array.isArray(desired.dataType) || !desired.dataType.includes("text")) continue;
        if (desired.tokenization !== "field") continue; // only care about field-tokenized props
        const existing = existingPropMap[desired.name];
        if (!existing) continue; // missing props handled separately
        if (existing.tokenization !== "field") {
          return true; // mismatch — needs recreation
        }
      }
      return false;
    };

    // Helper: export all objects from a class (paginated)
    const exportObjects = async (className: string): Promise<any[]> => {
      const objects: any[] = [];
      let cursor: string | undefined;
      while (true) {
        try {
          let query = this.client.data.getter().withClassName(className).withLimit(100);
          if (cursor) query = query.withAfter(cursor);
          const res = await query.do();
          const batch: any[] = res.objects || [];
          if (batch.length === 0) break;
          objects.push(...batch);
          cursor = batch[batch.length - 1].id;
          if (batch.length < 100) break;
        } catch {
          break;
        }
      }
      return objects;
    };

    // Helper: re-import exported objects into a (just recreated) class
    const reimportObjects = async (className: string, objects: any[]): Promise<void> => {
      if (objects.length === 0) return;
      // batch in groups of 50
      for (let i = 0; i < objects.length; i += 50) {
        const batch = objects.slice(i, i + 50);
        for (const obj of batch) {
          try {
            await this.client.data
              .creator()
              .withClassName(className)
              .withId(obj.id)              // preserve original Weaviate ID
              .withProperties(obj.properties)
              .do();
          } catch (e: any) {
            console.warn(`  ⚠️  Re-import failed for ${className}/${obj.id}: ${e?.message}`);
          }
        }
      }
    };

    try {
      const existingSchema = await getSchemaWithRetry();
      const existingClassMap: Record<string, any> = {};
      for (const cls of (existingSchema.classes || [])) {
        existingClassMap[cls.class] = cls;
      }

      for (const [, classConfig] of Object.entries(WEAVIATE_CLASSES)) {
        const className = (classConfig as any).name;
        const desiredProps: any[] = (classConfig as any).properties || [];
        const existingClass = existingClassMap[className];

        if (!existingClass) {
          // Fresh create
          console.log(`→ Creating ${className}...`);
          await this.client.schema.classCreator().withClass({
            class: className,
            description: (classConfig as any).description,
            vectorizer: "none",
            vectorIndexType: (classConfig as any).vectorIndexType || "hnsw",
            properties: desiredProps,
          }).do();
          console.log(`✓ ${className} created`);

        } else if (needsTokenizationFix(existingClass, desiredProps)) {
          // Tokenization mismatch — must drop + recreate (Weaviate doesn't allow altering tokenization)
          console.log(`→ ${className}: tokenization mismatch detected — migrating (export → drop → recreate → reimport)...`);
          const exported = await exportObjects(className);
          console.log(`  Exported ${exported.length} objects`);

          await this.client.schema.classDeleter().withClassName(className).do();
          console.log(`  Dropped old ${className} class`);

          await this.client.schema.classCreator().withClass({
            class: className,
            description: (classConfig as any).description,
            vectorizer: "none",
            vectorIndexType: (classConfig as any).vectorIndexType || "hnsw",
            properties: desiredProps,
          }).do();
          console.log(`  Recreated ${className} with correct tokenization`);

          await reimportObjects(className, exported);
          console.log(`✓ ${className} migrated (${exported.length} objects reimported)`);

        } else {
          // Add any new properties that are missing
          const existingPropNames = new Set((existingClass.properties || []).map((p: any) => p.name));
          const missing = desiredProps.filter((p: any) => !existingPropNames.has(p.name));
          if (missing.length > 0) {
            console.log(`→ Migrating ${className}: adding ${missing.map((p: any) => p.name).join(", ")}...`);
            for (const prop of missing) {
              try {
                await this.client.schema.propertyCreator()
                  .withClassName(className)
                  .withProperty(prop)
                  .do();
              } catch (e: any) {
                if (!e?.message?.includes("already exists")) {
                  console.warn(`⚠️  Could not add property ${prop.name} to ${className}: ${e?.message}`);
                }
              }
            }
            console.log(`✓ ${className} migrated`);
          } else {
            console.log(`✓ ${className} already exists (up to date)`);
          }
        }
      }

      console.log("=".repeat(60));
      console.log("✅ SCHEMA INITIALIZATION COMPLETE\n");
    } catch (error) {
      console.error("❌ Schema initialization failed:", error);
      throw error;
    }
  }

  /**
   * Create a tenant in Weaviate
   */
  async createTenant(id: string, name: string, ownerUserId: string): Promise<void> {
    await this.client.data
      .creator()
      .withClassName("Tenant")
      .withProperties({
        uuid: id,
        name,
        owner_user_id: ownerUserId,
        created_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Create a role for a tenant
   */
  async createRole(
    id: string,
    tenantId: string,
    name: string,
    permissions: string[]
  ): Promise<void> {
    await this.client.data
      .creator()
      .withClassName("Role")
      .withProperties({
        uuid: id,
        tenant_id: tenantId,
        name,
        permissions: permissions,  // Pass array directly, not stringified
        created_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Assign user to tenant with role
   */
  async assignUserToTenant(
    userId: string,
    tenantId: string,
    roleId: string
  ): Promise<void> {
    const uuid = `${userId}-${tenantId}`;
    await this.client.data
      .creator()
      .withClassName("UserTenantRole")
      .withProperties({
        uuid,
        user_id: userId,
        tenant_id: tenantId,
        role_id: roleId,
        assigned_at: new Date().toISOString(),
      })
      .do();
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
    record_count?: number;
  }): Promise<void> {
    return this.retryOperation(async () => {
      console.log(`   [Weaviate] Creating Collection object:`);
      console.log(`      ID: ${collection.id}`);
      console.log(`      Name: ${collection.name}`);
      console.log(`      Tenant: ${collection.tenant_id}`);
      console.log(`      Owner: ${collection.owner_user_id}`);
      console.log(`      Embedder: ${collection.embedder_provider}/${collection.embedder_model}`);
      
      const result = await this.client.data
        .creator()
        .withClassName("Collection")
        .withProperties({
          uuid: collection.id,
          tenant_id: collection.tenant_id,
          name: collection.name,
          weaviate_collection_name: collection.weaviate_collection_name,
          owner_user_id: collection.owner_user_id,
          record_count: collection.record_count ?? 0,
          embedder_provider: collection.embedder_provider,
          embedder_model: collection.embedder_model,
          vector_field: collection.vector_field,
          status: "analyzed",
          ...(collection.metadata_json ? { metadata_json: collection.metadata_json } : {}),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .do();
      
      console.log(`   [Weaviate] Collection object created with ID: ${result.id}`);
      return result;
    });
  }

  /**
   * Find the registry row for a data class inside a tenant.
   *
   * A collection can only ever have ONE registry row, but historical import
   * paths created a new row per upload. When duplicates exist we return the
   * oldest one so the uuid stays stable for anyone holding a reference.
   */
  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string
  ): Promise<any | null> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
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

      const rows: any[] = result.data?.Get?.Collection || [];
      if (rows.length === 0) return null;

      rows.sort((a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))
      );
      return rows[0];
    });
  }

  /**
   * Count the live objects of a data class. Returns null when the class does
   * not exist (or the aggregate fails) so callers can fall back to a stored count.
   */
  async countCollectionObjects(className: string): Promise<number | null> {
    try {
      const result = await this.client.graphql
        .aggregate()
        .withClassName(className)
        .withFields("meta { count }")
        .do();
      const count = result?.data?.Aggregate?.[className]?.[0]?.meta?.count;
      return typeof count === "number" ? count : null;
    } catch {
      return null;
    }
  }

  /**
   * Register a collection, reusing the existing registry row when the same
   * data class is imported again. Previously every import created a new row,
   * which is how the Data page ended up with duplicates and stale counts.
   *
   * Returns the uuid of the registry row that was created or updated.
   */
  async upsertCollectionMetadata(collection: {
    id: string;
    tenant_id: string;
    name: string;
    weaviate_collection_name: string;
    owner_user_id: string;
    embedder_provider: string;
    embedder_model: string;
    vector_field: string;
    metadata_json?: string;
    record_count?: number;
  }): Promise<string> {
    const existing = await this.findCollectionMetadata(
      collection.weaviate_collection_name,
      collection.tenant_id
    );

    if (!existing?._additional?.id) {
      await this.createCollectionMetadata(collection);
      return collection.id;
    }

    let prevMeta: Record<string, unknown> = {};
    try { prevMeta = JSON.parse(existing.metadata_json ?? "{}"); } catch { /* keep empty */ }
    let nextMeta: Record<string, unknown> = {};
    try { nextMeta = JSON.parse(collection.metadata_json ?? "{}"); } catch { /* keep empty */ }

    const prevSources = Array.isArray(prevMeta.source_files) ? (prevMeta.source_files as string[]) : [];
    const nextSources = Array.isArray(nextMeta.source_files) ? (nextMeta.source_files as string[]) : [];
    const mergedMeta: Record<string, unknown> = {
      ...prevMeta,
      ...nextMeta,
      source_files: [...new Set([...prevSources, ...nextSources])],
      updated_at: new Date().toISOString(),
    };

    // The live aggregate is the source of truth: a re-import appends objects to
    // the same class, so summing the per-import counts would double-count.
    const liveCount = await this.countCollectionObjects(collection.weaviate_collection_name);
    const recordCount = liveCount ?? collection.record_count ?? 0;
    mergedMeta.record_count = recordCount;

    await this.client.data
      .merger()
      .withClassName("Collection")
      .withId(existing._additional.id)
      .withProperties({
        record_count: recordCount,
        embedder_provider: collection.embedder_provider || existing.embedder_provider || "",
        embedder_model: collection.embedder_model || existing.embedder_model || "",
        metadata_json: JSON.stringify(mergedMeta),
        status: "analyzed",
        updated_at: new Date().toISOString(),
      })
      .do();

    return existing.uuid ?? collection.id;
  }

  /**
   * Update collection metadata (e.g., record count)
   */
  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    try {
      // Get collection to find its Weaviate object ID
      const result = await this.client.graphql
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
        await this.client.data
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
      const result = await this.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["weaviate_collection_name"],
          operator: "Equal",
          valueString: collectionName,
        })
        .withFields("_additional { id }")
        .do();

      // Patch every matching row — duplicate registry rows left behind by the
      // old per-import insert would otherwise stay on the wrong status.
      const rows: any[] = result.data?.Get?.Collection || [];
      for (const row of rows) {
        if (!row?._additional?.id) continue;
        await this.client.data
          .merger()
          .withClassName("Collection")
          .withId(row._additional.id)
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
  async storeAnalysis(analysis: {
    id: string;
    collection_id: string;
    tenant_id: string;
    field_metadata: any;
    summary: string;
    sample_records: any[];
    field_count: number;
    field_display_types?: Record<string, string>;
  }): Promise<void> {
    await this.client.data
      .creator()
      .withClassName("Analysis")
      .withProperties({
        uuid: analysis.id,
        collection_id: analysis.collection_id,
        tenant_id: analysis.tenant_id,
        field_metadata: JSON.stringify(analysis.field_metadata),
        field_display_types: JSON.stringify(analysis.field_display_types ?? {}),
        summary: analysis.summary,
        sample_records: JSON.stringify(analysis.sample_records),
        field_count: analysis.field_count,
        analyzed_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Create upload session
   */
  async createUploadSession(session: {
    id: string;
    tenant_id: string;
    user_id: string;
    file_name: string;
    file_path: string;
    file_size: number;
    collection_name: string;
  }): Promise<void> {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 day expiry

    await this.client.data
      .creator()
      .withClassName("UploadSession")
      .withProperties({
        uuid: session.id,
        tenant_id: session.tenant_id,
        user_id: session.user_id,
        file_name: session.file_name,
        file_path: session.file_path,
        file_size: session.file_size,
        collection_name: session.collection_name,
        status: "pending",
        created_at: new Date().toISOString(),
        expires_at: expiresAt.toISOString(),
      })
      .do();
  }

  /**
   * Get tenant data
   */
  async getTenant(tenantId: string): Promise<any> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Tenant")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: tenantId,
        })
        .withFields("uuid name owner_user_id created_at")
        .do();

      return result.data?.Get?.Tenant?.[0];
    });
  }

  /**
   * Get user's tenants (via UserTenantRole)
   */
  async getUserTenants(userId: string): Promise<any[]> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("UserTenantRole")
        .withWhere({
          path: ["user_id"],
          operator: "Equal",
          valueString: userId,
        })
        .withFields("uuid user_id tenant_id role_id assigned_at")
        .do();

      return result.data?.Get?.UserTenantRole || [];
    });
  }

  /**
   * Get collections for tenant
   */
  async getTenantCollections(tenantId: string): Promise<any[]> {
    return this.retryOperation(async () => {
      console.log(`   [Weaviate] Querying Collection class for tenant: ${tenantId}`);
      
      const result = await this.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({
          path: ["tenant_id"],
          operator: "Equal",
          valueString: tenantId,
        })
        .withFields("uuid tenant_id name weaviate_collection_name owner_user_id record_count status embedder_provider embedder_model metadata_json created_at _additional { id }")
        .do();

      const collections = result.data?.Get?.Collection || [];
      console.log(`   [Weaviate] Query result: ${collections.length} collections found`);

      // Historical import paths created one registry row per upload, so the same
      // data class can appear several times. Collapse those duplicates into the
      // oldest row and keep every source file that was recorded.
      const byCollectionName = new Map<string, any>();
      for (const col of collections as any[]) {
        const key = col.weaviate_collection_name || col.name || col.uuid;
        const existing = byCollectionName.get(key);
        if (!existing) {
          byCollectionName.set(key, col);
          continue;
        }
        const existingIsOlder =
          String(existing.created_at ?? "").localeCompare(String(col.created_at ?? "")) <= 0;
        const older = existingIsOlder ? existing : col;
        const newer = existingIsOlder ? col : existing;

        let olderMeta: Record<string, unknown> = {};
        let newerMeta: Record<string, unknown> = {};
        try { olderMeta = JSON.parse(older.metadata_json ?? "{}"); } catch { /* keep empty */ }
        try { newerMeta = JSON.parse(newer.metadata_json ?? "{}"); } catch { /* keep empty */ }

        const sourceFiles = [
          ...new Set([
            ...(Array.isArray(olderMeta.source_files) ? olderMeta.source_files as string[] : []),
            ...(Array.isArray(newerMeta.source_files) ? newerMeta.source_files as string[] : []),
          ]),
        ];

        byCollectionName.set(key, newer.metadata_json
          ? { ...older, metadata_json: JSON.stringify({ ...olderMeta, ...newerMeta, source_files: sourceFiles }) }
          : older);
      }
      const uniqueCollections = [...byCollectionName.values()];

      console.log(`   [Weaviate] Collections:`, uniqueCollections.map((c: any) => ({
        name: c.name,
        tenant_id: c.tenant_id,
        uuid: c.uuid
      })));

      // Enrich each collection with a live object count from the actual data class.
      // The stored record_count is often 0 because the update-after-import silently
      // fails (tokenization mismatch on the uuid field lookup in updateCollectionRecordCount).
      // A live Aggregate query is the only reliable source of truth.
      const enriched = await Promise.all(
        uniqueCollections.map(async (col: any) => {
          const dataClassName = col.weaviate_collection_name || col.name;
          if (!dataClassName) return col;

          try {
            const aggResult = await this.client.graphql
              .aggregate()
              .withClassName(dataClassName)
              .withFields("meta { count }")
              .do();

            const liveCount: number =
              aggResult?.data?.Aggregate?.[dataClassName]?.[0]?.meta?.count ?? col.record_count ?? 0;

            // Patch the stale stored count in the background (fire-and-forget)
            if (liveCount !== (col.record_count ?? 0) && col._additional?.id) {
              this.client.data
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
   * Resolve the tenant whose collections guest mode shows.
   *
   * `GUEST_TENANT_ID` wins when set; otherwise the tenant owning the most
   * registered collections is used, falling back to the first tenant. This lets
   * the demo corpus be picked automatically without touching the frontend.
   */
  async getShowcaseTenantId(): Promise<string | null> {
    const configured = process.env.GUEST_TENANT_ID?.trim();
    if (configured) return configured;

    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Collection")
        .withFields("tenant_id")
        .withLimit(10_000)
        .do();

      const counts = new Map<string, number>();
      for (const row of (result.data?.Get?.Collection || []) as any[]) {
        const tenantId = row.tenant_id;
        if (!tenantId) continue;
        counts.set(tenantId, (counts.get(tenantId) ?? 0) + 1);
      }

      let best: string | null = null;
      let bestCount = 0;
      for (const [tenantId, count] of counts) {
        if (count > bestCount) {
          best = tenantId;
          bestCount = count;
        }
      }
      if (best) return best;

      const tenants = await this.client.graphql
        .get()
        .withClassName("Tenant")
        .withFields("uuid")
        .withLimit(1)
        .do();
      return (tenants.data?.Get?.Tenant?.[0]?.uuid as string) ?? null;
    });
  }

  /**
   * Resolve the tenant a request should read and write under.
   *
   * Members get their own tenant. A guest has only a device fingerprint, which
   * is in no UserTenantRole, so it falls back to the showcase tenant — the same
   * tenant whose collections guest mode browses. Guest writes stay scoped to
   * that tenant and keyed by the fingerprint, so one visitor never sees another
   * visitor's conversations.
   */
  async resolveTenantForUser(userId: string): Promise<string | null> {
    const tenants = await this.getUserTenants(userId);
    if (tenants && tenants.length > 0) return tenants[0].tenant_id;
    return this.getShowcaseTenantId();
  }

  /**
   * Clear the is_default flag on all configs for a tenant except the given configId.
   * Call this before setting a new default to ensure only one config is default at a time.
   */
  async clearDefaultConfigs(tenantId: string, exceptConfigId: string): Promise<void> {
    return this.retryOperation(async () => {
      const configs = await this.getTenantConfigs(tenantId);
      for (const cfg of configs) {
        if (cfg.uuid !== exceptConfigId && cfg.is_default && cfg._additional?.id) {
          await this.client.data
            .updater()
            .withClassName("TenantConfig")
            .withId(cfg._additional.id)
            .withProperties({ is_default: false })
            .do()
            .catch((e: Error) =>
              console.warn(`[clearDefaultConfigs] Failed to clear default on ${cfg.uuid}:`, e.message)
            );
        }
      }
    });
  }

  /**
   * Get all configs for a tenant, returning BackendConfig list metadata
   */
  async getTenantConfigs(tenantId: string): Promise<any[]> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("TenantConfig")
        .withWhere({
          path: ["tenant_id"],
          operator: "Equal",
          valueString: tenantId,
        })
        .withFields("uuid tenant_id user_id config_name is_default updated_at _additional { id }")
        .do();

      return result.data?.Get?.TenantConfig || [];
    });
  }

  /**
   * Get a single full config (BackendConfig + FrontendConfig) by config UUID
   */
  async getTenantConfig(configId: string): Promise<{ backend: BackendConfig; frontend: FrontendConfig; weaviate_id?: string } | null> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("TenantConfig")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: configId,
        })
        .withFields("uuid tenant_id user_id config_name is_default style agent_description end_goal branch_initialisation settings_json frontend_config_json updated_at created_at _additional { id }")
        .do();

      const raw = result.data?.Get?.TenantConfig?.[0];
      if (!raw) return null;

      let settings = defaultSettings();
      try {
        if (raw.settings_json) {
          const parsed = JSON.parse(raw.settings_json);
          settings = { ...settings, ...parsed };
        }
      } catch {}

      let frontendCfg = defaultFrontendConfig();
      try {
        if (raw.frontend_config_json) {
          const parsed = JSON.parse(raw.frontend_config_json);
          frontendCfg = { ...frontendCfg, ...parsed };
        }
      } catch {}

      const backend: BackendConfig = {
        id: raw.uuid,
        name: raw.config_name || "New Config",
        style: raw.style || "Informative, polite and friendly.",
        agent_description: raw.agent_description || "",
        end_goal: raw.end_goal || "",
        branch_initialisation: raw.branch_initialisation || "one_branch",
        settings,
      };

      return { backend, frontend: frontendCfg, weaviate_id: raw._additional?.id };
    });
  }

  /**
   * Create or update a full tenant config (BackendConfig + FrontendConfig)
   */
  async saveTenantConfig(config: {
    id: string;
    tenant_id: string;
    user_id?: string;
    name?: string;
    is_default?: boolean;
    backend?: Partial<BackendConfig>;
    settings?: Partial<Settings>;
    frontend?: Partial<FrontendConfig>;
  }): Promise<any> {
    return this.retryOperation(async () => {
      const existing = await this.getTenantConfig(config.id);

      // Merge with existing or defaults
      const existingBackend = existing?.backend || defaultBackendConfig(config.id);
      const existingFrontend = existing?.frontend || defaultFrontendConfig();

      const mergedSettings: Settings = {
        ...existingBackend.settings,
        ...(config.backend?.settings || {}),
        ...(config.settings || {}),
      };

      const mergedBackend: BackendConfig = {
        ...existingBackend,
        ...(config.backend || {}),
        id: config.id,
        name: config.name || config.backend?.name || existingBackend.name,
        settings: mergedSettings,
      };

      const mergedFrontend: FrontendConfig = {
        ...existingFrontend,
        ...(config.frontend || {}),
      };

      if (existing?.weaviate_id) {
        // Delete and recreate (Weaviate v3 TS client update approach)
        await this.client.data
          .deleter()
          .withClassName("TenantConfig")
          .withId(existing.weaviate_id)
          .do()
          .catch(() => {});
      }

      const result = await this.client.data
        .creator()
        .withClassName("TenantConfig")
        .withProperties({
          uuid: config.id,
          tenant_id: config.tenant_id,
          user_id: config.user_id || "",
          config_name: mergedBackend.name,
          is_default: config.is_default ?? false,
          style: mergedBackend.style,
          agent_description: mergedBackend.agent_description,
          end_goal: mergedBackend.end_goal,
          branch_initialisation: mergedBackend.branch_initialisation,
          settings_json: JSON.stringify(mergedBackend.settings),
          frontend_config_json: JSON.stringify(mergedFrontend),
          created_at: existing ? undefined : new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .do();

      return result;
    });
  }

  /**
   * Delete a tenant config by its logical UUID
   */
  async deleteTenantConfig(configId: string): Promise<void> {
    return this.retryOperation(async () => {
      const existing = await this.getTenantConfig(configId);
      if (!existing?.weaviate_id) {
        throw new Error(`Config not found: ${configId}`);
      }
      await this.client.data
        .deleter()
        .withClassName("TenantConfig")
        .withId(existing.weaviate_id)
        .do();
    });
  }

  // ============================================
  // FEEDBACK MANAGEMENT
  // ============================================


  // ============================================
  // CONVERSATION / TREE MANAGEMENT
  // ============================================

  /**
   * Get all saved conversations (trees) for a user
   * Returns a map of conversation_id -> { title, last_update_time }
   */
  async getSavedTrees(userId: string, tenantId: string): Promise<Record<string, { title: string; last_update_time: string }>> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["user_id"], operator: "Equal", valueString: userId },
            { path: ["tenant_id"], operator: "Equal", valueString: tenantId },
          ],
        })
        .withFields("uuid title last_update_time")
        .do();

      const conversations = result.data?.Get?.Conversation || [];
      const trees: Record<string, { title: string; last_update_time: string }> = {};

      for (const conv of conversations) {
        trees[conv.uuid] = {
          title: conv.title || "Untitled",
          last_update_time: conv.last_update_time || new Date().toISOString(),
        };
      }

      return trees;
    });
  }

  /**
   * Load a single conversation tree by conversation ID
   * Returns the rebuild data (array of messages)
   */
  async loadTree(userId: string, conversationId: string): Promise<any[]> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["uuid"], operator: "Equal", valueString: conversationId },
            { path: ["user_id"], operator: "Equal", valueString: userId },
          ],
        })
        .withFields("uuid user_id title tree_data _additional { id }")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (!conv) return [];

      try {
        return JSON.parse(conv.tree_data || "[]");
      } catch {
        return [];
      }
    });
  }

  /**
   * Save (create or update) a conversation tree
   */
  async saveTree(
    conversationId: string,
    userId: string,
    tenantId: string,
    title: string,
    treeData: any[]
  ): Promise<void> {
    return this.retryOperation(async () => {
      // Check if conversation already exists
      const existing = await this.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: conversationId,
        })
        .withFields("_additional { id }")
        .do();

      const existingConv = existing.data?.Get?.Conversation?.[0];

      if (existingConv?._additional?.id) {
        // Update: delete and recreate
        await this.client.data
          .deleter()
          .withClassName("Conversation")
          .withId(existingConv._additional.id)
          .do()
          .catch(() => {});
      }

      // Create
      await this.client.data
        .creator()
        .withClassName("Conversation")
        .withProperties({
          uuid: conversationId,
          user_id: userId,
          tenant_id: tenantId,
          title: title,
          tree_data: JSON.stringify(treeData),
          last_update_time: new Date().toISOString(),
          created_at: existingConv ? undefined : new Date().toISOString(),
        })
        .do();
    });
  }

  /**
   * Delete a conversation tree
   */
  async deleteTree(userId: string, conversationId: string): Promise<void> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["uuid"], operator: "Equal", valueString: conversationId },
            { path: ["user_id"], operator: "Equal", valueString: userId },
          ],
        })
        .withFields("_additional { id }")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (conv?._additional?.id) {
        await this.client.data
          .deleter()
          .withClassName("Conversation")
          .withId(conv._additional.id)
          .do();
      }
    });
  }

  // ============================================
  // COLLECTION DATA ACCESS (view, object, metadata)
  // ============================================

  /**
   * Build a Weaviate where-filter from a filter_config object.
   * Mirrors: elysia/util/collection.py paginated_collection() filter logic.
   *
   * Supported leaf operators: equal, not_equal, greater_than, less_than,
   * greater_or_equal, less_or_equal, contains, not_contains
   * Compound: { type: "all" | "any", filters: [...] }
   */
  private buildFilterClause(filterConfig: any): any {
    if (!filterConfig) return null;

    // Compound filter: { type: "all" | "any", filters: [...] }
    if (filterConfig.type === "all" || filterConfig.type === "any") {
      const operator = filterConfig.type === "all" ? "And" : "Or";
      const operands = (filterConfig.filters || [])
        .map((f: any) => this.buildFilterClause(f))
        .filter(Boolean);
      if (operands.length === 0) return null;
      if (operands.length === 1) return operands[0];
      return { operator, operands };
    }

    // Leaf filter: { property, operator, value }
    const { property, operator: op, value } = filterConfig;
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
  async getPaginatedCollectionData(opts: {
    collection_name: string;
    page_size?: number;
    page_number?: number;
    query?: string;
    sort_on?: string;
    ascending?: boolean;
    filter_config?: any;
    /**
     * Unpack the JSON records of legacy collections into extra typed columns.
     * Off by default: the report and the analysis want those columns, while RAG
     * retrieval already reads `content` and would only pay for them twice.
     */
    include_payload_columns?: boolean;
  }): Promise<{ properties: Record<string, string>; items: any[] }> {
    return this.retryOperation(async () => {
      const {
        collection_name,
        page_size = 20,
        page_number = 1,
        query = "",
        sort_on,
        ascending = true,
        filter_config,
      } = opts;
      const includePayloadColumns = opts.include_payload_columns === true;
      const offset = (page_number - 1) * page_size;

      // The class schema is the report's source of truth: it fixes the column order
      // and the type each column renders as (the explorer draws a different icon per
      // type and refuses to sort uuids).
      let schemaFields: { name: string; dataType: string[] }[] = [];
      try {
        const schema = await this.client.schema.classGetter().withClassName(collection_name).do();
        schemaFields = ((schema.properties || []) as any[]).map((p) => ({
          name: p.name as string,
          dataType: (Array.isArray(p.dataType) ? p.dataType : [p.dataType]) as string[],
        }));
      } catch {
        schemaFields = [];
      }
      const schemaProps = schemaFields.map((p) => p.name);
      // Only single-value text properties are valid for BM25 keyword search.
      // Including non-text fields (numbers, text[], int[]) causes Weaviate to
      // return a query error that is silently caught, resulting in 0 records
      // and the LLM receiving no context to answer questions from the collection.
      const textOnlyProps = schemaFields
        .filter((p) => p.dataType[0] === "text" || p.dataType[0] === "string")
        .map((p) => p.name);

      // Canonical columns first (primary_value, category, keywords…), then the rest
      // of the class — so every report reads the same way whatever wrote it.
      const canonicalOrder = COLLECTION_PROPERTIES.map((p) => p.name);
      const orderedProps = [
        ...canonicalOrder.filter((name) => schemaProps.includes(name)),
        ...schemaProps.filter((name) => !canonicalOrder.includes(name)),
      ];

      const fieldsStr = orderedProps.length > 0 ? orderedProps.join(" ") + " _additional { id }" : "_additional { id }";

      // A column unpacked from a payload is not a schema property, so Weaviate
      // cannot order by it: pull a bounded window and sort it ourselves. Before
      // this, clicking such a header did nothing at all.
      const sortIsVirtual = includePayloadColumns && !!sort_on && !schemaProps.includes(sort_on) && !query.trim();
      const fetchLimit = sortIsVirtual ? MAX_SORT_SCAN : page_size;
      const fetchOffset = sortIsVirtual ? 0 : offset;

      let gqlQuery = this.client.graphql
        .get()
        .withClassName(collection_name)
        .withFields(fieldsStr)
        .withLimit(fetchLimit)
        .withOffset(fetchOffset);

      if (query && query.trim()) {
        const bm25Props = textOnlyProps.filter((p) => p !== "uuid");
        if (bm25Props.length > 0) {
          gqlQuery = gqlQuery.withBm25({ query, properties: bm25Props });
        }
      } else if (sort_on && schemaProps.includes(sort_on)) {
        // Sorting used to be accepted and then dropped, so clicking a column header
        // changed nothing. Only declared properties can be sorted server-side.
        gqlQuery = gqlQuery.withSort([{ path: [sort_on], order: ascending ? "asc" : "desc" }]);
      }

      // Apply filter_config if provided
      const whereClause = this.buildFilterClause(filter_config);
      if (whereClause) {
        gqlQuery = gqlQuery.withWhere(whereClause);
      }

      const result = await gqlQuery.do();
      const items = (result.data?.Get?.[collection_name] || []).map((obj: any) => {
        const { _additional, ...rest } = obj;
        const item: Record<string, any> = { ...rest, _uuid: _additional?.id };
        // Legacy rows were written without a record_id; the object id is the only
        // stable identifier they have, and an empty key column looks broken.
        if (!item.record_id) item.record_id = item._uuid;
        return item;
      });

      // { fieldName: displayType } — matches CollectionDataPayload on the frontend
      const fieldTypes: Record<string, string> = {};
      for (const field of schemaFields) fieldTypes[field.name] = toDisplayType(field.dataType);

      // Legacy rows keep the payload as JSON inside `content`; promote those keys to
      // typed columns so the report shows the business fields, not one opaque blob.
      const flattened = includePayloadColumns ? flattenPayloadColumns(items, schemaProps) : {};

      // Column order: canonical fields first, then the rest of the class, then columns
      // that only exist inside a payload — every report reads the same way whatever
      // wrote the collection.
      const properties: Record<string, string> = {};
      const addColumn = (name: string) => {
        if (name in properties) return;
        const type = fieldTypes[name] ?? flattened[name];
        if (type) properties[name] = type;
      };
      for (const name of canonicalOrder) addColumn(name);
      for (const name of schemaProps) addColumn(name);
      for (const name of Object.keys(flattened)) addColumn(name);

      if (!sortIsVirtual) return { properties, items };

      // Virtual sort: the values only exist after unpacking, and empties sink to the
      // end either way so a blank cell never takes the top spot.
      const direction = ascending ? 1 : -1;
      const sorted = [...items].sort((a, b) => {
        const av = a[sort_on!];
        const bv = b[sort_on!];
        const aEmpty = av === null || av === undefined || av === "";
        const bEmpty = bv === null || bv === undefined || bv === "";
        if (aEmpty || bEmpty) return aEmpty && bEmpty ? 0 : aEmpty ? 1 : -1;
        return compareReportValues(av, bv) * direction;
      });

      return { properties, items: sorted.slice(offset, offset + page_size) };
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
  }): Promise<{ items: any[] }> {
    return this.retryOperation(async () => {
      const { collection_name, query, limit = 5, alpha = 0.6, queryVector } = opts;

      // Get schema for field names
      let schemaProps: string[] = [];
      try {
        const schema = await this.client.schema.classGetter().withClassName(collection_name).do();
        schemaProps = (schema.properties || []).map((p: any) => p.name);
      } catch {
        schemaProps = [];
      }

      const fieldsStr = schemaProps.length > 0
        ? schemaProps.join(" ") + " _additional { id distance score }"
        : "_additional { id distance score }";

      const result = await this.client.graphql
        .get()
        .withClassName(collection_name)
        .withFields(fieldsStr)
        // When a queryVector is provided (collections with vectorizer:"none" + stored vectors),
        // pass it explicitly so Weaviate can use both BM25 + stored vector similarity.
        // Without it, Weaviate degrades to BM25-only for vectorizer:"none" collections.
        .withHybrid(queryVector ? { query, alpha, vector: queryVector } : { query, alpha })
        .withLimit(limit)
        .do();

      const items = (result.data?.Get?.[collection_name] || []).map((obj: any) => {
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
  async getObjectById(collectionName: string, uuid: string): Promise<{ properties: Record<string, string>; item: any } | null> {
    return this.retryOperation(async () => {
      try {
        const obj = await this.client.data
          .getterById()
          .withClassName(collectionName)
          .withId(uuid)
          .do();

        if (!obj) return null;

        const item: Record<string, any> = { ...obj.properties, _uuid: obj.id };

        // Same column vocabulary the paginated report uses, so the row detail view
        // and the table agree on names and types.
        const properties: Record<string, string> = {};
        try {
          const schema = await this.client.schema.classGetter().withClassName(collectionName).do();
          for (const p of (schema?.properties || []) as any[]) {
            properties[p.name as string] = toDisplayType(p.dataType);
          }
        } catch {
          // Schema lookup is cosmetic — fall back to the object's own keys below.
        }
        for (const [name, type] of Object.entries(flattenPayloadColumns([item], Object.keys(properties)))) {
          if (!(name in properties)) properties[name] = type;
        }
        if (Object.keys(properties).length === 0) {
          for (const name of Object.keys(item)) {
            properties[name] = toDisplayType(undefined);
          }
        }

        return { properties, item };
      } catch {
        return null;
      }
    });
  }

  /**
   * Get preprocessed metadata for a collection (stored in Analysis class)
   */
  async getCollectionMetadata(collectionName: string): Promise<any | null> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("uuid collection_id tenant_id field_metadata field_display_types summary sample_records field_count analyzed_at")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0];
      if (!obj) return null;

      let rawFields: any[] = [];
      let fieldDisplayTypes: Record<string, string> = {};
      try { rawFields = JSON.parse(obj.field_metadata || "[]"); } catch {}
      try { fieldDisplayTypes = JSON.parse(obj.field_display_types || "{}"); } catch {}

      // Transform FieldStat[] array into { [fieldName]: MetadataField } dictionary
      // that the frontend MetadataCollection type expects
      const fields: Record<string, any> = {};
      for (const f of rawFields) {
        const name = typeof f === "string" ? f : (f.name ?? f);
        const stat = typeof f === "object" ? f : { name };
        const inferredType = stat.inferred_type ?? stat.type ?? "text";

        // Build groups from top_values (frequency distribution)
        const groups: Record<string, { value: string; count: number }> = {};
        if (Array.isArray(stat.top_values)) {
          for (let i = 0; i < stat.top_values.length; i++) {
            const tv = stat.top_values[i];
            groups[String(i)] = { value: String(tv.value ?? tv), count: tv.count ?? 0 };
          }
        }

        fields[name] = {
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
  async updateCollectionMetadata(collectionName: string, updates: any): Promise<any> {
    return this.retryOperation(async () => {
      const existing = await this.getCollectionMetadata(collectionName);
      if (!existing) return null;

      // Re-fetch with id for update
      const result = await this.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id } field_metadata field_display_types summary")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0];
      if (!obj?._additional?.id) return existing;

      const updatedFields = updates.fields || existing.fields;
      const updatedSummary = updates.summary ?? existing.summary;
      let updatedFieldDisplayTypes = existing.field_display_types ?? {};
      if (updates.field_display_types) {
        updatedFieldDisplayTypes = { ...updatedFieldDisplayTypes, ...updates.field_display_types };
      }
      // Also accept `mappings` (AnalysisResult shape) as field_display_types
      if (updates.mappings && typeof updates.mappings === "object") {
        updatedFieldDisplayTypes = { ...updatedFieldDisplayTypes, ...updates.mappings };
      }

      await this.client.data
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
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Analysis")
        .withWhere({ path: ["collection_id"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id }")
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Analysis?.[0];
      if (obj?._additional?.id) {
        await this.client.data.deleter().withClassName("Analysis").withId(obj._additional.id).do();
      }
    });
  }

  /**
   * Delete the Collection registry object (removes it from the Data page list).
   * Does NOT delete the actual Weaviate data class.
   */
  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.retryOperation(async () => {
      const result = await this.client.graphql
        .get()
        .withClassName("Collection")
        .withWhere({ path: ["weaviate_collection_name"], operator: "Equal", valueString: collectionName })
        .withFields("_additional { id }")
        .withLimit(10)
        .do();

      const objects: any[] = result.data?.Get?.Collection || [];
      for (const obj of objects) {
        if (obj._additional?.id) {
          await this.client.data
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
      await this.client.schema.classDeleter().withClassName(className).do();
      console.log(`\u2705 Deleted Weaviate class: ${className}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("not found") || msg.includes("doesn't exist") || msg.includes("404")) {
        console.log(`\u2139\uFE0F  Class ${className} not found (already deleted or never created)`);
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
    return this.retryOperation(async () => {
      const result = await this.client.graphql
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

      await this.client.data
        .merger()
        .withClassName("Collection")
        .withId(obj._additional.id)
        .withProperties({ metadata_json: newMetadataJson })
        .do();

      console.log(`[WeaviateService] Updated metadata_json for "${collectionName}"`);
    });
  }

  /**
   * Create a document in a tenant collection (with tenant isolation)
   */
  async createDocument(
    config: any,
    tenantId: string,
    documentData: any
  ): Promise<any> {
    // Use the collection name from config or from the document's intended collection
    const collectionName = config.weaviateCollectionName || "Documents";
    const tenancyField = config.weaviateTenancyField || "tenant_id";

    // Automatically add tenant_id to document
    const dataWithTenant = {
      ...documentData,
      [tenancyField]: tenantId,
    };

    return this.retryOperation(async () => {
      const result = await this.client.data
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
  async saveFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
    feedback: number;
  }): Promise<void> {
    const { user_id, conversation_id, query_id, feedback } = params;

    // Check if feedback already exists for this query — delete it first to avoid duplicates
    try {
      const existing = await this.client.graphql
        .get()
        .withClassName("Feedback")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["user_id"], operator: "Equal", valueText: user_id },
            { path: ["query_id"], operator: "Equal", valueText: query_id },
          ],
        })
        .withFields("_additional { id }")
        .withLimit(1)
        .do();

      const existingId = existing?.data?.Get?.Feedback?.[0]?._additional?.id;
      if (existingId) {
        await this.client.data.deleter().withClassName("Feedback").withId(existingId).do();
      }
    } catch {
      // ignore — just proceed to create
    }

    await this.client.data
      .creator()
      .withClassName("Feedback")
      .withProperties({
        uuid: `${user_id}-${conversation_id}-${query_id}`,
        user_id,
        conversation_id,
        query_id,
        feedback,
        created_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Delete user feedback for a specific query
   */
  async deleteFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }): Promise<void> {
    const { user_id, query_id } = params;

    const result = await this.client.graphql
      .get()
      .withClassName("Feedback")
      .withWhere({
        operator: "And",
        operands: [
          { path: ["user_id"], operator: "Equal", valueText: user_id },
          { path: ["query_id"], operator: "Equal", valueText: query_id },
        ],
      })
      .withFields("_additional { id }")
      .withLimit(1)
      .do();

    const id = result?.data?.Get?.Feedback?.[0]?._additional?.id;
    if (id) {
      await this.client.data.deleter().withClassName("Feedback").withId(id).do();
    }
  }

  /**
   * Get aggregated feedback metadata for a user
   * Returns total count, breakdown by value, and breakdown by date
   */
  async getFeedbackMetadata(userId: string): Promise<{
    total_feedback: number;
    feedback_by_value: { positive: number; negative: number; superpositive: number };
    feedback_by_date: Record<string, { mean: number; count: number; positive: number; negative: number; superpositive: number }>;
  }> {
    // Fetch all feedback records for this user
    const result = await this.client.graphql
      .get()
      .withClassName("Feedback")
      .withWhere({
        path: ["user_id"],
        operator: "Equal",
        valueText: userId,
      })
      .withFields("feedback created_at _additional { id }")
      .withLimit(10000)
      .do();

    const items: Array<{ feedback: number; created_at: string }> =
      result?.data?.Get?.Feedback || [];

    const feedback_by_value = { positive: 0, negative: 0, superpositive: 0 };
    const feedback_by_date: Record<string, { mean: number; count: number; positive: number; negative: number; superpositive: number; sum: number }> = {};

    for (const item of items) {
      const val = item.feedback ?? 0;
      if (val === 2) feedback_by_value.superpositive++;
      else if (val === 1) feedback_by_value.positive++;
      else if (val <= 0) feedback_by_value.negative++;

      // Group by day
      const day = item.created_at ? item.created_at.split("T")[0] : "unknown";
      if (!feedback_by_date[day]) {
        feedback_by_date[day] = { mean: 0, count: 0, positive: 0, negative: 0, superpositive: 0, sum: 0 };
      }
      const d = feedback_by_date[day];
      d.count++;
      d.sum += val;
      if (val === 2) d.superpositive++;
      else if (val === 1) d.positive++;
      else if (val <= 0) d.negative++;
      d.mean = d.sum / d.count;
    }

    // Strip internal sum field
    const cleaned: Record<string, { mean: number; count: number; positive: number; negative: number; superpositive: number }> = {};
    for (const [day, data] of Object.entries(feedback_by_date)) {
      const { sum: _sum, ...rest } = data;
      cleaned[day] = rest;
    }

    return {
      total_feedback: items.length,
      feedback_by_value,
      feedback_by_date: cleaned,
    };
  }

  /**
   * Private helper: Retry a Weaviate operation with exponential backoff
   * Handles "leader not found" and connection errors in clustered Weaviate
   */
  private async retryOperation<T>(
    operation: () => Promise<T>,
    maxRetries: number = 3
  ): Promise<T> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error: any) {
        const errorStr = error?.message?.toLowerCase() || error?.toString?.().toLowerCase() || "";
        const isLeaderError = errorStr.includes("leader not found");
        const isConnectionError = errorStr.includes("econnreset") || 
                                 errorStr.includes("socket") || 
                                 errorStr.includes("connection");
        
        if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
          const backoffMs = Math.pow(2, attempt - 1) * 300; // Exponential backoff: 300ms, 600ms, 1.2s
          const reason = isLeaderError ? "Leader error" : "Connection error";
          console.log(`⚠️  Weaviate ${reason} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          continue;
        }
        
        throw error;
      }
    }
    throw new Error("Max retries exceeded");
  }
}

