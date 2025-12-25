/**
 * DB Routes — Conversation / Tree persistence
 * Mirrors: remote/elysia/elysia/api/routes/db.py
 *
 * Endpoints (all prefixed /db):
 *   GET    /:user_id/saved_trees               → list all conversations
 *   GET    /:user_id/load_tree/:conv_id         → load a single conversation
 *   POST   /:user_id/save_tree/:conv_id         → save / update a conversation
 *   DELETE /:user_id/delete_tree/:conv_id       → delete a conversation
 */

import type { Elysia } from "elysia";
import type { WeaviateService } from "../weaviate/service";

export default function createDbRoutes(app: Elysia, weaviateService: WeaviateService) {
  return app.group("/db", (app) =>
    app

      // ── GET /:user_id/saved_trees ─────────────────────────────────────────
      .get("/:user_id/saved_trees", async ({ params }) => {
        const { user_id } = params;
        const headers = { "Cache-Control": "no-cache" };

        try {
          // Resolve tenant — guests fall back to the showcase tenant so their
          // conversation list works too. Empty list when nothing resolves.
          const tenantId = await weaviateService.resolveTenantForUser(user_id);
          if (!tenantId) {
            return new Response(JSON.stringify({ trees: {}, error: "" }), {
              status: 200,
              headers: { ...headers, "Content-Type": "application/json" },
            });
          }

          const trees = await weaviateService.getSavedTrees(user_id, tenantId);
          return new Response(JSON.stringify({ trees, error: "" }), {
            status: 200,
            headers: { ...headers, "Content-Type": "application/json" },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("❌ /db saved_trees:", msg);
          return new Response(JSON.stringify({ trees: {}, error: msg }), {
            status: 500,
            headers: { ...headers, "Content-Type": "application/json" },
          });
        }
      })

      // ── GET /:user_id/load_tree/:conversation_id ──────────────────────────
      .get("/:user_id/load_tree/:conversation_id", async ({ params }) => {
        const { user_id, conversation_id } = params;
        const headers = { "Cache-Control": "no-cache" };

        try {
          const rebuild = await weaviateService.loadTree(user_id, conversation_id);
          return new Response(JSON.stringify({ rebuild, error: "" }), {
            status: 200,
            headers: { ...headers, "Content-Type": "application/json" },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("❌ /db load_tree:", msg);
          return new Response(JSON.stringify({ rebuild: [], error: msg }), {
            status: 500,
            headers: { ...headers, "Content-Type": "application/json" },
          });
        }
      })

      // ── POST /:user_id/save_tree/:conversation_id ─────────────────────────
      .post("/:user_id/save_tree/:conversation_id", async ({ params, body, set }) => {
        const { user_id, conversation_id } = params;
        const { title = "Untitled", rebuild = [] } = (body as { title?: string; rebuild?: unknown[] }) ?? {};

        try {
          // Guests persist under the showcase tenant, keyed by their device
          // fingerprint, so history stays isolated per visitor instead of
          // landing in a "default" tenant no reader ever queries.
          const tenantId = await weaviateService.resolveTenantForUser(user_id);
          if (!tenantId) {
            set.status = 400;
            return { error: "User has no associated tenants" };
          }

          await weaviateService.saveTree(conversation_id, user_id, tenantId, title, rebuild);
          return { error: "" };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("❌ /db save_tree:", msg);
          set.status = 500;
          return { error: msg };
        }
      })

      // ── DELETE /:user_id/delete_tree/:conversation_id ─────────────────────
      .delete("/:user_id/delete_tree/:conversation_id", async ({ params, set }) => {
        const { user_id, conversation_id } = params;

        try {
          await weaviateService.deleteTree(user_id, conversation_id);
          return { error: "" };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("❌ /db delete_tree:", msg);
          set.status = 500;
          return { error: msg };
        }
      })
  );
}

