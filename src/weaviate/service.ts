/**
 * Weaviate Service
 * Initialize schema and manage Weaviate collections
 */

import weaviate from "weaviate-ts-client";
import type { WeaviateClient } from "weaviate-ts-client";
import { Filters } from "weaviate-client";
import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { connectWeaviateV3, probeWeaviateGrpc } from "./client-v3";
import { WEAVIATE_CLASSES } from "./schemas";
import type { ClassDefinition, ClassProperty } from "./schemas";
import { asBoolean, asIsoString, asNumber, asRow, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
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
import { CollectionRepository } from "./collection-repository";
import { ConversationRepository } from "./conversation-repository";
import { TenantRepository } from "./tenant-repository";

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


/** Real accounts have UUID ids; guests and the fixture owner are 32-hex device ids. */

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
export interface SchemaProperty {
  name: string;
  dataType?: string | string[];
  tokenization?: string;
  description?: string;
  [key: string]: unknown;
}

/** A Weaviate class as the schema API really returns it (properties is an array). */
export interface SchemaClass {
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
// Moved to ./schemas.ts, where the table that satisfies it lives; re-exported so
// existing importers keep one entry point.
export type { ClassDefinition };

/**
 * Properties of an exported object.
 *
 * The collection is opened as Collection<ExportableProperties> rather than the
 * client's default `undefined` generic, so the value read out of fetchObjects is
 * exactly the value data.insert() accepts on the way back in — no cast, and the
 * two sides cannot drift apart.
 */
type ExportableProperties = Record<string, WeaviateField>;

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

/** An exported object: v3 names the identifier `uuid`. */
interface ExportedObject {
  uuid: string;
  properties: ExportableProperties;
}

/** A data object row read back from a GraphQL Get. */
export interface WeaviateDataObject {
  _additional?: WeaviateAdditional;
  [key: string]: unknown;
}

/** A stored Collection registry row. */
export interface CollectionRow {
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
export interface TenantRow {
  uuid?: string;
  name?: string;
  owner_user_id?: string;
  created_at?: string;
  [key: string]: unknown;
}

/** A UserTenantRole membership row; tenant_id is always present at runtime. */
export interface UserTenantRoleRow {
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
export interface ConversationRow {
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
export interface Turn {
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
export interface AnalysisRow {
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

// ─── Row mappers ─────────────────────────────────────────────────────────────
// Rows are built field by field from checked values instead of asserted. Optional
// fields stay optional: a field the server did not return is undefined, not a
// fabricated default. `objectId` is the v3 object's own uuid, which the old
// GraphQL reads surfaced as _additional { id } and which deletes/patches need.

function toTenantConfigRow(row: GraphQLRow, objectId?: string): TenantConfigRow {
  return {
    uuid: asString(row, "uuid"),
    tenant_id: asString(row, "tenant_id"),
    user_id: asString(row, "user_id"),
    config_name: asString(row, "config_name"),
    is_default: asBoolean(row, "is_default"),
    updated_at: asIsoString(row, "updated_at"),
    created_at: asIsoString(row, "created_at"),
    _additional: objectId ? { id: objectId } : undefined,
  };
}

function toFeedbackRow(row: GraphQLRow, objectId?: string): FeedbackRow {
  return {
    user_id: asString(row, "user_id") ?? "",
    conversation_id: asString(row, "conversation_id") ?? "",
    query_id: asString(row, "query_id") ?? "",
    tenant_id: asString(row, "tenant_id"),
    feedback: asNumber(row, "feedback"),
    created_at: asIsoString(row, "created_at"),
    _additional: objectId ? { id: objectId } : undefined,
  };
}

/** The typed fields of a stored turn. `collections` is kept as-is: it is JSON. */
function toTurn(row: GraphQLRow): Turn {
  return {
    query_id: asString(row, "query_id"),
    role: asString(row, "role"),
    type: asString(row, "type"),
    content: asString(row, "content"),
    text: asString(row, "text"),
    timestamp: asString(row, "timestamp"),
    duration_ms: asNumber(row, "duration_ms"),
    base_model: asString(row, "base_model"),
    complex_model: asString(row, "complex_model"),
    tool: asString(row, "tool"),
    reasoning: asString(row, "reasoning"),
    collections: row["collections"],
  };
}

/** The Analysis-derived metadata blob returned to the Data Dashboard. */
export interface CollectionMetadata {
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
export interface FilterConfig {
  type?: string;
  filters?: FilterConfig[];
  property?: string;
  field?: string;
  operator?: string;
  value?: unknown;
  [key: string]: unknown;
}

/** A Weaviate GraphQL where-clause built from a FilterConfig. */
export type WhereClause = Record<string, unknown>;

/** Config passed to createDocument to resolve the target collection. */
export interface DocumentConfig {
  weaviateCollectionName?: string;
  weaviateTenancyField?: string;
  [key: string]: unknown;
}

export class WeaviateService {
  private client: WeaviateClient;
  private weaviateUrl: string;
  /** Guests whose showcase rows are being written right now (two tabs, one seed). */
  private showcaseSeeding = new Set<string>();
  /** Tenant aggregate, behind one narrow port. */
  private readonly tenants: TenantRepository;
  /** Conversation aggregate, behind the same narrow port. */
  private readonly conversations: ConversationRepository;
  /** Collection aggregate. */
  private readonly collections: CollectionRepository;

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

    this.tenants = new TenantRepository({
      client: this.client,
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.conversations = new ConversationRepository({
      client: this.client,
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.collections = new CollectionRepository({
      client: this.client,
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
  }

  /**
   * The raw client, for the two callers that still speak GraphQL directly.
   *
   * The ingestion socket used to reach it through `service["client"]`, i.e. by
   * indexing past TypeScript's private modifier. That hid the coupling and would
   * survive a rename of the field. This accessor is the honest version: one
   * named seam, easy to find, and the migration to the typed client can delete
   * it along with its two call sites.
   */
  graphqlClient(): WeaviateClient {
    return this.client;
  }

  /**
   * The v3 client, for callers that manage their own objects.
   *
   * Same seam as graphqlClient(), for the services that write to their own
   * classes (presets, themes, the ingestion socket) instead of going through a
   * repository. Unlike the v2 accessor this one is async, because the connection
   * is opened on first use.
   */
  async v3Client(): Promise<V3Client> {
    return this.v3();
  }

  /**
   * The v3 client, connected on first use (Phase 4f).
   *
   * v2 and v3 run side by side while the data layer migrates. Construction stays
   * synchronous because the app builds this service at module scope, so the
   * connection is opened by whoever needs it first. The promise is cached rather
   * than the client, so two concurrent first callers cannot open two connections;
   * a rejected attempt clears the cache so the next call retries.
   */
  private v3Connection: Promise<V3Client> | null = null;

  private v3(): Promise<V3Client> {
    this.v3Connection ??= connectWeaviateV3().catch((error: unknown) => {
      this.v3Connection = null;
      throw error;
    });
    return this.v3Connection;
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
          // The v3 client that the data layer is migrating to speaks gRPC. Its
          // connectToCustom() performs an eager gRPC health check, so the channel has
          // to be reachable before any v3 call — including REST-shaped ones — can run.
          // Probe it here so a closed 50051 shows up in the boot log next to the HTTP
          // readiness line, with the variables that fix it, instead of as a startup
          // failure in whichever call happens to be first.
          void probeWeaviateGrpc().then(({ ready, error }) => {
            if (ready) {
              logInfo("✅ Weaviate gRPC reachable");
            } else {
              logInfo(`⚠️ Weaviate gRPC unreachable (${error ?? "unknown error"}) — set WEAVIATE_GRPC_HOST/WEAVIATE_GRPC_PORT if the gRPC port is not the default 50051 on the same host`);
            }
          });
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
          // Phase 4f: read the schema through v3, which returns typed collection
          // configs — the v2 getter returned `any` and the caller asserted a shape.
          // The schema API is HTTP, so this read does not need the gRPC channel yet.
          const configs = await (await this.v3()).collections.listAll();
          return {
            classes: configs.map((config) => ({
              class: config.name,
              description: config.description,
              properties: config.properties,
            })),
          };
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
    const needsTokenizationFix = (existingClass: SchemaClass, desiredProps: readonly ClassProperty[]): boolean => {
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
      const collection = (await this.v3()).collections.get<ExportableProperties>(className);
      let after: string | undefined;
      for (;;) {
        try {
          const page = await collection.query.fetchObjects({
            limit: 100,
            ...(after ? { after } : {}),
          });
          if (page.objects.length === 0) break;
          objects.push(...page.objects);
          after = page.objects[page.objects.length - 1].uuid;
          if (page.objects.length < 100) break;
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
            await (await this.v3()).collections.get<ExportableProperties>(className).data.insert({
              id: obj.uuid,            // preserve original Weaviate ID
              properties: obj.properties,
            });
          } catch (e: unknown) {
            console.warn(`  ⚠️  Re-import failed for ${className}/${obj.uuid}: ${e instanceof Error ? e.message : String(e)}`);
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

      for (const [, classConfig] of Object.entries(WEAVIATE_CLASSES)) {
        const className = classConfig.name;
        const desiredProps = classConfig.properties;
        const existingClass = existingClassMap[className];

        if (!existingClass) {
          // Fresh create
          logInfo(`→ Creating ${className}...`);
          // createFromSchema takes the same REST class definition the v2 creator took,
          // so vectorizer/index type and per-property tokenization keep their meaning.
          await (await this.v3()).collections.createFromSchema({
            class: className,
            description: classConfig.description,
            vectorizer: "none",
            vectorIndexType: classConfig.vectorIndexType || "hnsw",
            properties: desiredProps,
          });
          logInfo(`✓ ${className} created`);

        } else if (needsTokenizationFix(existingClass, desiredProps)) {
          // Tokenization mismatch — must drop + recreate (Weaviate doesn't allow altering tokenization)
          logInfo(`→ ${className}: tokenization mismatch detected — migrating (export → drop → recreate → reimport)...`);
          const exported = await exportObjects(className);
          logInfo(`  Exported ${exported.length} objects`);

          await (await this.v3()).collections.delete(className);
          logInfo(`  Dropped old ${className} class`);

          await (await this.v3()).collections.createFromSchema({
            class: className,
            description: classConfig.description,
            vectorizer: "none",
            vectorIndexType: classConfig.vectorIndexType || "hnsw",
            properties: desiredProps,
          });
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
                await (await this.v3()).collections.get(className).config.addProperty({
                  name: prop.name,
                  // The tuple type guarantees exactly one entry, so no lookup can fail.
                  dataType: prop.dataType[0],
                  ...(prop.tokenization ? { tokenization: prop.tokenization } : {}),
                  ...(prop.description ? { description: prop.description } : {}),
                });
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
  async createTenant(id: string, name: string, ownerUserId: string) {
    return this.tenants.createTenant(id, name, ownerUserId);
  }
  async createRole( id: string, tenantId: string, name: string, permissions: string[] ) {
    return this.tenants.createRole(id, tenantId, name, permissions);
  }
  async assignUserToTenant( userId: string, tenantId: string, roleId: string ) {
    return this.tenants.assignUserToTenant(userId, tenantId, roleId);
  }
  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string
  ): Promise<CollectionRow | null> {
    return this.collections.findCollectionMetadata(weaviateCollectionName, tenantId);
  }
  async getCollectionRegistryEntry(weaviateCollectionName: string): Promise<CollectionRow | null> {
    return this.collections.getCollectionRegistryEntry(weaviateCollectionName);
  }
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
    return this.collections.createCollectionMetadata(collection);
  }
  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    return this.collections.updateCollectionRecordCount(collectionId, recordCount);
  }
  async updateCollectionStatus(collectionName: string, status: string): Promise<void> {
    return this.collections.updateCollectionStatus(collectionName, status);
  }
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
    await (await this.v3()).collections.get<Row>("Analysis").data.insert({
      properties: {
        uuid: analysis.id,
        collection_id: analysis.collection_id,
        tenant_id: analysis.tenant_id,
        field_metadata: JSON.stringify(analysis.field_metadata),
        field_display_types: JSON.stringify(analysis.field_display_types ?? {}),
        summary: analysis.summary,
        sample_records: JSON.stringify(analysis.sample_records),
        field_count: analysis.field_count,
        analyzed_at: new Date().toISOString(),
      },
    });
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

    await (await this.v3()).collections.get<Row>("UploadSession").data.insert({
      properties: {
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
      },
    });
  }

  /**
   * Get tenant data
   */
  async getTenant(tenantId: string) {
    return this.tenants.getTenant(tenantId);
  }
  async getUserTenants(userId: string) {
    return this.tenants.getUserTenants(userId);
  }
  async getShowcaseTenantId() {
    return this.tenants.getShowcaseTenantId();
  }
  async resolveTenantForUser(userId: string) {
    return this.tenants.resolveTenantForUser(userId);
  }
  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.collections.getTenantCollections(tenantId);
  }
  async clearDefaultConfigs(tenantId: string, exceptConfigId: string): Promise<void> {
    return this.retryOperation(async () => {
      const configs = await this.getTenantConfigs(tenantId);
      if (configs.length === 0) return;
      const collection = (await this.v3()).collections.get<Row>("TenantConfig");
      for (const cfg of configs) {
        if (cfg.uuid !== exceptConfigId && cfg.is_default && cfg._additional?.id) {
          // data.update is the PATCH v2's merger() issued. The old updater() here was
          // a PUT whose payload is only { is_default }, and Weaviate's PUT replaces
          // every property it is not given: clearing the default flag nulled
          // config_name, tenant_id, settings_json and even uuid, leaving a config
          // that no longer lists under its tenant nor resolves by its logical id.
          await collection.data
            .update({
              id: cfg._additional.id,
              properties: { is_default: false },
            })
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
      const collection = (await this.v3()).collections.get<Row>("TenantConfig");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
      });

      return objects.map((object) => toTenantConfigRow(object.properties, object.uuid));
    });
  }

  /**
   * Get a single full config (BackendConfig + FrontendConfig) by config UUID
   */
  async getTenantConfig(configId: string): Promise<{ backend: BackendConfig; frontend: FrontendConfig; weaviate_id?: string; created_at?: string } | null> {
    return this.retryOperation(async () => {
      const collection = (await this.v3()).collections.get<Row>("TenantConfig");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(configId),
        limit: 1,
      });

      const object = objects[0];
      if (!object) return null;
      const raw: GraphQLRow = object.properties;

      let settings = defaultSettings();
      try {
        const settingsJson = asString(raw, "settings_json");
        const parsed = settingsJson ? asRow(JSON.parse(settingsJson)) : null;
        if (parsed) {
          settings = { ...settings, ...parsed };
        }
      } catch { /* ignore malformed settings_json */ }

      let frontendCfg = defaultFrontendConfig();
      try {
        const frontendJson = asString(raw, "frontend_config_json");
        const parsed = frontendJson ? asRow(JSON.parse(frontendJson)) : null;
        if (parsed) {
          frontendCfg = { ...frontendCfg, ...parsed };
        }
      } catch { /* ignore malformed frontend_config_json */ }

      const backend: BackendConfig = {
        id: asString(raw, "uuid") ?? "",
        name: asString(raw, "config_name") || "New Config",
        style: asString(raw, "style") || "Informative, polite and friendly.",
        agent_description: asString(raw, "agent_description") || "",
        end_goal: asString(raw, "end_goal") || "",
        branch_initialisation: asString(raw, "branch_initialisation") || "one_branch",
        settings,
      };

      return { backend, frontend: frontendCfg, weaviate_id: object.uuid, created_at: asIsoString(raw, "created_at") };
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
        // Delete and recreate, exactly as the v2 flow did: the row is replaced
        // rather than merged, so created_at has to be carried over by hand below.
        const collection = (await this.v3()).collections.get<Row>("TenantConfig");
        await collection.data.deleteById(existing.weaviate_id).catch(() => false);
      }

      const now = new Date().toISOString();
      const configProperties: Row = {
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
        // The row is replaced, not patched, so created_at has to be carried over by
        // hand: it is the only record of when the config was first written, and
        // setting it only on create used to re-date every config on every save.
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };

      const result = await (await this.v3()).collections.get<Row>("TenantConfig").data.insert({
        properties: configProperties,
      });

      return { id: result };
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
      await (await this.v3()).collections.get<Row>("TenantConfig").data.deleteById(existing.weaviate_id);
    });
  }

  // ============================================
  // FEEDBACK MANAGEMENT
  // ============================================


  // ============================================
  // CONVERSATION / TREE MANAGEMENT
  // ============================================

  async getSavedTrees(userId: string, tenantId: string): Promise<Record<string, { title: string; last_update_time: string }>> {
    return this.conversations.getSavedTrees(userId, tenantId);
  }

  async listConversations(opts: {
    tenantId?: string;
    userId?: string;
    limit?: number;
  } = {}): Promise<ConversationRow[]> {
    return this.conversations.listConversations(opts);
  }

  async loadConversationMeta(
    userId: string,
    conversationId: string
  ): Promise<{ title: string; rebuild: Turn[] }> {
    return this.conversations.loadConversationMeta(userId, conversationId);
  }

  async loadTree(userId: string, conversationId: string): Promise<Turn[]> {
    return this.conversations.loadTree(userId, conversationId);
  }

  async saveTree(
    conversationId: string,
    userId: string,
    tenantId: string,
    title: string,
    treeData: unknown[]
  ): Promise<void> {
    return this.conversations.saveTree(conversationId, userId, tenantId, title, treeData);
  }

  async deleteTree(userId: string, conversationId: string): Promise<void> {
    return this.conversations.deleteTree(userId, conversationId);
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
      const collection = (await this.v3()).collections.get<Row>("Conversation");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(conversationId),
        limit: 1,
        returnProperties: ["tree_data"],
      });

      const treeData = asString(objects[0]?.properties, "tree_data");
      if (!treeData) return [];
      const parsed: unknown = JSON.parse(treeData);
      if (!Array.isArray(parsed)) return [];
      // Spread the row first so a turn field this interface does not name survives
      // the round-trip; the typed fields then overwrite their checked values.
      return parsed.filter(asRow).map((row) => ({ ...row, ...toTurn(row) }));
    } catch {
      return [];
    }
  }

  /**
   * Save (create or update) a conversation tree
   */

  /**
   * Build a Weaviate where-filter from a filter_config object.
   * Mirrors: elysia/util/collection.py paginated_collection() filter logic.
   *
   * Supported leaf operators: equal, not_equal, greater_than, less_than,
   * greater_or_equal, less_or_equal, contains, not_contains
   * Compound: { type: "all" | "any", filters: [...] }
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
    return this.collections.getPaginatedCollectionData(opts);
  }
  async semanticSearch(opts: {
    collection_name: string;
    query: string;
    limit?: number;
    alpha?: number; // 0 = pure BM25, 1 = pure vector, 0.5 = balanced hybrid
    /** Pre-computed query embedding — required for collections with vectorizer:"none" to enable the vector half of hybrid search */
    queryVector?: number[];
  }): Promise<{ items: unknown[] }> {
    return this.collections.semanticSearch(opts);
  }
  async getObjectById(collectionName: string, uuid: string): Promise<{ properties: { name: string; dataType: string }[]; item: Record<string, unknown> } | null> {
    return this.collections.getObjectById(collectionName, uuid);
  }
  async getCollectionMetadata(collectionName: string): Promise<CollectionMetadata | null> {
    return this.collections.getCollectionMetadata(collectionName);
  }
  async updateCollectionMetadata(collectionName: string, updates: object): Promise<CollectionMetadata | null> {
    return this.collections.updateCollectionMetadata(collectionName, updates);
  }
  async deleteCollectionMetadata(collectionName: string): Promise<void> {
    return this.collections.deleteCollectionMetadata(collectionName);
  }
  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.collections.deleteCollectionRegistryEntry(collectionName);
  }
  async deleteWeaviateClass(className: string): Promise<void> {
    return this.collections.deleteWeaviateClass(className);
  }
  async updateCollectionMetadataJson(collectionName: string, newMetadataJson: string): Promise<void> {
    return this.collections.updateCollectionMetadataJson(collectionName, newMetadataJson);
  }
  async createDocument(
    config: DocumentConfig,
    tenantId: string,
    documentData: Record<string, unknown>
  ): Promise<unknown> {
    return this.collections.createDocument(config, tenantId, documentData);
  }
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
      const collection = (await this.v3()).collections.get<Row>("Feedback");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("user_id").equal(user_id),
          collection.filter.byProperty("query_id").equal(query_id),
        ),
        limit: 1,
      });

      const existingId = objects[0]?.uuid;
      if (existingId) {
        await collection.data.deleteById(existingId);
      }
    } catch {
      // ignore — just proceed to create
    }

    await (await this.v3()).collections.get<Row>("Feedback").data.insert({
      properties: {
        uuid: `${user_id}-${conversation_id}-${query_id}`,
        user_id,
        tenant_id: tenantId ?? "",
        conversation_id,
        query_id,
        feedback,
        created_at: new Date().toISOString(),
      },
    });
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

    const collection = (await this.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: Filters.and(
        collection.filter.byProperty("user_id").equal(user_id),
        collection.filter.byProperty("query_id").equal(query_id),
      ),
      limit: 1,
    });

    const id = objects[0]?.uuid;
    if (id) {
      await collection.data.deleteById(id);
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
    const collection = (await this.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: collection.filter.byProperty("user_id").equal(userId),
      limit: 10_000,
      returnProperties: ["feedback", "created_at"],
    });

    const items = objects.map((object) => ({
      feedback: asNumber(object.properties, "feedback") ?? 0,
      created_at: asIsoString(object.properties, "created_at") ?? "",
    }));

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

    const readAll = await this.retryOperation(async () => {
      const collection = (await this.v3()).collections.get<Row>("Feedback");
      const { objects } = await collection.query.fetchObjects({
        limit: 10_000,
        returnProperties: ["user_id", "tenant_id", "conversation_id", "query_id", "feedback", "created_at"],
      });
      return objects;
    });

    const rows = readAll.map((object) => toFeedbackRow(object.properties, object.uuid));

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
          const collection = (await this.v3()).collections.get<Row>("Feedback");
          void collection.data
            .update({
              id: row._additional.id,
              properties: { tenant_id: resolved },
            })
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

