import {
  getMaxOutputTokens,
  LOCAL_SLOTS,
  resolveLocalModel,
} from "../../../domain/inference/model-registry";
import { plog, logWarn, logError } from "../../../shared/pipeline-logger";
import { csvToText, probeLocalEndpoint, RouterConnectionError } from "./connection";
import {
  CHUNK_TIMEOUT_MS,
  EXTRACT_TIMEOUT_MS,
  postChat,
  transportErrorFor,
  unavailableError,
} from "./chat";
import {
  buildExtractionPrompt,
  buildSimpleExtractionPrompt,
} from "../../../domain/ingestion/prompts";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { errorMessage, parseCompletion } from "../../../domain/ingestion/response";
import type { StackRoute } from "./routing";
import { windowText } from "../../../domain/ingestion/window";

/**
 * The text branch of the local extractor: decoded documents, JSON and CSV.
 *
 * Everything here is about fitting a document into the model that is running:
 * skip what is too small to be data, refuse when the slot is dead, split what is
 * too long (more aggressively for a flash-sized model), and retry once on Brain
 * when a small model answers with nothing.
 *
 * The decisions that are easy to lose in a move:
 *   - under five decoded characters nothing is sent at all;
 *   - a dead Flash slot is survivable in conversation and ingestion-full, where
 *     Brain can take over; elsewhere it is fatal;
 *   - records under MICRO_RECORD_MIN_LENGTH are dropped in the CHUNKED pass only,
 *     and an empty chunked pass falls through to one full-document call;
 *   - the zero-record retry never targets the model that just failed.
 */
export interface TextPathInput {
  payload: string;
  mimeType: string;
  filename: string;
  context: string;
  /** Base64 → bytes approximation, shared with the routing log. */
  inputByteHint: number;
  route: StackRoute;
  settings?: Record<string, unknown>;
}

/**
 * Records shorter than this are fragments, not data. The chunked pass has always
 * kept records longer than 60 characters; every other path keeps what it gets.
 */
const MICRO_RECORD_MIN_LENGTH = 61;

