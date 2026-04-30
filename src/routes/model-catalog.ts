/**
 * Model catalog routes
 * ====================
 * Thin, audited proxy between the app and the model-catalog service that runs on
 * the inference machine (`local-ai/model_catalog.py`).
 *
 * Two audiences, deliberately different:
 *
 *   OWNER (super-admin) — sees the whole catalog and may fetch or evict models.
 *                         `/admin/models` is the only place that shows these.
 *   Tenant ADMIN        — sees only what is already present on the machine, so
 *                         Settings → Models can never offer a model the box
 *                         cannot serve. No write access at all.
 *
 * The backend never shells out to the downloader itself: the catalog service
 * owns that, one download at a time, so a second click cannot corrupt a file.
 *
 * Config
 * ------
 *   MODEL_CATALOG_URL    e.g. http://100.109.0.123:8092 (empty = feature off)
 *   MODEL_CATALOG_TOKEN  shared bearer for the mutating calls
 */

import type { DecoratedApp } from "../app/base";
import { t } from "elysia";
import { requireOwner } from "./admin-users";
import { verifyToken } from "../middleware/tenancy";
import { STATUS_BY_CODE } from "../presentation/http/errors";
import { accounts } from "../infrastructure/persistence/repositories/account-repository";

const TIMEOUT_MS = 8000;

function catalogBase(): string {
  return (process.env.MODEL_CATALOG_URL ?? "").trim().replace(/\/+$/, "");
}

function catalogToken(): string {
  return (process.env.MODEL_CATALOG_TOKEN ?? "").trim();
}

interface CatalogBody {
  models?: unknown[];
  model_dir?: string;
  downloading?: string;
  success?: boolean;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

interface ProxyResult {
  ok: boolean;
  status: number;
  body: CatalogBody;
}

async function proxy(path: string, init?: RequestInit): Promise<ProxyResult> {
  const base = catalogBase();
  if (!base) {
    // Not configured is a normal state for a cloud-only deployment: say so
    // plainly instead of emitting a 500 the UI has to special-case.
    return {
      ok: false,
      status: 503,
      body: {
        success: false,
        error: "model catalog is not configured on this backend (MODEL_CATALOG_URL)",
        models: [],
      },
    };
  }
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string>) ?? {}) };
  if (catalogToken()) headers["Authorization"] = `Bearer ${catalogToken()}`;
  try {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      body: {
        success: false,
        error: `model catalog unreachable: ${(err as Error).message}`,
        models: [],
      },
    };
  }
}

/**
 * Guard for read-only catalog access: a valid JWT whose account is APPROVED.
 * Status is re-read from Postgres so a rejected account loses access at once.
 */
interface CatalogContext {
  set?: { status?: number | string };
  headers?: Record<string, string | undefined>;
}

type Actor = { role?: string; status?: string | null };

async function requireApprovedActor(ctx: CatalogContext): Promise<Actor | null> {
  const headers = ctx?.headers ?? {};
  const set = ctx?.set ?? {};
  const token = String(headers["authorization"] ?? headers["Authorization"] ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  if (!token) {
    set.status = STATUS_BY_CODE.unauthorized;
    return null;
  }
  const payload = await verifyToken(token);
  if (!payload?.userId) {
    set.status = STATUS_BY_CODE.unauthorized;
    return null;
  }
  const actor = await accounts.findById(payload.userId);
  if (!actor || String(actor.status ?? "").toUpperCase() !== "APPROVED") {
    set.status = STATUS_BY_CODE.forbidden;
    return null;
  }
  return actor;
}

export function createModelCatalogRoutes(app: DecoratedApp) {
  // ── GET /api/custom/model-library ───────────────────────────────────────
  // Default payload is the *downloaded* subset — that is what Settings needs.
  // `?all=1` (OWNER only) returns the full catalog for /admin/models.
  const m1 = app.get("/api/custom/model-library", async (ctx) => {
    const actor = await requireApprovedActor(ctx);
    if (!actor) {
      return {
        success: false,
        error: "Authentication required or account not approved",
        models: [],
      };
    }

    const wantsAll = String((ctx.query as { all?: string })?.all ?? "") === "1";
    const isOwner = String(actor.role ?? "").toUpperCase() === "OWNER";
    if (wantsAll && !isOwner) {
      ctx.set.status = STATUS_BY_CODE.forbidden;
      return { success: false, error: "OWNER role required to list the full catalog", models: [] };
    }

    const res = await proxy("/catalog");
    if (!res.ok) {
      ctx.set.status = res.status;
      return res.body;
    }

    const models: unknown[] = Array.isArray(res.body.models) ? res.body.models : [];
    const selected =
      wantsAll && isOwner
        ? models
        : models.filter((m) => (m as { present?: unknown })?.present === true);

    return {
      success: true,
      scope: wantsAll && isOwner ? "all" : "downloaded",
      model_dir: res.body?.model_dir,
      downloading: res.body?.downloading ?? "",
      count: selected.length,
      models: selected,
    };
  });

  // ── GET /api/custom/model-library/:key/download ─────────────────────────
  // Progress polling. Left readable for any approved account so a tenant admin
  // watching the panel doesn't need the catalog token.
  const m2 = m1.get(
    "/api/custom/model-library/:key/download",
    async (ctx) => {
      const actor = await requireApprovedActor(ctx);
      if (!actor) return { success: false, error: "Authentication required" };

      const res = await proxy(`/catalog/${encodeURIComponent(ctx.params.key)}/download`);
      ctx.set.status = res.ok ? 200 : res.status;
      return res.body;
    },
    { params: t.Object({ key: t.String() }) },
  );

  // ── POST /api/custom/model-library/:key/download ────────────────────────
  // OWNER only: a stray click pulls gigabytes onto a box.
  const m3 = m2.post(
    "/api/custom/model-library/:key/download",
    async (ctx) => {
      const guard = await requireOwner(ctx);
      if (!guard) {
        ctx.set.status = STATUS_BY_CODE.unauthorized;
        return { success: false, error: "Authentication required" };
      }
      if (guard.denied) {
        ctx.set.status = STATUS_BY_CODE.forbidden;
        return { success: false, error: guard.body?.message ?? "OWNER role required" };
      }

      const res = await proxy(`/catalog/${encodeURIComponent(ctx.params.key)}/download`, {
        method: "POST",
      });
      ctx.set.status = res.ok ? 202 : res.status;
      return { success: res.ok, ...res.body };
    },
    { params: t.Object({ key: t.String() }) },
  );

  // ── DELETE /api/custom/model-library/:key ───────────────────────────────
  // Evicting frees disk but breaks any slot pinned to that model — hence OWNER.
  const m4 = m3.delete(
    "/api/custom/model-library/:key",
    async (ctx) => {
      const guard = await requireOwner(ctx);
      if (!guard) {
        ctx.set.status = STATUS_BY_CODE.unauthorized;
        return { success: false, error: "Authentication required" };
      }
      if (guard.denied) {
        ctx.set.status = STATUS_BY_CODE.forbidden;
        return { success: false, error: guard.body?.message ?? "OWNER role required" };
      }

      const res = await proxy(`/catalog/${encodeURIComponent(ctx.params.key)}`, {
        method: "DELETE",
      });
      ctx.set.status = res.ok ? 200 : res.status;
      return { success: res.ok, ...res.body };
    },
    { params: t.Object({ key: t.String() }) },
  );

  return m4;
}

export default createModelCatalogRoutes;
