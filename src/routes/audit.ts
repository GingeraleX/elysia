/**
 * Raw-turn audit route.
 *
 * One endpoint, deliberately narrow:
 *
 *   GET /audit/raw/:query_id            → the caller's own tenant
 *   GET /audit/raw/:query_id?tenant_id= → OWNER only, explicitly named tenant
 *
 * Raw prompts, provider/model details and raw responses are a different class of
 * data from the semantic reasoning the reasoning view shows to everyone. They
 * are therefore served here — over an authenticated REST request using the same
 * bearer credentials as the rest of the API — and never through the query
 * socket, a saved transcript or conversation load. Nothing is persisted: the
 * turn lives in a bounded in-memory buffer with a TTL (see services/rawAudit).
 *
 * Identity comes from the verified token and then from PostgreSQL. A `user_id`
 * in the path or a socket payload never authorizes anything, which is the whole
 * reason this is not a socket message type.
 */

import type { Elysia } from "elysia";
import prisma from "../services/prisma";
import type { WeaviateService } from "../weaviate/service";
import { extractToken, verifyToken } from "../middleware/tenancy";
import {
  authorizeRawAudit,
  getRawAudit,
  RAW_AUDIT_TTL_MS,
  type RawAuditDenialReason,
  type RawAuditViewer,
} from "../services/raw-audit";
import { detectLocale, getMessages } from "../locales";
import type { Messages } from "../locales/types";

/** HTTP status per denial. Authorization failures are all client errors. */
const STATUS: Record<RawAuditDenialReason, number> = {
  unauthenticated: 401,
  not_approved: 403,
  no_tenant: 403,
  tenant_mismatch: 403,
  disabled: 403,
};

const MESSAGE: Record<RawAuditDenialReason, (m: Messages) => string> = {
  unauthenticated: (m) => m.audit.signInRequired,
  not_approved: (m) => m.audit.notApproved,
  no_tenant: (m) => m.audit.noTenant,
  tenant_mismatch: (m) => m.audit.tenantMismatch,
  disabled: (m) => m.audit.disabled,
};

/**
 * Is raw audit switched on for this tenant? Off unless the tenant's default
 * configuration says otherwise, so a fresh deployment never serves it.
 */
async function rawAuditEnabledFor(
  weaviateService: WeaviateService,
  tenantId: string
): Promise<boolean> {
  try {
    const configs = await weaviateService.getTenantConfigs(tenantId);
    const config =
      configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
    if (!config?.uuid) return false;
    const loaded = await weaviateService.getTenantConfig(config.uuid);
    const settings = loaded?.backend?.settings as
      | Record<string, unknown>
      | undefined;
    return settings?.RAW_AUDIT_ENABLED === true;
  } catch {
    // Never fail open.
    return false;
  }
}

/** The viewer as PostgreSQL sees it — never as the request claims it. */
async function loadViewer(userId: string): Promise<RawAuditViewer | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, status: true, tenantId: true },
  });
  if (!user) return null;
  return {
    userId: user.id,
    role: user.role,
    status: user.status,
    tenantId: user.tenantId,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      // Raw audit is per-request, credential-scoped data: it must not be
      // cached by a browser, a proxy or a service worker.
      "Cache-Control": "no-store",
    },
  });
}

export default function createAuditRoutes(
  app: Elysia,
  weaviateService: WeaviateService
) {
  return app.group("/audit", (app) =>
    app.get("/raw/:query_id", async ({ params, query, headers }) => {
      const messages = getMessages(detectLocale(headers["accept-language"]));
      const queryId = String(params.query_id || "").trim();
      const requestedTenantId =
        typeof query.tenant_id === "string" ? query.tenant_id.trim() : "";

      if (!queryId) {
        return json(400, {
          success: false,
          error: "missing_query_id",
          message: messages.validation.missingRequiredFields,
        });
      }

      // ── Identity ────────────────────────────────────────────────────────
      // Signature-verified token → userId → authoritative row. A guest has no
      // token, and an expired one resolves to no payload, so both stop here.
      const token = extractToken(headers.authorization);
      const payload = token ? await verifyToken(token) : null;
      const viewer = payload?.userId ? await loadViewer(payload.userId) : null;

      if (!viewer?.userId) {
        return json(401, {
          success: false,
          error: "unauthenticated",
          message: messages.audit.signInRequired,
        });
      }

      // ── Capability ──────────────────────────────────────────────────────
      // The flag belongs to the tenant that would be read: the one an OWNER
      // names, or otherwise the caller's own. A member naming a foreign tenant
      // never causes a read of that tenant — the authorization call below
      // rejects the request instead.
      const isOwner = String(viewer.role || "").toUpperCase() === "OWNER";
      const candidateTenantId = isOwner
        ? requestedTenantId || viewer.tenantId || ""
        : viewer.tenantId || "";
      const enabled = candidateTenantId
        ? await rawAuditEnabledFor(weaviateService, candidateTenantId)
        : false;

      const decision = authorizeRawAudit({
        viewer,
        requestedTenantId,
        capabilityEnabled: enabled,
      });
      if (!decision.allowed) {
        return json(STATUS[decision.reason], {
          success: false,
          error: decision.reason,
          message: MESSAGE[decision.reason](messages),
        });
      }

      // ── Lookup ──────────────────────────────────────────────────────────
      // Tenant-scoped, so a known query id from another tenant reads as gone.
      const record = getRawAudit(decision.tenantId, queryId);
      if (!record) {
        return json(404, {
          success: false,
          error: "expired",
          message: messages.audit.expired,
        });
      }

      const ageMs = Date.now() - record.createdAt;
      return json(200, {
        success: true,
        error: "",
        audit: {
          query_id: record.queryId,
          conversation_id: record.conversationId,
          tool: record.tool,
          provider: record.provider,
          model: record.model,
          prompt: record.prompt,
          response: record.response,
          context_records: record.contextRecords,
          context_chars: record.contextChars,
          created_at: new Date(record.createdAt).toISOString(),
          expires_in_seconds: Math.max(
            0,
            Math.round((RAW_AUDIT_TTL_MS - ageMs) / 1000)
          ),
        },
      });
    })
  );
}
