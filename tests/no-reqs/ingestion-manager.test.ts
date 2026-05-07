/**
 * `IngestionManager.ingestFiles` — the method `IngestionPort` exposes.
 *
 * This is the path the import route actually takes, and until now it could only be
 * reached with a real embedding model: it imported the model registry directly, so
 * a test would have loaded a transformer and resolved a model id over the network.
 * The two capabilities it cannot own — which model fits a source type, and how to
 * build its provider — are constructor parameters, so this drives the whole
 * pipeline with fakes:
 *
 *   router    a MIME → handler map
 *   handler   a fixed chunk list
 *   models    a provider whose `embed` returns a vector per text
 *   audit     a recording sink
 *
 * No fetch, no transformer, no database.
 */
import { describe, expect, it } from "bun:test";
import {
  IngestionManager,
  type FileRouter,
  type IngestionModelDeps,
  type SourceType,
} from "../../src/application/embeddings/ingestion-manager";
import type { AuditRecord } from "../../src/infrastructure/observability/audit-logger";
import type {
  EmbeddingHandler,
  ModelConfig,
  RawChunk,
} from "../../src/application/embeddings/types";
import { at, defined } from "../support/narrow";

const USER = { userId: "user-a", organizationId: "org-a", roles: ["MEMBER"] };

const CONFIG: ModelConfig = {
  provider: "fake",
  modelName: "fake-1",
  dimension: 2,
  bestFor: ["text"],
};

/** A handler that answers with the chunks it was given, and records the file asked for. */
function handler(
  sourceType: SourceType,
  chunks: RawChunk[],
  calls: string[] = [],
): EmbeddingHandler {
  return {
    supports: () => true,
    sourceType: () => sourceType,
    extractChunks: async (file: File) => {
      calls.push(file.name);
      return chunks;
    },
  };
}

/** A router over a MIME → handler map; an unknown MIME throws, like the real one. */
function router(handlers: Record<string, EmbeddingHandler>): FileRouter {
  return {
    resolve: (mime: string) => {
      // `File` reports `text/plain;charset=utf-8` — the real router strips the
      // parameters before matching, so this one does too (a stricter double would
      // fail on a shape production never sees).
      const base = at(defined(mime).split(";"), 0, "mime type").trim().toLowerCase();
      const found = handlers[base];
      if (!found) throw new Error(`Unsupported file type: ${base}`);
      return found;
    },
  };
}

/** Model deps that record which roles were asked about and which configs were built. */
function models(roles: SourceType[], configs: ModelConfig[]): IngestionModelDeps {
  return {
    bestFor: (role) => {
      roles.push(role);
      return CONFIG;
    },
    providerFor: async (config) => {
      configs.push(config);
      return {
        name: () => config.modelName,
        dimension: () => config.dimension,
        embed: async (texts) => texts.map((text) => [text.length, 1]),
      };
    },
  };
}

function recordingAudit(events: AuditRecord[]) {
  return {
    logIngestionStart: async (userId: string, organizationId: string, fileCount: number) => {
      events.push({
        event: "ingestion_start",
        timestamp: "",
        userId,
        organizationId,
        status: "success",
        details: { fileCount },
      });
    },
    logFileParsed: async (
      userId: string,
      organizationId: string,
      fileName: string,
      fileId: string,
      chunkCount: number,
    ) => {
      events.push({
        event: "file_parsed",
        timestamp: "",
        userId,
        organizationId,
        fileName,
        fileId,
        status: "success",
        details: { chunkCount },
      });
    },
    logEmbeddingProcessed: async (
      userId: string,
      organizationId: string,
      fileId: string,
      fileName: string,
      chunkCount: number,
      modelName: string,
    ) => {
      events.push({
        event: "embedding_processed",
        timestamp: "",
        userId,
        organizationId,
        fileId,
        fileName,
        status: "success",
        details: { chunkCount, modelName },
      });
    },
    logIngestionComplete: async (
      userId: string,
      organizationId: string,
      totalChunks: number,
      duration: number,
    ) => {
      events.push({
        event: "ingestion_complete",
        timestamp: "",
        userId,
        organizationId,
        status: "success",
        details: { totalChunks, durationMs: duration },
      });
    },
    logError: async (
      event: string,
      userId: string,
      organizationId: string,
      error: string,
      details?: Record<string, unknown>,
    ) => {
      events.push({
        event: `${event}_error`,
        timestamp: "",
        userId,
        organizationId,
        status: "failure",
        details: { error, ...details },
      });
    },
  };
}

const file = (name: string, type = "text/plain") => new File(["x"], name, { type });

const chunks = (count: number, size = 5): RawChunk[] =>
  Array.from({ length: count }, (_, index) => ({
    content: `chunk-${index}-`.padEnd(size, "x"),
    index,
  }));

