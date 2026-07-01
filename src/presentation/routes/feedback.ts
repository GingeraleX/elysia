/**
 * Feedback Routes
 * Mirrors: elysia/api/routes/feedback.py
 */
import { conflict, forbidden, notFound, unavailable, type AppError } from "../../domain/errors";
import { fail } from "../http/errors";
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { FeedbackRoutesPort, TenantPort } from "./route-deps";
import { extractToken, verifyToken } from "../middleware/tenancy";
import { denialResponse } from "../http/denial";
import {
  resolveCallerScope,
  resolveAdminScope,
  scopeDepsFor,
} from "../../application/tenancy/caller-scope";
import { isSuperAdminEmail } from "../middleware/super-admin";
import { logInfo, logError } from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { recordFeedback } from "../../application/feedback/record";
import { replayTurn, type ReplayRefusal } from "../../application/feedback/replay";
import type { TurnRunner } from "../../application/chat/chat-turn-port";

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

/**
 * The turn to re-run.
 *
 * The same three keys as a vote, plus the interface language: the re-run
 * answers in the reader's language, and a turn is told the language it must
 * answer in rather than guessing it.
 */
const FEEDBACK_RERUN_BODY = t.Object({
  user_id: t.String({ minLength: 1 }),
  conversation_id: t.String({ minLength: 1 }),
  query_id: t.String({ minLength: 1 }),
  locale: t.Optional(t.String()),
});

/**
 * What the feedback routes need beyond the data layer.
 *
 * The re-run drives a real turn, and the route has no business knowing how a
 * turn is put together: it asks for one to be run and reads the answer.
 */
export interface FeedbackRoutesDeps {
  /** Runs a turn on the re-run's behalf. */
  runTurn: TurnRunner;
}

/**
 * Why a re-run was refused, as the error it raises.
 *
 * A table rather than a switch in the handler: the refusal is a decision the
 * application already made, and the route only says what it means over HTTP.
 */
const REPLAY_REFUSALS: Record<ReplayRefusal, () => AppError> = {
  "not-found": () => notFound("No rating was cast on that turn"),
  forbidden: () => forbidden("That turn belongs to another tenant"),
  "conversation-gone": () => notFound("That conversation was deleted"),
  "no-history": () => conflict("That rating kept no history, so there is nothing to re-run"),
  "not-completed": () => unavailable("The re-run did not reach an answer"),
};

export default function createFeedbackRoutes(
  app: DecoratedApp,
  weaviateService: FeedbackRoutesPort & TenantPort,
  deps: FeedbackRoutesDeps,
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

            // The rating is kept with the turn it was cast on: the question, the
            // answer and the trace. A rating on its own cannot be acted on, and
            // cannot be replayed.
            await recordFeedback({
              userId: scoped.scope.userId,
              conversationId: conversation_id,
              queryId: query_id,
              feedback,
              tenantId: scoped.scope.tenantId,
              transcript: weaviateService,
              votes: weaviateService,
            });
            return { error: "" };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to add feedback";
            logError("❌ Error adding feedback:", message);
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
            logError("❌ Error removing feedback:", message);
            const mapped = fail(unavailable(message, error), set);
            return { error: mapped.message };
          }
        },
        { body: FEEDBACK_CLEAR_BODY },
      )

      /**
       * Re-run a rated turn, with the rating applied.
       *
       * On demand and tenant-scoped, as the ADR says: the caller is scoped
       * like every other write, and the vote's own tenant decides whether it
       * may be replayed at all. Nothing re-runs a turn by itself — this route
       * is the whole of the "on demand".
       *
       * The re-run is a **second** turn: the answer the reader already saw is
       * not rewritten, and the new turn says in its trace which turn it
       * re-runs and with what rating.
       */
      .post(
        "/feedback/rerun",
        async ({ body, headers, set }) => {
          try {
            const { user_id, conversation_id, query_id, locale = "" } = body;
            const scoped = await resolveCallerScope(
              { authorization: headers.authorization, claimedUserId: user_id, action: "write" },
              scopeDepsFor(weaviateService),
            );
            if (!scoped.ok) return denialResponse(scoped.denial);

            const outcome = await replayTurn({
              userId: scoped.scope.userId,
              conversationId: conversation_id,
              queryId: query_id,
              tenantId: scoped.scope.tenantId ?? "",
              locale,
              votes: weaviateService,
              conversations: weaviateService,
              runTurn: deps.runTurn,
            });

            if (!outcome.ok) {
              logInfo(
                `\n🔁 RERUN FEEDBACK REFUSED: user=${scoped.scope.userId} conv=${conversation_id} query=${query_id} reason=${outcome.reason}`,
              );
              const mapped = fail(REPLAY_REFUSALS[outcome.reason](), set);
              return { error: mapped.message };
            }

            logInfo(
              `\n🔁 RERUN FEEDBACK: user=${scoped.scope.userId} conv=${conversation_id} query=${query_id} tenant=${scoped.scope.tenantId ?? ""} new_query=${outcome.queryId}`,
            );
            return { error: "", query_id: outcome.queryId, answer: outcome.answer };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to re-run the turn";
            logError("❌ Error re-running the turn:", message);
            const mapped = fail(unavailable(message, error), set);
            return { error: mapped.message };
          }
        },
        { body: FEEDBACK_RERUN_BODY },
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
          logError("❌ Error listing feedback:", message);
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
          logError("❌ Error getting feedback metadata:", message);
          const mapped = fail(unavailable(message, error), set);
          return { error: mapped.message };
        }
      })

      // The admin evaluation summary: every vote cast by the space's members,
      // aggregated for the chart. Tenant-scoped and gated to tenant admins.
      .get("/admin/feedback/summary", async ({ headers, set }) => {
        try {
          const scoped = await resolveAdminScope(
            { authorization: headers.authorization, action: "read" },
            scopeDepsFor(weaviateService),
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const metadata = await weaviateService.getFeedbackMetadataByTenant(scoped.scope.tenantId);
          return { error: "", ...metadata };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Failed to get tenant feedback summary";
          logError("❌ Error getting tenant feedback summary:", message);
          const mapped = fail(unavailable(message, error), set);
          return { error: mapped.message };
        }
      })
  );
}
