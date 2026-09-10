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
import { bootSecrets } from "./secret-boot";
import { loadDeploymentSettings } from "../infrastructure/persistence/repositories/deployment-settings-repository";
import { logInfo, logWarn, logError } from "../shared/pipeline-logger";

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
 *
 * The credentials come last, and they are the same kind of decision: a backend
 * without an encryption key would store every tenant credential in the clear,
 * so it exits rather than serving traffic it cannot keep secret.
 */
async function main(): Promise<void> {
  // Before the noisy passes, so the level the owner saved governs their output
  // too. A failure here is not a reason to refuse traffic — unlike the two passes
  // below, a logging level protects nothing — so the environment's policy stands
  // and the auth path reports the database problem itself.
  try {
    await loadDeploymentSettings();
  } catch (error) {
    logWarn(
      "⚠️  Could not read the saved logging settings, using the environment's:",
      error instanceof Error ? error.message : String(error),
    );
  }

  try {
    await weaviateService.initializeSchema();
  } catch (error) {
    logError("❌ Weaviate initialization failed:", error);
    process.exit(1);
  }

  logInfo("✅ SCHEMA INITIALIZATION COMPLETE");
  logInfo("✅ Weaviate ready");
  logInfo("============================================================");

  try {
    const secrets = await bootSecrets({ getClient: () => weaviateService.v3Client() });
    logInfo(
      `✅ Credentials encrypted at rest — ${secrets.rewritten} of ${secrets.rows} tenant config(s) migrated`,
    );
  } catch (error) {
    // The message is for the operator, so it is printed as it was written.
    // errorMessage() lower-cases for the retry classifiers, and a lower-cased
    // "encryption_key is not set" is a worse instruction than the real one.
    logError(
      "❌ Encryption at rest is not configured:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  }

  const app = createApp({ weaviateService });
  // A long read (an ERP call, a tree walk) can hold the connection silent for
  // minutes, and Elysia lets the server close an idle connection after 30 s.
  // Bun refuses an idleTimeout above 255, so 255 is the ceiling: the server
  // waits as long as the platform allows before cutting a silent connection.
  // Seconds, like Bun's own option, and in the options object Elysia hands to
  // Bun.serve.
  app.listen({ port: PORT, idleTimeout: 255 });

  logInfo("\n============================================================");
  logInfo("✅ BACKEND READY");
  logInfo(`✅ Server is running at http://localhost:${PORT}`);
  logInfo(`🗺️  Route index: http://localhost:${PORT}/api/routes`);
  logInfo("🔐 Multi-tenancy enabled with automatic tenant filtering");
  logInfo("============================================================\n");
}

void main();
