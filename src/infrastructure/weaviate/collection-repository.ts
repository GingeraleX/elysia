import { CollectionAnalysisMetadata } from "./collection-analysis-metadata";
import { CollectionAggregate } from "./collection-aggregate";
import type { CollectionAggregateRequest, CollectionAggregateResult } from "./collection-aggregate";
import { CollectionData } from "./collection-data";
import { CollectionRegistry } from "./collection-registry";
import { CollectionSchema } from "./collection-schema";
import { CollectionSearch } from "./collection-search";
import type { CollectionSearchRequest, CollectionSearchResult } from "./collection-search";
import type { PropertyTypes } from "../../domain/retrieval/filter-model";
import type { CollectionMetadata, CollectionRow, DocumentConfig } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

/**
 * Collections: registry rows mapping a tenant's collection to a Weaviate class,
 * its metadata, the paged and semantic reads over it, and the writes that
 * manage the class.
 *
 * Three record types answer three different questions — which class do I own
 * (`Collection`), what did the analyser find (`Analysis`), what is in it (the
 * class itself) — and they are read and written by different modules. Each
 * collaborator takes the same port, so this class is a stable seam rather than a
 * layer: callers keep one object, and a change to how, say, analysis rows are
 * decoded cannot reach the paged read.
 */
export class CollectionRepository {
  private readonly registry: CollectionRegistry;
  private readonly analysis: CollectionAnalysisMetadata;
  private readonly aggregate: CollectionAggregate;
  private readonly data: CollectionData;
  private readonly schema: CollectionSchema;
  private readonly search: CollectionSearch;

  constructor(port: WeaviateQueryPort) {
    this.registry = new CollectionRegistry(port);
    this.analysis = new CollectionAnalysisMetadata(port);
    this.aggregate = new CollectionAggregate(port);
    this.data = new CollectionData(port);
    this.schema = new CollectionSchema(port);
    this.search = new CollectionSearch(port);
  }

  async findCollectionMetadata(
    weaviateCollectionName: string,
    tenantId: string,
  ): Promise<CollectionRow | null> {
    return this.registry.findCollectionMetadata(weaviateCollectionName, tenantId);
  }

  async getCollectionRegistryEntry(weaviateCollectionName: string): Promise<CollectionRow | null> {
    return this.registry.getCollectionRegistryEntry(weaviateCollectionName);
  }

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
    return this.registry.createCollectionMetadata(collection);
  }

  async updateCollectionRecordCount(collectionId: string, recordCount: number): Promise<void> {
    return this.registry.updateCollectionRecordCount(collectionId, recordCount);
  }

  async updateCollectionStatus(collectionName: string, status: string): Promise<void> {
    return this.registry.updateCollectionStatus(collectionName, status);
  }

  async getTenantCollections(tenantId: string): Promise<CollectionRow[]> {
    return this.registry.getTenantCollections(tenantId);
  }

  async getPaginatedCollectionData(opts: {
    collection_name: string;
    page_size?: number;
    page_number?: number;
    query?: string;
    sort_on?: string;
    ascending?: boolean;
    filter_config?: unknown;
  }): Promise<{ properties: Record<string, string>; items: unknown[] }> {
    return this.data.getPaginatedCollectionData(opts);
  }

  async semanticSearch(opts: {
    collection_name: string;
    query: string;
    limit?: number;
    alpha?: number; // 0 = pure BM25, 1 = pure vector, 0.5 = balanced hybrid
    /** Pre-computed query embedding — required for collections with vectorizer:"none" to enable the vector half of hybrid search */
    queryVector?: number[];
  }): Promise<{ items: unknown[] }> {
    return this.data.semanticSearch(opts);
  }

  /**
   * Run one of the four searches over a collection.
   *
   * The shape of the question — which search, which filter, which order — is
   * decided by the caller; this is the part that knows how to ask the database.
   */
  async searchCollection(request: CollectionSearchRequest): Promise<CollectionSearchResult> {
    return this.search.search(request);
  }

  /**
   * Compute one aggregate over one collection.
   *
   * What to compute and with which filter is decided by the caller; this is
   * the part that knows how to ask the database for the numbers.
   */
  async aggregateCollection(
    request: CollectionAggregateRequest,
  ): Promise<CollectionAggregateResult> {
    return this.aggregate.aggregate(request);
  }

  /** The properties a collection has, and their types, as they are right now. */
  async collectionPropertyTypes(collection_name: string): Promise<PropertyTypes> {
    return this.schema.propertyTypes(collection_name);
  }

  async getObjectById(
    collectionName: string,
    uuid: string,
  ): Promise<{
    properties: { name: string; dataType: string }[];
    item: Record<string, unknown>;
  } | null> {
    return this.data.getObjectById(collectionName, uuid);
  }

  async getCollectionMetadata(collectionName: string): Promise<CollectionMetadata | null> {
    return this.analysis.getCollectionMetadata(collectionName);
  }

  async updateCollectionMetadata(
    collectionName: string,
    updates: object,
  ): Promise<CollectionMetadata | null> {
    return this.analysis.updateCollectionMetadata(collectionName, updates);
  }

  async deleteCollectionMetadata(collectionName: string): Promise<void> {
    return this.analysis.deleteCollectionMetadata(collectionName);
  }

  async deleteCollectionRegistryEntry(collectionName: string): Promise<void> {
    return this.registry.deleteCollectionRegistryEntry(collectionName);
  }

  async deleteWeaviateClass(className: string): Promise<void> {
    return this.data.deleteWeaviateClass(className);
  }

  async updateCollectionMetadataJson(
    collectionName: string,
    newMetadataJson: string,
  ): Promise<void> {
    return this.registry.updateCollectionMetadataJson(collectionName, newMetadataJson);
  }

  async createDocument(
    config: DocumentConfig,
    tenantId: string,
    documentData: Record<string, unknown>,
  ): Promise<unknown> {
    return this.data.createDocument(config, tenantId, documentData);
  }
}
