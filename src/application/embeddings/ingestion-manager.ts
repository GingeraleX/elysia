/**
 * Ingestion Manager
 *
 * The orchestration the import route exposes through `IngestionPort`: for every
 * file, resolve a handler, extract its chunks, build the objects, embed them and
 * total the result. The stages it composes already live apart — extraction in
 * `services/ingestion/extract/`, batch sizing in `services/ingestion/pipeline/` —
 * but the manager used to reach into the model registry itself, so the only way to
 * run it was with a real embedding model.
 *
 * What it cannot own is a parameter now: which model suits a source type, and how
 * to build its provider. Production passes the registry; a test passes fakes and
 * drives `ingestFiles` end to end with no transformer, network call or database.
 * `ingestFiles(files, userContext)` is unchanged, so neither the route nor
 * `IngestionPort` moves.
 */

import type { EmbeddingRouter } from "./embedding-router";
import { BatchProcessor } from "./batch-processor";
import type { AuditLogger } from "../../infrastructure/observability/audit-logger";
import type {
  EmbeddingHandler,
  EmbeddedObject,
  ModelConfig,
  ModelProvider,
  UserContext,
} from "./types";
import {
  getBestModelForRole,
  getModelProvider,
} from "../../infrastructure/embeddings/providers/model-registry";
import { logInfo } from "../../shared/pipeline-logger";

/** The one capability the manager needs from the MIME router. */
export type FileRouter = Pick<EmbeddingRouter, "resolve">;

/** The audit events an ingestion emits — these five, and no others. */
export type IngestionAudit = Pick<
  AuditLogger,
  | "logIngestionStart"
  | "logFileParsed"
  | "logEmbeddingProcessed"
  | "logIngestionComplete"
  | "logError"
>;

/** The source types a handler reports, and the key the registry is asked about. */
export type SourceType = ReturnType<EmbeddingHandler["sourceType"]>;

/**
 * Model choice and provider construction.
 *
 * Both are module-level imports in production and fakes in a test; injecting them
 * is what makes the whole pipeline runnable offline.
 */
export interface IngestionModelDeps {
  bestFor(role: SourceType): ModelConfig;
  providerFor(config: ModelConfig): Promise<ModelProvider>;
}

const productionModelDeps: IngestionModelDeps = {
  bestFor: getBestModelForRole,
  providerFor: getModelProvider,
};

export interface IngestionSummary {
  totalFiles?: number;
  totalChunks?: number;
  byType?: Record<string, { files: number; chunks: number }>;
  duration?: string;
  error?: string;
}

export class IngestionManager {
  constructor(
    private router: FileRouter,
    private audit: IngestionAudit,
    private models: IngestionModelDeps = productionModelDeps,
  ) {}

  async ingestFiles(
    files: File[],
    userContext: UserContext,
  ): Promise<{ success: boolean; summary: IngestionSummary; embeddedObjects?: EmbeddedObject[] }> {
    const startTime = Date.now();

    logInfo(`\n${"=".repeat(60)}`);
    logInfo(`📥 INGESTION MANAGER - Processing ${files.length} files`);
    logInfo(`${"=".repeat(60)}\n`);

    try {
      await this.audit.logIngestionStart(
        userContext.userId,
        userContext.organizationId,
        files.length,
      );

      const allEmbeddedObjects: EmbeddedObject[] = [];
      const byType: Record<string, { files: number; chunks: number }> = {};
      const summary = {
        totalFiles: files.length,
        totalChunks: 0,
        byType,
      };

      // Process each file
      for (const file of files) {
        try {
          const handler = this.router.resolve(file.type);
          const sourceType = handler.sourceType();
          const fileId = `${Date.now()}-${Math.random().toString(36).substring(7)}-${file.name}`;

          logInfo(`\n📄 Processing: ${file.name} (${sourceType})`);

          // Extract chunks
          const rawChunks = await handler.extractChunks(file);
          logInfo(`   → Extracted ${rawChunks.length} chunks`);

          await this.audit.logFileParsed(
            userContext.userId,
            userContext.organizationId,
            file.name,
            fileId,
            rawChunks.length,
          );

          // Get best model for this file type
          const modelConfig = this.models.bestFor(sourceType);
          logInfo(`   → Using model: ${modelConfig.modelName}`);

          // Create embedded objects with metadata
          const embeddedObjects: EmbeddedObject[] = rawChunks.map((chunk) => ({
            className: sourceType === "csv" ? "Table" : "Document",
            properties: {
              content: chunk.content,
              chunkIndex: chunk.index,
              fileName: file.name,
              fileId,
              sourceType,
              allowedRoles: userContext.roles,
              organizationId: userContext.organizationId,
              visibility: "private",
            },
            vector: [],
            metadata: {
              sourceType,
              fileName: file.name,
              fileId,
              chunkIndex: chunk.index,
              userId: userContext.userId,
              organizationId: userContext.organizationId,
              roles: userContext.roles,
              uploadedAt: new Date().toISOString(),
              modelProvider: modelConfig.provider,
              modelName: modelConfig.modelName,
            },
          }));

          // Get embedding provider
          const provider = await this.models.providerFor(modelConfig);
          const batcher = new BatchProcessor(provider);

          // Embed objects
          const embedded = await batcher.embedObjects(embeddedObjects);
          logInfo(`   ✓ Embedded ${embedded.length} chunks`);

          await this.audit.logEmbeddingProcessed(
            userContext.userId,
            userContext.organizationId,
            fileId,
            file.name,
            embedded.length,
            modelConfig.modelName,
          );

          allEmbeddedObjects.push(...embedded);

          // Update summary
          if (!summary.byType[sourceType]) {
            summary.byType[sourceType] = { files: 0, chunks: 0 };
          }
          summary.byType[sourceType].files += 1;
          summary.byType[sourceType].chunks += embedded.length;
        } catch (error) {
          console.error(`❌ Failed to process ${file.name}:`, error);
          await this.audit.logError(
            "file_processing",
            userContext.userId,
            userContext.organizationId,
            error instanceof Error ? error.message : "unknown error",
            { fileName: file.name },
          );
        }
      }

      summary.totalChunks = allEmbeddedObjects.length;
      const duration = Date.now() - startTime;

      logInfo(`\n${"=".repeat(60)}`);
      logInfo(`✅ INGESTION COMPLETE`);
      logInfo(`   Total files: ${summary.totalFiles}`);
      logInfo(`   Total chunks: ${summary.totalChunks}`);
      logInfo(`   Duration: ${(duration / 1000).toFixed(2)}s`);
      logInfo(`${"=".repeat(60)}\n`);

      await this.audit.logIngestionComplete(
        userContext.userId,
        userContext.organizationId,
        summary.totalChunks,
        duration,
      );

      return {
        success: true,
        summary: {
          ...summary,
          duration: `${(duration / 1000).toFixed(2)}s`,
        },
        embeddedObjects: allEmbeddedObjects,
      };
    } catch (error) {
      console.error("❌ Ingestion failed:", error);
      await this.audit.logError(
        "ingestion",
        userContext.userId,
        userContext.organizationId,
        error instanceof Error ? error.message : "unknown error",
      );

      return {
        success: false,
        summary: {
          error: error instanceof Error ? error.message : "unknown error",
        },
      };
    }
  }
}
