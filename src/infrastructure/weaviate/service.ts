/**
 * Weaviate Service
 * Initialize schema and manage Weaviate collections
 */

import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { WeaviateConnection, resolveWeaviateUrl } from "./connection";
import type { ClassDefinition } from "./schemas";
import { initializeSchema } from "./schema-pass";
import { asString } from "./graphql-result";
import { parseTurns } from "./turn";
import type { Turn } from "./turn";
import type { BackendConfig, FrontendConfig, Settings } from "../../domain/config/defaults";
import { CollectionRepository } from "./collection-repository";
import type { CollectionAggregateRequest, CollectionAggregateResult } from "./collection-aggregate";
import type { CollectionSearchRequest, CollectionSearchResult } from "./collection-search";
import type { PropertyTypes } from "../../domain/retrieval/filter-model";
import { ConversationRepository } from "./conversation-repository";
import type { ConversationListPage } from "./conversation-repository";
import { TenantRepository } from "./tenant-repository";
import { TenantConfigStore } from "./tenant-config";
import type { LoadedTenantConfig, TenantConfigRow } from "./tenant-config";
import { FeedbackStore } from "./feedback";
import { CollectionRecordsStore } from "./collection-records";
import { ErpPendingWriteStore } from "./erp-pending-write";
import type { PendingWriteRecord, PendingWriteStatus } from "./erp-pending-write";
import { ChunkCollection } from "./chunk-collection";
import { withRetry } from "./retry";
import type { FeedbackListItem, StoredVote } from "./feedback";
import type { ConversationPageRequest, FeedbackHistory } from "@enviria/contracts";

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

