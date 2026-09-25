/**
 * The document chunker — the pieces a record is stored and searched as.
 *
 * A record is one page of a document, and a page is far more than a question is
 * asked about. The chunker cuts a record into the pieces a question can be
 * asked about, and every piece says where it came from, so a reader who is
 * shown a piece can be shown the document it belongs to.
 *
 * The pieces overlap on purpose. Two chunks that meet at a boundary would
 * otherwise split the sentence that lies across it, and a question about that
 * sentence would be answered by neither of them.
 *
 * The chunker is pure and knows nothing about the database: it says which
 * pieces a text has, and the ingestion is the one that writes them.
 */

/** The size of a chunk, in characters, unless the caller says otherwise. */
export const CHUNK_CHARS = 1200;

/** How much two neighbouring chunks share, in characters. */
export const CHUNK_OVERLAP_CHARS = 200;

/**
 * One piece of a document.
 *
 * The span is the chunk's own claim about the document: the text between
 * `start` and `end` is the chunk's text, in the document it was cut from.
 */
export interface DocumentChunk {
  /** The chunk's position, counting from zero. */
  readonly index: number;
  /** The chunk's text. */
  readonly text: string;
  /** Where the chunk starts in the document. */
  readonly start: number;
  /** Where the chunk ends in the document. */
  readonly end: number;
}

/**
 * The markers a chunk may be cut at, in the order they are preferred.
 *
 * A paragraph break first, because a chunk that ends where a paragraph ends
 * reads as a whole; a line break next; a space last, because it is the last
 * place where a word is not cut in half.
 */
const CUT_MARKERS = ["\n\n", "\n", " "] as const;

/**
 * Cut a document into the pieces it is searched as.
 *
 * The chunks cover the document between them — no part of it is dropped — and
 * each one overlaps the next by at most `overlap` characters.
 */
export function chunkDocument(
  text: string,
  budget: number = CHUNK_CHARS,
  overlap: number = CHUNK_OVERLAP_CHARS,
): DocumentChunk[] {
  const from = text.search(/\S/);
  if (from === -1) return [];

  const to = text.trimEnd().length;
  const size = Math.max(1, Math.floor(budget));
  const shared = Math.max(0, Math.floor(overlap));

  const chunks: DocumentChunk[] = [];
  let cursor = from;
  while (cursor < to) {
    const windowEnd = Math.min(cursor + size, to);
    const cut = windowEnd === to ? to : chooseCut(text, cursor, windowEnd, size);
    chunks.push({
      index: chunks.length,
      text: text.slice(cursor, cut),
      start: cursor,
      end: cut,
    });
    if (cut >= to) break;
    // The next chunk starts `shared` characters back, so the words at the
    // boundary are in both chunks — but never before the current one started.
    cursor = Math.max(cut - shared, cursor + 1);
  }
  return chunks;
}

/**
 * Where the next chunk ends.
 *
 * The cut is the last marker in the window that leaves a chunk worth having —
 * at least half the budget. A marker nearer than that would produce a chunk
 * too small to search and a window that barely moves, so it is passed over in
 * favour of one further on; and a window with no marker at all is cut hard.
 */
function chooseCut(text: string, cursor: number, windowEnd: number, size: number): number {
  const minUseful = cursor + Math.max(1, Math.floor(size / 2));
  for (const marker of CUT_MARKERS) {
    const at = text.lastIndexOf(marker, windowEnd - 1);
    if (at >= minUseful) return at;
  }
  return windowEnd;
}
