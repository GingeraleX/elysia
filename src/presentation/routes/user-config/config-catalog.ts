/**
 * `GET /user/config/models` — the model catalog the settings screen reads.
 *
 * Extracted from `user-config.ts`. The route touches no tenant, no user id,
 * no runtime state and no Weaviate call — it is a pure read of the model
 * registry's static tables plus the built response shape, so keeping it in
 * a factory of its own means the read and write groups cannot accidentally
 * start depending on it (and vice versa: adding a model does not touch
 * the config routes).
 *
 * Chained factory: no return type annotation, for the reason every split
 * records — see `guest-collections.ts`.
 */
import type { DecoratedApp } from "../../../app/base";
import {
  buildModelsResponse,
  CLOUD_EMBED_MODELS,
  LOCAL_EMBED_MODELS,
} from "../../../domain/inference/model-registry";

export function createConfigCatalogRoutes(app: DecoratedApp) {
  return (
    app
      // Get available models (including embed model catalog)
      .get("/user/config/models", async () => {
        return {
          success: true,
          error: "",
          models: buildModelsResponse(),
          embed_models: {
            local: LOCAL_EMBED_MODELS.map((m) => ({
              value: m.value,
              label: m.label,
              dims: m.dims,
            })),
            cloud: CLOUD_EMBED_MODELS.map((m) => ({
              value: m.value,
              label: m.label,
              dims: m.dims,
              provider: m.provider,
            })),
          },
        };
      })
  );
}
