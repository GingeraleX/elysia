/**
 * The chunk stage — the pieces a record is stored and searched as.
 *
 * A record is one page of a document, and a page is far more than a question is
 * asked about. The stage cuts the records into the pieces a question can be
 * asked about, gives every piece its own embedding, and hands them to the
 * store — each piece saying which record it came from, so a reader who is shown
 * a piece can be shown the document it belongs to.
 *
 * The store and the vectorizer are the two capabilities the stage is given, so
 * these cases are fakes and nothing else: no network, no model, no database.
 */
import { describe, expect, it, mock } from "bun:test";
import { chunkRecords } from "../../src/application/ingestion/pipeline/chunk-stage";
import type { ChunkedRecord } from "../../src/domain/retrieval/chunked-collection";

/** A record as the ingestion hands it over. */
function record(id: string, content: string) {
  return {
    id,
    content,
    properties: { content, category: "Report", tenant_id: "tenant-1" },
  };
}

/** A text long enough to be cut into more than one piece. */
function longText(): string {
  return "word ".repeat(400).trim();
}

/** The store the stage writes through. */
function fakeStore(overrides: { writeFails?: boolean } = {}) {
  const state = {
    ensured: [] as string[],
    written: [] as ChunkedRecord[][],
    dropped: [] as string[],
  };
  const store = {
    ensureExists: async (collection: string): Promise<string> => {
      state.ensured.push(collection);
      return `ENVIRIA_CHUNKED_${collection}__`;
    },
    write: async (collection: string, records: readonly ChunkedRecord[]): Promise<number> => {
      if (overrides.writeFails) throw new Error("the write failed");
      state.written.push([...records]);
      return records.reduce((total, entry) => total + entry.chunks.length, 0);
    },
    drop: async (collection: string): Promise<void> => {
      state.dropped.push(collection);
    },
  };
  return { state, store };
}

/** The vectorizer the stage embeds with. */
function fakeEmbedder() {
  const seen: string[][] = [];
  return {
    seen,
    embed: async (texts: string[]): Promise<number[][]> => {
      seen.push([...texts]);
      return texts.map((text) => [text.length]);
    },
  };
}

/** The dependencies every case starts from. */
function deps(
  store: ReturnType<typeof fakeStore>["store"],
  embed: (texts: string[]) => Promise<number[][]>,
) {
  return {
    collection: "Orders",
    store,
    embed,
    provider: "fake",
    model: "fake-1",
    fallbackDimensions: 3,
  };
}

describe("the chunk stage", () => {
  it("cuts a record into the pieces it is searched as", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();
    const text = longText();

    await chunkRecords([record("parent-1", text)], deps(store, embedder.embed));

    const chunks = state.written[0]?.[0]?.chunks ?? [];
    expect(chunks.length).toBeGreaterThan(1);
    // Every chunk is exactly the span of the record's text it claims to be.
    for (const chunk of chunks) {
      expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
    }
  });

  it("gives every chunk the record's own uuid and properties", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    await chunkRecords([record("parent-1", longText())], deps(store, embedder.embed));

    const written = state.written[0] ?? [];
    expect(written).toHaveLength(1);
    expect(written[0]?.id).toBe("parent-1");
    expect(written[0]?.properties["category"]).toBe("Report");
  });

  it("gives every chunk its own text, position and span", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    await chunkRecords([record("parent-1", longText())], deps(store, embedder.embed));

    const chunks = state.written[0]?.[0]?.chunks ?? [];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.index).toBe(0);
    expect(chunks[0]?.text.length).toBeGreaterThan(0);
    expect(chunks[1]?.index).toBe(1);
    // The chunks overlap, so the second one starts before the first one ends.
    expect(chunks[1]?.start).toBeLessThan(chunks[0]?.end ?? 0);
  });

  it("embeds every chunk", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    await chunkRecords([record("parent-1", longText())], deps(store, embedder.embed));

    const chunks = state.written[0]?.[0]?.chunks ?? [];
    expect(embedder.seen).toEqual([chunks.map((chunk) => chunk.text)]);
    const first = chunks[0];
    expect(first?.vector).toHaveLength(1);
    expect(first?.vector?.[0]).toBe(first?.text.length);
  });

  it("makes sure the chunk class exists before it writes", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    await chunkRecords([record("parent-1", longText())], deps(store, embedder.embed));

    expect(state.ensured).toEqual(["Orders"]);
  });

  it("writes nothing for a record with no text", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    const outcome = await chunkRecords([record("parent-1", "   ")], deps(store, embedder.embed));

    expect(state.written).toHaveLength(0);
    expect(outcome.chunks).toBe(0);
  });

  it("does not create the chunk class when there is nothing to write", async () => {
    const { state, store } = fakeStore();
    const embedder = fakeEmbedder();

    await chunkRecords([], deps(store, embedder.embed));

    expect(state.ensured).toHaveLength(0);
  });

  it("keeps the chunks when the vectorizer fails", async () => {
    const { state, store } = fakeStore();
    const embed = async (): Promise<number[][]> => {
      throw new Error("model offline");
    };

    await chunkRecords([record("parent-1", longText())], deps(store, embed));

    const chunks = state.written[0]?.[0]?.chunks ?? [];
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.vector).toEqual([0, 0, 0]);
  });

  it("drops the chunk class when the write fails, so the collection stays searchable", async () => {
    const { state, store } = fakeStore({ writeFails: true });
    const embedder = fakeEmbedder();

    await expect(
      chunkRecords([record("parent-1", longText())], deps(store, embedder.embed)),
    ).rejects.toThrow("the write failed");
    expect(state.dropped).toEqual(["Orders"]);
  });

  it("reports how many chunks it wrote", async () => {
    const { store } = fakeStore();
    const embedder = fakeEmbedder();

    const outcome = await chunkRecords(
      [record("parent-1", longText()), record("parent-2", longText())],
      deps(store, embedder.embed),
    );

    expect(outcome.chunked).toBe(2);
    expect(outcome.chunks).toBe(4);
  });

  it("does not call the vectorizer when there is nothing to embed", async () => {
    const { store } = fakeStore();
    const embed = mock(async (_texts: string[]) => []);

    await chunkRecords([record("parent-1", "   ")], deps(store, embed));

    expect(embed).not.toHaveBeenCalled();
  });
});
