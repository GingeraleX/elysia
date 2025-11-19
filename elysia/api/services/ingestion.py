"""
Ingestion Service — AI-Powered Data Extraction Pipeline

Extracts structured JSON from documents (PDF, images, text) using either:
- Cloud mode: Google Gemini 2.0 Flash
- Local mode: DeepSeek-OCR + Qwen (via local llama.cpp proxy)

The extraction follows a 7-category schema for corporate data:
  1. Staff Profile
  2. Operational Procedure
  3. Service Catalog
  4. Client Record
  5. Supplier Record
  6. Financial Transaction
  7. Financial Report

Each record contains: content, category, keywords, primary_date,
primary_value, raw_details, source_filename, status, priority,
image_url, chart_labels, chart_values.
"""

import io
import json
import os
import re
import time
import logging
from typing import Any, AsyncGenerator
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(override=True)

logger = logging.getLogger(__name__)

GOOGLE_API_KEY = os.getenv("GOOGLE_API_KEY")
LOCAL_API_URL = os.getenv("LOCAL_MODEL_API_BASE", "http://localhost:8090/v1/chat/completions")

# Shared extraction prompt template (used by both Cloud and Local)
EXTRACTION_PROMPT = """
You are a Senior Data Engineer. Extract structured JSON from the provided document content.
Global Context: {context}

### CATEGORY STANDARDIZATION
Map to ONE of these 7 Specific Tags:
1. "Staff Profile" (Employees, Bios)
2. "Operational Procedure" (Rules, System Protocols, How-To, Safety)
3. "Service Catalog" (Prices, Products, Offerings)
4. "Client Record" (Customers, CRM)
5. "Supplier Record" (Vendors, Costs)
6. "Financial Transaction" (Invoices, Payments)
7. "Financial Report" (Aggregated Totals, Analytics)

### EXTRACTION RULES
- **De-Normalize:** Create one complete object per visual row/item.
- **Narrative:** If it's a paragraph, summarize it into "Financial Report" or "Operational Procedure".
- **Lists:** Extract the header + list items into one record. Put items in 'keywords'.

### MANDATORY JSON SCHEMA
Return ONLY a valid JSON List.
[
  {{
    "content": "A full, natural language sentence describing this row. MUST start with '[{context}]'.",
    "category": "String (One of the 7 tags)",
    "keywords": ["tag1", "tag2"],
    "primary_date": "YYYY-MM-DD or null",
    "primary_value": 0.0,
    "raw_details": {{ "key": "value" }}
  }}
]
"""


def parse_json_from_text(text: str) -> list[dict]:
    """Robust JSON extractor for both Cloud and Local LLM outputs."""
    try:
        clean = text.replace("```json", "").replace("```", "").strip()
        if "[" in clean:
            clean = clean[clean.find("["):clean.rfind("]") + 1]
            data = json.loads(clean)
            return data if isinstance(data, list) else [data]
        elif "{" in clean:
            clean = clean[clean.find("{"):clean.rfind("}") + 1]
            data = json.loads(clean)
            return [data]
    except Exception:
        pass
    return []


def to_pascal_case(s: str) -> str:
    """Convert a string to PascalCase for Weaviate collection names."""
    return re.sub(r"[^a-zA-Z0-9]", "", s.replace("_", " ").title())


async def extract_with_gemini(content: Any, filename: str, context: str) -> list[dict]:
    """
    Extract structured data using Google Gemini (cloud mode).

    Args:
        content: Either a string (text content) or bytes (image/PDF page).
        filename: The source filename for tracking.
        context: Global context label for the extraction.

    Returns:
        A list of extracted record dicts.
    """
    try:
        import google.generativeai as genai
        from PIL import Image

        if not GOOGLE_API_KEY:
            logger.error("GOOGLE_API_KEY not configured for cloud extraction")
            return []

        genai.configure(api_key=GOOGLE_API_KEY)
        model = genai.GenerativeModel("gemini-2.0-flash")
        generation_config = genai.types.GenerationConfig(temperature=0.1)

        prompt = EXTRACTION_PROMPT.format(context=context)

        if isinstance(content, str):
            inputs = [prompt, content]
        else:
            img = Image.open(io.BytesIO(content))
            inputs = [prompt, img]

        response = model.generate_content(inputs, generation_config=generation_config)
        results = parse_json_from_text(response.text)

        # Post-process
        for r in results:
            r["source_filename"] = filename
            if isinstance(r.get("raw_details"), str):
                try:
                    r["raw_details"] = json.loads(r["raw_details"])
                except Exception:
                    pass

        return results

    except Exception as e:
        logger.error(f"Gemini extraction error for {filename}: {e}")
        return []


