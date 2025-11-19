"""
Weaviate Database Inspector + Vector Debugging Toolkit MCP Server

This MCP server provides Cursor with:
1. Live access to inspect Weaviate database schema and data
2. Vector debugging tools for RAG pipeline (embeddings, chunking, similarity search)

Usage in Cursor:
  # Database Inspection (MCP #1)
  @db show me the schema for the 'TenantConfig' class
  @db get the Collection object with id 'abc-123' and tenant 'tenant-456'
  @db list all Weaviate classes
  
  # Vector Debugging (MCP #2)
  @vector chunk this text: "Your long text here..."
  @vector find similar documents to "search query" in tenant "tenant-123"
  @vector get embedding for "sample text"
"""

import os
import json
from typing import Optional, List, Dict, Any
from fastapi import FastAPI, HTTPException, Query, Body
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import weaviate
from weaviate import Client

app = FastAPI(
    title="Weaviate Inspector + Vector Debugging MCP",
    description="Real-time Weaviate database inspection and RAG pipeline debugging for Cursor AI",
    version="2.0.0"
)

# CORS for local development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Initialize Weaviate client
WEAVIATE_URL = os.getenv("WEAVIATE_URL", "http://localhost:8080")
WEAVIATE_API_KEY = os.getenv("WEAVIATE_API_KEY", "")

def get_client() -> Client:
    """Get Weaviate client instance"""
    if WEAVIATE_API_KEY:
        auth_config = weaviate.AuthApiKey(api_key=WEAVIATE_API_KEY)
        client = weaviate.Client(url=WEAVIATE_URL, auth_client_secret=auth_config)
    else:
        client = weaviate.Client(url=WEAVIATE_URL)
    return client


# ==========================================
# Request/Response Models for Vector Toolkit
# ==========================================

class ChunkRequest(BaseModel):
    text: str
    chunk_size: int = 500
    chunk_overlap: int = 50

class EmbeddingRequest(BaseModel):
    text: str
    model: str = "sentence-transformers/all-MiniLM-L6-v2"

class SimilarityRequest(BaseModel):
    text: str
    class_name: str
    tenant_id: str
    k: int = 3
    properties: Optional[List[str]] = None


# ==========================================
# Vector Debugging Helper Functions (MCP #2)
# ==========================================

def chunk_text_simple(text: str, chunk_size: int = 500, overlap: int = 50) -> List[Dict[str, Any]]:
    """
    Simple character-based text chunking with overlap.
    Returns list of chunks with metadata.
    """
    if not text or chunk_size <= 0:
        return []
    
    chunks = []
    start = 0
    chunk_index = 0
    
    while start < len(text):
        end = start + chunk_size
        chunk_text = text[start:end]
        
        chunks.append({
            "chunk_index": chunk_index,
            "text": chunk_text,
            "start_char": start,
            "end_char": min(end, len(text)),
            "length": len(chunk_text)
        })
        
        chunk_index += 1
        start = end - overlap
        
        if start >= len(text):
            break
    
    return chunks


def get_embedding_from_openai(text: str, model: str = "text-embedding-3-small") -> List[float]:
    """
    Get embedding using OpenAI API.
    Requires OPENAI_API_KEY environment variable.
    """
    try:
        from openai import OpenAI
        
        client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"))
        response = client.embeddings.create(
            input=text,
            model=model
        )
        return response.data[0].embedding
    except ImportError:
        raise HTTPException(
            status_code=500,
            detail="OpenAI library not installed. Run: pip install openai"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"OpenAI API error: {str(e)}"
        )


def get_embedding_from_sentence_transformers(text: str, model_name: str = "sentence-transformers/all-MiniLM-L6-v2") -> List[float]:
    """
    Get embedding using sentence-transformers (local).
    Requires sentence-transformers library.
    """
    try:
        from sentence_transformers import SentenceTransformer
        
        # Cache model in memory
        if not hasattr(get_embedding_from_sentence_transformers, 'models'):
            get_embedding_from_sentence_transformers.models = {}
        
        if model_name not in get_embedding_from_sentence_transformers.models:
            get_embedding_from_sentence_transformers.models[model_name] = SentenceTransformer(model_name)
        
        model = get_embedding_from_sentence_transformers.models[model_name]
        embedding = model.encode(text)
        return embedding.tolist()
    except ImportError:
        raise HTTPException(
            status_code=500,
            detail="sentence-transformers library not installed. Run: pip install sentence-transformers"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Sentence transformer error: {str(e)}"
        )


