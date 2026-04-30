/**
 * The registry entry the Data page reads. A re-ingestion into an existing
 * collection merges instead of creating a second object, then stores an
 * Analysis placeholder and marks the collection analysed. A failure here is
 * reported to the client but does not undo the stored objects.
 */
import { Filters } from "weaviate-client";
import type { WeaviateField } from "weaviate-client";
import type {
  ClientPort,
  CollectionAnalysisPort,
  CollectionMetadataPort,
} from "../../../routes/route-deps";
import type { ExtractedRecord } from "../../../../application/ingestion/ingestion-engine";
import { asString } from "../../../../infrastructure/weaviate/graphql-result";
import { logInfo, plog } from "../../../../shared/pipeline-logger";
import { mergeCollectionMetadata } from "../frames";

export type RegistryService = CollectionMetadataPort & CollectionAnalysisPort & ClientPort;

export async function registerCollection(opts: {
  weaviateService: RegistryService;
  collectionName: string;
  tenantId: string;
  ownerUserId: string;
  records: ExtractedRecord[];
  storedCount: number;
  embedderProvider: string;
  embedderModel: string;
  weaviateUrl: string;
  send: (msg: object) => void;
}): Promise<void> {
  const {
    weaviateService,
    collectionName: collection_name,
    tenantId: resolvedTenantId,
    records: allRecords,
    storedCount,
    embedderProvider,
    embedderModel,
    weaviateUrl,
    ownerUserId: ingest_user_id,
    send,
  } = opts;

  // 5. Register collection metadata — always attempt, even if insert partially failed
  send({ type: "progress", percent: 98, label: "Registering collection…" });
  // Build source_files list for FilesPage display
  const sourceFiles = [
    ...new Set(
      allRecords
        .map((r) => r.source_filename)
        .filter((name): name is string => typeof name === "string" && name.length > 0),
    ),
  ];
  const richMetadata = {
    collection_name,
    source_files: sourceFiles,
    record_count: storedCount,
    embedder_model: embedderModel,
    ingested_at: new Date().toISOString(),
  };
  try {
    // ── Duplicate prevention: check if a Collection entry already exists ──
    // When the user adds files to an existing collection, we update it instead
    // of creating a second Collection object in Weaviate.
    let collectionId: string;
    const registryCollection = (await weaviateService.v3Client()).collections.get<
      Record<string, WeaviateField>
    >("Collection");
    const existingColRes = await registryCollection.query.fetchObjects({
      filters: Filters.and(
        registryCollection.filter.byProperty("weaviate_collection_name").equal(collection_name),
        registryCollection.filter.byProperty("tenant_id").equal(resolvedTenantId),
      ),
      limit: 1,
    });
    // NOTE: source_files is NOT a top-level Weaviate property — it lives inside metadata_json.
    const existingCol = existingColRes.objects[0];

    if (existingCol) {
      // Already exists — merge record count and source_files, don't create duplicate
      const existingProperties = existingCol.properties;
      collectionId = asString(existingProperties, "uuid") ?? existingCol.uuid;
      // Parse metadata_json first — source_files lives inside it, not as a top-level field
      let prevMeta: Record<string, unknown> = {};
      try {
        prevMeta = JSON.parse(asString(existingProperties, "metadata_json") ?? "{}");
      } catch {
        /* */
      }
      const {
        metadata: mergedMeta,
        recordCount,
        updatedAt,
      } = mergeCollectionMetadata(prevMeta, sourceFiles, storedCount);
      await registryCollection.data.update({
        id: existingCol.uuid,
        properties: {
          record_count: recordCount,
          metadata_json: JSON.stringify(mergedMeta),
          updated_at: updatedAt,
        },
      });
      logInfo(
        `[WS process_collection] Existing collection updated (no duplicate created): ${collection_name} (id: ${collectionId})`,
      );
    } else {
      // New collection — create the registry entry
      collectionId = `collection-${Date.now()}-${collection_name}`;
      await weaviateService.createCollectionMetadata({
        id: collectionId,
        tenant_id: resolvedTenantId,
        name: collection_name,
        weaviate_collection_name: collection_name,
        owner_user_id: ingest_user_id ?? resolvedTenantId,
        embedder_provider: embedderProvider,
        embedder_model: embedderModel,
        vector_field: "vector",
        metadata_json: JSON.stringify(richMetadata),
      });
      logInfo(
        `[WS process_collection] New collection created: ${collection_name} (id: ${collectionId})`,
      );
    }
    await weaviateService.updateCollectionRecordCount(collectionId, storedCount);

    // Store a basic Analysis placeholder immediately so the collection is visible
    const schemaRes = await fetch(`${weaviateUrl}/v1/schema/${collection_name}`);
    const schemaData = schemaRes.ok ? await schemaRes.json() : null;
    const fieldInfo = (schemaData?.properties || []).map(
      (p: { name?: string; dataType?: unknown; description?: string }) => ({
        name: p.name,
        dataType: p.dataType,
        description: p.description || "",
      }),
    );
    await weaviateService
      .storeAnalysis({
        id: `analysis-${collectionId}`,
        collection_id: collection_name,
        tenant_id: resolvedTenantId,
        field_metadata: fieldInfo,
        summary: `Collection "${collection_name}" — ${storedCount} records, ${fieldInfo.length} fields.`,
        sample_records: (allRecords as ExtractedRecord[]).slice(0, 5).map((r) => ({
          content: r.content,
          category: r.category,
          keywords: r.keywords,
        })),
        field_count: fieldInfo.length,
      })
      .catch((e: Error) =>
        console.warn("[WS] storeAnalysis placeholder failed (non-fatal):", e.message),
      );
    await weaviateService
      .updateCollectionStatus(collection_name, "analyzed")
      .catch((e: Error) =>
        console.warn("[WS] updateCollectionStatus failed (non-fatal):", e.message),
      );

    logInfo(
      `[WS process_collection] Collection metadata registered: ${collection_name} (tenant: ${resolvedTenantId}, records: ${storedCount})`,
    );
    plog("METADATA_REGISTERED", {
      collection: collection_name,
      tenant: resolvedTenantId,
      records: storedCount,
      sourceFiles: sourceFiles,
      embedder: `${embedderProvider}/${embedderModel}`,
    });
  } catch (metaErr) {
    console.error(
      "[WS process_collection] ⚠️ Metadata registration FAILED — collection will not appear on the Data page:",
      (metaErr as Error).message,
      metaErr,
    );
    send({
      type: "progress",
      percent: 99,
      label: `⚠️ Warning: collection metadata not saved (${(metaErr as Error).message}). Data was stored but may not appear in the collections list.`,
    });
  }
}
