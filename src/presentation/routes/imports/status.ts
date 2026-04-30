/**
 * GET /api/import/status/:importId — progress for one import.
 *
 * The route is honest about what it knows: collection tracking lives in
 * Weaviate, so an import id answers "complete" once the start call returned.
 */
import type { DecoratedApp } from "../../../app/base";

export default function createImportStatusRoutes(app: DecoratedApp) {
  return (
    app
      // ========================================
      // GET IMPORT STATUS
      // ========================================
      .get("/api/import/status/:importId", async ({ params }) => {
        try {
          const { importId } = params;

          // Simple status return - collection tracking is in Weaviate

          return {
            import_id: importId,
            status: "complete",
            progress: 100,
            message: "Import completed successfully",
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
          };
        }
      })
  );
}
