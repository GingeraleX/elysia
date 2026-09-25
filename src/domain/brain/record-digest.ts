/**
 * The digest of the retrieved records — what the summariser reads.
 *
 * The answer's context block is not the right input for a summariser: it is
 * written for a model that will answer, and it carries the instructions the
 * answer needs (which display to emit, which footer to obey). A summariser
 * needs the documents and nothing else, so the digest is a format of its own —
 * the records, in the order the search ranked them, and nothing else.
 *
 * The budget is bounded twice: each record is clipped, and the digest as a
 * whole is clipped. The records that come first are the ones the search ranked
 * highest, so the budget is spent on the best of them.
 */

import { recordContent, recordHeading, type EnvRecord } from "./environment-context";

/** How much of one record the digest carries. */
export const DIGEST_RECORD_MAX_CHARS = 600;

/** How much the digest carries, in all. */
export const DIGEST_MAX_CHARS = 6000;

/**
 * The records, as one block of text.
 *
 * A record with neither a heading nor a body is left out: it would be a
 * numbered line with nothing after it, and the summariser would spend its
 * attention on the numbering.
 */
export function recordDigest(records: readonly EnvRecord[]): string {
  const blocks: string[] = [];
  let used = 0;

  for (const [index, record] of records.entries()) {
    const heading = recordHeading(record);
    const body = recordContent(record);
    if (!heading && !body) continue;

    const label = `[${index + 1}]`;
    const header = heading ? `${label} ${heading}` : label;
    // What is left of the budget once the heading has taken its share.
    const room = DIGEST_MAX_CHARS - used - header.length - 1;
    if (room <= 0) break;

    const text = body.slice(0, Math.min(room, DIGEST_RECORD_MAX_CHARS));
    const block = text ? `${header}\n${text}` : header;
    blocks.push(block);
    // The blank line that separates this record from the next one.
    used += block.length + 2;
  }

  return blocks.join("\n\n");
}
