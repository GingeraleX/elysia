/**
 * CollectionAnalysisService
 * Ports: remote/elysia/elysia/preprocessing/collection.py (preprocess_async)
 *
 * Analyses an already-ingested Weaviate collection:
 *   1. Fetch a sample (up to MAX_SAMPLE objects)
 *   2. Infer field types + compute statistics
 *   3. Call LLM to generate a natural-language summary
 *   4. Call LLM to suggest MAPPING_TYPES per field
 *   5. Store results via weaviateService.updateCollectionMetadata()
 *   6. Stream { type:"progress", percent, label } events throughout
 *
 * Depends on: WeaviateService, modelRegistry (LOCAL_ROUTER_BASE_URL)
 * No circular imports: service → weaviate/service, services/modelRegistry
 */

import type { WeaviateService } from "../../infrastructure/weaviate/service";
import {
  resolveModelEndpoint,
  LOCAL_BRAIN_URL,
  LOCAL_VISION_URL,
  LOCAL_FLASH_URL,
} from "../../domain/inference/model-registry";
import { logInfo } from "../../shared/pipeline-logger";

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_SAMPLE = 500;
const LLM_TIMEOUT_MS = 60_000;

export const MAPPING_TYPE_NAMES = [
  "text",
  "image",
  "table",
  "chart_bar",
  "chart_line",
  "chart_scatter",
  "entity",
  "document",
  "product",
  "person",
  "event",
  "link",
] as const;

export type MappingType = (typeof MAPPING_TYPE_NAMES)[number];

// ─── Shared types ────────────────────────────────────────────────────────────

export interface FieldStat {
  name: string;
  inferred_type: "string" | "number" | "boolean" | "date" | "object" | "unknown";
  unique_count: number;
  null_count: number;
  top_values: Array<{ value: string; count: number }>;
  min?: number | string;
  max?: number | string;
  mean?: number;
  sample_text_lengths?: { min: number; max: number; mean: number };
  description?: string;
}

export interface AnalysisResult {
  fields: FieldStat[];
  summary: string;
  mappings: Record<string, MappingType>;
}

// ─── Type inference helpers ──────────────────────────────────────────────────

function inferType(samples: unknown[]): FieldStat["inferred_type"] {
  const nonNull = samples.filter((v) => v !== null && v !== undefined && v !== "");
  if (nonNull.length === 0) return "unknown";
  const types = nonNull.map((v) => {
    if (typeof v === "boolean") return "boolean";
    if (typeof v === "number") return "number";
    if (typeof v === "object") return "object";
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return "date";
    if (!isNaN(Number(s)) && s.trim() !== "") return "number";
    return "string";
  });
  // Majority vote
  const counts: Record<string, number> = {};
  for (const t of types) counts[t] = (counts[t] ?? 0) + 1;
  const [winner] = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  // `types` is never empty (the caller samples at least one record), but an empty
  // vote is not worth throwing over: "text" is the neutral answer.
  return (winner?.[0] ?? "text") as FieldStat["inferred_type"];
}

function computeFieldStat(name: string, values: unknown[]): FieldStat {
  const inferred_type = inferType(values);
  const nullCount = values.filter((v) => v === null || v === undefined || v === "").length;

  // Top values (frequency map, top 5)
  const freq: Record<string, number> = {};
  for (const v of values) {
    if (v !== null && v !== undefined) {
      const key = String(v).slice(0, 100); // cap key length
      freq[key] = (freq[key] ?? 0) + 1;
    }
  }
  const top_values = Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([value, count]) => ({ value, count }));

  const uniqueKeys = new Set(Object.keys(freq));

  const stat: FieldStat = {
    name,
    inferred_type,
    unique_count: uniqueKeys.size,
    null_count: nullCount,
    top_values,
  };

  // Numeric stats
  if (inferred_type === "number") {
    const nums = values
      .filter((v) => v !== null && v !== undefined && !isNaN(Number(v)))
      .map(Number);
    if (nums.length > 0) {
      stat.min = Math.min(...nums);
      stat.max = Math.max(...nums);
      stat.mean = nums.reduce((a, b) => a + b, 0) / nums.length;
    }
  }

  // Text length stats
  if (inferred_type === "string") {
    const lengths = values
      .filter((v) => typeof v === "string" && v.length > 0)
      .map((v) => (v as string).length);
    if (lengths.length > 0) {
      stat.sample_text_lengths = {
        min: Math.min(...lengths),
        max: Math.max(...lengths),
        mean: Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length),
      };
    }
  }

  return stat;
}

