/**
 * The sections `GET /system/config/schema` advertises, as data.
 *
 * A listing of what the page may edit, kept apart from the handler that returns
 * it so a new section is a one-line addition here rather than an edit inside a
 * route body. `name` is keyed to the seed's own keys, so a section this page does
 * not hold is a compile error; the keys inside a section are checked against the
 * seed at runtime, because two sections legitimately share a key name.
 */

import type { SystemConfig } from "./system-config-seed";

interface ConfigSchemaSection {
  name: keyof SystemConfig;
  description: string;
  keys: readonly string[];
}

export const CONFIG_SCHEMA_SECTIONS: readonly ConfigSchemaSection[] = [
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
    keys: ["enableCollaborations", "enableRealtime", "enableAutoBackup", "enableMultiTenancy"],
  },
];
