/**
 * The local extractor's dispatcher (Qwen 3 / Gemma 4 / DeepSeek-OCR via the local
 * router): resolve the route once, log the decision, hand the file to the branch
 * its MIME type selects.
 *
 * Everything else lives in a sibling module, one per decision:
 *
 *   mime.ts         which branch a MIME type selects
 *   routing.ts      stack mode, models and URLs, from the tenant's settings
 *   text-path.ts    decoded text: guards, slot health, chunking, the retry
 *   vision-path.ts  images, and the PDF redirect to the text fallback
 *   pdf-text.ts     the PDF text fallback itself
 *   chat.ts         the transport all three branches share
 *
 * Ports remote/features/importer.py (V6.0 FINAL GOLDEN): per-file MIME routing,
 * stack-mode-aware slot selection, the PDF-text fallback and the rate-limit delay.
 */

import { plog, fmtBytes } from "../../../shared/pipeline-logger";
import { isTextualMime, isVisualMime } from "./mime";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { resolveStackRoute } from "./routing";
import { extractText, extractUnrecognised } from "./text-path";
import { extractVision } from "./vision-path";

// ─── Settings-aware URL helpers ───────────────────────────────────────────────
// NEVER use LOCAL_ROUTER_BASE_URL / LOCAL_VISION_URL directly in the local
// extractor — those constants hardcode "http://localhost:8090/..." which breaks
// in Docker where the inference host is host.docker.internal. The URL always
// comes from resolveStackRoute(settings), which reads the tenant's own endpoint.

export async function extractLocal(
  payload: string,
  mimeType: string,
  filename: string,
  context: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  const route = resolveStackRoute(settings);
  const { stackMode, isBigBrain, visionModel, routerUrl, visionUrl } = route;
  const textModel = route.textModel;

  // Base64 → raw bytes approximation, so a tiny file does not buy a 16k budget.
  const inputByteHint = Math.round(payload.length * 0.75);

  if (isBigBrain) {
    plog("BRAIN_ROUTE", {
      file: filename,
      mime: mimeType,
      textModel,
      visionModel,
      mode: "big_brain",
      note: "All content routes through brain slot :8081 (Qwen3-VL-32B)",
    });
  }

  plog("EXTRACT_ROUTE", {
    file: filename,
    mime: mimeType,
    stackMode,
    textModel,
    visionModel,
    routerUrl,
    visionUrl: isBigBrain ? "(=routerUrl)" : visionUrl,
    inputBytes: fmtBytes(inputByteHint),
  });

  const input = { payload, mimeType, filename, context, inputByteHint, route, settings };

  if (isTextualMime(mimeType)) return extractText(input);
  if (isVisualMime(mimeType)) return extractVision(input);
  return extractUnrecognised(input);
}
