/**
 * DB Routes — Conversation / Tree persistence
 * Mirrors: remote/elysia/elysia/api/routes/db.py
 *
 * Endpoints (all prefixed /db):
 *   GET    /:user_id/saved_trees               → one page of conversations
 *   GET    /:user_id/load_tree/:conv_id         → load a single conversation
 *   POST   /:user_id/save_tree/:conv_id         → save / update a conversation
 *   DELETE /:user_id/delete_tree/:conv_id       → delete a conversation
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import { conversationPageRequest } from "@enviria/contracts";
import type { ConversationPageRequest } from "@enviria/contracts";
import type { ConversationPort, FeedbackVotesPort, TenantPort } from "./route-deps";
import { denialResponse } from "../http/denial";
import { resolveCallerScope, scopeDepsFor } from "../../application/tenancy/caller-scope";
import { purgeRawAuditForConversation } from "../../application/chat/raw-audit";
import {
  deleteConversation,
  type ConversationDeletionPort,
} from "../../application/conversation/conversation-deletion";
import { STATUS_BY_CODE } from "../http/errors";
import { logError } from "../../shared/pipeline-logger";

/**
 * A conversation saves a title and the tree itself. Both are optional because a
 * client may save an empty conversation, and `rebuild` stays `unknown[]` on
 * purpose: the tree is the model's own JSON, stored opaquely.
 */
const SAVE_TREE_BODY = t.Object({
  title: t.Optional(t.String()),
  rebuild: t.Optional(t.Array(t.Unknown())),
});

/**
 * A page with nothing in it, still shaped like a page.
 *
 * A caller whose tenant did not resolve, or whose read failed, is told the same
 * thing as a caller with no history: nothing here, nothing further. An envelope
 * that dropped `total` on the error path would leave the sidebar unable to tell
 * "empty" from "unread".
 */
function emptyPage(page: ConversationPageRequest) {
  return { trees: {}, total: 0, ...page };
}

export default function createDbRoutes(
  app: DecoratedApp,
  weaviateService: ConversationPort & FeedbackVotesPort & TenantPort,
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

  /**
   * What deleting a conversation has to clear: the rows the service owns, and
   * the audit buffer that lives in this process rather than in Weaviate.
   */
  const deletion: ConversationDeletionPort = {
    deleteFeedbackForConversation: (userId, conversationId) =>
      weaviateService.deleteFeedbackForConversation(userId, conversationId),
    deleteTree: (userId, conversationId) => weaviateService.deleteTree(userId, conversationId),
    purgeRawAudit: purgeRawAuditForConversation,
  };

  return app.group("/db", (app) =>
    app

      // ── GET /:user_id/saved_trees ─────────────────────────────────────────
      .get(
        "/:user_id/saved_trees",
        async ({ params, query, headers: reqHeaders }) => {
          const { user_id } = params;
          const headers = { "Cache-Control": "no-cache" };
          const page = conversationPageRequest(query);

          try {
            // Guests resolve to the showcase tenant, so their list works without
            // an account while never reaching another tenant's rows.
            const scoped = await callerScope(reqHeaders, user_id);
            if (!scoped.ok) return denialResponse(scoped.denial);
            const tenantId = scoped.scope.tenantId;
            if (!tenantId) {
              return new Response(JSON.stringify({ ...emptyPage(page), error: "" }), {
                status: 200,
                headers: { ...headers, "Content-Type": "application/json" },
              });
            }

            const { trees, total } = await weaviateService.getSavedTrees(
              scoped.scope.userId,
              tenantId,
              page,
            );
            return new Response(JSON.stringify({ trees, total, ...page, error: "" }), {
              status: 200,
              headers: { ...headers, "Content-Type": "application/json" },
            });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            logError("❌ /db saved_trees:", msg);
            return new Response(JSON.stringify({ ...emptyPage(page), error: msg }), {
              status: 500,
              headers: { ...headers, "Content-Type": "application/json" },
            });
          }
        },
        {
          // Bounded on the way in as well as on the way out: the contract clamps
          // the page, and this refuses a value that is not a number at all.
          query: t.Object({
            limit: t.Optional(t.Number()),
            offset: t.Optional(t.Number()),
          }),
        },
      )

      // ── GET /:user_id/load_tree/:conversation_id ──────────────────────────
      .get("/:user_id/load_tree/:conversation_id", async ({ params, headers: reqHeaders }) => {
        const { user_id, conversation_id } = params;
        const headers = { "Cache-Control": "no-cache" };

        try {
          const scoped = await callerScope(reqHeaders, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          const rebuild = await weaviateService.loadTree(scoped.scope.userId, conversation_id);
          // The ratings this reader cast on these turns, so the chat that
          // rebuilds the transcript can show them again. A transcript that
          // cannot be read is a failed read; ratings that cannot be read are
          // only missing ratings, and the transcript still opens.
          const feedback = await weaviateService
            .feedbackForConversation(scoped.scope.userId, conversation_id)
            .catch((e: unknown) => {
              logError("❌ /db load_tree ratings:", e instanceof Error ? e.message : e);
              return {};
            });
          return new Response(JSON.stringify({ rebuild, feedback, error: "" }), {
            status: 200,
            headers: { ...headers, "Content-Type": "application/json" },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logError("❌ /db load_tree:", msg);
          return new Response(JSON.stringify({ rebuild: [], feedback: {}, error: msg }), {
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
            logError("❌ /db save_tree:", msg);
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
            await deleteConversation(deletion, scoped.scope.userId, conversation_id);
            return { error: "" };
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            logError("❌ /db delete_tree:", msg);
            set.status = STATUS_BY_CODE.internal;
            return { error: msg };
          }
        },
      ),
  );
}
