/**
 * Weaviate Service
 * Handles all Weaviate operations (REST API - no GraphQL!)
 */

import weaviate from "weaviate-ts-client";

export interface WeaviateObject {
  class: string;
  properties: Record<string, any>;
  vector: number[];
  id?: string;
}

export interface WeaviateQueryResult {
  objects: any[];
  count: number;
}

export class WeaviateService {
  private client: any;
  private url: string;

  constructor(weaviateUrl: string = "http://localhost:8080") {
    this.url = weaviateUrl;
    const [scheme, host] = this.parseUrl(weaviateUrl);
    this.client = weaviate.client({
      scheme,
      host,
    });
  }

  private parseUrl(url: string): [string, string] {
    const match = url.match(/^(https?):\/\/(.+)$/);
    if (match) {
      return [match[1], match[2]];
    }
    // Default to http and treat as host
    return ["http", url];
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.client.misc.metaGetter().do();
      return true;
    } catch (error) {
      console.error("Weaviate health check failed:", error);
      return false;
    }
  }

  async createCollection(
    collectionName: string,
    vectorDimension: number = 384
  ): Promise<boolean> {
    try {
      console.log(`📋 Creating collection: ${collectionName}`);

      // Check if exists
      const collections = await this.client.schema.getter().do();
      const exists = collections.classes?.some((c: any) => c.class === collectionName);

      if (exists) {
        console.log(`   ✅ Collection already exists`);
        return true;
      }

      // Create collection
      await this.client.schema
        .classCreator()
        .withClass({
          class: collectionName,
          description: `Collection for ${collectionName}`,
          vectorizer: "none", // We provide vectors
          vectorIndexType: "hnsw",
          vectorIndexConfig: {
            ef: 100,
            efConstruction: 64,
            maxConnections: 16,
          },
          properties: [
            {
              name: "content",
              dataType: ["text"],
              description: "Main content to embed and search",
            },
            {
              name: "fileName",
              dataType: ["text"],
              description: "Source file name",
            },
            {
              name: "fileId",
              dataType: ["text"],
              description: "Unique file identifier",
            },
            {
              name: "chunkIndex",
              dataType: ["int"],
              description: "Chunk position in file",
            },
            {
              name: "sourceType",
              dataType: ["text"],
              description: "Source type (text, csv, pdf, etc)",
            },
            {
              name: "organizationId",
              dataType: ["text"],
              description: "Organization/tenant ID",
            },
            {
              name: "userId",
              dataType: ["text"],
              description: "User who uploaded",
            },
            {
              name: "uploadedAt",
              dataType: ["text"],
              description: "Upload timestamp",
            },
            {
              name: "modelName",
              dataType: ["text"],
              description: "Embedding model used",
            },
          ],
        })
        .do();

      console.log(`   ✅ Collection created`);
      return true;
    } catch (error) {
      console.error(`❌ Failed to create collection:`, error);
      throw error;
    }
  }

  async deleteCollection(collectionName: string): Promise<void> {
    try {
      console.log(`🗑️  Deleting collection: ${collectionName}`);
      await this.client.schema.classDeleter(collectionName).do();
      console.log(`   ✅ Collection deleted`);
    } catch (error) {
      console.error(`❌ Failed to delete collection:`, error);
      throw error;
    }
  }

  async insertObjects(collectionName: string, objects: WeaviateObject[]): Promise<{ success: number; failed: number }> {
    if (objects.length === 0) {
      return { success: 0, failed: 0 };
    }

    console.log(`📥 Inserting ${objects.length} objects into ${collectionName}`);

    try {
      // Use batch REST API for efficiency
      const response = await fetch(`${this.url}/v1/batch/objects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(objects),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Batch API error ${response.status}: ${errorText}`);
      }

      const results = await response.json();
      let success = 0;
      let failed = 0;

      results.forEach((result: any, index: number) => {
        if (result.id || result.result?.status === "SUCCESS") {
          success++;
        } else {
          failed++;
          const error = result.result?.errors?.[0] || "Unknown error";
          console.warn(`   ⚠️  Object ${index}: ${error}`);
        }
      });

      console.log(`   ✅ Insertion complete: ${success} success, ${failed} failed`);
      return { success, failed };
    } catch (error) {
      console.error(`❌ Insertion failed:`, error);
      throw error;
    }
  }

  async search(
    collectionName: string,
    queryVector: number[],
    limit: number = 10
  ): Promise<WeaviateQueryResult> {
    try {
      const result = await this.client.graphql
        .get()
        .withClassName(collectionName)
        .withFields(["content", "fileName", "chunkIndex", "_additional { id distance }"])
        .withNearVector({ vector: queryVector })
        .withLimit(limit)
        .do();

      const objects = result.data?.Get?.[collectionName] || [];
      return {
        objects,
        count: objects.length,
      };
    } catch (error) {
      console.error(`❌ Search failed:`, error);
      throw error;
    }
  }

  async deleteObject(collectionName: string, objectId: string): Promise<void> {
    try {
      await this.client.data.deleter().withClassName(collectionName).withId(objectId).do();
      console.log(`   ✅ Object deleted: ${objectId}`);
    } catch (error) {
      console.error(`❌ Delete failed:`, error);
      throw error;
    }
  }
}

