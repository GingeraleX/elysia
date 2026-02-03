/**
 * Ingestion Manager
 * Main orchestrator for multi-file embedding pipeline
 */

import type { EmbeddingRouter } from "./embedding-router";
import { BatchProcessor } from "./batch-processor";
import type { AuditLogger } from "../audit/audit-logger";
import type { EmbeddedObject, UserContext } from "./types";
import { getBestModelForRole, getModelProvider } from "./providers/model-registry";
import { logInfo } from "../services/pipeline-logger";

export interface IngestionSummary {
  totalFiles?: number;
  totalChunks?: number;
  byType?: Record<string, { files: number; chunks: number }>;
  duration?: string;
  error?: string;
}

export class IngestionManager {
  constructor(
    private router: EmbeddingRouter,
    private audit: AuditLogger,
    private weaviateHost: string = process.env.WEAVIATE_HOST || "localhost:8080"
  ) {}

  async ingestFiles(
    files: File[],
    userContext: UserContext
  ): Promise<{ success: boolean; summary: IngestionSummary; embeddedObjects?: EmbeddedObject[] }> {
    const startTime = Date.now();

    logInfo(`\n${"=".repeat(60)}`);
    logInfo(`📥 INGESTION MANAGER - Processing ${files.length} files`);
    logInfo(`${"=".repeat(60)}\n`);

    try {
      await this.audit.logIngestionStart(
        userContext.userId,
        userContext.organizationId,
        files.length
      );

      const allEmbeddedObjects: EmbeddedObject[] = [];
      const summary = {
        totalFiles: files.length,
        totalChunks: 0,
        byType: {} as Record<string, { files: number; chunks: number }>,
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
            rawChunks.length
          );

          // Get best model for this file type
          const modelConfig = getBestModelForRole(sourceType);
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
          const provider = await getModelProvider(modelConfig);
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
            modelConfig.modelName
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
            { fileName: file.name }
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
        duration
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
        error instanceof Error ? error.message : "unknown error"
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

