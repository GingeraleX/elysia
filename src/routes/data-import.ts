﻿﻿﻿﻿﻿﻿﻿/**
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
import { PrismaClient } from "@prisma/client";
import weaviate from "weaviate-ts-client";

const prisma = new PrismaClient();
const router = new EmbeddingRouter();
const auditLogger = new AuditLogger(async (record) => {
  console.log("[AUDIT]", record);
});
const ingestionManager = new IngestionManager(router, auditLogger);

export default function createDataImportRoutes(app: Elysia) {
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

        // Extract data from request - body comes as JSON object
        const bodyData = body as any;
        const tenantId = bodyData.tenant_id;
        const collectionName = bodyData.collection_name;
        const dataRecords = bodyData.data_records || [];
        const embedderConfig = bodyData.embedder_config || {};

        console.log(`📊 Collection: ${collectionName}`);
        console.log(`📍 Tenant: ${tenantId}`);
        console.log(`📄 Records to import: ${dataRecords.length}`);
        console.log(`🧠 Embedder: ${embedderConfig.provider || "unknown"} / ${embedderConfig.model || "unknown"}`);

        // Validation
        if (!tenantId) {
          console.error("❌ Missing tenant_id");
          set.status = 400;
          return {
            success: false,
            error: "Missing tenant_id in request",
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

        // Get user by ID (tenantId in request is actually the userId from SessionContext)
        const user = await prisma.user.findUnique({
          where: { id: tenantId },
        });

        if (!user) {
          console.error(`❌ User not found with ID: ${tenantId}`);
          set.status = 404;
          return {
            success: false,
            error: "User not found",
            import_id: null,
          };
        }

        const actualTenantId = user.tenantId;
        
        console.log(`✅ Resolving user to tenant...`);
        console.log(`   User ID: ${user.id}`);
        console.log(`   User belongs to tenant: ${actualTenantId}`);

        // Get tenant config
        let config = await prisma.tenantConfig.findFirst({
          where: { tenantId: actualTenantId },
        });

        if (!config) {
          console.error(`❌ Tenant config not found for tenant: ${actualTenantId}`);
          set.status = 404;
          return {
            success: false,
            error: "Tenant configuration not found",
            import_id: null,
          };
        }

        console.log(`✅ Validating tenant configuration...`);

        // Get Weaviate client
        const weaviateUrl = config.weaviateUrl || "http://localhost:8080";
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

        // ...existing code...
        const recordsJson = JSON.stringify(dataRecords);
        const blob = new Blob([recordsJson], { type: "application/json" });
        const file = new File([blob], `${collectionName}.json`, {
          type: "application/json",
        });

        console.log(`\n📤 Processing ${dataRecords.length} records...`);

        // Run embedding via IngestionManager
        const embeddingResult = await ingestionManager.ingestFiles([file], {
          userId: user.id,
          organizationId: actualTenantId,
          roles: [user.role],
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
          // Build batch objects array
          const batchObjects = embeddedObjects.map((obj, i) => ({
            class: collectionName,
            properties: {
              content: obj.properties.content,
              chunk_index: obj.properties.chunkIndex || i,
              tenant_id: actualTenantId,
              source_type: obj.properties.sourceType || 'imported',
              file_name: obj.properties.fileName || 'unknown'
            },
            vector: obj.vector
          }));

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

        // Save collection metadata to database
        const dataCollection = await prisma.dataCollection.upsert({
          where: {
            weaviateCollectionName_tenantId: {
              weaviateCollectionName: collectionName,
              tenantId: actualTenantId,
            },
          },
          update: {
            recordCount: successCount,
            updatedAt: new Date(),
          },
          create: {
            tenantId: actualTenantId,
            weaviateCollectionName: collectionName,
            displayName: collectionName,
            recordCount: successCount,
            embedderProvider: embedderConfig.provider || "local",
            embedderModel: embedderConfig.model || "sentence-transformers/all-mpnet-base-v2",
            vectorField: embedderConfig.vectorField || "content",
            status: "active",
          },
        });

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
          import_id: dataCollection.id,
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

    // ========================================
    // ANALYZE COLLECTION - Preprocess & inspect
    // ========================================
    .post("/api/import/analyze", async ({ body, set }) => {
      try {
        const { tenant_id, collection_name } = body as any;

        console.log(`\n${"=".repeat(60)}`);
        console.log(`🔍 COLLECTION ANALYSIS START`);
        console.log(`${"=".repeat(60)}\n`);
        console.log(`📊 Collection: ${collection_name}`);
        console.log(`📍 Tenant: ${tenant_id}`);

        // Validate inputs
        if (!tenant_id) {
          set.status = 400;
          return { success: false, error: "Missing tenant_id" };
        }
        if (!collection_name) {
          set.status = 400;
          return { success: false, error: "Missing collection_name" };
        }

        // Get user and tenant
        const user = await prisma.user.findUnique({
          where: { id: tenant_id },
          include: { tenant: true },
        });

        if (!user) {
          set.status = 404;
          return { success: false, error: "User not found" };
        }

        const actualTenantId = user.tenantId;
        const tenantConfig = await prisma.tenantConfig.findFirst({
          where: { tenantId: actualTenantId },
        });

        if (!tenantConfig) {
          set.status = 404;
          return { success: false, error: "Tenant configuration not found" };
        }

        // Get Weaviate client
        const weaviateUrl = tenantConfig.weaviateUrl || "http://localhost:8080";
        const client = weaviate.client({
          scheme: weaviateUrl.startsWith("https") ? "https" : "http",
          host: weaviateUrl.replace(/^https?:\/\//, ""),
        });

        // Verify collection exists
        console.log(`   Checking if collection exists...`);
        
        let collections;
        try {
          // Add timeout wrapper for schema.getter
          const schemaPromise = client.schema.getter().do();
          const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error("Schema getter timeout after 5 seconds")), 5000)
          );
          
          collections = await Promise.race([schemaPromise, timeoutPromise]);
          console.log(`   ✓ Schema retrieved successfully`);
        } catch (schemaError) {
          console.error(`   ❌ Schema retrieval failed:`, schemaError instanceof Error ? schemaError.message : String(schemaError));
          set.status = 503;
          return {
            success: false,
            error: `Failed to retrieve Weaviate schema: ${schemaError instanceof Error ? schemaError.message : "Unknown error"}`,
          };
        }
        
        const collectionExists = collections.classes?.some(
          (c: any) => c.class === collection_name
        );

        if (!collectionExists) {
          set.status = 404;
          return {
            success: false,
            error: `Collection "${collection_name}" not found in Weaviate`,
          };
        }

        // Get collection statistics
        console.log(`   Retrieving collection statistics...`);
        let stats;
        try {
          const statsPromise = client.graphql
            .aggregate()
            .withClassName(collection_name)
            .withFields("meta { count }")
            .do();
          const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error("Aggregate query timeout after 5 seconds")), 5000)
          );
          
          stats = await Promise.race([statsPromise, timeoutPromise]);
          console.log(`   ✓ Statistics retrieved`);
        } catch (statsError) {
          console.error(`   ❌ Statistics retrieval failed:`, statsError instanceof Error ? statsError.message : String(statsError));
          set.status = 503;
          return {
            success: false,
            error: `Failed to retrieve collection statistics: ${statsError instanceof Error ? statsError.message : "Unknown error"}`,
          };
        }

        const recordCount =
          stats.data?.Aggregate?.[collection_name]?.[0]?.meta?.count || 0;
        console.log(`   ✓ Total records: ${recordCount}`);

        // Get sample records for analysis
        console.log(`   Sampling records for analysis...`);
        const sampleSize = Math.min(10, recordCount);
        
        // Get field names first
        const schemaClass = collections.classes?.find(
          (c: any) => c.class === collection_name
        );
        const fieldNames = schemaClass?.properties?.map((p: any) => p.name) || [];
        
        // Build fields string for GraphQL query
        const fieldsToFetch = fieldNames.length > 0 
          ? fieldNames.join(" ")
          : "content"; // fallback to content field
        
        let sampleResult;
        try {
          const samplePromise = client.graphql
            .get()
            .withClassName(collection_name)
            .withFields(fieldsToFetch)
            .withLimit(sampleSize)
            .do();
          const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error("Sample records query timeout after 5 seconds")), 5000)
          );
          
          sampleResult = await Promise.race([samplePromise, timeoutPromise]);
          console.log(`   ✓ Sample records retrieved`);
        } catch (sampleError) {
          console.error(`   ❌ Sample records retrieval failed:`, sampleError instanceof Error ? sampleError.message : String(sampleError));
          // Don't fail on sample records - continue with empty samples
          sampleResult = { data: { Get: { [collection_name]: [] } } };
        }

        const sampleRecords = sampleResult.data?.Get?.[collection_name] || [];
        console.log(`   ✓ Sampled ${sampleRecords.length} records`);

        // Get field information
        const fieldInfo = collections.classes
          ?.find((c: any) => c.class === collection_name)
          ?.properties?.map((prop: any) => ({
            name: prop.name,
            dataType: prop.dataType,
            description: prop.description,
          })) || [];

        console.log(`   ✓ Detected ${fieldInfo.length} fields`);

        // Prepare analysis result
        const analysis = {
          collection_name,
          record_count: recordCount,
          sample_size: sampleRecords.length,
          fields: fieldInfo,
          sample_records: sampleRecords.slice(0, 3), // Return first 3 samples
          statistics: {
            has_vector_field:
              fieldInfo.some((f: any) => f.dataType?.includes("number")) ||
              sampleRecords.some((r: any) => r.__vector),
            field_count: fieldInfo.length,
            sample_data_available: sampleRecords.length > 0,
          },
        };

        console.log(`\n${"=".repeat(60)}`);
        console.log(`✅ ANALYSIS COMPLETE`);
        console.log(`   Fields found: ${fieldInfo.length}`);
        console.log(`   Samples retrieved: ${sampleRecords.length}`);
        console.log(`${"=".repeat(60)}\n`);

        // Mark collection as processed/analyzed
        // Search for existing DataCollection in database
        const existingCollection = await prisma.dataCollection.findFirst({
          where: {
            tenantId: actualTenantId,
            weaviateCollectionName: collection_name,
          },
        });

        if (existingCollection) {
          // Update status to "analyzed" 
          await prisma.dataCollection.update({
            where: { id: existingCollection.id },
            data: {
              status: "analyzed", // Mark as analyzed
            },
          });
          console.log(`✓ Collection marked as analyzed in database`);
        }

        return {
          success: true,
          error: "",
          analysis,
        };
      } catch (error) {
        const errorMsg =
          error instanceof Error ? error.message : "Unknown error";
        console.error("❌ Analysis failed:", errorMsg);

        set.status = 500;
        return {
          success: false,
          error: errorMsg,
        };
      }
    })

    // ========================================
    // GET IMPORT STATUS
    // ========================================
    .get("/api/import/status/:importId", async ({ params }) => {
      try {


        // Get import status from database
        const collection = await prisma.dataCollection.findUnique({
          where: { id: importId },
        });

        if (!collection) {
          return {
            import_id: importId,
            status: "not_found",
            progress: 0,
            message: "Import not found",
          };
        }

        return {
          import_id: importId,
          status: collection.status,
          progress: 100,
          records: collection.recordCount,
          message: `Collection '${collection.displayName}' is ${collection.status}`,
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
    .post("/collections/:userId/:collectionName/process", async ({ params, set }) => {
      try {
        const { userId, collectionName } = params;

        // Get user's tenant
        const user = await prisma.user.findUnique({
          where: { id: userId },
        });

        if (!user) {
          set.status = 404;
          return { success: false, error: "User not found" };
        }

        const tenantId = user.tenantId;

        // Update collection to mark as processed
        const updated = await prisma.dataCollection.updateMany({
          where: {
            tenantId,
            weaviateCollectionName: collectionName,
          },
          data: {
            status: "processed",
            updatedAt: new Date(),
          },
        });

        if (updated.count === 0) {
          set.status = 404;
          return { success: false, error: "Collection not found" };
        }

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



