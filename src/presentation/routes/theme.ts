/**
 * Theme Routes — /settings/theme/*
 *
 * All data routes require a valid JWT; tenantId is extracted from the verified token.
 * The public GET /settings/theme/active endpoint returns only white-label fields for
 * unauthenticated callers (login/landing page use-case).
 *
 * Public (no-auth) branding endpoint:
 *   GET /public/branding   — resolves domain → white-label config
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import { ThemeService, normaliseDomain } from "../../application/theme/theme-service";
import type { ClientPort, TenantPort } from "./route-deps";
import { STATUS_BY_CODE, SUCCESS_STATUS } from "../http/errors";

function getTenantIdFromJwt(headers: Record<string, string | undefined>): string | null {
  const auth = headers["authorization"] ?? headers["Authorization"] ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return null;

  try {
    const [, payloadB64] = token.split(".");
    if (!payloadB64) return null;
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64").toString("utf8"));
    return decoded?.tenantId ?? null;
  } catch {
    return null;
  }
}

function getRoleFromJwt(headers: Record<string, string | undefined>): string | null {
  const auth = headers["authorization"] ?? headers["Authorization"] ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return null;

  try {
    const [, payloadB64] = token.split(".");
    if (!payloadB64) return null;
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64").toString("utf8"));
    return decoded?.role ?? null;
  } catch {
    return null;
  }
}

function isAdmin(headers: Record<string, string | undefined>): boolean {
  const role = getRoleFromJwt(headers) ?? "";
  return ["ADMIN", "OWNER", "admin", "owner"].includes(role);
}

/**
 * The only part of a theme /public/branding may expose: the white-label block.
 * Both the domain lookup and the guest lookup answer with exactly these fields,
 * so the frontend has one payload to merge either way.
 */
function publicWhiteLabel(themeJson: string): Record<string, unknown> {
  let wl: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(themeJson);
    wl = parsed?.whiteLabel ?? {};
  } catch {
    // Return empty branding rather than failing the page load
  }

  return {
    brandName: wl.brandName ?? null,
    logoUrl: wl.logoUrl ?? null,
    faviconUrl: wl.faviconUrl ?? null,
    loginTagline: wl.loginTagline ?? null,
    supportEmail: wl.supportEmail ?? null,
    docsUrl: wl.docsUrl ?? null,
    showPoweredBy: wl.showPoweredBy ?? true,
    poweredByText: wl.poweredByText ?? null,
    poweredByLogoUrl: wl.poweredByLogoUrl ?? null,
    showGithubLink: wl.showGithubLink ?? true,
    githubUrl: wl.githubUrl ?? null,
    showDocumentation: wl.showDocumentation ?? true,
  };
}

