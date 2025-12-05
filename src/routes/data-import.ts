/**
 * Data Import Routes
 * Multi-file ingestion with embedding pipeline
 * 
 * Features:
 * - Multi-file batch processing (TXT, CSV, PDF)
 * - Auto-detection and routing to correct handler
 * - Smart chunking (paragraph/row/section aware)
 * - Local embedding via @xenova/transformers
 * - RBAC metadata tagging
 * - Weaviate integration
 * - Complete audit trail
 */

import { Elysia, t } from "elysia";
import { IngestionManager } from "../embeddings/IngestionManager";
import { EmbeddingRouter } from "../embeddings/EmbeddingRouter";
import { AuditLogger } from "../audit/AuditLogger";
import prisma from "../services/prisma";
import { WeaviateService } from "../weaviate/service";
import { toWeaviateClassName } from "../services/collectionNameUtils";
import {
  COLLECTION_PROPERTIES,
  buildRecordProperties,
  ensureCollectionSchema,
} from "../weaviate/collectionSchema";
import weaviate from "weaviate-ts-client";

const router = new EmbeddingRouter();
const auditLogger = new AuditLogger(async (record) => {
  console.log("[AUDIT]", record);
});
const ingestionManager = new IngestionManager(router, auditLogger);

// ─── Metadata helpers ───────────────────────────────────────────────────────

const VALID_DISPLAY_TYPES = new Set([
  "text","image","table","chart_bar","chart_line","chart_scatter",
  "entity","document","product","person","event","link",
]);

function validateDisplayMappings(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, dtype] of Object.entries(raw)) {
    out[field] = VALID_DISPLAY_TYPES.has(dtype) ? dtype : "text";
  }
  return out;
}

function getTopKeywords(records: any[], n: number): { keyword: string; count: number }[] {
  const freq: Record<string, number> = {};
  for (const rec of records) {
    const kws: string[] = rec?.properties?.keywords ?? rec?.keywords ?? [];
    if (Array.isArray(kws)) {
      for (const kw of kws) {
        if (kw && typeof kw === "string") {
          freq[kw] = (freq[kw] || 0) + 1;
        }
      }
    }
  }
  return Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([keyword, count]) => ({ keyword, count }));
}

