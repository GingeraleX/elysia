/**
 * The pure half of `/ws/process_collection`: message decoding, the labels the
 * progress frames carry, and the shapes written to Weaviate. Nothing here
 * touches a socket, the filesystem or a model, which is what lets the socket
 * handler stay a coordinator.
 */
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import { isProcessingMode } from "../../../domain/inference/model-registry";
import type { ExtractedRecord } from "../../../application/ingestion/ingestion-engine";
import type { ChunkPropertyValue } from "../../../domain/retrieval/chunked-collection";
import type { Messages } from "../../../domain/locales/types";
import type { WsInbound } from "../query-handler";

/** One object as Weaviate's batch endpoint expects it. */
export interface WeaviateBatchObject {
  /**
   * The uuid the object is stored under.
   *
   * The uuid is assigned here rather than left to the database, because a chunk
   * has to point back at the record it was cut from — and it can only do that
   * if it knows the uuid before the record is written.
   */
  id: string;
  class: string;
  properties: Record<string, ChunkPropertyValue>;
  vector: number[];
}

/** A frame decoder that reports failure instead of throwing at the socket. */
export type DecodedMessage = { ok: true; data: WsInbound } | { ok: false };

/**
 * The processing mode a frame asks for.
 *
 * `mode` arrives as unknown like every other field, and both dispatch paths
 * need it. A frame that names nothing, or names a mode this build does not
 * have, gets the cloud default — the answer the old cast produced for a missing
 * field, without letting an unknown string reach the provider resolution.
 */
export function frameProcessingMode(data: WsInbound): ProcessingMode {
  return isProcessingMode(data.mode) ? data.mode : "cloud";
}

/**
 * The client may send a JSON string or an already-decoded value (Bun hands
 * back the parsed body for binary frames). Anything that fails to parse is the
 * caller's cue to answer with `Invalid JSON`.
 */
export function parseInboundMessage(raw: unknown): DecodedMessage {
  if (typeof raw !== "string") return { ok: true, data: raw as WsInbound };
  try {
    return { ok: true, data: JSON.parse(raw) as WsInbound };
  } catch {
    return { ok: false };
  }
}

/**
 * The compact X/Y in a progress label. The preprocessor names expanded pages
 * "Report.pdf (Page 3/10)" / "Doc.docx (part 2/4)" / "Scan.pdf (chunk 1/2)";
 * anything else is numbered by its position in the expanded list.
 */
export function pageProgressLabel(filename: string, index: number, total: number): string {
  const pageMatch = filename.match(/\((?:Page|part|chunk)\s+(\d+)\/(\d+)\)/i);
  if (pageMatch) return `${pageMatch[1]}/${pageMatch[2]}`;
  return `${index + 1}/${total}`;
}

/**
 * The original filename, without the suffixes the preprocessor adds:
 *   "Report.pdf (Page 3/10)"   → "Report.pdf"
 *   "Doc.docx (part 2/4)"      → "Doc.docx"
 *   "Data.xlsx — Sheet: Sales" → "Data.xlsx"
 */
export function cleanSourceFilename(filename: string): string {
  return filename
    .replace(/\s*\((?:Page|part|chunk)\s+\d+\/\d+\)\s*$/i, "")
    .replace(/\s*—\s*Sheet:.*$/i, "")
    .trim();
}

/**
 * Whether this page goes to the vision model rather than the text LLM.
 * Cloud sends images and PDFs inline; local text PDFs were already converted to
 * text/plain, so only images (including pdftoppm output) stay on vision.
 */
export function isVisionPage(mimeType: string, mode: ProcessingMode): boolean {
  return mode === "cloud"
    ? mimeType.startsWith("image/") || mimeType === "application/pdf"
    : mimeType.startsWith("image/");
}

/**
 * The frame that tells the client the ingestion failed.
 *
 * The client waits for a "done" frame and says nothing on its own, so a
 * failure has to arrive as a frame of its own: without one the socket stays
 * quiet until the client's own timeout, and the reason goes unsaid.
 */
export function ingestionFailureFrame(
  reason: string,
  messages: Messages,
): { type: "error"; message: string } {
  return { type: "error", message: messages.chat.ingestionFailed.replace("{error}", reason) };
}

/** WEAVIATE_URL when set, otherwise host:port, otherwise localhost. */
export function weaviateBaseUrl(env: Record<string, string | undefined>): string {
  return (
    env.WEAVIATE_URL ||
    (env.WEAVIATE_HOST
      ? `http://${env.WEAVIATE_HOST}:${env.WEAVIATE_PORT || "8080"}`
      : "http://localhost:8080")
  );
}

/**
 * How many objects a batch response says were accepted. A response that
 * acknowledges nothing still counts its own array length (the previous inline
 * version reported the attempted count as stored, which made a total failure
 * indistinguishable from a success in the `done` frame).
 */
export function countAcceptedObjects(payload: unknown, attempted: number): number {
  if (Array.isArray(payload)) {
    const accepted = payload.filter(
      (r: { id?: unknown; result?: { status?: string } }) => r.id || r.result?.status === "SUCCESS",
    ).length;
    return accepted > 0 ? accepted : payload.length;
  }
  const inner = (payload as { results?: unknown })?.results;
  return Array.isArray(inner) ? inner.length : attempted;
}

/** Map extracted records onto the Weaviate property set of this collection. */
export function buildBatchObjects(
  records: readonly ExtractedRecord[],
  opts: { collectionName: string; vectors: number[][]; tenantId: string },
): WeaviateBatchObject[] {
  return records.map((r, i) => ({
    id: crypto.randomUUID(),
    class: opts.collectionName,
    properties: {
      content: r.content,
      category: r.category,
      keywords: r.keywords,
      primary_date: r.primary_date ?? "",
      primary_value: typeof r.primary_value === "number" ? r.primary_value : 0,
      status: r.status,
      priority: r.priority,
      image_url: r.image_url,
      chart_labels: r.chart_labels,
      chart_values: r.chart_values,
      raw_details: JSON.stringify(r.raw_details ?? {}),
      source_filename: r.source_filename ?? "",
      tenant_id: opts.tenantId,
    },
    vector: opts.vectors[i] ?? new Array(opts.vectors[0]?.length || 384).fill(0),
  }));
}

/**
 * Merge a re-ingestion into the registry entry of an existing collection:
 * files are unioned, the record count accumulates, everything else in the
 * previous metadata is preserved. Creating a second Collection object instead
 * would make the collection appear twice on the Data page.
 */
export function mergeCollectionMetadata(
  prevMeta: Record<string, unknown>,
  sourceFiles: readonly string[],
  storedCount: number,
  now: Date = new Date(),
): {
  metadata: Record<string, unknown>;
  recordCount: number;
  updatedAt: string;
} {
  const prevSourceFiles: string[] = Array.isArray(prevMeta.source_files)
    ? (prevMeta.source_files as string[])
    : [];
  const mergedSourceFiles = [...new Set([...prevSourceFiles, ...sourceFiles])];
  const recordCount = ((prevMeta.record_count as number) ?? 0) + storedCount;
  const updatedAt = now.toISOString();
  return {
    metadata: {
      ...prevMeta,
      source_files: mergedSourceFiles,
      record_count: recordCount,
      updated_at: updatedAt,
    },
    recordCount,
    updatedAt,
  };
}
