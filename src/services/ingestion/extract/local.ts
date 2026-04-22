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
import { buildExtractionPrompt } from "./prompts";
import { errorMessage, parseCompletion, recordsFromBody } from "./response";
import { checkSlotHealth, getRouterUrl } from "./connection";
import {
  CHUNK_TIMEOUT_MS,
  EXTRACT_TIMEOUT_MS,
  postChat,
  transportErrorFor,
  unavailableError,
} from "./chat";
import { resolveStackRoute } from "./routing";

// ─── Settings-aware URL helpers ───────────────────────────────────────────────
// NEVER use LOCAL_ROUTER_BASE_URL / LOCAL_VISION_URL directly inside
// extractLocal or extractLocalPdfTextFallback — those constants hardcode
// "http://localhost:8090/..." which breaks in Docker where the inference host
// is host.docker.internal.  Always call getRouterUrl(settings) instead.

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
  if (isImage || isPdf) {
    if (isPdf) {
      // Redirect to text fallback — vision model can't process raw PDF bytes.
      console.warn(
        `[IngestionEngine][Local] PDF reached vision path (pdftoppm unavailable?) — using text fallback: ${filename}`,
      );
      return extractLocalPdfTextFallback(payload, filename, context, textModel, settings);
    }

    // ── OCR slot health check — skip vision if :8083 is down ──────────────
    // ResourcePlanner may have unloaded the OCR slot to free VRAM.
    // Fall back to Flash text extraction (lossy but better than a silent failure).
    if (!isBigBrain) {
      const ocrHealthy = await checkSlotHealth(8083, settings);
      if (!ocrHealthy) {
        console.warn(
          `[IngestionEngine][Local] OCR slot :8083 unreachable — falling back to text extraction for ${filename}`,
        );
        // Convert image to a text description request via the text model (flash/brain)
        const fallbackPayload = {
          model: textModel,
          messages: [
            { role: "system", content: buildExtractionPrompt(context) },
            {
              role: "user",
              content: `/no_think\nFile: ${filename}\n\n[Image content — OCR slot unavailable. Extract what you can from the filename and context.]`,
            },
          ],
          temperature: 0.1,
          max_tokens: getMaxOutputTokens(textModel, "ingestion", 8192, inputByteHint),
        };
        try {
          const fallbackOutcome = await postChat({
            url: routerUrl,
            payload: fallbackPayload,
            timeoutMs: CHUNK_TIMEOUT_MS,
            settings,
          });
          if (fallbackOutcome.kind === "ok") {
            return recordsFromBody(fallbackOutcome.body, filename);
          }
        } catch {
          // Both OCR and fallback failed — return empty
        }
        return [];
      }
    }

    const dataUri = `data:${mimeType};base64,${payload}`;
    const visionPayload = {
      model: visionModel,
      messages: [
        { role: "system", content: buildExtractionPrompt(context) },
        {
          role: "user",
          content: [
            // /no_think is the soft hint for Qwen3-VL and Qwen3.5 to skip the thinking chain.
            // chat_template_kwargs below is the hard disable — both are sent together.
            {
              type: "text",
              text: `/no_think\nFile: ${filename}\n\nExtract all structured records from this document image.`,
            },
            { type: "image_url", image_url: { url: dataUri } },
          ],
        },
      ],
      temperature: 0.1,
      max_tokens: getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint),
      // Disable thinking for ALL local vision models:
      //   Gemma 4         → prevents <|channel>thought...<channel|> blocks
      //   Qwen3-VL-Thinking (default OCR, vl-*b-think variants, vl-30b) → prevents <think>...</think>
      //   Qwen3-VL-Instruct and other non-thinking models → silently ignore this parameter
      // This mirrors the text path which unconditionally sends chat_template_kwargs.
      // Without this, thinking models exhaust max_tokens on <think> and leave 0 JSON output.
      chat_template_kwargs: { enable_thinking: false },
    };
    try {
      plog("EXTRACT_START", {
        file: filename,
        path: "vision",
        model: visionModel,
        url: visionUrl,
        inputBytes: fmtBytes(inputByteHint),
        maxTokens: getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint),
      });
      const extractVisionTs = Date.now();
      // Vision models need more time than text, hence the long timeout.
      const outcome = await postChat({
        url: visionUrl,
        payload: visionPayload,
        timeoutMs: EXTRACT_TIMEOUT_MS,
        settings,
      });
      if (outcome.kind !== "ok") {
        // CURRENT BEHAVIOUR, kept deliberately: a 503 here returns no records
        // instead of raising the way the text paths do. That asymmetry is a
        // defect with its own fix; changing it here would hide it inside a move.
        console.error(
          `[IngestionEngine][Local] Vision extraction HTTP ${outcome.status} from ${visionUrl}: ${outcome.text}`,
        );
        plog(
          "EXTRACT_ERROR",
          { file: filename, path: "vision", status: outcome.status, url: visionUrl },
          "error",
        );
        return [];
      }
      const parsed = parseCompletion(outcome.body, filename);
      const { records, choice } = parsed;
      const finishReasonV = choice.finishReason;
      if (choice.usedReasoning) {
        console.warn(
          `[IngestionEngine][Local] Vision: content empty — checking reasoning_content (${filename})`,
        );
      }
      if (finishReasonV === "length") {
        console.warn(
          `[IngestionEngine][Local] Vision finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`,
        );
      }
      if (records.length === 0 && choice.text.trim()) {
        const preview = choice.text.slice(0, 200).replace(/\n/g, "\\n");
        console.warn(
          `[IngestionEngine][Local] Vision 0 records from ${filename}. finish_reason="${finishReasonV}" model="${visionModel}" rawLen=${choice.rawContent.length} strippedLen=${parsed.strippedLength} preview="${preview}"`,
        );
        plog(
          "EXTRACT_WARN",
          {
            file: filename,
            path: "vision",
            finishReason: finishReasonV,
            rawLen: choice.rawContent.length,
            strippedLen: parsed.strippedLength,
            preview: choice.text.slice(0, 80),
          },
          "warn",
        );
      }
      plog("EXTRACT_DONE", {
        file: filename,
        path: "vision",
        model: visionModel,
        records: records.length,
        finish: finishReasonV,
        rawLen: choice.rawContent.length,
        strippedLen: parsed.strippedLength,
        durationMs: Date.now() - extractVisionTs,
        prompt_tokens: choice.promptTokens,
        completion_tokens: choice.completionTokens,
      });
      return records;
    } catch (e: unknown) {
      // Timeout on vision slot → treat as connection failure (abort with clear message)
      const transport = transportErrorFor(e, {
        url: visionUrl,
        stackMode,
        model: visionModel,
        slotHint: isBigBrain ? "Big Brain (8081)" : "OCR slot :8083",
        timeoutLead: "Vision model timed out",
      });
      if (transport) throw transport;
      console.error(`[IngestionEngine][Local] Vision ${filename}: ${errorMessage(e)}`);
      return [];
    }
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

