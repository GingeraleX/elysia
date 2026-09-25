/**
 * Page dispatch: one entry point that picks the cloud or local transport and
 * leaves the 800-line local extractor out of the import graph when only the
 * signature is needed.
 */
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import { resolveOcrModel } from "../../../domain/inference/model-registry";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { extractCloud } from "./cloud";
import { extractLocal } from "./local";
import { logError } from "../../../shared/pipeline-logger";

/**
 * Extract structured records from one document page / file.
 *
 * Amorphic MIME routing:
 *   image/png, image/jpeg  → Gemini Vision (cloud) or Qwen Vision (local)
 *   text/plain, text/markdown, text/csv → text prompt (no inlineData)
 *   application/json       → structured text prompt
 *   application/pdf, DOCX  → binary inlineData (Gemini reads natively)
 *
 * @param payload     base64 string (image/binary) OR plain text string
 * @param mimeType    MIME type of payload
 * @param filename    original filename (used for source attribution)
 * @param context     global context label (company name + year, or user input)
 * @param mode        "cloud" | "local"
 * @param googleApiKey required for cloud mode
 * @param settings    tenant settings for model resolution
 */
export async function extractPage(
  payload: string,
  mimeType: string,
  filename: string,
  context: string,
  mode: ProcessingMode,
  googleApiKey?: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  if (mode === "local") {
    // Local mode: route based on MIME type — text gets decoded, images go to vision model
    return extractLocal(payload, mimeType, filename, context, settings);
  }

  if (!googleApiKey) {
    logError("[IngestionEngine] GOOGLE_API_KEY required for cloud mode");
    return [];
  }

  const cloudModel = resolveOcrModel("cloud", settings);
  return extractCloud(payload, mimeType, filename, context, googleApiKey, cloudModel, settings);
}