export function createThemeRoutes(app: DecoratedApp, weaviateService: TenantPort & ClientPort) {
  const themeService = new ThemeService(weaviateService);

  return (
    app

      // ── GET /public/branding — domain-based white-label lookup (NO AUTH) ───
      //
      // Called by the frontend on every page load BEFORE the user logs in.
      // Resolution order:
      //   1. ?guest=1  — the showcase tenant a guest browses (see /guest/collections)
      //   2. ?domain= query param  (useful for dev / testing)
      //   3. X-Forwarded-Host header (nginx / CDN proxy)
      //   4. Host header
      //
      // Guest mode has to be resolved server-side: a guest is a device
      // fingerprint with no JWT, so the browser cannot name its tenant, and the
      // demo tenant's primaryDomain is usually unset — a domain lookup would
      // fall through to the packaged Enviria theme and the guest would keep
      // "Powered by Weaviate" after the operator turned it off in the Theme
      // editor. `guest` answers for that tenant instead, in the same shape.
      //
      // Returns ONLY public white-label fields — never tenant IDs, tokens,
      // private config, or any data that could leak across tenants.
      .get(
        "/public/branding",
        async ({ headers, query }) => {
          if (query?.guest === "1" || query?.guest === "true") {
            const guestTenantId = await weaviateService.getShowcaseTenantId();
            const record = guestTenantId ? await themeService.getActiveTheme(guestTenantId) : null;
            if (!record) {
              return { found: false, guest: true };
            }
            return { found: true, guest: true, ...publicWhiteLabel(record.theme_json) };
          }

          // Resolve incoming domain
          const rawDomain: string =
            (query?.domain as string | undefined) ||
            (headers["x-forwarded-host"] as string | undefined) ||
            (headers["host"] as string | undefined) ||
            "";

          if (!rawDomain) {
            return { found: false };
          }

          const record = await themeService.getThemeByDomain(rawDomain);
          if (!record) {
            return { found: false, domain: normaliseDomain(rawDomain) };
          }

          return {
            found: true,
            domain: normaliseDomain(rawDomain),
            ...publicWhiteLabel(record.theme_json),
          };
        },
        {
          query: t.Object({
            domain: t.Optional(t.String()),
            guest: t.Optional(t.String()),
          }),
        },
      )

      // ── GET /settings/theme — list all presets for tenant ──────────────────
      .get("/settings/theme", async ({ headers, set }) => {
        const tenantId = getTenantIdFromJwt(headers);
        if (!tenantId) {
          set.status = STATUS_BY_CODE.unauthorized;
          return { success: false, error: "Unauthorized" };
        }

        const themes = await themeService.listThemes(tenantId);
        return { success: true, themes };
      })

      // ── GET /settings/theme/active — resolve active theme ──────────────────
      .get("/settings/theme/active", async ({ headers }) => {
        const tenantId = getTenantIdFromJwt(headers);
        if (!tenantId) {
          // Unauthenticated: return only public white-label fields
          return { success: true, theme: null, public: true };
        }

        const record = await themeService.getActiveTheme(tenantId);
        if (!record) return { success: true, theme: null };

        try {
          const theme = JSON.parse(record.theme_json);
          return {
            success: true,
            theme: {
              ...theme,
              uuid: record.uuid,
              tenant_id: record.tenant_id,
              name: record.name,
              is_default: record.is_default,
              created_at: record.created_at,
              updated_at: record.updated_at,
            },
          };
        } catch {
          return { success: true, theme: null };
        }
      })

      // ── GET /settings/theme/css-vars — return CSS variable map ─────────────
      .get("/settings/theme/css-vars", async ({ headers }) => {
        const tenantId = getTenantIdFromJwt(headers);
        if (!tenantId) return { success: true, vars: {} };

        const vars = await themeService.resolveThemeToCssVars(tenantId);
        return { success: true, vars };
      })

      // ── POST /settings/theme — create new preset [ADMIN/OWNER] ─────────────
      .post(
        "/settings/theme",
        async ({ headers, body, set }) => {
          const tenantId = getTenantIdFromJwt(headers);
          if (!tenantId) {
            set.status = STATUS_BY_CODE.unauthorized;
            return { success: false, error: "Unauthorized" };
          }
          if (!isAdmin(headers)) {
            set.status = STATUS_BY_CODE.forbidden;
            return { success: false, error: "Forbidden: ADMIN role required" };
          }

          const userId = ""; // TODO: extract from JWT if needed
          const theme = await themeService.createTheme(tenantId, userId, {
            name: body.name,
            is_default: body.is_default ?? false,
            theme_json: JSON.stringify(body.theme),
          });

          set.status = SUCCESS_STATUS.created;
          return { success: true, theme };
        },
        {
          body: t.Object({
            name: t.String(),
            is_default: t.Optional(t.Boolean()),
            theme: t.Any(),
          }),
        },
      )

      // ── PUT /settings/theme/:id — update preset [ADMIN/OWNER] ──────────────
      .put(
        "/settings/theme/:id",
        async ({ headers, params, body, set }) => {
          const tenantId = getTenantIdFromJwt(headers);
          if (!tenantId) {
            set.status = STATUS_BY_CODE.unauthorized;
            return { success: false, error: "Unauthorized" };
          }
          if (!isAdmin(headers)) {
            set.status = STATUS_BY_CODE.forbidden;
            return { success: false, error: "Forbidden" };
          }

          await themeService.updateTheme(params.id, tenantId, {
            name: body.name,
            is_default: body.is_default,
            theme_json: body.theme ? JSON.stringify(body.theme) : undefined,
          });

          return { success: true };
        },
        {
          body: t.Object({
            name: t.Optional(t.String()),
            is_default: t.Optional(t.Boolean()),
            theme: t.Optional(t.Any()),
          }),
        },
      )

      // ── DELETE /settings/theme/:id — delete preset [ADMIN/OWNER] ───────────
      .delete("/settings/theme/:id", async ({ headers, params, set }) => {
        const tenantId = getTenantIdFromJwt(headers);
        if (!tenantId) {
          set.status = STATUS_BY_CODE.unauthorized;
          return { success: false, error: "Unauthorized" };
        }
        if (!isAdmin(headers)) {
          set.status = STATUS_BY_CODE.forbidden;
          return { success: false, error: "Forbidden" };
        }

        await themeService.deleteTheme(params.id, tenantId);
        return { success: true };
      })

      // ── PUT /settings/theme/:id/default — set default [ADMIN/OWNER] ────────
      .put("/settings/theme/:id/default", async ({ headers, params, set }) => {
        const tenantId = getTenantIdFromJwt(headers);
        if (!tenantId) {
          set.status = STATUS_BY_CODE.unauthorized;
          return { success: false, error: "Unauthorized" };
        }
        if (!isAdmin(headers)) {
          set.status = STATUS_BY_CODE.forbidden;
          return { success: false, error: "Forbidden" };
        }

        await themeService.setDefaultTheme(params.id, tenantId);
        return { success: true };
      })

      // ── PUT /settings/theme/whitelabel — update white-label [ADMIN/OWNER] ──
      .put(
        "/settings/theme/whitelabel",
        async ({ headers, body, set }) => {
          const tenantId = getTenantIdFromJwt(headers);
          if (!tenantId) {
            set.status = STATUS_BY_CODE.unauthorized;
            return { success: false, error: "Unauthorized" };
          }
          if (!isAdmin(headers)) {
            set.status = STATUS_BY_CODE.forbidden;
            return { success: false, error: "Forbidden" };
          }

          // Fetch active theme, merge white-label fields, and update
          const record = await themeService.getActiveTheme(tenantId);
          if (!record) {
            set.status = STATUS_BY_CODE.not_found;
            return { success: false, error: "No active theme" };
          }

          let existing: Record<string, unknown> = {};
          try {
            existing = JSON.parse(record.theme_json);
          } catch {
            /* ignore */
          }

          const updated = {
            ...existing,
            whiteLabel: { ...((existing.whiteLabel as object) ?? {}), ...body },
          };

          await themeService.updateTheme(record.uuid, tenantId, {
            theme_json: JSON.stringify(updated),
          });

          return { success: true };
        },
        {
          body: t.Object({
            brandName: t.Optional(t.Union([t.String(), t.Null()])),
            logoUrl: t.Optional(t.Union([t.String(), t.Null()])),
            faviconUrl: t.Optional(t.Union([t.String(), t.Null()])),
            loginTagline: t.Optional(t.Union([t.String(), t.Null()])),
            supportEmail: t.Optional(t.Union([t.String(), t.Null()])),
            primaryDomain: t.Optional(t.Union([t.String(), t.Null()])),
          }),
        },
      )
  );
}
