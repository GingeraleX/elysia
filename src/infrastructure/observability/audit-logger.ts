/**
 * Audit Logger
 * Logs all ingestion events for compliance
 */

import { logError } from "../../shared/pipeline-logger";

export interface AuditRecord {
  event: string;
  timestamp: string;
  userId: string;
  organizationId: string;
  fileId?: string;
  fileName?: string;
  status: "success" | "failure" | "warning";
  details?: Record<string, unknown>;
}

export class AuditLogger {
  constructor(private sink: (record: AuditRecord) => Promise<void> = async () => {}) {}

  async logIngestionStart(
    userId: string,
    organizationId: string,
    fileCount: number,
  ): Promise<void> {
    await this.log({
      event: "ingestion_start",
      userId,
      organizationId,
      status: "success",
      details: { fileCount },
    });
  }

  async logFileParsed(
    userId: string,
    organizationId: string,
    fileName: string,
    fileId: string,
    chunkCount: number,
  ): Promise<void> {
    await this.log({
      event: "file_parsed",
      userId,
      organizationId,
      fileName,
      fileId,
      status: "success",
      details: { chunkCount },
    });
  }

  async logEmbeddingProcessed(
    userId: string,
    organizationId: string,
    fileId: string,
    fileName: string,
    chunkCount: number,
    modelName: string,
  ): Promise<void> {
    await this.log({
      event: "embedding_processed",
      userId,
      organizationId,
      fileId,
      fileName,
      status: "success",
      details: { chunkCount, modelName },
    });
  }

  async logIngestionComplete(
    userId: string,
    organizationId: string,
    totalChunks: number,
    duration: number,
  ): Promise<void> {
    await this.log({
      event: "ingestion_complete",
      userId,
      organizationId,
      status: "success",
      details: { totalChunks, durationMs: duration },
    });
  }

  async logError(
    event: string,
    userId: string,
    organizationId: string,
    error: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await this.log({
      event: `${event}_error`,
      userId,
      organizationId,
      status: "failure",
      details: { error, ...details },
    });
  }

  private async log(record: Omit<AuditRecord, "timestamp">): Promise<void> {
    const fullRecord: AuditRecord = {
      ...record,
      timestamp: new Date().toISOString(),
    };
    try {
      await this.sink(fullRecord);
    } catch (error) {
      logError("❌ Failed to log audit record:", error);
    }
  }
}