@app.get("/")
async def root():
    """Health check endpoint"""
    return {
        "name": "Weaviate Inspector + Vector Debugging MCP",
        "version": "2.0.0",
        "status": "running",
        "weaviate_url": WEAVIATE_URL,
        "features": {
            "database_inspection": True,
            "vector_debugging": True,
            "embedding_providers": ["openai", "sentence-transformers"],
            "chunking": True,
            "similarity_search": True
        }
    }


@app.get("/classes")
async def list_classes():
    """
    List all Weaviate classes (schemas)
    
    Example: @db list all classes
    """
    try:
        client = get_client()
        schema = client.schema.get()
        classes = [cls["class"] for cls in schema.get("classes", [])]
        
        return {
            "success": True,
            "classes": classes,
            "count": len(classes)
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/schema/{class_name}")
async def get_schema(class_name: str):
    """
    Get detailed schema for a specific Weaviate class
    
    Example: @db show me the schema for TenantConfig
    """
    try:
        client = get_client()
        schema = client.schema.get(class_name)
        
        if not schema:
            raise HTTPException(status_code=404, detail=f"Class '{class_name}' not found")
        
        # Format properties for easy reading
        properties = []
        for prop in schema.get("properties", []):
            properties.append({
                "name": prop["name"],
                "dataType": prop["dataType"],
                "description": prop.get("description", ""),
                "indexed": prop.get("indexInverted", False)
            })
        
        return {
            "success": True,
            "class": class_name,
            "properties": properties,
            "vectorizer": schema.get("vectorizer", "none"),
            "description": schema.get("description", "")
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/object/{class_name}/{object_id}")
async def get_object(
    class_name: str, 
    object_id: str,
    tenant_id: Optional[str] = Query(None, description="Tenant ID for validation")
):
    """
    Get a specific object by ID with optional tenant validation
    
    Example: @db get the TenantConfig object with id 'abc-123'
    Example: @db get Collection 'xyz-789' for tenant 'tenant-123'
    """
    try:
        client = get_client()
        
        # Fetch object
        obj = client.data_object.get_by_id(
            uuid=object_id,
            class_name=class_name
        )
        
        if not obj:
            raise HTTPException(
                status_code=404, 
                detail=f"Object '{object_id}' not found in class '{class_name}'"
            )
        
        # Validate tenant if provided
        if tenant_id:
            obj_tenant_id = obj.get("properties", {}).get("tenant_id")
            if obj_tenant_id != tenant_id:
                raise HTTPException(
                    status_code=403,
                    detail=f"Tenant mismatch. Object belongs to '{obj_tenant_id}', not '{tenant_id}'"
                )
        
        return {
            "success": True,
            "class": class_name,
            "id": object_id,
            "properties": obj.get("properties", {}),
            "tenant_id": obj.get("properties", {}).get("tenant_id")
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/query/{class_name}")
async def query_objects(
    class_name: str,
    tenant_id: str = Query(..., description="Tenant ID filter (required)"),
    limit: int = Query(10, ge=1, le=100, description="Maximum results"),
    properties: Optional[str] = Query(None, description="Comma-separated properties to return")
):
    """
    Query objects by tenant with optional property filtering
    
    Example: @db query Collections for tenant 'tenant-123'
    Example: @db query Documents for tenant 'tenant-123' with properties 'filename,content'
    """
    try:
        client = get_client()
        
        # Build property list
        prop_list = properties.split(",") if properties else ["*"]
        
        # Query with tenant filter
        result = (
            client.query
            .get(class_name, prop_list)
            .with_where({
                "path": ["tenant_id"],
                "operator": "Equal",
                "valueString": tenant_id
            })
            .with_limit(limit)
            .do()
        )
        
        objects = result.get("data", {}).get("Get", {}).get(class_name, [])
        
        return {
            "success": True,
            "class": class_name,
            "tenant_id": tenant_id,
            "count": len(objects),
            "objects": objects
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/stats/{class_name}")
async def get_class_stats(
    class_name: str,
    tenant_id: Optional[str] = Query(None, description="Filter by tenant")
):
    """
    Get statistics for a Weaviate class
    
    Example: @db stats for Collections
    Example: @db stats for Documents in tenant 'tenant-123'
    """
    try:
        client = get_client()
        
        # Build aggregation query
        query = client.query.aggregate(class_name)
        
        if tenant_id:
            query = query.with_where({
                "path": ["tenant_id"],
                "operator": "Equal",
                "valueString": tenant_id
            })
        
        result = query.with_meta_count().do()
        
        count = result.get("data", {}).get("Aggregate", {}).get(class_name, [{}])[0].get("meta", {}).get("count", 0)
        
        return {
            "success": True,
            "class": class_name,
            "tenant_id": tenant_id,
            "count": count
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/tenant/{tenant_id}/summary")
async def get_tenant_summary(tenant_id: str):
    """
    Get summary of all data for a specific tenant
    
    Example: @db summary for tenant 'tenant-123'
    """
    try:
        client = get_client()
        schema = client.schema.get()
        classes = [cls["class"] for cls in schema.get("classes", [])]
        
        summary = {}
        for class_name in classes:
            try:
                result = (
                    client.query
                    .aggregate(class_name)
                    .with_where({
                        "path": ["tenant_id"],
                        "operator": "Equal",
                        "valueString": tenant_id
                    })
                    .with_meta_count()
                    .do()
                )
                count = result.get("data", {}).get("Aggregate", {}).get(class_name, [{}])[0].get("meta", {}).get("count", 0)
                summary[class_name] = count
            except:
                summary[class_name] = 0
        
        return {
            "success": True,
            "tenant_id": tenant_id,
            "summary": summary,
            "total_objects": sum(summary.values())
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ==========================================
# Vector Debugging Toolkit Endpoints (MCP #2)
# ==========================================

@app.post("/vector/chunk")
async def chunk_text_endpoint(request: ChunkRequest):
    """
    Chunk text using character-based chunking with overlap.
    
    Example: @vector chunk the following text: "[long paragraph]"
    """
    try:
        chunks = chunk_text_simple(
            text=request.text,
            chunk_size=request.chunk_size,
            overlap=request.chunk_overlap
        )
        
        return {
            "success": True,
            "num_chunks": len(chunks),
            "chunk_size": request.chunk_size,
            "chunk_overlap": request.chunk_overlap,
            "total_chars": len(request.text),
            "chunks": chunks
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/vector/embed")
async def get_embedding_endpoint(request: EmbeddingRequest):
    """
    Get embedding vector for text.
    
    Supports:
    - OpenAI models: text-embedding-3-small, text-embedding-3-large, text-embedding-ada-002
    - Sentence Transformers: any HuggingFace model (e.g., sentence-transformers/all-MiniLM-L6-v2)
    
    Example: @vector get embedding for "sample text"
    """
    try:
        # Determine provider based on model name
        if request.model.startswith("text-embedding-"):
            # OpenAI model
            embedding = get_embedding_from_openai(request.text, request.model)
        else:
            # Sentence Transformers model
            embedding = get_embedding_from_sentence_transformers(request.text, request.model)
        
        return {
            "success": True,
            "model": request.model,
            "text": request.text,
            "embedding": embedding,
            "dimensions": len(embedding)
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/vector/similar")
async def find_similar_documents(request: SimilarityRequest):
    """
    Find similar documents using semantic search.
    
    This is the "killer app" function: embeds the query text and searches
    for the most similar documents in the specified Weaviate class for a tenant.
    
    Example: @vector for tenant 't-abc', find the 3 documents in 'Collection' 
             most similar to "quarterly financial report"
    """
    try:
        client = get_client()
        
        # Get embedding for query text
        # Try OpenAI first, fallback to sentence-transformers
        try:
            query_vector = get_embedding_from_openai(request.text, "text-embedding-3-small")
        except:
            # Fallback to local model
            query_vector = get_embedding_from_sentence_transformers(
                request.text,
                "sentence-transformers/all-MiniLM-L6-v2"
            )
        
        # Build property list
        if request.properties:
            prop_list = request.properties
        else:
            # Get default properties from schema
            schema = client.schema.get(request.class_name)
            prop_list = [prop["name"] for prop in schema.get("properties", [])]
        
        # Perform near vector search with tenant filter
        result = (
            client.query
            .get(request.class_name, prop_list)
            .with_near_vector({
                "vector": query_vector
            })
            .with_where({
                "path": ["tenant_id"],
                "operator": "Equal",
                "valueString": request.tenant_id
            })
            .with_limit(request.k)
            .with_additional(["distance", "id"])
            .do()
        )
        
        objects = result.get("data", {}).get("Get", {}).get(request.class_name, [])
        
        # Format results with similarity scores
        formatted_results = []
        for obj in objects:
            additional = obj.pop("_additional", {})
            formatted_results.append({
                "id": additional.get("id"),
                "distance": additional.get("distance"),
                "similarity": 1 - additional.get("distance", 1),  # Convert distance to similarity
                "properties": obj
            })
        
        return {
            "success": True,
            "query": request.text,
            "class": request.class_name,
            "tenant_id": request.tenant_id,
            "k": request.k,
            "num_results": len(formatted_results),
            "embedding_dimensions": len(query_vector),
            "results": formatted_results
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/vector/chunk-and-embed")
async def chunk_and_embed_text(
    text: str = Body(..., embed=True),
    chunk_size: int = Body(500, embed=True),
    chunk_overlap: int = Body(50, embed=True),
    model: str = Body("sentence-transformers/all-MiniLM-L6-v2", embed=True)
):
    """
    Combined endpoint: chunk text and get embeddings for each chunk.
    
    Useful for testing the full pipeline of how text would be processed before storage.
    
    Example: @vector chunk and embed this text with OpenAI: "[text]"
    """
    try:
        # Chunk the text
        chunks = chunk_text_simple(text, chunk_size, chunk_overlap)
        
        # Embed each chunk
        for chunk in chunks:
            chunk_text = chunk["text"]
            
            # Get embedding based on model
            if model.startswith("text-embedding-"):
                embedding = get_embedding_from_openai(chunk_text, model)
            else:
                embedding = get_embedding_from_sentence_transformers(chunk_text, model)
            
            chunk["embedding"] = embedding
            chunk["embedding_dimensions"] = len(embedding)
        
        return {
            "success": True,
            "model": model,
            "num_chunks": len(chunks),
            "chunk_size": chunk_size,
            "chunk_overlap": chunk_overlap,
            "chunks": chunks
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/vector/debug-retrieval")
async def debug_retrieval_pipeline(
    query: str = Body(..., embed=True),
    class_name: str = Body(..., embed=True),
    tenant_id: str = Body(..., embed=True),
    k: int = Body(3, embed=True),
    show_embeddings: bool = Body(False, embed=True)
):
    """
    Complete RAG debugging endpoint.
    
    Shows the full pipeline:
    1. Query text
    2. Query embedding
    3. Similar documents found
    4. Distances and similarity scores
    
    Example: @vector debug retrieval for query "sales report" in tenant "t-123"
    """
    try:
        client = get_client()
        
        # Step 1: Embed query
        try:
            query_embedding = get_embedding_from_openai(query, "text-embedding-3-small")
            embedding_model = "OpenAI text-embedding-3-small"
        except:
            query_embedding = get_embedding_from_sentence_transformers(
                query,
                "sentence-transformers/all-MiniLM-L6-v2"
            )
            embedding_model = "sentence-transformers/all-MiniLM-L6-v2"
        
        # Step 2: Search
        result = (
            client.query
            .get(class_name, ["*"])
            .with_near_vector({"vector": query_embedding})
            .with_where({
                "path": ["tenant_id"],
                "operator": "Equal",
                "valueString": tenant_id
            })
            .with_limit(k)
            .with_additional(["distance", "id", "vector"])
            .do()
        )
        
        objects = result.get("data", {}).get("Get", {}).get(class_name, [])
        
        # Step 3: Format results
        debug_info = {
            "query": {
                "text": query,
                "embedding_model": embedding_model,
                "embedding_dimensions": len(query_embedding),
                "embedding": query_embedding if show_embeddings else "[hidden - set show_embeddings=true]"
            },
            "search": {
                "class": class_name,
                "tenant_id": tenant_id,
                "k": k,
                "num_results": len(objects)
            },
            "results": []
        }
        
        for obj in objects:
            additional = obj.pop("_additional", {})
            distance = additional.get("distance", 0)
            
            result_obj = {
                "id": additional.get("id"),
                "distance": distance,
                "similarity_score": round((1 - distance) * 100, 2),  # As percentage
                "properties": obj
            }
            
            if show_embeddings and additional.get("vector"):
                result_obj["embedding"] = additional["vector"]
            
            debug_info["results"].append(result_obj)
        
        return {
            "success": True,
            "debug_info": debug_info
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


if __name__ == "__main__":
    import uvicorn
    
    port = int(os.getenv("MCP_PORT", "3001"))
    
    print(f"🔍 Weaviate Inspector + Vector Debugging MCP Server v2.0")
    print(f"📡 Weaviate URL: {WEAVIATE_URL}")
    print(f"🚀 Starting on http://localhost:{port}")
    print(f"\n📊 Database Inspection (MCP #1):")
    print(f"  @db list all classes")
    print(f"  @db show schema for TenantConfig")
    print(f"  @db get Collection 'abc-123' for tenant 'xyz'")
    print(f"  @db query Documents for tenant 'xyz'")
    print(f"\n🔬 Vector Debugging (MCP #2):")
    print(f"  @vector chunk this text: '[your text]'")
    print(f"  @vector get embedding for 'sample text'")
    print(f"  @vector find similar to 'search query' in tenant 'xyz'")
    print(f"  @vector debug retrieval for query 'sales report' in tenant 'xyz'")
    
    uvicorn.run(app, host="0.0.0.0", port=port)

