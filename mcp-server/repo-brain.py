"""
Repository Brain MCP Server (MCP #3)

Codebase awareness and semantic search across your entire repository.
Works completely offline, no external services required.

This MCP provides:
- Repository-wide code search (semantic and keyword)
- Function/class signature lookup
- Symbol finding (imports, exports, definitions)
- Cross-file reference tracking
- Code context extraction

Usage in Cursor:
  @repo find all places where we save collections to Weaviate
  @repo what is the signature for createCollection in WeaviateService
  @repo find all files that import 'auth' from next-auth
  @repo show me all API routes that handle file uploads
"""

import ast
import os
import re
import sqlite3
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

app = FastAPI(
    title="Repository Brain MCP",
    description="Codebase awareness and semantic search for Cursor AI",
    version="1.0.0",
)

# CORS for local development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configuration
REPO_ROOT = os.getenv(
    "REPO_ROOT", os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
)
DB_PATH = os.path.join(os.path.dirname(__file__), "repo_index.db")
INDEXED_EXTENSIONS = {".py", ".ts", ".tsx", ".js", ".jsx", ".md", ".json", ".prisma"}
EXCLUDED_DIRS = {"node_modules", "__pycache__", ".git", "dist", "build", ".next", "venv", "env"}

# ==========================================
# Request/Response Models
# ==========================================


class SearchRequest(BaseModel):
    query: str
    file_types: list[str] | None = None
    max_results: int = 10


class SignatureRequest(BaseModel):
    symbol: str
    file_hint: str | None = None


class ImportRequest(BaseModel):
    module: str
    symbol: str | None = None


class FileContextRequest(BaseModel):
    file_path: str
    line_number: int | None = None
    context_lines: int = 5


# ==========================================
# Database Setup
# ==========================================


def init_database():
    """Initialize SQLite database for code indexing"""
    conn = sqlite3.connect(DB_PATH)
    cursor = conn.cursor()

    # Files table
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT UNIQUE NOT NULL,
            extension TEXT,
            size INTEGER,
            last_modified REAL,
            indexed_at REAL
        )
    """)

    # Symbols table (functions, classes, variables)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS symbols (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id INTEGER,
            name TEXT NOT NULL,
            type TEXT,  -- 'function', 'class', 'variable', 'export', 'import'
            signature TEXT,
            line_number INTEGER,
            content TEXT,
            FOREIGN KEY (file_id) REFERENCES files(id)
        )
    """)

    # Imports table
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS imports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id INTEGER,
            module TEXT NOT NULL,
            imported_name TEXT,
            alias TEXT,
            line_number INTEGER,
            FOREIGN KEY (file_id) REFERENCES files(id)
        )
    """)

    # Full text search table
    cursor.execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS code_search USING fts5(
            file_path,
            content,
            tokenize='porter'
        )
    """)

    # Create indexes
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_symbols_type ON symbols(type)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_imports_module ON imports(module)")

    conn.commit()
    conn.close()


# ==========================================
# Code Parsing Functions
# ==========================================


def parse_python_file(file_path: str, content: str) -> dict[str, list[dict]]:
    """Parse Python file and extract symbols"""
    symbols = []
    imports = []

    try:
        tree = ast.parse(content)

        for node in ast.walk(tree):
            # Functions
            if isinstance(node, ast.FunctionDef):
                args = [arg.arg for arg in node.args.args]
                signature = f"def {node.name}({', '.join(args)})"
                symbols.append(
                    {
                        "name": node.name,
                        "type": "function",
                        "signature": signature,
                        "line_number": node.lineno,
                        "content": ast.get_source_segment(content, node)[:500]
                        if hasattr(ast, "get_source_segment")
                        else "",
                    }
                )

            # Classes
            elif isinstance(node, ast.ClassDef):
                bases = [base.id for base in node.bases if isinstance(base, ast.Name)]
                signature = (
                    f"class {node.name}({', '.join(bases)})" if bases else f"class {node.name}"
                )
                symbols.append(
                    {
                        "name": node.name,
                        "type": "class",
                        "signature": signature,
                        "line_number": node.lineno,
                        "content": ast.get_source_segment(content, node)[:500]
                        if hasattr(ast, "get_source_segment")
                        else "",
                    }
                )

            # Imports
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    imports.append(
                        {
                            "module": alias.name,
                            "imported_name": alias.name,
                            "alias": alias.asname,
                            "line_number": node.lineno,
                        }
                    )

            elif isinstance(node, ast.ImportFrom):
                module = node.module or ""
                for alias in node.names:
                    imports.append(
                        {
                            "module": module,
                            "imported_name": alias.name,
                            "alias": alias.asname,
                            "line_number": node.lineno,
                        }
                    )

    except SyntaxError as e:
        print(f"Syntax error in {file_path}: {e}")

    return {"symbols": symbols, "imports": imports}


