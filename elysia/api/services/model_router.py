"""
Local Model Router — OpenAI-Compatible API Proxy

Routes model requests to local llama.cpp instances:
- Flash/small models (port 8082) — e.g., Qwen 4B
- Complex/large models (port 8081) — e.g., DeepSeek 14B

This enables privacy mode by routing all LLM traffic through
local GPU inference instead of cloud APIs.

Can be run standalone: python -m elysia.api.services.model_router
Or started as part of the backend when ENABLE_LOCAL_MODELS=true.
"""

import os
import logging
from typing import Optional

logger = logging.getLogger(__name__)

# Port mapping: model name -> local llama.cpp port
DEFAULT_MODEL_PORTS = {
    # Flash/small models -> port 8082
    "gpt-3.5-turbo": 8082,
    "gpt-4.1-mini": 8082,
    "gpt-4o-mini": 8082,
    "flash-model": 8082,
    # Complex/large models -> port 8081
    "gpt-4": 8081,
    "gpt-4.1": 8081,
    "gpt-4o": 8081,
    "complex-model": 8081,
}

FLASH_PORT = int(os.getenv("LOCAL_FLASH_PORT", 8082))
COMPLEX_PORT = int(os.getenv("LOCAL_COMPLEX_PORT", 8081))
ROUTER_PORT = int(os.getenv("LOCAL_ROUTER_PORT", 8090))


def get_target_port(model_name: str) -> int:
    """Determine which local port to route a model request to."""
    clean_model = model_name.replace("openai/", "")
    return DEFAULT_MODEL_PORTS.get(clean_model, FLASH_PORT)


async def proxy_completion(
    body: dict,
    timeout: float = 1800.0,
) -> dict:
    """
    Proxy a chat completion request to the appropriate local model.

    Args:
        body: The OpenAI-compatible request body.
        timeout: Request timeout in seconds.

    Returns:
        The response from the local model, or an error dict.
    """
    import httpx

    model_name = body.get("model", "gpt-3.5-turbo")
    target_port = get_target_port(model_name)

    # Cleanup fields that llama.cpp doesn't support
    body.pop("stream_options", None)
    body.pop("response_format", None)

    # Map to the canonical model name for the target port
    if target_port == FLASH_PORT:
        body["model"] = "gpt-3.5-turbo"
    else:
        body["model"] = "gpt-4"

    url = f"http://localhost:{target_port}/v1/chat/completions"

    logger.info(f"Routing '{model_name}' -> Port {target_port}")

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(url, json=body)

            # Context length protection
            if resp.status_code == 400 and "context" in resp.text.lower():
                return {
                    "error": {
                        "message": "Context limit reached. Please clear chat history or refine search.",
                        "type": "context_length_exceeded",
                        "code": 400,
                    }
                }

            return resp.json()

    except Exception as e:
        logger.error(f"Router error: {e}")
        return {"error": {"message": str(e), "type": "router_error", "code": 500}}


def create_router_app():
    """
    Create a standalone FastAPI app for the model router.
    Used when running as: python -m elysia.api.services.model_router
    """
    from fastapi import FastAPI, Request
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse

    app = FastAPI(title="Local Model Router", version="1.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.post("/v1/chat/completions")
    async def proxy(request: Request):
        body = await request.json()
        result = await proxy_completion(body)

        if "error" in result and isinstance(result["error"], dict):
            status_code = result["error"].get("code", 500)
            return JSONResponse(content=result, status_code=status_code)

        return JSONResponse(content=result)

    return app


if __name__ == "__main__":
    import uvicorn

    app = create_router_app()
    uvicorn.run(app, host="0.0.0.0", port=ROUTER_PORT)

