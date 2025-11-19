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
  metadata?: Record<string, any>;
}

export interface EmbeddedObject {
  className: string;
  properties: Record<string, any>;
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

export interface RetryOptions {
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
  PDF = "pdf"
}

