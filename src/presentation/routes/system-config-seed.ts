/**
 * The configuration a store starts from, and the store itself.
 *
 * This is data, not routes: every field is read once from the environment (or is
 * a documented constant), and the PATCH handlers in `system-config.ts` mutate a
 * copy. It lives in its own module because it is the one part of the page that
 * changes when a deployment gains a setting, and it dwarfs the handlers.
 */

import { resolveWeaviateEndpoints } from "../../infrastructure/weaviate/client-v3";
import { createConfigStore, type ConfigStore } from "../../shared/config-store";
import { LOG_LEVELS, loggingPolicyFromEnv } from "../../shared/pipeline-logger";

/**
 * The gRPC endpoint the client will actually dial.
 *
 * Resolved by `client-v3.ts` — the module that opens the connection — rather than
 * re-derived here, so this page cannot advertise a host the backend is not using.
 * `WEAVIATE_GRPC_URL` is deliberately not consulted: the client never read it, and
 * reporting it is how the diagnostics page came to show a different endpoint from
 * the one in use.
 *
 * Null when the environment cannot be resolved (an unparseable WEAVIATE_URL); the
 * render then falls back to whatever the store holds instead of failing a read.
 */
function resolvedGrpcEndpoint(): {
  grpcHost: string;
  grpcPort: number;
  grpcSecure: boolean;
} | null {
  try {
    const { grpcHost, grpcPort, grpcSecure } = resolveWeaviateEndpoints();
    return { grpcHost, grpcPort, grpcSecure };
  } catch {
    return null;
  }
}

/** The two sections that describe a Weaviate connection. */
const CONNECTION_SECTIONS = new Set(["weaviate", "weaviateService"]);

/**
 * Overlay the resolved endpoint onto a connection section.
 *
 * Applied on read so a `PATCH /system/config/:section` cannot make the report
 * disagree with the client either: the stored fields are editable, the resolved
 * endpoint is not.
 */
export function withResolvedGrpc<T extends object>(section: string, value: T): T {
  if (!CONNECTION_SECTIONS.has(section)) return value;
  const resolved = resolvedGrpcEndpoint();
  if (!resolved) return value;
  return {
    ...value,
    grpcUrl: `${resolved.grpcHost}:${resolved.grpcPort}`,
    grpcPort: resolved.grpcPort,
    grpcSecure: resolved.grpcSecure,
  };
}

/** The endpoint as the store starts out, so a PATCH response is not misleading. */
const initialGrpc = resolvedGrpcEndpoint();

/** The logging policy the environment asks for, read the same way the logger reads it. */
const initialLogging = loggingPolicyFromEnv(process.env);

/**
 * The configuration a store starts from, read once from the environment.
 *
 * This is the seed, not the state. `createSystemConfigStore()` takes a deep
 * copy, so a PATCH through one store is invisible to the next — a module-level
 * `let` here meant a write in one test changed what every later test read, and
 * left a live value living as long as the module rather than the app.
 */
