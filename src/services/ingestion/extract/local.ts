/**
 * Local extractor (Qwen 3 / Gemma 4 / DeepSeek-OCR via the local router).
 *
 * Ports remote/features/importer.py (V6.0 FINAL GOLDEN): per-file MIME routing,
 * stack-mode-aware slot selection, PDF-text fallback and the rate-limit delay.
 * The prompt text, the JSON parser and the transport helpers live in sibling
 * modules, so this file is only the local extraction flow.
 */

import { getMaxOutputTokens } from "../../model-registry";
import { plog, fmtBytes } from "../../pipeline-logger";
import type { ExtractedRecord } from "./record";
import { extractText } from "./text-path";
import { extractVision } from "./vision-path";
import { buildExtractionPrompt } from "./prompts";
import { errorMessage, parseCompletion } from "./response";
import { EXTRACT_TIMEOUT_MS, postChat, transportErrorFor, unavailableError } from "./chat";
import { resolveStackRoute } from "./routing";

// ─── Settings-aware URL helpers ───────────────────────────────────────────────
// NEVER use LOCAL_ROUTER_BASE_URL / LOCAL_VISION_URL directly in the local
// extractor — those constants hardcode "http://localhost:8090/..." which breaks
// in Docker where the inference host is host.docker.internal. Resolve them
// through resolveStackRoute(settings) / getRouterUrl(settings) instead.

// ─────────────────────────────────────────────────
// LOCAL ENGINE  (Qwen 3 4B via temp_router)
// ─────────────────────────────────────────────────

export async function extractLocal(
  payload: string,
  mimeType: string,
  filename: string,
  context: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  // ── Stack mode, models and URLs ────────────────────────────────────────
  // The Flash-down fallback further on re-points text extraction at the Brain
  // slot, so textModel stays mutable here.
  const route = resolveStackRoute(settings);
  const { stackMode, isBigBrain, visionModel, routerUrl, visionUrl } = route;
  const textModel = route.textModel;

  // ── Input size hint for dynamic max_tokens scaling ─────────────────────
  // Avoids spending 3 minutes exhausting 16K token budgets on tiny files.
  const inputByteHint = Math.round(payload.length * 0.75); // base64 → raw bytes approximation

  // ── Brain mode routing summary ─────────────────────────────────────────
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

  // Log the routing decision so it's easy to see which model/slot is being used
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

  // ── MIME-aware routing (mirrors extractCloud) ──────────────────────────
  // The payload is always base64 from the frontend. We must decode text-based
  // formats and route images/PDFs to the vision model.

  // Every text-ish MIME must land in the text branch. JSON Lines ships as
  // application/x-ndjson (or application/jsonl) and used to match nothing here —
  // the file was silently dropped after preprocessing and produced 0 records.
  const isText =
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/jsonl" ||
    mimeType === "application/json-lines";
  const isJson =
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/jsonl" ||
    mimeType === "application/json-lines";
  const isImage = mimeType.startsWith("image/");
  const isPdf = mimeType === "application/pdf";

  // ── Text / JSON / CSV → decode base64, send as text to brain LLM ──────
  if (isText || isJson) {
    return extractText({ payload, mimeType, filename, context, inputByteHint, route, settings });
  }

  // ── Image → send to local vision model (OCR slot :8083) ───────────────
  // In big_brain mode: routes to routerUrl (8090→8081 Qwen3-VL-32B) which handles vision.
  // In standard modes: routes directly to visionUrl (8083 — Qwen3-VL OCR slot).
  //
  // PDFs are NOT sent here in local mode.  FilePreprocessor converts text-layer PDFs to
  // text/plain (handled above) and image-only PDFs to image/jpeg via pdftoppm.
  // If a PDF somehow reaches this point (pdftoppm unavailable + no text layer),
  // we redirect to the text fallback instead of sending unusable PDF bytes to llama-server
  // (llama-server vision only accepts image/* MIME types, not application/pdf).
  // ── Image → send to local vision model (OCR slot :8083) ───────────────
  // In big_brain mode: routes to routerUrl (8090→8081 Qwen3-VL-32B) which handles vision.
  // In standard modes: routes directly to visionUrl (8083 — Qwen3-VL OCR slot).
  //
  // PDFs are redirected to the text fallback inside the vision path: llama-server
  // vision only accepts image/* MIME types, not application/pdf.
  if (isImage || isPdf) {
    return extractVision({
      payload,
      mimeType,
      filename,
      context,
      inputByteHint,
      route,
      settings,
    });
  }

  // ── Raw application/pdf guard ─────────────────────────────────────────
  // Raw PDF bytes should NEVER reach this point. FilePreprocessor must extract
  // text (pdf-parse) or convert to images (pdftoppm) before calling extractLocal.
  // If we're here it means: no text layer AND OCR was unavailable.
  // Decoding PDF bytes as UTF-8 produces garbage → model returns [] → silent fail.
  // Bail out with a clear log instead of wasting a full LLM call on binary garbage.
  if (mimeType === "application/pdf") {
    console.error(
      `[IngestionEngine] Raw application/pdf received for "${filename}" — ` +
        `no text layer and OCR slot :8083 not running. ` +
        `Start the stack in Ingest mode (Flash + OCR) to process this file. Skipping.`,
    );
    return [];
  }

  // ── Unknown MIME → decode as text, send to brain LLM (best-effort) ────
  let textContent: string;
  try {
    textContent = Buffer.from(payload, "base64").toString("utf-8");
  } catch {
    textContent = payload;
  }

  const requestPayload = {
    model: textModel,
    messages: [
      { role: "system", content: buildExtractionPrompt(context) },
      {
        role: "user",
        content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}`,
      },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
    // Disable thinking for all local models — see text path above for explanation
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    const outcome = await postChat({
      url: routerUrl,
      payload: requestPayload,
      timeoutMs: EXTRACT_TIMEOUT_MS,
      settings,
    });
    if (outcome.kind === "unavailable") {
      throw unavailableError(outcome, routerUrl, settings?.STACK_MODE as string);
    }
    if (outcome.kind === "http-error") {
      console.error(
        `[IngestionEngine][Local] Fallback extraction HTTP ${outcome.status} from router`,
      );
      return [];
    }
    const parsed = parseCompletion(outcome.body, filename);
    const { records, choice } = parsed;
    if (choice.finishReason === "length") {
      console.warn(
        `[IngestionEngine][Local] Fallback finish_reason=length for ${filename} — response may be truncated`,
      );
    }
    if (records.length === 0 && choice.text.trim()) {
      const preview = choice.text.slice(0, 200).replace(/\n/g, "\\n");
      console.warn(
        `[IngestionEngine][Local] Fallback 0 records from ${filename}. finish_reason="${choice.finishReason}" rawLen=${choice.rawContent.length} strippedLen=${parsed.strippedLength} preview="${preview}"`,
      );
    }
    return records;
  } catch (e: unknown) {
    const transport = transportErrorFor(e, { url: routerUrl, stackMode, model: textModel });
    if (transport) throw transport;
    console.error(`[IngestionEngine][Local] Fallback ${filename}: ${errorMessage(e)}`);
    return [];
  }
}
