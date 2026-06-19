/**
 * GET /api/import/supported-types — what the importer accepts.
 *
 * Answered from the router that will actually embed the files, so the list
 * cannot drift from the handlers that read them.
 */
import type { DecoratedApp } from "../../../app/base";
import { embeddingRouter } from "./ingestion";

export default function createImportSupportedTypesRoutes(app: DecoratedApp) {
  return (
    app
      // ========================================
      // GET SUPPORTED FILE TYPES
      // ========================================
      .get("/api/import/supported-types", async () => {
        return {
          types: embeddingRouter.getSupportedTypes(),
          embedders: [
            {
              provider: "local",
              models: [
                {
                  name: "sentence-transformers/all-mpnet-base-v2",
                  dimension: 384,
                  description: "Best for text & semantic search",
                },
                {
                  name: "sentence-transformers/all-minilm-l6-v2",
                  dimension: 384,
                  description: "Faster, lighter alternative",
                },
                {
                  name: "Xenova/gte-small",
                  dimension: 384,
                  description: "Best for CSV & structured data",
                },
              ],
            },
          ],
        };
      })
  );
}
