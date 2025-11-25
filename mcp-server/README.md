# Complete MCP Suite for Enviria - 3 Servers

This directory contains **three MCP (Model Context Protocol) servers** that supercharge Cursor AI with comprehensive context about your application:

## 🔍 MCP #1: Database Inspector (`weaviate-inspector.py`)
Real-time access to inspect your Weaviate database, enabling accurate code generation with exact field names and live data structure.

## 🔬 MCP #2: Vector Debugging Toolkit (`weaviate-inspector.py`)
Direct insight into your RAG pipeline: embeddings, chunking, and similarity search. Debug why queries return certain results in real-time.

## 🧠 MCP #3: Repository Brain (`repo-brain.py`)
Complete codebase awareness. Search across all files (even closed ones), find function signatures, track imports, and get cross-file context.

## Installation

### 1. Install Dependencies

```bash
cd backend/mcp-server
pip install -r requirements.txt
```

Or install manually:
```bash
pip install fastapi uvicorn weaviate-client pydantic sentence-transformers openai numpy
```

Dependencies include:
- `fastapi` + `uvicorn` - Web server
- `weaviate-client` - Weaviate database client
- `pydantic` - Request/response validation
- `sentence-transformers` - Local embedding models (optional)
- `openai` - OpenAI embeddings (optional, requires API key)
- `numpy` - Vector operations

### 2. Configure Environment Variables

Create `.env` file in `backend/mcp-server/`:

```env
# Required
WEAVIATE_URL=http://localhost:8080
MCP_PORT=3001

# Optional
WEAVIATE_API_KEY=your_api_key_if_needed
OPENAI_API_KEY=your_openai_key_for_embeddings

# Note: If OPENAI_API_KEY is not set, the server will use 
# sentence-transformers for local embedding generation
```

### 3. Start the MCP Server

```bash
# From backend/mcp-server/
python weaviate-inspector.py
```

Or run in background:
```bash
# Windows
start /B python weaviate-inspector.py

# Linux/Mac
python weaviate-inspector.py &
```

## Cursor Configuration

### Option A: Cursor Settings JSON

Add to Cursor settings (`File > Preferences > Settings > Cursor > MCP Servers`):

```json
{
  "cursor.mcp.servers": {
    "weaviate-db": {
      "command": "python",
      "args": ["D:\\Enviria\\backend\\mcp-server\\weaviate-inspector.py"],
      "env": {
        "WEAVIATE_URL": "http://localhost:8080",
        "MCP_PORT": "3001"
      }
    }
  }
}
```

### Option B: Workspace Settings

Create `.vscode/settings.json` in workspace root:

```json
{
  "cursor.mcp.servers": {
    "weaviate-db": {
      "command": "python",
      "args": ["${workspaceFolder}/backend/mcp-server/weaviate-inspector.py"],
      "env": {
        "WEAVIATE_URL": "http://localhost:8080",
        "MCP_PORT": "3001"
      }
    }
  }
}
```

## Usage in Cursor

Once configured, use `@db` prefix in Cursor chat:

### List All Classes
```
@db list all classes
```
**Result:** Returns all Weaviate class names (TenantConfig, Collection, Document, etc.)

### Get Class Schema
```
@db show me the schema for TenantConfig
```
**Result:** Returns all properties with their data types and descriptions

### Get Specific Object
```
@db get the Collection object with id 'abc-123'
```
**Result:** Returns the full object with all properties

### Get Object with Tenant Validation
```
@db get Collection 'abc-123' for tenant 'tenant-456'
```
**Result:** Returns object if tenant matches, error if mismatch

### Query Objects by Tenant
```
@db query Collections for tenant 'tenant-123'
```
**Result:** Returns up to 10 Collections for that tenant

### Query with Specific Properties
```
@db query Documents for tenant 'tenant-123' with properties 'filename,content'
```
**Result:** Returns only specified properties

### Get Class Statistics
```
@db stats for Documents in tenant 'tenant-123'
```
**Result:** Returns count of documents for that tenant

### Get Tenant Summary
```
@db summary for tenant 'tenant-123'
```
**Result:** Returns object counts for all classes for that tenant

## API Endpoints

The MCP server exposes these endpoints:

- `GET /` - Health check
- `GET /classes` - List all Weaviate classes
- `GET /schema/{class_name}` - Get schema for specific class
- `GET /object/{class_name}/{object_id}` - Get object by ID
- `GET /query/{class_name}?tenant_id=X` - Query objects by tenant
- `GET /stats/{class_name}?tenant_id=X` - Get class statistics
- `GET /tenant/{tenant_id}/summary` - Get tenant data summary

## Benefits

### 1. Zero Hallucinations
Cursor sees exact field names from your live Weaviate schema, eliminating guesswork.

