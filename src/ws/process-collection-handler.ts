/**
 * `/ws/process_collection` — the ingestion socket.
 *
 * Two entry points share one message type: `type:"start"` with `files` runs the
 * whole extract → embed → store pipeline; `type:"start"` with only
 * `collection_name` re-runs the LLM analysis of an existing collection. Both
 * stream progress frames; the heavy lifting lives in the ingestion engine and
 * collection-analysis service, so this module is the orchestration and the
 * frame vocabulary.
 */
import type { DecoratedApp } from "../app/base";
import type {
  ClientPort,
  CollectionAnalysisPort,
  CollectionMetadataPort,
  CollectionReadPort,
  ConfigPort,
  TenantPort,
} from "../routes/route-deps";
import { Filters } from "weaviate-client";
import type { WeaviateField } from "weaviate-client";
import { asString } from "../weaviate/graphql-result";
import { detectLocale, getMessages } from "../locales";
import { accounts } from "../repositories/account-repository";
import { analyseCollection } from "../services/collection-analysis-service";
import { toWeaviateClassName } from "../services/collection-name-utils";
import { EmbeddingService } from "../services/embedding-service";
import {
  detectGlobalContext,
  detectLocalContext,
  extractPage,
  RouterConnectionError,
  sleep,
  type ExtractedRecord,
} from "../services/ingestion/ingestion-engine";
import { preprocessFile } from "../services/ingestion/file-preprocessor";
import {
  LOCAL_EMBED_MODELS,
  resolveEmbedModel,
  type ProcessingMode,
} from "../services/model-registry";
import { embedRecords } from "../services/ingestion/pipeline/embed-stage";
import { upsertObjects } from "../services/ingestion/pipeline/upsert-stage";
import { b64Bytes, fmtBytes, logInfo, plog, plogSection } from "../services/pipeline-logger";
import { setIngestionActive } from "../services/slot-state";
import type { RuntimeState } from "../services/runtime/runtime-state";
import type { WsInbound } from "./query-handler";

/** One object as Weaviate's batch endpoint expects it. */
interface WeaviateBatchObject {
  class: string;
  properties: Record<string, unknown>;
  vector: number[];
}

/**
 * POST one batch and count what Weaviate accepted. A rejected request counts as
 * zero: the previous inline version reported the attempted count as stored, which
 * made a total failure indistinguishable from a success in the `done` frame.
 */
