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

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import type { ConversationPort, TenantPort } from "./route-deps";
import { denialResponse } from "../http/denial";
import { resolveCallerScope, scopeDepsFor } from "../../application/tenancy/caller-scope";
import { STATUS_BY_CODE } from "../http/errors";

/**
 * A conversation saves a title and the tree itself. Both are optional because a
 * client may save an empty conversation, and `rebuild` stays `unknown[]` on
 * purpose: the tree is the model's own JSON, stored opaquely.
 */
const SAVE_TREE_BODY = t.Object({
  title: t.Optional(t.String()),
  rebuild: t.Optional(t.Array(t.Unknown())),
});

export default function createDbRoutes(
  app: DecoratedApp,
  weaviateService: ConversationPort & TenantPort,
) {
  /**
   * Conversation rows are addressed by `:user_id` in the path, which used to be
   * taken at face value: the tenant — and the rows — were whatever the path
   * said. The scope resolves that once, so a guest can only reach guest rows in
   * the showcase tenant and a member cannot name someone else at all.
   */
  const callerScope = async (
    headers: { authorization?: string } | undefined,
    claimedUserId?: string,
    action: "read" | "write" = "read",
  ) =>
    resolveCallerScope(
      { authorization: headers?.authorization, claimedUserId, action },
      scopeDepsFor(weaviateService),
    );

  return app.group("/db", (app) =>
    app

      // ── GET /:user_id/saved_trees ─────────────────────────────────────────
      .get("/:user_id/saved_trees", async ({ params, headers: reqHeaders }) => {
        const { user_id } = params;
        const headers = { "Cache-Control": "no-cache" };

        try {
          // Guests resolve to the showcase tenant, so their list works without
          // an account while never reaching another tenant's rows.
          const scoped = await callerScope(reqHeaders, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          const tenantId = scoped.scope.tenantId;
          if (!tenantId) {
            return new Response(JSON.stringify({ trees: {}, error: "" }), {
              status: 200,
              headers: { ...headers, "Content-Type": "application/json" },
            });
          }

          const trees = await weaviateService.getSavedTrees(scoped.scope.userId, tenantId);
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
      .get("/:user_id/load_tree/:conversation_id", async ({ params, headers: reqHeaders }) => {
        const { user_id, conversation_id } = params;
        const headers = { "Cache-Control": "no-cache" };

        try {
          const scoped = await callerScope(reqHeaders, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          const rebuild = await weaviateService.loadTree(scoped.scope.userId, conversation_id);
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
      .post(
        "/:user_id/save_tree/:conversation_id",
        async ({ params, body, headers: reqHeaders, set }) => {
          const { user_id, conversation_id } = params;
          const { title = "Untitled", rebuild = [] } = body ?? {};

          try {
            // Guests persist under the showcase tenant, keyed by their device
            // fingerprint, so history stays isolated per visitor instead of
            // landing in a "default" tenant no reader ever queries.
            const scoped = await callerScope(reqHeaders, user_id, "write");
            if (!scoped.ok) return denialResponse(scoped.denial);
            const tenantId = scoped.scope.tenantId;
            if (!tenantId) {
              set.status = STATUS_BY_CODE.invalid_input;
              return { error: "User has no associated tenants" };
            }

            await weaviateService.saveTree(
              conversation_id,
              scoped.scope.userId,
              tenantId,
              title,
              rebuild,
            );
            return { error: "" };
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("❌ /db save_tree:", msg);
            set.status = STATUS_BY_CODE.internal;
            return { error: msg };
          }
        },
        // Absent body keeps the old defaults rather than failing the save.
        { body: t.Optional(SAVE_TREE_BODY) },
      )

      // ── DELETE /:user_id/delete_tree/:conversation_id ─────────────────────
      .delete(
        "/:user_id/delete_tree/:conversation_id",
        async ({ params, headers: reqHeaders, set }) => {
          const { user_id, conversation_id } = params;

          try {
            const scoped = await callerScope(reqHeaders, user_id, "write");
            if (!scoped.ok) return denialResponse(scoped.denial);
            await weaviateService.deleteTree(scoped.scope.userId, conversation_id);
            return { error: "" };
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("❌ /db delete_tree:", msg);
            set.status = STATUS_BY_CODE.internal;
            return { error: msg };
          }
        },
      ),
  );
}
