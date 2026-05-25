/**
 * Embedding System Types
 * Core interfaces for modular embedding pipeline
 */

export interface UserContext {
  userId: string;
  organizationId: string;
  roles: string[];
}

export interface RawChunk {
  content: string;
  index: number;
  metadata?: Record<string, unknown>;
}

export interface EmbeddedObjectProperties {
  content: string;
  chunkIndex?: number;
  fileName?: string;
  fileId?: string;
  sourceType?: string;
  allowedRoles?: string[];
  organizationId?: string;
  visibility?: string;
  [key: string]: unknown;
}

export interface EmbeddedObject {
  className: string;
  properties: EmbeddedObjectProperties;
  vector: number[];
  metadata: {
    sourceType: "text" | "csv" | "pdf";
    fileName: string;
    fileId: string;
    chunkIndex: number;
    userId: string;
    organizationId: string;
    roles: string[];
    uploadedAt: string;
    modelProvider: string;
    modelName: string;
  };
}

export interface EmbeddingHandler {
  supports(mime: string): boolean;
  extractChunks(file: File): Promise<RawChunk[]>;
  sourceType(): "text" | "csv" | "pdf";
}

export interface ModelProvider {
  name(): string;
  embed(texts: string[]): Promise<number[][]>;
  dimension(): number;
}

/**
 * How the embedder retries a failed batch.
 *
 * Distinct from `infrastructure/weaviate/retry.ts`'s `RetryOptions`, which takes
 * a sleep hook and a logger because it retries client calls rather than batches;
 * the two shared a name and nothing else.
 */
export interface EmbeddingRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
}

export interface ModelConfig {
  provider: string;
  modelName: string;
  dimension: number;
  bestFor: string[];
}

export enum DocumentRole {
  TEXT = "text",
  CSV = "csv",
  PDF = "pdf",
}
