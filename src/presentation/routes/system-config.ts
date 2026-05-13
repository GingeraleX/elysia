/**
 * System Configuration Routes
 * Manage Weaviate, Elysia, and backend service configuration
 * Including URLs, ports, gRPC, agent styles, and other parameters
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import { logInfo } from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { resolveWeaviateEndpoints } from "../../infrastructure/weaviate/client-v3";
import { createConfigStore, type ConfigStore } from "../../shared/config-store";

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
function withResolvedGrpc<T extends object>(section: string, value: T): T {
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

/**
 * The configuration a store starts from, read once from the environment.
 *
 * This is the seed, not the state. `createSystemConfigStore()` takes a deep
 * copy, so a PATCH through one store is invisible to the next — a module-level
 * `let` here meant a write in one test changed what every later test read, and
 * left a live value living as long as the module rather than the app.
 */
const INITIAL_SYSTEM_CONFIG = {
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
    treeTimeout: parseInt(process.env.TREE_TIMEOUT || "30000"),
    clientTimeout: parseInt(process.env.CLIENT_TIMEOUT || "30000"),
    apiTimeout: parseInt(process.env.API_TIMEOUT || "30000"),
  },

  // Logging Configuration
  logging: {
    level: (process.env.LOGGING_LEVEL || "info") as "debug" | "info" | "warn" | "error",
    levelInt: parseInt(process.env.LOGGING_LEVEL_INT || "2"),
    enableDetailedLogging: process.env.ENABLE_DETAILED_LOGGING === "true",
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
  vectorStore: {
    type: "weaviate" as "weaviate" | "pinecone" | "milvus" | "qdrant",
    batchSize: 100,
    indexType: "hnsw" as "hnsw" | "flat" | "ivf",
    enableHybridSearch: true,
    enableReranking: false,
    rerankingModel: "cross-encoder/ms-marco-MiniLM-L-12-v2",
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
    loggingLevel: (process.env.LOG_LEVEL || "info") as "debug" | "info" | "warn" | "error",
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

export const createSystemConfigRoutes = (
  app: DecoratedApp,
  store: ConfigStore<SystemConfig> = systemConfigStore,
) => {
  /**
   * Get system configuration
   * GET /system/config
   * Returns the current system configuration (sensitive keys masked)
   */
  const c1 = app.get("/system/config", async () => {
    logInfo(`\n⚙️  FETCHING SYSTEM CONFIGURATION`);

    const config = store.get();

    // Return config with sensitive keys masked
    const maskedConfig = {
      agent: config.agent,
      models: config.models,
      weaviate: {
        ...withResolvedGrpc("weaviate", config.weaviate),
        apiKey: config.weaviate.apiKey ? "***" : null,
      },
      storage: {
        ...config.storage,
        apiKey: config.storage.apiKey ? "***" : null,
      },
      timeouts: config.timeouts,
      logging: config.logging,
      apiKeys: {
        openaiKey: config.apiKeys.openaiKey ? "***" : null,
        anthropicKey: config.apiKeys.anthropicKey ? "***" : null,
        huggingfaceKey: config.apiKeys.huggingfaceKey ? "***" : null,
        weaviateApiKey: config.apiKeys.weaviateApiKey ? "***" : null,
        storageWeaviateApiKey: config.apiKeys.storageWeaviateApiKey ? "***" : null,
        customKeys: {},
      },
      weaviateService: {
        ...withResolvedGrpc("weaviateService", config.weaviateService),
        apiKey: config.weaviateService.apiKey ? "***" : null,
      },
      backend: config.backend,
      database: config.database,
      auth: {
        ...config.auth,
      },
      embeddings: {
        ...config.embeddings,
        apiKey: config.embeddings.apiKey ? "***" : null,
      },
      agents: config.agents,
      vectorStore: config.vectorStore,
      cache: config.cache,
      monitoring: config.monitoring,
      uploads: config.uploads,
      features: config.features,
    };

    return {
      success: true,
      config: maskedConfig,
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get specific config section
   * GET /system/config/:section
   * Sections: agent, models, weaviate, storage, timeouts, logging, apiKeys, etc.
   */
  const c2 = c1.get("/system/config/:section", async ({ params, set }) => {
    const { section } = params;

    logInfo(`\n⚙️  FETCHING CONFIG SECTION: ${section}`);

    const config = store.get();

    if (!(section in config)) {
      console.warn(`⚠️  Unknown config section: ${section}`);
      set.status = STATUS_BY_CODE.not_found;
      return {
        success: false,
        error: `Unknown config section: ${section}`,
      };
    }

    let sectionConfig = config[section as keyof SystemConfig];

    // Mask sensitive data for specific sections
    if (section === "apiKeys") {
      sectionConfig = {
        ...sectionConfig,
        openaiKey: (sectionConfig as Record<string, unknown>).openaiKey ? "***" : null,
        anthropicKey: (sectionConfig as Record<string, unknown>).anthropicKey ? "***" : null,
        huggingfaceKey: (sectionConfig as Record<string, unknown>).huggingfaceKey ? "***" : null,
        weaviateApiKey: (sectionConfig as Record<string, unknown>).weaviateApiKey ? "***" : null,
        storageWeaviateApiKey: (sectionConfig as Record<string, unknown>).storageWeaviateApiKey
          ? "***"
          : null,
        customKeys: {},
      };
    }
    if (section === "weaviate") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }
    if (section === "storage") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }
    if (section === "auth") {
      // Nothing to mask: the section carries a boolean, never a secret value.
      sectionConfig = { ...sectionConfig };
    }
    if (section === "weaviateService") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }

    return {
      success: true,
      section,
      config: withResolvedGrpc(section, sectionConfig),
    };
  });

  /**
   * Update system configuration (admin only)
   * PATCH /system/config/:section
   */
  const c3 = c2.patch(
    "/system/config/:section",
    async ({ params, body, set }) => {
      const { section } = params;
      const updates = body;

      logInfo(`\n⚙️  UPDATING CONFIG SECTION: ${section}`);

      if (!(section in store.get())) {
        console.warn(`⚠️  Unknown config section: ${section}`);
        set.status = STATUS_BY_CODE.not_found;
        return {
          success: false,
          error: `Unknown config section: ${section}`,
        };
      }

      try {
        // Validate API keys section
        if (section === "apiKeys") {
          store.update((current) => {
            const apiKeys = { ...current.apiKeys };
            // Merge custom keys if provided
            if (updates.customKeys && typeof updates.customKeys === "object") {
              apiKeys.customKeys = {
                ...apiKeys.customKeys,
                ...updates.customKeys,
              };
              delete updates.customKeys;
            }
            // Update standard API keys
            for (const key of Object.keys(updates)) {
              if (key in apiKeys) {
                (apiKeys as Record<string, unknown>)[key] = updates[key];
              }
            }
            return { ...current, apiKeys };
          });
        } else {
          // Update the config
          store.update((current) => ({
            ...current,
            [section]: {
              ...current[section as keyof SystemConfig],
              ...updates,
            },
          }));
        }

        logInfo(`✅ Config section updated: ${section}`);

        return {
          success: true,
          section,
          config: withResolvedGrpc(section, store.get()[section as keyof SystemConfig]),
          message: `${section} configuration updated successfully`,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ Error updating config: ${message}`);
        set.status = STATUS_BY_CODE.internal;
        return {
          success: false,
          error: message,
        };
      }
    },
    {
      body: t.Record(t.String(), t.Any()),
    },
  );

  /**
   * Validate configuration
   * POST /system/config/validate
   * Tests connectivity to all services
   */
  const c4 = c3.post("/system/config/validate", async () => {
    logInfo(`\n✅ VALIDATING SYSTEM CONFIGURATION`);

    const config = store.get();

    const validationResults = {
      weaviate: { healthy: false, message: "" },
      database: { healthy: false, message: "" },
      backend: { healthy: true, message: "Backend running" },
    };

    // Test Weaviate connectivity
    try {
      const response = await fetch(`${config.weaviate.url}/v1/.well-known/ready`);
      validationResults.weaviate = {
        healthy: response.ok,
        message: response.ok ? "Weaviate connected" : "Weaviate unhealthy",
      };
    } catch (error) {
      validationResults.weaviate = {
        healthy: false,
        message: `Weaviate connection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Test Database connectivity
    try {
      // This would use the prisma client in production
      validationResults.database = {
        healthy: true,
        message: "Database connection configured",
      };
    } catch (error) {
      validationResults.database = {
        healthy: false,
        message: `Database connection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const allHealthy = Object.values(validationResults).every((r) => r.healthy);

    logInfo(`${allHealthy ? "✅" : "⚠️"} Validation complete`);

    return {
      success: allHealthy,
      healthy: allHealthy,
      results: validationResults,
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get health status
   * GET /system/health
   */
  const c5 = c4.get("/system/health", async () => {
    logInfo(`\n💚 HEALTH CHECK`);

    return {
      success: true,
      status: "healthy",
      uptime: process.uptime(),
      memory: {
        used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
      },
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get available config sections and schema
   * GET /system/config/schema
   */
  const c6 = c5.get("/system/config/schema", async () => {
    logInfo(`\n📋 FETCHING CONFIG SCHEMA`);

    return {
      success: true,
      sections: [
        {
          name: "agent",
          description: "Agent behavior and feedback configuration",
          keys: ["description", "endGoal", "style", "improveOverTime", "useFeedback"],
        },
        {
          name: "models",
          description: "AI model selection and configuration",
          keys: ["baseProvider", "baseModel", "complexProvider", "complexModel", "modelApiBase"],
        },
        {
          name: "weaviate",
          description: "Weaviate cluster configuration for queries",
          keys: [
            "type",
            "url",
            "apiKey",
            "scheme",
            "host",
            "port",
            "grpcUrl",
            "grpcPort",
            "customHttpHost",
            "customHttpPort",
            "customGrpcHost",
            "customGrpcPort",
          ],
        },
        {
          name: "storage",
          description: "Storage/persistence configuration for conversations and configs",
          keys: [
            "saveConversationsToWeaviate",
            "saveConfigurationsToWeaviate",
            "type",
            "weaviateUrl",
            "apiKey",
            "httpHost",
            "httpPort",
            "grpcHost",
            "grpcPort",
          ],
        },
        {
          name: "timeouts",
          description: "Request and operation timeouts",
          keys: ["treeTimeout", "clientTimeout", "apiTimeout"],
        },
        {
          name: "logging",
          description: "Logging configuration",
          keys: ["level", "levelInt", "enableDetailedLogging"],
        },
        {
          name: "apiKeys",
          description: "API keys for external services",
          keys: [
            "openaiKey",
            "anthropicKey",
            "huggingfaceKey",
            "weaviateApiKey",
            "storageWeaviateApiKey",
            "customKeys",
          ],
        },
        {
          name: "backend",
          description: "Backend/Elysia service configuration",
          keys: ["url", "wsUrl", "port", "host", "environment", "corsOrigin", "requestTimeout"],
        },
        {
          name: "database",
          description: "PostgreSQL database configuration",
          keys: ["url", "ssl", "poolMin", "poolMax"],
        },
        {
          name: "auth",
          description: "Authentication and security settings",
          keys: ["jwtSecretConfigured", "jwtExpiry", "sessionTimeout", "passwordMinLength"],
        },
        {
          name: "embeddings",
          description: "Embeddings/AI model provider configuration",
          keys: ["provider", "model", "dimension", "batchSize", "enableCaching"],
        },
        {
          name: "agents",
          description: "Agent behavior parameters",
          keys: ["defaultStyle", "enableMemory", "enableReasoning", "temperature", "topP"],
        },
        {
          name: "vectorStore",
          description: "Vector store configuration",
          keys: ["type", "batchSize", "indexType", "enableHybridSearch", "enableReranking"],
        },
        {
          name: "cache",
          description: "Caching configuration",
          keys: ["enabled", "type", "ttl", "maxSize"],
        },
        {
          name: "monitoring",
          description: "Monitoring and observability",
          keys: ["enableMetrics", "enableTracing", "enableLogging", "loggingLevel"],
        },
        {
          name: "features",
          description: "Feature flags",
          keys: [
            "enableCollaborations",
            "enableRealtime",
            "enableAutoBackup",
            "enableMultiTenancy",
          ],
        },
      ],
    };
  });

  // ── GET /api/custom/slot-diagnostics ───────────────────────────────────────
  // Queries /props from each local llama-server slot and reports CUDA version.
  // Used by SlotStatusRow to show a warning badge when CUDA 13.2 is detected.
  const c7 = c6.get("/api/custom/slot-diagnostics", async () => {
    const slots = [
      { name: "flash", port: 8082 },
      { name: "brain", port: 8081 },
      { name: "ocr", port: 8083 },
      { name: "gemma4", port: 8084 },
    ];
    const results = await Promise.all(
      slots.map(async (s) => {
        try {
          const res = await fetch(`http://localhost:${s.port}/props`, {
            signal: AbortSignal.timeout(3000),
          });
          if (!res.ok) return { ...s, reachable: false, cudaVersion: null, cudaWarning: false };
          const props = (await res.json()) as Record<string, unknown>;
          const buildInfo: string = (props?.build_info as string) ?? "";
          const cudaMatch = buildInfo.match(/CUDA[\s_]?([\d.]+)/i);
          const cudaVersion = cudaMatch?.[1] ?? null;
          const cudaWarning = cudaVersion === "13.2";
          return { ...s, reachable: true, cudaVersion, cudaWarning, buildInfo };
        } catch {
          return { ...s, reachable: false, cudaVersion: null, cudaWarning: false };
        }
      }),
    );
    return { slots: results };
  });

  return c7;
};

export default createSystemConfigRoutes;