/**
 * PDF text fallback — when the vision model is unavailable, extract text via
 * pdf-parse v2 (class-based API) and send the text to the text LLM.
 *
 * pdf-parse v2 API:
 *   new PDFParse({ data: Buffer, verbosity: 0 }) → instance
 *   instance.getText()  → TextResult { text, pages[], total }
 *   instance.destroy()  → cleanup
 *
 * Uses createRequire to load the CJS module directly, bypassing Bun's ESM
 * namespace wrapper (which leaves PDFParse as undefined via dynamic import).
 */
async function extractLocalPdfTextFallback(
  base64Payload: string,
  filename: string,
  context: string,
  model: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  const routerUrl = getRouterUrl(settings);
  const inputByteHint = Math.round(base64Payload.length * 0.75);
  let textContent = "";
  try {
    const pdfBuf = Buffer.from(base64Payload, "base64");

    // Load pdf-parse v2 via createRequire
    type PdfTextResult = { text?: string };
    type PdfParserInstance = {
      getText(opts?: { pageJoiner?: string }): Promise<PdfTextResult>;
      destroy(): Promise<void>;
    };
    type PdfParseConstructor = new (opts: {
      data: Buffer;
      verbosity?: number;
      disableFontFace?: boolean;
    }) => PdfParserInstance;
    let PDFParse: PdfParseConstructor | null = null;
    let VerbosityLevel: { ERRORS?: number } = { ERRORS: 0 };
    try {
      const { createRequire } = await import("module");
      const _require = createRequire(import.meta.url);
      const mod = _require("pdf-parse");
      PDFParse = mod?.PDFParse ?? null;
      VerbosityLevel = mod?.VerbosityLevel ?? { ERRORS: 0 };
    } catch {
      /* createRequire unavailable */
    }

    if (PDFParse) {
      const parser = new PDFParse({
        data: pdfBuf,
        verbosity: VerbosityLevel.ERRORS ?? 0,
        disableFontFace: true,
      });
      const result = await parser.getText({ pageJoiner: " " });
      await parser.destroy().catch(() => {});
      textContent = result.text?.trim() ?? "";
    }

    // Last resort for uncompressed PDFs: BT/ET operator extraction
    if (!textContent || textContent.length < 20) {
      const raw = pdfBuf.toString("latin1");
      const blocks: string[] = [];
      const btEtRegex = /BT\s([\s\S]*?)\sET/g;
      let match;
      while ((match = btEtRegex.exec(raw)) !== null) {
        const tjRegex = /\(([^)]*)\)/g;
        let tj;
        while ((tj = tjRegex.exec(match[1])) !== null) {
          const decoded = tj[1]
            .replace(/\\n/g, "\n")
            .replace(/\\r/g, "\r")
            .replace(/\\t/g, "\t")
            .replace(/\\\\/g, "\\")
            .replace(/\\([()])/g, "$1");
          if (decoded.trim()) blocks.push(decoded);
        }
      }
      textContent = blocks.join(" ").trim();
    }

    if (!textContent || textContent.length < 20) {
      console.warn("[IngestionEngine][Local] PDF text extraction yielded too little text");
      return [];
    }
  } catch (e: unknown) {
    console.error("[IngestionEngine][Local] PDF text fallback decode failed:", errorMessage(e));
    return [];
  }

  const requestPayload = {
    model,
    messages: [
      { role: "system", content: buildExtractionPrompt(context) },
      // /no_think disables thinking chain so all tokens go to JSON output.
      {
        role: "user",
        content: `/no_think\nFile: ${filename}\n\nDocument Content (extracted text):\n${textContent}`,
      },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(model, "ingestion", 16384, inputByteHint),
    // Gemma 4: disable thinking at the request level (prevents <|channel>thought...<channel|> blocks)
    // All local models: disable thinking so budget goes to JSON output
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
      console.error(`[IngestionEngine][Local] PDF text fallback HTTP ${outcome.status}`);
      return [];
    }
    return recordsFromBody(outcome.body, filename);
  } catch (e: unknown) {
    const transport = transportErrorFor(e, {
      url: routerUrl,
      stackMode: settings?.STACK_MODE as string,
      model,
    });
    if (transport) throw transport;
    console.error(`[IngestionEngine][Local] PDF text fallback ${filename}: ${errorMessage(e)}`);
    return [];
  }
}
