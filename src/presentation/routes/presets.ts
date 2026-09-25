/**
 * Preset Routes — tenant-authored decision-tree graphs.
 *
 * Every endpoint derives identity from the verified bearer token and then reads
 * the authoritative row from PostgreSQL. There is no `:user_id` in any path:
 * the previous generation of these routes took one, which meant a caller could
 * act as anyone by editing the URL.
 *
 * Authorization lives in `services/presetAuth.ts` (pure, unit-tested):
 *   - guest            → the tenant default only
 *   - approved member  → list / select their tenant's presets
 *   - same-tenant ADMIN, or OWNER naming a tenant → create / update / delete /
 *     set-default
 *
 * Validation lives in `services/presetValidation.ts`: unique ids, one root, one
 * parent per node, no cycles, everything reachable, branches lead somewhere and
 * answers stop. A stored preset is always one that could actually run.
 *
 * The canonical preset is synthesised from `ToolRegistry` on read. It is never
 * a row, so it cannot drift from the implemented tools or freeze a locale.
 *
 * Input validation is deliberate rather than `t.*`: Elysia's type schema cannot
 * express "exactly one root, no loops, one parent per node", so the graph goes
 * through `parsePresetGraph` — which is stricter than a schema and unit-tested —
 * and the scalars beside it are checked inline so every rejection returns a
 * localized message and a machine-readable code instead of a generic 422.
 */

import type { DecoratedApp } from "../../app/base";
import type { ClientPort, TenantPort } from "./route-deps";
import { scopeDepsFor, type ScopeTenantPort } from "../../application/tenancy/caller-scope";
import { extractToken, verifyToken } from "../middleware/tenancy";
import { detectLocale, getMessages } from "../../domain/locales";
import type { Messages } from "../../domain/locales/types";
import { logInfo } from "../../shared/pipeline-logger";
import { isWebSearchConfigured } from "../../infrastructure/web-search/searxng-service";
import { registeredTools, TOOL_SPECS } from "../../domain/graph/tool-registry";
import {
  CANONICAL_PRESET_ID,
  PRESET_SCHEMA_VERSION,
  canonicalPreset,
  parsePresetGraph,
  type PresetGraph,
  type PresetValidationIssue,
} from "../../domain/graph/preset-validation";
import {
  authorizePresetAction,
  filterForScope,
  type PresetAction,
  type PresetDenialReason,
  type PresetViewer,
} from "../../application/presets/preset-auth";
import {
  GraphPresetService,
  type GraphPresetRow,
} from "../../application/presets/graph-preset-service";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";

const STATUS: Record<PresetDenialReason, number> = {
  unauthenticated: 401,
  not_approved: 403,
  no_tenant: 403,
  tenant_mismatch: 403,
  forbidden_role: 403,
  default_only: 403,
  not_found: 404,
};

const MESSAGE: Record<PresetDenialReason, (m: Messages) => string> = {
  unauthenticated: (m) => m.presets.signInRequired,
  not_approved: (m) => m.presets.notApproved,
  no_tenant: (m) => m.tenant.couldNotResolve,
  tenant_mismatch: (m) => m.presets.tenantMismatch,
  forbidden_role: (m) => m.presets.roleRequired,
  default_only: (m) => m.presets.defaultOnly,
  not_found: (m) => m.presets.notFound,
};

/** Compact listing entry — the graph itself is fetched one preset at a time. */
interface PresetSummary {
  id: string;
  name: string;
  is_default: boolean;
  schema_version: number;
  author_id: string;
  created_at: string;
  updated_at: string;
  node_count: number;
  edge_count: number;
  /** False for the synthesised preset and for anything a guest may not edit. */
  editable: boolean;
}

const summarise = (row: GraphPresetRow, editable: boolean): PresetSummary => ({
  id: row.id,
  name: row.name,
  is_default: row.is_default,
  schema_version: row.schema_version,
  author_id: row.author_id,
  created_at: row.created_at,
  updated_at: row.updated_at,
  node_count: Object.keys(row.graph.nodes ?? {}).length,
  edge_count: Array.isArray(row.graph.edges) ? row.graph.edges.length : 0,
  editable,
});

