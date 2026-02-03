/**
 * Weaviate Service
 * Initialize schema and manage Weaviate collections
 */

import weaviate from "weaviate-ts-client";
import type { WeaviateClient, WhereFilter, Property } from "weaviate-ts-client";
import { WEAVIATE_CLASSES } from "./schemas";
import type {
  BackendConfig,
  FrontendConfig,
  Settings} from "../config/defaults";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings
} from "../config/defaults";
import { logInfo } from "../services/pipeline-logger";

/**
 * Owner of the nightly showcase fixtures.
 *
 * tools/enviria/showcase-seed.mjs rewrites three demo conversations under this
 * synthetic guest id after the nightly wipe. History is keyed by device
 * fingerprint, so those rows belong to nobody in particular and no visitor would
 * ever see them: each guest receives a copy on their first load
 * (seedShowcaseForGuest), which is also what puts an empty "New Conversation"
 * at the top of their sidebar. Non-UUID on purpose — the nightly reset treats it
 * as a guest and removes it, so stale fixtures never accumulate.
 */
const SHOWCASE_FIXTURE_USER_ID = process.env.SHOWCASE_SEED_USER_ID?.trim() || "7b41d9c2f0a84e63b5d1c8a2e9f47036";

const UUID_USER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Real accounts have UUID ids; guests and the fixture owner are 32-hex device ids. */
function isGuestIdentity(userId: string): boolean {
  const id = String(userId ?? "").trim();
  return id.length > 0 && !UUID_USER_RE.test(id) && id !== SHOWCASE_FIXTURE_USER_ID;
}

/** Lower-cased message of an unknown thrown value, for retry classification. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.toLowerCase();
  return String(error ?? "").toLowerCase();
}

// ─── Weaviate row / result shapes ────────────────────────────────────────────
// The GraphQL builders in weaviate-ts-client return `Promise<any>`, and the
// schema types model `properties` as an open object while the server really
// returns an array. These interfaces describe the runtime shapes the service
// reads, so callers get real types instead of `any`.

/** Metadata Weaviate attaches to a GraphQL row under `_additional`. */
interface WeaviateAdditional {
  id?: string;
  distance?: number;
  score?: number;
}

/** A property definition inside a Weaviate class schema. */
interface SchemaProperty {
  name: string;
  dataType?: string | string[];
  tokenization?: string;
  description?: string;
  [key: string]: unknown;
}

/** A Weaviate class as the schema API really returns it (properties is an array). */
interface SchemaClass {
  class?: string;
  name?: string;
  description?: string;
  vectorIndexType?: string;
  properties?: SchemaProperty[];
  [key: string]: unknown;
}

/** Envelope returned by the schema getter. */
interface SchemaResponse {
  classes?: SchemaClass[];
}

/** A class definition declared in WEAVIATE_CLASSES. */
interface ClassDefinition {
  name: string;
  description?: string;
  vectorIndexType?: string;
  properties: SchemaProperty[];
}

