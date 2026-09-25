/**
 * The file-ingestion path: `type:"start"` with `files`.
 *
 * Tenant first (an ingestion stored under the wrong tenant is invisible on the
 * Data page), then the pages, then the pipeline itself. The steps live in
 * ./pipeline/*; this module is the order they run in and the frames that
 * announce it, plus the `setIngestionActive` flag that the runtime control
 * plane reads to refuse a model swap mid-import.
 */
import { analyseCollection } from "../../../application/collections/collection-analysis-service";
import { toWeaviateClassName } from "../../../application/collections/collection-name-utils";
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import type { RawFilePayload } from "../../../application/ingestion/file-preprocessor";
import {
  b64Bytes,
  fmtBytes,
  logDebug,
  logInfo,
  plog,
  plogSection,
  logWarn,
} from "../../../shared/pipeline-logger";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { setIngestionActive } from "../../../infrastructure/inference/slot-state";
import type { Messages } from "../../../domain/locales/types";
import type { ProcessCollectionService } from "./dispatch";
import { weaviateBaseUrl } from "./frames";
import { uploadsDirFor } from "./paths";
import { detectDocumentContext } from "./pipeline/context-detect";
import { embedAndStore } from "./pipeline/embed-store";
import { extractPages } from "./pipeline/extract-pages";
import { preprocessFiles, saveUploadFiles } from "./pipeline/files";
import { registerCollection } from "./pipeline/register-collection";
import { resolveIngestTenant } from "./tenant";

export interface IngestContext {
  send: (msg: object) => void;
  runtime: RuntimeState;
  weaviateService: ProcessCollectionService;
  messages: Messages;
  mode: ProcessingMode;
  rawCollectionName: string | undefined;
  context: string;
  files: RawFilePayload[];
  userId: string | undefined;
}