/** Who is calling, as PostgreSQL sees them plus the tenancy Weaviate knows. */
async function resolveViewer(
  authorization: string | undefined,
  weaviateService: ScopeTenantPort,
): Promise<PresetViewer | null> {
  const token = extractToken(authorization);
  const payload = token ? await verifyToken(token) : null;
  if (!payload?.userId) return null;

  const user = await accounts.findByIdentity(payload.userId);
  if (!user) return null;

  // Membership in Weaviate is authoritative for tenancy; the PostgreSQL column
  // is the fallback for an account whose membership row is missing.
  const resolved = await scopeDepsFor(weaviateService)
    .resolveTenantForUser(user.id)
    .catch(() => null);
  return {
    userId: user.id,
    role: user.role,
    status: user.status,
    tenantId: resolved ?? user.tenantId,
  };
}

function deny(reason: PresetDenialReason, messages: Messages): Response {
  return Response.json(
    { success: false, error: reason, message: MESSAGE[reason](messages) },
    { status: STATUS[reason], headers: { "Cache-Control": "no-store" } },
  );
}

function invalidGraph(issues: PresetValidationIssue[], messages: Messages): Response {
  return Response.json(
    {
      success: false,
      error: "invalid_graph",
      message: messages.presets.invalid,
      issues,
    },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );
}

