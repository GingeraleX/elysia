/**
 * Stage tests for the ingestion pipeline seam.
 *
 * The stages these cover used to be inline in the ingestion websocket handler,
 * where exercising them meant a live Weaviate and a live embedding model. The
 * only things they touch now are the two callbacks the caller injects, so the
 * tests are fakes and nothing else: no network, no model, no database.
 */
import { describe, expect, it, mock } from "bun:test";
import {
  chunk,
  EMBED_BATCH_SIZE,
  UPSERT_BATCH_SIZE,
} from "../../src/application/ingestion/pipeline/chunk";
import { embedRecords } from "../../src/application/ingestion/pipeline/embed-stage";
import { upsertObjects } from "../../src/application/ingestion/pipeline/upsert-stage";

describe("chunk", () => {
  it("splits into batches and keeps the last partial batch", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("returns no batches for an empty list", () => {
    expect(chunk([], 10)).toEqual([]);
  });

  it("does not split when everything fits", () => {
    expect(chunk([1, 2], 10)).toEqual([[1, 2]]);
  });

  it("rejects sizes that would not terminate", () => {
    expect(() => chunk([1], 0)).toThrow(RangeError);
    expect(() => chunk([1], -3)).toThrow(RangeError);
    expect(() => chunk([1], 1.5)).toThrow(RangeError);
  });
});

describe("embedRecords", () => {
  it("preserves record order across batches", async () => {
    const records = Array.from({ length: 5 }, (_, i) => ({ content: `text-${i}` }));
    const seen: string[][] = [];

    const outcome = await embedRecords(records, {
      embed: async (texts) => {
        seen.push(texts);
        return texts.map((t) => [Number(t.split("-")[1])]);
      },
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 4,
      batchSize: 2,
    });

    expect(seen).toEqual([["text-0", "text-1"], ["text-2", "text-3"], ["text-4"]]);
    expect(outcome.vectors).toEqual([[0], [1], [2], [3], [4]]);
    expect(outcome.provider).toBe("fake");
    expect(outcome.error).toBeUndefined();
  });

  it("defaults to the provider's batch limit", async () => {
    const records = Array.from({ length: EMBED_BATCH_SIZE + 1 }, () => ({ content: "x" }));
    const sizes: number[] = [];

    await embedRecords(records, {
      embed: async (texts) => {
        sizes.push(texts.length);
        return texts.map(() => [0]);
      },
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 1,
    });

    expect(sizes).toEqual([EMBED_BATCH_SIZE, 1]);
  });

  it("substitutes zero vectors when the vectorizer throws", async () => {
    const outcome = await embedRecords([{ content: "a" }, { content: "b" }], {
      embed: async () => {
        throw new Error("model offline");
      },
      provider: "gemini",
      model: "gemini-embedding-001",
      fallbackDimensions: 3,
    });

    expect(outcome.vectors).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(outcome.provider).toBe("none");
    expect(outcome.model).toBe("zero-vector-fallback");
    expect(outcome.error).toBe("model offline");
  });

  it("treats a vector/text count mismatch as a failure rather than misaligning", async () => {
    const outcome = await embedRecords([{ content: "a" }, { content: "b" }], {
      embed: async () => [[1, 1]],
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 2,
    });

    expect(outcome.vectors).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(outcome.error).toContain("1 vectors for 2 texts");
  });

  it("reports cumulative progress after each batch", async () => {
    const progress = mock((_done: number, _total: number) => {});
    await embedRecords([{ content: "a" }, { content: "b" }, { content: "c" }], {
      embed: async (texts) => texts.map(() => [0]),
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 1,
      batchSize: 2,
      onProgress: progress,
    });

    expect(progress.mock.calls).toEqual([
      [2, 3],
      [3, 3],
    ]);
  });

  it("does not call the vectorizer when there is nothing to embed", async () => {
    const embed = mock(async (_texts: string[]) => []);
    const outcome = await embedRecords([], {
      embed,
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 2,
    });

    expect(outcome.vectors).toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });

  it("embeds a record with empty content as a single space", async () => {
    const seen: string[][] = [];
    await embedRecords([{ content: "" }, {}], {
      embed: async (texts) => {
        seen.push(texts);
        return texts.map(() => [0]);
      },
      provider: "fake",
      model: "fake-1",
      fallbackDimensions: 1,
    });

    expect(seen).toEqual([[" ", " "]]);
  });
});

describe("upsertObjects", () => {
  it("totals what the store accepted and reports what it was given", async () => {
    const batches: number[][] = [];
    const outcome = await upsertObjects([1, 2, 3, 4, 5], {
      persist: async (batch) => {
        batches.push([...batch]);
        return batch.length - 1; // the store rejects one object per batch
      },
      batchSize: 2,
    });

    expect(batches).toEqual([[1, 2], [3, 4], [5]]);
    expect(outcome).toEqual({ stored: 2, attempted: 5 });
  });

  it("uses the store's batch limit by default", async () => {
    const objects = Array.from({ length: UPSERT_BATCH_SIZE + 1 }, (_, i) => i);
    const sizes: number[] = [];

    await upsertObjects(objects, {
      persist: async (batch) => {
        sizes.push(batch.length);
        return batch.length;
      },
    });

    expect(sizes).toEqual([UPSERT_BATCH_SIZE, 1]);
  });

  it("does not call the store when there is nothing to write", async () => {
    const persist = mock(async (_batch: readonly number[]) => 0);
    const outcome = await upsertObjects([], { persist });

    expect(outcome).toEqual({ stored: 0, attempted: 0 });
    expect(persist).not.toHaveBeenCalled();
  });

  it("propagates a store failure instead of reporting a partial success", async () => {
    await expect(
      upsertObjects([1, 2], {
        persist: async () => {
          throw new Error("weaviate down");
        },
      }),
    ).rejects.toThrow("weaviate down");
  });
});
