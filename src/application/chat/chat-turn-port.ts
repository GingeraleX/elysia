import type { WeaviateService } from "../../infrastructure/weaviate/service";

/**
 * What a chat turn needs from the data layer — nine methods, not the whole
 * service. Declaring it as a Pick keeps the signatures in one place (the
 * service) while letting a test hand in a double without impersonating a
 * forty-method class.
 */
export type ChatTurnService = Pick<
  WeaviateService,
  | "resolveTenantForUser"
  | "getTenantCollections"
  | "getTenantConfigs"
  | "getTenantConfig"
  | "getPaginatedCollectionData"
  | "semanticSearch"
  | "loadTree"
  | "loadConversationMeta"
  | "saveTree"
>;
