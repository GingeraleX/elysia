/**
 * SemanticChunker — split a document where it changes subject, then collapse
 * the records that overlap as a result.
 *
 * Why not fixed-size windows: a 3.000-char slice cuts a price table in half,
 * hides the heading that gives a list its meaning, and — because each window is
 * extracted independently — the same row comes back twice at the seam.
 *
 * Why not one call per file: asked to summarise a 40-page dossier in one answer,
 * a model returns one record about the dossier. The rows are lost to the shape
 * of the request, not to the data.
 *
 * What happens instead:
 *   1. Split on structure — headings, table rows, list blocks, paragraphs —
 *      never inside a block unless that block alone exceeds the budget.
 *   2. Carry the heading trail ("Listino > Piano On-Premise") into every chunk,
 *      so a window that starts mid-document still knows what it is about.
 *   3. Merge the records back with dedupeRecords(), which drops repetitions but
 *      unions their keywords and raw_details, so nothing is lost twice over.
 */

// ─────────────────────────────────────────────────
// CHUNKS
// ─────────────────────────────────────────────────

export interface ChunkBudget {
  /** Hard ceiling per chunk, in characters. */
  maxChars?: number;
  /** A chunk smaller than this is packed with its neighbour. */
  minChars?: number;
  /** Cost guard: above this, maxChars is grown instead of dropping content. */
  maxChunks?: number;
  /** Tail of the previous chunk repeated for context (paragraphs only). */
  overlapChars?: number;
}

export interface TextChunk {
  index: number;
  total: number;
  /** Heading trail at the start of the chunk, e.g. "Listino > Piano On-Premise". */
  heading: string;
  text: string;
  /** True when the chunk is the tail of a block larger than maxChars. */
  continued: boolean;
}

const DEFAULTS = {
  maxChars: 6000,
  minChars: 1200,
  maxChunks: 40,
  overlapChars: 400,
};

type BlockKind = "heading" | "table" | "list" | "code" | "para";

interface Block {
  kind: BlockKind;
  lines: string[];
  trail: string;
  level: number;
}

/** Rough character cost of a block, counting the newlines it needs. */
const blockChars = (b: Block): number => b.lines.reduce((n, l) => n + l.length + 1, 0);

/**
 * Classify one line. Cheap on purpose: the goal is to keep a table together and
 * to notice where a section starts, not to parse markdown.
 */
