/**
 * Weaviate Schema Definitions
 * All multi-tenant data stored here, not in PostgreSQL
 *
 * IMPORTANT: Every text property used in a withWhere filter MUST have
 * tokenization: "field" — otherwise Weaviate tokenizes on word/hyphen
 * boundaries and exact-match queries return 0 results for IDs like
 * "tenant-1234-abc" or UUID strings.
 */

/** The property data types this app's schema uses. */
export type WeaviateDataType = "text" | "text[]" | "date" | "int" | "number" | "boolean";

/**
 * One property, in the shape Weaviate's REST schema takes.
 *
 * `dataType` is a one-element tuple on purpose: Weaviate accepts an array, but it
 * holds exactly one type, and the v3 typed API wants a single value. Encoding the
 * invariant in the type means neither call path needs a cast or a runtime check.
 */
export interface ClassProperty {
  name: string;
  dataType: [WeaviateDataType];
  tokenization?: "word" | "field";
  description?: string;
}

/** A class definition declared in WEAVIATE_CLASSES. */
export interface ClassDefinition {
  name: string;
  description?: string;
  vectorIndexType?: "hnsw" | "flat" | "dynamic";
  properties: ClassProperty[];
}

export const WEAVIATE_CLASSES: Record<string, ClassDefinition> = {
  // Multi-tenant organization
  TENANT: {
    name: "Tenant",
    description: "Tenant/Organization",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field", description: "Tenant UUID" },
      { name: "name", dataType: ["text"], tokenization: "word", description: "Organization name" },
      {
        name: "owner_user_id",
        dataType: ["text"],
        tokenization: "field",
        description: "Owner user ID from PostgreSQL",
      },
      { name: "created_at", dataType: ["date"] },
    ],
  },

  // Role-based access control
  ROLE: {
    name: "Role",
    description: "RBAC Role",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      {
        name: "name",
        dataType: ["text"],
        tokenization: "word",
        description: "admin|editor|viewer",
      },
      { name: "permissions", dataType: ["text[]"] },
      { name: "created_at", dataType: ["date"] },
    ],
  },

  // User-Tenant-Role mapping
  USER_TENANT_ROLE: {
    name: "UserTenantRole",
    description: "Maps users to tenants with roles",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      {
        name: "user_id",
        dataType: ["text"],
        tokenization: "field",
        description: "User ID from PostgreSQL",
      },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "role_id", dataType: ["text"], tokenization: "field" },
      { name: "assigned_at", dataType: ["date"] },
    ],
  },

  // Data collections (previously in DataCollection model)
  COLLECTION: {
    name: "Collection",
    description: "Data collection metadata",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      {
        name: "name",
        dataType: ["text"],
        tokenization: "word",
        description: "Collection display name",
      },
      {
        name: "weaviate_collection_name",
        dataType: ["text"],
        tokenization: "field",
        description: "Actual Weaviate collection name",
      },
      { name: "owner_user_id", dataType: ["text"], tokenization: "field" },
      { name: "record_count", dataType: ["int"] },
      { name: "embedder_provider", dataType: ["text"], tokenization: "word" },
      { name: "embedder_model", dataType: ["text"], tokenization: "word" },
      { name: "vector_field", dataType: ["text"], tokenization: "field" },
      { name: "weaviate_dimension", dataType: ["int"] },
      {
        name: "status",
        dataType: ["text"],
        tokenization: "field",
        description: "active|analyzed|archived|deleted",
      },
      {
        name: "metadata_json",
        dataType: ["text"],
        tokenization: "word",
        description:
          "JSON: rich import metadata (source_files, category_breakdown, top_keywords, etc.)",
      },
      { name: "created_at", dataType: ["date"] },
      { name: "updated_at", dataType: ["date"] },
    ],
  },

  // Analysis results
  ANALYSIS: {
    name: "Analysis",
    description: "Collection analysis results",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "collection_id", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      {
        name: "field_metadata",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: field definitions and types",
      },
      {
        name: "field_display_types",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: { fieldName: displayType } auto-detected mapping",
      },
      {
        name: "summary",
        dataType: ["text"],
        tokenization: "word",
        description: "LLM-generated summary",
      },
      {
        name: "sample_records",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: sample data for preview",
      },
      { name: "field_count", dataType: ["int"] },
      { name: "analyzed_at", dataType: ["date"] },
    ],
  },

  // File uploads in limbo (temp state)
  UPLOAD_SESSION: {
    name: "UploadSession",
    description: "Temporary file upload state",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field", description: "upload_id" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "user_id", dataType: ["text"], tokenization: "field" },
      { name: "file_name", dataType: ["text"], tokenization: "word" },
      {
        name: "file_path",
        dataType: ["text"],
        tokenization: "word",
        description: "/tmp/uploads/...",
      },
      { name: "file_size", dataType: ["int"] },
      { name: "collection_name", dataType: ["text"], tokenization: "field" },
      {
        name: "status",
        dataType: ["text"],
        tokenization: "field",
        description: "pending|analyzed|imported|discarded",
      },
      {
        name: "analysis_result",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON analysis data",
      },
      { name: "created_at", dataType: ["date"] },
      { name: "expires_at", dataType: ["date"], description: "Auto-cleanup after N days" },
    ],
  },

  // User feedback on query results
  FEEDBACK: {
    name: "Feedback",
    description: "User feedback on query results",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "user_id", dataType: ["text"], tokenization: "field" },
      // Tenant isolation for the evaluation board: votes are tagged at write
      // time with resolveTenantForUser(voter) — guests resolve to the showcase
      // tenant, so their votes stay visible on that tenant's page.
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "conversation_id", dataType: ["text"], tokenization: "field" },
      { name: "query_id", dataType: ["text"], tokenization: "field" },
      { name: "feedback", dataType: ["int"], description: "1=positive, -1=negative" },
      { name: "created_at", dataType: ["date"] },
    ],
  },

  // Saved conversations/trees
  CONVERSATION: {
    name: "Conversation",
    description: "Saved conversation trees",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field", description: "Conversation ID" },
      { name: "user_id", dataType: ["text"], tokenization: "field", description: "Owner user ID" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field", description: "Tenant ID" },
      {
        name: "title",
        dataType: ["text"],
        tokenization: "word",
        description: "Conversation title",
      },
      {
        name: "tree_data",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: serialized tree/rebuild data",
      },
      { name: "last_update_time", dataType: ["date"], description: "Last update timestamp" },
      { name: "created_at", dataType: ["date"], description: "Creation timestamp" },
    ],
  },

  // Tenant visual theme and white-label configuration
  TENANT_THEME: {
    name: "TenantTheme",
    description: "Visual theme and white-label configuration per tenant",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "name", dataType: ["text"], tokenization: "word" },
      { name: "is_default", dataType: ["boolean"] },
      {
        name: "author_id",
        dataType: ["text"],
        tokenization: "field",
        description: "User id of the OWNER/ADMIN who last wrote this theme",
      },
      {
        name: "theme_json",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: full TenantTheme object minus uuid/tenant_id/timestamps",
      },
      // Top-level indexed copy of whiteLabel.primaryDomain — enables
      // domain → tenant lookup WITHOUT deserialising every theme_json.
      {
        name: "primary_domain",
        dataType: ["text"],
        tokenization: "field",
        description: "Denormalised copy of whiteLabel.primaryDomain for fast domain lookups",
      },
      { name: "created_at", dataType: ["date"] },
      { name: "updated_at", dataType: ["date"] },
    ],
  },

  // Tenant configuration - stores full BackendConfig + FrontendConfig
  TENANT_CONFIG: {
    name: "TenantConfig",
    description: "Tenant settings and configuration",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "user_id", dataType: ["text"], tokenization: "field" },
      { name: "config_name", dataType: ["text"], tokenization: "word" },
      { name: "is_default", dataType: ["boolean"] },
      { name: "style", dataType: ["text"], tokenization: "word" },
      { name: "agent_description", dataType: ["text"], tokenization: "word" },
      { name: "end_goal", dataType: ["text"], tokenization: "word" },
      { name: "branch_initialisation", dataType: ["text"], tokenization: "word" },
      {
        name: "settings_json",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: full Settings object (API_KEYS, BASE_MODEL, etc.)",
      },
      {
        name: "frontend_config_json",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: FrontendConfig object",
      },
      { name: "created_at", dataType: ["date"] },
      { name: "updated_at", dataType: ["date"] },
    ],
  },
  /**
   * Tenant-authored flow graphs. One row is a named preset: the node set the
   * decision tree may traverse, its structural edges, and who wrote it.
   *
   * Domain data belongs in Weaviate, not Prisma — and deliberately not in the
   * restart-scoped tool-toggle map in `services/ToolRegistry`, which is a
   * per-user opt-out for a single process, not a durable tenant capability.
   *
   * The canonical preset is NOT a row: it is synthesised from `ToolRegistry` on
   * demand, so it can never drift from the tools the pipeline actually
   * implements, and it is never frozen in the language of whoever seeded it.
   */
  GRAPH_PRESET: {
    name: "GraphPreset",
    description: "Tenant-authored decision-tree graph presets",
    vectorIndexType: "hnsw",
    properties: [
      { name: "uuid", dataType: ["text"], tokenization: "field" },
      { name: "tenant_id", dataType: ["text"], tokenization: "field" },
      { name: "name", dataType: ["text"], tokenization: "word" },
      { name: "is_default", dataType: ["boolean"] },
      {
        name: "nodes_json",
        dataType: ["text"],
        tokenization: "word",
        description:
          "JSON: { [nodeId]: { id, name, description, instruction, is_branch, is_root } }",
      },
      {
        name: "edges_json",
        dataType: ["text"],
        tokenization: "word",
        description: "JSON: [[from, to], ...] structural edges",
      },
      {
        name: "author_id",
        dataType: ["text"],
        tokenization: "field",
        description: "User id of the OWNER/ADMIN who last wrote this preset",
      },
      {
        name: "schema_version",
        dataType: ["int"],
        description: "Shape version of nodes_json/edges_json",
      },
      { name: "created_at", dataType: ["date"] },
      { name: "updated_at", dataType: ["date"] },
    ],
  },
};

export type WeaviateClass = keyof typeof WEAVIATE_CLASSES;
