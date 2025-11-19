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
          description: "Main content field — embedded for vector search",
          dataType: ["text"],
        },
        {
          name: config.weaviateTenancyField || "tenant_id",
          description: "Tenant ID for multi-tenancy",
          dataType: ["text"],
        },
        {
          name: "source_type",
          description: "Source type (text, csv, pdf, image)",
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
        // ── Rich fields extracted by IngestionEngine ──────────────────────
        {
          name: "category",
          description: "Business category (Staff Profile, Financial Report, etc.)",
          dataType: ["text"],
        },
        {
          name: "keywords",
          description: "Keywords for hybrid / BM25 search",
          dataType: ["text[]"],
        },
        {
          name: "primary_date",
          description: "Primary date of the record (YYYY-MM-DD)",
          dataType: ["text"],
        },
        {
          name: "primary_value",
          description: "Primary numeric value (price, amount, score…)",
          dataType: ["number"],
        },
        {
          name: "status",
          description: "Record status (Open/Closed/Active…)",
          dataType: ["text"],
        },
        {
          name: "priority",
          description: "Priority level (High/Medium/Low)",
          dataType: ["text"],
        },
        {
          name: "image_url",
          description: "Image URL for product/person display cards",
          dataType: ["text"],
        },
        {
          name: "chart_labels",
          description: "X-axis labels for chart rendering",
          dataType: ["text[]"],
        },
        {
          name: "chart_values",
          description: "Y-axis numeric values for chart rendering",
          dataType: ["number[]"],
        },
        {
          name: "raw_details",
          description: "Full structured payload as JSON string (absolute truth for LLM)",
          dataType: ["text"],
        },
        // ── Ticket / issue fields ─────────────────────────────────────────
        {
          name: "ticket_url",
          description: "URL to the original ticket/issue",
          dataType: ["text"],
        },
        {
          name: "ticket_author",
          description: "Author/reporter of the ticket",
          dataType: ["text"],
        },
        {
          name: "ticket_updated_at",
          description: "Last updated date of the ticket",
          dataType: ["text"],
        },
        {
          name: "ticket_comments",
          description: "Number of comments on the ticket",
          dataType: ["int"],
        },
        // ── Product / ecommerce fields ────────────────────────────────────
        {
          name: "product_name",
          description: "Product name",
          dataType: ["text"],
        },
        {
          name: "product_brand",
          description: "Product brand",
          dataType: ["text"],
        },
        {
          name: "product_category",
          description: "Product category",
          dataType: ["text"],
        },
        {
          name: "product_subcategory",
          description: "Product subcategory",
          dataType: ["text"],
        },
        {
          name: "product_price",
          description: "Product price",
          dataType: ["number"],
        },
        {
          name: "product_rating",
          description: "Product rating (0-5)",
          dataType: ["number"],
        },
        {
          name: "product_colors",
          description: "Available colors",
          dataType: ["text[]"],
        },
        {
          name: "product_tags",
          description: "Product tags",
          dataType: ["text[]"],
        },
        {
          name: "product_description",
          description: "Product description",
          dataType: ["text"],
        },
        // ── Conversation / thread fields ──────────────────────────────────
        {
          name: "conversation_id",
          description: "Conversation/thread identifier",
          dataType: ["text"],
        },
        {
          name: "conversation_messages",
          description: "JSON array of messages: [{author, content, timestamp, relevant}]",
          dataType: ["text"],
        },
        // ── Single message fields ─────────────────────────────────────────
        {
          name: "message_author",
          description: "Author of the message",
          dataType: ["text"],
        },
        {
          name: "message_timestamp",
          description: "Timestamp of the message (ISO 8601)",
          dataType: ["text"],
        },
        // ── Document / knowledge base fields ─────────────────────────────
        {
          name: "doc_title",
          description: "Document title",
          dataType: ["text"],
        },
        {
          name: "doc_author",
          description: "Document author",
          dataType: ["text"],
        },
        {
          name: "doc_date",
          description: "Document publication date",
          dataType: ["text"],
        },
        {
          name: "doc_collection_name",
          description: "Source collection/dataset name",
          dataType: ["text"],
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

        // Normalise raw_details — store as JSON string for LLM context injection
        let rawDetailsStr = "";
        if (record.raw_details) {
          rawDetailsStr =
            typeof record.raw_details === "string"
              ? record.raw_details
              : JSON.stringify(record.raw_details);
        }

        // Normalise chart arrays — must be arrays, not undefined
        const chartLabels: string[] = Array.isArray(record.chart_labels)
          ? record.chart_labels.map(String)
          : [];
        const chartValues: number[] = Array.isArray(record.chart_values)
          ? record.chart_values.map(Number)
          : [];

        const keywords: string[] = Array.isArray(record.keywords)
          ? record.keywords.map(String)
          : [];

        return {
          properties: {
            record_id: recordId,
            content,
            [config.weaviateTenancyField || "tenant_id"]: tenantId,
            source_type: record.source_type || "unknown",
            file_name: record.file_name || record.source_filename || "",
            chunk_index: record.chunk_index || idx,
            // ── Core rich fields ───────────────────────────────────────────
            category: String(record.category || ""),
            keywords,
            primary_date: String(record.primary_date || ""),
            primary_value: typeof record.primary_value === "number" ? record.primary_value : 0,
            status: String(record.status || ""),
            priority: String(record.priority || ""),
            image_url: String(record.image_url || ""),
            chart_labels: chartLabels,
            chart_values: chartValues,
            raw_details: rawDetailsStr,
            // ── Ticket fields ──────────────────────────────────────────────
            ticket_url: String(record.ticket_url || ""),
            ticket_author: String(record.ticket_author || ""),
            ticket_updated_at: String(record.ticket_updated_at || ""),
            ticket_comments: typeof record.ticket_comments === "number" ? record.ticket_comments : 0,
            // ── Product fields ─────────────────────────────────────────────
            product_name: String(record.product_name || ""),
            product_brand: String(record.product_brand || ""),
            product_category: String(record.product_category || ""),
            product_subcategory: String(record.product_subcategory || ""),
            product_price: typeof record.product_price === "number" ? record.product_price : 0,
            product_rating: typeof record.product_rating === "number" ? record.product_rating : 0,
            product_colors: Array.isArray(record.product_colors) ? record.product_colors.map(String) : [],
            product_tags: Array.isArray(record.product_tags) ? record.product_tags.map(String) : [],
            product_description: String(record.product_description || ""),
            // ── Conversation fields ────────────────────────────────────────
            conversation_id: String(record.conversation_id || ""),
            conversation_messages: Array.isArray(record.conversation_messages)
              ? JSON.stringify(record.conversation_messages)
              : "",
            // ── Single message fields ──────────────────────────────────────
            message_author: String(record.message_author || ""),
            message_timestamp: String(record.message_timestamp || ""),
            // ── Document fields ────────────────────────────────────────────
            doc_title: String(record.doc_title || record.title || ""),
            doc_author: String(record.doc_author || record.author || ""),
            doc_date: String(record.doc_date || record.primary_date || ""),
            doc_collection_name: String(record.doc_collection_name || record.file_name || record.source_filename || ""),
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