/** A stored Role row — enough to say whether the role already exists. */
export interface RoleRow {
  uuid?: string;
  tenant_id?: string;
  name?: string;
  created_at?: string;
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
  /** The Analysis and UploadSession rows, written directly. */
  private readonly records: CollectionRecordsStore;
  /** ERP writes staged for human approval. */
  private readonly pendingWrites: ErpPendingWriteStore;
  /** The class a collection's chunks live in. */
  private readonly chunks: ChunkCollection;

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
    this.records = new CollectionRecordsStore({ v3: () => this.v3() });
    this.pendingWrites = new ErpPendingWriteStore({
      v3: () => this.v3(),
      retry: (fn) => this.retryOperation(fn),
    });
    this.chunks = new ChunkCollection({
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

  /**
   * The chunk collection of a collection — the class its chunks live in.
   *
   * The ingestion writes the chunks through it and the retrieval reads them back
   * through the same class, so the naming of the class and the link between a
   * chunk and its record are decided in one place.
   */
  chunkCollection(): ChunkCollection {
    return this.chunks;
  }

  /**
   * Whether a collection has been chunked.
   *
   * The retrieval asks this before it searches: a collection that has been
   * chunked is searched through its chunks, and one that has not is searched as
   * it is.
   */
  async isChunkedCollection(collection: string): Promise<boolean> {
    return this.chunks.isChunked(collection);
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
  async getRole(id: string) {
    return this.tenants.getRole(id);
  }
  async assignUserToTenant(userId: string, tenantId: string, roleId: string) {
    return this.tenants.assignUserToTenant(userId, tenantId, roleId);
  }
  async removeUserFromTenant(userId: string, tenantId: string) {
    return this.tenants.removeUserFromTenant(userId, tenantId);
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
    return this.records.storeAnalysis(analysis);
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
    return this.records.createUploadSession(session);
  }

  // ============================================
  // ERP PENDING WRITES (staged for approval)
  // ============================================

  async createPendingWrite(record: PendingWriteRecord): Promise<void> {
    return this.pendingWrites.create(record);
  }
  async findPendingWrite(id: string): Promise<PendingWriteRecord | null> {
    return this.pendingWrites.find(id);
  }
  async listPendingWrites(
    tenantId: string,
    userId: string,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]> {
    return this.pendingWrites.listPending(tenantId, userId, conversationId, queryId);
  }
  async listDecidedWrites(
    tenantId: string,
    userId: string,
    limit: number,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]> {
    return this.pendingWrites.listDecided(tenantId, userId, limit, conversationId, queryId);
  }
  async setPendingWriteStatus(
    id: string,
    status: PendingWriteStatus,
    result?: string | null,
    before?: string | null,
    records?: string | null,
  ): Promise<void> {
    return this.pendingWrites.setStatus(id, status, result, before, records);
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
   * Get a single full config by config UUID, whichever tenant owns it.
   */
  async getTenantConfig(configId: string): Promise<LoadedTenantConfig | null> {
    return this.tenantConfigs.getTenantConfig(configId);
  }

  /**
   * Get a single full config by config UUID, but only if `tenantId` owns it.
   *
   * The tenant is part of the query, so a config of another tenant is never
   * read at all — this is the read a tenant-scoped route wants.
   */
  async getTenantConfigFor(tenantId: string, configId: string): Promise<LoadedTenantConfig | null> {
    return this.tenantConfigs.getTenantConfigFor(tenantId, configId);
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
    page: ConversationPageRequest,
  ): Promise<ConversationListPage> {
    return this.conversations.getSavedTrees(userId, tenantId, page);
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

  async deleteConversationsForUser(userId: string, tenantId: string): Promise<void> {
    return this.conversations.deleteConversationsForUser(userId, tenantId);
  }

  /** Whether a conversation is still stored, under any reader. */
  async conversationExists(conversationId: string): Promise<boolean> {
    return this.conversations.conversationExists(conversationId);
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

      const [treeRow] = objects;
      const treeData = asString(treeRow?.properties, "tree_data");
      return parseTurns(treeData);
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
  /**
   * Run one of the four searches over a collection.
   *
   * The question's shape — which search, which filter, which order — is decided
   * by the caller; this is the part that knows how to ask the database.
   */
  async searchCollection(request: CollectionSearchRequest): Promise<CollectionSearchResult> {
    return this.collections.searchCollection(request);
  }
  /**
   * Compute one aggregate over one collection: the database computes the
   * numbers, over every record that matched the filter.
   */
  async aggregateCollection(
    request: CollectionAggregateRequest,
  ): Promise<CollectionAggregateResult> {
    return this.collections.aggregateCollection(request);
  }
  /** The properties a collection has, and their types, as they are right now. */
  async collectionPropertyTypes(collection_name: string): Promise<PropertyTypes> {
    return this.collections.collectionPropertyTypes(collection_name);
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
    /** The turn's history, kept with the rating. */
    history?: FeedbackHistory | null;
  }): Promise<void> {
    return this.feedbackStore.saveFeedback(params);
  }

  /**
   * The vote cast on a turn, with the history it kept.
   *
   * Null when nobody voted on that turn.
   */
  async loadFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }): Promise<StoredVote | null> {
    return this.feedbackStore.loadFeedback(params);
  }

  /**
   * The ratings one reader cast on the turns of one conversation.
   *
   * The chat asks for these when it rebuilds a transcript: without them a
   * reloaded answer shows no rating, and the reader cannot see the vote they
   * cast.
   */
  async feedbackForConversation(
    userId: string,
    conversationId: string,
  ): Promise<Record<string, number>> {
    return this.feedbackStore.feedbackForConversation(userId, conversationId);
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

  /** Delete every vote on a conversation, with the history each kept. */
  async deleteFeedbackForConversation(userId: string, conversationId: string): Promise<void> {
    return this.feedbackStore.deleteFeedbackForConversation(userId, conversationId);
  }

  async deleteFeedbackForUser(userId: string): Promise<void> {
    return this.feedbackStore.deleteFeedbackForUser(userId);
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

  /** The same aggregate for a whole tenant — the admin evaluation summary. */
  async getFeedbackMetadataByTenant(tenantId: string): Promise<{
    total_feedback: number;
    feedback_by_value: { positive: number; negative: number; superpositive: number };
    feedback_by_date: Record<
      string,
      { mean: number; count: number; positive: number; negative: number; superpositive: number }
    >;
  }> {
    return this.feedbackStore.getFeedbackMetadataByTenant(tenantId);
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
    return withRetry(operation, { maxRetries });
  }
}
