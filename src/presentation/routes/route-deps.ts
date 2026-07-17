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
 * client seam, exposed only for the places that manage their own classes.
 */
import type { WeaviateService } from "../../infrastructure/weaviate/service";

/** Tenants, roles and membership — also the two lookups caller scoping needs. */
export type TenantPort = Pick<
  WeaviateService,
  | "createTenant"
  | "createRole"
  | "getRole"
  | "assignUserToTenant"
  | "removeUserFromTenant"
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
  | "getTenantConfigFor"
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
  | "deleteConversationsForUser"
>;

/**
 * The ratings a reader cast on the turns of a conversation.
 *
 * Their own aggregate: the votes live in the Feedback class, not in the
 * transcript. The transcript read needs them because a rating the reader
 * cannot see again is a rating they cannot be sure they cast. The delete needs
 * them for the opposite reason: a vote keeps the whole turn, so deleting the
 * transcript without the votes leaves the answers readable.
 */
export type FeedbackVotesPort = Pick<
  WeaviateService,
  "feedbackForConversation" | "deleteFeedbackForConversation" | "deleteFeedbackForUser"
>;

/**
 * Collections, split by what a caller does with one.
 *
 * There used to be a single `CollectionPort` of 18 methods. Seven consumers took
 * it, and measured, none used more than nine: `collections-read` 2, `api` 3,
 * `data-import` 3, `util` 1, `collections-metadata` 5, `ws` 5,
 * `collections-import` 7. The port was therefore giving every one of them the
 * writable surface of the whole aggregate — an import route could delete a
 * class, a read route could rewrite metadata, and the compiler said nothing.
 *
 * The four below are capabilities rather than files: a consumer composes the
 * ones it needs, and a method it does not declare is not callable.
 */

/** Reading stored objects out of a collection. */
export type CollectionReadPort = Pick<
  WeaviateService,
  "getPaginatedCollectionData" | "getObjectById"
>;

/** The registry row: what makes a class visible to a tenant. */
export type CollectionMetadataPort = Pick<
  WeaviateService,
  | "createCollectionMetadata"
  | "getCollectionMetadata"
  | "updateCollectionMetadata"
  | "updateCollectionMetadataJson"
  | "deleteCollectionMetadata"
  | "updateCollectionStatus"
  | "updateCollectionRecordCount"
>;

/** Analysis and upload sessions: what the import wizard writes before data lands. */
export type CollectionAnalysisPort = Pick<
  WeaviateService,
  "storeAnalysis" | "createUploadSession" | "getCollectionRegistryEntry"
>;

/** Removing a collection: the registry row first, then the class. */
export type CollectionLifecyclePort = Pick<
  WeaviateService,
  "deleteCollectionRegistryEntry" | "deleteWeaviateClass"
>;

/**
 * Unused by the routes and kept only so the split is visible in one place: these
 * are service methods no route port declares today. `findCollectionMetadata`,
 * `semanticSearch` and `createDocument` are called from services and the chat
 * pipeline, which take the full service rather than a port. If a route needs one,
 * it declares it on its own capability type above instead of widening these.
 */
export type UnclaimedCollectionMethods =
  "findCollectionMetadata" | "semanticSearch" | "createDocument";

/**
 * Feedback rows attached to an answer.
 *
 * Named `FeedbackRoutesPort` because `infrastructure/weaviate/feedback.ts` also
 * exports a `FeedbackPort` — the four capabilities that store needs from its
 * neighbours. They are opposite ends of the same feature (what a route may call
 * out to, what a store must be given), and one name for both invited a reader to
 * assume they were the same port.
 *
 * The transcript is here too, because a rating is kept **with** the turn it
 * was cast on: the route reads the conversation to build that history, and a
 * port that could not read it could not keep a rating worth replaying.
 */
export type FeedbackRoutesPort = Pick<
  WeaviateService,
  | "saveFeedback"
  | "deleteFeedback"
  | "getFeedbackMetadata"
  | "getFeedbackMetadataByTenant"
  | "listFeedback"
  | "loadFeedback"
  | "loadTree"
  | "conversationExists"
>;

/**
 * The raw Weaviate client, and the chunk class.
 *
 * Two call sites still need the client: the preset service (authored graphs,
 * GraphQL filters) and the ingestion socket's existence check. The ingestion
 * socket also writes the chunks of the records it ingests, which is why the
 * chunk class is here. Both are what `weaviate-client` v3 replaces; when that
 * lands this port should disappear rather than grow.
 */
export type ClientPort = Pick<
  WeaviateService,
  "v3Client" | "waitForWeaviate" | "initializeSchema" | "chunkCollection"
>;