export async function extractText(input: TextPathInput): Promise<ExtractedRecord[]> {
  const { payload, mimeType, filename, context, inputByteHint, route, settings } = input;
  const { stackMode, isBigBrain, routerUrl } = route;
  // The Flash-down fallback below re-points this at the Brain slot.
  let textModel = route.textModel;

  let textContent: string;
  try {
    textContent = Buffer.from(payload, "base64").toString("utf-8");
  } catch {
    // payload might already be plain text (backwards compat)
    textContent = payload;
  }

  // ── TXT/text debugging: log decoded content stats ─────────────────────
  plog("TXT_DECODE", {
    file: filename,
    mime: mimeType,
    decodedLen: textContent.length,
    decodedPreview: textContent.slice(0, 120).replace(/\n/g, "\\n"),
    isEmpty: textContent.trim().length === 0,
    stackMode,
    textModel,
  });

  // ── Guard: empty/tiny text → skip LLM call (prevents wasted tokens) ──
  if (textContent.trim().length < 5) {
    plog(
      "TXT_SKIP",
      { file: filename, reason: "content_too_short", len: textContent.trim().length },
      "warn",
    );
    logWarn(
      `[IngestionEngine][Local] Skipping ${filename}: decoded text is too short (${textContent.trim().length} chars)`,
    );
    return [];
  }

  // ── Endpoint health ────────────────────────────────────────────────────
  // The configured endpoint reports what it can serve. A multi-slot router
  // names its slots, and those are gated on; a single-model server has no
  // slots at all — being reachable IS the model being ready, and gating on a
  // slot it never opened used to abort the run before a single model call.
  const health = await probeLocalEndpoint(settings);
  plog("ENDPOINT_HEALTH", {
    endpoint: route.endpoint,
    reachable: health.reachable,
    isRouter: health.isRouter,
    slots: health.slots,
    stackMode,
  });

  // ── Brain mode: verify the brain slot before extraction ──────────────
  if (isBigBrain && health.isRouter && health.slots.brain === false) {
    throw new RouterConnectionError({
      detail: `Big Brain model is not ready on port ${LOCAL_SLOTS.brain} — wait for it to finish loading.`,
      stackMode,
      endpoint: route.endpoint,
      isRouter: health.isRouter,
    });
  }

  // ── Flash health check: verify the flash slot before text extraction ──
  // In conversation/flash/ingestion modes, text is routed to Flash (:8082).
  // If the slot is down, the router returns 503 after a long timeout.
  if (!isBigBrain && stackMode !== "ocr-solo" && health.isRouter && health.slots.flash === false) {
    // In conversation mode, Brain (:8081) may still be available — try it
    if (stackMode === "conversation" || stackMode === "ingestion-full") {
      if (health.slots.brain === true) {
        plog("FLASH_DOWN_BRAIN_FALLBACK", { file: filename, stackMode }, "warn");
        textModel = resolveLocalModel("complex", settings); // route to Brain
      } else {
        throw new RouterConnectionError({
          detail: `Flash model is not running on port ${LOCAL_SLOTS.flash} and Brain is also unavailable. Restart the stack.`,
          stackMode,
          endpoint: route.endpoint,
          isRouter: health.isRouter,
        });
      }
    } else {
      throw new RouterConnectionError({
        detail: `Flash model is not running on port ${LOCAL_SLOTS.flash}. Restart the stack or switch to a different mode.`,
        stackMode,
        endpoint: route.endpoint,
        isRouter: health.isRouter,
      });
    }
  }

  if (mimeType === "text/csv") {
    textContent = csvToText(textContent, filename);
  }

  // ── Chunking for long text files ─────────────────────────────────────────
  // Small models (0.8B–2B) can't reliably produce structured JSON from long text.
  // Splitting also protects big models: a 73 KB JSONL export in one call always hit
  // finish_reason=length, so most records were never emitted at all.
  // Window size scales with the model class — flash gets small windows, brain big ones.
  const isSmallModel = stackMode === "flash";
  const textWindow = {
    threshold: isSmallModel ? 4000 : 20_000, // chars — above this, split
    size: isSmallModel ? 3000 : 12_000, // chars per window (with overlap)
    overlap: isSmallModel ? 200 : 500, // overlap to preserve context
  };
  const windows = windowText(textContent, textWindow);

  if (windows.length > 1) {
    plog("TXT_CHUNKING", {
      file: filename,
      totalLen: textContent.length,
      chunkSize: textWindow.size,
      estimatedChunks: windows.length,
    });
    const allChunkRecords: ExtractedRecord[] = [];
    for (const [ci, window] of windows.entries()) {
      const chunkPayload = {
        model: textModel,
        messages: [
          {
            role: "system",
            content: isSmallModel
              ? buildSimpleExtractionPrompt(context)
              : buildExtractionPrompt(context),
          },
          {
            role: "user",
            content: `/no_think\nFile: ${filename} (chunk ${ci + 1}/${windows.length})\n\n${window}`,
          },
        ],
        temperature: 0.1,
        max_tokens: getMaxOutputTokens(textModel, "ingestion", 4096, window.length),
        chat_template_kwargs: { enable_thinking: false },
      };
      try {
        plog("EXTRACT_CHUNK", {
          file: filename,
          chunk: ci + 1,
          total: windows.length,
          model: textModel,
        });
        const chunkOutcome = await postChat({
          url: routerUrl,
          payload: chunkPayload,
          timeoutMs: CHUNK_TIMEOUT_MS,
          settings,
        });
        if (chunkOutcome.kind === "ok") {
          // Micro-records (word fragments from window edges or prompt echoes) are
          // dropped here only: the full-document paths keep whatever they get.
          const parsed = parseCompletion(chunkOutcome.body, filename, {
            minLength: MICRO_RECORD_MIN_LENGTH,
          });
          allChunkRecords.push(...parsed.records);
          plog("EXTRACT_CHUNK_DONE", {
            file: filename,
            chunk: ci + 1,
            records: parsed.records.length,
          });
        }
      } catch (chunkErr) {
        plog(
          "EXTRACT_CHUNK_ERROR",
          { file: filename, chunk: ci + 1, error: errorMessage(chunkErr) },
          "warn",
        );
      }
    }
    if (allChunkRecords.length > 0) {
      plog("TXT_CHUNKING_RESULT", {
        file: filename,
        totalRecords: allChunkRecords.length,
        chunks: windows.length,
      });
      return allChunkRecords;
    }
    // If chunking produced 0 records, fall through to full-text extraction below
    plog(
      "TXT_CHUNKING_FALLTHROUGH",
      { file: filename, reason: "0 records from all chunks — trying full text" },
      "warn",
    );
  }

  const requestPayload = {
    model: textModel,
    messages: [
      {
        role: "system",
        content: isSmallModel
          ? buildSimpleExtractionPrompt(context)
          : buildExtractionPrompt(context),
      },
      // /no_think is a soft hint for Qwen3 models to skip their thinking chain.
      // chat_template_kwargs below is the hard disable (works for Qwen3 + Gemma 4).
      {
        role: "user",
        content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}`,
      },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
    // For ALL local models: disable thinking at the request level.
    // Qwen3 + Gemma 4 both honour chat_template_kwargs.enable_thinking=false;
    // other models silently ignore unknown parameters.
    // This is critical: thinking tokens eat the max_tokens budget and leave
    // no room for JSON output, producing 0 records per file.
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    plog("EXTRACT_START", {
      file: filename,
      path: "text",
      model: textModel,
      url: routerUrl,
      maxTokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
    });
    const extractTextTs = Date.now();
    const outcome = await postChat({
      url: routerUrl,
      payload: requestPayload,
      timeoutMs: EXTRACT_TIMEOUT_MS,
      settings,
    });
    if (outcome.kind === "unavailable") {
      throw unavailableError(outcome, settings?.STACK_MODE as string);
    }
    if (outcome.kind === "http-error") {
      logError(`[IngestionEngine][Local] Text extraction HTTP ${outcome.status} from router`);
      plog("EXTRACT_ERROR", { file: filename, path: "text", status: outcome.status }, "error");
      return [];
    }
    const parsed = parseCompletion(outcome.body, filename);
    const { records, choice } = parsed;
    const finishReason = choice.finishReason;
    const strippedLength = parsed.strippedLength;
    if (choice.usedReasoning) {
      logWarn(
        `[IngestionEngine][Local] content empty — checking reasoning_content for JSON (${filename})`,
      );
    }
    if (finishReason === "length") {
      // The model hit max_tokens — either the output was truncated mid-JSON,
      // or the model spent all tokens on thinking and never produced JSON output.
      // stripThinkingBlocks handles unclosed <think> tags (strips to end-of-string),
      // but if ALL tokens were thinking the remaining content will be empty → 0 records.
      logWarn(
        `[IngestionEngine][Local] finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`,
      );
    }
    // Debug: log a prefix of the raw response when no JSON was found so we can diagnose
    // whether the model is outputting prose, thinking blocks, or nothing at all.
    if (records.length === 0 && choice.text.trim()) {
      const preview = choice.text.slice(0, 300).replace(/\n/g, "\\n");
      logWarn(
        `[IngestionEngine][Local] 0 records from ${filename}. finish_reason="${finishReason}" model="${textModel}" rawLen=${choice.rawContent.length} strippedLen=${strippedLength} preview="${preview}"`,
      );
      plog(
        "EXTRACT_ZERO_RECORDS",
        {
          file: filename,
          path: "text",
          model: textModel,
          finishReason,
          rawLen: choice.rawContent.length,
          strippedLen: strippedLength,
          preview: choice.text.slice(0, 200),
          prompt_tokens: choice.promptTokens,
          completion_tokens: choice.completionTokens,
        },
        "warn",
      );
    }

    // ── Conversation-mode fallback: try Brain slot when Flash produces 0 records ──
    // In conversation mode, Flash (0.8B–4B) is too small for complex extraction tasks.
    // If it returned 0 records, try the Brain slot (9B thinking model) as a fallback.
    // The thinking trap risk is accepted here — any records are better than zero.
    if (
      records.length === 0 &&
      (stackMode === "conversation" || stackMode === "ingestion-full") &&
      textModel !== resolveLocalModel("complex", settings) // don't retry the same model
    ) {
      const brainModel = resolveLocalModel("complex", settings);
      // Only a router has a second slot to fall back to; a single-model server
      // would answer the retry with the very same model.
      const brainHealthy = health.isRouter && health.slots.brain === true;
      if (brainHealthy) {
        plog(
          "EXTRACT_BRAIN_FALLBACK",
          {
            file: filename,
            flashModel: textModel,
            brainModel,
            reason: "Flash returned 0 records — retrying with Brain slot",
          },
          "warn",
        );

        const brainPayload = {
          ...requestPayload,
          model: brainModel,
          // Use simplified prompt for Brain fallback — the full prompt is too complex
          // for thinking models which waste tokens on reasoning before JSON output.
          messages: [
            { role: "system", content: buildSimpleExtractionPrompt(context) },
            {
              role: "user",
              content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}`,
            },
          ],
          // Keep enable_thinking: false — if the Brain model ignores it,
          // stripThinkingBlocks will still attempt to salvage the JSON.
        };
        try {
          const brainOutcome = await postChat({
            url: routerUrl,
            payload: brainPayload,
            timeoutMs: EXTRACT_TIMEOUT_MS,
            settings,
          });
          if (brainOutcome.kind === "ok") {
            const brain = parseCompletion(brainOutcome.body, filename);
            plog("EXTRACT_BRAIN_RESULT", {
              file: filename,
              model: brainModel,
              records: brain.records.length,
              finish: brain.choice.finishReason,
              rawLen: brain.choice.rawContent.length,
              strippedLen: brain.strippedLength,
            });
            if (brain.records.length > 0) {
              return brain.records;
            }
          }
        } catch (brainErr) {
          plog(
            "EXTRACT_BRAIN_FALLBACK_ERROR",
            {
              file: filename,
              error: errorMessage(brainErr),
            },
            "warn",
          );
        }
      }
    }

    plog("EXTRACT_DONE", {
      file: filename,
      path: "text",
      model: textModel,
      records: records.length,
      finish: finishReason,
      rawLen: choice.rawContent.length,
      strippedLen: strippedLength,
      durationMs: Date.now() - extractTextTs,
      prompt_tokens: choice.promptTokens,
      completion_tokens: choice.completionTokens,
    });
    return records;
  } catch (e: unknown) {
    const slotHint = isBigBrain
      ? `Big Brain (${LOCAL_SLOTS.brain})`
      : stackMode === "ingestion" || stackMode === "flash"
        ? `Flash slot :${LOCAL_SLOTS.flash}`
        : stackMode === "ocr-solo"
          ? `OCR slot :${LOCAL_SLOTS.ocr}`
          : `Brain slot :${LOCAL_SLOTS.brain}`;
    const transport = transportErrorFor(e, {
      url: routerUrl,
      stackMode,
      model: textModel,
      slotHint,
      endpoint: route.endpoint,
      isRouter: health.isRouter,
    });
    if (transport) throw transport;
    logError(`[IngestionEngine][Local] Text ${filename}: ${errorMessage(e)}`);
    return [];
  }
}

