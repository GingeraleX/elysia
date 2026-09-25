import { getMaxOutputTokens, LOCAL_SLOTS } from "../../../domain/inference/model-registry";
import { plog, fmtBytes, logWarn, logError } from "../../../shared/pipeline-logger";
import {
  CHUNK_TIMEOUT_MS,
  EXTRACT_TIMEOUT_MS,
  postChat,
  transportErrorFor,
  unavailableError,
} from "./chat";
import { buildExtractionPrompt } from "../../../domain/ingestion/prompts";
import { extractPdfText } from "./pdf-text";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { errorMessage, parseCompletion, recordsFromBody } from "../../../domain/ingestion/response";
import type { StackRoute } from "./routing";
import { probeLocalEndpoint } from "./connection";

/**
 * The vision branch of the local extractor: images, and PDFs that reached it.
 *
 * In big_brain mode the 32B alias serves both text and vision, so the call goes
 * through the router; otherwise it goes to the OCR slot the vision alias is
 * loaded on. When that slot is down the image is described to the TEXT model
 * instead — lossy, but better than a silent zero.
 *
 * A PDF should never arrive here: FilePreprocessor extracts its text or rasterises
 * it. If one does, it is redirected to the text fallback rather than sent as
 * bytes to a vision server that only accepts image/*.
 *
 * A 503 raises like the text paths; every other HTTP failure still returns no
 * records.
 */
export interface VisionPathInput {
  payload: string;
  mimeType: string;
  filename: string;
  context: string;
  /** Base64 → bytes approximation, shared with the routing log. */
  inputByteHint: number;
  route: StackRoute;
  settings?: Record<string, unknown>;
}

export async function extractVision(input: VisionPathInput): Promise<ExtractedRecord[]> {
  const { payload, mimeType, filename, context, inputByteHint, route, settings } = input;
  const { stackMode, isBigBrain, textModel, visionModel, routerUrl, visionUrl } = route;
  const isPdf = mimeType === "application/pdf";

  if (isPdf) {
    // Redirect to text fallback — vision model can't process raw PDF bytes.
    logWarn(
      `[IngestionEngine][Local] PDF reached vision path (pdftoppm unavailable?) — using text fallback: ${filename}`,
    );
    return extractPdfText(payload, filename, context, textModel, settings);
  }

  // ── OCR slot health check — skip vision if the slot is down ───────────
  // ResourcePlanner may have unloaded the OCR slot to free VRAM.
  // Fall back to Flash text extraction (lossy but better than a silent failure).
  //
  // Only a router has slots to be down. A single-model server has none: it IS
  // the reader, and gating on a slot it never opened used to send every image
  // down the lossy text path.
  const health = await probeLocalEndpoint(settings);
  if (!isBigBrain && health.isRouter && health.slots.ocr === false) {
    logWarn(
      `[IngestionEngine][Local] OCR slot :${LOCAL_SLOTS.ocr} unreachable — falling back to text extraction for ${filename}`,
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
      logError(
        `[IngestionEngine][Local] Vision extraction HTTP ${outcome.status} from ${visionUrl}: ${outcome.text}`,
      );
      plog(
        "EXTRACT_ERROR",
        { file: filename, path: "vision", status: outcome.status, url: visionUrl },
        "error",
      );
      if (outcome.kind === "unavailable") {
        // The vision slot answered 503: the model is not loaded. Raise the way the
        // text paths do, so the run stops instead of reporting the file as done
        // with zero records (the defect this branch used to carry).
        throw unavailableError(outcome, stackMode);
      }
      return [];
    }
    const parsed = parseCompletion(outcome.body, filename);
    const { records, choice } = parsed;
    const finishReasonV = choice.finishReason;
    if (choice.usedReasoning) {
      logWarn(
        `[IngestionEngine][Local] Vision: content empty — checking reasoning_content (${filename})`,
      );
    }
    if (finishReasonV === "length") {
      logWarn(
        `[IngestionEngine][Local] Vision finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`,
      );
    }
    if (records.length === 0 && choice.text.trim()) {
      const preview = choice.text.slice(0, 200).replace(/\n/g, "\\n");
      logWarn(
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
      slotHint: isBigBrain ? `Big Brain (${LOCAL_SLOTS.brain})` : `OCR slot :${LOCAL_SLOTS.ocr}`,
      timeoutLead: "Vision model timed out",
      endpoint: route.endpoint,
      isRouter: health.isRouter,
    });
    if (transport) throw transport;
    logError(`[IngestionEngine][Local] Vision ${filename}: ${errorMessage(e)}`);
    return [];
  }
}
