/**
 * From extracted records to stored objects: the schema the collection needs,
 * the vectors (Gemini in cloud, sentence-transformers locally, zero vectors if
 * embedding fails — content search still works without them), and the batch
 * upsert whose accepted count the `done` frame reports.
 */
import { EmbeddingService } from "../../../../application/embeddings/embedding-service";
import { LOCAL_EMBED_MODELS, resolveEmbedModel } from "../../../../domain/inference/model-registry";
import type { ProcessingMode } from "../../../../domain/inference/model-registry";
import type { ExtractedRecord } from "../../../../application/ingestion/ingestion-engine";
import { embedRecords } from "../../../../application/ingestion/pipeline/embed-stage";
import { chunkRecords } from "../../../../application/ingestion/pipeline/chunk-stage";
import type { ChunkStore } from "../../../../application/ingestion/pipeline/chunk-stage";
import { upsertObjects } from "../../../../application/ingestion/pipeline/upsert-stage";
import { plog, logWarn } from "../../../../shared/pipeline-logger";
import { dataClassSchema } from "../../../../infrastructure/weaviate/data-class-schema";
import { toRestClass } from "../../../../infrastructure/weaviate/schemas";
import { buildBatchObjects } from "../frames";
import { persistWeaviateBatch } from "./weaviate-batch";