async function persistWeaviateBatch(
  weaviateUrl: string,
  collectionName: string,
  batch: readonly WeaviateBatchObject[],
): Promise<number> {
  try {
    const res = await fetch(`${weaviateUrl}/v1/batch/objects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objects: batch }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(
        `[WS process_collection] Weaviate batch insert error ${res.status}: ${errText}`,
      );
      plog(
        "WEAVIATE_INSERT_ERROR",
        { class: collectionName, status: res.status, error: errText.slice(0, 200) },
        "error",
      );
      return 0;
    }
    const results = await res.json();
    if (Array.isArray(results)) {
      const accepted = results.filter(
        (r: { id?: unknown; result?: { status?: string } }) =>
          r.id || r.result?.status === "SUCCESS",
      ).length;
      return accepted > 0 ? accepted : results.length;
    }
    const inner = (results as { results?: unknown })?.results;
    return Array.isArray(inner) ? inner.length : batch.length;
  } catch (err) {
    console.error("[WS process_collection] Batch insert failed:", (err as Error).message);
    plog(
      "WEAVIATE_INSERT_ERROR",
      { class: collectionName, error: (err as Error).message },
      "error",
    );
    return 0;
  }
}

// No return annotation: Elysia's `Routes`/`Metadata` generics are invariant, so a
// chained `.ws()` value is not assignable back to the un-chained `DecoratedApp`.
export function createProcessCollectionSocketRoutes(
  app: DecoratedApp,
  weaviateService: CollectionMetadataPort &
    CollectionAnalysisPort &
    CollectionReadPort &
    ConfigPort &
    TenantPort &
    ClientPort,
  runtime: RuntimeState,
) {
  // WS /ws/process_collection — post-ingestion collection analysis
  // Mirrors: remote/elysia/elysia/preprocessing/collection.py preprocess_async()
  // For file OCR/ingestion use POST /api/import/* routes instead.
  // Message contract: { type:"start", user_id, collection_name, mode? }
  return app.ws("/ws/process_collection", {
    open(ws) {
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
    },
    async message(ws, message) {
      const send = (msg: object) => {
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          /* client disconnected */
        }
      };

      let data: WsInbound;
      try {
        data = (typeof message === "string" ? JSON.parse(message) : message) as WsInbound;
      } catch {
        // For websockets, use English by default (locale can be sent in message payload)
        send({ type: "error", message: "Invalid JSON" });
        return;
      }

      // Extract locale from message if provided, default to 'en'
      const wsLocale = detectLocale(data?.locale as string | undefined);
      const wsMsg = getMessages(wsLocale);

      // ── Approval gate for ingestion ────────────────────────────────────
      // Guests (unknown `user_id`) and unapproved accounts must not reach the
      // extraction pipeline: one document is hundreds of model calls.
      const ingestActor = String(data?.user_id ?? "");
      if (ingestActor) {
        const actor = await accounts.findStatusById(ingestActor);
        const actorStatus = actor ? String(actor.status || "").toUpperCase() : "";
        if (!actor || actorStatus !== "APPROVED") {
          plog("INGEST_BLOCKED", { user_id: ingestActor, status: actorStatus || "guest" }, "warn");
          send({ type: "error", message: wsMsg.chat.guestIngestionBlocked });
          return;
        }
      }

      // ── Legacy file OCR path: type === "start" with files array ──────────
      // Keep backward compatibility with the old file ingestion caller.
      if (data?.type === "start" && Array.isArray(data?.files) && data.files.length > 0) {
        const {
          mode = "cloud",
          collection_name: raw_collection_name,
          context = "General",
          files = [],
          user_id: ingest_user_id,
        } = data as {
          mode?: ProcessingMode;
          collection_name?: string;
          context?: string;
          user_id?: string;
          files?: Array<{ filename: string; content_b64: string; mime_type: string }>;
        };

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

        // Resolve googleApiKey AND actual tenantId from tenant settings
        let googleApiKey = process.env.GOOGLE_API_KEY ?? "";
        // resolvedTenantId must be the real tenant-xxx-xxx value, NOT the user's Postgres ID.
        // Storing Collection metadata with the wrong tenant_id makes it invisible on the Data page.
        let resolvedTenantId: string | null = null;
        let tenantSettings: Record<string, unknown> | undefined;
        if (ingest_user_id) {
          // Step 1: Postgres is the fastest and most reliable source for tenantId
          try {
            const pgUser = await accounts.findById(ingest_user_id);
            if (pgUser?.tenantId) {
              resolvedTenantId = pgUser.tenantId;
              logInfo(
                `[WS process_collection] Resolved tenantId from Postgres: ${resolvedTenantId}`,
              );
            }
          } catch (pgErr) {
            console.warn(
              "[WS process_collection] Postgres tenantId lookup failed:",
              (pgErr as Error).message,
            );
          }

          // Step 2: Weaviate UserTenantRole — load tenant settings for ALL modes so
          // LOCAL_OCR_MODEL, LOCAL_EMBED_MODEL, etc. from user settings are always respected.
          try {
            const tenants = await weaviateService.getUserTenants(ingest_user_id);
            if (tenants.length > 0) {
              const weaviateTenantId: string = tenants[0].tenant_id;
              resolvedTenantId = weaviateTenantId; // Weaviate value wins if available
              logInfo(
                `[WS process_collection] Resolved tenantId from Weaviate: ${resolvedTenantId}`,
              );
              plog("TENANT_RESOLVED", { method: "weaviate", tenantId: resolvedTenantId });
              // Load tenant settings regardless of mode — local mode needs them too
              const configs = await weaviateService.getTenantConfigs(weaviateTenantId);
              const defaultCfg =
                configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
              if (defaultCfg?.uuid) {
                const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
                const settings = loaded?.backend?.settings as Record<string, unknown> | undefined;
                if (settings) {
                  tenantSettings = settings;
                  plog("SETTINGS_LOADED", {
                    stackMode: settings.STACK_MODE,
                    baseModel: settings.LOCAL_BASE_MODEL,
                    complexModel: settings.LOCAL_COMPLEX_MODEL,
                    ocrModel: settings.LOCAL_OCR_MODEL,
                    embedModel: settings.LOCAL_EMBED_MODEL,
                    apiBase: settings.LOCAL_MODEL_API_BASE,
                    processingMode: settings.PROCESSING_MODE,
                  });
                  // Only extract Google API key in cloud mode
                  if (mode === "cloud") {
                    const apiKeys = (settings.API_KEYS as Record<string, string>) || {};
                    if (apiKeys.gemini_api_key) {
                      googleApiKey = apiKeys.gemini_api_key;
                    }
                  }
                }
              }
            }
          } catch (weaviateErr) {
            console.warn(
              "[WS process_collection] Weaviate getUserTenants failed:",
              (weaviateErr as Error).message,
            );
            // resolvedTenantId may already be set from Postgres above — that's fine
          }
        }

        // Hard stop: if we couldn't resolve a real tenantId, the Collection metadata would
        // get stored with tenant_id = user_id (wrong), making it invisible on the Data page.
        if (!resolvedTenantId) {
          plog(
            "PIPELINE_ABORT",
            { reason: "tenant_not_resolved", user_id: ingest_user_id },
            "error",
          );
          send({ type: "error", message: wsMsg.tenant.couldNotResolve });
          return;
        }

        if (mode === "cloud" && !googleApiKey) {
          send({ type: "error", message: wsMsg.apiKeys.geminiRequired });
          return;
        }
        const startTs = Date.now();
        const allRecords: unknown[] = [];
        setIngestionActive(true);

        try {
          // ingestion try/finally — guarantees setIngestionActive(false) on exit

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
              const { checkSlotHealth } = await import("../services/ingestion/ingestion-engine");
              const ocrRunning = await checkSlotHealth(8083, tenantSettings);
              if (!ocrRunning) {
                send({
                  type: "extraction_warning",
                  message: wsMsg.ocr.visionModelNotRunning,
                });
              }
            }
          }

          // ── Pass 1: Auto-detect global context from first image page ──────
          // Mirrors importer.py get_global_context() — runs one fast Gemini call
          // on the first page to extract company name + year as context_label.
          // Only runs in cloud mode and when first file is an image (PDF page).
          let resolvedContext = context;
          if (
            mode === "cloud" &&
            googleApiKey &&
            files.length > 0 &&
            files[0].mime_type.startsWith("image/")
          ) {
            send({ type: "progress", percent: 3, label: "Detecting document context…" });
            try {
              const detected = await detectGlobalContext(
                files[0].content_b64,
                files[0].mime_type,
                googleApiKey,
                tenantSettings,
              );
              if (detected) {
                resolvedContext = detected;
                logInfo(`[WS process_collection] Auto-detected context: "${detected}"`);
              }
            } catch (ctxErr) {
              console.warn(
                "[WS process_collection] Context detection failed (non-fatal):",
                (ctxErr as Error).message,
              );
            }
          }

          // ── Pass 1b: Local mode context detection ─────────────────────────
          // Same purpose as cloud detection but uses the local vision model (OCR :8083)
          // with /no_think prefix. Only runs when cloud detection didn't run.
          // Skip for tiny files (< 10 KB) — they rarely have a parseable document header.
          const firstFileBytes =
            files.length > 0 ? Math.round(files[0].content_b64.length * 0.75) : 0;
          if (
            mode === "local" &&
            !resolvedContext &&
            files.length > 0 &&
            files[0].mime_type.startsWith("image/") &&
            firstFileBytes >= 10_240
          ) {
            send({ type: "progress", percent: 3, label: "Detecting document context (local)…" });
            try {
              const detected = await detectLocalContext(
                files[0].content_b64,
                files[0].mime_type,
                tenantSettings,
              );
              if (detected) {
                resolvedContext = detected;
                logInfo(`[WS process_collection] Auto-detected context (local): "${detected}"`);
              }
            } catch (ctxErr) {
              console.warn(
                "[WS process_collection] Local context detection failed (non-fatal):",
                (ctxErr as Error).message,
              );
            }
          }

          // ── Save original files to disk for source-file download ─────────────
          // Files are saved to ./uploads/<tenantId>/<collectionName>/<filename>
          // so /api/files/download can serve them back later.
          const uploadsDir = `${import.meta.dir}/../../uploads/${resolvedTenantId}/${collection_name}`;
          try {
            const { mkdir } = await import("fs/promises");
            await mkdir(uploadsDir, { recursive: true });
            for (const rawFile of files) {
              try {
                const buf = Buffer.from(rawFile.content_b64, "base64");
                const safeName = rawFile.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
                await Bun.write(`${uploadsDir}/${safeName}`, buf);
              } catch (saveErr) {
                console.warn(
                  `[WS process_collection] Could not save original file "${rawFile.filename}" (non-fatal):`,
                  (saveErr as Error).message,
                );
              }
            }
          } catch (mkdirErr) {
            console.warn(
              "[WS process_collection] Could not create uploads dir (non-fatal):",
              (mkdirErr as Error).message,
            );
          }

          // ── Pre-process all files (server-side) ──────────────────────────
          // FilePreprocessor decodes each file into LLM-ready payloads:
          //   PDF  (local)  → text/plain chunks via pdf-parse
          //   PDF  (cloud)  → application/pdf pass-through (Gemini reads natively)
          //   DOCX          → text/plain via mammoth
          //   XLSX/XLS      → text/csv per sheet via xlsx
          //   images/text/* → pass-through unchanged
          // This removes all browser-side pdfjs dependency.
          send({ type: "progress", percent: 4, label: "Preprocessing files…" });
          const expandedFiles: Array<{ filename: string; content_b64: string; mime_type: string }> =
            [];
          for (const rawFile of files) {
            try {
              const expanded = await preprocessFile(rawFile, mode as "cloud" | "local");
              expandedFiles.push(...expanded);
            } catch (ppErr) {
              console.warn(
                `[WS process_collection] Preprocessor failed for ${rawFile.filename}:`,
                (ppErr as Error).message,
              );
              expandedFiles.push(rawFile); // fallback: use raw file
            }
          }

          plog("PREPROCESS_SUMMARY", {
            inputFiles: files.length,
            expandedPages: expandedFiles.length,
            mimes: [...new Set(expandedFiles.map((f) => f.mime_type))].join(", "),
            pages: expandedFiles.map((f) => f.filename).join(" | "),
          });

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

          const totalPages = expandedFiles.length;
          let abortIngestion = false;

          for (let i = 0; i < expandedFiles.length; i++) {
            if (abortIngestion) break;
            const file = expandedFiles[i];
            const pageNum = i + 1;
            const percent = 5 + Math.floor((i / totalPages) * 85);

            // Compact X/Y label — matches both FilePreprocessor output patterns:
            //   "Report.pdf (Page 3/10)"  →  "3/10"
            //   "Doc.docx (part 2/4)"     →  "2/4"
            //   plain filename            →  "N/total"
            let pageLabel: string;
            const pageMatch = file.filename.match(/\((?:Page|part|chunk)\s+(\d+)\/(\d+)\)/i);
            if (pageMatch) {
              pageLabel = `${pageMatch[1]}/${pageMatch[2]}`;
            } else {
              pageLabel = `${pageNum}/${totalPages}`;
            }

            // vision = true when this page is routed to the vision model (not text LLM).
            // Cloud: image/* and application/pdf go to Gemini inlineData (vision path).
            // Local standard: image/* — text PDFs are pre-converted to text/plain by FilePreprocessor;
            //   image-only PDFs are converted to image/jpeg by pdftoppm and show as Vision here.
            // Local big_brain: image/* — Qwen3-VL-32B handles vision via brain slot (8081).
            const currentStackMode = runtime.stackMode; // capture the current value at this tick
            const usingVision =
              mode === "cloud"
                ? file.mime_type.startsWith("image/") || file.mime_type === "application/pdf"
                : file.mime_type.startsWith("image/"); // includes pdftoppm-converted PDF pages

            send({
              type: "progress",
              percent,
              label: `Analyzing ${pageLabel}`,
              vision: usingVision,
            });
            send({ type: "ingestion_progress", file: file.filename, step: "extracting" });

            // Inject current stack mode so IngestionEngine can make routing decisions
            // (e.g. big_brain: route all content through router→8081, not visionUrl→8083)
            // ALWAYS include STACK_MODE — even in conversation mode with no tenantSettings.
            // If settings is undefined, IngestionEngine defaults to "conversation" and uses
            // LOCAL_CONFIG defaults, which is correct — but loses any user-configured
            // LOCAL_MODEL_API_BASE / LOCAL_BASE_MODEL overrides stored in tenant settings.
            // Spreading tenantSettings (possibly {}) guarantees both STACK_MODE and all
            // model overrides are forwarded in every code path.
            const settingsWithStack: Record<string, unknown> = {
              ...(tenantSettings ?? {}),
              STACK_MODE: currentStackMode,
            };

            try {
              const records = await extractPage(
                file.content_b64,
                file.mime_type,
                file.filename,
                resolvedContext,
                mode as ProcessingMode,
                googleApiKey,
                settingsWithStack, // ← was: tenantSettings (STACK_MODE was computed but never passed)
              );
              send({
                type: "ingestion_progress",
                file: file.filename,
                step: "parsed",
                count: records.length,
              });
              // Warn when a file produces 0 records — helps users diagnose model/routing issues
              // without needing to dig through backend logs.
              if (records.length === 0) {
                const modeHint =
                  mode === "local"
                    ? `Local ${(settingsWithStack?.STACK_MODE as string) ?? "conversation"} mode — check that the correct AI model is running and restart the stack if needed.`
                    : "Cloud mode — check your Gemini API key is valid.";
                console.warn(
                  `[WS process_collection] 0 records from ${file.filename} — ${modeHint}`,
                );
                send({
                  type: "extraction_warning",
                  file: file.filename,
                  message: `⚠ No records extracted from "${file.filename}". ${modeHint}`,
                });
              }
              for (const r of records) {
                // Strip any FilePreprocessor suffix to store clean original filename:
                //   "Report.pdf (Page 3/10)"   → "Report.pdf"
                //   "Doc.docx (part 2/4)"      → "Doc.docx"
                //   "Data.xlsx — Sheet: Sales" → "Data.xlsx"
                r.source_filename = file.filename
                  .replace(/\s*\((?:Page|part|chunk)\s+\d+\/\d+\)\s*$/i, "")
                  .replace(/\s*—\s*Sheet:.*$/i, "")
                  .trim();
                allRecords.push(r);
                send({ type: "record", data: r });
              }
              // Rate-limit: 1s between Gemini calls in cloud mode (mirrors time.sleep(1))
              // Skip delay after the last page to not slow down finalization
              if (mode === "cloud" && i < expandedFiles.length - 1) {
                await sleep(1000);
              }
            } catch (e: unknown) {
              if (e instanceof RouterConnectionError) {
                // If we already have records from earlier pages, or this is not the
                // first page, warn about this file but continue — don't discard everything.
                // Only abort completely when the very first file fails (stack clearly not running).
                if (allRecords.length > 0 || i > 0) {
                  console.warn(
                    `[WS process_collection] Skipping ${file.filename} (model unavailable): ${e.message}`,
                  );
                  send({
                    type: "progress",
                    percent,
                    label: `⚠ Skipped: ${pageLabel} — model unavailable`,
                  });
                } else {
                  // First file, no records yet → stack is down → abort with clear message.
                  send({ type: "error", message: e.message });
                  abortIngestion = true;
                }
              } else {
                send({ type: "error", message: `${file.filename}: ${(e as Error).message}` });
              }
            }
          }

          // ── Embed & store in Weaviate ──────────────────────────────────────
          send({ type: "progress", percent: 92, label: "Embedding records…" });

          // WEAVIATE_URL has the full URL (e.g. "http://localhost:8080")
          const weaviateUrl =
            process.env.WEAVIATE_URL ||
            (process.env.WEAVIATE_HOST
              ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT || "8080"}`
              : "http://localhost:8080");
          let storedCount = 0;
          let embedderProvider = "local";
          // Resolve the embed model from tenant settings so the user's configured
          // LOCAL_EMBED_MODEL is used instead of the hardcoded singleton default.
          const localEmbedModelId = resolveEmbedModel("local", tenantSettings);
          let embedderModel = localEmbedModelId;

          // ── Helper: embed one batch via Gemini Embedding API (cloud mode) ──
          // Batching and progress belong to the embed stage, so this only owns the request.
          const embedBatchWithGemini = async (
            texts: string[],
            apiKey: string,
            modelId: string,
          ): Promise<number[][]> => {
            const { GoogleGenAI } = await import("@google/genai");
            const ai = new GoogleGenAI({ apiKey });
            const res = await ai.models.embedContent({
              model: modelId,
              contents: texts.map((t) => t || " "),
            });
            return (res.embeddings ?? []).map((e) => e.values ?? []);
          };

          if (allRecords.length > 0 && collection_name) {
            const typedRecords = allRecords as ExtractedRecord[];
            const texts = typedRecords.map((r) => r.content || " ");

            // 1. Ensure Weaviate class exists
            try {
              const schemaRes = await fetch(`${weaviateUrl}/v1/schema/${collection_name}`);
              if (!schemaRes.ok) {
                await fetch(`${weaviateUrl}/v1/schema`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    class: collection_name,
                    description: `Ingested collection: ${collection_name}`,
                    vectorizer: "none",
                    vectorIndexType: "hnsw",
                    properties: [
                      { name: "content", dataType: ["text"] },
                      { name: "category", dataType: ["text"] },
                      { name: "keywords", dataType: ["text[]"] },
                      { name: "primary_date", dataType: ["text"] },
                      { name: "primary_value", dataType: ["number"] },
                      { name: "status", dataType: ["text"] },
                      { name: "priority", dataType: ["text"] },
                      { name: "image_url", dataType: ["text"] },
                      { name: "chart_labels", dataType: ["text[]"] },
                      { name: "chart_values", dataType: ["number[]"] },
                      { name: "raw_details", dataType: ["text"] },
                      { name: "source_filename", dataType: ["text"] },
                      { name: "tenant_id", dataType: ["text"] },
                    ],
                  }),
                });
              }
            } catch (schemaErr) {
              console.warn(
                "[WS process_collection] Schema check/create failed:",
                (schemaErr as Error).message,
              );
            }

            // 2. Embed — the stage owns batching, progress and the zero-vector fallback;
            //    this handler only decides which vectorizer is available.
            const useGemini = mode === "cloud" && Boolean(googleApiKey);
            const embedModel = useGemini
              ? resolveEmbedModel("cloud", tenantSettings) || "gemini-embedding-001"
              : localEmbedModelId;
            // Dimensions for the zero-vector fallback:
            //   cloud: gemini-embedding-001 = 3072 dims
            //   local: look up from LOCAL_EMBED_MODELS catalog; default 384 (MiniLM)
            const localEmbedDim =
              LOCAL_EMBED_MODELS.find((m) => m.value === localEmbedModelId)?.dims ?? 384;

            send({
              type: "progress",
              percent: 93,
              label: useGemini ? "Generating cloud embeddings…" : "Generating local embeddings…",
            });
            plog("EMBED_START", {
              model: embedModel,
              provider: useGemini ? "gemini" : "local",
              records: texts.length,
            });
            const embedTs = Date.now();
            const embedding = await embedRecords(typedRecords, {
              // Cloud uses the Gemini Embedding API; local falls back to sentence-transformers,
              // via the tenant-configured LOCAL_EMBED_MODEL and the per-model cached instance
              // (default all-MiniLM-L6-v2 when no model is configured).
              embed: (batch) =>
                useGemini && googleApiKey
                  ? embedBatchWithGemini(batch, googleApiKey, embedModel)
                  : EmbeddingService.forModel(localEmbedModelId).embed(batch),
              provider: useGemini ? "gemini" : "local",
              model: embedModel,
              fallbackDimensions: mode === "cloud" ? 3072 : localEmbedDim,
              onProgress: (done, total) =>
                send({
                  type: "progress",
                  percent: 93 + Math.floor((done / total) * 3),
                  label: `Embedding ${done}/${total}…`,
                }),
            });
            if (embedding.error) {
              // Records are still worth storing: content search works without vectors.
              console.warn(
                "[WS process_collection] Embedding failed, using zero vectors:",
                embedding.error,
              );
              send({
                type: "progress",
                percent: 94,
                label: "Embedding unavailable — storing without vectors…",
              });
              plog("EMBED_WARN", { reason: embedding.error, fallback: "zero_vectors" }, "warn");
            } else {
              plog("EMBED_DONE", {
                model: embedding.model,
                provider: embedding.provider,
                vectors: embedding.vectors.length,
                dims: embedding.vectors[0]?.length,
                durationMs: Date.now() - embedTs,
              });
            }
            const vectors = embedding.vectors;
            embedderProvider = embedding.provider;
            embedderModel = embedding.model;

            // 3. Build Weaviate batch objects
            const batchObjects = typedRecords.map((r, i) => ({
              class: collection_name,
              properties: {
                content: r.content,
                category: r.category,
                keywords: r.keywords,
                primary_date: r.primary_date ?? "",
                primary_value: typeof r.primary_value === "number" ? r.primary_value : 0,
                status: r.status,
                priority: r.priority,
                image_url: r.image_url,
                chart_labels: r.chart_labels,
                chart_values: r.chart_values,
                raw_details: JSON.stringify(r.raw_details ?? {}),
                source_filename: r.source_filename ?? "",
                tenant_id: resolvedTenantId,
              },
              vector: vectors[i] ?? new Array(vectors[0]?.length || 384).fill(0),
            }));

            // 4. Upsert — the stage batches the objects and totals what Weaviate accepted.
            send({ type: "progress", percent: 96, label: "Storing in Weaviate…" });
            plog("WEAVIATE_INSERT_START", {
              class: collection_name,
              objects: batchObjects.length,
              weaviateUrl,
            });
            const inserted = await upsertObjects(batchObjects, {
              persist: (batch) => persistWeaviateBatch(weaviateUrl, collection_name, batch),
              onProgress: (done, total) =>
                send({
                  type: "progress",
                  percent: 96 + Math.floor((done / total) * 2),
                  label: `Storing ${done}/${total}…`,
                }),
            });
            storedCount = inserted.stored;
            plog("WEAVIATE_INSERT_DONE", {
              class: collection_name,
              stored: inserted.stored,
              attempted: inserted.attempted,
            });

            // 5. Register collection metadata — always attempt, even if insert partially failed
            send({ type: "progress", percent: 98, label: "Registering collection…" });
            // Build source_files list for FilesPage display
            const sourceFiles = [
              ...new Set(
                (allRecords as ExtractedRecord[]).map((r) => r.source_filename).filter(Boolean),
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
                  registryCollection.filter
                    .byProperty("weaviate_collection_name")
                    .equal(collection_name),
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
                const prevSourceFiles: string[] = Array.isArray(prevMeta.source_files)
                  ? (prevMeta.source_files as string[])
                  : [];
                const mergedSourceFiles = [...new Set([...prevSourceFiles, ...sourceFiles])];
                const mergedMeta = {
                  ...prevMeta,
                  source_files: mergedSourceFiles,
                  record_count: ((prevMeta.record_count as number) ?? 0) + storedCount,
                  updated_at: new Date().toISOString(),
                };
                await registryCollection.data.update({
                  id: existingCol.uuid,
                  properties: {
                    record_count: ((prevMeta.record_count as number) ?? 0) + storedCount,
                    metadata_json: JSON.stringify(mergedMeta),
                    updated_at: new Date().toISOString(),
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

          send({ type: "progress", percent: 100, label: "Finalizing…" });
          const duration = (Date.now() - startTs) / 1000;
          send({ type: "done", total: storedCount, duration_s: duration, collection_name, mode });
          plogSection("INGESTION PIPELINE COMPLETE");
          plog("PIPELINE_DONE", {
            collection: collection_name,
            totalRecords: storedCount,
            allExtracted: (allRecords as ExtractedRecord[]).length,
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
                  mode: mode as ProcessingMode,
                  settings: tenantSettings,
                  send: (msg: object) => {
                    // Progress from analysis goes to console only — WS may already be closed
                    const m = msg as Record<string, unknown>;
                    if (m.type !== "progress") {
                      logInfo(`[BG analysis] ${JSON.stringify(m).slice(0, 120)}`);
                    }
                  },
                });
                logInfo(
                  `[WS process_collection] Background LLM analysis complete for "${collection_name}"`,
                );
              } catch (bgErr) {
                console.warn(
                  `[WS process_collection] Background LLM analysis failed for "${collection_name}" (non-fatal):`,
                  (bgErr as Error).message,
                );
              }
            })();
          }
        } finally {
          setIngestionActive(false);
        }
        return;
      }

      // ── Collection analysis path: type === "start" with collection_name ──
      if (data?.type !== "start") return;

      const { collection_name, user_id: analysis_user_id } = data as {
        collection_name?: string;
        user_id?: string;
      };
      if (!collection_name) {
        send({ type: "error", message: wsMsg.collections.collectionNameRequired });
        return;
      }

      // Resolve tenant settings so the analysis uses user-configured models
      let analysisSettings: Record<string, unknown> | undefined;
      if (analysis_user_id) {
        try {
          const tenants = await weaviateService.getUserTenants(analysis_user_id);
          if (tenants.length > 0) {
            const configs = await weaviateService.getTenantConfigs(tenants[0].tenant_id);
            const defaultCfg =
              configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
            if (defaultCfg?.uuid) {
              const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
              analysisSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
            }
          }
        } catch (settingsErr) {
          console.warn(
            "[WS process_collection] Analysis settings lookup failed (non-fatal):",
            (settingsErr as Error).message,
          );
        }
      }

      try {
        const result = await analyseCollection({
          weaviateService,
          collectionName: collection_name,
          mode: (data?.mode as ProcessingMode) || "cloud",
          settings: analysisSettings,
          send,
        });

        send({
          type: "completed",
          collection_name,
          metadata: result,
        });
      } catch (err) {
        send({ type: "error", message: (err as Error).message });
      }
    },
    close() {
      // intentionally empty
    },
  });
}
