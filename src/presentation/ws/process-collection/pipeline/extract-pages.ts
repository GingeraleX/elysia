/**
 * The extraction loop: one model call per expanded page, progress frames as
 * they land, and the failure policy that matters — a page that cannot reach the
 * model is skipped when earlier pages already produced records, and aborts the
 * run only when it is the first page with nothing to show (the stack is down).
 */
import {
  RouterConnectionError,
  extractPage,
  sleep,
} from "../../../../application/ingestion/ingestion-engine";
import type { ExtractedRecord } from "../../../../application/ingestion/ingestion-engine";
import type { RawFilePayload } from "../../../../application/ingestion/file-preprocessor";
import type { ProcessingMode } from "../../../../domain/inference/model-registry";
import type { RuntimeState } from "../../../../infrastructure/inference/runtime/runtime-state";
import { cleanSourceFilename, isVisionPage, pageProgressLabel } from "../frames";
import { logWarn } from "../../../../shared/pipeline-logger";

export async function extractPages(opts: {
  files: readonly RawFilePayload[];
  runtime: RuntimeState;
  mode: ProcessingMode;
  googleApiKey: string;
  tenantSettings?: Record<string, unknown>;
  context: string;
  send: (msg: object) => void;
}): Promise<ExtractedRecord[]> {
  const {
    files: expandedFiles,
    runtime,
    mode,
    googleApiKey,
    tenantSettings,
    context: resolvedContext,
    send,
  } = opts;
  const allRecords: ExtractedRecord[] = [];

  const totalPages = expandedFiles.length;
  let abortIngestion = false;

  // `entries()` yields a present element; indexing with `i` would be `T | undefined`
  // under noUncheckedIndexedAccess even though the bound is checked.
  for (const [i, file] of expandedFiles.entries()) {
    if (abortIngestion) break;
    const percent = 5 + Math.floor((i / totalPages) * 85);
    const pageLabel = pageProgressLabel(file.filename, i, totalPages);

    // vision = true when this page is routed to the vision model (not text LLM).
    // Cloud: image/* and application/pdf go to Gemini inlineData (vision path).
    // Local standard: image/* — text PDFs are pre-converted to text/plain by FilePreprocessor;
    //   image-only PDFs are converted to image/jpeg by pdftoppm and show as Vision here.
    // Local big_brain: image/* — Qwen3-VL-32B handles vision via brain slot (8081).
    const currentStackMode = runtime.stackMode; // capture the current value at this tick
    const usingVision = isVisionPage(file.mime_type, mode);

    send({
      type: "progress",
      percent,
      label: `Analyzing ${pageLabel}`,
      vision: usingVision,
    });
    send({ type: "ingestion_progress", file: file.filename, step: "extracting" });

    // Inject current stack mode so IngestionEngine can make routing decisions
    // (e.g. big_brain: route all content through router→8081, not visionUrl→8083)
    // ALWAYS include STACK_MODE — even in conversation mode with no tenantSettings.
    // If settings is undefined, IngestionEngine defaults to "conversation" and uses
    // LOCAL_CONFIG defaults, which is correct — but loses any user-configured
    // LOCAL_MODEL_API_BASE / LOCAL_BASE_MODEL overrides stored in tenant settings.
    // Spreading tenantSettings (possibly {}) guarantees both STACK_MODE and all
    // model overrides are forwarded in every code path.
    const settingsWithStack: Record<string, unknown> = {
      ...(tenantSettings ?? {}),
      STACK_MODE: currentStackMode,
    };

    try {
      const records = await extractPage(
        file.content_b64,
        file.mime_type,
        file.filename,
        resolvedContext,
        mode,
        googleApiKey,
        settingsWithStack, // ← was: tenantSettings (STACK_MODE was computed but never passed)
      );
      send({
        type: "ingestion_progress",
        file: file.filename,
        step: "parsed",
        count: records.length,
      });
      // Warn when a file produces 0 records — helps users diagnose model/routing issues
      // without needing to dig through backend logs.
      if (records.length === 0) {
        const modeHint =
          mode === "local"
            ? `Local ${(settingsWithStack?.STACK_MODE as string) ?? "conversation"} mode — check that the correct AI model is running and restart the stack if needed.`
            : "Cloud mode — check your Gemini API key is valid.";
        logWarn(`[WS process_collection] 0 records from ${file.filename} — ${modeHint}`);
        send({
          type: "extraction_warning",
          file: file.filename,
          message: `⚠ No records extracted from "${file.filename}". ${modeHint}`,
        });
      }
      for (const r of records) {
        // Strip any FilePreprocessor suffix to store clean original filename:
        //   "Report.pdf (Page 3/10)"   → "Report.pdf"
        //   "Doc.docx (part 2/4)"      → "Doc.docx"
        //   "Data.xlsx — Sheet: Sales" → "Data.xlsx"
        r.source_filename = cleanSourceFilename(file.filename);
        allRecords.push(r);
        send({ type: "record", data: r });
      }
      // Rate-limit: 1s between Gemini calls in cloud mode (mirrors time.sleep(1))
      // Skip delay after the last page to not slow down finalization
      if (mode === "cloud" && i < expandedFiles.length - 1) {
        await sleep(1000);
      }
    } catch (e: unknown) {
      if (e instanceof RouterConnectionError) {
        // If we already have records from earlier pages, or this is not the
        // first page, warn about this file but continue — don't discard everything.
        // Only abort completely when the very first file fails (stack clearly not running).
        if (allRecords.length > 0 || i > 0) {
          logWarn(
            `[WS process_collection] Skipping ${file.filename} (model unavailable): ${e.message}`,
          );
          send({
            type: "progress",
            percent,
            label: `⚠ Skipped: ${pageLabel} — model unavailable`,
          });
        } else {
          // First file, no records yet → stack is down → abort with clear message.
          send({ type: "error", message: e.message });
          abortIngestion = true;
        }
      } else {
        send({ type: "error", message: `${file.filename}: ${(e as Error).message}` });
      }
    }
  }

  return allRecords;
}