**Before:**
```python
# Cursor might hallucinate field names
results = client.query.get("Collection", ["name", "desc", "items"])  # ❌ Wrong fields
```

**After:**
```
You: @db show schema for Collection
Cursor sees: name, description, document_count, embedding_model, chunk_size...

# Cursor generates accurate code
results = client.query.get("Collection", ["name", "description", "document_count"])  # ✅ Correct
```

### 2. Live Data Inspection
Check actual data without leaving Cursor.

```
You: @db get TenantConfig 'config-123' for tenant 'tenant-456'
Result: Shows full config with model_provider, agent_style, etc.
```

### 3. Tenant Validation
Verify tenant isolation is working correctly.

```
You: @db query Documents for tenant 'test-tenant'
Result: Shows only documents for that tenant
```

### 4. Quick Debugging
Inspect data structure during development.

```
You: @db summary for tenant 'tenant-123'
Result: 
{
  "TenantConfig": 2,
  "Collection": 5,
  "Document": 127,
  "Conversation": 8,
  "Message": 43
}
```

## Vector Debugging Toolkit Usage (MCP #2)

### Chunk Text
```
@vector chunk this text: "Your long document text here that needs to be split into smaller chunks for processing..."
```
**Result:** Returns chunks with metadata (index, start/end positions, length)

**Custom chunking:**
```
POST /vector/chunk
{
  "text": "your text",
  "chunk_size": 1000,
  "chunk_overlap": 100
}
```

### Get Text Embedding
```
@vector get embedding for "sample query text"
```
**Result:** Returns embedding vector (384 or 1536 dimensions depending on model)

**With specific model:**
```
POST /vector/embed
{
  "text": "your text",
  "model": "text-embedding-3-small"  // OpenAI
  // OR
  "model": "sentence-transformers/all-MiniLM-L6-v2"  // Local
}
```

### Find Similar Documents (Killer Feature!)
```
@vector for tenant 't-123', find 3 documents in 'Document' class similar to "quarterly financial report"
```
**Result:** Returns top 3 most similar documents with similarity scores

**API format:**
```
POST /vector/similar
{
  "text": "search query",
  "class_name": "Document",
  "tenant_id": "tenant-123",
  "k": 3,
  "properties": ["content", "filename", "metadata"]
}
```

### Chunk and Embed (Full Pipeline Test)
```
@vector chunk and embed this text: "Test how my document will be processed before storage..."
```
**Result:** Shows how text is chunked and each chunk embedded

### Debug Complete Retrieval Pipeline
```
@vector debug retrieval for query "sales report Q4" in tenant "t-123" class "Document"
```
**Result:** Complete debug info including:
- Query embedding details
- Search parameters
- All matching documents with similarity scores
- Distance metrics

## API Endpoints (Complete Reference)

### Database Inspection (MCP #1)
- `GET /` - Health check
- `GET /classes` - List all Weaviate classes
- `GET /schema/{class_name}` - Get schema for specific class
- `GET /object/{class_name}/{object_id}` - Get object by ID
- `GET /query/{class_name}?tenant_id=X` - Query objects by tenant
- `GET /stats/{class_name}?tenant_id=X` - Get class statistics
- `GET /tenant/{tenant_id}/summary` - Get tenant data summary

### Vector Debugging (MCP #2)
- `POST /vector/chunk` - Chunk text with overlap
- `POST /vector/embed` - Get embedding for text
- `POST /vector/similar` - Find similar documents (semantic search)
- `POST /vector/chunk-and-embed` - Chunk + embed pipeline test
- `POST /vector/debug-retrieval` - Complete RAG debugging

## Benefits

### MCP #1: Database Inspection

#### 1. Zero Hallucinations
Cursor sees exact field names from your live Weaviate schema.

**Before:**
```python
# Cursor might hallucinate field names
results = client.query.get("Collection", ["name", "desc", "items"])  # ❌ Wrong
```

**After:**
```
You: @db show schema for Collection
Cursor: Shows exact fields: name, description, document_count, embedding_model...

# Cursor generates accurate code
results = client.query.get("Collection", ["name", "description", "document_count"])  # ✅
```

#### 2. Live Data Inspection
```
@db get TenantConfig 'config-123' for tenant 'tenant-456'
→ Shows full config with all actual values
```

#### 3. Tenant Validation
```
@db query Documents for tenant 'test-tenant'
→ Verifies tenant isolation is working
```

### MCP #2: Vector Debugging

#### 1. Debug Irrelevant Results
```
@vector debug retrieval for query "sales report" in tenant "t-123"
→ See exactly why certain documents are being returned
→ Check similarity scores and distances
→ Identify if embeddings are the problem
```

