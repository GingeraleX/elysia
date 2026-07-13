import { getMaxOutputTokens, resolveLocalEndpoint } from "../../../domain/inference/model-registry";
import { EXTRACT_TIMEOUT_MS, postChat, transportErrorFor, unavailableError } from "./chat";
import { buildExtractionPrompt } from "../../../domain/ingestion/prompts";
import type { ExtractedRecord } from "../../../domain/ingestion/record";
import { errorMessage, recordsFromBody } from "../../../domain/ingestion/response";
import { logWarn, logError } from "../../../shared/pipeline-logger";

/** Below this the extracted text is noise, not a document. */
const MIN_PDF_TEXT_LENGTH = 20;

interface PdfTextResult {
  text?: string;
}

interface PdfParserInstance {
  getText(opts?: { pageJoiner?: string }): Promise<PdfTextResult>;
  destroy(): Promise<void>;
}

type PdfParseConstructor = new (opts: {
  data: Buffer;
  verbosity?: number;
  disableFontFace?: boolean;
}) => PdfParserInstance;

/**
 * Last resort for uncompressed PDFs: pull the strings out of the drawing operators.
 *
 * Every parenthesised string inside a BT…ET block, in order, with the PDF escapes
 * decoded; blocks are joined by a space. It is deliberately dumb and never throws:
 * malformed input simply yields fewer strings, and the caller decides whether what
 * came back is enough to be a document.
 */
export function pdfOperatorsToText(raw: string): string {
  const blocks: string[] = [];
  // Global, or `exec` restarts at index 0 and this loop never terminates.
  const btEtRegex = /BT\s([\s\S]*?)\sET/g;
  let match;
  while ((match = btEtRegex.exec(raw)) !== null) {
    const tjRegex = /\(([^)]*)\)/g;
    let tj;
    while ((tj = tjRegex.exec(match[1] ?? "")) !== null) {
      const decoded = (tj[1] ?? "")
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\\\/g, "\\")
        .replace(/\\([()])/g, "$1");
      if (decoded.trim()) blocks.push(decoded);
    }
  }
  return blocks.join(" ").trim();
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
 *
 * If the parser throws, the operator scan is not attempted: a file pdf-parse
 * cannot open is not handed to the regex. A parser that succeeds but yields too
 * little text is.
 */
export async function extractPdfText(
  base64Payload: string,
  filename: string,
  context: string,
  model: string,
  settings?: Record<string, unknown>,
): Promise<ExtractedRecord[]> {
  const routerUrl = resolveLocalEndpoint(settings).url;
  const inputByteHint = Math.round(base64Payload.length * 0.75);
  let textContent = "";
  try {
    const pdfBuf = Buffer.from(base64Payload, "base64");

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

    if (!textContent || textContent.length < MIN_PDF_TEXT_LENGTH) {
      textContent = pdfOperatorsToText(pdfBuf.toString("latin1"));
    }

    if (!textContent || textContent.length < MIN_PDF_TEXT_LENGTH) {
      logWarn("[IngestionEngine][Local] PDF text extraction yielded too little text");
      return [];
    }
  } catch (e: unknown) {
    logError("[IngestionEngine][Local] PDF text fallback decode failed:", errorMessage(e));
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
      throw unavailableError(outcome, settings?.STACK_MODE as string);
    }
    if (outcome.kind === "http-error") {
      logError(`[IngestionEngine][Local] PDF text fallback HTTP ${outcome.status}`);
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
    logError(`[IngestionEngine][Local] PDF text fallback ${filename}: ${errorMessage(e)}`);
    return [];
  }
}
