/**
 * Weaviate Multi-Tenancy Service
 * 
 * Handles all Weaviate queries with automatic tenant filtering.
 * Ensures users can only query their own tenant's data.
 * 
 * Key feature: All Weaviate queries automatically include tenancy WHERE clause.
 */

import weaviate from "weaviate-ts-client";
import { buildWeaviateTenancyFilter } from "./config";

interface WeaviateClient {
  graphql: any;
  data: any;
}

/**
 * Initialize Weaviate client for a specific tenant
 */
export function initWeaviateClient(config: any): WeaviateClient {
  return weaviate.client({
    scheme: "http",
    host: config.weaviateUrl.replace("http://", "").replace("https://", ""),
    apiKey: config.weaviateApiKey,
  });
}

/**
 * Search vectors with automatic tenant filtering
 * User can only see results from their tenant
 */
export async function searchVectors(
  config: any,
  tenantId: string,
  query: string,
  limit: number = 10
) {
  const client = initWeaviateClient(config);
  const tenancyFilter = buildWeaviateTenancyFilter(config, tenantId);

  try {
    const result = await client.graphql
      .get()
      .withClassName(config.weaviateCollectionName)
      .withWhere(tenancyFilter) // ✅ CRITICAL: Tenant filtering
      .withNearText({ concepts: [query] })
      .withLimit(Math.min(limit, config.maxDocumentsPerQuery))
      .do();

    return result;
  } catch (error) {
    console.error("Weaviate search error:", error);
    throw new Error("Failed to search documents");
  }
}

/**
 * Get all documents for a tenant
 */
export async function getTenantDocuments(
  config: any,
  tenantId: string,
  limit: number = 100
) {
  const client = initWeaviateClient(config);
  const tenancyFilter = buildWeaviateTenancyFilter(config, tenantId);

  try {
    const result = await client.graphql
      .get()
      .withClassName(config.weaviateCollectionName)
      .withWhere(tenancyFilter) // ✅ Tenant filtering
      .withLimit(Math.min(limit, config.maxDocumentsPerQuery))
      .do();

    return result.data?.Get?.[config.weaviateCollectionName] || [];
  } catch (error) {
    console.error("Error fetching tenant documents:", error);
    throw new Error("Failed to fetch documents");
  }
}

/**
 * Create document (with automatic tenant_id field)
 */
export async function createDocument(
  config: any,
  tenantId: string,
  documentData: any
) {
  const client = initWeaviateClient(config);

  // Automatically add tenant_id to document
  const dataWithTenant = {
    ...documentData,
    [config.weaviateTenancyField]: tenantId,
  };

  try {
    const result = await client.data
      .create()
      .withClassName(config.weaviateCollectionName)
      .withProperties(dataWithTenant)
      .do();

    return result;
  } catch (error) {
    console.error("Error creating document:", error);
    throw new Error("Failed to create document");
  }
}

/**
 * Update document (verify it belongs to tenant first)
 */
export async function updateDocument(
  config: any,
  tenantId: string,
  documentId: string,
  updates: any
) {
  const client = initWeaviateClient(config);

  // First verify document belongs to this tenant
  const doc = await client.data
    .getById()
    .withClassName(config.weaviateCollectionName)
    .withId(documentId)
    .do();

  if (!doc.properties) {
    throw new Error("Document not found");
  }

  // Verify tenant ownership
  if (doc.properties[config.weaviateTenancyField] !== tenantId) {
    throw new Error("Unauthorized: Document belongs to different tenant");
  }

  try {
    const result = await client.data
      .update()
      .withClassName(config.weaviateCollectionName)
      .withId(documentId)
      .withProperties(updates)
      .do();

    return result;
  } catch (error) {
    console.error("Error updating document:", error);
    throw new Error("Failed to update document");
  }
}

/**
 * Delete document (verify it belongs to tenant first)
 */
export async function deleteDocument(
  config: any,
  tenantId: string,
  documentId: string
) {
  const client = initWeaviateClient(config);

  // First verify document belongs to this tenant
  const doc = await client.data
    .getById()
    .withClassName(config.weaviateCollectionName)
    .withId(documentId)
    .do();

  if (!doc.properties) {
    throw new Error("Document not found");
  }

  // Verify tenant ownership
  if (doc.properties[config.weaviateTenancyField] !== tenantId) {
    throw new Error("Unauthorized: Document belongs to different tenant");
  }

  try {
    await client.data
      .deleteById()
      .withClassName(config.weaviateCollectionName)
      .withId(documentId)
      .do();

    return { success: true };
  } catch (error) {
    console.error("Error deleting document:", error);
    throw new Error("Failed to delete document");
  }
}

/**
 * Batch create documents (all with same tenant_id)
 */
export async function batchCreateDocuments(
  config: any,
  tenantId: string,
  documents: any[]
) {
  const client = initWeaviateClient(config);

  // Add tenant_id to all documents
  const documentsWithTenant = documents.map((doc) => ({
    ...doc,
    [config.weaviateTenancyField]: tenantId,
  }));

  try {
    const results = await Promise.all(
      documentsWithTenant.map((doc) =>
        client.data
          .create()
          .withClassName(config.weaviateCollectionName)
          .withProperties(doc)
          .do()
      )
    );

    return results;
  } catch (error) {
    console.error("Error batch creating documents:", error);
    throw new Error("Failed to create documents");
  }
}

/**
 * Advanced: Multi-tenant aware RAG search
 * Returns both search results AND ensures tenant isolation
 */
export async function ragSearch(
  config: any,
  tenantId: string,
  query: string,
  options: {
    limit?: number;
    certaintyCutoff?: number;
  } = {}
) {
  const client = initWeaviateClient(config);
  const tenancyFilter = buildWeaviateTenancyFilter(config, tenantId);

  try {
    const result = await client.graphql
      .get()
      .withClassName(config.weaviateCollectionName)
      .withWhere(tenancyFilter) // ✅ Tenant filtering
      .withNearText({ concepts: [query] })
      .withLimit(options.limit || 5)
      .withCertainty(options.certaintyCutoff || 0.7)
      .do();

    return result.data?.Get?.[config.weaviateCollectionName] || [];
  } catch (error) {
    console.error("RAG search error:", error);
    throw new Error("Failed to perform RAG search");
  }
}

export default {
  initWeaviateClient,
  searchVectors,
  getTenantDocuments,
  createDocument,
  updateDocument,
  deleteDocument,
  batchCreateDocuments,
  ragSearch,
};

