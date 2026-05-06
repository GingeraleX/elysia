/**
 * Pass 1 of extraction: one cheap model call on the first page to name the
 * document (company + year) before the page carries that context into every
 * extracted record. Cloud runs Gemini on the first image; local runs the vision
 * model, and skips files under 10 KB because they rarely have a header.
 * Both are non-fatal — a failure keeps the caller's context.
 */
import type { ProcessingMode } from "../../../../domain/inference/model-registry";
import {
  detectGlobalContext,
  detectLocalContext,
} from "../../../../application/ingestion/ingestion-engine";
import type { RawFilePayload } from "../../../../application/ingestion/file-preprocessor";
import { logInfo } from "../../../../shared/pipeline-logger";

export async function detectDocumentContext(opts: {
  files: readonly RawFilePayload[];
  mode: ProcessingMode;
  googleApiKey: string;
  tenantSettings?: Record<string, unknown>;
  context: string;
  send: (msg: object) => void;
}): Promise<string> {
  const { files, mode, googleApiKey, tenantSettings, context, send } = opts;

  let resolvedContext = context;
  // One lookup for the first page: indexing `files[i]` yields `T | undefined` under
  // noUncheckedIndexedAccess even though every branch below checks the length.
  const [firstFile] = files;
  const firstIsImage = firstFile !== undefined && firstFile.mime_type.startsWith("image/");

  if (mode === "cloud" && googleApiKey && firstFile && firstIsImage) {
    send({ type: "progress", percent: 3, label: "Detecting document context…" });
    try {
      const detected = await detectGlobalContext(
        firstFile.content_b64,
        firstFile.mime_type,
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
  const firstFileBytes = firstFile ? Math.round(firstFile.content_b64.length * 0.75) : 0;
  if (
    mode === "local" &&
    !resolvedContext &&
    firstFile &&
    firstIsImage &&
    firstFileBytes >= 10_240
  ) {
    send({ type: "progress", percent: 3, label: "Detecting document context (local)…" });
    try {
      const detected = await detectLocalContext(
        firstFile.content_b64,
        firstFile.mime_type,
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

  return resolvedContext;
}
