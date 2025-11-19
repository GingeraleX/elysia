/**
 * Feedback Routes
 * Mirrors: elysia/api/routes/feedback.py
 */
import { Elysia, t } from "elysia";
import { WeaviateService } from "../weaviate/service";

export default function createFeedbackRoutes(app: Elysia, weaviateService: WeaviateService) {
  return app
    .post("/feedback/add", async ({ body, set }) => {
      try {
        const { user_id, conversation_id, query_id, feedback } = body as any;
        console.log(`\n👍 ADD FEEDBACK: user=${user_id} conv=${conversation_id} query=${query_id}`);

        await weaviateService.saveFeedback({ user_id, conversation_id, query_id, feedback });
        return { error: "" };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to add feedback";
        console.error("❌ Error adding feedback:", message);
        set.status = 500;
        return { error: message };
      }
    })

    .post("/feedback/remove", async ({ body, set }) => {
      try {
        const { user_id, conversation_id, query_id } = body as any;
        console.log(`\n👎 REMOVE FEEDBACK: user=${user_id} conv=${conversation_id} query=${query_id}`);

        await weaviateService.deleteFeedback({ user_id, conversation_id, query_id });
        return { error: "" };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to remove feedback";
        console.error("❌ Error removing feedback:", message);
        set.status = 500;
        return { error: message };
      }
    })

    .get("/feedback/metadata/:user_id", async ({ params, set }) => {
      try {
        const { user_id } = params;
        console.log(`\n📊 GET FEEDBACK METADATA: user=${user_id}`);

        const metadata = await weaviateService.getFeedbackMetadata(user_id);
        return { error: "", ...metadata };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to get feedback metadata";
        console.error("❌ Error getting feedback metadata:", message);
        set.status = 500;
        return { error: message };
      }
    });
}