export const INITIAL_SYSTEM_CONFIG = {
  // Agent Configuration
  agent: {
    description: process.env.AGENT_DESCRIPTION || "You are a helpful AI assistant",
    endGoal: process.env.AGENT_END_GOAL || "Provide accurate and helpful information",
    style: process.env.AGENT_STYLE || "professional",
    improveOverTime: process.env.AGENT_IMPROVE_OVER_TIME !== "false",
    useFeedback: process.env.USE_FEEDBACK !== "false",
  },

  // Model Configuration
  models: {
    baseProvider: process.env.BASE_PROVIDER || "openai",
    baseModel: process.env.BASE_MODEL || "gpt-3.5-turbo",
    complexProvider: process.env.COMPLEX_PROVIDER || "openai",
    complexModel: process.env.COMPLEX_MODEL || "gpt-4",
    modelApiBase: process.env.MODEL_API_BASE || "https://api.openai.com/v1",
  },

  // Weaviate Cluster Configuration (Query/Read)
  weaviate: {
    type: (process.env.WEAVIATE_TYPE || "cloud") as "cloud" | "local" | "custom",
    url: process.env.WEAVIATE_URL || "https://my-cluster.weaviate.cloud",
    apiKey: process.env.WEAVIATE_API_KEY || null,
    scheme: (process.env.WEAVIATE_SCHEME || "https") as "http" | "https",
    host: process.env.WEAVIATE_HOST || "my-cluster.weaviate.cloud",
    port: parseInt(process.env.WEAVIATE_PORT || "443"),
    grpcUrl: initialGrpc ? `${initialGrpc.grpcHost}:${initialGrpc.grpcPort}` : "",
    grpcPort: initialGrpc?.grpcPort ?? 50051,
    grpcSecure: initialGrpc?.grpcSecure ?? false,
    httpSecure: process.env.WEAVIATE_HTTP_SECURE !== "false",
    customHttpHost: process.env.CUSTOM_WEAVIATE_HTTP_HOST || "localhost",
    customHttpPort: parseInt(process.env.CUSTOM_WEAVIATE_HTTP_PORT || "8080"),
    customHttpSecure: process.env.CUSTOM_WEAVIATE_HTTP_SECURE === "true",
    customGrpcHost: process.env.CUSTOM_WEAVIATE_GRPC_HOST || "localhost",
    customGrpcPort: parseInt(process.env.CUSTOM_WEAVIATE_GRPC_PORT || "50051"),
    customGrpcSecure: process.env.CUSTOM_WEAVIATE_GRPC_SECURE === "true",
    localHttpPort: parseInt(process.env.LOCAL_WEAVIATE_PORT || "8080"),
    localGrpcPort: parseInt(process.env.LOCAL_WEAVIATE_GRPC_PORT || "50051"),
    connectionPoolSize: 10,
    timeout: 30000,
  },

  // Storage/Persistence Configuration
  storage: {
    saveConversationsToWeaviate: process.env.SAVE_TREES_TO_WEAVIATE !== "false",
    saveConfigurationsToWeaviate: process.env.SAVE_CONFIGS_TO_WEAVIATE !== "false",
    type: (process.env.STORAGE_TYPE || "cloud") as "cloud" | "local" | "custom",
    weaviateUrl: process.env.STORAGE_WEAVIATE_URL || "https://storage-cluster.weaviate.cloud",
    apiKey: process.env.STORAGE_WEAVIATE_API_KEY || null,
    httpHost: process.env.STORAGE_HTTP_HOST || "localhost",
    httpPort: parseInt(process.env.STORAGE_HTTP_PORT || "8080"),
    httpSecure: process.env.STORAGE_HTTP_SECURE === "true",
    grpcHost: process.env.STORAGE_GRPC_HOST || "localhost",
    grpcPort: parseInt(process.env.STORAGE_GRPC_PORT || "50051"),
    grpcSecure: process.env.STORAGE_GRPC_SECURE === "true",
    customHttpHost: process.env.STORAGE_CUSTOM_HTTP_HOST || "localhost",
    customHttpPort: parseInt(process.env.STORAGE_CUSTOM_HTTP_PORT || "8080"),
    customHttpSecure: process.env.STORAGE_CUSTOM_HTTP_SECURE === "true",
    customGrpcHost: process.env.STORAGE_CUSTOM_GRPC_HOST || "localhost",
    customGrpcPort: parseInt(process.env.STORAGE_CUSTOM_GRPC_PORT || "50051"),
    customGrpcSecure: process.env.STORAGE_CUSTOM_GRPC_SECURE === "true",
  },

  // Timeouts
  timeouts: {
    treeTimeout: parseInt(process.env.TREE_TIMEOUT || "100000"),
    clientTimeout: parseInt(process.env.CLIENT_TIMEOUT || "300000"),
    apiTimeout: parseInt(process.env.API_TIMEOUT || "300000"),
  },

  // Logging Configuration
  logging: {
    level: initialLogging.loggingLevel,
    // The Python logging scale, derived rather than configured: a second env
    // var for the same decision could disagree with the one that governs.
    levelInt: (LOG_LEVELS.indexOf(initialLogging.loggingLevel) + 1) * 10,
    enableDetailedLogging: initialLogging.enableDetailedLogging,
  },

  // API Keys (sensitive - should not be exposed)
  apiKeys: {
    openaiKey: process.env.OPENAI_API_KEY || null,
    anthropicKey: process.env.ANTHROPIC_API_KEY || null,
    huggingfaceKey: process.env.HUGGINGFACE_API_KEY || null,
    weaviateApiKey: process.env.WEAVIATE_API_KEY || null,
    storageWeaviateApiKey: process.env.STORAGE_WEAVIATE_API_KEY || null,
    customKeys: {} as Record<string, string>,
  },

  // Weaviate Configuration (existing)
  weaviateService: {
    url: process.env.WEAVIATE_URL || "http://localhost:8080",
    grpcUrl: initialGrpc ? `${initialGrpc.grpcHost}:${initialGrpc.grpcPort}` : "",
    apiKey: process.env.WEAVIATE_API_KEY || null,
    scheme: "http" as "http" | "https",
    host: "localhost",
    port: 8080,
    grpcPort: 50051,
    timeout: 30000,
    connectionPoolSize: 10,
    enableMetrics: true,
    logLevel: "info" as "debug" | "info" | "warn" | "error",
  },

  // Elysia/Backend Configuration (existing)
  backend: {
    url: process.env.BACKEND_URL || "http://localhost:3000",
    wsUrl: process.env.WS_URL || "ws://localhost:3000",
    port: parseInt(process.env.PORT || "3000"),
    host: "0.0.0.0",
    environment: (process.env.NODE_ENV || "development") as
      "development" | "staging" | "production",
    corsOrigin: process.env.CORS_ORIGIN || "*",
    requestTimeout: 30000,
    bodyLimit: "10mb",
    maxConnections: 1000,
    enableCompression: true,
    enableRateLimiting: true,
    rateLimitWindowMs: 60000,
    rateLimitMaxRequests: 1000,
  },

  // PostgreSQL Database Configuration (existing)
  database: {
    url: process.env.DATABASE_URL || "postgresql://localhost:5432/enviria",
    ssl: process.env.DATABASE_SSL === "true",
    poolMin: 2,
    poolMax: 20,
    idleTimeout: 30000,
    connectionTimeout: 5000,
    enableLogging: false,
  },

  // Authentication Configuration (existing)
  //
  // The signing secret is deliberately absent. It is read once at startup from
  // `process.env.JWT_SECRET` (validated for length there, and startup fails
  // without it); keeping a placeholder here advertised a secret this store
  // cannot set and invited a future reader to wire the placeholder up for real.
  // Presence is reported as a boolean instead of a value.
  auth: {
    jwtSecretConfigured: Boolean(process.env.JWT_SECRET),
    jwtExpiry: "24h",
    jwtAlgorithm: "HS256",
    refreshTokenExpiry: "7d",
    sessionTimeout: 3600000,
    passwordMinLength: 6,
    passwordRequireNumbers: true,
    passwordRequireUppercase: false,
    passwordRequireSpecialChars: false,
    maxLoginAttempts: 5,
    loginLockoutDuration: 900000,
  },

  // Embeddings Configuration (existing)
  embeddings: {
    provider: (process.env.EMBEDDINGS_PROVIDER || "local") as
      "local" | "openai" | "anthropic" | "huggingface",
    model: process.env.EMBEDDINGS_MODEL || "sentence-transformers/all-mpnet-base-v2",
    dimension: 768,
    batchSize: 32,
    maxBatchWaitTime: 5000,
    enableCaching: true,
    cacheSize: 1000,
    apiKey: process.env.EMBEDDINGS_API_KEY || null,
    endpoint: process.env.EMBEDDINGS_ENDPOINT || null,
  },

  // Agent Configuration (existing)
  agents: {
    defaultStyle: (process.env.AGENT_STYLE || "autonomous") as
      "autonomous" | "reactive" | "collaborative" | "supervised",
    enableMemory: true,
    enableReasoning: true,
    maxThinkingTokens: 8000,
    maxOutputTokens: 2000,
    temperature: 0.7,
    topP: 0.9,
    topK: 40,
    enableStreaming: true,
    enableToolUse: true,
    maxToolCalls: 10,
    toolTimeoutMs: 30000,
  },

  // Vector Store Configuration (existing)
  // The search is always hybrid and never re-ranked here: both are the
  // tenant's choice, and they live in the settings (PROCESSING_MODE plus the
  // embedder and re-ranker models), not in a seed nobody reads.
  vectorStore: {
    type: "weaviate" as "weaviate" | "pinecone" | "milvus" | "qdrant",
    batchSize: 100,
    indexType: "hnsw" as "hnsw" | "flat" | "ivf",
    retentionDays: 90,
  },

  // Cache Configuration (existing)
  cache: {
    enabled: true,
    type: "memory" as "memory" | "redis" | "memcached",
    ttl: 3600,
    maxSize: 1000,
    redisUrl: process.env.REDIS_URL || null,
  },

  // Monitoring & Observability (existing)
  monitoring: {
    enableMetrics: true,
    enableTracing: false,
    enableLogging: true,
    loggingLevel: initialLogging.loggingLevel,
    metricsPort: 9090,
    tracingEndpoint: process.env.TRACING_ENDPOINT || null,
    healthCheckInterval: 30000,
  },

  // File Upload Configuration (existing)
  uploads: {
    maxFileSize: 104857600,
    allowedMimeTypes: ["application/pdf", "text/plain", "application/json", "text/csv"],
    uploadDir: process.env.UPLOAD_DIR || "./uploads",
    enableVirusScanning: false,
    enableAutoProcessing: true,
  },

  // Feature Flags (existing)
  features: {
    enableCollaborations: true,
    enableRealtime: true,
    enableAutoBackup: true,
    enableAdvancedSearch: true,
    enableMultiTenancy: true,
    enableDataExport: true,
    enableAPIKeys: true,
    enableWebhooks: false,
    enableScheduledJobs: false,
    enableGraphQL: false,
  },
};

export type SystemConfig = typeof INITIAL_SYSTEM_CONFIG;

/** A store over an independent copy of the environment-derived seed. */
export function createSystemConfigStore(): ConfigStore<SystemConfig> {
  return createConfigStore(structuredClone(INITIAL_SYSTEM_CONFIG));
}

/** The process-wide store: what `/system/config` reads and PATCHes. */
export const systemConfigStore: ConfigStore<SystemConfig> = createSystemConfigStore();

/**
 * The deployment's model deadline, for the calls that have none of their own.
 *
 * Read from the same store the owner panel writes, so a change there is what
 * the next call runs under — not a value frozen at boot. A sync peek, like
 * `peekTreeConfig`: the transport cannot await a config read on every call.
 */
export function peekApiTimeout(store: ConfigStore<SystemConfig> = systemConfigStore): number {
  return store.get().timeouts.apiTimeout;
}
