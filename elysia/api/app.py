import os
import weaviate
from dotenv import load_dotenv
from contextlib import asynccontextmanager

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse

# Import the dynamic settings and lock file path
from elysia.config import MODE_LOCK_FILE, settings, apply_global_patches, is_online_mode

from elysia.api.core.log import logger, set_log_level
from elysia.api.dependencies.common import get_user_manager
from elysia.api.middleware.error_handlers import register_error_handlers
from elysia.api.routes import (
    auth,
    collections,
    feedback,
    init,
    ingestion,
    processor,
    query,
    user_config,
    tree_config,
    utils,
    tools,
    db,
)
from elysia.api.services.user import UserManager
from elysia.api.utils.resources import print_resources


from pathlib import Path

load_dotenv(override=True)

WEAVIATE_URL = os.getenv("WEAVIATE_URL", "http://localhost:8080")
WEAVIATE_API_KEY = os.getenv("WEAVIATE_API_KEY")
GOOGLE_API_KEY = os.getenv("GOOGLE_API_KEY")


async def check_timeouts():
    user_manager = get_user_manager()
    await user_manager.check_all_trees_timeout()


async def output_resources():
    user_manager = get_user_manager()
    await print_resources(user_manager, save_to_file=True)


async def check_restart_clients():
    user_manager = get_user_manager()
    await user_manager.check_restart_clients()


@asynccontextmanager
async def lifespan(app: FastAPI):
    user_manager = get_user_manager()

    scheduler = AsyncIOScheduler()
    set_log_level("INFO")

    # use prime numbers for intervals so they don't overlap
    scheduler.add_job(check_timeouts, "interval", seconds=29)
    scheduler.add_job(check_restart_clients, "interval", seconds=31)
    scheduler.add_job(output_resources, "interval", seconds=1103)

    scheduler.start()
    yield
    scheduler.shutdown()

    await user_manager.close_all_clients()


# Create FastAPI app instance
app = FastAPI(title="Elysia API", version="0.3.0", lifespan=lifespan)

# Add CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Register error handlers
register_error_handlers(app)

# Include routers
app.include_router(auth.router, prefix="/auth", tags=["auth"])
app.include_router(init.router, prefix="/init", tags=["init"])
app.include_router(query.router, prefix="/ws", tags=["websockets"])
app.include_router(processor.router, prefix="/ws", tags=["websockets"])
app.include_router(collections.router, prefix="/collections", tags=["collections"])
app.include_router(user_config.router, prefix="/user/config", tags=["user config"])
app.include_router(tree_config.router, prefix="/tree/config", tags=["tree config"])
app.include_router(feedback.router, prefix="/feedback", tags=["feedback"])
app.include_router(utils.router, prefix="/util", tags=["utilities"])
app.include_router(tools.router, prefix="/tools", tags=["tools"])
app.include_router(db.router, prefix="/db", tags=["db"])
app.include_router(ingestion.router, prefix="/ingestion", tags=["ingestion"])


# Health check endpoint (kept in main app.py due to its simplicity)
@app.get("/api/health", tags=["health"])
async def health_check():
    """Health check endpoint."""
    logger.info("Health check requested")
    return {"status": "healthy"}


# --- Mode Toggle Endpoint ---
@app.post("/api/custom/toggle-mode", tags=["mode"])
async def toggle_mode(request: Request):
    """Toggle between online (cloud) and local (privacy) mode."""
    data = await request.json()
    mode = data.get("mode", "local")  # 'online' or 'local'

    if mode == "online":
        if not MODE_LOCK_FILE.exists():
            MODE_LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
            MODE_LOCK_FILE.touch()
    else:
        if MODE_LOCK_FILE.exists():
            MODE_LOCK_FILE.unlink()

    # Reload settings and apply patches immediately
    apply_global_patches(is_online_mode())
    settings.smart_setup()
    return {"status": "success", "mode": mode}


@app.get("/api/custom/mode-status", tags=["mode"])
async def get_mode_status():
    """Get current mode (online or local)."""
    return {"mode": "online" if is_online_mode() else "local"}


# --- Collection Delete Endpoint ---
@app.delete("/api/custom/delete/{collection_name}", tags=["collections"])
async def delete_collection(collection_name: str):
    """Delete a Weaviate collection by name."""
    logger.info(f"Requesting deletion for: {collection_name}")

    client = None
    try:
        connect_kwargs = {
            "host": "localhost",
            "port": int(os.getenv("LOCAL_WEAVIATE_PORT", 8080)),
            "grpc_port": int(os.getenv("LOCAL_WEAVIATE_GRPC_PORT", 50051)),
        }
        headers = {}
        if GOOGLE_API_KEY:
            headers["X-Goog-Api-Key"] = GOOGLE_API_KEY
        if WEAVIATE_API_KEY:
            connect_kwargs["auth_credentials"] = weaviate.auth.AuthApiKey(api_key=WEAVIATE_API_KEY)

        client = weaviate.connect_to_local(**connect_kwargs, headers=headers)

        if client.collections.exists(collection_name):
            client.collections.delete(collection_name)
            return JSONResponse(
                content={"status": "success", "message": f"Deleted {collection_name}"},
                status_code=200,
            )
        else:
            return JSONResponse(
                content={"status": "error", "message": "Collection not found"},
                status_code=404,
            )

    except Exception as e:
        logger.exception(f"Error deleting collection: {collection_name}")
        return JSONResponse(
            content={"status": "error", "message": str(e)},
            status_code=500,
        )
    finally:
        if client:
            client.close()


# Mount the app from static files
BASE_DIR = Path(__file__).resolve().parent

# Serve NextJS _next assets at root level (this is crucial!)
app.mount(
    "/_next",
    StaticFiles(directory=BASE_DIR / "static/_next"),
    name="next-assets",
)

# Serve other static files
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="app")


@app.get("/")
@app.head("/")
async def serve_frontend():
    if os.path.exists(os.path.join(BASE_DIR, "static/index.html")):
        return FileResponse(os.path.join(BASE_DIR, "static/index.html"))
    else:
        return None