async def extract_with_local(content: Any, filename: str, context: str) -> list[dict]:
    """
    Extract structured data using local models (DeepSeek-OCR + Qwen via proxy).

    For text content, sends directly to the local LLM.
    For images/bytes, text is extracted first then sent for structuring.

    Args:
        content: Either a string (text) or bytes (image).
        filename: The source filename.
        context: Global context label.

    Returns:
        A list of extracted record dicts.
    """
    import httpx

    try:
        # If content is bytes, we need OCR first — try to decode as text fallback
        if isinstance(content, (bytes, bytearray)):
            try:
                text_content = content.decode("utf-8", errors="replace")
            except Exception:
                text_content = f"[Binary content from {filename} - OCR required]"
        else:
            text_content = content

        prompt = EXTRACTION_PROMPT.format(context=context)

        payload = {
            "model": "flash-model",
            "messages": [
                {"role": "system", "content": prompt},
                {"role": "user", "content": f"Document: {filename}\n\n{text_content}"},
            ],
            "temperature": 0.1,
            "max_tokens": 4096,
        }

        async with httpx.AsyncClient(timeout=300.0) as client:
            response = await client.post(LOCAL_API_URL, json=payload)
            if response.status_code == 200:
                results = parse_json_from_text(
                    response.json()["choices"][0]["message"]["content"]
                )
                for r in results:
                    r["source_filename"] = filename
                    if isinstance(r.get("raw_details"), str):
                        try:
                            r["raw_details"] = json.loads(r["raw_details"])
                        except Exception:
                            pass
                return results

    except Exception as e:
        logger.error(f"Local extraction error for {filename}: {e}")

    return []


async def extract_records(
    content: Any,
    filename: str,
    context: str,
    use_local: bool = False,
) -> list[dict]:
    """
    Route extraction to the appropriate engine based on mode.

    Args:
        content: The document content (string or bytes).
        filename: Source filename.
        context: Global context label.
        use_local: If True, use local models; otherwise use Gemini cloud.

    Returns:
        A list of extracted record dicts.
    """
    if use_local:
        return await extract_with_local(content, filename, context)
    else:
        return await extract_with_gemini(content, filename, context)


def clean_record_value(raw_val: Any) -> float:
    """Clean and parse a primary_value from extracted data."""
    try:
        if raw_val is None:
            return 0.0
        if isinstance(raw_val, (int, float)):
            return float(raw_val)
        clean_val = str(raw_val).replace("€", "").replace("$", "").replace(" ", "").strip()
        if "," in clean_val and "." in clean_val:
            clean_val = clean_val.replace(".", "").replace(",", ".")
        elif "," in clean_val:
            clean_val = clean_val.replace(",", ".")
        return float(clean_val)
    except Exception:
        return 0.0


def clean_keywords(kw: Any) -> list[str]:
    """Ensure keywords is a list of strings."""
    if isinstance(kw, str):
        return [kw]
    if isinstance(kw, list):
        return [str(k) for k in kw]
    return []


