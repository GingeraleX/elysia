/**
 * Embeddings Route
 * Clean, simple file upload → embed → store pipeline
 * NO GraphQL - pure REST API
 */

import { Elysia, t } from "elysia";
import { PrismaClient } from "@prisma/client";
import { EmbeddingService } from "../services/EmbeddingService";
import { WeaviateService } from "../services/WeaviateService";
import { RagService, Chunk } from "../services/RagService";

const prisma = new PrismaClient() as any;
const embeddingService = new EmbeddingService();
const ragService = new RagService();

export function createEmbeddingsRoute(app: Elysia) {
  return app
    // ========================================
    // UPLOAD & EMBED FILES
    // ========================================
    .post(
      "/api/embeddings/upload",
      async ({ body, headers, set }) => {
        const startTime = Date.now();
        const requestId = `embed-${Date.now()}`;

        try {
          console.log(`\n${"=".repeat(70)}`);
          console.log(`🚀 EMBEDDING PIPELINE START - ${requestId}`);
          console.log(`${"=".repeat(70)}\n`);

          // Parse form data
          const formData = body as any;
          const tenantId = formData.tenantId || headers["x-tenant-id"];
          const collectionName = formData.collectionName;
          const file = formData.file;

          // Validation
          if (!tenantId) {
            set.status = 400;
            return { success: false, error: "Missing tenantId" };
          }

          if (!collectionName) {
            set.status = 400;
            return { success: false, error: "Missing collectionName" };
          }

          if (!file) {
            set.status = 400;
            return { success: false, error: "No file uploaded" };
          }

          console.log(`📝 Collection: ${collectionName}`);
          console.log(`🏢 Tenant: ${tenantId}`);
          console.log(`📄 File: ${file.name} (${file.type})`);

          // Get tenant config
          const tenantConfig = await prisma.tenantConfig.findFirst({
            where: { tenantId },
          });

          if (!tenantConfig) {
            set.status = 404;
            return { success: false, error: "Tenant not found" };
          }

          const weaviateUrl = tenantConfig.weaviateUrl || "http://localhost:8080";
          const weaviate = new WeaviateService(weaviateUrl);

          // Check Weaviate health
          const isHealthy = await weaviate.isHealthy();
          if (!isHealthy) {
            console.error("❌ Weaviate is not responding");
            set.status = 503;
            return { success: false, error: "Weaviate service unavailable" };
          }
          console.log(`✅ Weaviate is healthy`);

          // Create collection if needed
          await weaviate.createCollection(collectionName, 384);

          // Step 1: Extract chunks from file
          console.log(`\n📂 STEP 1: Extracting chunks...`);
          const fileContent = await (file as File).text();
          const mimeType = file.type || "text/plain";
          let chunks: Chunk[] = [];

          if (mimeType.includes("json") || file.name.endsWith(".json")) {
            chunks = ragService.processJsonFile(fileContent, file.name);
          } else if (mimeType.includes("csv") || file.name.endsWith(".csv")) {
            chunks = ragService.processCsvFile(fileContent, file.name);
          } else if (mimeType.includes("pdf") || file.name.endsWith(".pdf")) {
            // TODO: Implement PDF processing
            chunks = ragService.processPdfFile(file.name);
          } else {
            // Default to text
            chunks = ragService.processTextFile(fileContent, file.name);
          }

          if (chunks.length === 0) {
            set.status = 400;
            return { success: false, error: "No content extracted from file" };
          }

          console.log(`✅ Extracted ${chunks.length} chunks`);

          // Step 2: Generate embeddings
          console.log(`\n🧠 STEP 2: Generating embeddings...`);
          const chunkTexts = chunks.map((c) => c.content);
          const vectors = await embeddingService.embed(chunkTexts);
          console.log(`✅ Generated ${vectors.length} embeddings`);

          // Step 3: Prepare Weaviate objects
          console.log(`\n📦 STEP 3: Preparing objects...`);
          const fileId = `${tenantId}-${Date.now()}-${Math.random().toString(36).substring(7)}`;
          const now = new Date().toISOString();

          const weaviateObjects = chunks.map((chunk, idx) => ({
            class: collectionName,
            properties: {
              content: chunk.content,
              fileName: file.name,
              fileId,
              chunkIndex: chunk.index,
              sourceType: mimeType.includes("csv") ? "csv" : mimeType.includes("json") ? "json" : "text",
              organizationId: tenantId,
              userId: headers["x-user-id"] || "system",
              uploadedAt: now,
              modelName: embeddingService.getModelName(),
            },
            vector: vectors[idx],
          }));

          // Step 4: Insert into Weaviate
          console.log(`\n📥 STEP 4: Inserting into Weaviate...`);
          const { success, failed } = await weaviate.insertObjects(collectionName, weaviateObjects);

          // Step 5: Save metadata
          console.log(`\n💾 STEP 5: Saving metadata...`);
          const collection = await prisma.dataCollection.upsert({
            where: {
              weaviateCollectionName_tenantId: {
                weaviateCollectionName: collectionName,
                tenantId,
              },
            },
            update: {
              recordCount: {
                increment: success,
              },
              updatedAt: new Date(),
            },
            create: {
              tenantId,
              weaviateCollectionName: collectionName,
              displayName: collectionName,
              recordCount: success,
              embedderProvider: "local",
              embedderModel: embeddingService.getModelName(),
              vectorField: "content",
              status: "active",
            },
          });

          const duration = Date.now() - startTime;

          console.log(`\n${"=".repeat(70)}`);
          console.log(`✅ EMBEDDING PIPELINE COMPLETE`);
          console.log(`   Files processed: 1`);
          console.log(`   Chunks created: ${chunks.length}`);
          console.log(`   Embeddings generated: ${vectors.length}`);
          console.log(`   Inserted successfully: ${success}`);
          console.log(`   Failed: ${failed}`);
          console.log(`   Duration: ${(duration / 1000).toFixed(2)}s`);
          console.log(`${"=".repeat(70)}\n`);

          return {
            success: true,
            requestId,
            collectionId: collection.id,
            fileName: file.name,
            chunksCreated: chunks.length,
            embeddingsGenerated: vectors.length,
            insertedToWeaviate: success,
            failedInsertions: failed,
            durationSeconds: (duration / 1000).toFixed(2),
          };
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`\n❌ PIPELINE FAILED: ${errorMsg}\n`);

          set.status = 500;
          return {
            success: false,
            requestId,
            error: errorMsg,
          };
        }
      },
      {
        body: t.Object({
          tenantId: t.Optional(t.String()),
          collectionName: t.String(),
          file: t.Unknown(), // File object
        }),
      }
    )

    // ========================================
    // SEARCH EMBEDDINGS
    // ========================================
    .post(
      "/api/embeddings/search",
      async ({ body, headers, set }) => {
        try {
          const { collectionName, query, limit = 10 } = body as any;
          const tenantId = headers["x-tenant-id"];

          if (!tenantId || !collectionName || !query) {
            set.status = 400;
            return {
              success: false,
              error: "Missing required fields: tenantId, collectionName, query",
            };
          }

          console.log(`🔍 Searching ${collectionName}: "${query}"`);

          // Get tenant config
          const tenantConfig = await prisma.tenantConfig.findFirst({
            where: { tenantId },
          });

          if (!tenantConfig) {
            set.status = 404;
            return { success: false, error: "Tenant not found" };
          }

          const weaviateUrl = tenantConfig.weaviateUrl || "http://localhost:8080";
          const weaviate = new WeaviateService(weaviateUrl);

          // Embed query
          const queryVector = await embeddingService.embed([query]);

          // Search Weaviate
          const results = await weaviate.search(collectionName, queryVector[0], limit);

          console.log(`✅ Found ${results.count} results`);

          return {
            success: true,
            query,
            results: results.objects,
            count: results.count,
          };
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`❌ Search failed: ${errorMsg}`);

          set.status = 500;
          return {
            success: false,
            error: errorMsg,
          };
        }
      },
      {
        body: t.Object({
          collectionName: t.String(),
          query: t.String(),
          limit: t.Optional(t.Number()),
        }),
      }
    )

    // ========================================
    // LIST COLLECTIONS
    // ========================================
    .get("/api/embeddings/collections", async ({ headers, set }) => {
      try {
        const tenantId = headers["x-tenant-id"];

        if (!tenantId) {
          set.status = 400;
          return { success: false, error: "Missing tenantId header" };
        }

        const collections = await prisma.dataCollection.findMany({
          where: { tenantId },
          orderBy: { createdAt: "desc" },
        });

        return {
          success: true,
          collections,
          count: collections.length,
        };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        set.status = 500;
        return { success: false, error: errorMsg };
      }
    })

    // ========================================
    // DELETE COLLECTION
    // ========================================
    .delete("/api/embeddings/collections/:collectionName", async ({ params, headers, set }) => {
      try {
        const { collectionName } = params as { collectionName: string };
        const tenantId = headers["x-tenant-id"];

        if (!tenantId) {
          set.status = 400;
          return { success: false, error: "Missing tenantId header" };
        }

        // Delete from Weaviate
        const tenantConfig = await prisma.tenantConfig.findFirst({
          where: { tenantId },
        });

        if (tenantConfig) {
          const weaviate = new WeaviateService(tenantConfig.weaviateUrl || "http://localhost:8080");
          await weaviate.deleteCollection(collectionName);
        }

        // Delete from database
        await prisma.dataCollection.deleteMany({
          where: {
            weaviateCollectionName: collectionName,
            tenantId,
          },
        });

        console.log(`✅ Deleted collection: ${collectionName}`);

        return { success: true, message: `Collection ${collectionName} deleted` };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(`❌ Delete failed: ${errorMsg}`);

        set.status = 500;
        return { success: false, error: errorMsg };
      }
    });
}