export default function createDataImportRoutes(app: Elysia, weaviateService: WeaviateService) {
  return app
    // ========================================
    // START IMPORT - Main ingestion endpoint
    // ========================================
    .post("/api/import/start", async ({ body, headers, set }) => {
      const startTime = Date.now();
      
      try {
        console.log(`\n${"=".repeat(60)}`);
        console.log(`📥 IMPORT START ENDPOINT`);
        console.log(`${"=".repeat(60)}\n`);

        // Extract validated data from request
        const bodyData = body as {
          tenant_id?: string;
          user_id?: string;
          collection_name?: string;
          data_records?: any[];
          embedder_config?: Record<string, any>;
          extraction_model?: string;
          context_label?: string;
          field_display_types?: Record<string, string>;
        };
        const tenantId = bodyData.tenant_id;
        const userId = bodyData.user_id;
        const rawCollectionName = bodyData.collection_name;
        // Sanitize to a valid Weaviate class name (must start [A-Z], only [A-Za-z0-9_])
        const collectionName = toWeaviateClassName(rawCollectionName || "");
        const dataRecords = bodyData.data_records || [];
        const embedderConfig = bodyData.embedder_config || {};

        console.log(`📊 Collection (raw): ${rawCollectionName}`);
        console.log(`📊 Collection (sanitized): ${collectionName}`);
        console.log(`📍 Tenant ID from request: ${tenantId}`);
        console.log(`👤 User ID from request: ${userId}`);
        console.log(`📄 Records to import: ${dataRecords.length}`);
        console.log(`🧠 Embedder: ${embedderConfig.provider || "unknown"} / ${embedderConfig.model || "unknown"}`);

        // Validation
        if (!tenantId && !userId) {
          console.error("❌ Missing both tenant_id and user_id");
          set.status = 400;
          return {
            success: false,
            error: "Missing tenant_id or user_id in request",
            import_id: null,
          };
        }

        if (!collectionName) {
          console.error("❌ Missing collection_name");
          set.status = 400;
          return {
            success: false,
            error: "Missing collection_name in request",
            import_id: null,
          };
        }

        if (dataRecords.length === 0) {
          console.error("❌ No data records provided");
          set.status = 400;
          return {
            success: false,
            error: "No data records provided",
            import_id: null,
          };
        }

        // Determine actual user and tenant IDs
        // IMPORTANT: actualTenantId must come from Postgres (user.tenantId), NOT from the
        // client-supplied body param. Using the wrong tenantId causes Collection metadata to
        // be stored under a different tenant, making it invisible on the Data page.
        let user: any = null;
        let actualTenantId: string = "";
        let actualUserId: string = userId || "";

        if (userId) {
          // user_id provided — look up in Postgres to get the real tenantId
          user = await prisma.user.findUnique({
            where: { id: userId },
          });

          if (!user) {
            console.error(`❌ User not found with ID: ${userId}`);
            set.status = 404;
            return {
              success: false,
              error: "User not found",
              import_id: null,
            };
          }

          actualTenantId = user.tenantId || "";
          actualUserId = user.id;
        } else if (tenantId) {
          // Only tenantId provided — resolve the real tenant from Postgres
          // First try: tenantId might actually be a user ID (legacy callers)
          user = await prisma.user.findUnique({
            where: { id: tenantId },
          });

          if (user) {
            actualTenantId = user.tenantId || "";
            actualUserId = user.id;
          } else {
            // tenantId is the real tenant — find the owning user
            const userWithTenant = await prisma.user.findFirst({
              where: { tenantId: tenantId },
            });

            if (!userWithTenant) {
              console.error(`❌ No user found for tenant: ${tenantId}`);
              set.status = 404;
              return {
                success: false,
                error: "No user found for tenant",
                import_id: null,
              };
            }

            user = userWithTenant;
            actualTenantId = tenantId;
            actualUserId = user.id;
          }
        }
        
        if (!actualTenantId) {
          console.error(`❌ User has no associated tenant: ${actualUserId}`);
          set.status = 404;
          return {
            success: false,
            error: "User has no associated tenant",
            import_id: null,
          };
        }
        
        console.log(`✅ Resolved identities:`);
        console.log(`   User ID: ${actualUserId}`);
        console.log(`   Tenant ID: ${actualTenantId}`);

        // Use WEAVIATE_URL (full URL) — WEAVIATE_HOST is just a hostname, not a URL
        const weaviateUrl = process.env.WEAVIATE_URL
          || (process.env.WEAVIATE_HOST
              ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT || "8080"}`
              : "http://localhost:8080");
        console.log(`   Weaviate URL: ${weaviateUrl}`);
        
        const client = weaviate.client({
          scheme: weaviateUrl.startsWith("https") ? "https" : "http",
          host: weaviateUrl.replace(/^https?:\/\//, ""),
        });

        // Test Weaviate connection first
        console.log(`   Testing Weaviate connection...`);
        try {
          const meta = await client.misc.metaGetter().do();
          console.log(`   ✅ Weaviate is responsive`);
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`❌ Failed to connect to Weaviate`);
          console.error(`   URL: ${weaviateUrl}`);
          console.error(`   Error: ${errorMsg}`);
          
          throw new Error(
            `Cannot connect to Weaviate at ${weaviateUrl}. Please ensure:\n` +
            `1. Docker Desktop is running\n` +
            `2. Weaviate container is started\n` +
            `3. Run 'docker-compose up' in your project directory`
          );
        }

        // Create Weaviate collection if it doesn't exist
        console.log(`\n📋 Creating Weaviate collection: ${collectionName}...`);
        
        let collectionExists = false;
        let retries = 0;
        const maxRetries = 3;
        
        while (retries < maxRetries && !collectionExists) {
          try {
            console.log(`   [Weaviate] Checking existing collections... (attempt ${retries + 1}/${maxRetries})`);
            
            const collections = await client.schema.getter().do();
            const exists = collections.classes?.some((c: any) => c.class === collectionName);
            const existingCollection = collections.classes?.find(
              (c: any) => c.class === collectionName
            );

            if (existingCollection) {
              // Check if collection has proper vectorIndexType
              if (!existingCollection.vectorIndexType) {
                console.log(`   ⚠️  Collection exists but lacks vectorIndexType (old schema)`);
                console.log(`   Deleting old collection for recreation...`);
                await client.schema.classDeleter().withClassName(collectionName).do();
                console.log(`   ✅ Old collection deleted`);
                continue;
              } else {
                console.log(`   ✅ Collection already exists with proper schema`);
                collectionExists = true;
                break;
              }
            } else {
              console.log(`   Creating new collection...`);
              await client.schema.classCreator()
                .withClass({
                  class: collectionName,
                  description: `Collection for ${collectionName}`,
                  vectorizer: "none", // We're providing vectors
                  vectorIndexType: "hnsw", // Required for Weaviate v4+
                  // The full canonical list — same one the websocket pipeline uses,
                  // so a collection reports the same columns whoever imported it.
                  properties: COLLECTION_PROPERTIES,
                })
                .do();
              console.log(`   ✅ Collection created`);
              collectionExists = true;
              break;
            }
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            retries++;
            
            if (retries < maxRetries) {
              console.log(`   ⚠️  Failed to check collections, retrying... (${retries}/${maxRetries})`);
              await new Promise(resolve => setTimeout(resolve, 1000));
              continue;
            }
            
            // Other errors should be thrown
            console.error(`❌ Failed to create Weaviate collection:`);
            console.error(`   URL: ${weaviateUrl}`);
            console.error(`   Error: ${errorMsg}`);
            
            throw new Error(
              `Failed to create Weaviate collection: ${errorMsg}`
            );
          }
        }

        // Grow an existing class to the canonical schema. The block above only runs
        // when the class is missing, and a collection imported before the rich
        // columns existed still declares six properties — Weaviate rejects the whole
        // object when it carries an undeclared one, which silently dropped every
        // business field on re-import.
        let schemaProperties: Set<string>;
        try {
          const state = await ensureCollectionSchema(
            client,
            collectionName,
            `Collection for ${collectionName}`
          );
          schemaProperties = new Set(state.properties);
          if (!state.created && state.added.length > 0) {
            console.log(`   ➕ Added ${state.added.length} missing properties to existing collection`);
          }
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`❌ Failed to extend Weaviate collection schema: ${errorMsg}`);
          throw new Error(`Failed to extend Weaviate collection schema: ${errorMsg}`);
        }

        const recordsJson = JSON.stringify(dataRecords);
        const blob = new Blob([recordsJson], { type: "application/json" });
        const file = new File([blob], `${collectionName}.json`, {
          type: "application/json",
        });

        console.log(`\n📤 Processing ${dataRecords.length} records...`);

        // Run embedding via IngestionManager
        const embeddingResult = await ingestionManager.ingestFiles([file], {
          userId: actualUserId,
          organizationId: actualTenantId,
          roles: [user?.role || 'user'],
        });

        if (!embeddingResult.success) {
          console.error(`❌ Embedding failed:`, embeddingResult.summary);
          throw new Error(embeddingResult.summary?.error || "Embedding failed");
        }

        const embeddedObjects = embeddingResult.embeddedObjects || [];
        console.log(`✅ Generated ${embeddedObjects.length} embeddings`);

        // Store in Weaviate
        console.log(`\n📥 Inserting ${embeddedObjects.length} records into Weaviate...`);

        let successCount = 0;
        let failureCount = 0;

        // Use batch API endpoint for efficiency
        try {
          // Build batch objects array. Each chunk is one record of the source
          // array (JsonHandler keeps the record's index), so the original object is
          // still addressable and can be mapped onto the canonical property bag.
          const batchObjects = embeddedObjects.map((obj, i) => {
            const chunkIndex = obj.properties.chunkIndex ?? i;
            const properties: Record<string, unknown> = buildRecordProperties({
              record: dataRecords[chunkIndex],
              content: obj.properties.content,
              tenantId: actualTenantId,
              chunkIndex,
              sourceType: obj.properties.sourceType,
              fileName: obj.properties.fileName,
            });
            // Send only what the class declares — one unknown property fails the object.
            for (const key of Object.keys(properties)) {
              if (!schemaProperties.has(key)) delete properties[key];
            }
            return {
              class: collectionName,
              properties,
              vector: obj.vector
            };
          });

          // Insert via batch REST API - wrap in proper format
          const response = await fetch(`${weaviateUrl}/v1/batch/objects`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              objects: batchObjects
            })
          });

          if (response.ok) {
            const results = await response.json();
            if (Array.isArray(results)) {
              results.forEach((result, index) => {
                if (result.id || result.result?.status === "SUCCESS") {
                  successCount++;
                  console.log(`      ✓ Object ${index + 1}/${embeddedObjects.length} inserted (ID: ${result.id || 'batch-processed'})`);
                } else {
                  failureCount++;
                  console.error(`      ❌ Object ${index + 1}/${embeddedObjects.length}: ${result.result?.errors?.[0] || 'Unknown error'}`);
                }
              });
            } else {
              failureCount = embeddedObjects.length;
              console.error(`   ❌ Unexpected batch response format`);
            }
          } else {
            const errorData = await response.text();
            failureCount = embeddedObjects.length;
            console.error(`   ❌ Batch REST API error: ${response.status}`);
            console.error(`      Error: ${errorData}`);
          }
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          console.error(`   ❌ Batch insertion failed: ${errorMsg}`);
          failureCount = embeddedObjects.length;
        }

        console.log(`\n✅ Weaviate insertion complete`);
        console.log(`   Success: ${successCount}`);
        console.log(`   Failed: ${failureCount}`);

        if (failureCount > 0 && successCount === 0) {
          throw new Error("Failed to add any records to Weaviate");
        }

        // Register Collection metadata for tracking.
        // The upsert reuses an existing registry row for this data class — one
        // Collection object per class, not one per upload.
        console.log(`\n📝 Creating collection metadata...`);
        const collectionId = `collection-${Date.now()}-${collectionName}`;

        // Build richer metadata — sources, categories, keywords, display mappings
        const rawFieldDisplayTypes: Record<string, string> =
          embedderConfig.field_display_types || {};
        const validatedDisplayMappings = validateDisplayMappings(rawFieldDisplayTypes);

        const richMetadata = {
          collection_name: collectionName,
          source_files: [
            ...new Set(
              embeddedObjects
                .map((o: any) => o.properties?.file_name || o.properties?.fileName || o.file_name)
                .filter(Boolean)
            ),
          ],
          record_count: successCount,
          // Read the enrichment from the source records: the embedded objects only
          // carry the six bookkeeping fields, so deriving it from them labelled every
          // record "Unknown" and dropped all keywords.
          category_breakdown: Object.fromEntries(
            Object.entries(
              dataRecords.reduce((acc: Record<string, number>, rec: any) => {
                const cat = rec?.category || "Unknown";
                acc[cat] = (acc[cat] || 0) + 1;
                return acc;
              }, {})
            )
          ),
          top_keywords: getTopKeywords(dataRecords, 20),
          field_names: [...schemaProperties],
          display_mappings: validatedDisplayMappings,
          embedder_model: embedderConfig.model || "unknown",
          extraction_model: bodyData.extraction_model || "unknown",
          context_label: bodyData.context_label || "",
          ingested_at: new Date().toISOString(),
        };

        try {
          await weaviateService.upsertCollectionMetadata({
            id: collectionId,
            tenant_id: actualTenantId,
            name: collectionName,
            weaviate_collection_name: collectionName,
            owner_user_id: actualUserId,
            embedder_provider: embedderConfig.provider,
            embedder_model: embedderConfig.model,
            vector_field: "vector",
            metadata_json: JSON.stringify(richMetadata),
            record_count: successCount,
          });
          console.log(`✅ Collection metadata upserted (tenant: ${actualTenantId})`);

          // Ensure status is "analyzed" so it appears in Available Sources immediately.
          // The upsert already sets status="analyzed", but call again as a safeguard
          // in case the object was partially written.
          await weaviateService.updateCollectionStatus(collectionName, "analyzed");
          console.log(`✅ Collection status set to "analyzed"`);
        } catch (metaError) {
          // Log the full error — this is the primary reason collections don't appear on the Data page
          console.error(`❌ CRITICAL: Failed to create collection metadata. Collection will NOT appear on the Data page.`);
          console.error(`   tenant_id: ${actualTenantId}, collection: ${collectionName}`);
          console.error(`   Error:`, metaError instanceof Error ? metaError.message : metaError);
          // Don't fail the whole import — data is in Weaviate, just the registry entry is missing
        }

        // Generate import tracking ID
        const importId = `import-${Date.now()}-${collectionName}`;
        const duration = Date.now() - startTime;

        console.log(`\n${"=".repeat(60)}`);
        console.log(`✅ IMPORT COMPLETE`);
        console.log(`   Collection: ${collectionName}`);
        console.log(`   Records imported: ${successCount}`);
        console.log(`   Duration: ${(duration / 1000).toFixed(2)}s`);
        console.log(`${"=".repeat(60)}\n`);

        return {
          success: true,
          error: "",
          import_id: importId,
          summary: {
            collection_name: collectionName,
            records_imported: successCount,
            records_failed: failureCount,
            total_chunks: embeddedObjects.length,
            duration_ms: duration,
            embedder: {
              provider: embedderConfig.provider,
              model: embedderConfig.model,
            },
          },
        };
      } catch (error) {
        const errorMsg =
          error instanceof Error ? error.message : "Unknown error";
        console.error("❌ Import failed:", errorMsg);
        
        set.status = 500;
        return {
          success: false,
          error: errorMsg,
          import_id: null,
        };
      }
    })

    // NOTE: /api/import/analyze removed — canonical route is in collections.ts (2026-04-21)

    // ========================================
    // GET IMPORT STATUS
    // ========================================
    .get("/api/import/status/:importId", async ({ params }) => {
      try {
        const { importId } = params;

        // Simple status return - collection tracking is in Weaviate

        return {
          import_id: importId,
          status: "complete",
          progress: 100,
          message: "Import completed successfully",
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    })

    // ========================================
    // MARK COLLECTION AS PROCESSED
    // ========================================
    .post("/collections/:user_id/:collectionName/process", async ({ params, set }) => {
      try {
        const { user_id: userId, collectionName } = params;

        // Get user's tenant
        const user = await prisma.user.findUnique({
          where: { id: userId },
        });

        if (!user) {
          set.status = 404;
          return { success: false, error: "User not found" };
        }

        const tenantId = user.tenantId || userId;
        
        if (!tenantId) {
          set.status = 404;
          return { success: false, error: "User has no associated tenant" };
        }

        // Collection metadata is managed in Weaviate via WeaviateService
        // Just acknowledge the discard action
        console.log(`✅ Collection ${collectionName} marked as processed for tenant ${tenantId}`);

        return { success: true };
      } catch (error) {
        console.error("[process-collection] Error:", error);
        set.status = 500;
        return { success: false, error: "Internal server error" };
      }
    })

    // ========================================
    // GET SUPPORTED FILE TYPES
    // ========================================
    .get("/api/import/supported-types", async () => {
      return {
        types: router.getSupportedTypes(),
        embedders: [
          {
            provider: "local",
            models: [
              {
                name: "sentence-transformers/all-mpnet-base-v2",
                dimension: 384,
                description: "Best for text & semantic search",
              },
              {
                name: "sentence-transformers/all-minilm-l6-v2",
                dimension: 384,
                description: "Faster, lighter alternative",
              },
              {
                name: "Xenova/gte-small",
                dimension: 384,
                description: "Best for CSV & structured data",
              },
            ],
          },
        ],
      };
    });
}



