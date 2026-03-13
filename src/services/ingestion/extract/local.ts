/**
 * Local extractor (Qwen 3 / Gemma 4 / DeepSeek-OCR via the local router).
 *
 * Ports remote/features/importer.py (V6.0 FINAL GOLDEN): per-file MIME routing,
 * stack-mode-aware slot selection, PDF-text fallback and the rate-limit delay.
 * The prompt text, the JSON parser and the transport helpers live in sibling
 * modules, so this file is only the local extraction flow.
 */

import { resolveLocalModel, getMaxOutputTokens } from "../../model-registry";
import { plog, fmtBytes } from "../../pipeline-logger";
import { parseExtractionJson, stripThinkingBlocks } from "./parsing";
import type { ExtractedRecord } from "./record";
import { buildExtractionPrompt, buildSimpleExtractionPrompt } from "./prompts";
import {
  checkSlotHealth,
  csvToText,
  getRouterUrl,
  getVisionUrl,
  isRouterDown,
  localAuthHeaders,
  RouterConnectionError,
} from "./connection";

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
  settings?: Record<string, unknown>
): Promise<ExtractedRecord[]> {
  // ── Stack mode ─────────────────────────────────────────────────────────
  const stackMode = (settings?.STACK_MODE as string) || "conversation";
  const isBigBrain = stackMode === "big_brain";
  const BIG_BRAIN_MODEL = "gemini-big-brain";

  // ── Input size hint for dynamic max_tokens scaling ─────────────────────
  // Avoids spending 3 minutes exhausting 16K token budgets on tiny files.
  const inputByteHint = Math.round(payload.length * 0.75); // base64 → raw bytes approximation

  // ── Text model: route to the slot that IS running for this stack mode ──────
  //
  // Stack mode → running ports:
  //   conversation    : Brain(8081) + Flash(8082)   — no OCR
  //   flash           : Flash(8082) only
  //   ingestion       : Flash(8082) + OCR(8083)     — NO Brain(8081)
  //   ingestion-full  : Brain(8081) + Flash(8082) + OCR(8083)
  //   ocr-solo        : OCR(8083) only              — no Flash, no Brain
  //   big_brain       : Qwen3-VL-32B on 8081        — handles vision + text
  //
  // Text always goes through the router (8090) which picks the port by model alias.
  //
  // CRITICAL FIX: In ingestion mode, the Flash slot is often a tiny model (0.8B)
  // used for routing/summaries — NOT suitable for structured JSON extraction from
  // complex documents. If an OCR VL model is running on :8083, use it for text
  // extraction too — VL models handle text-only requests and produce far better JSON.
  let textModel: string;
  if (isBigBrain) {
    textModel = BIG_BRAIN_MODEL;                        // gemini-big-brain → :8081
  } else if (stackMode === "ocr-solo") {
    // Only :8083 (VL model) is running — VL models handle text-only requests too.
    textModel = (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision"; // → :8083
  } else if (stackMode === "ingestion") {
    // Ingestion mode: Flash(:8082) + OCR-VL(:8083), no Brain(:8081).
    //
    // CRITICAL: Do NOT route text extraction to the VL model.
    // VL-Thinking models (e.g. Qwen3-VL-8B-Thinking) wrap output in
    // <think>...</think>, exhausting max_tokens before producing JSON.
    // Flash (even 0.8B) reliably produces structured JSON with /no_think.
    // VL is used ONLY for images (the vision path below handles that).
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  } else if (stackMode === "flash") {
    // Flash-only mode — only :8082 is running
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  } else {
    // conversation, ingestion-full, or unknown.
    //
    // IMPORTANT — thinking-model trap:
    // In conversation mode, the complex model (Brain slot / Qwen3.5-9B) is a thinking
    // model. Even with `/no_think` prefix and `chat_template_kwargs.enable_thinking=false`
    // it may still emit <think>...</think> blocks (soft hints only work if the running
    // llama-server honours chat_template_kwargs — older versions silently ignore it).
    // When thinking fills all 8192 output tokens, stripThinkingBlocks strips everything
    // → 0 records, long wait, silent failure.
    //
    // FIX: In conversation mode (Flash+Brain both running), route to Flash (:8082).
    // Flash models (Qwen3.5-0.8B to 4B) are non-thinking instruct models — they produce
    // clean JSON reliably with /no_think. Quality is lower but output is non-zero.
    // In ingestion-full mode, Brain is available and thinking is still attempted via the
    // complex model; use the base model there too for the same reason.
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  }

  // Vision path (direct → OCR slot 8083): use configured OCR VL model.
  // Default = gemini-1.5-pro-vision (Qwen3-VL-8B-Thinking alias on :8083).
  const visionModel = isBigBrain
    ? BIG_BRAIN_MODEL
    : ((settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision");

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


  // ── Resolve URLs once from tenant settings (Docker-safe) ──────────────
  const routerUrl = getRouterUrl(settings);
  const visionUrl = isBigBrain ? routerUrl : getVisionUrl(settings, visionModel);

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
      plog("TXT_SKIP", { file: filename, reason: "content_too_short", len: textContent.trim().length }, "warn");
      console.warn(`[IngestionEngine][Local] Skipping ${filename}: decoded text is too short (${textContent.trim().length} chars)`);
      return [];
    }

    // ── Brain mode: verify brain slot health before extraction ─────────
    if (isBigBrain) {
      const brainHealthy = await checkSlotHealth(8081, settings);
      plog("BRAIN_SLOT_HEALTH", { port: 8081, healthy: brainHealthy, stackMode });
      if (!brainHealthy) {
        throw new RouterConnectionError(routerUrl, "Big Brain model is not ready on port 8081 — wait for it to finish loading.", stackMode);
      }
    }

    // ── Flash health check: verify Flash slot before text extraction ─────
    // In conversation/flash/ingestion modes, text is routed to Flash (:8082).
    // If the slot is down, the router returns 503 after a long timeout.
    if (!isBigBrain && stackMode !== "ocr-solo") {
      const flashHealthy = await checkSlotHealth(8082, settings);
      plog("FLASH_SLOT_HEALTH", { port: 8082, healthy: flashHealthy, stackMode });
      if (!flashHealthy) {
        // In conversation mode, Brain (:8081) may still be available — try it
        if (stackMode === "conversation" || stackMode === "ingestion-full") {
          const brainOk = await checkSlotHealth(8081, settings);
          if (brainOk) {
            plog("FLASH_DOWN_BRAIN_FALLBACK", { file: filename, stackMode }, "warn");
            textModel = resolveLocalModel("complex", settings); // route to Brain
          } else {
            throw new RouterConnectionError(routerUrl, "Flash model is not running on port 8082 and Brain is also unavailable. Restart the stack.", stackMode);
          }
        } else {
          throw new RouterConnectionError(routerUrl, "Flash model is not running on port 8082. Restart the stack or switch to a different mode.", stackMode);
        }
      }
    }

    if (mimeType === "text/csv") {
      textContent = csvToText(textContent, filename);
    }

    // ── Chunking for long text files ─────────────────────────────────────────
    // Small models (0.8B–2B) can't reliably produce structured JSON from long text.
    // Splitting also protects big models: a 73 KB JSONL export in one call always hit
    // finish_reason=length, so most records were never emitted at all.
    // Chunk size scales with the model class — flash gets small chunks, brain gets big ones.
    const isSmallModel = stackMode === "flash";
    const CHUNK_THRESHOLD = isSmallModel ? 4000 : 20_000; // chars — above this, chunk
    const CHUNK_SIZE = isSmallModel ? 3000 : 12_000;      // chars per chunk (with overlap)
    const CHUNK_OVERLAP = isSmallModel ? 200 : 500;       // overlap to preserve context

    if (textContent.length > CHUNK_THRESHOLD) {
      plog("TXT_CHUNKING", {
        file: filename, totalLen: textContent.length,
        chunkSize: CHUNK_SIZE, estimatedChunks: Math.ceil(textContent.length / (CHUNK_SIZE - CHUNK_OVERLAP)),
      });
      const chunks: string[] = [];
      for (let offset = 0; offset < textContent.length; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
        let end = Math.min(offset + CHUNK_SIZE, textContent.length);
        // Walk back to nearest whitespace to avoid cutting mid-word
        if (end < textContent.length) {
          const boundary = textContent.lastIndexOf(" ", end);
          if (boundary > offset + Math.floor(CHUNK_SIZE * 0.8)) end = boundary + 1;
        }
        chunks.push(textContent.slice(offset, end));
      }
      const allChunkRecords: ExtractedRecord[] = [];
      for (let ci = 0; ci < chunks.length; ci++) {
        const chunkPayload = {
          model: textModel,
          messages: [
            { role: "system", content: isSmallModel ? buildSimpleExtractionPrompt(context) : buildExtractionPrompt(context) },
            { role: "user", content: `/no_think\nFile: ${filename} (chunk ${ci + 1}/${chunks.length})\n\n${chunks[ci]}` },
          ],
          temperature: 0.1,
          max_tokens: getMaxOutputTokens(textModel, "ingestion", 4096, chunks[ci].length),
          chat_template_kwargs: { enable_thinking: false },
        };
        try {
          plog("EXTRACT_CHUNK", { file: filename, chunk: ci + 1, total: chunks.length, model: textModel });
          const chunkRes = await fetch(routerUrl, {
            method: "POST",
            headers: localAuthHeaders(settings),
            body: JSON.stringify(chunkPayload),
            signal: AbortSignal.timeout(60_000),
          });
          if (chunkRes.ok) {
            const chunkData = await chunkRes.json();
            const raw: string = chunkData?.choices?.[0]?.message?.content ?? "";
            const stripped = stripThinkingBlocks(raw);
            const recs = parseExtractionJson(stripped);
            // Drop micro-records (word fragments from chunk boundaries or template echoes)
            const validRecs = recs.filter((r) => r.content.length > 60);
            validRecs.forEach((r) => { r.source_filename = filename; });
            allChunkRecords.push(...validRecs);
            plog("EXTRACT_CHUNK_DONE", { file: filename, chunk: ci + 1, records: validRecs.length, dropped: recs.length - validRecs.length });
          }
        } catch (chunkErr) {
          plog("EXTRACT_CHUNK_ERROR", { file: filename, chunk: ci + 1, error: (chunkErr as Error).message }, "warn");
        }
      }
      if (allChunkRecords.length > 0) {
        plog("TXT_CHUNKING_RESULT", { file: filename, totalRecords: allChunkRecords.length, chunks: chunks.length });
        return allChunkRecords;
      }
      // If chunking produced 0 records, fall through to full-text extraction below
      plog("TXT_CHUNKING_FALLTHROUGH", { file: filename, reason: "0 records from all chunks — trying full text" }, "warn");
    }

    const requestPayload = {
      model: textModel,
      messages: [
        { role: "system", content: isSmallModel ? buildSimpleExtractionPrompt(context) : buildExtractionPrompt(context) },
        // /no_think is a soft hint for Qwen3 models to skip their thinking chain.
        // chat_template_kwargs below is the hard disable (works for Qwen3 + Gemma 4).
        { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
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
      plog("EXTRACT_START", { file: filename, path: "text", model: textModel, url: routerUrl, maxTokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint) });
      const extractTextTs = Date.now();
      const res = await fetch(routerUrl, {
        method: "POST",
        headers: localAuthHeaders(settings),
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(180_000),
      });
      if (res.status === 503) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
      }
      if (!res.ok) {
        console.error(`[IngestionEngine][Local] Text extraction HTTP ${res.status} from router`);
        plog("EXTRACT_ERROR", { file: filename, path: "text", status: res.status }, "error");
        return [];
      }
      const data = await res.json();
      // Primary: message.content  (answer after </think>)
      // Fallback: reasoning_content in case content is empty (model hit token limit mid-think)
      const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
      const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
      const finishReason: string = data?.choices?.[0]?.finish_reason ?? "";
      const tokenUsage = data?.usage ?? {};
      if (!rawContent.trim() && reasoning.trim()) {
        console.warn(`[IngestionEngine][Local] content empty — checking reasoning_content for JSON (${filename})`);
      }
      if (finishReason === "length") {
        // The model hit max_tokens — either the output was truncated mid-JSON,
        // or the model spent all tokens on thinking and never produced JSON output.
        // stripThinkingBlocks handles unclosed <think> tags (strips to end-of-string),
        // but if ALL tokens were thinking the remaining content will be empty → 0 records.
        console.warn(`[IngestionEngine][Local] finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`);
      }
      const content = rawContent.trim() ? rawContent : reasoning;
      // Debug: log a prefix of the raw response when no JSON was found so we can diagnose
      // whether the model is outputting prose, thinking blocks, or nothing at all.
      const stripped = stripThinkingBlocks(content);
      const records = parseExtractionJson(stripped);
      if (records.length === 0 && content.trim()) {
        const preview = content.slice(0, 300).replace(/\n/g, "\\n");
        console.warn(`[IngestionEngine][Local] 0 records from ${filename}. finish_reason="${finishReason}" model="${textModel}" rawLen=${rawContent.length} strippedLen=${stripped.length} preview="${preview}"`);
        plog("EXTRACT_ZERO_RECORDS", {
          file: filename, path: "text", model: textModel, finishReason,
          rawLen: rawContent.length, strippedLen: stripped.length,
          preview: content.slice(0, 200),
          prompt_tokens: tokenUsage?.prompt_tokens,
          completion_tokens: tokenUsage?.completion_tokens,
        }, "warn");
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
        const brainHealthy = await checkSlotHealth(8081, settings);
        if (brainHealthy) {
          plog("EXTRACT_BRAIN_FALLBACK", {
            file: filename, flashModel: textModel, brainModel,
            reason: "Flash returned 0 records — retrying with Brain slot",
          }, "warn");

          const brainPayload = {
            ...requestPayload,
            model: brainModel,
            // Use simplified prompt for Brain fallback — the full prompt is too complex
            // for thinking models which waste tokens on reasoning before JSON output.
            messages: [
              { role: "system", content: buildSimpleExtractionPrompt(context) },
              { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
            ],
            // Keep enable_thinking: false — if the Brain model ignores it,
            // stripThinkingBlocks will still attempt to salvage the JSON.
          };
          try {
            const brainRes = await fetch(routerUrl, {
              method: "POST",
              headers: localAuthHeaders(settings),
              body: JSON.stringify(brainPayload),
              signal: AbortSignal.timeout(180_000),
            });
            if (brainRes.ok) {
              const brainData = await brainRes.json();
              const brainRaw: string = brainData?.choices?.[0]?.message?.content ?? "";
              const brainReasoning: string = brainData?.choices?.[0]?.message?.reasoning_content ?? "";
              const brainFinish: string = brainData?.choices?.[0]?.finish_reason ?? "";
              const brainContent = brainRaw.trim() ? brainRaw : brainReasoning;
              const brainStripped = stripThinkingBlocks(brainContent);
              const brainRecords = parseExtractionJson(brainStripped);
              plog("EXTRACT_BRAIN_RESULT", {
                file: filename, model: brainModel, records: brainRecords.length,
                finish: brainFinish, rawLen: brainRaw.length, strippedLen: brainStripped.length,
              });
              if (brainRecords.length > 0) {
                brainRecords.forEach((r) => { r.source_filename = filename; });
                return brainRecords;
              }
            }
          } catch (brainErr) {
            plog("EXTRACT_BRAIN_FALLBACK_ERROR", {
              file: filename, error: (brainErr as Error).message,
            }, "warn");
          }
        }
      }

      plog("EXTRACT_DONE", {
        file: filename,
        path: "text",
        model: textModel,
        records: records.length,
        finish: finishReason,
        rawLen: rawContent.length,
        strippedLen: stripped.length,
        durationMs: Date.now() - extractTextTs,
        prompt_tokens: tokenUsage?.prompt_tokens,
        completion_tokens: tokenUsage?.completion_tokens,
      });
      records.forEach((r) => { r.source_filename = filename; });
      return records;
    } catch (e: unknown) {
      if (e instanceof RouterConnectionError) throw e;
      if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, stackMode);
      const errName = (e as Error)?.name ?? "";
      const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
      if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
        const slotHint = isBigBrain ? "Big Brain (8081)"
          : (stackMode === "ingestion" || stackMode === "flash") ? "Flash slot :8082"
          : stackMode === "ocr-solo" ? "OCR slot :8083"
          : "Brain slot :8081";
        throw new RouterConnectionError(
          routerUrl,
          `Inference timed out — is model "${textModel}" running on ${slotHint}? Check GPU Stack Status in Settings.`,
          stackMode
        );
      }
      console.error(`[IngestionEngine][Local] Text ${filename}: ${(e as Error).message}`);
      return [];
    }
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
      console.warn(`[IngestionEngine][Local] PDF reached vision path (pdftoppm unavailable?) — using text fallback: ${filename}`);
      return extractLocalPdfTextFallback(payload, filename, context, textModel, settings);
    }

    // ── OCR slot health check — skip vision if :8083 is down ──────────────
    // ResourcePlanner may have unloaded the OCR slot to free VRAM.
    // Fall back to Flash text extraction (lossy but better than a silent failure).
    if (!isBigBrain) {
      const ocrHealthy = await checkSlotHealth(8083, settings);
      if (!ocrHealthy) {
        console.warn(`[IngestionEngine][Local] OCR slot :8083 unreachable — falling back to text extraction for ${filename}`);
        // Convert image to a text description request via the text model (flash/brain)
        const fallbackPayload = {
          model: textModel,
          messages: [
            { role: "system", content: buildExtractionPrompt(context) },
            { role: "user", content: `/no_think\nFile: ${filename}\n\n[Image content — OCR slot unavailable. Extract what you can from the filename and context.]` },
          ],
          temperature: 0.1,
          max_tokens: getMaxOutputTokens(textModel, "ingestion", 8192, inputByteHint),
        };
        try {
          const fallbackRes = await fetch(routerUrl, {
            method: "POST",
            headers: localAuthHeaders(settings),
            body: JSON.stringify(fallbackPayload),
            signal: AbortSignal.timeout(60_000),
          });
          if (fallbackRes.ok) {
            const fallbackData = await fallbackRes.json() as Record<string, unknown>;
            const text = ((fallbackData as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content ?? "") as string;
            return parseExtractionJson(stripThinkingBlocks(text));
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
            { type: "text", text: `/no_think\nFile: ${filename}\n\nExtract all structured records from this document image.` },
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
    };    try {
      plog("EXTRACT_START", { file: filename, path: "vision", model: visionModel, url: visionUrl, inputBytes: fmtBytes(inputByteHint), maxTokens: getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint) });
      const extractVisionTs = Date.now();
      const res = await fetch(visionUrl, {
        method: "POST",
        headers: localAuthHeaders(settings),
        body: JSON.stringify(visionPayload),
        signal: AbortSignal.timeout(180_000), // vision models need more time
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        console.error(`[IngestionEngine][Local] Vision extraction HTTP ${res.status} from ${visionUrl}: ${errBody}`);
        plog("EXTRACT_ERROR", { file: filename, path: "vision", status: res.status, url: visionUrl }, "error");
        return [];
      }
      const data = await res.json();
      const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
      const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
      if (!rawContent.trim() && reasoning.trim()) {
        console.warn(`[IngestionEngine][Local] Vision: content empty — checking reasoning_content (${filename})`);
      }
      const content = rawContent.trim() ? rawContent : reasoning;
      const finishReasonV: string = data?.choices?.[0]?.finish_reason ?? "";
      const tokenUsageV = data?.usage ?? {};
      if (finishReasonV === "length") {
        console.warn(`[IngestionEngine][Local] Vision finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`);
      }
      const strippedV = stripThinkingBlocks(content);
      const records = parseExtractionJson(strippedV);
      if (records.length === 0 && content.trim()) {
        const preview = content.slice(0, 200).replace(/\n/g, "\\n");
        console.warn(`[IngestionEngine][Local] Vision 0 records from ${filename}. finish_reason="${finishReasonV}" model="${visionModel}" rawLen=${rawContent.length} strippedLen=${strippedV.length} preview="${preview}"`);
        plog("EXTRACT_WARN", { file: filename, path: "vision", finishReason: finishReasonV, rawLen: rawContent.length, strippedLen: strippedV.length, preview: content.slice(0, 80) }, "warn");
      }
      plog("EXTRACT_DONE", {
        file: filename,
        path: "vision",
        model: visionModel,
        records: records.length,
        finish: finishReasonV,
        rawLen: rawContent.length,
        strippedLen: strippedV.length,
        durationMs: Date.now() - extractVisionTs,
        prompt_tokens: tokenUsageV?.prompt_tokens,
        completion_tokens: tokenUsageV?.completion_tokens,
      });
      records.forEach((r) => { r.source_filename = filename; });
      return records;
    } catch (e: unknown) {
      if (e instanceof RouterConnectionError) throw e;
      if (isRouterDown(e)) throw new RouterConnectionError(visionUrl, undefined, stackMode);
      // Timeout on vision slot → treat as connection failure (abort with clear message)
      const errName = (e as Error)?.name ?? "";
      const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
      if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
        const slotHint = isBigBrain ? "Big Brain (8081)" : "OCR slot :8083";
        throw new RouterConnectionError(
          visionUrl,
          `Vision model timed out — is model "${visionModel}" running on ${slotHint}? Check GPU Stack Status in Settings.`,
          stackMode
        );
      }
      console.error(`[IngestionEngine][Local] Vision ${filename}: ${(e as Error).message}`);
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
      `Start the stack in Ingest mode (Flash + OCR) to process this file. Skipping.`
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
      { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
    // Disable thinking for all local models — see text path above for explanation
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    const res = await fetch(routerUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(180_000),
    });
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
    }
    if (!res.ok) {
      console.error(`[IngestionEngine][Local] Fallback extraction HTTP ${res.status} from router`);
      return [];
    }
    const data = await res.json();
    const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
    const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
    const finishReasonF: string = data?.choices?.[0]?.finish_reason ?? "";
    if (finishReasonF === "length") {
      console.warn(`[IngestionEngine][Local] Fallback finish_reason=length for ${filename} — response may be truncated`);
    }
    const content = rawContent.trim() ? rawContent : reasoning;
    const strippedF = stripThinkingBlocks(content);
    const records = parseExtractionJson(strippedF);
    if (records.length === 0 && content.trim()) {
      const preview = content.slice(0, 200).replace(/\n/g, "\\n");
      console.warn(`[IngestionEngine][Local] Fallback 0 records from ${filename}. finish_reason="${finishReasonF}" rawLen=${rawContent.length} strippedLen=${strippedF.length} preview="${preview}"`);
    }
    records.forEach((r) => { r.source_filename = filename; });
    return records;
  } catch (e: unknown) {
    if (e instanceof RouterConnectionError) throw e;
    if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, stackMode);
    const errName = (e as Error)?.name ?? "";
    const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
    if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
      throw new RouterConnectionError(
        routerUrl,
        `Inference timed out — is model "${textModel}" running? Check GPU Stack Status in Settings.`,
        stackMode
      );
    }
    console.error(`[IngestionEngine][Local] Fallback ${filename}: ${(e as Error).message}`);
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
  settings?: Record<string, unknown>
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
    type PdfParseConstructor = new (opts: { data: Buffer; verbosity?: number; disableFontFace?: boolean }) => PdfParserInstance;
    let PDFParse: PdfParseConstructor | null = null;
    let VerbosityLevel: { ERRORS?: number } = { ERRORS: 0 };
    try {
      const { createRequire } = await import("module");
      const _require = createRequire(import.meta.url);
      const mod = _require("pdf-parse");
      PDFParse = mod?.PDFParse ?? null;
      VerbosityLevel = mod?.VerbosityLevel ?? { ERRORS: 0 };
    } catch { /* createRequire unavailable */ }

    if (PDFParse) {
      const parser = new PDFParse({ data: pdfBuf, verbosity: VerbosityLevel.ERRORS ?? 0, disableFontFace: true });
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
            .replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t")
            .replace(/\\\\/g, "\\").replace(/\\([()])/g, "$1");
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
    console.error("[IngestionEngine][Local] PDF text fallback decode failed:", (e as Error).message);
    return [];
  }

  const requestPayload = {
    model,
    messages: [
      { role: "system", content: buildExtractionPrompt(context) },
      // /no_think disables thinking chain so all tokens go to JSON output.
      { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content (extracted text):\n${textContent}` },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(model, "ingestion", 16384, inputByteHint),
    // Gemma 4: disable thinking at the request level (prevents <|channel>thought...<channel|> blocks)
    // All local models: disable thinking so budget goes to JSON output
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    const res = await fetch(routerUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(180_000),
    });
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
    }
    if (!res.ok) {
      console.error(`[IngestionEngine][Local] PDF text fallback HTTP ${res.status}`);
      return [];
    }
    const data = await res.json();
    const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
    const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
    const content = rawContent.trim() ? rawContent : reasoning;
    const records = parseExtractionJson(stripThinkingBlocks(content));
    records.forEach((r) => { r.source_filename = filename; });
    return records;
  } catch (e: unknown) {
    if (e instanceof RouterConnectionError) throw e;
    if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, settings?.STACK_MODE as string);
    const errName = (e as Error)?.name ?? "";
    const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
    if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
      throw new RouterConnectionError(
        routerUrl,
        `Inference timed out — is model "${model}" running? Check GPU Stack Status in Settings.`,
        settings?.STACK_MODE as string
      );
    }
    console.error(`[IngestionEngine][Local] PDF text fallback ${filename}: ${(e as Error).message}`);
    return [];
  }
}

