# 🧠 Enviria Embedding & Ingestion System

Production-ready multi-file document ingestion with local embedding models.

## Features

✅ **Multi-File Support**: TXT, CSV, PDF in one batch  
✅ **Auto-Routing**: MIME type detection + handler selection  
✅ **Best-Per-Role Models**: Hugging Face models optimized per document type  
✅ **Local Inference**: `@huggingface/transformers` (no external API calls)  
✅ **Smart Chunking**: Type-aware paragraph/row/page splitting  
✅ **RBAC Metadata**: Per-user, per-role visibility + filtering  
✅ **Batch Processing**: Efficient bulk embedding (default 32 objects/batch)  
✅ **Retry Logic**: Exponential backoff on failures (3 attempts)  
✅ **Audit Trail**: Complete event logging (start, parse, embed, complete, errors)  
✅ **Weaviate Integration**: Automatic batch insertion with proper schema  

---

## Architecture

```
User Upload (Multiple Files)
    ↓
IngestionManager.ingestFiles()
    ↓
├─ Group by MIME type
├─ For each file:
│  ├─ EmbeddingRouter → selects handler (TextHandler/CsvHandler/JsonHandler/PdfHandler)
│  ├─ Handler.extractChunks() → RawChunk[]
│  ├─ getBestModelForRole() → ModelConfig
│  ├─ getModelProvider() → HuggingFaceProvider instance
│  ├─ Create EmbeddedObject[] (empty vectors)
│  ├─ BatchProcessor.embedObjects() → add vectors via HF model
│  └─ AuditLogger.logFileParsed() + logEmbeddingProcessed()
    ↓
Returns { success, summary, embeddedObjects } — nothing is written to Weaviate here
    ↓
routes/data-import.ts (POST /api/import/start) owns persistence:
├─ ensures the target class exists with a vector index (WeaviateService v3 client)
├─ POST /v1/batch/objects with the properties and the vectors from above
└─ the class is named by the request, not a fixed Document/Table pair
```

---

## Model Selection Strategy

### Text & PDF Documents
- **Primary**: `Xenova/all-MiniLM-L6-v2` (384 dims, fast, semantic)
- **Fallback**: `Xenova/all-mpnet-base-v2` (768 dims, higher quality, slower)

### CSV/Structured Data
- **Primary**: `Xenova/gte-small` (384 dims, optimized for tables)
- **Fallback**: `Xenova/distiluse-base-multilingual-cased-v2` (512 dims, universal)

### Model Configuration (in `ModelRegistry.ts`)
```typescript
MODEL_CONFIGS: {
  "hf-all-minilm": {
    provider: "huggingface",
    modelName: "Xenova/all-MiniLM-L6-v2",
    dimension: 384,
    bestFor: ["text", "pdf"]
  },
  "hf-gte-small": {
    provider: "huggingface",
    modelName: "Xenova/gte-small",
    dimension: 384,
    bestFor: ["csv"]
  },
  // ... more configs
}
```

---

## File Type Handlers

### TextHandler
- **Supports**: `text/plain`, `text/*`
- **Chunking**: Paragraph-aware (max 1200 chars)
- **Output**: Semantic paragraphs

### CsvHandler
- **Supports**: `text/csv`
- **Chunking**: Row-based (each row → 1 chunk)
- **Output**: Structured data rows

### PdfHandler
- **Supports**: `application/pdf`
- **Chunking**: Page + paragraph-aware (max 1000 chars/chunk)
- **Output**: PDF sections with page metadata

---

## Usage Example

### Backend (TypeScript/Elysia)

Paths are relative to a file in `src/routes/`, which is where this runs — the class names are
PascalCase, the file names kebab-case.

```typescript
import { IngestionManager } from "../embeddings/ingestion-manager";
import { EmbeddingRouter } from "../embeddings/embedding-router";
import { AuditLogger } from "../audit/audit-logger";

const router = new EmbeddingRouter();
const auditLogger = new AuditLogger(async (record) => {
  // Persist to DB
  console.log("AUDIT:", record);
});

const ingestionManager = new IngestionManager(router, auditLogger);

// In your route handler:
const result = await ingestionManager.ingestFiles(
  [file1, file2, file3], // Mixed types!
  {
    userId: "user-123",
    organizationId: "org-456",
    roles: ["analyst", "viewer"]
  }
);

console.log(result);
// {
//   success: true,
//   summary: {
//     totalFiles: 3,
//     totalChunks: 127,
//     byType: {
//       "text/plain": { files: 1, chunks: 42 },
//       "text/csv": { files: 1, chunks: 65 },
//       "application/pdf": { files: 1, chunks: 20 }
//     },
//     duration: "3.45s"
//   }
// }
```

### Frontend (React)
```typescript
const handleMultiFileUpload = async (files: FileList) => {
  const formData = new FormData();
  for (let file of files) {
    formData.append("files", file);
  }

  const response = await fetch(
    `/api/import/files?userId=${userId}&organizationId=${orgId}&roles=${roles.join(",")}`,
    {
      method: "POST",
      body: formData,
      headers: { Authorization: `Bearer ${token}` }
    }
  );

  const result = await response.json();
  console.log("Upload complete:", result.summary);
};
```

