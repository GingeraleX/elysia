import os
import weaviate
from dotenv import load_dotenv
from contextlib import asynccontextmanager
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import FastAPI, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse, JSONResponse
from pathlib import Path

from elysia.api.core.log import logger, set_log_level
from elysia.api.middleware.error_handlers import register_error_handlers
from elysia.api.routes import (
    collections, feedback, init, processor, query,
    user_config, tree_config, utils, tools, db,
)
from elysia.api.utils.resources import print_resources
from elysia.api.dependencies.common import get_user_manager

# --- 1. FORCE LOAD ENV VARS ---
current_dir = Path(__file__).resolve().parent
project_root = current_dir.parent.parent 
features_root = Path("/workspaces/features")

load_dotenv(project_root / ".env")
load_dotenv(features_root / ".env")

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
    scheduler.add_job(check_timeouts, "interval", seconds=29)
    scheduler.add_job(check_restart_clients, "interval", seconds=31)
    scheduler.add_job(output_resources, "interval", seconds=1103)
    scheduler.start()
    yield
    scheduler.shutdown()
    await user_manager.close_all_clients()

app = FastAPI(title="Elysia API", version="0.3.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

register_error_handlers(app)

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

# --- 2. BACKEND ROUTE: DELETE COLLECTION ---
@app.delete("/api/custom/delete/{collection_name}")
async def delete_collection(collection_name: str):
    logger.info(f"Requesting deletion for: {collection_name}")
    
    if not GOOGLE_API_KEY:
        return JSONResponse(content={"status": "error", "message": "Server Config Error: Google API Key missing"}, status_code=500)

    client = None
    try:
        client = weaviate.connect_to_local(
            host="localhost",
            port=8080,
            grpc_port=50051,
            headers={"X-Goog-Api-Key": GOOGLE_API_KEY},
            auth_credentials=weaviate.auth.AuthApiKey(api_key=WEAVIATE_API_KEY) if WEAVIATE_API_KEY else None
        )
        
        if client.collections.exists(collection_name):
            client.collections.delete(collection_name)
            return JSONResponse(content={"status": "success", "message": f"Deleted {collection_name}"}, status_code=200)
        else:
            return JSONResponse(content={"status": "error", "message": "Collection not found"}, status_code=404)
            
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=500)
    finally:
        if client: client.close()

@app.get("/api/health", tags=["health"])
async def health_check():
    return {"status": "healthy"}

BASE_DIR = Path(__file__).resolve().parent
app.mount("/_next", StaticFiles(directory=BASE_DIR / "static/_next"), name="next-assets")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="app")

# --- 3. FRONTEND PATCHER ---
@app.get("/")
@app.get("/data")
async def serve_frontend_with_patch(request: Request):
    index_path = os.path.join(BASE_DIR, "static/index.html")
    if not os.path.exists(index_path):
        return HTMLResponse("Frontend not found", status_code=404)
        
    with open(index_path, "r", encoding="utf-8") as f:
        html_content = f.read()
    
    patch_script = """
    <script>
    (function() {
        const IMPORTER_URL = "https://import.wallycommunication.com/";
        const LINK_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-left:auto;"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`;
        const TRASH_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>`;

        async function deleteCollection(name, btnElement) {
            if(!confirm("⚠️ Delete '" + name + "' permanently?")) return;
            
            const originalHTML = btnElement.innerHTML;
            btnElement.innerHTML = "..."; 
            try {
                const response = await fetch('/api/custom/delete/' + name, { method: 'DELETE' });
                if (response.ok) {
                    window.location.reload(); 
                } else {
                    alert("Error deleting.");
                    btnElement.innerHTML = originalHTML;
                }
            } catch (err) {
                alert("Server error");
                btnElement.innerHTML = originalHTML;
            }
        }

        const applyPatch = () => {
            
            // --- PATCH 1: SIDEBAR IMPORT LINK ---
            try {
                const sidebarButtons = document.querySelectorAll('button[data-sidebar="menu-button"]');
                sidebarButtons.forEach(btn => {
                    if (btn.textContent.includes("Import Data")) {
                        if (btn.dataset.patched) return;
                        btn.dataset.patched = "true";
                        
                        // Clean text
                        const pTag = btn.querySelector('p');
                        if (pTag) {
                            pTag.textContent = "Import Data"; 
                        } else {
                            // Fallback if structure is different
                            btn.childNodes.forEach(node => {
                                if (node.nodeType === 3 && node.textContent.includes("Coming Soon")) {
                                    node.textContent = "Import Data";
                                }
                            });
                        }
                        
                        btn.insertAdjacentHTML('beforeend', LINK_ICON);
                        btn.removeAttribute("disabled");
                        btn.removeAttribute("aria-disabled");
                        btn.style.setProperty("opacity", "1", "important");
                        btn.style.setProperty("cursor", "pointer", "important");
                        btn.style.setProperty("pointer-events", "auto", "important");
                        
                        const goImport = (e) => { 
                            e.preventDefault(); e.stopPropagation(); 
                            window.open(IMPORTER_URL, '_blank'); 
                        };
                        btn.onclick = goImport;
                    }
                });
            } catch(e) { console.log("Sidebar patch error", e); }

            // --- PATCH 2: DELETE BUTTONS IN DATA LIST ---
            try {
                // Find all containers that have the warning style class
                // The HTML provided has: class="flex ... bg-warning/10 ..."
                const warningContainers = document.querySelectorAll('div[class*="bg-warning/10"]');
                
                warningContainers.forEach(container => {
                    if (container.dataset.deletePatched) return;
                    
                    // Look for the collection name in the sibling element
                    // Structure: Container -> Previous Sibling -> Text
                    const parentRow = container.parentElement;
                    if (!parentRow) return;

                    const nameEl = parentRow.querySelector('p.truncate');
                    if (!nameEl) return;
                    
                    const collectionName = nameEl.textContent.trim();
                    
                    // Transform the warning container into a delete button
                    container.dataset.deletePatched = "true";
                    
                    // Change styles to Red/Trash style
                    container.classList.remove("bg-warning/10", "text-warning");
                    container.style.backgroundColor = "rgba(239, 68, 68, 0.1)"; // Red tint
                    container.style.color = "#ef4444"; // Red icon
                    container.style.cursor = "pointer";
                    container.title = "Delete " + collectionName;
                    container.innerHTML = TRASH_ICON;

                    container.onclick = (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        deleteCollection(collectionName, container);
                    };
                });
            } catch(e) { console.log("List patch error", e); }
        };

        const observer = new MutationObserver(() => requestAnimationFrame(applyPatch));
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(applyPatch, 500);
    })();
    </script>
    """
    
    return HTMLResponse(content=html_content.replace("</body>", f"{patch_script}</body>"))