function lineKind(line: string, inFence: boolean): BlockKind | null {
  if (inFence) return "code";
  if (/^\s{0,3}```/.test(line)) return "code";
  if (/^\s{0,3}#{1,6}\s+\S/.test(line)) return "heading";
  // csvToText() renders rows as "Row 12: a;b;c" — treat those as one table.
  if (/^Row \s*\d+\s*:/.test(line)) return "table";
  // Pipe tables and semicolon-separated dumps (comune export) are row data.
  const pipes = (line.match(/\|/g) ?? []).length;
  const semis = (line.match(/;/g) ?? []).length;
  const tabs = (line.match(/\t/g) ?? []).length;
  if (pipes >= 2 || semis >= 3 || tabs >= 3) return "table";
  if (/^\s*(?:[-*•+]|\d+[.)])\s+\S/.test(line)) return "list";
  return "para";
}

function headingOf(line: string): { level: number; text: string } | null {
  const m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (!m) return null;
  return { level: m[1].length, text: m[2].trim() };
}

/** Split one oversized block into pieces that fit the budget, on line boundaries. */
function splitBlock(block: Block, maxChars: number): Block[] {
  const out: Block[] = [];
  let current: string[] = [];
  let size = 0;

  for (const line of block.lines) {
    if (size + line.length + 1 > maxChars && current.length > 0) {
      out.push({ ...block, lines: current });
      current = [];
      size = 0;
    }
    // A single line longer than the budget (minified JSON, one huge CSV row)
    // still has to be cut — there is no structure left to respect.
    if (line.length > maxChars) {
      for (let i = 0; i < line.length; i += maxChars) {
        out.push({ ...block, lines: [line.slice(i, i + maxChars)] });
      }
      continue;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length > 0) out.push({ ...block, lines: current });
  return out;
}

/**
 * Split a document into structure-aware chunks.
 *
 * Deterministic and dependency-free: same input, same chunks, no model call.
 */
export function semanticChunks(text: string, budget: ChunkBudget = {}): TextChunk[] {
  const maxChars = Math.max(1000, budget.maxChars ?? DEFAULTS.maxChars);
  const minChars = Math.max(0, budget.minChars ?? DEFAULTS.minChars);
  const maxChunks = Math.max(1, budget.maxChunks ?? DEFAULTS.maxChunks);
  const overlapChars = Math.max(0, budget.overlapChars ?? DEFAULTS.overlapChars);

  const normalized = text.replace(/\r\n?/g, "\n").replace(/\f/g, "\n\n").trim();
  if (!normalized) return [{ index: 0, total: 1, heading: "", text: "", continued: false }];

  // ── Pass 1: blocks + heading trail ────────────────────────────────────────
  const blocks: Block[] = [];
  const trail: string[] = [];
  const trailText = (): string => trail.filter(Boolean).join(" > ");

  let current: Block | null = null;
  let inFence = false;
  const flush = () => {
    if (current && current.lines.some((l) => l.trim())) blocks.push(current);
    current = null;
  };

  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.replace(/\s+$/, "");
    if (/^\s{0,3}```/.test(line)) inFence = !inFence;

    const heading = lineKind(line, inFence) === "heading" ? headingOf(line) : null;
    if (heading) {
      flush();
      while (trail.length >= heading.level) trail.pop();
      trail[heading.level - 1] = heading.text;
      // The heading line itself belongs to the following content, so it renders
      // inside the same chunk instead of becoming a chunk of its own.
      current = { kind: "heading", lines: [line], trail: trailText(), level: heading.level };
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const kind = lineKind(line, inFence) ?? "para";
    if (!current) {
      current = { kind, lines: [line], trail: trailText(), level: 0 };
    } else if (current.kind === "heading" || current.kind === kind) {
      // A heading block absorbs the first content block that follows it.
      current.lines.push(line);
      if (current.kind === "heading") current.kind = kind;
    } else {
      flush();
      current = { kind, lines: [line], trail: trailText(), level: 0 };
    }
  }
  flush();

  if (blocks.length === 0) return [{ index: 0, total: 1, heading: "", text: normalized, continued: false }];

  // ── Pass 2: pack blocks into chunks ───────────────────────────────────────
  const pack = (limit: number): Block[][] => {
    const out: Block[][] = [];
    let bucket: Block[] = [];
    let size = 0;
    const flushBucket = () => {
      if (bucket.length > 0) out.push(bucket);
      bucket = [];
      size = 0;
    };

    for (const original of blocks) {
      const pieces = blockChars(original) > limit ? splitBlock(original, limit) : [original];
      for (const block of pieces) {
        const cost = blockChars(block);
        if (bucket.length > 0 && size + cost > limit && size >= Math.min(minChars, limit)) {
          flushBucket();
        }
        bucket.push(block);
        size += cost;
      }
    }
    flushBucket();
    return out;
  };

  let groups = pack(maxChars);

  // Cost guard: grow the window instead of throwing the tail away. Chunk count
  // is the thing that decides latency, but losing half a dossier is worse.
  if (groups.length > maxChunks) {
    const totalChars = blocks.reduce((n, b) => n + blockChars(b), 0);
    groups = pack(Math.ceil(totalChars / maxChunks) + 50);
  }

  // ── Pass 3: render, with a paragraph-only tail overlap ────────────────────
  const total = groups.length;
  let previousTail = "";

  return groups.map((group, index) => {
    const body = group.map((b) => b.lines.join("\n")).join("\n\n").trim();
    const heading = group[0]?.trail ?? "";

    let textOut = body;
    // Overlap the previous paragraph so a subject split across the seam keeps
    // its lead-in. Table rows are deliberately NOT repeated — dedupe would drop
    // them anyway, and re-sending rows burns tokens for no new information.
    if (overlapChars > 0 && previousTail && group[0]?.kind !== "table") {
      textOut = `${previousTail}\n\n${body}`;
    }

    const lastPara = [...group].reverse().find((b) => b.kind === "para");
    previousTail = lastPara
      ? lastPara.lines.join("\n").slice(-overlapChars).trim()
      : "";

    return {
      index,
      total,
      heading,
      text: textOut,
      continued: index > 0 && !!previousTail && group[0]?.kind === "table",
    };
  });
}

// ─────────────────────────────────────────────────
// DEDUPE
// ─────────────────────────────────────────────────

export interface DedupableRecord {
  content: string;
  category?: string;
  keywords?: string[];
  primary_date?: string | null;
  primary_value?: unknown;
  raw_details?: unknown;
}

