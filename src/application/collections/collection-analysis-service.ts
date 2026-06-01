/**
 * CollectionAnalysisService — orchestrator.
 *
 * Ports: remote/elysia/elysia/preprocessing/collection.py (preprocess_async).
 *
 * Analyses an already-ingested Weaviate collection in five stages, each
 * with its own progress callback:
 *   1. Fetch a sample (up to MAX_SAMPLE objects)
 *   2. Infer field types + compute statistics (delegated to `field-stats`)
 *   3. Ask the LLM for a natural-language summary (delegated to `analysis-llm`)
 *   4. Ask the LLM to suggest MAPPING_TYPES per field (same transport, and
 *      the runtime narrowing lives in `mapping-types.asMappingType`)
 *   5. Persist via `weaviateService.updateCollectionMetadata`
 *
 * What remains here is the sequence, the prompt strings, and the fallbacks
 * for when the LLM stage produces nothing usable. Every pure computation
 * lives in a sibling module so it can be pinned by `tests/no-reqs/field-stats.test.ts`
 * and `tests/no-reqs/llm-response-shape.test.ts` without booting Weaviate
 * or standing up a llama-server.
 *
 * This file has no circular imports: it depends on the infrastructure service
 * through `AnalysisDataPort` and on three sibling modules; none of them
 * depend back on this one.
 */

import type { WeaviateService } from "../../infrastructure/weaviate/service";
import { logInfo } from "../../shared/pipeline-logger";
import { callLLM } from "./analysis-llm";
import { computeFieldStat, type FieldStat } from "./field-stats";
import { tryParseJson } from "./llm-response-shape";
import { MAPPING_TYPE_NAMES, asMappingType, type MappingType } from "./mapping-types";

// Re-exports kept for existing import sites; deleting them is a rename pass
// with its own commit, not something a structural checkpoint does.
export type { FieldStat };
export { MAPPING_TYPE_NAMES };
export type { MappingType };

const MAX_SAMPLE = 500;

/** What analysis produces when it succeeds. `mappings` may be empty per field. */
export interface AnalysisResult {
  fields: FieldStat[];
  summary: string;
  mappings: Record<string, MappingType>;
}

/**
 * The two collection operations an analysis performs.
 *
 * Narrowed from the whole service: analysis is documented as read-and-annotate,
 * and this is the type that makes it impossible for it to become anything else
 * without the signature saying so.
 */
export type AnalysisDataPort = Pick<
  WeaviateService,
  "getPaginatedCollectionData" | "updateCollectionMetadata"
>;

export interface AnalyseCollectionOptions {
  /** What analysis reads and writes: page the collection, annotate its metadata. */
  weaviateService: AnalysisDataPort;
  collectionName: string;
  /** "cloud" | "local" — currently only affects fallback messaging */
  mode?: "cloud" | "local";
  /** Tenant settings — passed to callLLM for model resolution */
  settings?: Record<string, unknown>;
  /** Streaming callback — called with each progress/event payload */
  send: (msg: object) => void;
}

/**
 * Runs a full collection analysis pipeline and stores the result.
 * Resolves once the analysis is stored; all progress updates are sent via `send`.
 */
