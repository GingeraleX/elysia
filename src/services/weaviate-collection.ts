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
    apiKey: config.weaviateApiKey,
  });
}

/**
 * Create a new Weaviate collection for data import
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
      const existingSchema = await client.schema.classGetter(collectionName).do();
      if (existingSchema) {
        console.log(`Collection ${collectionName} already exists, skipping creation`);
        return { success: true };
      }
    } catch (err) {
      // Collection doesn't exist, proceed with creation
    }

    // Create schema class for the collection
    const schemaClass = {
      class: collectionName,
      description: `Collection for tenant ${tenantId}`,
      vectorizer: "none",
      properties: [
        {
          name: "record_id",
          description: "Unique record identifier",
          dataType: ["text"],
        },
        {
          name: "content",
          description: "Main content field to vectorize",
          dataType: ["text"],
        },
        {
          name: config.weaviateTenancyField || "tenant_id",
          description: "Tenant ID for multi-tenancy",
          dataType: ["text"],
        },
        {
          name: "metadata",
          description: "Additional metadata as JSON",
          dataType: ["text"],
        },
        {
          name: "_import_timestamp",
          description: "When the record was imported",
          dataType: ["date"],
        },
      ],
    };

    // Create the collection/class
    await client.schema.classCreator().withClass(schemaClass).do();
    console.log(`Created Weaviate collection: ${collectionName}`);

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
 * Add data records to a Weaviate collection with batching
 * Uses dynamic batching for better performance (like Python importer)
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
    const batchSize = 50; // Process in batches for better performance

    console.log(`\n${'='.repeat(60)}`);
    console.log(`🔄 BATCH IMPORT PROCESS STARTING`);
    console.log(`${'='.repeat(60)}`);
    console.log(`Total Records: ${records.length}`);
    console.log(`Batch Size: ${batchSize}`);
    console.log(`Total Batches: ${Math.ceil(records.length / batchSize)}`);
    console.log(`Collection: ${collectionName}`);
    console.log(`Tenant: ${tenantId}`);
    console.log(`[DEBUG] Sample record:`, JSON.stringify(records[0], null, 2));

    // Process records in batches
    for (let i = 0; i < records.length; i += batchSize) {
      const batch = records.slice(i, i + batchSize);
      
      try {
        // Add objects to collection using correct API
        const results = await Promise.allSettled(
          batch.map(async (record) => {
            // Convert all properties to strings - Weaviate expects text types
            const properties = {
              record_id: String(record.id || `record-${Date.now()}-${Math.random()}`),
              content: String(record.content || JSON.stringify(record)),
              [config.weaviateTenancyField || "tenant_id"]: String(tenantId),
              metadata: JSON.stringify({
                ...record,
                _processed: true,
                _batch: Math.floor(i / batchSize),
              }),
              _import_timestamp: new Date().toISOString(),
            };

            console.log(`[DEBUG] Adding object with properties:`, {
              className: collectionName,
              record_id: properties.record_id,
              content_length: properties.content.length,
            });

            // Weaviate TypeScript client correct API:
            // client.data.creator().withClassName(name).withProperties(obj).do()
            try {
              const result = await client.data
                .creator()
                .withClassName(collectionName)
                .withProperties(properties)
                .do();
              
              console.log(`[DEBUG] Record added successfully`);
              return result;
            } catch (err) {
              const errorMsg = err instanceof Error ? err.message : JSON.stringify(err);
              console.error(`[DEBUG] Failed to add record: ${errorMsg}`);
              throw err;
            }
          })
        );

        // Count successes and failures
        results.forEach((result, index) => {
          if (result.status === "fulfilled") {
            addedCount++;
            console.log(`Record ${i + index} added successfully`);
          } else {
            failedCount++;
            const errorMsg = result.reason instanceof Error 
              ? result.reason.message 
              : JSON.stringify(result.reason);
            console.error(`Record ${i + index} failed: ${errorMsg}`);
          }
        });

        console.log(
          `Batch ${Math.floor(i / batchSize) + 1} complete: ${addedCount} added, ${failedCount} failed`
        );
      } catch (batchError) {
        const errorMsg =
          batchError instanceof Error ? batchError.message : "Batch error";
        console.error(`Batch processing error:`, errorMsg);
        failedCount += batch.length;
      }
    }

    if (addedCount === 0) {
      console.error(`\n❌ BATCH IMPORT FAILED`);
      console.error(`No records were successfully added`);
      console.error(`Total Failed: ${failedCount}`);
      return {
        success: false,
        addedCount: 0,
        error: `Failed to add any records (${failedCount} failed)`,
      };
    }

    console.log(`\n${'='.repeat(60)}`);
    console.log(`✅ BATCH IMPORT COMPLETED`);
    console.log(`${'='.repeat(60)}`);
    console.log(`Successfully Added: ${addedCount}/${records.length}`);
    console.log(`Failed: ${failedCount}`);
    console.log(`Success Rate: ${((addedCount / records.length) * 100).toFixed(2)}%`);
    console.log(`${'='.repeat(60)}\n`);

    return {
      success: true,
      addedCount,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.error(`Collection import error:`, errorMsg);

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
    await client.schema.classDeleter(collectionName).do();
    console.log(`Deleted Weaviate collection: ${collectionName}`);
    return { success: true };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    console.error(`Failed to delete collection:`, errorMsg);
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
    const schema = await client.schema.classGetter(collectionName).do();
    return schema;
  } catch (error) {
    console.error(`Failed to get collection info:`, error);
    return null;
  }
}