def parse_typescript_file(file_path: str, content: str) -> dict[str, list[dict]]:
    """Parse TypeScript/JavaScript file and extract symbols (regex-based)"""
    symbols = []
    imports = []
    lines = content.split("\n")

    # Function declarations
    func_pattern = r"^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\((.*?)\)"
    # Arrow functions
    arrow_pattern = r"^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\((.*?)\)\s*=>"
    # Class declarations
    class_pattern = r"^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?"
    # Imports
    import_pattern = r'^import\s+(?:{([^}]+)}|(\w+))\s+from\s+[\'"]([^\'"]+)[\'"]'
    # Export statements
    export_pattern = r"^export\s+(?:const|let|var|function|class|interface|type)\s+(\w+)"

    for i, line in enumerate(lines, 1):
        # Functions
        match = re.search(func_pattern, line)
        if match:
            name, params = match.groups()
            symbols.append(
                {
                    "name": name,
                    "type": "function",
                    "signature": f"function {name}({params})",
                    "line_number": i,
                    "content": line[:500],
                }
            )

        # Arrow functions
        match = re.search(arrow_pattern, line)
        if match:
            name, params = match.groups()
            symbols.append(
                {
                    "name": name,
                    "type": "function",
                    "signature": f"const {name} = ({params}) =>",
                    "line_number": i,
                    "content": line[:500],
                }
            )

        # Classes
        match = re.search(class_pattern, line)
        if match:
            name, base = match.groups()
            signature = f"class {name} extends {base}" if base else f"class {name}"
            symbols.append(
                {
                    "name": name,
                    "type": "class",
                    "signature": signature,
                    "line_number": i,
                    "content": line[:500],
                }
            )

        # Imports
        match = re.search(import_pattern, line)
        if match:
            named_imports, default_import, module = match.groups()

            if named_imports:
                for imp in named_imports.split(","):
                    imp = imp.strip()
                    if " as " in imp:
                        name, alias = imp.split(" as ")
                        imports.append(
                            {
                                "module": module,
                                "imported_name": name.strip(),
                                "alias": alias.strip(),
                                "line_number": i,
                            }
                        )
                    else:
                        imports.append(
                            {
                                "module": module,
                                "imported_name": imp,
                                "alias": None,
                                "line_number": i,
                            }
                        )

            if default_import:
                imports.append(
                    {
                        "module": module,
                        "imported_name": default_import,
                        "alias": None,
                        "line_number": i,
                    }
                )

        # Exports
        match = re.search(export_pattern, line)
        if match:
            name = match.group(1)
            symbols.append(
                {
                    "name": name,
                    "type": "export",
                    "signature": line.strip(),
                    "line_number": i,
                    "content": line[:500],
                }
            )

    return {"symbols": symbols, "imports": imports}


def should_index_file(file_path: str) -> bool:
    """Check if file should be indexed"""
    path = Path(file_path)

    # Check extension
    if path.suffix not in INDEXED_EXTENSIONS:
        return False

    # Check if in excluded directory
    parts = path.parts
    for part in parts:
        if part in EXCLUDED_DIRS:
            return False

    return True