/** An exported Weaviate data object (used by the tokenization migration). */
interface ExportedObject {
  id: string;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A data object row read back from a GraphQL Get. */
interface WeaviateDataObject {
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** A stored Collection registry row. */
interface CollectionRow {
  uuid?: string;
  tenant_id?: string;
  name: string;
  weaviate_collection_name: string;
  owner_user_id?: string;
  record_count?: number;
  status?: string;
  embedder_provider?: string;
  embedder_model?: string;
  vector_field?: string;
  metadata_json?: string;
  created_at?: string;
  updated_at?: string;
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** A stored Tenant row. */
interface TenantRow {
  uuid?: string;
  name?: string;
  owner_user_id?: string;
  created_at?: string;
  [key: string]: unknown;
}

/** A UserTenantRole membership row; tenant_id is always present at runtime. */
interface UserTenantRoleRow {
  uuid?: string;
  user_id?: string;
  tenant_id: string;
  role_id?: string;
  assigned_at?: string;
  [key: string]: unknown;
}

/** A TenantConfig registry row (list metadata). */
interface TenantConfigRow {
  uuid?: string;
  tenant_id?: string;
  user_id?: string;
  config_name?: string;
  is_default?: boolean;
  updated_at?: string;
  created_at?: string;
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** A stored Conversation row (matches the shape diagnostics.ts consumes). */
interface ConversationRow {
  uuid: string;
  user_id: string;
  tenant_id?: string | null;
  title?: string | null;
  tree_data?: unknown;
  last_update_time?: string;
  created_at?: string;
  [key: string]: unknown;
}

/** One turn of a stored conversation transcript. */
interface Turn {
  query_id?: string;
  role?: string;
  type?: string;
  content?: string;
  text?: string;
  timestamp?: string;
  duration_ms?: number;
  base_model?: string;
  complex_model?: string;
  tool?: string;
  reasoning?: string;
  collections?: unknown;
  [key: string]: unknown;
}

/** A stored Analysis (collection metadata) row. */
interface AnalysisRow {
  uuid?: string;
  collection_id?: string;
  tenant_id?: string;
  field_metadata?: string;
  field_display_types?: string;
  summary?: string;
  sample_records?: string;
  field_count?: number;
  analyzed_at?: string;
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** A stored Feedback (vote) row. */
interface FeedbackRow {
  user_id: string;
  conversation_id: string;
  query_id: string;
  tenant_id?: string | null;
  feedback?: number;
  created_at?: string;
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** The Analysis-derived metadata blob returned to the Data Dashboard. */
interface CollectionMetadata {
  name: string;
  fields: Record<string, unknown>;
  mappings: Record<string, Record<string, string>>;
  field_display_types: Record<string, string>;
  length: number;
  summary: string;
  named_vectors: unknown[];
  vectorizer: { vectorizer: string; model: string };
}

/** One row of the evaluation board — a vote joined back to its transcript. */
interface FeedbackListItem {
  _uuid?: string;
  user_id?: string;
  conversation_id?: string;
  query_id?: string;
  feedback: number;
  feedback_date: string;
  user_prompt: string;
  assistant_response: string;
  conversation_history: { role?: string; content: string }[];
  time_taken_seconds: number | null;
  base_lm_used: string | null;
  complex_lm_used: string | null;
  route: string[];
  reasoning: string;
  collections: unknown;
  tasks_completed: unknown[];
  action_information: unknown[];
}

/** A leaf or compound filter as sent by the Data page. */
interface FilterConfig {
  type?: string;
  filters?: FilterConfig[];
  property?: string;
  field?: string;
  operator?: string;
  value?: unknown;
  [key: string]: unknown;
}

/** A Weaviate GraphQL where-clause built from a FilterConfig. */
type WhereClause = Record<string, unknown>;

/** Config passed to createDocument to resolve the target collection. */
interface DocumentConfig {
  weaviateCollectionName?: string;
  weaviateTenancyField?: string;
  [key: string]: unknown;
}

export class WeaviateService {
  private client: WeaviateClient;
  private weaviateUrl: string;
  /** Guests whose showcase rows are being written right now (two tabs, one seed). */
  private showcaseSeeding = new Set<string>();

  constructor(weaviateUrl?: string, client?: WeaviateClient) {
    // Prefer explicit arg, then WEAVIATE_URL env, then WEAVIATE_HOST env, then fallback
    this.weaviateUrl =
      weaviateUrl ??
      process.env.WEAVIATE_URL ??
      (process.env.WEAVIATE_HOST
        ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT ?? "8080"}`
        : "http://localhost:8080");
    // Injection seam: an explicit client lets a test exercise the real query
    // builders — and therefore the inline `tenant_id` predicate every read
    // carries — without a running Weaviate. Production always passes one
    // argument and gets the networked client below.
    this.client =
      client ??
      weaviate.client({
        scheme: this.weaviateUrl.startsWith("https") ? "https" : "http",
        host: this.weaviateUrl.replace(/^https?:\/\//, ""),
      });
  }

  /**
   * Wait for Weaviate to be healthy and responsive
   * Polls the health endpoint until Weaviate is ready
   */
  async waitForWeaviate(maxAttempts: number = 30, delayMs: number = 1000): Promise<void> {
    logInfo("🔄 Waiting for Weaviate to be ready...");
    
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(`${this.weaviateUrl}/v1/.well-known/ready`);
        if (response.ok) {
          logInfo(`✅ Weaviate is ready (attempt ${attempt}/${maxAttempts})`);
          return;
        }
      } catch {
        if (attempt % 5 === 0) {
          logInfo(`⏳ Still waiting for Weaviate... (${attempt}/${maxAttempts})`);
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
    logInfo("\n📊 INITIALIZING WEAVIATE SCHEMA");
    logInfo("=".repeat(60));

    try {
      await this.waitForWeaviate();
    } catch (error) {
      console.error("❌ Weaviate health check failed:", error);
      throw error;
    }

    const getSchemaWithRetry = async (maxRetries = 5): Promise<SchemaResponse> => {
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          return (await this.client.schema.getter().do()) as unknown as SchemaResponse;
        } catch (error: unknown) {
          const errorStr = errorMessage(error);
          const isLeaderError = errorStr.includes("leader not found");
          const isConnectionError = errorStr.includes("econnreset") ||
            errorStr.includes("socket") || errorStr.includes("connection");
          if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
            const backoffMs = Math.pow(2, attempt - 1) * 500;
            logInfo(`⚠️  ${isLeaderError ? "Leader not found" : "Connection reset"} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, backoffMs));
            continue;
          }
          throw error;
        }
      }
      throw new Error("Max schema retries exceeded");
    };