export async function analyseCollection({
  weaviateService,
  collectionName,
  settings,
  send,
}: AnalyseCollectionOptions): Promise<AnalysisResult> {
  const t0 = Date.now();
  logInfo(
    `[CollectionAnalysis] ▶ START collection="${collectionName}" processingMode=${settings?.PROCESSING_MODE ?? process.env.PROCESSING_MODE ?? "cloud"}`,
  );
  send({ type: "progress", percent: 2, label: "Fetching collection data…" });

  // ── 1. Fetch sample objects ──────────────────────────────────────────────
  let items: Record<string, unknown>[];
  try {
    const result = await weaviateService.getPaginatedCollectionData({
      collection_name: collectionName,
      page_size: MAX_SAMPLE,
      page_number: 1,
    });
    items = (result.items ?? []) as Record<string, unknown>[];
    logInfo(`[CollectionAnalysis] fetched ${items.length} items in ${Date.now() - t0}ms`);
  } catch (err) {
    console.error(`[CollectionAnalysis] fetch error:`, (err as Error).message);
    send({ type: "error", message: `Failed to fetch data: ${(err as Error).message}` });
    throw err;
  }

  if (items.length === 0) {
    console.warn(`[CollectionAnalysis] collection is empty`);
    send({ type: "error", message: "Collection is empty — nothing to analyse." });
    throw new Error("Collection is empty");
  }

  send({
    type: "progress",
    percent: 15,
    label: `Sampled ${items.length} records. Computing field statistics…`,
  });

  // ── 2. Compute field statistics (delegated to field-stats) ───────────────
  const allKeys = new Set<string>();
  for (const item of items) {
    for (const k of Object.keys(item)) {
      if (!k.startsWith("_")) allKeys.add(k); // skip internal _uuid etc.
    }
  }

  const fields: FieldStat[] = [];
  for (const key of allKeys) {
    const values = items.map((item) => item[key] ?? null);
    fields.push(computeFieldStat(key, values));
  }

  send({
    type: "progress",
    percent: 35,
    label: `Computed stats for ${fields.length} fields. Generating summary…`,
  });

  // ── 3. LLM: natural-language summary ────────────────────────────────────
  let summary: string;
  try {
    const fieldDescriptions = fields
      .map((f) => `- ${f.name} (${f.inferred_type}, ${f.unique_count} unique values)`)
      .join("\n");

    const sampleRows = items
      .slice(0, 3)
      .map((r) => JSON.stringify(r))
      .join("\n");

    summary = await callLLM(
      [
        {
          role: "system",
          content:
            "You are a data analyst. Given a dataset schema, field statistics, and sample rows, " +
            "write a detailed paragraph (4-6 sentences) describing what this dataset contains, " +
            "its structure, key entities, relationships between fields, time ranges if applicable, " +
            "and any data quality observations. Mention specific values and counts where relevant. " +
            "Be factual and specific. Do not use markdown formatting. " +
            "Output ONLY the final paragraph — no reasoning steps, no headers, no bullet points. " +
            "Wrap your answer in <ANSWER> and </ANSWER> tags.",
        },
        {
          role: "user",
          content: `Collection: ${collectionName}\n\nFields:\n${fieldDescriptions}\n\nSample rows:\n${sampleRows}`,
        },
      ],
      600,
      settings,
    );
    // If LLM returned empty (thinking chain consumed all output), use heuristic fallback
    if (!summary) {
      const recordCount = items.length;
      const topFields = fields
        .slice(0, 5)
        .map((f) => f.name)
        .join(", ");
      summary = `The "${collectionName}" dataset contains ${recordCount} records with ${fields.length} fields including ${topFields}. ${fields.filter((f) => f.inferred_type === "number").length} numeric fields and ${fields.filter((f) => f.inferred_type === "date").length} date fields were detected.`;
      logInfo(`[CollectionAnalysis] summary was empty after stripping — used heuristic fallback`);
    }
    logInfo(`[CollectionAnalysis] summary generated (${summary.length} chars)`);
  } catch (err) {
    console.warn(
      `[CollectionAnalysis] summary LLM failed — using fallback:`,
      (err as Error).message,
    );
    summary = `Dataset containing ${items.length} records with ${fields.length} fields.`;
  }

  send({ type: "progress", percent: 55, label: "Generating field descriptions…" });

  // ── 3b. LLM: per-field descriptions ──────────────────────────────────────
  try {
    const fieldDescList = fields
      .map((f) => {
        const topVals = f.top_values
          .slice(0, 3)
          .map((tv) => tv.value)
          .join(", ");
        return `- ${f.name} (${f.inferred_type}, ${f.unique_count} unique${topVals ? `, examples: ${topVals}` : ""})`;
      })
      .join("\n");

    const descRaw = await callLLM(
      [
        {
          role: "system",
          content:
            "You are a data analyst. Given a dataset's field list with types and sample values, " +
            "write a brief 1-sentence description for each field explaining what it contains. " +
            "Return ONLY a valid JSON object mapping field name to description string. " +
            "No markdown fence, no explanation, no reasoning steps. " +
            "Wrap your JSON in <ANSWER> and </ANSWER> tags. " +
            'Example: <ANSWER>{"field_name": "The invoice number.", "price": "The item price in EUR."}</ANSWER>',
        },
        {
          role: "user",
          content: `Collection: ${collectionName}\n\nFields:\n${fieldDescList}`,
        },
      ],
      1200,
      settings,
    );

    const parsed = tryParseJson(descRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const f of fields) {
        const desc = (parsed as Record<string, unknown>)[f.name];
        if (typeof desc === "string") f.description = desc;
      }
      logInfo(
        `[CollectionAnalysis] field descriptions applied to ${fields.filter((f) => f.description).length}/${fields.length} fields`,
      );
    } else {
      console.warn(
        `[CollectionAnalysis] field description JSON parse failed — raw: ${descRaw.slice(0, 200)}`,
      );
    }
  } catch (err) {
    console.warn(`[CollectionAnalysis] field descriptions LLM failed:`, (err as Error).message);
    // Non-fatal — fields just won't have descriptions
  }

  send({ type: "progress", percent: 65, label: "Suggesting display mappings…" });

  // ── 4. LLM: suggest MAPPING_TYPES per field ──────────────────────────────
  const mappings: Record<string, MappingType> = {};
  try {
    const fieldNames = fields.map((f) => f.name);
    const prompt =
      `Given these field names from a dataset called "${collectionName}", ` +
      `suggest the best display mapping type for each field.\n\n` +
      `Available mapping types: ${MAPPING_TYPE_NAMES.join(", ")}\n\n` +
      `Fields: ${fieldNames.join(", ")}\n\n` +
      `Return a JSON object mapping each field name to a mapping type. Example:\n` +
      `{"field_name": "text", "price": "chart_bar"}`;

    const raw = await callLLM(
      [
        {
          role: "system",
          content:
            "You are a data visualisation expert. Return ONLY valid JSON wrapped in <ANSWER> and </ANSWER> tags, no explanation.",
        },
        { role: "user", content: prompt },
      ],
      600,
      settings,
    );

    const parsed = tryParseJson(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        // `asMappingType` returns undefined for a hallucinated name, so a
        // wrong answer silently drops instead of writing a bogus value to
        // the metadata the client will render on.
        const narrowed = asMappingType(v);
        if (narrowed !== undefined) mappings[k] = narrowed;
      }
      logInfo(`[CollectionAnalysis] ${Object.keys(mappings).length} mapping types resolved`);
    } else {
      console.warn(`[CollectionAnalysis] mappings JSON parse failed — raw: ${raw.slice(0, 200)}`);
    }
  } catch (err) {
    console.warn(
      `[CollectionAnalysis] mappings LLM failed — defaulting all to "text":`,
      (err as Error).message,
    );
    // Best-effort — fallback: all fields mapped to "text"
    for (const f of fields) mappings[f.name] = "text";
  }

  send({ type: "progress", percent: 85, label: "Storing analysis results…" });

  // ── 5. Persist via weaviateService ───────────────────────────────────────
  const result: AnalysisResult = { fields, summary, mappings };
  try {
    await weaviateService.updateCollectionMetadata(collectionName, result);
    logInfo(`[CollectionAnalysis] metadata persisted for "${collectionName}"`);
  } catch (err) {
    console.warn(
      `[CollectionAnalysis] metadata persist failed (non-fatal):`,
      (err as Error).message,
    );
    // Non-fatal — the result is still returned to the caller (sent over WS)
  }

  send({ type: "progress", percent: 99, label: "Analysis complete." });
  logInfo(
    `[CollectionAnalysis] ✓ DONE collection="${collectionName}" fields=${fields.length} elapsed=${Date.now() - t0}ms`,
  );

  return result;
}