def index_file(file_path: str, conn: sqlite3.Connection) -> bool:
    """Index a single file"""
    try:
        with open(file_path, encoding="utf-8") as f:
            content = f.read()

        # Get file stats
        stat = os.stat(file_path)
        rel_path = os.path.relpath(file_path, REPO_ROOT)
        ext = Path(file_path).suffix

        cursor = conn.cursor()

        # Insert or update file record
        cursor.execute(
            """
            INSERT OR REPLACE INTO files (path, extension, size, last_modified, indexed_at)
            VALUES (?, ?, ?, ?, ?)
        """,
            (rel_path, ext, stat.st_size, stat.st_mtime, datetime.now().timestamp()),
        )

        file_id = cursor.lastrowid

        # Delete old symbols and imports
        cursor.execute("DELETE FROM symbols WHERE file_id = ?", (file_id,))
        cursor.execute("DELETE FROM imports WHERE file_id = ?", (file_id,))

        # Parse file based on extension
        if ext == ".py":
            parsed = parse_python_file(file_path, content)
        elif ext in {".ts", ".tsx", ".js", ".jsx"}:
            parsed = parse_typescript_file(file_path, content)
        else:
            parsed = {"symbols": [], "imports": []}

        # Insert symbols
        for symbol in parsed["symbols"]:
            cursor.execute(
                """
                INSERT INTO symbols (file_id, name, type, signature, line_number, content)
                VALUES (?, ?, ?, ?, ?, ?)
            """,
                (
                    file_id,
                    symbol["name"],
                    symbol["type"],
                    symbol["signature"],
                    symbol["line_number"],
                    symbol["content"],
                ),
            )

        # Insert imports
        for imp in parsed["imports"]:
            cursor.execute(
                """
                INSERT INTO imports (file_id, module, imported_name, alias, line_number)
                VALUES (?, ?, ?, ?, ?)
            """,
                (file_id, imp["module"], imp["imported_name"], imp["alias"], imp["line_number"]),
            )

        # Insert into full-text search
        cursor.execute(
            """
            INSERT OR REPLACE INTO code_search (file_path, content)
            VALUES (?, ?)
        """,
            (rel_path, content),
        )

        conn.commit()
        return True

    except Exception as e:
        print(f"Error indexing {file_path}: {e}")
        return False


def index_repository():
    """Index entire repository"""
    conn = sqlite3.connect(DB_PATH)
    indexed_count = 0

    print(f"🔍 Indexing repository: {REPO_ROOT}")

    for root, dirs, files in os.walk(REPO_ROOT):
        # Filter out excluded directories
        dirs[:] = [d for d in dirs if d not in EXCLUDED_DIRS]

        for file in files:
            file_path = os.path.join(root, file)
            if should_index_file(file_path):
                if index_file(file_path, conn):
                    indexed_count += 1
                    if indexed_count % 100 == 0:
                        print(f"  Indexed {indexed_count} files...")

    conn.close()
    print(f"✅ Indexing complete! Indexed {indexed_count} files")
    return indexed_count


# ==========================================
# API Endpoints
# ==========================================


@app.get("/")
async def root():
    """Health check endpoint"""
    conn = sqlite3.connect(DB_PATH)
    cursor = conn.cursor()

    cursor.execute("SELECT COUNT(*) FROM files")
    file_count = cursor.fetchone()[0]

    cursor.execute("SELECT COUNT(*) FROM symbols")
    symbol_count = cursor.fetchone()[0]

    conn.close()

    return {
        "name": "Repository Brain MCP",
        "version": "1.0.0",
        "status": "running",
        "repo_root": REPO_ROOT,
        "indexed_files": file_count,
        "indexed_symbols": symbol_count,
    }


