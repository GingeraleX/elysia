/**
 * The `Collection` class: which Weaviate class a tenant owns, and its row.
 *
 * This is the registry, not the data. Its rows are what every other read starts
 * from — a class name is resolved to a tenant, a tenant to its collections — so
 * the operations here are the ones that must not race: creating a row, bumping
 * its record count, moving its status, deleting it.
 */

import { Filters } from "weaviate-client";
import { logInfo } from "../../shared/pipeline-logger";
import { oldestFirst, toCollectionRow } from "./collection-row-fields";
import type { Row } from "./collection-row-fields";
import type { CollectionRow } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

/** Registry rows: one per (tenant, Weaviate class) pair. */
export class CollectionRegistry {
  constructor(private readonly port: WeaviateQueryPort) {}

  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string,
  ): Promise<CollectionRow | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("weaviate_collection_name").equal(weaviateCollectionName),
          collection.filter.byProperty("tenant_id").equal(tenantId),
        ),
      });

      const rows = objects.map((object) => toCollectionRow(object.properties));
      if (rows.length === 0) return null;
      const [oldest] = oldestFirst(rows);
      return oldest ?? null;
    });
  }

  /**
   * Registry row for a collection, by Weaviate class name alone.
   *
   * findCollectionMetadata() needs the tenant id up front, which is exactly the
   * thing callers sometimes don't have (the Data Dashboard button knows the user,
   * not the tenant). The row carries `tenant_id`/`owner_user_id`, so reading it
   * here is how the owning tenant gets discovered.
   */

  async getCollectionRegistryEntry(weaviateCollectionName: string): Promise<CollectionRow | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter
          .byProperty("weaviate_collection_name")
          .equal(weaviateCollectionName),
      });

      const rows = objects.map((object) => toCollectionRow(object.properties));
      if (rows.length === 0) return null;
      const [oldest] = oldestFirst(rows);
      return oldest ?? null;
    });
  }

  /**
   * Create collection metadata
   */

  async createCollectionMetadata(collection: {
    id: string;
    tenant_id: string;
    name: string;
    weaviate_collection_name: string;
    owner_user_id: string;
    embedder_provider: string;
    embedder_model: string;
    vector_field: string;
    metadata_json?: string;
  }): Promise<void> {
    return this.port.retry(async () => {
      logInfo(`   [Weaviate] Creating Collection object:`);
      logInfo(`      ID: ${collection.id}`);
      logInfo(`      Name: ${collection.name}`);
      logInfo(`      Tenant: ${collection.tenant_id}`);
      logInfo(`      Owner: ${collection.owner_user_id}`);
      logInfo(`      Embedder: ${collection.embedder_provider}/${collection.embedder_model}`);

      const result = await (await this.port.v3()).collections.get<Row>("Collection").data.insert({
        properties: {
          uuid: collection.id,
          tenant_id: collection.tenant_id,
          name: collection.name,
          weaviate_collection_name: collection.weaviate_collection_name,
          owner_user_id: collection.owner_user_id,
          record_count: 0,
          embedder_provider: collection.embedder_provider,
          embedder_model: collection.embedder_model,
          vector_field: collection.vector_field,
          status: "analyzed",
          ...(collection.metadata_json ? { metadata_json: collection.metadata_json } : {}),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });

      logInfo(`   [Weaviate] Collection object created with ID: ${result}`);
    });
  }

  /**
   * Update collection metadata (e.g., record count)
   */

  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    try {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(collectionId),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        // data.update is a PATCH (HTTP PATCH). data.replace is the PUT that would
        // wipe tenant_id, name, etc. and make the collection invisible.
        await collection.data.update({
          id: row.uuid,
          properties: {
            record_count: recordCount,
            updated_at: new Date().toISOString(),
          },
        });
      }
    } catch (error) {
      console.warn(
        `Failed to update collection record count: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  /**
   * Update Collection.status and optionally record_count for a given collection name
   */

  async updateCollectionStatus(collectionName: string, status: string): Promise<void> {
    try {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        await collection.data.update({
          id: row.uuid,
          properties: { status, updated_at: new Date().toISOString() },
        });
      }
    } catch (error) {
      console.warn(
        `Failed to update collection status: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Store analysis results
   */

  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.port.retry(async () => {
      logInfo(`   [Weaviate] Querying Collection class for tenant: ${tenantId}`);

      const client = await this.port.v3();
      const collection = client.collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
      });

      const collections = objects.map((object) => toCollectionRow(object.properties));
      logInfo(`   [Weaviate] Query result: ${collections.length} collections found`);

      if (collections.length > 0) {
        logInfo(
          `   [Weaviate] Collections:`,
          collections.map((c) => ({
            name: c.name,
            tenant_id: c.tenant_id,
            uuid: c.uuid,
          })),
        );
      }

      // Enrich each collection with a live object count from the actual data class.
      // The stored record_count is often 0 because the update-after-import silently
      // fails (tokenization mismatch on the uuid field lookup in updateCollectionRecordCount).
      // A live Aggregate query is the only reliable source of truth.
      //
      // The patch needs the object id, which v3 exposes as `uuid` on the fetched
      // object rather than inside _additional — hence indexing into `objects`
      // alongside the mapped rows, which are produced in the same order.
      const enriched = await Promise.all(
        collections.map(async (col, index) => {
          const dataClassName = col.weaviate_collection_name || col.name;
          if (!dataClassName) return col;
          const objectId = objects[index]?.uuid;

          try {
            const aggregate = await client.collections.get<Row>(dataClassName).aggregate.overAll();
            const liveCount = aggregate.totalCount;

            // Patch the stale stored count in the background (fire-and-forget)
            if (liveCount !== (col.record_count ?? 0) && objectId) {
              void collection.data
                .update({
                  id: objectId,
                  properties: {
                    record_count: liveCount,
                    updated_at: new Date().toISOString(),
                  },
                })
                .catch((e: unknown) =>
                  console.warn(
                    `[getTenantCollections] Failed to patch record_count for ${dataClassName}:`,
                    e,
                  ),
                );
            }

            return { ...col, record_count: liveCount };
          } catch {
            // Data class not found or aggregate failed — keep stored count
            return col;
          }
        }),
      );

      return enriched;
    });
  }

  /**
   * Delete the Collection registry object (removes it from the Data page list).
   * Does NOT delete the actual Weaviate data class.
   */

  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 10,
      });

      for (const object of objects) {
        await collection.data.deleteById(object.uuid);
      }
    });
  }

  /**
   * Patch metadata_json on a Collection registry object.
   * Used after file-level delete to update source_files and record_count.
   */

  async updateCollectionMetadataJson(
    collectionName: string,
    newMetadataJson: string,
  ): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Collection");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("weaviate_collection_name").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (!row) {
        console.warn(
          `[WeaviateService] updateCollectionMetadataJson: no Collection found for "${collectionName}"`,
        );
        return;
      }

      await collection.data.update({
        id: row.uuid,
        properties: { metadata_json: newMetadataJson },
      });

      logInfo(`[WeaviateService] Updated metadata_json for "${collectionName}"`);
    });
  }
}