// ─── LLM call (OpenAI-compatible endpoint) ───────────────────────────────────

/**
 * Probe a local llama-server port to check if it's responding.
 * Returns true if the port has a live /v1/models or /health endpoint.
 */
async function probeLocalPort(baseUrl: string): Promise<boolean> {
  try {
    // Derive base URL (strip /chat/completions suffix)
    const base = baseUrl.replace(/\/chat\/completions$/, "");
    const res = await fetch(`${base}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * In local mode, resolve the best available endpoint by probing ports in order:
 * brain (8081) → OCR (8083) → flash (8082).
 * Falls back to the configured endpoint URL if none respond (avoids silent heuristic).
 */
async function resolveAvailableLocalEndpoint(configuredEndpoint: {
  url: string;
  apiKey: string;
  model: string;
  provider: string;
}): Promise<{ url: string; apiKey: string; model: string; provider: string }> {
  // Local slot ordering: smartest to fastest (brain → OCR/VL → flash)
  const slots = [
    { url: LOCAL_BRAIN_URL, label: "brain:8081" },
    { url: LOCAL_VISION_URL, label: "ocr:8083" },
    { url: LOCAL_FLASH_URL, label: "flash:8082" },
  ];

  for (const slot of slots) {
    if (await probeLocalPort(slot.url)) {
      logInfo(
        `[CollectionAnalysis] resolveAvailableLocalEndpoint → ${slot.label} is live, using it`,
      );
      return { ...configuredEndpoint, url: slot.url };
    }
  }

  // None responded — use whatever was configured (will fail gracefully with LLM error)
  console.warn(
    "[CollectionAnalysis] resolveAvailableLocalEndpoint → no local slot responded, using configured endpoint",
  );
  return configuredEndpoint;
}

async function callLLM(
  messages: { role: string; content: string }[],
  maxTokens = 512,
  settings?: Record<string, unknown>,
): Promise<string> {
  // Merge env-level defaults so PROCESSING_MODE=local in .env is honoured even
  // when the caller passes undefined settings (e.g. tenant config fetch failed).
  const envBase: Record<string, unknown> = {
    PROCESSING_MODE: process.env.PROCESSING_MODE ?? "cloud",
    LOCAL_MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE ?? process.env.MODEL_API_BASE,
    MODEL_API_BASE: process.env.MODEL_API_BASE,
    MODEL_API_KEY: process.env.MODEL_API_KEY,
  };
  const effectiveSettings: Record<string, unknown> = { ...envBase, ...(settings ?? {}) };

  // Analysis tasks need the complex model for quality — respects PROCESSING_MODE
  let endpoint = resolveModelEndpoint("complex", effectiveSettings);

  // In local mode, probe available ports in smartest-first order (brain → OCR → flash).
  // This handles ingestion stack mode (brain not loaded) without needing the caller to
  // know which slot is active — we detect it live. Cloud mode is unaffected.
  const isLocalProvider = endpoint.provider === "local" || endpoint.provider === "ollama";
  if (isLocalProvider) {
    endpoint = await resolveAvailableLocalEndpoint(endpoint);
  }

  logInfo(
    `[CollectionAnalysis] callLLM → provider=${endpoint.provider} model=${endpoint.model} url=${endpoint.url} mode=${effectiveSettings.PROCESSING_MODE}`,
  );

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey) headers["Authorization"] = `Bearer ${endpoint.apiKey}`;

  // Prepend /no_think to the last user message to suppress Qwen3/DeepSeek thinking chain
  const messagesWithNoThink = messages.map((m, i) =>
    i === messages.length - 1 && m.role === "user"
      ? { ...m, content: `/no_think\n${m.content}` }
      : m,
  );

  const res = await fetch(endpoint.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: endpoint.model,
      messages: messagesWithNoThink,
      max_tokens: maxTokens,
      temperature: 0.3,
      // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500)
      // This prevents the model from spending all tokens on <think>...</think> chains
      // and leaving content empty. Silently ignored by non-thinking models and cloud APIs.
      ...(isLocalProvider
        ? {
            enable_thinking: false,
            chat_template_kwargs: { enable_thinking: false },
            repetition_penalty: 1.15,
            frequency_penalty: 0.1,
          }
        : {}),
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    console.error(
      `[CollectionAnalysis] LLM HTTP ${res.status} from ${endpoint.provider}: ${errBody.slice(0, 200)}`,
    );
    throw new Error(`LLM endpoint (${endpoint.provider}) returned HTTP ${res.status}`);
  }
  const data = await res.json();
  const choice = data?.choices?.[0]?.message;
  let content: string = choice?.content?.trim() ?? "";
  // Thinking models (Qwen3, DeepSeek-R1) may put the actual answer in reasoning_content
  // when /no_think is not honoured — fall back to that field if content is empty.
  if (!content && choice?.reasoning_content) {
    content = choice.reasoning_content.trim();
    logInfo(
      `[CollectionAnalysis] callLLM — content empty, using reasoning_content (${content.length} chars)`,
    );
  }
  logInfo(
    `[CollectionAnalysis] callLLM — raw content (${content.length} chars): ${content.slice(0, 300).replace(/\n/g, "↵")}`,
  );
  // Strip any residual thinking content (XML blocks + plain-text headings)
  const stripped = stripThinkingFromLLMText(content);
  // If stripping removed everything (entire response was a thinking chain),
  // try reasoning_content as a last resort before giving up.
  if (!stripped && !choice?.reasoning_content && content.length > 0) {
    console.warn(
      `[CollectionAnalysis] callLLM — stripping removed all content (${content.length} chars), returning empty`,
    );
  }
  content = stripped;
  logInfo(`[CollectionAnalysis] callLLM ← ${content.length} chars`);
  return content;
}

/**
 * Strip residual thinking preamble from an LLM response.
 * Handles:
 *  - XML <think>/<thinking> blocks
 *  - Explicit <ANSWER>...</ANSWER> extraction (highest priority)
 *  - Plain-text reasoning headings (Qwen3/DeepSeek style)
 *  - "Last paragraph wins" fallback when headings cover the entire response
 */
function stripThinkingFromLLMText(text: string): string {
  // 0. Explicit answer marker — model was asked to wrap answer in <ANSWER>...</ANSWER>
  const answerMatch = text.match(/<ANSWER>([\s\S]*?)<\/ANSWER>/i);
  const answer = answerMatch?.[1];
  if (answer !== undefined) return answer.trim();

  // 1. XML <think>/<thinking>/<|channel>thought blocks
  let out = text
    .replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    // unclosed tags
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/<thinking>[\s\S]*$/gi, "")
    .trim();

  // 2. Plain-text reasoning headings — covers all known Qwen3/DeepSeek variants.
  // Also catches prompt-echo patterns where the model repeats the system prompt structure.
  const THINK_HEADING_RE =
    /^[\s*#]*(Thinking(?: Process)?:|Analyze the Request:|Analyze the Input(?: Data)?:|Chain of Thought:|Reasoning:|Observations?:|Step \d+:|Now,? let(?:'s| me)|Let(?:'s| me) (?:analyze|think|break)|Consider(?:ing)?:|Given the above|Based on the|Summary of [Tt]hinking:|Final [Aa]nswer:|Collection Name:|Fields?:|Sample Rows?:|Role:|Task:|Content Requirements?:|Constraints?:|Input Data:|Output Format:|Instructions?:)/im;

  // Quick-check: does the text start with (or primarily contain) thinking headings?
  const startsWithThinking = THINK_HEADING_RE.test(out.slice(0, 200));

  let iterations = 0;
  let m = THINK_HEADING_RE.exec(out);
  while (m && iterations++ < 30) {
    const headingEnd = m.index + m[0].length;
    const after = out.slice(headingEnd);
    // Look for next double-newline (end of this thinking block)
    const boundaryIdx = after.search(/\n{2,}\S/);
    if (boundaryIdx !== -1) {
      out = (out.slice(0, m.index) + out.slice(headingEnd + boundaryIdx)).trim();
    } else {
      // Entire remainder is thinking — keep only text before this heading
      out = out.slice(0, m.index).trim();
      break;
    }
    m = THINK_HEADING_RE.exec(out);
  }

  // 3. If the response started with thinking headings and the remaining content
  //    looks like structured analysis data (not prose), fall back to last paragraph.
  //    Also handle the colon-heavy case.
  const ANALYSIS_DATA_RE =
    /^[\s*]*(Collection Name:|Fields?:|[a-z_][\w]*:\s+[a-z]|\*\s|Role:|Task:|Content Requirements?:|Constraints?:)/im;
  const isStillAnalysisData = out.length > 0 && ANALYSIS_DATA_RE.test(out.slice(0, 300));

  if (startsWithThinking || isStillAnalysisData) {
    // Prefer the last substantial paragraph that ends like a complete sentence.
    const paragraphs = out
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 40);
    const lastGoodPara = [...paragraphs].reverse().find((p) => /[.!?]$/.test(p));
    if (lastGoodPara && !THINK_HEADING_RE.test(lastGoodPara.slice(0, 100))) return lastGoodPara;
    // No prose paragraph found — signal caller to use heuristic fallback
    if (startsWithThinking) return "";
  }

  // 4. If output is still very long and heading-heavy, use last paragraph.
  if (out.length > 400) {
    const colonLines = out.split("\n").filter((l) => l.trim().endsWith(":")).length;
    const totalLines = out.split("\n").filter((l) => l.trim().length > 0).length;
    if (colonLines / Math.max(totalLines, 1) > 0.2) {
      const paragraphs = out
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter((p) => p.length > 40);
      const lastGoodPara = [...paragraphs].reverse().find((p) => /[.!?]$/.test(p));
      if (lastGoodPara) return lastGoodPara;
    }
  }

  // 5. Final guard: if remaining text still has a high density of "Label: value" lines
  //    (prompt-echo pattern), it's still thinking — return empty for heuristic fallback.
  {
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const labelValueLines = lines.filter((l) => /^[*\s]*[A-Za-z][^:]{0,40}:\s+\S/.test(l)).length;
    if (lines.length > 0 && labelValueLines / lines.length > 0.35) {
      console.warn(
        `[CollectionAnalysis] stripThinkingFromLLMText — still looks like thinking (${labelValueLines}/${lines.length} label:value lines), returning empty`,
      );
      return "";
    }
  }

  return out;
}

function tryParseJson(raw: string): unknown {
  // 0. Extract from <ANSWER> tags first (highest priority)
  const answerMatch = raw.match(/<ANSWER>([\s\S]*?)<\/ANSWER>/i);
  const candidate0 = answerMatch?.[1]?.trim() ?? null;

  // Strip any thinking preamble a model may have left before the JSON
  const withoutThink = stripThinkingFromLLMText(candidate0 ?? raw);
  // Extract JSON from markdown code fence if present
  const fenceMatch = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = fenceMatch?.[1]?.trim() ?? withoutThink.trim();
  // If the jsonStr doesn't start with { or [, try to find embedded JSON
  const jsonStart = jsonStr.search(/[{[]/);
  const jsonEnd = Math.max(jsonStr.lastIndexOf("}"), jsonStr.lastIndexOf("]"));
  const candidate =
    jsonStart !== -1 && jsonEnd > jsonStart ? jsonStr.slice(jsonStart, jsonEnd + 1) : jsonStr;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

// ─── Main export ─────────────────────────────────────────────────────────────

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

  // ── 2. Compute field statistics ──────────────────────────────────────────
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
        if (MAPPING_TYPE_NAMES.includes(v as MappingType)) {
          mappings[k] = v as MappingType;
        }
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