function ok(body: Record<string, unknown>, status = 200): Response {
  return Response.json(
    { success: true, error: "", ...body },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export default function createPresetRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ClientPort,
) {
  const presets = new GraphPresetService(weaviateService);

  /** Identity + authorization for one action, or the response to send back. */
  const gate = async (
    ctx: { headers: Record<string, string | undefined> },
    action: PresetAction,
    extra: {
      requestedTenantId?: string | null;
      presetIsDefault?: boolean;
      guestTenantId?: string | null;
    } = {},
  ) => {
    const messages = getMessages(detectLocale(ctx.headers["accept-language"]));
    const viewer = await resolveViewer(ctx.headers.authorization, weaviateService);
    const guestTenantId =
      extra.guestTenantId !== undefined
        ? extra.guestTenantId
        : viewer
          ? null
          : await weaviateService.getShowcaseTenantId().catch(() => null);

    const decision = authorizePresetAction({
      viewer,
      action,
      requestedTenantId: extra.requestedTenantId ?? null,
      guestTenantId,
      presetIsDefault: extra.presetIsDefault,
    });
    return { messages, viewer, decision };
  };

  return app.group("/presets", (app) =>
    app

      // ── GET /presets/tools — authoring metadata for this deployment ───────
      // Deliberately NOT the in-memory per-user toggle map: that map is a
      // restart-scoped opt-out, not a durable tenant capability. What the editor
      // needs is the registry this process actually runs, with availability
      // derived from the deployment (SearXNG present or not).
      .get("/tools", async (ctx) => {
        const { messages, viewer, decision } = await gate(ctx, "list");
        // Authoring metadata is for signed-in accounts; a guest reads the
        // default graph through GET /presets instead.
        if (!viewer?.userId) {
          return deny("unauthenticated", messages);
        }
        if (!decision.allowed) return deny(decision.reason, messages);

        const webSearch = isWebSearchConfigured();
        const registered = new Set(
          registeredTools({ hasCollections: true, webSearch }).map((t) => t.id),
        );

        return ok({
          tools: Object.values(TOOL_SPECS).map((spec) => ({
            id: spec.id,
            name: spec.label,
            category: spec.category,
            description: spec.description,
            status: spec.status,
            end: spec.end,
            requires_collections: spec.requiresCollections,
            requires_web_search: spec.requiresWebSearch,
            available: registered.has(spec.id),
            outcomes: spec.outcomes,
          })),
          default_preset_id: CANONICAL_PRESET_ID,
          schema_version: PRESET_SCHEMA_VERSION,
        });
      })

      // ── GET /presets — the canonical preset plus this tenant's rows ───────
      .get("/", async (ctx) => {
        // An OWNER may name another tenant; anyone else naming one gets a
        // tenant_mismatch rather than a silently unscoped listing.
        const requestedTenantId =
          (ctx.query as { tenant_id?: string } | undefined)?.tenant_id ?? null;
        const { messages, decision } = await gate(ctx, "list", { requestedTenantId });
        if (!decision.allowed) return deny(decision.reason, messages);

        const locale = detectLocale(ctx.headers["accept-language"]);
        const canonical = canonicalPreset(locale);
        const authored =
          decision.scope === "full" ? await presets.listPresets(decision.tenantId) : [];

        const canonicalSummary: PresetSummary = {
          id: canonical.id,
          name: canonical.name,
          is_default: authored.every((r) => !r.is_default),
          schema_version: canonical.schema_version,
          author_id: "",
          created_at: "",
          updated_at: "",
          node_count: Object.keys(canonical.graph.nodes).length,
          edge_count: canonical.graph.edges.length,
          editable: false,
        };

        const list = filterForScope(
          [canonicalSummary, ...authored.map((r) => summarise(r, decision.scope === "full"))],
          decision.scope,
        );

        return ok({
          presets: list,
          // The canonical preset is the fallback whenever no authored row is the
          // default, so a deleted default degrades instead of breaking queries.
          default_preset_id: list.find((p) => p.is_default)?.id ?? CANONICAL_PRESET_ID,
          scope: decision.scope,
          tenant_id: decision.tenantId,
        });
      })

      // ── GET /presets/:id — one preset with its graph ──────────────────────
      .get("/:id", async (ctx) => {
        const id = String(ctx.params.id || "").trim();
        const requestedTenantId =
          (ctx.query as { tenant_id?: string } | undefined)?.tenant_id ?? null;
        const { messages, decision } = await gate(ctx, "select", { requestedTenantId });
        if (!decision.allowed) return deny(decision.reason, messages);

        const locale = detectLocale(ctx.headers["accept-language"]);
        if (id === CANONICAL_PRESET_ID) {
          const canonical = canonicalPreset(locale);
          return ok({
            preset: {
              id: canonical.id,
              name: canonical.name,
              is_default: true,
              schema_version: canonical.schema_version,
              editable: false,
              graph: canonical.graph,
            },
          });
        }

        const row = await presets.getPreset(decision.tenantId, id);
        if (!row) return deny("not_found", messages);
        // A guest is served the tenant default and nothing else. Whether a row
        // is the default is only knowable after loading it, so the restriction
        // is enforced here rather than in the authorization decision.
        if (decision.scope === "default-only" && !row.is_default) {
          return deny("default_only", messages);
        }

        return ok({
          preset: {
            id: row.id,
            name: row.name,
            is_default: row.is_default,
            schema_version: row.schema_version,
            author_id: row.author_id,
            created_at: row.created_at,
            updated_at: row.updated_at,
            editable: decision.scope === "full",
            graph: row.graph,
          },
        });
      })

      // ── POST /presets — create ────────────────────────────────────────────
      .post("/", async (ctx) => {
        const body = (ctx.body ?? {}) as {
          name?: unknown;
          nodes?: unknown;
          edges?: unknown;
          is_default?: unknown;
          tenant_id?: unknown;
        };
        const requestedTenantId = typeof body.tenant_id === "string" ? body.tenant_id : null;

        const { messages, viewer, decision } = await gate(ctx, "create", { requestedTenantId });
        if (!decision.allowed) return deny(decision.reason, messages);

        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          return Response.json(
            { success: false, error: "name_required", message: messages.presets.nameRequired },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }

        const parsed = parsePresetGraph({ nodes: body.nodes, edges: body.edges });
        if (!parsed.ok) return invalidGraph(parsed.issues, messages);

        const created = await presets.createPreset({
          tenantId: decision.tenantId,
          authorId: viewer?.userId ?? "",
          name,
          graph: parsed.graph,
          isDefault: body.is_default === true,
        });

        logInfo(`[presets] ${viewer?.userId ?? "?"} created "${name}" in ${decision.tenantId}`);
        return ok({ preset: summarise(created, true) }, 201);
      })

      // ── PUT /presets/:id — update ─────────────────────────────────────────
      .put("/:id", async (ctx) => {
        const id = String(ctx.params.id || "").trim();
        if (id === CANONICAL_PRESET_ID) {
          const messages = getMessages(detectLocale(ctx.headers["accept-language"]));
          return Response.json(
            { success: false, error: "read_only", message: messages.presets.readOnly },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }

        const body = (ctx.body ?? {}) as {
          name?: unknown;
          nodes?: unknown;
          edges?: unknown;
          is_default?: unknown;
          tenant_id?: unknown;
        };
        const requestedTenantId = typeof body.tenant_id === "string" ? body.tenant_id : null;

        const { messages, viewer, decision } = await gate(ctx, "update", { requestedTenantId });
        if (!decision.allowed) return deny(decision.reason, messages);

        let graph: PresetGraph | undefined;
        if (body.nodes !== undefined || body.edges !== undefined) {
          const parsed = parsePresetGraph({ nodes: body.nodes, edges: body.edges });
          if (!parsed.ok) return invalidGraph(parsed.issues, messages);
          graph = parsed.graph;
        }

        const name = typeof body.name === "string" ? body.name.trim() : undefined;
        if (name !== undefined && !name) {
          return Response.json(
            { success: false, error: "name_required", message: messages.presets.nameRequired },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }

        const updated = await presets.updatePreset(
          decision.tenantId,
          id,
          {
            name,
            graph,
            isDefault: typeof body.is_default === "boolean" ? body.is_default : undefined,
          },
          viewer?.userId ?? "",
        );
        if (!updated) return deny("not_found", messages);

        return ok({ preset: summarise(updated, true) });
      })

      // ── DELETE /presets/:id ───────────────────────────────────────────────
      .delete("/:id", async (ctx) => {
        const id = String(ctx.params.id || "").trim();
        if (id === CANONICAL_PRESET_ID) {
          const messages = getMessages(detectLocale(ctx.headers["accept-language"]));
          return Response.json(
            { success: false, error: "read_only", message: messages.presets.readOnly },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }

        const { messages, decision } = await gate(ctx, "delete", {
          requestedTenantId: (ctx.query as { tenant_id?: string } | undefined)?.tenant_id ?? null,
        });
        if (!decision.allowed) return deny(decision.reason, messages);

        const removed = await presets.deletePreset(decision.tenantId, id);
        if (!removed) return deny("not_found", messages);
        return ok({ default_preset_id: CANONICAL_PRESET_ID });
      })

      // ── POST /presets/:id/default ─────────────────────────────────────────
      .post("/:id/default", async (ctx) => {
        const id = String(ctx.params.id || "").trim();
        if (id === CANONICAL_PRESET_ID) {
          const messages = getMessages(detectLocale(ctx.headers["accept-language"]));
          return Response.json(
            { success: false, error: "read_only", message: messages.presets.readOnly },
            { status: 400, headers: { "Cache-Control": "no-store" } },
          );
        }

        const { messages, decision } = await gate(ctx, "setDefault", {
          requestedTenantId: (ctx.query as { tenant_id?: string } | undefined)?.tenant_id ?? null,
        });
        if (!decision.allowed) return deny(decision.reason, messages);

        const updated = await presets.setDefaultPreset(decision.tenantId, id);
        if (!updated) return deny("not_found", messages);
        return ok({ preset: summarise(updated, true), default_preset_id: updated.id });
      }),
  );
}