#### 2. Test Chunking Strategy
```
@vector chunk this text: "[long document]"
→ See how text is split before storage
→ Verify chunk sizes and overlaps
→ Tune chunking parameters
```

#### 3. Compare Embedding Models
```
# Test with OpenAI
POST /vector/embed {"text": "test", "model": "text-embedding-3-small"}

# Test with local model
POST /vector/embed {"text": "test", "model": "sentence-transformers/all-MiniLM-L6-v2"}

→ Compare embedding dimensions and quality
```

#### 4. Validate RAG Pipeline
```
@vector chunk and embed this text: "[sample document]"
→ Test the complete ingestion pipeline
→ Verify embeddings are generated correctly
→ Check chunk quality before storage
```

## Example Workflows

### Workflow 1: Fix Irrelevant Search Results

**Problem:** Users complaining that search returns wrong documents.

```
1. @vector debug retrieval for query "sales report Q4 2024" in tenant "company-xyz"
   → See what's actually being retrieved

2. @vector get embedding for "sales report Q4 2024"
   → Check the query embedding

3. @db query Documents for tenant "company-xyz" with properties "filename,content"
   → Inspect actual document content

4. Diagnose:
   - Are documents missing embeddings?
   - Is chunk size too large/small?
   - Is the query too vague?
   - Wrong embedding model?

5. Fix and test again with @vector debug retrieval
```

### Workflow 2: Optimize Chunking

**Goal:** Find optimal chunk size for your documents.

```
1. @vector chunk this text with size 256: "[sample document]"
2. @vector chunk this text with size 512: "[same document]"
3. @vector chunk this text with size 1024: "[same document]"

Compare results:
- Too small chunks (256) → Loss of context
- Too large chunks (1024) → Too much irrelevant content
- Just right (512) → Good balance

4. Update your chunking strategy in code
```

### Workflow 3: New Feature Development

**Scenario:** Add semantic search to collections.

```
1. @db show schema for Collection
   → Get exact field names

2. @db query Collections for tenant 'test-tenant'
   → See sample data structure

3. @vector find similar to "machine learning datasets" in tenant "test-tenant" class "Collection"
   → Test semantic search works

4. Ask Cursor: "Write a function that does semantic search on collections"
   → Cursor generates code with correct fields and tenant filtering

5. @vector debug retrieval to verify implementation
```

## Example Workflow

### Scenario: Adding a new feature to query user's collections

1. **Check schema:**
   ```
   @db show schema for Collection
   ```
   Cursor now knows exact fields: `name`, `description`, `document_count`, `tenant_id`, etc.

2. **Inspect sample data:**
   ```
   @db query Collections for tenant 'your-test-tenant' limit 1
   ```
   Cursor sees actual data structure.

3. **Generate code:**
   ```
   Write a Python function to query all collections for a tenant and return their names and document counts
   ```
   Cursor generates:
   ```python
   def get_tenant_collections(client, tenant_id: str):
       results = client.query.get(
           "Collection",
           ["name", "document_count", "tenant_id"]
       ).with_where({
           "path": ["tenant_id"],
           "operator": "Equal",
           "valueString": tenant_id
       }).do()
       
       collections = results["data"]["Get"]["Collection"]
       return [
           {"name": c["name"], "document_count": c["document_count"]}
           for c in collections
       ]
   ```

4. **Verify:**
   ```
   @db stats for Collection in tenant 'your-test-tenant'
   ```
   Confirms the query will work.

## Troubleshooting

### MCP Server Won't Start
- Check Python version (3.8+)
- Verify all dependencies installed: `pip install -r requirements.txt`
- Check port 3001 is not in use: `netstat -an | findstr 3001`

### Cursor Can't Connect
- Ensure MCP server is running
- Check Cursor settings JSON is correct
- Restart Cursor after configuration changes

### Weaviate Connection Errors
- Verify Weaviate is running: `docker ps`
- Check WEAVIATE_URL is correct
- Test connection: `curl http://localhost:8080/v1/schema`

### No Data Returned
- Verify tenant_id is correct
- Check objects exist: `@db summary for tenant 'your-tenant-id'`
- Ensure tenant_id property exists in schema

## Security Notes

- MCP server runs locally only (not exposed to internet)
- Read-only access to Weaviate (no mutations)
- Tenant validation enforced on queries
- Suitable for development environments only

## Advanced Usage

### Custom Queries
The MCP server can be extended with custom endpoints. Add to `weaviate-inspector.py`:

```python
@app.get("/custom/my-query")
async def my_custom_query(tenant_id: str):
    # Your custom logic
    return {"result": "data"}
```

### Integration with CI/CD
Start MCP server in test environments for AI-assisted test generation.

### Team Sharing
Share the same MCP configuration across team via workspace settings.

