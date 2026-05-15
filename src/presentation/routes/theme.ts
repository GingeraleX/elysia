/**
 * Theme Routes — /settings/theme/*
 *
 * Two audiences, two rules.
 *
 *   - The public paths (`GET /public/branding`, and `GET /settings/theme/active`
 *     for a caller with no session) answer without a credential. That is the
 *     whole point of white labelling: a visitor of any role, signed in or not,
 *     lands on the theme the operator picked for the domain they typed.
 *   - Everything else is tenant-scoped. Identity and role come from
 *     `resolveCallerScope` — the verified bearer token plus the PostgreSQL row —
 *     never from the token's own claims, and never from a `:user_id` in a path.
 *
 * A theme id is not a permission either: it addresses a row in a shared class,
 * so the service refuses to mutate a row that belongs to another tenant and the
 * answer here is "not found", the same as a name-addressed collection read.
 *
 * This file used to decode the token payload itself, with
 * `Buffer.from(payload, "base64")`, and trust `tenantId` and `role` out of it.
 * No signature was checked, so a forged token could list, rewrite or delete
 * another tenant's branding — including the domain that decides which theme
 * every visitor sees.
 *
 * Public (no-auth) branding endpoint:
 *   GET /public/branding   — resolves domain → white-label config
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import { ThemeService, normaliseDomain } from "../../application/theme/theme-service";
import type { ClientPort, TenantPort } from "./route-deps";
import { STATUS_BY_CODE, SUCCESS_STATUS } from "../http/errors";
import { denialResponse } from "../http/denial";
import {
  isTenantAdmin,
  resolveCallerScope,
  scopeDepsFor,
  type CallerScope,
  type ScopeResult,
  type ScopeTenantPort,
} from "../../application/tenancy/caller-scope";

/**
 * A gate's answer: the scope to act with, or the response that refuses.
 *
 * The denial body and status are `presentation/http/denial.ts`'s business, so
 * every route group answers the same way for the same reason.
 */
type Gate<Scoped> = { ok: true; scope: Scoped } | { ok: false; response: Response };

/** An administrator always resolved to a tenant; the type says so at the use site. */
type AdminScope = CallerScope & { tenantId: string };

async function resolve(
  authorization: string | undefined,
  service: ScopeTenantPort,
  action: "read" | "write",
): Promise<ScopeResult> {
  return resolveCallerScope({ authorization, action }, scopeDepsFor(service));
}

/** Any caller, guests included — what the public theming path needs. */
async function anyCaller(
  authorization: string | undefined,
  service: ScopeTenantPort,
): Promise<Gate<CallerScope>> {
  const resolved = await resolve(authorization, service, "read");
  return resolved.ok
    ? { ok: true, scope: resolved.scope }
    : { ok: false, response: denialResponse(resolved.denial) };
}

/** A signed-in caller. A guest is refused, not served a quietly empty view. */
async function reader(
  authorization: string | undefined,
  service: ScopeTenantPort,
): Promise<Gate<CallerScope>> {
  const gate = await anyCaller(authorization, service);
  if (!gate.ok) return gate;
  if (gate.scope.guest) return { ok: false, response: denialResponse("unauthenticated") };
  return gate;
}

/**
 * An ADMIN or OWNER with a tenant to administer.
 *
 * `action: "write"` is what makes an unapproved account a `forbidden` rather
 * than a silent success, and the role test reads the PostgreSQL row: a token
 * that merely claims ADMIN authorizes nothing.
 */
async function administrator(
  authorization: string | undefined,
  service: ScopeTenantPort,
): Promise<Gate<AdminScope>> {
  const resolved = await resolve(authorization, service, "write");
  if (!resolved.ok) return { ok: false, response: denialResponse(resolved.denial) };

  const scope = resolved.scope;
  if (scope.guest) return { ok: false, response: denialResponse("unauthenticated") };
  if (!isTenantAdmin(scope)) {
    return { ok: false, response: denialResponse("forbidden", "Admin role required") };
  }
  if (!scope.tenantId) {
    return { ok: false, response: denialResponse("forbidden", "Caller has no tenant") };
  }
  return { ok: true, scope: { ...scope, tenantId: scope.tenantId } };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The white label of a stored theme, read without asserting the shape. */
function whiteLabelOf(themeJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(themeJson);
    return isRecord(parsed) && isRecord(parsed.whiteLabel) ? parsed.whiteLabel : {};
  } catch {
    return {};
  }
}

/**
 * The only part of a theme /public/branding may expose: the white-label block.
 * Both the domain lookup and the guest lookup answer with exactly these fields,
 * so the frontend has one payload to merge either way.
 */
