/**
 * Process entry point. Builds the application, initialises Weaviate, then listens.
 * Kept apart from `app.ts` so importing the application never opens a port.
 */
import { createApp, weaviateService } from "./app";
import { logInfo } from "./services/pipeline-logger";

logInfo("\n📡 BACKEND STARTING UP");
logInfo("============================================================");
logInfo("🔗 Connecting to Weaviate...");

weaviateService
  .initializeSchema()
  .then(() => {
    logInfo("✅ SCHEMA INITIALIZATION COMPLETE");
    logInfo("✅ Weaviate ready");
    logInfo("============================================================");
  })
  .catch((err) => {
    console.error("❌ Weaviate initialization failed:", err);
    logInfo("⚠️  Backend starting anyway, but Weaviate operations will fail");
  });

const app = createApp();
const PORT = process.env.PORT || 3000;

app.listen(PORT);

logInfo("\n============================================================");
logInfo("✅ BACKEND READY");
logInfo(`✅ Server is running at http://localhost:${PORT}`);
logInfo(`🗺️  Route index: http://localhost:${PORT}/api/routes`);
logInfo("🔐 Multi-tenancy enabled with automatic tenant filtering");
logInfo("============================================================\n");
