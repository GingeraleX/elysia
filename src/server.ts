/**
 * Process entry point. Builds the application, initialises Weaviate, then listens.
 * Kept apart from `app.ts` so importing the application never opens a port.
 *
 * This module owns process-level choices: it creates the one data-layer instance
 * the process uses, hands it to `createApp()`, and starts the schema
 * initialisation against that same object. `createApp()` would otherwise build
 * its own instance, and the schema pass would run against a different one.
 */
import { createApp } from "./app";
import { WeaviateService } from "./weaviate/service";
import { logInfo } from "./services/pipeline-logger";

logInfo("\n📡 BACKEND STARTING UP");
logInfo("============================================================");
logInfo("🔗 Connecting to Weaviate...");

const weaviateService = new WeaviateService();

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

const app = createApp({ weaviateService });
const PORT = process.env.PORT || 3000;

app.listen(PORT);

logInfo("\n============================================================");
logInfo("✅ BACKEND READY");
logInfo(`✅ Server is running at http://localhost:${PORT}`);
logInfo(`🗺️  Route index: http://localhost:${PORT}/api/routes`);
logInfo("🔐 Multi-tenancy enabled with automatic tenant filtering");
logInfo("============================================================\n");
