import { describe, expect, it } from "bun:test";
import {
  buildBatchObjects,
  cleanSourceFilename,
  countAcceptedObjects,
  frameProcessingMode,
  isVisionPage,
  mergeCollectionMetadata,
  pageProgressLabel,
  parseInboundMessage,
  weaviateBaseUrl,
} from "../../src/presentation/ws/process-collection/frames";
import type { ExtractedRecord } from "../../src/application/ingestion/ingestion-engine";
import { uploadsDirFor } from "../../src/presentation/ws/process-collection/paths";
import { resolve } from "node:path";
import { defined } from "../support/narrow";

/**
 * The pure half of `/ws/process_collection`.
 *
 * Every expectation below was lifted from the handler as it stood before the
 * split — the page-label regex, the filename suffixes the preprocessor adds,
 * the vision routing rule, the accepted-object count, the batch object shape
 * and the duplicate-safe metadata merge. The socket contract lives in
 * process-collection-socket.test.ts; this file is what makes the move of these
 * rules out of the handler checkable.
 */

const record = (over: Partial<ExtractedRecord> = {}): ExtractedRecord =>
  ({
    content: "row",
    category: "invoice",
    keywords: ["k"],
    primary_date: "2026-01-01",
    primary_value: 12,
    status: "open",
    priority: "low",
    image_url: "",
    chart_labels: [],
    chart_values: [],
    raw_details: {},
    ...over,
  }) as ExtractedRecord;

describe("parseInboundMessage", () => {
  it("parses a JSON string", () => {
    expect(parseInboundMessage('{"type":"start"}')).toEqual({
      ok: true,
      data: { type: "start" },
    });
  });

  it("passes an already-decoded object through", () => {
    expect(parseInboundMessage({ type: "start", locale: "it" })).toEqual({
      ok: true,
      data: { type: "start", locale: "it" },
    });
  });

  it("reports unparseable text instead of throwing", () => {
    expect(parseInboundMessage("{not json")).toEqual({ ok: false });
  });
});

describe("pageProgressLabel", () => {
  it("reuses the page numbers the preprocessor put in the name", () => {
    expect(pageProgressLabel("Report.pdf (Page 3/10)", 0, 10)).toBe("3/10");
    expect(pageProgressLabel("Doc.docx (part 2/4)", 1, 4)).toBe("2/4");
    expect(pageProgressLabel("Scan.pdf (chunk 1/2)", 0, 2)).toBe("1/2");
  });

  it("falls back to the position in the expanded list", () => {
    expect(pageProgressLabel("plain.txt", 4, 9)).toBe("5/9");
  });
});

describe("cleanSourceFilename", () => {
  it("strips the page suffix the preprocessor appends", () => {
    expect(cleanSourceFilename("Report.pdf (Page 3/10)")).toBe("Report.pdf");
    expect(cleanSourceFilename("Doc.docx (part 2/4)")).toBe("Doc.docx");
    expect(cleanSourceFilename("Scan.pdf (chunk 1/2)")).toBe("Scan.pdf");
  });

  it("strips the sheet suffix of a spreadsheet", () => {
    expect(cleanSourceFilename("Data.xlsx — Sheet: Sales")).toBe("Data.xlsx");
  });

  it("leaves an ordinary name alone", () => {
    expect(cleanSourceFilename("  notes.txt  ")).toBe("notes.txt");
  });

  it("only strips a suffix at the very end", () => {
    expect(cleanSourceFilename("(Page 1/2) header.png")).toBe("(Page 1/2) header.png");
  });
});

describe("isVisionPage", () => {
  it("sends images and PDFs to the vision path in cloud mode", () => {
    expect(isVisionPage("image/png", "cloud")).toBe(true);
    expect(isVisionPage("application/pdf", "cloud")).toBe(true);
    expect(isVisionPage("text/plain", "cloud")).toBe(false);
  });

  it("sends only images to the vision path in local mode", () => {
    // Local PDFs are pre-converted to text/plain (or to image/jpeg by pdftoppm).
    expect(isVisionPage("image/jpeg", "local")).toBe(true);
    expect(isVisionPage("application/pdf", "local")).toBe(false);
    expect(isVisionPage("text/plain", "local")).toBe(false);
  });
});

describe("weaviateBaseUrl", () => {
  it("prefers the full URL", () => {
    expect(weaviateBaseUrl({ WEAVIATE_URL: "http://w:8080" })).toBe("http://w:8080");
  });

  it("builds one from host and port", () => {
    expect(weaviateBaseUrl({ WEAVIATE_HOST: "w" })).toBe("http://w:8080");
    expect(weaviateBaseUrl({ WEAVIATE_HOST: "w", WEAVIATE_PORT: "9999" })).toBe("http://w:9999");
  });

  it("falls back to localhost", () => {
    expect(weaviateBaseUrl({})).toBe("http://localhost:8080");
  });
});

