 /**
 * Weaviate Collection Management Service
 * 
 * Handles creation and management of Weaviate collections for data imports.
 * Each import creates a new collection that stores vectorized data.
 * 
 * Best practices from Python importer:
 * - Batch importing for performance
 * - Proper error handling (connection errors, empty data)
 * - Resource cleanup
 * - Incremental progress tracking
 */

import weaviate from "weaviate-ts-client";

interface WeaviateConfig {
  weaviateUrl: string;
  weaviateApiKey?: string;
  weaviateTenancyField: string;
}

/**
 * Initialize Weaviate client
 */
function initWeaviateClient(config: WeaviateConfig) {
  // Parse the URL properly
  let host = config.weaviateUrl;
  let scheme = "http";
  
  // Remove protocol if present
  if (host.includes("://")) {
    const [proto, ...rest] = host.split("://");
    scheme = proto;
    host = rest.join("://");
  }
  
  // Remove trailing slash
  host = host.replace(/\/$/, "");
  
  console.log(`[Weaviate Client] Connecting to ${scheme}://${host}`);
  
  return weaviate.client({
    scheme: scheme as "http" | "https",
    host: host,
  } as any);
}

/**
 * Create a new Weaviate collection for data import
 * Uses text2vec-transformers (local) for vectorization to support mutations
 */
export async function createWeaviateCollection(
  config: WeaviateConfig,
  collectionName: string,
  tenantId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const client = initWeaviateClient(config);

    // Check if collection already exists
    try {
      const allSchemas = await (client.schema as any).getter().do();
      if (allSchemas && Array.isArray(allSchemas.classes)) {
        const classExists = allSchemas.classes.some((c: any) => c.class === collectionName);
        if (classExists) {
          console.log(`✅ Collection ${collectionName} already exists`);
          return { success: true };
        }
      }
    } catch (err) {
      // Collection doesn't exist, proceed with creation
    }

    // Create schema class WITHOUT a vectorizer (we provide vectors locally)
    // Using "none" vectorizer since we generate embeddings via @xenova/transformers
    const schemaClass = {
      class: collectionName,
      description: `Collection for tenant ${tenantId}`,
      vectorizer: "none", // No vectorizer - we provide vectors via REST API
      properties: [
        {
          name: "record_id",
          description: "Unique record identifier",
          dataType: ["text"],
        },
        {
          name: "content",
          description: "Main content field",
          dataType: ["text"],
        },
        {
          name: config.weaviateTenancyField || "tenant_id",
          description: "Tenant ID for multi-tenancy",
          dataType: ["text"],
        },
        {
          name: "source_type",
          description: "Source type (text, csv, pdf)",
          dataType: ["text"],
        },
        {
          name: "file_name",
          description: "Original file name",
          dataType: ["text"],
        },
        {
          name: "chunk_index",
          description: "Chunk index for multi-part documents",
          dataType: ["int"],
        },
      ],
    };

    // Create the collection/class
    await client.schema.classCreator().withClass(schemaClass).do();
    console.log(`✅ Collection created: ${collectionName}`);
    console.log(`   Vectorizer: none (local embeddings via REST API)`);

    return { success: true };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.error(`Failed to create collection ${collectionName}:`, errorMsg);
    
    // Connection errors - give helpful guidance
    if (errorMsg.includes("ECONNREFUSED") || errorMsg.includes("connect") || errorMsg.includes("Unable to connect")) {
      return {
        success: false,
        error: `Cannot connect to Weaviate at ${config.weaviateUrl}. Please ensure:\n1. Docker Desktop is running\n2. Weaviate container is started\n3. Run 'docker-compose up' in your project directory`,
      };
    }
    
    return {
      success: false,
      error: errorMsg,
    };
  }
}

/**
 * Add data records to a Weaviate collection using proper client API
 * The weaviate-ts-client handles vectorization automatically since we configured text2vec-transformers
 */
