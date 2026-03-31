/**
 * Extraction entry point — one facade over the stages in ./extract/.
 *
 * The engine used to be a 1750-line module that held the prompts, the JSON
 * parser, the endpoint helpers and both transports. Each of those is now its own
 * module; this file only decides what the extraction stage exposes, so importers
 * that only need a signature never pull in the 800-line local transport.
 *
 *   prompts.ts     the prompt literals (pure)
 *   parsing.ts     model text → records (pure)
 *   response.ts    completion → records: content/reasoning, strip, parse (pure)
 *   window.ts      long text → overlapping windows (pure)
 *   record.ts      the record shape
 *   connection.ts  endpoints, slot health, router-down classification
 *   context.ts     Pass-1 header detection (cloud + local)
 *   cloud.ts       Gemini transport
 *   local.ts       local-router transport
 *   page.ts        cloud/local dispatch
 */
export type { ExtractedRecord } from "./extract/record";
export {
  BUSINESS_CATEGORIES,
  buildExtractionPrompt,
  buildSimpleExtractionPrompt,
} from "./extract/prompts";
export {
  errorMessage,
  isTimeoutError,
  parseCompletion,
  readChoice,
  recordsFromBody,
} from "./extract/response";
export { windowText } from "./extract/window";
export { parseExtractionJson, stripThinkingBlocks } from "./extract/parsing";
export {
  RouterConnectionError,
  checkSlotHealth,
  sleep,
} from "./extract/connection";
export { detectGlobalContext, detectLocalContext } from "./extract/context";
export { extractCloud } from "./extract/cloud";
export { extractLocal } from "./extract/local";
export { extractPage } from "./extract/page";