describe("countAcceptedObjects", () => {
  it("counts the objects Weaviate acknowledged", () => {
    expect(countAcceptedObjects([{ id: "a" }, { result: { status: "SUCCESS" } }], 2)).toBe(2);
    // A partial success: one object acknowledged, one rejected without an id.
    // This is the case the old inline version got wrong, so the count must not
    // collapse into "length of the response".
    expect(countAcceptedObjects([{ id: "a" }, {}], 2)).toBe(1);
  });

  it("reports the array length when the response carries no statuses", () => {
    expect(countAcceptedObjects([{}, {}], 2)).toBe(2);
  });

  it("reads the nested results array", () => {
    expect(countAcceptedObjects({ results: [{}, {}, {}] }, 3)).toBe(3);
  });

  it("falls back to the attempted count for an unknown payload", () => {
    expect(countAcceptedObjects({}, 7)).toBe(7);
    expect(countAcceptedObjects(null, 7)).toBe(7);
  });
});

describe("buildBatchObjects", () => {
  const vectors = [
    [0.1, 0.2],
    [0.3, 0.4],
  ];

  it("maps a record onto the Weaviate property set", () => {
    const [object] = buildBatchObjects([record({ source_filename: "a.pdf" })], {
      collectionName: "Invoices",
      vectors,
      tenantId: "tenant-1",
    });
    expect(defined(object).class).toBe("Invoices");
    expect(defined(object).properties).toMatchObject({
      content: "row",
      category: "invoice",
      keywords: ["k"],
      primary_date: "2026-01-01",
      primary_value: 12,
      source_filename: "a.pdf",
      tenant_id: "tenant-1",
    });
    expect(defined(object).vector).toEqual([0.1, 0.2]);
  });

  it("defaults a missing date, a non-numeric value and a missing filename", () => {
    const [object] = buildBatchObjects(
      // The wire is untyped: a model can hand back "12" where the record type
      // says number. JSON.parse keeps that mismatch without a cast.
      [record({ primary_date: undefined, primary_value: JSON.parse('"12"') })],
      { collectionName: "Invoices", vectors, tenantId: "tenant-1" },
    );
    expect(defined(object).properties.primary_date).toBe("");
    expect(defined(object).properties.primary_value).toBe(0);
    expect(defined(object).properties.source_filename).toBe("");
  });

  it("serialises raw_details and pads a missing vector with zeros", () => {
    const [object] = buildBatchObjects([record({ raw_details: { a: 1 } })], {
      collectionName: "Invoices",
      vectors: [[5, 6, 7]],
      tenantId: "tenant-1",
    });
    expect(defined(object).properties.raw_details).toBe('{"a":1}');
    expect(defined(object).vector).toEqual([5, 6, 7]);
  });

  it("gives every record its own uuid, so a chunk can point back at it", () => {
    const objects = buildBatchObjects([record({}), record({})], {
      collectionName: "Invoices",
      vectors,
      tenantId: "tenant-1",
    });

    const ids = objects.map((object) => defined(object).id);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("gives every record a uuid the database will accept", () => {
    const [object] = buildBatchObjects([record({})], {
      collectionName: "Invoices",
      vectors,
      tenantId: "tenant-1",
    });

    expect(defined(object).id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});

describe("mergeCollectionMetadata", () => {
  const now = new Date("2026-11-05T10:00:00.000Z");

  it("adds the new files to the ones already registered", () => {
    const { metadata } = mergeCollectionMetadata(
      { source_files: ["a.pdf"], record_count: 3 },
      ["b.pdf", "a.pdf"],
      2,
      now,
    );
    expect(metadata.source_files).toEqual(["a.pdf", "b.pdf"]);
    expect(metadata.record_count).toBe(5);
    expect(metadata.updated_at).toBe(now.toISOString());
  });

  it("keeps the rest of the previous metadata", () => {
    const { metadata } = mergeCollectionMetadata(
      { summary: "kept", record_count: 0 },
      ["a.pdf"],
      1,
      now,
    );
    expect(metadata.summary).toBe("kept");
  });

  it("survives a previous entry without a source list or a count", () => {
    const { metadata, recordCount } = mergeCollectionMetadata({}, ["a.pdf"], 4, now);
    expect(metadata.source_files).toEqual(["a.pdf"]);
    expect(recordCount).toBe(4);
  });
});

describe("frameProcessingMode", () => {
  it("keeps a mode the build has", () => {
    expect(frameProcessingMode({ mode: "local" })).toBe("local");
    expect(frameProcessingMode({ mode: "cloud" })).toBe("cloud");
  });

  it("falls back to cloud when the frame names nothing", () => {
    expect(frameProcessingMode({})).toBe("cloud");
    expect(frameProcessingMode({ mode: undefined })).toBe("cloud");
    expect(frameProcessingMode({ mode: "" })).toBe("cloud");
  });

  it("refuses an unknown mode instead of passing it through", () => {
    // The cast this replaces let "hybrid" reach the provider resolution, where
    // it matched no branch; the frame now gets the documented default.
    expect(frameProcessingMode({ mode: "hybrid" })).toBe("cloud");
    expect(frameProcessingMode({ mode: 42 })).toBe("cloud");
    expect(frameProcessingMode({ mode: { name: "local" } })).toBe("cloud");
  });
});

describe("uploadsDirFor", () => {
  it("keeps the uploads tree at the backend root", () => {
    // The module sits one level deeper than the single-file handler it replaced,
    // so the hop count is the thing most likely to have broken silently.
    expect(resolve(uploadsDirFor("tenant-a", "Invoices"))).toBe(
      resolve(import.meta.dir, "../../uploads/tenant-a/Invoices"),
    );
  });
});
