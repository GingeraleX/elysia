# MCP #3: Repository Brain - Codebase Awareness

## 🧠 Overview

The Repository Brain MCP gives Cursor **god-like awareness** of your entire codebase, even files that are closed. It builds a searchable index of your entire repository and provides semantic code search, symbol lookup, and cross-file reference tracking.

**Unlike external services like Sourcegraph Cody, this runs completely locally and works offline.**

---

## ✨ Features

### 1. **Full-Text Code Search**
Search across your entire codebase with natural language queries.

```
@repo find all places where we save collections to Weaviate
@repo where do we handle file uploads
@repo find batch import operations
```

### 2. **Symbol Signature Lookup**
Find exact function/class signatures without opening files.

```
@repo what is the signature for createCollection in WeaviateService
@repo show me the Collection class definition
@repo find the UserTenant model
```

### 3. **Import/Export Tracking**
Track all imports and find cross-file dependencies.

```
@repo find all files that import 'auth' from next-auth
@repo where is useSession imported
@repo show all exports from lib/api.ts
```

### 4. **File Context Extraction**
Get file content with surrounding context.

```
@repo show context for WeaviateService.ts line 45
@repo get full content of auth.ts
```

### 5. **Repository Statistics**
Get insights about your codebase structure.

```
@repo show statistics
→ Total files, symbols, imports by type
```

---

## 🚀 Installation & Setup

### 1. Install Dependencies

Already included in `requirements.txt`:
- `fastapi` - Web server
- `uvicorn` - ASGI server
- `pydantic` - Data validation
- (No additional dependencies needed!)

### 2. Configure Environment

Create/update `.env` file:
```env
# Repository Brain Configuration
REPO_ROOT=D:/Enviria
REPO_MCP_PORT=3002
```

### 3. Start the Server

```bash
cd D:\Enviria\backend\mcp-server
python repo-brain.py
```

**First run will automatically index your repository:**
```
🔍 Indexing repository: D:\Enviria
  Indexed 100 files...
  Indexed 200 files...
  Indexed 300 files...
✅ Indexing complete! Indexed 350 files

🧠 Repository Brain MCP Server
📂 Repository: D:\Enviria
🚀 Starting on http://localhost:3002
```

### 4. Configure Cursor

Add to Cursor settings:
```json
{
  "cursor.mcp.servers": {
    "weaviate-inspector": {
      "command": "python",
      "args": ["D:\\Enviria\\backend\\mcp-server\\weaviate-inspector.py"],
      "env": {
        "WEAVIATE_URL": "http://localhost:8080",
        "MCP_PORT": "3001"
      }
    },
    "repo-brain": {
      "command": "python",
      "args": ["D:\\Enviria\\backend\\mcp-server\\repo-brain.py"],
      "env": {
        "REPO_ROOT": "D:\\Enviria",
        "REPO_MCP_PORT": "3002"
      }
    }
  }
}
```

---

## 📖 Usage Examples

### Example 1: Find Function Signatures

**Problem:** You're implementing a feature and need to know the exact signature of a function in another file.

**Solution:**
```
@repo what is the signature for createCollection in WeaviateService

Result:
{
  "name": "createCollection",
  "type": "function",
  "signature": "async function createCollection(tenantId: string, data: CreateCollectionInput)",
  "file": "backend/src/services/WeaviateService.ts",
  "line_number": 45,
  "preview": "async function createCollection(tenantId: string, data: CreateCollectionInput) {\n  // Validate tenant access\n  const hasAccess = await validateTenantAccess(userId, tenantId)..."
}
```

Now Cursor knows the exact signature and can generate code that uses it correctly!

---

### Example 2: Find All File Upload Handlers

**Problem:** You need to understand how file uploads are handled across your codebase.

**Solution:**
```
@repo find all places where we handle file uploads

Results:
1. backend/src/routes/upload.ts
   Line 23: "export async function handleFileUpload(req: Request) {"

2. frontend/app/api/upload/route.ts
   Line 15: "export async function POST(request: Request) {"

3. backend/elysia/preprocessing/collection.py
   Line 156: "async def process_uploaded_file(file_path: str, collection_id: str):"
```

You can now see the complete upload workflow across frontend and backend!

---

### Example 3: Track Import Dependencies

**Problem:** You're refactoring auth.js and need to know which files will be affected.

**Solution:**
```
@repo find all files that import from 'auth'

Results:
1. frontend/middleware.ts
   Line 3: import { auth } from "@/auth"

2. frontend/app/dashboard/layout.tsx
   Line 5: import { auth } from "@/auth"

3. frontend/app/api/collections/route.ts
   Line 2: import { auth } from "@/auth"

4. frontend/lib/api.ts
   Line 1: import { auth } from "@/auth"
```

Now you know exactly which files to test after your changes!

---

### Example 4: Get File Context

**Problem:** Cursor mentions a specific line in a file but you want to see the surrounding context.