export async function runFileIngestion(ctx: IngestContext): Promise<void> {
  const { send, runtime, weaviateService, messages: wsMsg, mode, files } = ctx;
  const raw_collection_name = ctx.rawCollectionName;
  const context = ctx.context;
  const ingest_user_id = ctx.userId;

  // Sanitize to a valid Weaviate class name (must start [A-Z], only [A-Za-z0-9_])
  const collection_name = toWeaviateClassName(raw_collection_name || "");
  if (!raw_collection_name || collection_name !== raw_collection_name) {
    logInfo(
      `[WS process_collection] Sanitized collection name: "${raw_collection_name}" → "${collection_name}"`,
    );
  }

  plogSection("INGESTION PIPELINE START");
  plog("WS_RECEIVED", {
    mode,
    files: files.length,
    collection: collection_name,
    user_id: ingest_user_id,
    fileNames: files.map((f) => f.filename).join(", "),
    fileMimes: files.map((f) => f.mime_type).join(", "),
    totalSize: fmtBytes(files.reduce((s, f) => s + b64Bytes(f.content_b64), 0)),
  });

  const tenant = await resolveIngestTenant({ weaviateService, userId: ingest_user_id, mode });
  if (!tenant.ok) {
    send({
      type: "error",
      message:
        tenant.reason === "tenant" ? wsMsg.tenant.couldNotResolve : wsMsg.apiKeys.geminiRequired,
    });
    return;
  }
  const resolvedTenantId = tenant.tenantId;
  const tenantSettings = tenant.settings;
  const googleApiKey = tenant.googleApiKey;

  const startTs = Date.now();
  setIngestionActive(true);

  try {
    send({ type: "progress", percent: 2, label: "Initializing…" });

    // ── Warn if OCR slot is needed but not running (conversation mode) ──
    // In conversation mode, only Flash(:8082) + Brain(:8081) are running.
    // If the user imports images or PDFs, vision extraction quality will be
    // reduced without the OCR slot (:8083). Warn but don't block.
    if (mode === "local") {
      const currentStackMode = runtime.stackMode;
      const hasImageFiles = files.some(
        (f) => f.mime_type.startsWith("image/") || f.mime_type === "application/pdf",
      );
      if (hasImageFiles && currentStackMode === "conversation") {
        const { probeLocalEndpoint } =
          await import("../../../application/ingestion/ingestion-engine");
        const health = await probeLocalEndpoint(tenantSettings);
        // Only a router has an OCR slot that can be down; a single-model server
        // is the reader itself.
        if (health.isRouter && health.slots.ocr === false) {
          send({
            type: "extraction_warning",
            message: wsMsg.ocr.visionModelNotRunning,
          });
        }
      }
    }

    const resolvedContext = await detectDocumentContext({
      files,
      mode,
      googleApiKey,
      tenantSettings,
      context,
      send,
    });

    // Save the originals before preprocessing replaces them with pages.
    const uploadsDir = uploadsDirFor(resolvedTenantId, collection_name);
    await saveUploadFiles(uploadsDir, files);

    send({ type: "progress", percent: 4, label: "Preprocessing files…" });
    const expandedFiles = await preprocessFiles(files, mode);

    // ── Stack mode + slot health summary ────────────────────────────────
    // Logged once before the extraction loop so we can see exactly which
    // models/ports will be used for this ingestion run.
    const currentStackModeLog = runtime.stackMode;
    plog("STACK_STATE", {
      stackMode: currentStackModeLog,
      processingMode: mode,
      isBigBrain: currentStackModeLog === "big_brain",
      hasTextFiles: expandedFiles.some(
        (f) => f.mime_type.startsWith("text/") || f.mime_type === "application/json",
      ),
      hasImageFiles: expandedFiles.some((f) => f.mime_type.startsWith("image/")),
      hasPdfFiles: expandedFiles.some((f) => f.mime_type === "application/pdf"),
    });

    if (currentStackModeLog === "big_brain") {
      plog("BRAIN_MODE_INFO", {
        note: "All extraction routes through brain slot :8081 (gemini-big-brain)",
        textModel: "gemini-big-brain",
        visionModel: "gemini-big-brain",
        routerPort: 8090,
      });
    }

    const records = await extractPages({
      files: expandedFiles,
      runtime,
      mode,
      googleApiKey,
      tenantSettings,
      context: resolvedContext,
      send,
    });

    // ── Embed & store in Weaviate ──────────────────────────────────────
    send({ type: "progress", percent: 92, label: "Embedding records…" });

    const weaviateUrl = weaviateBaseUrl(process.env);
    let storedCount = 0;
    if (records.length > 0 && collection_name) {
      const stored = await embedAndStore({
        records,
        collectionName: collection_name,
        tenantId: resolvedTenantId,
        weaviateUrl,
        mode,
        googleApiKey,
        tenantSettings,
        send,
        chunks: weaviateService.chunkCollection(),
      });
      storedCount = stored.storedCount;
      await registerCollection({
        weaviateService,
        collectionName: collection_name,
        tenantId: resolvedTenantId,
        ownerUserId: ingest_user_id ?? resolvedTenantId,
        records,
        storedCount,
        embedderProvider: stored.embedderProvider,
        embedderModel: stored.embedderModel,
        weaviateUrl,
        send,
      });
    }

    send({ type: "progress", percent: 100, label: "Finalizing…" });
    const duration = (Date.now() - startTs) / 1000;
    send({ type: "done", total: storedCount, duration_s: duration, collection_name, mode });
    plogSection("INGESTION PIPELINE COMPLETE");
    plog("PIPELINE_DONE", {
      collection: collection_name,
      totalRecords: storedCount,
      allExtracted: records.length,
      durationSec: duration.toFixed(1),
      mode,
      tenant: resolvedTenantId,
    });

    // ── Background LLM analysis (fire-and-forget) ────────────────────────
    // Run after "done" so the client doesn't wait for it. Uses the same
    // analyseCollection path as the manual Re-Analyze button.
    // send() calls inside it will silently fail if the WS is already closed.
    if (storedCount > 0) {
      void (async () => {
        try {
          logInfo(
            `[WS process_collection] Launching background LLM analysis for "${collection_name}"…`,
          );
          await analyseCollection({
            weaviateService,
            collectionName: collection_name,
            mode,
            settings: tenantSettings,
            send: (msg: object) => {
              // Progress from analysis goes to console only — WS may already be closed
              const m = msg as Record<string, unknown>;
              if (m.type !== "progress") {
                logDebug(`[BG analysis] ${JSON.stringify(m).slice(0, 120)}`);
              }
            },
          });
          logInfo(
            `[WS process_collection] Background LLM analysis complete for "${collection_name}"`,
          );
        } catch (bgErr) {
          logWarn(
            `[WS process_collection] Background LLM analysis failed for "${collection_name}" (non-fatal):`,
            (bgErr as Error).message,
          );
        }
      })();
    }
  } finally {
    setIngestionActive(false);
  }
}
