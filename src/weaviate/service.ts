/**
 * Weaviate Service
 * Initialize schema and manage Weaviate collections
 */

import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { WeaviateConnection, resolveWeaviateUrl } from "./connection";
import { errorMessage } from "./errors";
import type { ClassDefinition } from "./schemas";
import { initializeSchema } from "./schema-pass";
import { asNumber, asRow, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import type { BackendConfig, FrontendConfig, Settings } from "../config/defaults";
import { logInfo } from "../services/pipeline-logger";
import { CollectionRepository } from "./collection-repository";
import { ConversationRepository } from "./conversation-repository";
import { TenantRepository } from "./tenant-repository";
import { TenantConfigStore } from "./tenant-config";
import type { TenantConfigRow } from "./tenant-config";
import { FeedbackStore } from "./feedback";
import type { FeedbackListItem } from "./feedback";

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

// ─── Weaviate row / result shapes ────────────────────────────────────────────
// These interfaces describe the runtime shapes the service reads. The typed
// client keys its results off a property generic, but these rows span several
// classes and are decoded through the coercions in ./graphql-result, so an open
// record is the honest type at this boundary.

/** Metadata Weaviate attaches to a GraphQL row under `_additional`. */
interface WeaviateAdditional {
  id?: string;
  distance?: number;
  score?: number;
}

/** A class definition declared in WEAVIATE_CLASSES. */
// Moved to ./schemas.ts, where the table that satisfies it lives; re-exported so
// existing importers keep one entry point.
export type { ClassDefinition };

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

/**
 * The schema pass owns the class-shape types it reads. Re-exported here so
 * `service.ts` stays the entry point importers already use.
 */
export type { SchemaCollectionInfo, SchemaProperty } from "./schema-pass";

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

// ─── Row mappers ─────────────────────────────────────────────────────────────
// Rows are built field by field from checked values instead of asserted. Optional
// fields stay optional: a field the server did not return is undefined, not a
// fabricated default. `objectId` is the v3 object's own uuid, which deletes and
// patches need; it replaces the old `_additional { id }`.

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
  /** Transport: the url, the one cached client, and readiness. */
  private readonly connection: WeaviateConnection;
  /** Guests whose showcase rows are being written right now (two tabs, one seed). */
  private showcaseSeeding = new Set<string>();
  /** Tenant aggregate, behind one narrow port. */
  private readonly tenants: TenantRepository;
  /** Conversation aggregate, behind the same narrow port. */
  private readonly conversations: ConversationRepository;
  /** Collection aggregate. */
  private readonly collections: CollectionRepository;
  /** Tenant configs: the BackendConfig + FrontendConfig rows. */
  private readonly tenantConfigs: TenantConfigStore;
  /** Votes and the evaluation board's joined, scoped, paged listing. */
  private readonly feedbackStore: FeedbackStore;

  constructor(weaviateUrl?: string) {
    this.connection = new WeaviateConnection({ url: resolveWeaviateUrl(weaviateUrl) });

    this.tenants = new TenantRepository({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.conversations = new ConversationRepository({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.collections = new CollectionRepository({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.tenantConfigs = new TenantConfigStore({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.feedbackStore = new FeedbackStore({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
      resolveTenantForUser: (userId) => this.resolveTenantForUser(userId),
      loadTree: (userId, conversationId) => this.loadTree(userId, conversationId),
      loadTreeById: (conversationId) => this.loadTreeById(conversationId),
    });
  }

  /**
   * The v3 client, for callers that manage their own objects.
   *
   * The services that write to their own classes (presets, themes, the ingestion
   * socket) take this instead of going through a repository. It is async because
   * the connection is opened on first use.
   */
  async v3Client(): Promise<V3Client> {
    return this.v3();
  }

  private v3(): Promise<V3Client> {
    return this.connection.client();
  }

  /**
   * Wait for Weaviate to be healthy and responsive
   * Polls the health endpoint until Weaviate is ready
   */
  async waitForWeaviate(maxAttempts: number = 30, delayMs: number = 1000): Promise<void> {
    await this.connection.waitForReady(maxAttempts, delayMs);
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
    await initializeSchema({
      getClient: () => this.v3(),
      waitForReady: () => this.waitForWeaviate(),
    });
  }

  /**
   * Create a tenant in Weaviate
   */
  async createTenant(id: string, name: string, ownerUserId: string) {
    return this.tenants.createTenant(id, name, ownerUserId);
  }
  async createRole(id: string, tenantId: string, name: string, permissions: string[]) {
    return this.tenants.createRole(id, tenantId, name, permissions);
  }
  async assignUserToTenant(userId: string, tenantId: string, roleId: string) {
    return this.tenants.assignUserToTenant(userId, tenantId, roleId);
  }
  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string,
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
    return this.tenantConfigs.clearDefaultConfigs(tenantId, exceptConfigId);
  }

  /**
   * Get all configs for a tenant, returning BackendConfig list metadata
   */
  async getTenantConfigs(tenantId: string): Promise<TenantConfigRow[]> {
    return this.tenantConfigs.getTenantConfigs(tenantId);
  }

  /**
   * Get a single full config (BackendConfig + FrontendConfig) by config UUID
   */
  async getTenantConfig(configId: string): Promise<{
    backend: BackendConfig;
    frontend: FrontendConfig;
    weaviate_id?: string;
    created_at?: string;
  } | null> {
    return this.tenantConfigs.getTenantConfig(configId);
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
    return this.tenantConfigs.saveTenantConfig(config);
  }

  /**
   * Delete a tenant config by its logical UUID
   */
  async deleteTenantConfig(configId: string): Promise<void> {
    return this.tenantConfigs.deleteTenantConfig(configId);
  }

  // ============================================
  // FEEDBACK MANAGEMENT
  // ============================================

  // ============================================
  // CONVERSATION / TREE MANAGEMENT
  // ============================================

  async getSavedTrees(
    userId: string,
    tenantId: string,
  ): Promise<Record<string, { title: string; last_update_time: string }>> {
    return this.conversations.getSavedTrees(userId, tenantId);
  }

  async listConversations(
    opts: {
      tenantId?: string;
      userId?: string;
      limit?: number;
    } = {},
  ): Promise<ConversationRow[]> {
    return this.conversations.listConversations(opts);
  }

  async loadConversationMeta(
    userId: string,
    conversationId: string,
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
    treeData: unknown[],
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
  async getObjectById(
    collectionName: string,
    uuid: string,
  ): Promise<{
    properties: { name: string; dataType: string }[];
    item: Record<string, unknown>;
  } | null> {
    return this.collections.getObjectById(collectionName, uuid);
  }
  async getCollectionMetadata(collectionName: string): Promise<CollectionMetadata | null> {
    return this.collections.getCollectionMetadata(collectionName);
  }
  async updateCollectionMetadata(
    collectionName: string,
    updates: object,
  ): Promise<CollectionMetadata | null> {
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
  async updateCollectionMetadataJson(
    collectionName: string,
    newMetadataJson: string,
  ): Promise<void> {
    return this.collections.updateCollectionMetadataJson(collectionName, newMetadataJson);
  }
  async createDocument(
    config: DocumentConfig,
    tenantId: string,
    documentData: Record<string, unknown>,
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
    return this.feedbackStore.saveFeedback(params);
  }

  /**
   * Delete user feedback for a specific query
   */
  async deleteFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }): Promise<void> {
    return this.feedbackStore.deleteFeedback(params);
  }

  /**
   * Get aggregated feedback metadata for a user
   * Returns total count, breakdown by value, and breakdown by date
   */
  async getFeedbackMetadata(userId: string): Promise<{
    total_feedback: number;
    feedback_by_value: { positive: number; negative: number; superpositive: number };
    feedback_by_date: Record<
      string,
      { mean: number; count: number; positive: number; negative: number; superpositive: number }
    >;
  }> {
    return this.feedbackStore.getFeedbackMetadata(userId);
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
  async listFeedback(
    opts: {
      page_size?: number;
      page_number?: number;
      sort_on?: string;
      ascending?: boolean;
      filter?: string;
      /** When set (even to ""), only votes belonging to this tenant are returned; null/undefined = no scope. */
      tenant_id?: string | null;
    } = {},
  ): Promise<{ properties: Record<string, string>; items: FeedbackListItem[]; total: number }> {
    return this.feedbackStore.listFeedback(opts);
  }
  /**
   * Private helper: Retry a Weaviate operation with exponential backoff
   * Handles "leader not found" and connection errors in clustered Weaviate
   */
  private async retryOperation<T>(operation: () => Promise<T>, maxRetries: number = 3): Promise<T> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error: unknown) {
        const errorStr = errorMessage(error);
        const isLeaderError = errorStr.includes("leader not found");
        const isConnectionError =
          errorStr.includes("econnreset") ||
          errorStr.includes("socket") ||
          errorStr.includes("connection");

        if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
          const backoffMs = Math.pow(2, attempt - 1) * 300; // Exponential backoff: 300ms, 600ms, 1.2s
          const reason = isLeaderError ? "Leader error" : "Connection error";
          logInfo(
            `⚠️  Weaviate ${reason} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }

        throw error;
      }
    }
    throw new Error("Max retries exceeded");
  }
}