describe("IngestionManager.ingestFiles", () => {
  it("builds one object per chunk, embeds them and totals the summary", async () => {
    const events: AuditRecord[] = [];
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", chunks(3)) }),
      recordingAudit(events),
      models([], []),
    );

    const result = await manager.ingestFiles([file("notes.txt")], USER);

    expect(result.success).toBe(true);
    expect(result.summary.totalFiles).toBe(1);
    expect(result.summary.totalChunks).toBe(3);
    expect(result.summary.byType).toEqual({ text: { files: 1, chunks: 3 } });
    expect(result.summary.duration).toBeDefined();
    expect(result.embeddedObjects).toHaveLength(3);
  });

  it("carries the tenancy and the chunk index into every object", async () => {
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", chunks(2)) }),
      recordingAudit([]),
      models([], []),
    );

    const result = await manager.ingestFiles([file("notes.txt")], USER);
    const [first, second] = result.embeddedObjects ?? [];

    expect(defined(first).className).toBe("Document");
    expect(defined(first).properties.organizationId).toBe("org-a");
    expect(defined(first).properties.allowedRoles).toEqual(["MEMBER"]);
    expect(defined(first).properties.visibility).toBe("private");
    expect(defined(first).properties.fileName).toBe("notes.txt");
    expect(defined(first).properties.chunkIndex).toBe(0);
    expect(defined(second).properties.chunkIndex).toBe(1);
    expect(defined(first).metadata.userId).toBe("user-a");
    expect(defined(first).metadata.modelName).toBe("fake-1");
    // The vector is what the provider returned for that chunk's text.
    expect(defined(first).vector).toEqual([defined(first).properties.content.length, 1]);
  });

  it("routes a CSV to the Table class and asks about the csv role", async () => {
    const roles: SourceType[] = [];
    const manager = new IngestionManager(
      router({ "text/csv": handler("csv", chunks(1)) }),
      recordingAudit([]),
      models(roles, []),
    );

    const result = await manager.ingestFiles([file("rows.csv", "text/csv")], USER);

    expect(at(defined(result).embeddedObjects ?? [], 0, "embedded object").className).toBe("Table");
    expect(roles).toEqual(["csv"]);
  });

  it("embeds through the provider it asked for", async () => {
    const configs: ModelConfig[] = [];
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", chunks(1)) }),
      recordingAudit([]),
      models([], configs),
    );

    await manager.ingestFiles([file("notes.txt")], USER);

    expect(configs).toEqual([CONFIG]);
  });

  it("records start, parsed, embedded and complete, in that order", async () => {
    const events: AuditRecord[] = [];
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", chunks(2)) }),
      recordingAudit(events),
      models([], []),
    );

    await manager.ingestFiles([file("notes.txt")], USER);

    expect(events.map((event) => event.event)).toEqual([
      "ingestion_start",
      "file_parsed",
      "embedding_processed",
      "ingestion_complete",
    ]);
    expect(defined(events[1]).details).toEqual({ chunkCount: 2 });
    expect(defined(events[3]).details).toMatchObject({ totalChunks: 2 });
  });

  it("isolates a file the router cannot route, and ingests the others", async () => {
    const events: AuditRecord[] = [];
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", chunks(2)) }),
      recordingAudit(events),
      models([], []),
    );

    const result = await manager.ingestFiles(
      [file("notes.txt"), file("scan.bin", "application/zip")],
      USER,
    );

    // The batch still succeeds; the unroutable file is reported, not thrown.
    expect(result.success).toBe(true);
    expect(result.summary.totalFiles).toBe(2);
    expect(result.summary.totalChunks).toBe(2);
    expect(result.summary.byType).toEqual({ text: { files: 1, chunks: 2 } });
    const failure = events.find((event) => event.event === "file_processing_error");
    expect(failure?.details).toEqual({
      error: "Unsupported file type: application/zip",
      fileName: "scan.bin",
    });
  });

  it("isolates a file whose handler throws", async () => {
    const events: AuditRecord[] = [];
    const broken: EmbeddingHandler = {
      supports: () => true,
      sourceType: () => "pdf",
      extractChunks: async () => {
        throw new Error("encrypted pdf");
      },
    };
    const manager = new IngestionManager(
      router({ "application/pdf": broken, "text/plain": handler("text", chunks(1)) }),
      recordingAudit(events),
      models([], []),
    );

    const result = await manager.ingestFiles(
      [file("scan.pdf", "application/pdf"), file("notes.txt")],
      USER,
    );

    expect(result.summary.totalChunks).toBe(1);
    expect(result.summary.byType).toEqual({ text: { files: 1, chunks: 1 } });
    expect(events.find((event) => event.event === "file_processing_error")?.details).toEqual({
      error: "encrypted pdf",
      fileName: "scan.pdf",
    });
  });

  it("reports a file with no chunks without inventing any", async () => {
    const manager = new IngestionManager(
      router({ "text/plain": handler("text", []) }),
      recordingAudit([]),
      models([], []),
    );

    const result = await manager.ingestFiles([file("empty.txt")], USER);

    expect(result.success).toBe(true);
    expect(result.summary.totalChunks).toBe(0);
    expect(result.summary.byType).toEqual({ text: { files: 1, chunks: 0 } });
    expect(result.embeddedObjects).toEqual([]);
  });

  it("succeeds with nothing to do", async () => {
    const events: AuditRecord[] = [];
    const manager = new IngestionManager(router({}), recordingAudit(events), models([], []));

    const result = await manager.ingestFiles([], USER);

    expect(result.success).toBe(true);
    expect(result.summary).toMatchObject({ totalFiles: 0, totalChunks: 0 });
    expect(result.embeddedObjects).toEqual([]);
    expect(events.map((event) => event.event)).toEqual(["ingestion_start", "ingestion_complete"]);
  });
});
