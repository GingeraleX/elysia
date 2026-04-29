/**
 * Completion → records: the step every local extraction path repeats.
 *
 * The text path, the chunked pass, the Brain fallback, the PDF text fallback and
 * the vision path each read `choices[0].message`, prefer `content` over
 * `reasoning_content`, strip thinking blocks, parse the JSON and stamp
 * `source_filename`. Four hand-copied versions of that drifted: only the chunked
 * pass dropped micro-records, and the OCR-down fallback never stamped the file.
 *
 * It reads its argument and returns records — no fetch, no model, no settings — so
 * the step is exercised directly, which is what `local.ts` could never be.
 */

import { parseExtractionJson, stripThinkingBlocks } from "./parsing";
import type { ExtractedRecord } from "./record";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function countOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstChoice(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body) || !Array.isArray(body.choices)) return null;
  const choice = body.choices[0];
  return isRecord(choice) ? choice : null;
}

function messageOf(choice: Record<string, unknown> | null): Record<string, unknown> {
  if (!choice || !isRecord(choice.message)) return {};
  return choice.message;
}

export interface ChoiceRead {
  /** What to parse: `content`, or `reasoning_content` when `content` is empty. */
  text: string;
  rawContent: string;
  reasoning: string;
  /** True when the answer had to be taken from `reasoning_content`. */
  usedReasoning: boolean;
  finishReason: string;
  promptTokens?: number;
  completionTokens?: number;
}

/**
 * Read the assistant answer, preferring `content` and falling back to
 * `reasoning_content`.
 *
 * The fallback matters: a thinking model that exhausts `max_tokens` mid-thought
 * leaves `content` empty and may already have written the JSON into
 * `reasoning_content`. Reading only `content` turned those files into zero records.
 */
export function readChoice(body: unknown): ChoiceRead {
  const choice = firstChoice(body);
  const message = messageOf(choice);
  const rawContent = textOf(message.content);
  const reasoning = textOf(message.reasoning_content);
  const usedReasoning = rawContent.trim().length === 0 && reasoning.trim().length > 0;
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};

  return {
    text: usedReasoning ? reasoning : rawContent,
    rawContent,
    reasoning,
    usedReasoning,
    finishReason: choice ? textOf(choice.finish_reason) : "",
    promptTokens: countOf(usage.prompt_tokens),
    completionTokens: countOf(usage.completion_tokens),
  };
}

export interface ParseOptions {
  /** Drop records whose content is shorter than this — chunk edges produce fragments. */
  minLength?: number;
}

export interface ParsedCompletion {
  records: ExtractedRecord[];
  choice: ChoiceRead;
  /** Length after thinking blocks were removed: what the parser actually saw. */
  strippedLength: number;
}

/**
 * Parse a completion into records stamped with the file they came from.
 *
 * Empty content, prose, truncated JSON and a missing `choices` array all end in
 * the same place: as many complete records as the model actually produced.
 */
export function parseCompletion(
  body: unknown,
  filename: string,
  options: ParseOptions = {},
): ParsedCompletion {
  const choice = readChoice(body);
  const stripped = stripThinkingBlocks(choice.text);
  const parsed = parseExtractionJson(stripped);
  const minLength = options.minLength ?? 0;
  const records =
    minLength > 0 ? parsed.filter((record) => record.content.length >= minLength) : parsed;
  for (const record of records) record.source_filename = filename;
  return { records, choice, strippedLength: stripped.length };
}

/** The records alone, for the paths that log nothing per response. */
export function recordsFromBody(
  body: unknown,
  filename: string,
  options: ParseOptions = {},
): ExtractedRecord[] {
  return parseCompletion(body, filename, options).records;
}

/**
 * True when the request timed out rather than being refused.
 *
 * A timeout on a slot means the model is not loaded; a refusal means it is not
 * running at all. The caller words its message differently, and both used to be
 * spelled out at each call site.
 */
export function isTimeoutError(error: unknown): boolean {
  const name = isRecord(error) ? textOf(error.name) : "";
  const message = (isRecord(error) ? textOf(error.message) : String(error)).toLowerCase();
  return name === "AbortError" || message.includes("timed out") || message.includes("timeout");
}

/** The message of a thrown value, for a log line or a router-error detail. */
export function errorMessage(error: unknown): string {
  if (!isRecord(error)) return String(error);
  const message = textOf(error.message);
  return message || String(error);
}
