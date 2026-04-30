/**
 * The ingestion pipeline instance these routes share.
 *
 * One router and one audit sink per process: the embedding model behind the
 * router is expensive to construct, so it is built once and handed to the route
 * factories rather than rebuilt per request. Tests inject their own manager
 * through `IngestionPort` instead of instantiating this module's.
 */
import { IngestionManager } from "../../../application/embeddings/ingestion-manager";
import { EmbeddingRouter } from "../../../application/embeddings/embedding-router";
import { AuditLogger } from "../../../infrastructure/observability/audit-logger";
import { logInfo } from "../../../shared/pipeline-logger";

/** The embedding router — also the source of the supported file types. */
export const embeddingRouter = new EmbeddingRouter();

const auditLogger = new AuditLogger(async (record) => {
  logInfo("[AUDIT]", record);
});

/**
 * What the import route needs from the pipeline.
 *
 * One method, so a test can drive the handler to the metadata it writes without
 * standing up the embedding model — reaching the display mappings through the
 * real pipeline means loading a transformer.
 */
export type IngestionPort = Pick<IngestionManager, "ingestFiles">;

export const ingestionManager: IngestionPort = new IngestionManager(embeddingRouter, auditLogger);