---

## Configuration

### Environment Variables
```bash
WEAVIATE_HOST=localhost:8080
# or for Docker:
WEAVIATE_HOST=weaviate:8080

# Model cache (HF downloads to ~/.cache/huggingface by default)
HF_HOME=/custom/cache/path
```

### Batch Size Tuning
```typescript
const batcher = new BatchProcessor(provider, 32); // default
// For GPU: 64-128
// For CPU: 8-16
```

### Chunking Parameters
```typescript
new TextChunker(1200);        // max chars per text chunk
new PdfChunker(1000);         // max chars per PDF section
// CSV: one row per chunk (always)
```

---

## Audit Trail Events

```json
{
  "ingestion_start": "User starts import",
  "file_parsed": "File extracted into chunks",
  "embedding_processed": "Chunks embedded via model",
  "ingestion_complete": "All objects inserted to Weaviate",
  "{event}_error": "Any step fails with details"
}
```

Each record includes:
- `timestamp`, `userId`, `organizationId`
- `fileId`, `fileName` (if applicable)
- `status` (success/failure/warning)
- `details` (metadata like chunk count, model name, error message)

---

## RBAC Integration

Embedded metadata for query-time filtering:

```typescript
// In RbacFilter.buildWhere():
{
  operator: "And",
  operands: [
    { path: ["organizationId"], operator: "Equal", valueText: orgId },
    { path: ["allowedRoles"], operator: "ContainsAny", valueStringArray: userRoles },
    { path: ["visibility"], operator: "Equal", valueText: "private" }
  ]
}
```

---

## Performance Metrics

- **Small TXT (100KB)**: ~0.5s (50 chunks @ 32 chunks/batch)
- **Medium CSV (500KB)**: ~1.2s (300 rows @ 32 rows/batch)
- **Large PDF (5MB)**: ~2.5s (200 sections @ 32 sections/batch)
- **Batch of 3 mixed files**: ~3-4s total

Times vary by:
- File size
- Chunk count
- Model dimension (384 vs 768)
- Batch size
- System specs (CPU/GPU)

---

## Troubleshooting

### Model Download Issues
```bash
# Pre-download models
python3 -c "from transformers import AutoModel; AutoModel.from_pretrained('Xenova/all-MiniLM-L6-v2')"
```

### Out of Memory
- Reduce batch size: `new BatchProcessor(provider, 8)`
- Use smaller model: `hf-all-minilm` instead of `hf-all-mpnet`

### Weaviate Connection Errors
```bash
# Check container
docker ps | grep weaviate
# Verify host:port in WEAVIATE_HOST env var
```

### Slow Embeddings on CPU
- Expected for the local transformer models on CPU
- Consider GPU deployment or pre-embedding service

---

## Dependencies

Exactly three packages are imported anywhere under `src/embeddings/`. The versions are the
installed ones (pinned in `backend/package.json`), not ranges:

```json
{
  "@huggingface/transformers": "4.3.2",
  "csv-parse": "6.2.1",
  "pdf-parse": "2.4.5"
}
```

| Package | Imported by | How |
| ------- | ----------- | --- |
| `@huggingface/transformers` | `providers/hugging-face-provider.ts` | `pipeline` + the `FeatureExtractionPipeline` type |
| `csv-parse` | `handlers/csv-handler.ts` | `csv-parse/sync` |
| `pdf-parse` | `handlers/pdf-handler.ts` | a dynamic `await import("pdf-parse")` inside the handler |

`pdf-parse` is imported lazily inside the handler, so it does not appear in a scan of that
file's import block; the other two are static.

The model ids still read `Xenova/all-MiniLM-L6-v2`, `Xenova/gte-small` and so on. That is
correct: `@huggingface/transformers` is the renamed successor package and resolves the
`Xenova/` model ids unchanged — and the id is persisted in collection metadata, so changing
it is a migration rather than a rename.

**No Weaviate client is listed, and none is imported here.** This folder stops at
`EmbeddedObject[]`; persistence belongs to `routes/data-import.ts`, which ensures the class
through `WeaviateService.v3Client()` and posts the objects to Weaviate's REST batch endpoint.
`weaviate-ts-client` was removed from the repository in Phase 4f, and `weaviate-client` is a
dependency of the data layer rather than of this folder — adding a client import here would
put a second writer beside the one that owns the schema.

**No `elysia` either.** Routing, auth and the multipart request belong to
`routes/data-import.ts`; this folder receives parsed files and returns chunks plus vectors,
which is what keeps it testable without a server.

---

## Next Steps

- [ ] Add image document support (OCR via Tesseract)
- [ ] Implement custom model fine-tuning for domain data
- [ ] Add streaming/chunked upload for large files
- [ ] Multi-language support in chunking
- [ ] Embedding cache layer (Redis/SQLite)
- [ ] Webhook notifications on ingestion complete

