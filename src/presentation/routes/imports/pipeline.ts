/**
 * The three Weaviate phases of an import.
 *
 * They are functions rather than inline blocks so the handler reads as the order
 * of operations it performs, and so the batch loop can be read without the guard
 * and metadata code around it. Each takes the values it used to close over.
 *
 * REST is used for the readiness probe, the schema read and the batch insert
 * even though the client is v3: the v3 collection config does not expose
 * `vectorIndexType`, which is what the schema check exists for, and the batch
 * endpoint has no v3 equivalent that reports per-object results.
 */
import type { ClientPort } from "../route-deps";
import type { EmbeddedObject } from "../../../application/embeddings/types";
import { logInfo } from "../../../shared/pipeline-logger";

/** The slice of GET /v1/schema this route reads: class name and index type. */
interface SchemaResponse {
  classes?: { class?: string; vectorIndexType?: string }[];
}

export async function assertWeaviateReachable(weaviateUrl: string): Promise<void> {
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
}

export async function ensureCollection(
  weaviateService: ClientPort,
  weaviateUrl: string,
  collectionName: string,
): Promise<void> {
  // Acquired here rather than in the handler: a client that cannot be built is an
  // import failure either way, and the probe above has already named the URL.
  const client = await weaviateService.v3Client();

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
        logInfo(`   ⚠️  Failed to check collections, retrying... (${retries}/${maxRetries})`);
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
}

export interface InsertResult {
  successCount: number;
  failureCount: number;
}

export async function insertEmbeddings(
  weaviateUrl: string,
  collectionName: string,
  tenantId: string,
  embeddedObjects: EmbeddedObject[],
): Promise<InsertResult> {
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
        tenant_id: tenantId,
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

  return { successCount, failureCount };
}