**Solution:**
```
@repo show context for backend/src/services/WeaviateService.ts line 67

Result:
Line 62: }
Line 63:
Line 64: async function updateCollection(
Line 65:   tenantId: string,
Line 66:   collectionId: string,
Line 67:   data: UpdateCollectionInput ← TARGET LINE
Line 68: ) {
Line 69:   // Verify ownership
Line 70:   const existing = await getCollection(tenantId, collectionId)
Line 71:   if (!existing) {
Line 72:     throw new Error('Collection not found')
```

Perfect context for understanding what's happening!

---

## 🔍 Search Strategies

The Repository Brain uses multiple search strategies:

### 1. **Full-Text Search (FTS5)**
- Uses SQLite FTS5 for fast full-text search
- Porter stemming for better matches
- Supports natural language queries

### 2. **Symbol Index**
- Indexed functions, classes, variables
- Fast lookups by name
- Type-specific queries

### 3. **Import Graph**
- Tracks all import statements
- Module dependency tracking
- Cross-file reference finding

---

## 📊 What Gets Indexed

### Supported File Types
- `.py` - Python files
- `.ts`, `.tsx` - TypeScript files
- `.js`, `.jsx` - JavaScript files
- `.md` - Markdown files
- `.json` - JSON files
- `.prisma` - Prisma schema files

### Extracted Information

#### Python Files:
- Function definitions with parameters
- Class definitions with inheritance
- Import statements (from/import)
- Full file content

#### TypeScript/JavaScript Files:
- Function declarations
- Arrow function assignments
- Class declarations with extends
- Import/export statements
- Full file content

### Excluded Directories:
- `node_modules/`
- `__pycache__/`
- `.git/`
- `dist/`
- `build/`
- `.next/`
- `venv/`
- `env/`

---

## 🔄 Updating the Index

### Manual Re-indexing

Trigger manual re-indexing when you've added new files or made significant changes:

```bash
# Via API
curl -X POST http://localhost:3002/index

# Or restart the server
python repo-brain.py
```

### Automatic Re-indexing

The server checks for index on startup and creates one if missing.

**Pro Tip:** Add a script to re-index after major changes:

```bash
# reindex.bat (Windows)
curl -X POST http://localhost:3002/index
echo Repository re-indexed!
```

---

## 📈 Performance

### Indexing Speed
- **350 files:** ~5-10 seconds
- **1000 files:** ~20-30 seconds
- **5000 files:** ~2-3 minutes

### Search Performance
- **Full-text search:** 10-50ms
- **Symbol lookup:** 5-10ms
- **Import tracking:** 5-10ms
- **File content retrieval:** <1ms

### Storage
- **SQLite database:** ~5-10MB for 1000 files
- **Full-text index:** ~2-5MB additional

---

## 🛠️ API Endpoints

### `POST /index`
Manually trigger repository re-indexing.

### `POST /search`
Full-text code search across repository.

**Request:**
```json
{
  "query": "save collection weaviate",
  "file_types": [".ts", ".py"],
  "max_results": 10
}
```

**Response:**
```json
{
  "success": true,
  "query": "save collection weaviate",
  "num_results": 3,
  "results": [
    {
      "file": "backend/src/services/WeaviateService.ts",
      "snippet": "async function <mark>saveCollection</mark> to <mark>Weaviate</mark>...",
      "full_path": "D:/Enviria/backend/src/services/WeaviateService.ts"
    }
  ]
}
```

### `POST /signature`
Find function/class signatures.

**Request:**
```json
{
  "symbol": "createCollection",
  "file_hint": "WeaviateService"
}
```

**Response:**
```json
{
  "success": true,
  "symbol": "createCollection",
  "num_results": 1,
  "results": [
    {
      "name": "createCollection",
      "type": "function",
      "signature": "async function createCollection(tenantId: string, data: CreateCollectionInput)",
      "line_number": 45,
      "file": "backend/src/services/WeaviateService.ts",
      "preview": "async function createCollection..."
    }
  ]
}
```

### `POST /imports`
Find all imports of a module.

**Request:**
```json
{
  "module": "next-auth",
  "symbol": "auth"
}
```

**Response:**
```json
{
  "success": true,
  "module": "next-auth",
  "num_results": 5,
  "results": [
    {
      "file": "frontend/middleware.ts",
      "module": "next-auth",
      "imported": "auth",
      "alias": null,
      "line_number": 3
    }
  ]
}
```

### `POST /context`
Get file content with context.

**Request:**
```json
{
  "file_path": "backend/src/services/WeaviateService.ts",
  "line_number": 67,
  "context_lines": 5
}
```

**Response:**
```json
{
  "success": true,
  "file": "backend/src/services/WeaviateService.ts",
  "line_number": 67,
  "context": {
    "start_line": 62,
    "end_line": 72,
    "lines": [
      {"line_num": 62, "content": "}"},
      {"line_num": 67, "content": "  data: UpdateCollectionInput"},
      {"line_num": 72, "content": "  }"}
    ]
  }
}
```

