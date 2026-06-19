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
import { WeaviateService } from "../infrastructure/weaviate/service";
import { logInfo } from "../shared/pipeline-logger";

logInfo("\n📡 BACKEND STARTING UP");
logInfo("============================================================");
logInfo("🔗 Connecting to Weaviate...");

const weaviateService = new WeaviateService();
const PORT = process.env.PORT || 3000;

/**
 * Boot in the order that keeps a broken data layer off the network.
 *
 * Schema initialisation used to be fire-and-forget: a failure was logged and the
 * server listened anyway, so every request then failed one at a time. Since the v2
 * client was removed, all object reads and writes go over gRPC, and
 * waitForWeaviate() fails hard when that channel is closed — a process in that
 * state can serve nothing, so it exits instead of listening.
 */
async function main(): Promise<void> {
  try {
    await weaviateService.initializeSchema();
  } catch (error) {
    console.error("❌ Weaviate initialization failed:", error);
    process.exit(1);
  }

  logInfo("✅ SCHEMA INITIALIZATION COMPLETE");
  logInfo("✅ Weaviate ready");
  logInfo("============================================================");

  const app = createApp({ weaviateService });
  app.listen(PORT);

  logInfo("\n============================================================");
  logInfo("✅ BACKEND READY");
  logInfo(`✅ Server is running at http://localhost:${PORT}`);
  logInfo(`🗺️  Route index: http://localhost:${PORT}/api/routes`);
  logInfo("🔐 Multi-tenancy enabled with automatic tenant filtering");
  logInfo("============================================================\n");
}

void main();