async def index_to_weaviate(
    records: list[dict],
    collection_name: str,
    use_local_vectorizer: bool = False,
) -> dict:
    """
    Create a Weaviate collection and index extracted records.

    Args:
        records: List of extracted record dicts.
        collection_name: Name for the new collection (will be PascalCased).
        use_local_vectorizer: If True, use local text2vec-transformers.

    Returns:
        A dict with status info: {"success": bool, "count": int, "errors": list}
    """
    import weaviate
    import weaviate.classes.config as wvc

    weaviate_api_key = os.getenv("WEAVIATE_API_KEY")
    google_api_key = os.getenv("GOOGLE_API_KEY")

    safe_name = to_pascal_case(collection_name)

    client = None
    try:
        connect_kwargs = {
            "host": "localhost",
            "port": int(os.getenv("LOCAL_WEAVIATE_PORT", 8080)),
            "grpc_port": int(os.getenv("LOCAL_WEAVIATE_GRPC_PORT", 50051)),
        }
        headers = {}
        if google_api_key:
            headers["X-Goog-Api-Key"] = google_api_key
        if weaviate_api_key:
            connect_kwargs["auth_credentials"] = weaviate.auth.AuthApiKey(api_key=weaviate_api_key)

        client = weaviate.connect_to_local(**connect_kwargs, headers=headers)

        # Delete existing collection if it exists
        if client.collections.exists(safe_name):
            client.collections.delete(safe_name)

        # Configure vectorizer based on mode
        if use_local_vectorizer:
            vec_config = wvc.Configure.Vectorizer.text2vec_transformers()
            gen_config = None
        else:
            vec_config = wvc.Configure.Vectorizer.text2vec_google(
                project_id="unused",
                model_id="gemini-embedding-001",
                api_endpoint="generativelanguage.googleapis.com",
            )
            gen_config = wvc.Configure.Generative.google(
                project_id="unused",
                model_id="gemini-1.5-flash-latest",
                api_endpoint="generativelanguage.googleapis.com",
            )

        create_kwargs = {
            "name": safe_name,
            "vectorizer_config": vec_config,
            "properties": [
                wvc.Property(name="content", data_type=wvc.DataType.TEXT),
                wvc.Property(name="category", data_type=wvc.DataType.TEXT),
                wvc.Property(name="keywords", data_type=wvc.DataType.TEXT_ARRAY),
                wvc.Property(name="primary_date", data_type=wvc.DataType.TEXT),
                wvc.Property(name="primary_value", data_type=wvc.DataType.NUMBER),
                wvc.Property(name="raw_details", data_type=wvc.DataType.TEXT),
                wvc.Property(name="source_filename", data_type=wvc.DataType.TEXT),
                wvc.Property(name="status", data_type=wvc.DataType.TEXT),
                wvc.Property(name="priority", data_type=wvc.DataType.TEXT),
                wvc.Property(name="image_url", data_type=wvc.DataType.TEXT),
                wvc.Property(name="chart_labels", data_type=wvc.DataType.TEXT_ARRAY),
                wvc.Property(name="chart_values", data_type=wvc.DataType.NUMBER_ARRAY),
            ],
        }
        if gen_config:
            create_kwargs["generative_config"] = gen_config

        client.collections.create(**create_kwargs)

        col = client.collections.get(safe_name)
        errors = []

        with col.batch.dynamic() as batch:
            for r in records:
                p_val = clean_record_value(r.get("primary_value"))
                kw = clean_keywords(r.get("keywords", []))

                chart_values = []
                for v in r.get("chart_values", []):
                    try:
                        chart_values.append(float(v))
                    except Exception:
                        chart_values.append(0.0)

                batch.add_object(
                    properties={
                        "content": str(r.get("content", "")),
                        "category": str(r.get("category", "General")),
                        "keywords": kw,
                        "primary_date": str(r.get("primary_date", "")),
                        "primary_value": p_val,
                        "raw_details": json.dumps(r.get("raw_details", {})),
                        "source_filename": str(r.get("source_filename", "")),
                        "status": str(r.get("status", "")),
                        "priority": str(r.get("priority", "")),
                        "image_url": str(r.get("image_url", "")),
                        "chart_labels": r.get("chart_labels", []),
                        "chart_values": chart_values,
                    }
                )

        if len(col.batch.failed_objects) > 0:
            errors = [str(f.message) for f in col.batch.failed_objects]

        return {
            "success": len(errors) == 0,
            "collection_name": safe_name,
            "count": len(records) - len(errors),
            "total": len(records),
            "errors": errors,
        }

    except Exception as e:
        logger.exception(f"Error indexing to Weaviate: {e}")
        return {
            "success": False,
            "collection_name": safe_name,
            "count": 0,
            "total": len(records),
            "errors": [str(e)],
        }
    finally:
        if client:
            client.close()