export async function embedAndStore(opts: {
  records: ExtractedRecord[];
  collectionName: string;
  tenantId: string;
  weaviateUrl: string;
  mode: ProcessingMode;
  googleApiKey: string;
  tenantSettings?: Record<string, unknown>;
  send: (msg: object) => void;
  /** Where the records' chunks go. */
  chunks: ChunkStore;
}): Promise<{
  storedCount: number;
  chunkCount: number;
  embedderProvider: string;
  embedderModel: string;
}> {
  const {
    records: typedRecords,
    collectionName: collection_name,
    tenantId: resolvedTenantId,
    weaviateUrl,
    mode,
    googleApiKey,
    tenantSettings,
    send,
  } = opts;
  const localEmbedModelId = resolveEmbedModel("local", tenantSettings);

  // ── Helper: embed one batch via Gemini Embedding API (cloud mode) ──
  // Batching and progress belong to the embed stage, so this only owns the request.
  const embedBatchWithGemini = async (
    texts: string[],
    apiKey: string,
    modelId: string,
  ): Promise<number[][]> => {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey });
    const res = await ai.models.embedContent({
      model: modelId,
      contents: texts.map((t) => t || " "),
    });
    return (res.embeddings ?? []).map((e) => e.values ?? []);
  };

  const texts = typedRecords.map((r) => r.content || " ");

  // 1. Ensure Weaviate class exists
  try {
    const schemaRes = await fetch(`${weaviateUrl}/v1/schema/${collection_name}`);
    if (!schemaRes.ok) {
      // The class is described by the one definition the operator's rebuild also
      // uses, so a class created here and a class created by a rebuild are the
      // same class.
      await fetch(`${weaviateUrl}/v1/schema`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(toRestClass(dataClassSchema(collection_name))),
      });
    }
  } catch (schemaErr) {
    logWarn("[WS process_collection] Schema check/create failed:", (schemaErr as Error).message);
  }

  // 2. Embed — the stage owns batching, progress and the zero-vector fallback;
  //    this handler only decides which vectorizer is available.
  const useGemini = mode === "cloud" && Boolean(googleApiKey);
  const embedModel = useGemini
    ? resolveEmbedModel("cloud", tenantSettings) || "gemini-embedding-001"
    : localEmbedModelId;
  // Dimensions for the zero-vector fallback:
  //   cloud: gemini-embedding-001 = 3072 dims
  //   local: look up from LOCAL_EMBED_MODELS catalog; default 384 (MiniLM)
  const localEmbedDim = LOCAL_EMBED_MODELS.find((m) => m.value === localEmbedModelId)?.dims ?? 384;

  send({
    type: "progress",
    percent: 93,
    label: useGemini ? "Generating cloud embeddings…" : "Generating local embeddings…",
  });
  plog("EMBED_START", {
    model: embedModel,
    provider: useGemini ? "gemini" : "local",
    records: texts.length,
  });
  const embedTs = Date.now();
  // One vectorizer for the records and for their chunks: the chunks are the
  // same text cut finer, so they are embedded by the same model, in the same
  // dimension, and a chunk's vector means what its record's vector means.
  const embedBatch = async (texts: string[]): Promise<number[][]> =>
    useGemini && googleApiKey
      ? embedBatchWithGemini(texts, googleApiKey, embedModel)
      : EmbeddingService.forModel(localEmbedModelId).embed(texts);
  const embedding = await embedRecords(typedRecords, {
    // Cloud uses the Gemini Embedding API; local falls back to sentence-transformers,
    // via the tenant-configured LOCAL_EMBED_MODEL and the per-model cached instance
    // (default all-MiniLM-L6-v2 when no model is configured).
    embed: embedBatch,
    provider: useGemini ? "gemini" : "local",
    model: embedModel,
    fallbackDimensions: mode === "cloud" ? 3072 : localEmbedDim,
    onProgress: (done, total) =>
      send({
        type: "progress",
        percent: 93 + Math.floor((done / total) * 3),
        label: `Embedding ${done}/${total}…`,
      }),
  });
  if (embedding.error) {
    // Records are still worth storing: content search works without vectors.
    logWarn("[WS process_collection] Embedding failed, using zero vectors:", embedding.error);
    send({
      type: "progress",
      percent: 94,
      label: "Embedding unavailable — storing without vectors…",
    });
    plog("EMBED_WARN", { reason: embedding.error, fallback: "zero_vectors" }, "warn");
  } else {
    plog("EMBED_DONE", {
      model: embedding.model,
      provider: embedding.provider,
      vectors: embedding.vectors.length,
      dims: embedding.vectors[0]?.length,
      durationMs: Date.now() - embedTs,
    });
  }
  const vectors = embedding.vectors;
  const embedderProvider = embedding.provider;
  const embedderModel = embedding.model;

  // 3. Build Weaviate batch objects
  const batchObjects = buildBatchObjects(typedRecords, {
    collectionName: collection_name,
    vectors,
    tenantId: resolvedTenantId,
  });

  // 4. Upsert — the stage batches the objects and totals what Weaviate accepted.
  send({ type: "progress", percent: 96, label: "Storing in Weaviate…" });
  plog("WEAVIATE_INSERT_START", {
    class: collection_name,
    objects: batchObjects.length,
    weaviateUrl,
  });
  const inserted = await upsertObjects(batchObjects, {
    persist: (batch) => persistWeaviateBatch(weaviateUrl, collection_name, batch),
    onProgress: (done, total) =>
      send({
        type: "progress",
        percent: 96 + Math.floor((done / total) * 2),
        label: `Storing ${done}/${total}…`,
      }),
  });
  const storedCount = inserted.stored;
  plog("WEAVIATE_INSERT_DONE", {
    class: collection_name,
    stored: inserted.stored,
    attempted: inserted.attempted,
  });

  // 5. Chunk the records — a question is asked of the chunks, not of the whole
  //    record, and every chunk points back at the record it was cut from.
  send({ type: "progress", percent: 98, label: "Chunking records…" });
  const chunked = await chunkRecords(
    batchObjects.map((object) => ({
      id: object.id,
      content: typeof object.properties["content"] === "string" ? object.properties["content"] : "",
      properties: object.properties,
    })),
    {
      collection: collection_name,
      store: opts.chunks,
      embed: embedBatch,
      provider: embedderProvider,
      model: embedderModel,
      fallbackDimensions: mode === "cloud" ? 3072 : localEmbedDim,
      onProgress: (done, total) =>
        send({
          type: "progress",
          percent: 98 + Math.floor((done / total) * 2),
          label: `Chunking ${done}/${total}…`,
        }),
    },
  );
  plog("WEAVIATE_CHUNKS_DONE", {
    class: collection_name,
    records: chunked.chunked,
    chunks: chunked.chunks,
  });

  return { storedCount, chunkCount: chunked.chunks, embedderProvider, embedderModel };
}