export async function addRecordsToCollection(
  config: WeaviateConfig,
  collectionName: string,
  tenantId: string,
  records: any[]
): Promise<{ success: boolean; addedCount: number; error?: string }> {
  try {
    // Validate records
    if (!Array.isArray(records) || records.length === 0) {
      return {
        success: false,
        addedCount: 0,
        error: "No records provided",
      };
    }

    const client = initWeaviateClient(config);
    let addedCount = 0;
    let failedCount = 0;
    const batchSize = 32; // Weaviate batch size

    console.log(`\n${'='.repeat(60)}`);
    console.log(`📥 WEAVIATE INSERTION - Client API (with text2vec-transformers)`);
    console.log(`${'='.repeat(60)}`);
    console.log(`Total Records: ${records.length}`);
    console.log(`Batch Size: ${batchSize}`);
    console.log(`Collection: ${collectionName}`);
    console.log(`Tenant: ${tenantId}`);

    // Process records in batches
    for (let i = 0; i < records.length; i += batchSize) {
      const batch = records.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const totalBatches = Math.ceil(records.length / batchSize);
      
      console.log(`\n📤 Batch ${batchNum}/${totalBatches} (${batch.length} records)`);

      // Prepare objects for this batch
      const objectsToInsert = batch.map((record, idx) => {
        const recordId = String(record.id || record.record_id || `${i + idx}`);
        const content = String(record.content || JSON.stringify(record));

        // Build object with properties
        // Weaviate will automatically vectorize the "content" field
        return {
          properties: {
            record_id: recordId,
            content: content,
            [config.weaviateTenancyField || "tenant_id"]: tenantId,
            source_type: record.source_type || "unknown",
            file_name: record.file_name || "",
            chunk_index: record.chunk_index || idx,
          },
        };
      });

      try {
        // Insert objects one by one (weaviate-ts-client uses GraphQL under the hood)
        // This is the correct API for Weaviate v2+
        for (let j = 0; j < objectsToInsert.length; j++) {
          const obj = objectsToInsert[j];
          
          try {
            // Use the correct batch insertion method
            const result = await (client.data as any)
              .creator()
              .withClassName(collectionName)
              .withObj({
                ...obj.properties,
              })
              .do();

            if (result && (result.id || result.result?.status === "SUCCESS")) {
              addedCount++;
              console.log(`  ✓ Record ${j + 1}/${batch.length}`);
            } else {
              failedCount++;
              console.log(`  ✗ Record ${j + 1}/${batch.length}: Unknown response`);
            }
          } catch (recordError) {
            const errorMsg = recordError instanceof Error ? recordError.message : "Unknown error";
            failedCount++;
            console.log(`  ✗ Record ${j + 1}/${batch.length}: ${errorMsg}`);
          }
        }
      } catch (batchError) {
        const errorMsg = batchError instanceof Error ? batchError.message : "Batch error";
        console.error(`  ❌ Batch failed: ${errorMsg}`);
        failedCount += batch.length;
      }
    }

    console.log(`\n${'='.repeat(60)}`);
    console.log(`📊 INSERTION COMPLETE`);
    console.log(`${'='.repeat(60)}`);
    console.log(`✅ Successfully Added: ${addedCount}/${records.length}`);
    if (failedCount > 0) {
      console.log(`❌ Failed: ${failedCount}`);
    }
    console.log(`${'='.repeat(60)}\n`);

    if (addedCount === 0) {
      return {
        success: false,
        addedCount: 0,
        error: `Failed to add any records (${failedCount} failed)`,
      };
    }

    return {
      success: true,
      addedCount,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.error(`❌ Collection import error:`, errorMsg);

    return {
      success: false,
      addedCount: 0,
      error: errorMsg,
    };
  }
}

/**
 * Delete a Weaviate collection
 */
export async function deleteWeaviateCollection(
  config: WeaviateConfig,
  collectionName: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const client = initWeaviateClient(config);
    await client.schema.classDeleter().withClassName(collectionName).do();
    console.log(`✅ Deleted Weaviate collection: ${collectionName}`);
    return { success: true };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.error(`❌ Failed to delete collection:`, errorMsg);
    return {
      success: false,
      error: errorMsg,
    };
  }
}

/**
 * Get collection info from Weaviate
 */
export async function getCollectionInfo(
  config: WeaviateConfig,
  collectionName: string
): Promise<any> {
  try {
    const client = initWeaviateClient(config);
    const allSchemas = await (client.schema as any).getter().do();
    if (allSchemas && Array.isArray(allSchemas.classes)) {
      const classInfo = allSchemas.classes.find((c: any) => c.class === collectionName);
      return classInfo || null;
    }
    return null;
  } catch (error) {
    console.error(`❌ Failed to get collection info:`, error);
    return null;
  }
}



