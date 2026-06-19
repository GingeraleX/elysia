import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";

/**
 * The two Weaviate classes the service writes itself.
 *
 * Everything else about a collection goes through CollectionRepository, but the
 * Analysis row (what a collection contains) and the UploadSession row (a file
 * being imported into one) are inserted here. Both are write-once records about
 * a collection's lifecycle, and both carry formatting rules worth keeping in one
 * place: the Analysis payload fields are JSON strings, and an upload session
 * expires a week after it is created.
 */
export interface CollectionRecordsPort {
  v3(): Promise<V3Client>;
}

/** Fields are written as an open record; the classes accept the column names. */
type Row = Record<string, WeaviateField>;

export class CollectionRecordsStore {
  constructor(private readonly port: CollectionRecordsPort) {}

  async storeAnalysis(analysis: {
    id: string;
    collection_id: string;
    tenant_id: string;
    field_metadata: unknown;
    summary: string;
    sample_records: unknown[];
    field_count: number;
    field_display_types?: Record<string, string>;
  }): Promise<void> {
    await (await this.port.v3()).collections.get<Row>("Analysis").data.insert({
      properties: {
        uuid: analysis.id,
        collection_id: analysis.collection_id,
        tenant_id: analysis.tenant_id,
        field_metadata: JSON.stringify(analysis.field_metadata),
        field_display_types: JSON.stringify(analysis.field_display_types ?? {}),
        summary: analysis.summary,
        sample_records: JSON.stringify(analysis.sample_records),
        field_count: analysis.field_count,
        analyzed_at: new Date().toISOString(),
      },
    });
  }

  /**
   * Create upload session
   */
  async createUploadSession(session: {
    id: string;
    tenant_id: string;
    user_id: string;
    file_name: string;
    file_path: string;
    file_size: number;
    collection_name: string;
  }): Promise<void> {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 day expiry

    await (await this.port.v3()).collections.get<Row>("UploadSession").data.insert({
      properties: {
        uuid: session.id,
        tenant_id: session.tenant_id,
        user_id: session.user_id,
        file_name: session.file_name,
        file_path: session.file_path,
        file_size: session.file_size,
        collection_name: session.collection_name,
        status: "pending",
        created_at: new Date().toISOString(),
        expires_at: expiresAt.toISOString(),
      },
    });
  }
}
