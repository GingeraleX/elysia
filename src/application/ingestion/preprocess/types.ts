/**
 * The raw file payload every preprocessing module shares.
 *
 * Held here rather than beside `preprocessFile` so the extractors can
 * import the shape without depending on the dispatcher, which would
 * close a cycle as soon as the dispatcher imports an extractor.
 * `file-preprocessor.ts` re-exports the type for its existing
 * WebSocket-pipeline consumers (`files.ts`, `context-detect.ts`,
 * `extract-pages.ts`, `ingestion.ts`), so none of them changed when the
 * module was extracted.
 */
export interface RawFilePayload {
  filename: string;
  content_b64: string;
  mime_type: string;
}