### `GET /stats`
Get repository statistics.

**Response:**
```json
{
  "success": true,
  "total_files": 350,
  "total_symbols": 1247,
  "total_imports": 892,
  "files_by_extension": {
    ".ts": 180,
    ".py": 120,
    ".tsx": 30,
    ".md": 15,
    ".json": 5
  },
  "symbols_by_type": {
    "function": 687,
    "class": 234,
    "export": 189,
    "import": 137
  }
}
```

---

## 🎯 Real-World Workflows

### Workflow 1: Refactoring a Service

**Scenario:** You're refactoring `WeaviateService.ts` and need to know all dependent files.

```
Step 1: Find all imports
@repo find all files that import from 'WeaviateService'

Step 2: Check each file's usage
For each result, ask:
@repo show context for [file] line [line_number]

Step 3: Verify function signatures
@repo what is the signature for each method in WeaviateService

Step 4: Refactor with confidence
You know exactly what will break!
```

---

### Workflow 2: Adding a New Feature

**Scenario:** Implement document tagging feature.

```
Step 1: Find similar implementations
@repo find all places where we add metadata to documents

Step 2: Check related functions
@repo what is the signature for updateDocument

Step 3: Find all document-related code
@repo find all files that use Document class

Step 4: Implement with patterns
Follow the existing patterns you discovered!
```

---

### Workflow 3: Debugging Cross-File Issues

**Scenario:** A function is being called incorrectly somewhere.

```
Step 1: Find function definition
@repo what is the signature for processDocument

Step 2: Find all callers
@repo find all places where processDocument is called

Step 3: Check each call site
@repo show context for [file] line [line]

Step 4: Fix incorrect calls
You found them all!
```

---

## 🔧 Troubleshooting

### Issue: No Results from Search

**Cause:** Index not created or empty.

**Solution:**
```bash
# Re-index repository
curl -X POST http://localhost:3002/index

# Or restart server
python repo-brain.py
```

---

### Issue: Missing Files in Results

**Cause:** File extension not in `INDEXED_EXTENSIONS` or directory excluded.

**Solution:**
Edit `repo-brain.py`:
```python
INDEXED_EXTENSIONS = {'.py', '.ts', '.tsx', '.js', '.jsx', '.md', '.json', '.prisma', '.vue'}  # Add .vue
EXCLUDED_DIRS = {'node_modules', '__pycache__', '.git'}  # Remove others if needed
```

Then re-index.

---

### Issue: Slow Search

**Cause:** Large repository or complex queries.

**Solution:**
- Limit results: `max_results: 5`
- Use more specific queries
- Add file type filters: `file_types: [".ts"]`

---

## 🎉 Benefits vs. External Services

### Repository Brain (This Implementation)

✅ **Completely offline** - No external services
✅ **No API keys needed** - Fully local
✅ **Fast indexing** - 1000 files in 30 seconds
✅ **Zero cost** - Free forever
✅ **Privacy** - Code never leaves your machine
✅ **Customizable** - Edit parsing logic as needed
✅ **Integrated** - Works with other MCPs

### Sourcegraph Cody

❌ Requires external service
❌ Needs API key/account
❌ Monthly cost for private repos
❌ Code sent to external servers
❌ Less customizable
❌ Separate from other tools

---

## 📊 Comparison with Cursor's Built-in Search

| Feature | Cursor Built-in | Repository Brain MCP |
|---------|----------------|----------------------|
| Search open files | ✅ Excellent | ✅ Excellent |
| Search closed files | ⚠️ Limited | ✅ Excellent |
| Symbol lookup | ⚠️ Open files only | ✅ Entire repo |
| Import tracking | ❌ No | ✅ Yes |
| Cross-file refs | ⚠️ Limited | ✅ Yes |
| Natural language | ✅ Good | ✅ Good |
| Offline capable | ✅ Yes | ✅ Yes |
| Function signatures | ⚠️ If file open | ✅ Always |

---

## 🚀 Next Steps

1. **Start the server:**
   ```bash
   python repo-brain.py
   ```

2. **Add to Cursor settings** (see above)

3. **Test it:**
   ```
   @repo show statistics
   @repo find all functions in WeaviateService
   ```

4. **Use in development:**
   - Before refactoring: `@repo find all imports`
   - Finding patterns: `@repo find all error handling`
   - Understanding code: `@repo what is the signature for X`

---

## 📝 Summary

The Repository Brain MCP gives you:

✅ **Full codebase awareness** - Search across all files
✅ **Exact signatures** - Never guess function parameters
✅ **Dependency tracking** - Know what's connected
✅ **File context** - See surrounding code
✅ **Fast lookups** - SQLite full-text search
✅ **Offline operation** - No external services
✅ **Easy integration** - Works with Cursor out of the box

**Your codebase is now an open book!** 📖

