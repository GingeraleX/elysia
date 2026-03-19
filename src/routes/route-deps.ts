/**
 * What each route group is allowed to ask the data layer.
 *
 * Every tenant-touching factory used to receive the whole `WeaviateService` —
 * about sixty methods — and most used four. That is the interface-segregation
 * problem with a practical edge: a handler could reach any method in the class,
 * so the writable surface of a read-only route was the entire data layer, and
 * nothing in the compiler disagreed.
 *
 * Each port below is a `Pick` of the service rather than a hand-written
 * interface, for the reason `ChatTurnService` already gives: the signatures stay
 * in exactly one place, so renaming or re-signaturing a method is a compile
 * error here instead of a silent divergence. The narrowing is what does the
 * work — a factory that declares `ConversationPort` cannot call
 * `getPaginatedCollectionData`, and does not need a test to say so.
 *
 * Grouping follows the repositories that already own the queries
 * (`weaviate/{tenant,collection,conversation}-repository.ts`), so the boundary
 * at the route layer names the same aggregates as the boundary at the storage
 * layer. `ClientPort` is the exception and is deliberately marked: it is the
 * client seam, exposed only for the places that manage their own classes, and it
 * is what the `weaviate-client` v3 cutover narrows (graphqlClient disappears with
 * the v2 dependency; v3Client stays).
 */
import type { WeaviateService } from "../weaviate/service";

/** Tenants, roles and membership — also the two lookups caller scoping needs. */
export type TenantPort = Pick<
  WeaviateService,
  | "createTenant"
  | "createRole"
  | "assignUserToTenant"
  | "getTenant"
  | "getUserTenants"
  | "getShowcaseTenantId"
  | "resolveTenantForUser"
  | "getTenantCollections"
>;

/** Per-tenant configuration documents (backend/frontend/agent settings). */
export type ConfigPort = Pick<
  WeaviateService,
  | "clearDefaultConfigs"
  | "getTenantConfigs"
  | "getTenantConfig"
  | "saveTenantConfig"
  | "deleteTenantConfig"
>;

/** Saved conversations: the tree a turn rebuilds from. */
export type ConversationPort = Pick<
  WeaviateService,
  | "getSavedTrees"
  | "listConversations"
  | "loadConversationMeta"
  | "loadTree"
  | "saveTree"
  | "deleteTree"
>;

/** Collections: registry entries, metadata, stored objects and analysis. */
export type CollectionPort = Pick<
  WeaviateService,
  | "findCollectionMetadata"
  | "getCollectionRegistryEntry"
  | "createCollectionMetadata"
  | "updateCollectionRecordCount"
  | "updateCollectionStatus"
  | "storeAnalysis"
  | "createUploadSession"
  | "getPaginatedCollectionData"
  | "semanticSearch"
  | "getObjectById"
  | "getCollectionMetadata"
  | "updateCollectionMetadata"
  | "deleteCollectionMetadata"
  | "deleteCollectionRegistryEntry"
  | "deleteWeaviateClass"
  | "updateCollectionMetadataJson"
  | "createDocument"
  // The import route manages its own class schema and readiness probe.
  | "v3Client"
>;

/** Feedback rows attached to an answer. */
export type FeedbackPort = Pick<
  WeaviateService,
  "saveFeedback"
  | "deleteFeedback"
  | "getFeedbackMetadata"
  | "listFeedback"
>;

/**
 * The raw Weaviate client.
 *
 * Two call sites still need it: the preset service (authored graphs, GraphQL
 * filters) and the ingestion socket's existence check. Both are what
 * `weaviate-client` v3 replaces; when that lands this port should disappear
 * rather than grow.
 */
export type ClientPort = Pick<
  WeaviateService,
  "graphqlClient" | "v3Client" | "waitForWeaviate" | "initializeSchema"
>;
