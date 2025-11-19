"""
Ingestion Routes — AI-Powered Document Ingestion API

Exposes endpoints for:
- POST /extract: Extract structured records from uploaded content
- POST /index: Index extracted records into Weaviate
- POST /ingest: Combined extract + index in one call
"""

import json
import base64
from typing import Optional
from fastapi import APIRouter, UploadFile, File, Form
from fastapi.responses import JSONResponse

from elysia.api.core.log import logger
from elysia.api.services.ingestion import (
    extract_records,
    index_to_weaviate,
    to_pascal_case,
    clean_record_value,
    clean_keywords,
)
from elysia.config import is_online_mode

router = APIRouter()


@router.post("/extract")
async def extract_from_content(
    file: Optional[UploadFile] = File(None),
    text_content: Optional[str] = Form(None),
    filename: Optional[str] = Form("document"),
    context: Optional[str] = Form("General Data"),
    mode: Optional[str] = Form(None),  # "local" or "online", auto-detects if None
):
    """
    Extract structured records from uploaded content.

    Accepts either a file upload or raw text content.
    Returns a list of extracted records following the 7-category schema.
    """
    logger.info(f"/ingestion/extract request for: {filename}")

    try:
        # Determine mode
        if mode is None:
            use_local = not is_online_mode()
        else:
            use_local = mode == "local"

        # Get content
        if file is not None:
            content = await file.read()
            actual_filename = file.filename or filename
        elif text_content is not None:
            content = text_content
            actual_filename = filename
        else:
            return JSONResponse(
                content={"error": "No content provided. Send either a file or text_content."},
                status_code=400,
            )

        records = await extract_records(
            content=content,
            filename=actual_filename,
            context=context,
            use_local=use_local,
        )

        return JSONResponse(
            content={
                "records": records,
                "count": len(records),
                "mode": "local" if use_local else "online",
                "error": "",
            },
            status_code=200,
        )

    except Exception as e:
        logger.exception("Error in /ingestion/extract")
        return JSONResponse(
            content={"records": [], "count": 0, "error": str(e)},
            status_code=500,
        )


@router.post("/index")
async def index_records(
    collection_name: str = Form(...),
    records_json: str = Form(...),
    mode: Optional[str] = Form(None),
):
    """
    Index pre-extracted records into Weaviate.

    Args:
        collection_name: Target collection name (will be PascalCased).
        records_json: JSON string of extracted records.
        mode: "local" or "online" to determine vectorizer.
    """
    logger.info(f"/ingestion/index request for collection: {collection_name}")

    try:
        records = json.loads(records_json)

        if mode is None:
            use_local_vectorizer = not is_online_mode()
        else:
            use_local_vectorizer = mode == "local"

        result = await index_to_weaviate(
            records=records,
            collection_name=collection_name,
            use_local_vectorizer=use_local_vectorizer,
        )

        status_code = 200 if result["success"] else 500
        return JSONResponse(content=result, status_code=status_code)

    except json.JSONDecodeError:
        return JSONResponse(
            content={"error": "Invalid JSON in records_json"},
            status_code=400,
        )
    except Exception as e:
        logger.exception("Error in /ingestion/index")
        return JSONResponse(
            content={"success": False, "error": str(e)},
            status_code=500,
        )


@router.post("/ingest")
async def ingest_document(
    file: Optional[UploadFile] = File(None),
    text_content: Optional[str] = Form(None),
    filename: Optional[str] = Form("document"),
    collection_name: str = Form(...),
    context: Optional[str] = Form("General Data"),
    mode: Optional[str] = Form(None),
):
    """
    Combined extract + index: Upload a document, extract records, and index them.
    This is the all-in-one endpoint for the import wizard.
    """
    logger.info(f"/ingestion/ingest request: {filename} -> {collection_name}")

    try:
        if mode is None:
            use_local = not is_online_mode()
        else:
            use_local = mode == "local"

        # Get content
        if file is not None:
            content = await file.read()
            actual_filename = file.filename or filename
        elif text_content is not None:
            content = text_content
            actual_filename = filename
        else:
            return JSONResponse(
                content={"error": "No content provided."},
                status_code=400,
            )

        # Extract
        records = await extract_records(
            content=content,
            filename=actual_filename,
            context=context,
            use_local=use_local,
        )

        if not records:
            return JSONResponse(
                content={
                    "success": False,
                    "error": "No records extracted from content.",
                    "extraction_count": 0,
                    "indexed_count": 0,
                },
                status_code=200,
            )

        # Index
        result = await index_to_weaviate(
            records=records,
            collection_name=collection_name,
            use_local_vectorizer=use_local,
        )

        return JSONResponse(
            content={
                "success": result["success"],
                "collection_name": result["collection_name"],
                "extraction_count": len(records),
                "indexed_count": result["count"],
                "mode": "local" if use_local else "online",
                "errors": result.get("errors", []),
                "error": "",
            },
            status_code=200 if result["success"] else 500,
        )

    except Exception as e:
        logger.exception("Error in /ingestion/ingest")
        return JSONResponse(
            content={"success": False, "error": str(e)},
            status_code=500,
        )

