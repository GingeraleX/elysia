import { t } from "elysia";
import { ErpConnectionSchema, ErpSettingsSchema } from "@enviria/contracts";
import type { ErpReaderFactory } from "../../application/erp/erp-access";
import type { DecoratedApp } from "../../app/base";
import { ErpSettingsService, type ErpConfigPort } from "../../application/erp/erp-settings-service";
import { resolveOwnerScope, type ScopeDeps } from "../../application/tenancy/caller-scope";
import { extractToken } from "../middleware/tenancy";
import { denialResponse } from "../http/denial";
import { fail } from "../http/errors";
import { invalidInput, isAppError, unavailable } from "../../domain/errors";

export function createErpRoutes(
  app: DecoratedApp,
  deps: { config: ErpConfigPort; scope: ScopeDeps; createReader?: ErpReaderFactory },
) {
  const service = new ErpSettingsService(deps.config);
  // The account whose tenant the owner is inspecting. Absent means the owner's
  // own tenant; the resolver turns a named account into its tenant and refuses a
  // non-owner naming anyone, so this is the owner's per-tenant inspector, not a
  // way to read across tenants. A raw `tenant_id` is deliberately not honoured.
  const targetQuery = { query: t.Object({ user_id: t.Optional(t.String()) }) };
  return app
    .get(
      "/settings/owner/erp",
      async ({ headers, query, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveOwnerScope(
            { authorization: headers.authorization, claimedUserId: query.user_id, action: "read" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          if (!scoped.scope.tenantId) return denialResponse("forbidden");
          return { erp: await service.get(scoped.scope.tenantId) };
        } catch (error) {
          return fail(isAppError(error) ? error : unavailable("ERP settings are unavailable"), set);
        }
      },
      targetQuery,
    )
    .post(
      "/settings/owner/erp/test",
      async ({ headers, body, query, request, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveOwnerScope(
            { authorization: headers.authorization, claimedUserId: query.user_id, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          if (!scoped.scope.tenantId) return denialResponse("forbidden");
          const result = await service.test(
            scoped.scope.tenantId,
            body.connection,
            body.credentialId,
            deps.createReader,
            request.signal,
          );
          return { ...result };
        } catch (error) {
          return fail(isAppError(error) ? error : unavailable("ERP settings are unavailable"), set);
        }
      },
      {
        ...targetQuery,
        body: t.Object(
          {
            connection: ErpConnectionSchema,
            credentialId: t.String({ minLength: 1, maxLength: 80 }),
          },
          { additionalProperties: false },
        ),
        error: ({ code, set }) =>
          fail(
            code === "VALIDATION" || code === "PARSE"
              ? invalidInput("Invalid ERP connection")
              : unavailable("ERP connection test is unavailable"),
            set,
          ),
      },
    )
    .patch(
      "/settings/owner/erp",
      async ({ headers, body, query, set }) => {
        try {
          if (!extractToken(headers.authorization)) return denialResponse("unauthenticated");
          const scoped = await resolveOwnerScope(
            { authorization: headers.authorization, claimedUserId: query.user_id, action: "write" },
            deps.scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          if (!scoped.scope.tenantId) return denialResponse("forbidden");
          return { erp: await service.save(scoped.scope.tenantId, scoped.scope.userId, body.erp) };
        } catch (error) {
          return fail(isAppError(error) ? error : unavailable("ERP settings are unavailable"), set);
        }
      },
      {
        ...targetQuery,
        body: t.Object({ erp: ErpSettingsSchema }, { additionalProperties: false }),
        error: ({ code, set }) =>
          fail(
            code === "VALIDATION" || code === "PARSE"
              ? invalidInput("Invalid ERP settings")
              : unavailable("ERP settings are unavailable"),
            set,
          ),
      },
    );
}