function publicWhiteLabel(themeJson: string): Record<string, unknown> {
  const wl = whiteLabelOf(themeJson);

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
      .get("/settings/theme", async ({ headers }) => {
        const gate = await reader(headers.authorization, weaviateService);
        if (!gate.ok) return gate.response;

        const tenantId = gate.scope.tenantId;
        if (!tenantId) return { success: true, themes: [] };

        const themes = await themeService.listThemes(tenantId);
        return { success: true, themes };
      })

      // ── GET /settings/theme/active — resolve active theme ──────────────────
      .get("/settings/theme/active", async ({ headers }) => {
        const gate = await anyCaller(headers.authorization, weaviateService);
        if (!gate.ok) return gate.response;

        // A guest has no tenant to resolve. The public lookup is
        // /public/branding; this endpoint says "nothing arrived" instead of
        // guessing, which is what the provider reads as "keep the defaults".
        if (gate.scope.guest) return { success: true, theme: null, public: true };

        const tenantId = gate.scope.tenantId;
        if (!tenantId) return { success: true, theme: null };

        const record = await themeService.getActiveTheme(tenantId);
        if (!record) return { success: true, theme: null };

        try {
          const parsed: unknown = JSON.parse(record.theme_json);
          const theme = isRecord(parsed) ? parsed : {};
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
        const gate = await reader(headers.authorization, weaviateService);
        if (!gate.ok) return gate.response;

        const tenantId = gate.scope.tenantId;
        if (!tenantId) return { success: true, vars: {} };

        const vars = await themeService.resolveThemeToCssVars(tenantId);
        return { success: true, vars };
      })

      // ── POST /settings/theme — create new preset [ADMIN/OWNER] ─────────────
      .post(
        "/settings/theme",
        async ({ headers, body, set }) => {
          const gate = await administrator(headers.authorization, weaviateService);
          if (!gate.ok) return gate.response;

          // The theme is an opaque document the backend serialises rather than
          // reads, so it is typed `unknown` at the boundary — but it still has
          // to be an object, or the stored row is a JSON scalar.
          if (!isRecord(body.theme)) {
            set.status = STATUS_BY_CODE.invalid_input;
            return { success: false, error: "theme must be an object" };
          }

          const theme = await themeService.createTheme(gate.scope.tenantId, gate.scope.userId, {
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
            theme: t.Unknown(),
          }),
        },
      )

      // ── PUT /settings/theme/:id — update preset [ADMIN/OWNER] ──────────────
      .put(
        "/settings/theme/:id",
        async ({ headers, params, body, set }) => {
          const gate = await administrator(headers.authorization, weaviateService);
          if (!gate.ok) return gate.response;

          if (body.theme !== undefined && !isRecord(body.theme)) {
            set.status = STATUS_BY_CODE.invalid_input;
            return { success: false, error: "theme must be an object" };
          }

          const updated = await themeService.updateTheme(
            params.id,
            gate.scope.tenantId,
            {
              name: body.name,
              is_default: body.is_default,
              theme_json: body.theme ? JSON.stringify(body.theme) : undefined,
            },
            gate.scope.userId,
          );
          if (!updated) {
            set.status = STATUS_BY_CODE.not_found;
            return { success: false, error: "Theme not found" };
          }

          return { success: true };
        },
        {
          body: t.Object({
            name: t.Optional(t.String()),
            is_default: t.Optional(t.Boolean()),
            theme: t.Optional(t.Unknown()),
          }),
        },
      )

      // ── DELETE /settings/theme/:id — delete preset [ADMIN/OWNER] ───────────
      .delete("/settings/theme/:id", async ({ headers, params, set }) => {
        const gate = await administrator(headers.authorization, weaviateService);
        if (!gate.ok) return gate.response;

        const deleted = await themeService.deleteTheme(params.id, gate.scope.tenantId);
        if (!deleted) {
          set.status = STATUS_BY_CODE.not_found;
          return { success: false, error: "Theme not found" };
        }

        return { success: true };
      })

      // ── PUT /settings/theme/:id/default — set default [ADMIN/OWNER] ────────
      .put("/settings/theme/:id/default", async ({ headers, params, set }) => {
        const gate = await administrator(headers.authorization, weaviateService);
        if (!gate.ok) return gate.response;

        const promoted = await themeService.setDefaultTheme(
          params.id,
          gate.scope.tenantId,
          gate.scope.userId,
        );
        if (!promoted) {
          set.status = STATUS_BY_CODE.not_found;
          return { success: false, error: "Theme not found" };
        }

        return { success: true };
      })

      // ── PUT /settings/theme/whitelabel — update white-label [ADMIN/OWNER] ──
      .put(
        "/settings/theme/whitelabel",
        async ({ headers, body, set }) => {
          const gate = await administrator(headers.authorization, weaviateService);
          if (!gate.ok) return gate.response;

          // Fetch active theme, merge white-label fields, and update. The read is
          // tenant-filtered, so this can only ever reach the caller's own row.
          const record = await themeService.getActiveTheme(gate.scope.tenantId);
          if (!record) {
            set.status = STATUS_BY_CODE.not_found;
            return { success: false, error: "No active theme" };
          }

          let existing: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(record.theme_json);
            if (isRecord(parsed)) existing = parsed;
          } catch {
            // A malformed row is rewritten from the patch rather than failing.
          }

          const current = isRecord(existing.whiteLabel) ? existing.whiteLabel : {};
          const updated = { ...existing, whiteLabel: { ...current, ...body } };

          const saved = await themeService.updateTheme(
            record.uuid,
            gate.scope.tenantId,
            { theme_json: JSON.stringify(updated) },
            gate.scope.userId,
          );
          if (!saved) {
            set.status = STATUS_BY_CODE.not_found;
            return { success: false, error: "Theme not found" };
          }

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
