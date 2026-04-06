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

import type { DecoratedApp } from "../app/base";
import { IngestionManager } from "../embeddings/ingestion-manager";
import { EmbeddingRouter } from "../embeddings/embedding-router";
import { AuditLogger } from "../audit/audit-logger";
import type { ClientPort, CollectionMetadataPort, TenantPort } from "./route-deps";
import { toWeaviateClassName } from "../services/collection-name-utils";
import { logInfo } from "../services/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { denialResponse, resolveCallerScope, scopeDepsFor } from "../services/caller-scope";
import { resolveDisplayTypes } from "../services/display-types";

const router = new EmbeddingRouter();
const auditLogger = new AuditLogger(async (record) => {
  logInfo("[AUDIT]", record);
});
const ingestionManager = new IngestionManager(router, auditLogger);

// ─── Metadata helpers ───────────────────────────────────────────────────────

function getTopKeywords(records: unknown[], n: number): { keyword: string; count: number }[] {
  const freq: Record<string, number> = {};
  for (const rec of records) {
    const r = rec as { properties?: { keywords?: unknown }; keywords?: unknown };
    const kws: unknown = r?.properties?.keywords ?? r?.keywords ?? [];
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

interface EmbedderConfig {
  provider?: string;
  model?: string;
  field_display_types?: Record<string, string>;
  [key: string]: unknown;
}

/** The slice of GET /v1/schema this route reads: class name and index type. */
interface SchemaResponse {
  classes?: { class?: string; vectorIndexType?: string }[];
}

/**
 * What this route needs from the ingestion pipeline.
 *
 * One method, so a test can drive the handler to the metadata it writes without
 * standing up the embedding model — reaching the display mappings through the
 * real pipeline means loading a transformer.
 */
export type IngestionPort = Pick<IngestionManager, "ingestFiles">;

export default function createDataImportRoutes(
  app: DecoratedApp,
  // The tenant port is what the caller guard needs; the collection port is what the
  // import itself touches. Asking for both by name keeps the writable surface visible.
  weaviateService: CollectionMetadataPort & ClientPort & TenantPort,
  // Injected by the test that asserts the metadata wiring; production uses the
  // module-scope manager built from the real router and audit sink below.
  ingestion: IngestionPort = ingestionManager,
) {
  return (
    app
      // ========================================
      // START IMPORT - Main ingestion endpoint
      // ========================================
      .post("/api/import/start", async ({ body, headers, set }) => {
        const startTime = Date.now();

        try {
          logInfo(`\n${"=".repeat(60)}`);
          logInfo(`📥 IMPORT START ENDPOINT`);
          logInfo(`${"=".repeat(60)}\n`);

          // Extract validated data from request
          const bodyData = body as {
            tenant_id?: string;
            user_id?: string;
            collection_name?: string;
            data_records?: unknown[];
            embedder_config?: EmbedderConfig;
            extraction_model?: string;
            context_label?: string;
            field_display_types?: Record<string, string>;
          };
          const rawCollectionName = bodyData.collection_name;
          // Sanitize to a valid Weaviate class name (must start [A-Z], only [A-Za-z0-9_])
          const collectionName = toWeaviateClassName(rawCollectionName || "");
          const dataRecords = bodyData.data_records || [];
          const embedderConfig: EmbedderConfig = bodyData.embedder_config || {};

          logInfo(`📊 Collection (raw): ${rawCollectionName}`);
          logInfo(`📊 Collection (sanitized): ${collectionName}`);
          logInfo(`📍 Tenant ID claimed by body: ${bodyData.tenant_id ?? "(none)"}`);
          logInfo(`👤 User ID claimed by body: ${bodyData.user_id ?? "(none)"}`);
          logInfo(`📄 Records to import: ${dataRecords.length}`);
          logInfo(
            `🧠 Embedder: ${embedderConfig.provider || "unknown"} / ${embedderConfig.model || "unknown"}`,
          );

          // Who is this, and which tenant may they write to?
          //
          // The body used to decide both: `tenant_id` picked the tenant and `user_id`
          // was looked up in PostgreSQL, so any caller could import into any tenant by
          // naming it, and an anonymous caller could act as an account. The scope
          // resolves the identity from the credential instead — a guest lands in the
          // showcase tenant, a member in their own — and refuses a member naming
          // another user, a guest naming an account, and a write by an unapproved one.
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: (bodyData.user_id ?? "").trim(),
              action: "write",
            },
            scopeDepsFor(weaviateService),
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const actualUserId = scoped.scope.userId;
          const actualTenantId = scoped.scope.tenantId;

          // `tenant_id` is only a claim now: it may confirm the tenant the credential
          // resolved, never choose a different one.
          const claimedTenantId = (bodyData.tenant_id ?? "").trim();
          if (claimedTenantId && claimedTenantId !== actualTenantId) {
            console.error(
              `❌ tenant_mismatch: body names ${claimedTenantId}, caller owns ${actualTenantId ?? "(none)"}`,
            );
            return denialResponse("tenant_mismatch");
          }

          if (!actualTenantId) {
            // An unresolvable scope refuses the write rather than falling back to a
            // default tenant: showing nothing is the only safe answer.
            console.error(`❌ Caller ${actualUserId || "(anonymous)"} has no tenant`);
            return denialResponse("forbidden", "Caller has no tenant");
          }

          if (!actualUserId) {
            console.error("❌ No user_id for an anonymous caller");
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              success: false,
              error: "Missing user_id in request",
              import_id: null,
            };
          }

          if (!collectionName) {
            console.error("❌ Missing collection_name");
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              success: false,
              error: "Missing collection_name in request",
              import_id: null,
            };
          }

          if (dataRecords.length === 0) {
            console.error("❌ No data records provided");
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              success: false,
              error: "No data records provided",
              import_id: null,
            };
          }

          logInfo(`✅ Resolved identities:`);
          logInfo(
            `   User ID: ${actualUserId} (${scoped.scope.guest ? "guest" : scoped.scope.role})`,
          );
          logInfo(`   Tenant ID: ${actualTenantId}`);

          // Use WEAVIATE_URL (full URL) — WEAVIATE_HOST is just a hostname, not a URL
          const weaviateUrl =
            process.env.WEAVIATE_URL ||
            (process.env.WEAVIATE_HOST
              ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT || "8080"}`
              : "http://localhost:8080");
          logInfo(`   Weaviate URL: ${weaviateUrl}`);

          const client = await weaviateService.v3Client();

          // Test Weaviate connection first. v3's client has no misc namespace (that
          // was v2's shape), and this route already speaks REST for batch insert and
          // the schema read below, so the readiness probe is the REST one.
          logInfo(`   Testing Weaviate connection...`);
          try {
            const metaResponse = await fetch(`${weaviateUrl}/v1/meta`);
            if (!metaResponse.ok) throw new Error(`HTTP ${metaResponse.status}`);
            logInfo(`   ✅ Weaviate is responsive`);
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            console.error(`❌ Failed to connect to Weaviate`);
            console.error(`   URL: ${weaviateUrl}`);
            console.error(`   Error: ${errorMsg}`);

            throw new Error(
              `Cannot connect to Weaviate at ${weaviateUrl}. Please ensure:\n` +
                `1. Docker Desktop is running\n` +
                `2. Weaviate container is started\n` +
                `3. Run 'docker-compose up' in your project directory`,
              { cause: error },
            );
          }

          // Create Weaviate collection if it doesn't exist
          logInfo(`\n📋 Creating Weaviate collection: ${collectionName}...`);

          let collectionExists = false;
          let retries = 0;
          const maxRetries = 3;

          while (retries < maxRetries && !collectionExists) {
            try {
              logInfo(
                `   [Weaviate] Checking existing collections... (attempt ${retries + 1}/${maxRetries})`,
              );

              // The class schema's vectorIndexType is the reason this guard exists, and
              // the v3 collection config does not expose it (a CollectionConfig has
              // vectorizers and an inverted index, not the index type). The REST schema
              // does, and this route already speaks REST for its batch insert.
              const schemaResponse = await fetch(`${weaviateUrl}/v1/schema`);
              const schema: SchemaResponse = await schemaResponse.json();
              const existingCollection = schema.classes?.find((c) => c.class === collectionName);

              if (existingCollection) {
                // Check if collection has proper vectorIndexType
                if (!existingCollection.vectorIndexType) {
                  logInfo(`   ⚠️  Collection exists but lacks vectorIndexType (old schema)`);
                  logInfo(`   Deleting old collection for recreation...`);
                  await client.collections.delete(collectionName);
                  logInfo(`   ✅ Old collection deleted`);
                  continue;
                } else {
                  logInfo(`   ✅ Collection already exists with proper schema`);
                  collectionExists = true;
                  break;
                }
              } else {
                logInfo(`   Creating new collection...`);
                await client.collections.createFromSchema({
                  class: collectionName,
                  description: `Collection for ${collectionName}`,
                  vectorizer: "none", // We're providing vectors
                  vectorIndexType: "hnsw", // Required for Weaviate v4+
                  properties: [
                    {
                      name: "content",
                      dataType: ["text"],
                    },
                    {
                      name: "record_id",
                      dataType: ["text"],
                    },
                    {
                      name: "tenant_id",
                      dataType: ["text"],
                    },
                    {
                      name: "chunk_index",
                      dataType: ["int"],
                    },
                    {
                      name: "source_type",
                      dataType: ["text"],
                    },
                    {
                      name: "file_name",
                      dataType: ["text"],
                    },
                  ],
                });
                logInfo(`   ✅ Collection created`);
                collectionExists = true;
                break;
              }
            } catch (error) {
              const errorMsg = error instanceof Error ? error.message : String(error);
              retries++;

              if (retries < maxRetries) {
                logInfo(
                  `   ⚠️  Failed to check collections, retrying... (${retries}/${maxRetries})`,
                );
                await new Promise((resolve) => setTimeout(resolve, 1000));
                continue;
              }

              // Other errors should be thrown
              console.error(`❌ Failed to create Weaviate collection:`);
              console.error(`   URL: ${weaviateUrl}`);
              console.error(`   Error: ${errorMsg}`);

              throw new Error(`Failed to create Weaviate collection: ${errorMsg}`, {
                cause: error,
              });
            }
          }

          const recordsJson = JSON.stringify(dataRecords);
          const blob = new Blob([recordsJson], { type: "application/json" });
          const file = new File([blob], `${collectionName}.json`, {
            type: "application/json",
          });

          logInfo(`\n📤 Processing ${dataRecords.length} records...`);

          // Run embedding via IngestionManager
          const embeddingResult = await ingestion.ingestFiles([file], {
            userId: actualUserId,
            organizationId: actualTenantId,
            roles: [scoped.scope.role],
          });

          if (!embeddingResult.success) {
            console.error(`❌ Embedding failed:`, embeddingResult.summary);
            throw new Error(embeddingResult.summary?.error || "Embedding failed");
          }

          const embeddedObjects = embeddingResult.embeddedObjects || [];
          logInfo(`✅ Generated ${embeddedObjects.length} embeddings`);

          // Store in Weaviate
          logInfo(`\n📥 Inserting ${embeddedObjects.length} records into Weaviate...`);

          let successCount = 0;
          let failureCount = 0;

          // Use batch API endpoint for efficiency
          try {
            // Build batch objects array
            const batchObjects = embeddedObjects.map((obj, i) => ({
              class: collectionName,
              properties: {
                content: obj.properties.content,
                chunk_index: obj.properties.chunkIndex || i,
                tenant_id: actualTenantId,
                source_type: obj.properties.sourceType || "imported",
                file_name: obj.properties.fileName || "unknown",
              },
              vector: obj.vector,
            }));

            // Insert via batch REST API - wrap in proper format
            const response = await fetch(`${weaviateUrl}/v1/batch/objects`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                objects: batchObjects,
              }),
            });

            if (response.ok) {
              const results = await response.json();
              if (Array.isArray(results)) {
                results.forEach((result, index) => {
                  if (result.id || result.result?.status === "SUCCESS") {
                    successCount++;
                    logInfo(
                      `      ✓ Object ${index + 1}/${embeddedObjects.length} inserted (ID: ${result.id || "batch-processed"})`,
                    );
                  } else {
                    failureCount++;
                    console.error(
                      `      ❌ Object ${index + 1}/${embeddedObjects.length}: ${result.result?.errors?.[0] || "Unknown error"}`,
                    );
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

          logInfo(`\n✅ Weaviate insertion complete`);
          logInfo(`   Success: ${successCount}`);
          logInfo(`   Failed: ${failureCount}`);

          if (failureCount > 0 && successCount === 0) {
            throw new Error("Failed to add any records to Weaviate");
          }

          // Create Collection metadata for tracking
          logInfo(`\n📝 Creating collection metadata...`);
          const collectionId = `collection-${Date.now()}-${collectionName}`;

          // Build richer metadata — sources, categories, keywords, display mappings
          // The mapping arrives at the top level (what the import wizard sends) and/or
          // inside embedder_config (older callers). Reading only the nested copy is
          // why every display type chosen in the UI used to be dropped.
          const validatedDisplayMappings = resolveDisplayTypes({
            topLevel: bodyData.field_display_types,
            nested: embedderConfig.field_display_types,
          });

          const richMetadata = {
            collection_name: collectionName,
            source_files: [
              ...new Set(
                embeddedObjects
                  .map(
                    (o) => (o.properties.file_name as string | undefined) || o.properties.fileName,
                  )
                  .filter(Boolean),
              ),
            ],
            record_count: successCount,
            category_breakdown: Object.fromEntries(
              Object.entries(
                embeddedObjects.reduce((acc: Record<string, number>, o) => {
                  const cat = (o.properties.category as string | undefined) || "Unknown";
                  acc[cat] = (acc[cat] || 0) + 1;
                  return acc;
                }, {}),
              ),
            ),
            top_keywords: getTopKeywords(embeddedObjects, 20),
            field_names: Object.keys(embeddedObjects[0]?.properties || {}),
            display_mappings: validatedDisplayMappings,
            embedder_model: embedderConfig.model || "unknown",
            extraction_model: bodyData.extraction_model || "unknown",
            context_label: bodyData.context_label || "",
            ingested_at: new Date().toISOString(),
          };

          try {
            await weaviateService.createCollectionMetadata({
              id: collectionId,
              tenant_id: actualTenantId,
              name: collectionName,
              weaviate_collection_name: collectionName,
              owner_user_id: actualUserId,
              embedder_provider: embedderConfig.provider || "",
              embedder_model: embedderConfig.model || "",
              vector_field: "vector",
              metadata_json: JSON.stringify(richMetadata),
            });
            logInfo(`✅ Collection metadata created (tenant: ${actualTenantId})`);

            // Ensure status is "analyzed" so it appears in Available Sources immediately.
            // createCollectionMetadata already sets status="analyzed", but call again
            // as a safeguard in case the object was partially written.
            await weaviateService.updateCollectionStatus(collectionName, "analyzed");
            logInfo(`✅ Collection status set to "analyzed"`);
          } catch (metaError) {
            // Log the full error — this is the primary reason collections don't appear on the Data page
            console.error(
              `❌ CRITICAL: Failed to create collection metadata. Collection will NOT appear on the Data page.`,
            );
            console.error(`   tenant_id: ${actualTenantId}, collection: ${collectionName}`);
            console.error(`   Error:`, metaError instanceof Error ? metaError.message : metaError);
            // Don't fail the whole import — data is in Weaviate, just the registry entry is missing
          }

          // Generate import tracking ID
          const importId = `import-${Date.now()}-${collectionName}`;
          const duration = Date.now() - startTime;

          logInfo(`\n${"=".repeat(60)}`);
          logInfo(`✅ IMPORT COMPLETE`);
          logInfo(`   Collection: ${collectionName}`);
          logInfo(`   Records imported: ${successCount}`);
          logInfo(`   Duration: ${(duration / 1000).toFixed(2)}s`);
          logInfo(`${"=".repeat(60)}\n`);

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
          const errorMsg = error instanceof Error ? error.message : "Unknown error";
          console.error("❌ Import failed:", errorMsg);

          set.status = STATUS_BY_CODE.internal;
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
      .post("/collections/:user_id/:collectionName/process", async ({ params, headers, set }) => {
        try {
          const { user_id: userId, collectionName } = params;

          // The path names a user; the credential decides whether it may. The tenant
          // used to come from that path id — `user.tenantId || userId` — so naming a
          // user was enough to address their tenant, and the fallback could even turn
          // a user id into a tenant id when the column was empty.
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, claimedUserId: userId, action: "write" },
            scopeDepsFor(weaviateService),
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const tenantId = scoped.scope.tenantId;
          if (!tenantId) {
            // An unresolvable scope refuses rather than falling back to the path id.
            console.error(`❌ Caller ${scoped.scope.userId || "(anonymous)"} has no tenant`);
            return denialResponse("forbidden", "Caller has no tenant");
          }

          // Collection metadata is managed in Weaviate via WeaviateService
          // Just acknowledge the discard action
          logInfo(`✅ Collection ${collectionName} marked as processed for tenant ${tenantId}`);

          return { success: true };
        } catch (error) {
          console.error("[process-collection] Error:", error);
          set.status = STATUS_BY_CODE.internal;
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
      })
  );
}