    // Helper: check if any filterable text prop is missing tokenization:"field"
    const needsTokenizationFix = (existingClass: SchemaClass, desiredProps: SchemaProperty[]): boolean => {
      const existingPropMap: Record<string, SchemaProperty> = {};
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
    const exportObjects = async (className: string): Promise<ExportedObject[]> => {
      const objects: ExportedObject[] = [];
      let cursor: string | undefined;
      for (;;) {
        try {
          let query = this.client.data.getter().withClassName(className).withLimit(100);
          if (cursor) query = query.withAfter(cursor);
          const res = await query.do();
          const batch = (res.objects || []) as unknown as ExportedObject[];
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
    const reimportObjects = async (className: string, objects: ExportedObject[]): Promise<void> => {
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
              .withProperties(obj.properties ?? {})
              .do();
          } catch (e: unknown) {
            console.warn(`  ⚠️  Re-import failed for ${className}/${obj.id}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    };

    try {
      const existingSchema = await getSchemaWithRetry();
      const existingClassMap: Record<string, SchemaClass> = {};
      for (const cls of (existingSchema.classes || [])) {
        if (cls.class) existingClassMap[cls.class] = cls;
      }

      for (const [, rawConfig] of Object.entries(WEAVIATE_CLASSES)) {
        const classConfig = rawConfig as unknown as ClassDefinition;
        const className = classConfig.name;
        const desiredProps: SchemaProperty[] = classConfig.properties || [];
        const existingClass = existingClassMap[className];

        if (!existingClass) {
          // Fresh create
          logInfo(`→ Creating ${className}...`);
          await this.client.schema.classCreator().withClass({
            class: className,
            description: classConfig.description,
            vectorizer: "none",
            vectorIndexType: classConfig.vectorIndexType || "hnsw",
            properties: desiredProps,
          }).do();
          logInfo(`✓ ${className} created`);

        } else if (needsTokenizationFix(existingClass, desiredProps)) {
          // Tokenization mismatch — must drop + recreate (Weaviate doesn't allow altering tokenization)
          logInfo(`→ ${className}: tokenization mismatch detected — migrating (export → drop → recreate → reimport)...`);
          const exported = await exportObjects(className);
          logInfo(`  Exported ${exported.length} objects`);

          await this.client.schema.classDeleter().withClassName(className).do();
          logInfo(`  Dropped old ${className} class`);

          await this.client.schema.classCreator().withClass({
            class: className,
            description: classConfig.description,
            vectorizer: "none",
            vectorIndexType: classConfig.vectorIndexType || "hnsw",
            properties: desiredProps,
          }).do();
          logInfo(`  Recreated ${className} with correct tokenization`);

          await reimportObjects(className, exported);
          logInfo(`✓ ${className} migrated (${exported.length} objects reimported)`);

        } else {
          // Add any new properties that are missing
          const existingPropNames = new Set((existingClass.properties || []).map((p) => p.name));
          const missing = desiredProps.filter((p) => !existingPropNames.has(p.name));
          if (missing.length > 0) {
            logInfo(`→ Migrating ${className}: adding ${missing.map((p) => p.name).join(", ")}...`);
            for (const prop of missing) {
              try {
                await this.client.schema.propertyCreator()
                  .withClassName(className)
                  .withProperty(prop as unknown as Property)
                  .do();
              } catch (e: unknown) {
                if (!(e instanceof Error) || !e.message.includes("already exists")) {
                  console.warn(`⚠️  Could not add property ${prop.name} to ${className}: ${e instanceof Error ? e.message : String(e)}`);
                }
              }
            }
            logInfo(`✓ ${className} migrated`);
          } else {
            logInfo(`✓ ${className} already exists (up to date)`);
          }
        }
      }

      logInfo("=".repeat(60));
      logInfo("✅ SCHEMA INITIALIZATION COMPLETE\n");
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
   * Look up the registry row for a data class inside one tenant.
   * Returns the oldest row when history left duplicates behind, or null.
   */
  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string
  ): Promise<CollectionRow | null> {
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
    return this.retryOperation(async () => {
      const result = await this.client.graphql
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
    return this.retryOperation(async () => {
      logInfo(`   [Weaviate] Creating Collection object:`);
      logInfo(`      ID: ${collection.id}`);
      logInfo(`      Name: ${collection.name}`);
      logInfo(`      Tenant: ${collection.tenant_id}`);
      logInfo(`      Owner: ${collection.owner_user_id}`);
      logInfo(`      Embedder: ${collection.embedder_provider}/${collection.embedder_model}`);
      
      const result = await this.client.data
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
        .withLimit(1)
        .do();

      const obj = result.data?.Get?.Collection?.[0];
      if (obj?._additional?.id) {
        await this.client.data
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
  async storeAnalysis(analysis: {
    id: string;
    collection_id: string;
    tenant_id: string;
    field_metadata: unknown;
    summary: string;
    sample_records: unknown[];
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
  async getTenant(tenantId: string): Promise<TenantRow | undefined> {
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

      return result.data?.Get?.Tenant?.[0] as TenantRow | undefined;
    });
  }

  /**
   * Get user's tenants (via UserTenantRole)
   */
  async getUserTenants(userId: string): Promise<UserTenantRoleRow[]> {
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

      return (result.data?.Get?.UserTenantRole || []) as UserTenantRoleRow[];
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
      for (const row of (result.data?.Get?.Collection || []) as CollectionRow[]) {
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
   * Get collections for tenant
   */
  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.retryOperation(async () => {
      logInfo(`   [Weaviate] Querying Collection class for tenant: ${tenantId}`);
      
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
  async getTenantConfigs(tenantId: string): Promise<TenantConfigRow[]> {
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

      return (result.data?.Get?.TenantConfig || []) as TenantConfigRow[];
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
      } catch { /* ignore malformed settings_json */ }

      let frontendCfg = defaultFrontendConfig();
      try {
        if (raw.frontend_config_json) {
          const parsed = JSON.parse(raw.frontend_config_json);
          frontendCfg = { ...frontendCfg, ...parsed };
        }
      } catch { /* ignore malformed frontend_config_json */ }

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
  }): Promise<unknown> {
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
    const trees = await this.readSavedTrees(userId, tenantId);

    // A visitor lands here with nothing of their own. Copy the nightly demo in
    // rather than leaving the sidebar empty, and read the list back so the
    // copies are returned by this same call.
    if (Object.keys(trees).length > 0 || !isGuestIdentity(userId)) return trees;

    const seeded = await this.seedShowcaseForGuest(userId, tenantId).catch((err) => {
      console.warn("[showcase] seeding failed — guest sees an empty list:", err instanceof Error ? err.message : err);
      return false;
    });
    return seeded ? this.readSavedTrees(userId, tenantId) : trees;
  }

  private async readSavedTrees(userId: string, tenantId: string): Promise<Record<string, { title: string; last_update_time: string }>> {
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
   * Copy the showcase fixtures into a guest's own history.
   *
   * Copies rather than shared rows: a shared row would be stolen by the first
   * guest who keeps chatting (saveTree replaces by conversation id), and would
   * show up as somebody else's history to everyone else. After copying, the
   * guest owns normal rows — rename, delete, continue, and the nightly reset
   * wipes them like any other guest conversation.
   */
  private async seedShowcaseForGuest(userId: string, tenantId: string): Promise<boolean> {
    if (this.showcaseSeeding.has(userId)) return false;
    this.showcaseSeeding.add(userId);

    try {
      const fixtures = (
        await this.listConversations({ tenantId, userId: SHOWCASE_FIXTURE_USER_ID, limit: 50 })
      ).filter((row) => Array.isArray(row?.tree_data) || String(row?.tree_data ?? "[]").trim() !== "[]");

      if (fixtures.length === 0) return false;

      for (const fixture of fixtures) {
        const turns = this.cloneTurns(fixture.tree_data);
        if (turns.length === 0) continue;
        await this.createConversationRow({
          conversationId: crypto.randomUUID(),
          userId,
          tenantId,
          title: fixture.title || "Conversation",
          turns,
          // Keep the fixture's timestamps so the empty conversation below stays
          // the most recent entry — the app opens the newest conversation.
          createdAt: fixture.created_at || new Date().toISOString(),
          lastUpdateTime: fixture.last_update_time || new Date().toISOString(),
        });
      }

      const now = new Date().toISOString();
      await this.createConversationRow({
        conversationId: crypto.randomUUID(),
        userId,
        tenantId,
        title: "New Conversation",
        turns: [],
        createdAt: now,
        lastUpdateTime: now,
      });

      logInfo(`[showcase] seeded ${fixtures.length} demo conversations + empty chat for guest ${userId.slice(0, 8)}…`);
      return true;
    } finally {
      this.showcaseSeeding.delete(userId);
    }
  }

  /** Deep-enough copy of a transcript: fresh query ids, everything else verbatim. */
  private cloneTurns(raw: unknown): Turn[] {
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(parsed)) return [];

    const ids = new Map<string, string>();
    return (parsed as unknown[]).map((turn) => {
      if (!turn || typeof turn !== "object") return turn as Turn;
      const record = turn as Turn;
      const oldId = String(record.query_id ?? "");
      if (!oldId) return { ...record };
      if (!ids.has(oldId)) ids.set(oldId, crypto.randomUUID());
      // The prompt and its answer share one query id; a vote is joined on it.
      return { ...record, query_id: ids.get(oldId) };
    });
  }

  /** Create a conversation row with explicit timestamps (saveTree stamps "now"). */
  private async createConversationRow(row: {
    conversationId: string;
    userId: string;
    tenantId: string;
    title: string;
    turns: unknown[];
    createdAt: string;
    lastUpdateTime: string;
  }): Promise<void> {
    await this.client.data
      .creator()
      .withClassName("Conversation")
      .withProperties({
        uuid: row.conversationId,
        user_id: row.userId,
        tenant_id: row.tenantId,
        title: row.title,
        tree_data: JSON.stringify(row.turns),
        last_update_time: row.lastUpdateTime,
        created_at: row.createdAt,
      })
      .do();
  }

  /**
   * List stored conversations for diagnostics (all tenants by default).
   *
   * Unlike getSavedTrees (which is scoped to one user and returns metadata
   * only), this returns the raw transcripts so the audit can tell whether a
   * turn still carries the metadata the flow view rebuilds from.
   */
  async listConversations(opts: {
    tenantId?: string;
    userId?: string;
    limit?: number;
  } = {}): Promise<ConversationRow[]> {
    const operands: WhereFilter[] = [];
    if (opts.tenantId) {
      operands.push({ path: ["tenant_id"], operator: "Equal", valueString: opts.tenantId });
    }
    if (opts.userId) {
      operands.push({ path: ["user_id"], operator: "Equal", valueString: opts.userId });
    }

    let query = this.client.graphql.get().withClassName("Conversation");
    if (operands.length === 1) query = query.withWhere(operands[0]);
    else if (operands.length > 1) query = query.withWhere({ operator: "And", operands });

    const result = await query
      .withFields("uuid user_id tenant_id title last_update_time tree_data")
      .withLimit(Math.min(opts.limit ?? 200, 5000))
      .do();

    return (result.data?.Get?.Conversation ?? []) as ConversationRow[];
  }

  /**
   * Title + transcript in one round-trip.
   *
   * The chat pipeline needs both before it can write a turn: the title to keep
   * it stable across turns (rather than renaming the conversation after every
   * message) and the transcript to append to.
   */
  async loadConversationMeta(
    userId: string,
    conversationId: string
  ): Promise<{ title: string; rebuild: Turn[] }> {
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
        .withFields("title tree_data")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (!conv) return { title: "", rebuild: [] };

      let rebuild: Turn[] = [];
      try {
        const parsed = JSON.parse(conv.tree_data || "[]");
        rebuild = Array.isArray(parsed) ? (parsed as Turn[]) : [];
      } catch {
        rebuild = [];
      }
      return { title: conv.title || "", rebuild };
    });
  }

  /**
   * Load a single conversation tree by conversation ID
   * Returns the rebuild data (array of messages)
   */
  async loadTree(userId: string, conversationId: string): Promise<Turn[]> {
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
        return JSON.parse(conv.tree_data || "[]") as Turn[];
      } catch {
        return [];
      }
    });
  }

  /**
   * Load a conversation transcript by conversation id alone.
   *
   * A conversation can be rated from a second identity — a guest asks, then
   * signs in in the same browser and votes — but the transcript is stored under
   * the identity that asked. Matching on the uuid (unique, generated by the
   * client) recovers the turns in that case.
   */
  private async loadTreeById(conversationId: string): Promise<Turn[]> {
    try {
      const result = await this.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({ path: ["uuid"], operator: "Equal", valueString: conversationId })
        .withFields("tree_data")
        .withLimit(1)
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (!conv?.tree_data) return [];
      const parsed = JSON.parse(conv.tree_data);
      return Array.isArray(parsed) ? (parsed as Turn[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * Save (create or update) a conversation tree
   */
  async saveTree(
    conversationId: string,
    userId: string,
    tenantId: string,
    title: string,
    treeData: unknown[]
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
        .withFields("tree_data _additional { id }")
        .do();

      const existingConv = existing.data?.Get?.Conversation?.[0];

      // A title-only save (the inline rename sends an empty rebuild array) must
      // not wipe the transcript: the evaluation view joins every vote back to
      // these turns to show the prompt and the answer that was rated.
      let nextTreeData = Array.isArray(treeData) ? treeData : [];
      if (nextTreeData.length === 0 && existingConv?.tree_data) {
        try {
          const previous = JSON.parse(existingConv.tree_data);
          if (Array.isArray(previous)) nextTreeData = previous;
        } catch {
          // Unreadable transcript — fall back to the empty array below
        }
      }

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
          tree_data: JSON.stringify(nextTreeData),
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
  async getPaginatedCollectionData(opts: {
    collection_name: string;
    page_size?: number;
    page_number?: number;
    query?: string;
    sort_on?: string;
    ascending?: boolean;
    filter_config?: unknown;
  }): Promise<{ properties: Record<string, string>; items: unknown[] }> {
    return this.retryOperation(async () => {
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
        const schema = (await this.client.schema.classGetter().withClassName(collection_name).do()) as unknown as SchemaClass;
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

      let gqlQuery = this.client.graphql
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
    return this.retryOperation(async () => {
      const { collection_name, query, limit = 5, alpha = 0.6, queryVector } = opts;

      // Get schema for field names
      let schemaProps: string[] = [];
      try {
        const schema = (await this.client.schema.classGetter().withClassName(collection_name).do()) as unknown as SchemaClass;
        schemaProps = (schema.properties || []).map((p) => p.name);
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
    return this.retryOperation(async () => {
      try {
        const obj = await this.client.data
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
    return this.retryOperation(async () => {
      const result = await this.client.graphql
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
    return this.retryOperation(async () => {
      const existing = await this.getCollectionMetadata(collectionName);
      if (!existing) return null;
      const patch = updates as Record<string, unknown>;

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

      const objects = (result.data?.Get?.Collection || []) as CollectionRow[];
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
    tenant_id?: string | null;
  }): Promise<void> {
    const { user_id, conversation_id, query_id, feedback } = params;

    // Tag the vote with a tenant so the evaluation board can isolate it.
    // Guests resolve to the showcase tenant (resolveTenantForUser's fallback),
    // which keeps their votes visible instead of orphaning them.
    let tenantId = params.tenant_id ?? null;
    if (!tenantId) {
      try {
        tenantId = await this.resolveTenantForUser(user_id);
      } catch {
        tenantId = null; // list-time backfill will repair the row
      }
    }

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
        tenant_id: tenantId ?? "",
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
   * List feedback with the query snapshot the evaluation UI renders.
   *
   * Unlike the generic collections viewer, this reads the Feedback class
   * directly: Feedback is not a tenant data collection, so routing it through
   * /collections/:user_id/view/... hits the membership gate and returns an
   * empty page for anyone without a tenant (guests vote with their device
   * fingerprint, which owns no tenant).
   *
   * Prompt, transcript, timing and models are recovered by joining each vote to
   * the Conversation transcript it was cast on. Turns store query_id +
   * timestamp, and newer turns also carry tool/model/duration, so votes cast
   * before those fields existed still render what can be recovered.
   */
  async listFeedback(opts: {
    page_size?: number;
    page_number?: number;
    sort_on?: string;
    ascending?: boolean;
    filter?: string;
    /** When set (even to ""), only votes belonging to this tenant are returned; null/undefined = no scope. */
    tenant_id?: string | null;
  } = {}): Promise<{ properties: Record<string, string>; items: FeedbackListItem[]; total: number }> {
    const pageSize = Math.min(Math.max(Math.trunc(opts.page_size ?? 20), 1), 200);
    const pageNumber = Math.max(Math.trunc(opts.page_number ?? 1), 1);
    const feedbackFilter = opts.filter ?? "all";
    const sortOn = opts.sort_on === "time_taken_seconds" ? "time_taken_seconds" : "feedback_date";
    const ascending = opts.ascending === true;
    // "" is a valid scope meaning "matches nothing" — only null/undefined
    // leaves the list unscoped (admin cross-tenant view).
    const tenantScoped = opts.tenant_id !== null && opts.tenant_id !== undefined;
    const tenantFilter = opts.tenant_id ?? "";

    const result = await this.retryOperation(async () =>
      this.client.graphql
        .get()
        .withClassName("Feedback")
        .withFields("user_id tenant_id conversation_id query_id feedback created_at _additional { id }")
        .withLimit(10_000)
        .do()
    );

    const rows = (result?.data?.Get?.Feedback || []) as FeedbackRow[];

    // Votes written before the Feedback class had tenant_id carry none. Resolve
    // them from the voter (cached per user), and patch the row in the
    // background so the backfill completes the first time each row is seen.
    const tenantByVoter = new Map<string, string | null>();
    const tenantOf = async (row: FeedbackRow): Promise<string | null> => {
      if (row.tenant_id) return String(row.tenant_id);
      if (!tenantByVoter.has(row.user_id)) {
        let resolved: string | null = null;
        try {
          resolved = await this.resolveTenantForUser(row.user_id);
        } catch {
          resolved = null;
        }
        tenantByVoter.set(row.user_id, resolved);
        if (resolved && row._additional?.id) {
          this.client.data
            .merger()
            .withClassName("Feedback")
            .withId(row._additional.id)
            .withProperties({ tenant_id: resolved })
            .do()
            .catch(() => {}); // fire-and-forget repair
        }
      }
      return tenantByVoter.get(row.user_id) ?? null;
    };

    // Feedback values: 2 = very positive, 1 = positive, 0 (or less) = negative.
    const matchesFilter = (value: number): boolean => {
      if (feedbackFilter === "positive") return value === 1;
      if (feedbackFilter === "negative") return value <= 0;
      if (feedbackFilter === "very_positive") return value === 2;
      return true;
    };

    // Several votes usually share one conversation — load each transcript once.
    const transcripts = new Map<string, Turn[]>();
    const transcriptFor = async (userId: string, conversationId: string): Promise<Turn[]> => {
      const key = `${userId}:${conversationId}`;
      if (!transcripts.has(key)) {
        let turns: Turn[] = [];
        try {
          const loaded = await this.loadTree(userId, conversationId);
          turns = Array.isArray(loaded) ? loaded : [];
        } catch {
          turns = [];
        }
        // The voter may not be the identity that owns the transcript.
        if (turns.length === 0) {
          turns = await this.loadTreeById(conversationId);
        }
        transcripts.set(key, turns);
      }
      return transcripts.get(key)!;
    };

    const items: FeedbackListItem[] = [];

    for (const row of rows) {
      const value = Number(row.feedback ?? 0);
      if (!matchesFilter(value)) continue;

      // Tenant isolation happens before the expensive transcript join, so
      // other tenants' conversations are never even loaded.
      if (tenantScoped) {
        const rowTenant = await tenantOf(row);
        if (rowTenant !== tenantFilter) continue;
      }

      const turns = await transcriptFor(row.user_id, row.conversation_id);
      const userIndex = turns.findIndex(
        (turn) => turn?.query_id === row.query_id && turn?.role === "user"
      );
      const userTurn = userIndex >= 0 ? turns[userIndex] : null;
      const assistantIndex = turns.findIndex(
        (turn) => turn?.query_id === row.query_id && turn?.role === "assistant"
      );
      const assistantTurn = assistantIndex >= 0 ? turns[assistantIndex] : null;

      // Everything up to and including the rated answer — the evaluator needs
      // the exchange itself, not just the turns that preceded it.
      const historyEnd = assistantIndex >= 0 ? assistantIndex + 1 : turns.length;
      const conversationHistory = turns
        .slice(0, historyEnd)
        .filter((turn) => turn?.role === "user" || turn?.role === "assistant")
        .map((turn) => ({ role: turn.role, content: String(turn.content ?? "") }));

      // duration_ms is recorded by the query pipeline; older turns stored both
      // halves with the same timestamp, so there is no duration to recover.
      let seconds: number | null = null;
      if (assistantTurn?.duration_ms != null) {
        seconds = Math.round(Number(assistantTurn.duration_ms) / 100) / 10;
      } else if (userTurn?.timestamp && assistantTurn?.timestamp) {
        const delta = new Date(assistantTurn.timestamp).getTime() - new Date(userTurn.timestamp).getTime();
        if (delta > 0) seconds = Math.round(delta / 1000);
      }

      items.push({
        _uuid: row._additional?.id,
        user_id: row.user_id,
        conversation_id: row.conversation_id,
        query_id: row.query_id,
        feedback: value,
        feedback_date: row.created_at ?? "",
        user_prompt: userTurn?.content ?? "",
        assistant_response: assistantTurn?.content ?? "",
        conversation_history: conversationHistory,
        time_taken_seconds: seconds,
        base_lm_used: assistantTurn?.base_model ?? null,
        complex_lm_used: assistantTurn?.complex_model ?? null,
        route: assistantTurn?.tool ? [String(assistantTurn.tool)] : [],
        reasoning: assistantTurn?.reasoning ?? "",
        collections: assistantTurn?.collections ?? [],
        tasks_completed: [],
        action_information: [],
      });
    }

    items.sort((a, b) => {
      const aValue =
        sortOn === "time_taken_seconds"
          ? a.time_taken_seconds ?? 0
          : new Date(a.feedback_date).getTime() || 0;
      const bValue =
        sortOn === "time_taken_seconds"
          ? b.time_taken_seconds ?? 0
          : new Date(b.feedback_date).getTime() || 0;
      return ascending ? aValue - bValue : bValue - aValue;
    });

    const start = (pageNumber - 1) * pageSize;

    return {
      properties: {
        user_prompt: "Prompt",
        feedback_date: "Date",
        time_taken_seconds: "Time",
        feedback: "Feedback",
        user_id: "User",
        query_id: "Query",
      },
      items: items.slice(start, start + pageSize),
      total: items.length,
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
      } catch (error: unknown) {
        const errorStr = errorMessage(error);
        const isLeaderError = errorStr.includes("leader not found");
        const isConnectionError = errorStr.includes("econnreset") || 
                                 errorStr.includes("socket") || 
                                 errorStr.includes("connection");
        
        if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
          const backoffMs = Math.pow(2, attempt - 1) * 300; // Exponential backoff: 300ms, 600ms, 1.2s
          const reason = isLeaderError ? "Leader error" : "Connection error";
          logInfo(`⚠️  Weaviate ${reason} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          continue;
        }
        
        throw error;
      }
    }
    throw new Error("Max retries exceeded");
  }
}

