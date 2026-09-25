import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { DecidedWrite, ErpDecisionPort } from "../../application/erp/erp-approval-service";
import type { ErpWriteBatch, ErpWriteResult } from "../../domain/erp/erp-writer";
import { resolveCallerScope, type ScopeDeps } from "../../application/tenancy/caller-scope";
import { extractToken } from "../middleware/tenancy";
import { denialResponse } from "../http/denial";
import { fail } from "../http/errors";
import { isAppError, unavailable } from "../../domain/errors";
import { detectLocale, getMessages } from "../../domain/locales";

/**
 * The human side of an ERP write: the queue of proposals a caller staged, and
 * the two decisions they may make on one — approve (which executes it under
 * their own assigned credential) or cancel.
 *
 * The model proposes through the chat turn and can reach none of these routes.
 * Every decision is the caller's own: the service refuses a proposal staged by
 * another user or in another tenant, so naming an id is not a way to act on
 * someone else's write.
 */

/** How many recent decisions the card keeps as a visible trace of what was decided. */
const DECIDED_WRITE_TRACE_LIMIT = 10;

/** A proposal as the approval card reads it: the writes parsed, the result typed by status. */
function proposalResponse(record: DecidedWrite) {
  return {
    id: record.id,
    connectionId: record.connection_id,
    model: record.model,
    method: record.method,
    summary: record.summary,
    status: record.status,
    queries: JSON.parse(record.payload) as ErpWriteBatch,
    // Executed carries JSON {ids}; failed carries a safe message; undecided carries null.
    result:
      record.status === "executed" && record.result
        ? (JSON.parse(record.result) as ErpWriteResult)
        : record.result,
    createdAt: record.created_at,
    expiresAt: record.expires_at,
    decidedAt: record.decided_at,
    undoOf: record.undo_of,
    // The read-back stored at approval, so the trace keeps its records table.
    ...(record.records ? { records: record.records } : {}),
  };
}

export function createErpApprovalRoutes(
  app: DecoratedApp,
  deps: { approvals: ErpDecisionPort; scope: ScopeDeps },
) {
  return app
    .get(
      "/erp/writes",
      async ({ headers, query, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const pending = await deps.approvals.list(scoped.scope, query.conversation, query.query);
          const decided = await deps.approvals.listDecided(
            scoped.scope,
            DECIDED_WRITE_TRACE_LIMIT,
            query.conversation,
            query.query,
          );
          return {
            writes: pending.map(proposalResponse),
            decided: decided.map(proposalResponse),
          };
        } catch (error) {
          return fail(
            isAppError(error) ? error : unavailable("ERP approvals are unavailable"),
            set,
          );
        }
      },
      {
        query: t.Object({
          conversation: t.Optional(t.String({ maxLength: 64 })),
          query: t.Optional(t.String({ maxLength: 64 })),
        }),
      },
    )
    .post(
      "/erp/writes/:id/approve",
      async ({ headers, params, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const decided = await deps.approvals.approve(scoped.scope, params.id);
          return { write: proposalResponse(decided) };
        } catch (error) {
          return fail(
            isAppError(error) ? error : unavailable("ERP approvals are unavailable"),
            set,
          );
        }
      },
      { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) },
    )
    .post(
      "/erp/writes/:id/cancel",
      async ({ headers, params, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const decided = await deps.approvals.cancel(scoped.scope, params.id);
          return { write: proposalResponse(decided) };
        } catch (error) {
          return fail(
            isAppError(error) ? error : unavailable("ERP approvals are unavailable"),
            set,
          );
        }
      },
      { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) },
    )
    .post(
      "/erp/writes/:id/undo",
      async ({ headers, params, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const staged = await deps.approvals.undo(
            scoped.scope,
            params.id,
            getMessages(detectLocale(headers["accept-language"])),
          );
          return { write: proposalResponse(staged) };
        } catch (error) {
          return fail(
            isAppError(error) ? error : unavailable("ERP approvals are unavailable"),
            set,
          );
        }
      },
      { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) },
    );
}