@app.post("/index")
async def trigger_indexing():
    """Manually trigger repository indexing"""
    try:
        count = index_repository()
        return {"success": True, "message": f"Successfully indexed {count} files"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.post("/search")
async def search_code(request: SearchRequest):
    """
    Search code across repository

    Example: @repo find all places where we save collections to Weaviate
    """
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()

        # Full-text search
        cursor.execute(
            """
            SELECT file_path, snippet(code_search, 1, '<mark>', '</mark>', '...', 64) as snippet
            FROM code_search
            WHERE content MATCH ?
            LIMIT ?
        """,
            (request.query, request.max_results),
        )

        results = []
        for row in cursor.fetchall():
            file_path, snippet = row
            results.append(
                {
                    "file": file_path,
                    "snippet": snippet,
                    "full_path": os.path.join(REPO_ROOT, file_path),
                }
            )

        conn.close()

        return {
            "success": True,
            "query": request.query,
            "num_results": len(results),
            "results": results,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.post("/signature")
async def find_signature(request: SignatureRequest):
    """
    Find function/class signature

    Example: @repo what is the signature for createCollection in WeaviateService
    """
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()

        query = """
            SELECT s.name, s.type, s.signature, s.line_number, s.content, f.path
            FROM symbols s
            JOIN files f ON s.file_id = f.id
            WHERE s.name LIKE ?
        """
        params = [f"%{request.symbol}%"]

        if request.file_hint:
            query += " AND f.path LIKE ?"
            params.append(f"%{request.file_hint}%")

        query += " ORDER BY s.name"

        cursor.execute(query, params)

        results = []
        for row in cursor.fetchall():
            name, sym_type, signature, line_num, content, file_path = row
            results.append(
                {
                    "name": name,
                    "type": sym_type,
                    "signature": signature,
                    "line_number": line_num,
                    "file": file_path,
                    "full_path": os.path.join(REPO_ROOT, file_path),
                    "preview": content[:200],
                }
            )

        conn.close()

        return {
            "success": True,
            "symbol": request.symbol,
            "num_results": len(results),
            "results": results,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.post("/imports")
async def find_imports(request: ImportRequest):
    """
    Find all files that import a module

    Example: @repo find all files that import 'auth' from next-auth
    """
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()

        query = """
            SELECT i.module, i.imported_name, i.alias, i.line_number, f.path
            FROM imports i
            JOIN files f ON i.file_id = f.id
            WHERE i.module LIKE ?
        """
        params = [f"%{request.module}%"]

        if request.symbol:
            query += " AND i.imported_name LIKE ?"
            params.append(f"%{request.symbol}%")

        cursor.execute(query, params)

        results = []
        for row in cursor.fetchall():
            module, imported_name, alias, line_num, file_path = row
            results.append(
                {
                    "file": file_path,
                    "module": module,
                    "imported": imported_name,
                    "alias": alias,
                    "line_number": line_num,
                    "full_path": os.path.join(REPO_ROOT, file_path),
                }
            )

        conn.close()

        return {
            "success": True,
            "module": request.module,
            "num_results": len(results),
            "results": results,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.post("/context")
async def get_file_context(request: FileContextRequest):
    """
    Get file content with context around specific line

    Example: @repo show context for WeaviateService.ts line 45
    """
    try:
        file_path = os.path.join(REPO_ROOT, request.file_path)

        if not os.path.exists(file_path):
            raise HTTPException(status_code=404, detail="File not found")

        with open(file_path, encoding="utf-8") as f:
            lines = f.readlines()

        if request.line_number:
            start = max(0, request.line_number - request.context_lines - 1)
            end = min(len(lines), request.line_number + request.context_lines)
            context_lines = lines[start:end]

            return {
                "success": True,
                "file": request.file_path,
                "line_number": request.line_number,
                "context": {
                    "start_line": start + 1,
                    "end_line": end,
                    "lines": [
                        {"line_num": i + start + 1, "content": line.rstrip()}
                        for i, line in enumerate(context_lines)
                    ],
                },
            }
        else:
            return {
                "success": True,
                "file": request.file_path,
                "total_lines": len(lines),
                "content": "".join(lines),
            }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.get("/stats")
async def get_stats():
    """Get repository indexing statistics"""
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()

        cursor.execute("SELECT COUNT(*) FROM files")
        file_count = cursor.fetchone()[0]

        cursor.execute("SELECT COUNT(*) FROM symbols")
        symbol_count = cursor.fetchone()[0]

        cursor.execute("SELECT COUNT(*) FROM imports")
        import_count = cursor.fetchone()[0]

        cursor.execute("""
            SELECT extension, COUNT(*) as count
            FROM files
            GROUP BY extension
            ORDER BY count DESC
        """)
        files_by_ext = {row[0]: row[1] for row in cursor.fetchall()}

        cursor.execute("""
            SELECT type, COUNT(*) as count
            FROM symbols
            GROUP BY type
            ORDER BY count DESC
        """)
        symbols_by_type = {row[0]: row[1] for row in cursor.fetchall()}

        conn.close()

        return {
            "success": True,
            "total_files": file_count,
            "total_symbols": symbol_count,
            "total_imports": import_count,
            "files_by_extension": files_by_ext,
            "symbols_by_type": symbols_by_type,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


if __name__ == "__main__":
    import uvicorn

    # Initialize database
    init_database()

    # Check if index exists
    if not os.path.exists(DB_PATH) or os.path.getsize(DB_PATH) < 1024:
        print("No index found. Indexing repository...")
        index_repository()

    port = int(os.getenv("REPO_MCP_PORT", "3002"))

    print("\n🧠 Repository Brain MCP Server")
    print(f"📂 Repository: {REPO_ROOT}")
    print(f"🚀 Starting on http://localhost:{port}")
    print("\nUsage in Cursor:")
    print("  @repo find all places where we save collections to Weaviate")
    print("  @repo what is the signature for createCollection")
    print("  @repo find all files that import 'auth' from next-auth")
    print("  @repo show context for WeaviateService.ts line 45")

    uvicorn.run(app, host="0.0.0.0", port=port)
