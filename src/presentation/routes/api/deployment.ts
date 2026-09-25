/**
 * Deployment-level control: dropping a collection and the default config.
 *
 * The two endpoints here act on the deployment rather than on one tenant's
 * conversation. Split out of `routes/api.ts` as its own registry group.
 */

import type { DecoratedApp } from "../../../app/base";
import { defaultBackendConfig, defaultFrontendConfig } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import { asJsonObject } from "../../../shared/json-object";
import { ONLINE_CONFIG, buildModelsResponse } from "../../../domain/inference/model-registry";
import { logInfo, logError } from "../../../shared/pipeline-logger";
import { redactBackendConfig, redactFrontendConfig } from "../config-redaction";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import type { CollectionLifecyclePort, CollectionMetadataPort } from "../route-deps";
import { providerHost } from "./provider-host";

export const createApiDeploymentRoutes = (
  app: DecoratedApp,
  weaviateService: CollectionMetadataPort & CollectionLifecyclePort,
  runtime: RuntimeState,
) => {
  // DELETE /api/custom/delete/:collection_name
  // Mirrors remote/features/delete_collection.py
  const deleteCollection = app.delete(
    "/api/custom/delete/:collection_name",
    async ({ params, set }) => {
      const { collection_name } = params;
      logInfo(`\n🗑️  CUSTOM DELETE COLLECTION: ${collection_name}`);

      try {
        // 1. Delete the Analysis metadata object
        await weaviateService.deleteCollectionMetadata(collection_name).catch(() => null);

        // 2. Delete the Collection registry object so it doesn't re-appear
        await weaviateService.deleteCollectionRegistryEntry(collection_name).catch(() => null);

        // 3. Delete the actual Weaviate data class (all vectors/objects)
        await weaviateService.deleteWeaviateClass(collection_name).catch(() => null);

        logInfo(`✅ Collection deleted: ${collection_name}`);
        // Return status:"success" to match the frontend check in deleteCollection.ts
        return {
          status: "success",
          message: `Collection "${collection_name}" deleted`,
          deleted: collection_name,
          error: "",
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logError("❌ Error deleting collection:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { status: "error", message: msg, error: msg };
      }
    },
  );

  // POST /api/default_config
  // Returns system defaults merged with any request body overrides.
  // Mirrors the config shape expected by the frontend importer.
  // The overrides are caller-chosen keys, so the body is checked as an object
  // (`asJsonObject`) instead of through a schema that would reshape a stray array.
  // The defaults read the deployment's credentials from the environment and the
  // route has no gate, so they leave masked like every other config response.
  return deleteCollection.post("/api/default_config", ({ body, set }) => {
    const overrides = asJsonObject(body ?? {});
    if (!overrides) {
      set.status = 422;
      return { error: "Request body must be a JSON object" };
    }

    const defaults = {
      processing_mode: runtime.processingMode,
      cloud: {
        model: ONLINE_CONFIG.BASE_MODEL,
        embedding_model: "gemini-embedding-001",
        generative_model: ONLINE_CONFIG.COMPLEX_MODEL,
        api_endpoint: providerHost(ONLINE_CONFIG.BASE_PROVIDER),
      },
      local: {
        ocr_model: "unsloth/DeepSeek-OCR-2",
        extraction_model: "gpt-3.5-turbo", // alias → Qwen 3 4B via temp_router
        ocr_url: "http://localhost:8082/v1/chat/completions",
        router_url: "http://localhost:8090/v1/chat/completions",
        vectorizer: "none",
      },
      weaviate: {
        host: process.env.WEAVIATE_HOST ?? "localhost",
        port: parseInt(process.env.WEAVIATE_PORT ?? "8080"),
        grpc_port: parseInt(process.env.WEAVIATE_GRPC_PORT ?? "50051"),
      },
      backend_config: redactBackendConfig(defaultBackendConfig("default")),
      frontend_config: redactFrontendConfig(defaultFrontendConfig()),
      available_models: buildModelsResponse(),
    };

    return { ...defaults, ...overrides };
  });
};