/**
 * The unrecognised-MIME branch: decode what we can and make one best-effort call.
 *
 * It shares the decoded-text transport with `extractText` but none of its policy,
 * and the differences are the reason it is a separate entry point rather than a
 * flag on the text path:
 *
 *   - no minimum-length guard — one character is still a document;
 *   - no slot health probe, so a dead Flash slot cannot re-point it at Brain;
 *   - exactly one call, with the plain "Document Content:" label rather than the
 *     PDF fallback's "extracted text" one;
 *   - a 503 still raises: an unreachable router is an operator problem, not an
 *     unreadable file.
 *
 * Pinned by tests/no-reqs/local-unknown-mime.test.ts, which was written and run
 * green before this function existed.
 */
export async function extractUnrecognised(input: TextPathInput): Promise<ExtractedRecord[]> {
  const { payload, filename, context, inputByteHint, route, settings } = input;
  const { textModel, routerUrl, stackMode } = route;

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
    // Disable thinking for every local model — the budget belongs to the JSON.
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
      throw unavailableError(outcome, stackMode);
    }
    if (outcome.kind === "http-error") {
      logError(`[IngestionEngine][Local] Fallback extraction HTTP ${outcome.status} from router`);
      return [];
    }
    const { records, choice, strippedLength } = parseCompletion(outcome.body, filename);
    if (choice.finishReason === "length") {
      logWarn(
        `[IngestionEngine][Local] Fallback finish_reason=length for ${filename} — response may be truncated`,
      );
    }
    if (records.length === 0 && choice.text.trim()) {
      const preview = choice.text.slice(0, 200).replace(/\n/g, "\\n");
      logWarn(
        `[IngestionEngine][Local] Fallback 0 records from ${filename}. finish_reason="${choice.finishReason}" rawLen=${choice.rawContent.length} strippedLen=${strippedLength} preview="${preview}"`,
      );
    }
    return records;
  } catch (e: unknown) {
    const transport = transportErrorFor(e, { url: routerUrl, stackMode, model: textModel });
    if (transport) throw transport;
    logError(`[IngestionEngine][Local] Fallback ${filename}: ${errorMessage(e)}`);
    return [];
  }
}