/** Words that carry no identity — including them inflates similarity. */
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "has", "have", "had", "not", "but", "its", "his", "her", "their", "they",
  "che", "del", "della", "delle", "degli", "dei", "con", "per", "una", "uno",
  "gli", "sono", "come", "piu", "più", "anche", "nel", "nella", "nelle",
  "allo", "alla", "alle", "dagli", "dalla", "dalle", "questo", "questa",
]);

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of normalizeText(text).split(" ")) {
    if (token.length > 2 && !STOPWORDS.has(token)) out.add(token);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Fold the dropped record's evidence into the survivor instead of losing it. */
function mergeExtras<T extends DedupableRecord>(kept: T, dropped: T): void {
  if (Array.isArray(kept.keywords) && Array.isArray(dropped.keywords)) {
    kept.keywords = [...new Set([...kept.keywords, ...dropped.keywords])];
  }
  const keptDetails = asPlainObject(kept.raw_details);
  const droppedDetails = asPlainObject(dropped.raw_details);
  if (keptDetails && droppedDetails) {
    kept.raw_details = { ...droppedDetails, ...keptDetails };
  }
  if (!kept.primary_date && dropped.primary_date) kept.primary_date = dropped.primary_date;
  if ((!kept.primary_value || kept.primary_value === 0) && dropped.primary_value) {
    kept.primary_value = dropped.primary_value;
  }
}

export interface DedupeResult<T> {
  kept: T[];
  dropped: number;
}

/**
 * Drop records that say the same thing twice.
 *
 * Two passes, because chunking produces two different kinds of repetition:
 *   • the same text extracted twice (text + image read of one page, chunk
 *     overlap) → identical after normalisation;
 *   • the same fact written twice (one page summarised, the next repeating it)
 *     → different words, same content, so compare token sets.
 *
 * Survivors keep the union of keywords and raw_details, which is where the
 * nuance lives once the prose is deduplicated.
 */
export function dedupeRecords<T extends DedupableRecord>(
  records: T[],
  threshold = 0.82
): DedupeResult<T> {
  const kept: T[] = [];
  const seenText = new Set<string>();
  /** bucket → survivors, so similarity is only checked against plausible matches. */
  const buckets = new Map<string, Array<{ record: T; tokens: Set<string> }>>();

  for (const record of records) {
    const content = (record.content ?? "").trim();
    if (!content) continue;

    const normalized = normalizeText(content);
    if (normalized.length < 12) continue;
    if (seenText.has(normalized)) continue;

    const tokens = tokenSet(content);
    const bucketKey = [
      record.category ?? "",
      (record.primary_date ?? "").toString(),
      typeof record.primary_value === "number" || typeof record.primary_value === "string"
        ? String(record.primary_value)
        : "",
    ].join("|");
    const bucket = buckets.get(bucketKey) ?? [];

    let duplicateOf: { record: T; tokens: Set<string> } | null = null;
    for (const candidate of bucket) {
      const score = jaccard(tokens, candidate.tokens);
      const containment =
        normalized.length >= 40 && candidate.record.content.length >= 40 &&
        (normalized.includes(normalizeText(candidate.record.content)) ||
         normalizeText(candidate.record.content).includes(normalized));

      if (score >= threshold || containment) {
        duplicateOf = candidate;
        break;
      }
    }

    if (duplicateOf) {
      // The longer version of the same fact is the better retrieval unit: it
      // carries the numbers the shorter one dropped.
      if (normalized.length > normalizeText(duplicateOf.record.content).length + 20) {
        mergeExtras(record, duplicateOf.record);
        const at = kept.indexOf(duplicateOf.record);
        if (at >= 0) kept[at] = record;
        duplicateOf.record = record;
        duplicateOf.tokens = tokens;
        seenText.add(normalized);
      } else {
        mergeExtras(duplicateOf.record, record);
      }
      continue;
    }

    kept.push(record);
    seenText.add(normalized);
    bucket.push({ record, tokens });
    buckets.set(bucketKey, bucket);
  }

  return { kept, dropped: records.length - kept.length };
}

// ─────────────────────────────────────────────────
// CONCURRENCY
// ─────────────────────────────────────────────────

/**
 * Run `worker` over `items` with at most `limit` in flight, preserving order.
 * Chunks of one document are independent, and a dozen sequential gateway calls
 * per file is the difference between a 20-minute corpus load and two hours.
 */
export async function mapLimit<I, O>(
  items: I[],
  limit: number,
  worker: (item: I, index: number) => Promise<O>
): Promise<O[]> {
  const results = new Array<O>(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(limit, items.length));

  const run = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: width }, run));
  return results;
}
