/**
 * Cloud extractor (Gemini 2.0 Flash via @google/genai).
 *
 * The only cloud-side transport: builds the prompt, sends the page and parses
 * the reply. Quota errors are re-thrown so the socket handler can abort the
 * whole ingestion instead of retrying a session-wide limit.
 */
import type { Part } from "@google/genai";
import { resolveCloudModel } from "../../../domain/inference/model-registry";
import { csvToText, loadGenAI } from "./connection";
import { parseExtractionJson, stripThinkingBlocks } from "../../../domain/ingestion/parsing";
import { buildExtractionPrompt } from "../../../domain/ingestion/prompts";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { logWarn, logError } from "../../../shared/pipeline-logger";

export async function extractCloud(
  imageBase64: string,
  mimeType: string,
  filename: string,
  context: string,
  googleApiKey: string,
  cloudModel?: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  const GoogleGenAI = await loadGenAI();
  if (!GoogleGenAI) {
    logWarn("[IngestionEngine] @google/genai not installed — cloud extraction unavailable");
    return [];
  }

  const modelId = cloudModel ?? resolveCloudModel("complex", settings);

  try {
    const ai = new GoogleGenAI({ apiKey: googleApiKey });
    const prompt = buildExtractionPrompt(context);

    // Text-based MIME types: send as text part, not inline data
    let parts: Part[];
    if (mimeType === "text/plain" || mimeType === "text/markdown" || mimeType === "text/csv") {
      let textContent: string;
      try {
        textContent = Buffer.from(imageBase64, "base64").toString("utf-8");
      } catch {
        textContent = imageBase64;
      }
      if (mimeType === "text/csv") {
        textContent = csvToText(textContent, filename);
      }
      parts = [{ text: prompt }, { text: `File: ${filename}\n\n${textContent}` }];
    } else if (mimeType === "application/json") {
      let jsonText: string;
      try {
        jsonText = Buffer.from(imageBase64, "base64").toString("utf-8");
      } catch {
        jsonText = imageBase64;
      }
      parts = [{ text: prompt }, { text: `File: ${filename}\n\nJSON Content:\n${jsonText}` }];
    } else {
      // Image or binary (image/png, image/jpeg, application/pdf, DOCX, etc.)
      parts = [{ text: prompt }, { inlineData: { data: imageBase64, mimeType } }];
    }

    const result = await ai.models.generateContent({
      model: modelId,
      contents: [{ role: "user", parts }],
    });

    const text: string = result.text ?? "";
    const records = parseExtractionJson(stripThinkingBlocks(text));
    records.forEach((r) => {
      r.source_filename = filename;
    });
    return records;
  } catch (e: unknown) {
    const msg = (e as Error).message ?? "";
    // 429 / quota errors are fatal for the entire session — every subsequent call will also
    // fail with the same quota violation. Re-throw so the WS handler can send a proper
    // error frame, abort the ingestion loop, and show the user a meaningful message.
    if (
      msg.includes("429") ||
      msg.toLowerCase().includes("quota") ||
      msg.toLowerCase().includes("rate limit") ||
      msg.toLowerCase().includes("too many requests")
    ) {
      throw e;
    }
    logError(`[IngestionEngine][Cloud] ${filename}: ${msg}`);
    return [];
  }
}
