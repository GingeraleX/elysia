﻿﻿/**
 * Data Import Routes
 * 
 * Endpoints for handling data import operations with best practices:
 * - Batch processing for performance
 * - Comprehensive error handling
 * - Progress tracking
 * - Resource management
 * - Proper user -> tenant resolution
 */

import { Elysia, t } from "elysia";
import {
  createWeaviateCollection,
  addRecordsToCollection,
} from "../services/weaviate-collection";

export const createDataImportRoutes = (app: Elysia) => {
  return app
    // Start data import process
    .post("/api/import/start", async ({ body, prisma }) => {
      try {
        const {
          tenant_id,
          collection_name,
          embedder_config,
          data_records,
        } = body as any;

        console.log(`\n${'='.repeat(60)}`);
        console.log(`📥 IMPORT REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`User ID: ${tenant_id}`);
        console.log(`Collection Name: ${collection_name}`);
        console.log(`Total Records: ${data_records?.length || 0}`);
        console.log(`Embedder Config: ${JSON.stringify(embedder_config, null, 2)}`);
        console.log(`Sample Records: ${JSON.stringify(data_records?.slice(0, 2), null, 2)}`);

        // Validate input
        if (!tenant_id || !collection_name || !data_records) {
          throw new Error("Missing required fields: tenant_id, collection_name, data_records");
        }

        if (!Array.isArray(data_records) || data_records.length === 0) {
          throw new Error("Data records must be a non-empty array");
        }

        // Validate collection name
        if (!/^[a-zA-Z0-9_-]+$/.test(collection_name)) {
          throw new Error("Invalid collection name. Only alphanumeric, underscore, and hyphen allowed");
        }

        console.log(`\n📍 RESOLVING USER TO TENANT`);
        console.log(`Querying user: ${tenant_id}`);

        // Resolve user to their tenant (tenant_id from frontend is actually user ID)
        const user = await prisma.user.findUnique({
          where: { id: tenant_id },
          include: { tenant: true },
        });

        if (!user) {
          console.error(`❌ User not found: ${tenant_id}`);
          console.error(`⚠️  This is likely a guest user. Guests cannot save collections.`);
          throw new Error("User not found. Guest users cannot save collections. Please log in to import data.");
        }

        const actualTenantId = user.tenantId;
        console.log(`✅ User ${tenant_id} → Tenant ${actualTenantId}`);

        console.log(`\n⚙️  VALIDATING TENANT CONFIGURATION`);

        // Get tenant config for the actual tenant
        const tenantConfig = await prisma.tenantConfig.findFirst({
          where: { tenantId: actualTenantId },
        });

        if (!tenantConfig) {
          console.error(`❌ No tenant config found for tenant ${actualTenantId}`);
          throw new Error("Tenant configuration not found. Please configure your tenant settings first.");
        }

        console.log(`✅ Tenant config found`);
        console.log(`   Weaviate URL: ${tenantConfig.weaviateUrl}`);
        console.log(`   Tenancy Field: ${tenantConfig.weaviateTenancyField}`);

        const weaviateConfig = {
          weaviateUrl: tenantConfig.weaviateUrl,
          weaviateApiKey: tenantConfig.weaviateApiKey,
          weaviateTenancyField: tenantConfig.weaviateTenancyField || "tenant_id",
        };

        console.log(`\n🏗️  CREATING WEAVIATE COLLECTION`);
        console.log(`Collection: ${collection_name}`);

        // Create Weaviate collection
        const createResult = await createWeaviateCollection(
          weaviateConfig,
          collection_name,
          actualTenantId
        );

        if (!createResult.success) {
          console.error(`❌ Failed to create collection: ${createResult.error}`);
          throw new Error(`Failed to create Weaviate collection: ${createResult.error}`);
        }

        console.log(`✅ Collection created in Weaviate`);

        console.log(`\n📊 IMPORTING RECORDS`);
        console.log(`Starting batch import of ${data_records.length} records...`);

        // Add records to Weaviate collection with batching
        const addResult = await addRecordsToCollection(
          weaviateConfig,
          collection_name,
          actualTenantId,
          data_records
        );

        if (!addResult.success) {
          console.error(`❌ Failed to add records: ${addResult.error}`);
          throw new Error(`Failed to add records to collection: ${addResult.error}`);
        }

        console.log(`✅ Records added to Weaviate: ${addResult.addedCount}/${data_records.length}`);

        if (addResult.addedCount === 0) {
          console.error(`❌ No records were added`);
          throw new Error("Could not extract any usable records from the data");
        }

        console.log(`\n💾 SAVING METADATA TO DATABASE`);

        // Create DataCollection record in our database (metadata tracking)
        const dataCollection = await prisma.dataCollection.create({
          data: {
            tenantId: actualTenantId,
            weaviateCollectionName: collection_name,
            displayName: collection_name,
            recordCount: addResult.addedCount,
            embedderProvider: embedder_config?.provider || "local",
            embedderModel: embedder_config?.model || "all-minilm-l6-v2",
            vectorField: embedder_config?.vectorField || "content",
            status: "active",
          },
        });

        console.log(`✅ DataCollection created: ${dataCollection.id}`);

        // Create DataImport record
        const dataImport = await prisma.dataImport.create({
          data: {
            tenantId: actualTenantId,
            collectionId: dataCollection.id,
            fileName: `import-${Date.now()}`,
            fileSize: JSON.stringify(data_records).length,
            recordCount: addResult.addedCount,
            embedderProvider: embedder_config?.provider || "local",
            embedderModel: embedder_config?.model || "all-minilm-l6-v2",
            status: "completed",
            progress: 100,
          },
        });

        console.log(`✅ DataImport record created: ${dataImport.id}`);

        console.log(`\n${'='.repeat(60)}`);
        console.log(`✨ IMPORT COMPLETED SUCCESSFULLY`);
        console.log(`${'='.repeat(60)}`);
        console.log(`Tenant: ${actualTenantId}`);
        console.log(`Collection: ${collection_name}`);
        console.log(`Records Imported: ${addResult.addedCount}`);
        console.log(`Import ID: ${dataImport.id}`);
        console.log(`Collection ID: ${dataCollection.id}`);
        console.log(`${'='.repeat(60)}\n`);

        return {
          success: true,
          import_id: dataImport.id,
          collection_id: dataCollection.id,
          weaviate_collection: collection_name,
          message: "Collection created and data imported successfully",
          status: "completed",
          details: {
            collection_name,
            records_added: addResult.addedCount,
            embedder: embedder_config,
          },
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to start import";
        console.error("❌ Import error:", message);
        return {
          success: false,
          error: message,
          import_id: null,
        };
      }
    }, {
      body: t.Object({
        tenant_id: t.String(),
        collection_name: t.String(),
        embedder_config: t.Optional(t.Record(t.String(), t.Any())),
        data_records: t.Array(t.Record(t.String(), t.Any())),
      }),
    })

    // Get import status
    .get("/api/import/:import_id/status", async ({ params, prisma }) => {
      try {
        const { import_id } = params;

        const dataImport = await prisma.dataImport.findUnique({
          where: { id: import_id },
        });

        if (!dataImport) {
          return {
            success: false,
            error: "Import not found",
          };
        }

        return {
          success: true,
          import_id,
          status: dataImport.status,
          progress: dataImport.progress,
          recordCount: dataImport.recordCount,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to get status";
        return {
          success: false,
          error: message,
        };
      }
    })

    // Get collections for a tenant (by user ID, which resolves to tenant)
    .get("/api/collections/:user_id", async ({ params, prisma }) => {
      try {
        const { user_id } = params;

        // Resolve user to tenant
        const user = await prisma.user.findUnique({
          where: { id: user_id },
        });

        if (!user) {
          return {
            success: false,
            error: "User not found",
            collections: [],
          };
        }

        const collections = await prisma.dataCollection.findMany({
          where: {
            tenantId: user.tenantId,
            status: "active",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        return {
          success: true,
          collections,
          count: collections.length,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to get collections";
        return {
          success: false,
          error: message,
          collections: [],
        };
      }
    });
};

export default createDataImportRoutes;

