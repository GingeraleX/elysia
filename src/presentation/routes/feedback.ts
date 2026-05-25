/**
 * Feedback Routes
 * Mirrors: elysia/api/routes/feedback.py
 */
import { unavailable } from "../../domain/errors";
import { fail } from "../http/errors";
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { FeedbackRoutesPort, TenantPort } from "./route-deps";
import { extractToken, verifyToken } from "../middleware/tenancy";
import { denialResponse } from "../http/denial";
import { resolveCallerScope, scopeDepsFor } from "../../application/tenancy/caller-scope";
import { isSuperAdminEmail } from "../middleware/super-admin";
import { logInfo } from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";

/**
 * A vote names a user, but the scope decides whether that user is the caller;
 * the schema only guarantees the four fields are present and well-typed.
 */
const FEEDBACK_VOTE_BODY = t.Object({
  user_id: t.String({ minLength: 1 }),
  conversation_id: t.String({ minLength: 1 }),
  query_id: t.String({ minLength: 1 }),
  feedback: t.Number(),
});

const FEEDBACK_CLEAR_BODY = t.Object({
  user_id: t.String({ minLength: 1 }),
  conversation_id: t.String({ minLength: 1 }),
  query_id: t.String({ minLength: 1 }),
});

export default function createFeedbackRoutes(
  app: DecoratedApp,
  weaviateService: FeedbackRoutesPort & TenantPort,
) {
  return (
    app
      .post(
        "/feedback/add",
        async ({ body, headers, set }) => {
          try {
            const { user_id, conversation_id, query_id, feedback } = body;
            // The body names a user; the scope decides whether it may. A member can
            // only vote as themselves, a guest only as their own fingerprint.
            const scoped = await resolveCallerScope(
              { authorization: headers.authorization, claimedUserId: user_id, action: "write" },
              scopeDepsFor(weaviateService),
            );
            if (!scoped.ok) return denialResponse(scoped.denial);
            logInfo(
              `\n👍 ADD FEEDBACK: user=${scoped.scope.userId} conv=${conversation_id} query=${query_id}`,
            );

            await weaviateService.saveFeedback({
              user_id: scoped.scope.userId,
              conversation_id,
              query_id,
              feedback,
            });
            return { error: "" };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to add feedback";
            console.error("❌ Error adding feedback:", message);
            const mapped = fail(unavailable(message, error), set);
            return { error: mapped.message };
          }
        },
        { body: FEEDBACK_VOTE_BODY },
      )

      .post(
        "/feedback/remove",
        async ({ body, headers, set }) => {
          try {
            const { user_id, conversation_id, query_id } = body;
            const scoped = await resolveCallerScope(
              { authorization: headers.authorization, claimedUserId: user_id, action: "write" },
              scopeDepsFor(weaviateService),
            );
            if (!scoped.ok) return denialResponse(scoped.denial);
            logInfo(
              `\n👎 REMOVE FEEDBACK: user=${scoped.scope.userId} conv=${conversation_id} query=${query_id}`,
            );

            await weaviateService.deleteFeedback({
              user_id: scoped.scope.userId,
              conversation_id,
              query_id,
            });
            return { error: "" };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to remove feedback";
            console.error("❌ Error removing feedback:", message);
            const mapped = fail(unavailable(message, error), set);
            return { error: mapped.message };
          }
        },
        { body: FEEDBACK_CLEAR_BODY },
      )

      /**
       * List votes with the snapshot the evaluation page renders.
       *
       * Reads the Feedback class directly rather than through
       * /collections/:user_id/view/... — that endpoint is gated on tenant
       * membership, and guests vote with a device fingerprint that owns no
       * tenant, so their feedback would never be listed.
       *
       * Scoped per tenant: the caller's own tenant comes from the JWT (guests
       * and tokenless callers fall back to the showcase tenant, the same scope
       * guest chat reads). Only OWNER may widen to every tenant via ?scope=all.
       */
      .get("/feedback/list", async ({ headers, query, set }) => {
        try {
          const params = (query ?? {}) as Record<string, string | undefined>;
          const page_number = Number(params.page ?? 1) || 1;
          const page_size = Number(params.page_size ?? 20) || 20;
          const sort_on = String(params.sort_on ?? "feedback_date");
          const ascending = String(params.ascending ?? "false") === "true";
          const filter = String(params.filter ?? "all");

          // Identify the caller from the bearer token the frontend attaches.
          const token = extractToken(headers.authorization);
          const caller = token ? await verifyToken(token) : null;
          const isOwner = caller?.role === "OWNER" || isSuperAdminEmail(caller?.email);
          const crossTenant = params.scope === "all" && isOwner;

          let tenant_id: string | null = null;
          if (!crossTenant) {
            try {
              if (caller?.tenantId) {
                tenant_id = caller.tenantId;
              } else if (caller?.userId) {
                tenant_id = await weaviateService.resolveTenantForUser(caller.userId);
              } else {
                tenant_id = await weaviateService.getShowcaseTenantId();
              }
            } catch {
              tenant_id = ""; // unresolvable scope shows nothing, never everything
            }
            // A caller genuinely without a tenant still sees the showcase board.
            if (tenant_id === null)
              tenant_id = await weaviateService.getShowcaseTenantId().catch(() => "");
            if (tenant_id === null) tenant_id = "";
          }

          logInfo(
            `\n📋 LIST FEEDBACK: page=${page_number} size=${page_size} sort=${sort_on} asc=${ascending} filter=${filter} tenant=${crossTenant ? "ALL" : tenant_id}`,
          );

          const { properties, items, total } = await weaviateService.listFeedback({
            page_number,
            page_size,
            sort_on,
            ascending,
            filter,
            tenant_id,
          });

          return { properties, items, total_feedback: total, error: "" };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to list feedback";
          console.error("❌ Error listing feedback:", message);
          set.status = STATUS_BY_CODE.internal;
          return { properties: {}, items: [], total_feedback: 0, error: message };
        }
      })

      .get("/feedback/metadata/:user_id", async ({ params, set }) => {
        try {
          const { user_id } = params;
          logInfo(`\n📊 GET FEEDBACK METADATA: user=${user_id}`);

          const metadata = await weaviateService.getFeedbackMetadata(user_id);
          return { error: "", ...metadata };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Failed to get feedback metadata";
          console.error("❌ Error getting feedback metadata:", message);
          const mapped = fail(unavailable(message, error), set);
          return { error: mapped.message };
        }
      })
  );
}
