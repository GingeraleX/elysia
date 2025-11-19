# Embedding System - Clean Implementation

## Overview

This is a clean, working embedding pipeline with NO GraphQL complications. It uses:

- **Local embeddings**: Sentence-Transformers (MiniLM-L6-v2) - runs locally, no API calls needed
- **Weaviate**: Vector database for semantic search
- **REST API only**: No GraphQL mutations, just simple REST calls

## Architecture

```
File Upload
    ↓
RagService (chunking)
    ↓
EmbeddingService (local embeddings)
    ↓
WeaviateService (REST API insert)
    ↓
Weaviate Vector DB
```

## API Endpoints

### 1. Upload & Embed Files

**POST** `/api/embeddings/upload`

Upload a file, automatically chunk it, embed it, and store in Weaviate.

```bash
curl -X POST http://localhost:3000/api/embeddings/upload \
  -H "x-tenant-id: tenant-123" \
  -F "collectionName=my-docs" \
  -F "file=@document.txt"
```

**Headers:**
- `x-tenant-id` (required): Your tenant ID
- `x-user-id` (optional): User who is uploading

**Form Data:**
- `tenantId` (optional): If not in headers
- `collectionName` (required): Name of Weaviate collection
- `file` (required): The file to upload (TXT, CSV, JSON, PDF)

**Response:**
```json
{
  "success": true,
  "requestId": "embed-1731234567890",
  "collectionId": "coll-abc123",
  "fileName": "document.txt",
  "chunksCreated": 42,
  "embeddingsGenerated": 42,
  "insertedToWeaviate": 42,
  "failedInsertions": 0,
  "durationSeconds": "2.34"
}
```

### 2. Search Embeddings

**POST** `/api/embeddings/search`

Search semantic content by similarity.

```bash
curl -X POST http://localhost:3000/api/embeddings/search \
  -H "x-tenant-id: tenant-123" \
  -H "Content-Type: application/json" \
  -d '{
    "collectionName": "my-docs",
    "query": "What is machine learning?",
    "limit": 10
  }'
```

**Response:**
```json
{
  "success": true,
  "query": "What is machine learning?",
  "results": [
    {
      "content": "Machine learning is...",
      "fileName": "document.txt",
      "chunkIndex": 5,
      "_additional": {
        "id": "abc123",
        "distance": 0.123
      }
    }
  ],
  "count": 1
}
```

### 3. List Collections

**GET** `/api/embeddings/collections`

List all collections for a tenant.

```bash
curl -X GET http://localhost:3000/api/embeddings/collections \
  -H "x-tenant-id: tenant-123"
```

### 4. Delete Collection

**DELETE** `/api/embeddings/collections/:collectionName`

Delete a collection from Weaviate and database.

```bash
curl -X DELETE http://localhost:3000/api/embeddings/collections/my-docs \
  -H "x-tenant-id: tenant-123"
```

## Services

### EmbeddingService

Handles all embedding operations using Sentence-Transformers.

```typescript
import { embeddingService } from "./services/EmbeddingService";

// Embed texts
const vectors = await embeddingService.embed([
  "Hello world",
  "Another text"
]);

// Get model info
console.log(embeddingService.getDimension()); // 384
console.log(embeddingService.getModelName()); // Xenova/all-MiniLM-L6-v2
```

### WeaviateService

Handles Weaviate REST operations (NO GraphQL).

```typescript
import { WeaviateService } from "./services/WeaviateService";

const weaviate = new WeaviateService("http://localhost:8080");

// Create collection
await weaviate.createCollection("my-docs", 384);

// Insert objects
await weaviate.insertObjects("my-docs", [
  {
    class: "my-docs",
    properties: {
      content: "My text",
      fileName: "doc.txt"
    },
    vector: [0.123, 0.456, ...] // 384 dimensions
  }
]);

// Search
const results = await weaviate.search("my-docs", queryVector, 10);
```

### RagService

Handles file parsing and chunking.

```typescript
import { ragService } from "./services/RagService";

// Text
const textChunks = ragService.processTextFile(content, "file.txt");

// CSV
const csvChunks = ragService.processCsvFile(csvContent, "data.csv");

// JSON
const jsonChunks = ragService.processJsonFile(jsonContent, "data.json");
```

## File Type Support

| Type | Extension | Processing |
|------|-----------|------------|
| **Text** | .txt | Paragraph-aware chunking with overlap |
| **CSV** | .csv | Each row becomes a chunk |
| **JSON** | .json | Each record becomes a chunk |
| **PDF** | .pdf | TODO: Implement with pdf-parse |

## Configuration

### Environment Variables

```bash
# Weaviate
WEAVIATE_HOST=localhost:8080
WEAVIATE_URL=http://localhost:8080

# Embedding Model (built-in, no config needed)
# Uses: Xenova/all-MiniLM-L6-v2
```

### Docker Setup

The docker-compose.yml already includes Weaviate. No additional services needed!

```bash
docker-compose up
```

## How It Works

### 1. Upload & Chunk
```
File → RagService → Split into chunks based on type
  - Text: Paragraph boundaries + overlap
  - CSV: One row per chunk
  - JSON: One record per chunk
```

### 2. Embed
```
Chunks → EmbeddingService (local)
  - Load MiniLM-L6-v2 model (first call ~30s)
  - Batch embed texts (32 at a time)
  - Each text → 384-dimensional vector
```

### 3. Store
```
Chunks + Vectors → WeaviateService (REST)
  - Create collection schema
  - Batch insert via /v1/batch/objects
  - Index with HNSW algorithm
```

### 4. Search
```
Query → Embed query → Search vectors → Return similar chunks
```

## Performance

- **MiniLM-L6-v2**: Lightweight, fast (~2-5ms per text on CPU)
- **Batch processing**: 32 texts at a time for efficiency
- **Local**: No network latency for embedding, only for Weaviate
- **Vector dimension**: 384 (efficient for semantic search)

## Next Steps

1. ✅ File upload & embedding
2. ✅ Semantic search
3. ✅ Multi-tenant support
4. ⏳ PDF parsing (use pdf-parse package)
5. ⏳ Audio transcription embeddings
6. ⏳ Integration with AI agent/chat

## Troubleshooting

### "Weaviate is not responding"
- Check Docker is running: `docker ps`
- Check port 8080 is available
- Restart Weaviate: `docker-compose restart weaviate`

### "Model loading takes too long"
- First embedding call loads the model (~30s)
- Subsequent calls are fast
- Consider pre-loading in a startup hook if needed

### "Out of memory"
- Reduce batch size in EmbeddingService
- Process files in smaller chunks

### "Search returns no results"
- Check collection exists: `GET /api/embeddings/collections`
- Verify documents were inserted (check response count)
- Try broader search queries first
- Check query is properly embedded

## Migration from Old System

The old embedding system used GraphQL mutations which were problematic. This new system:

- ✅ Uses pure REST API for Weaviate
- ✅ Local embeddings (no external API dependency)
- ✅ Clean, modular service architecture
- ✅ Proper error handling
- ✅ Multi-tenant by default
- ✅ No GraphQL complications

You can run both systems in parallel during migration. Eventually deprecate the old `/api/import/*` routes.

