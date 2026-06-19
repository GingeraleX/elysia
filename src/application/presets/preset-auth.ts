/**
 * Who may do what with a tenant's presets.
 *
 * Pure by design: the route reads the token and the PostgreSQL row, then asks
 * this module. Keeping the rule here means the access matrix is testable
 * without a server, and there is exactly one place to reason about — a second
 * copy in the editor's API calls would drift.
 *
 * The roles, in the order the rules below check them:
 *   - guest            — no verified session. Reads the tenant default only.
 *   - unapproved       — a real account that an OWNER has not let in yet.
 *   - member           — approved, own tenant: may list and select.
 *   - same-tenant ADMIN — plus create/update/delete/set-default.
 *   - OWNER            — any tenant, but only one they name explicitly.
 */

/** What the caller asked to do. */
export type PresetAction = "list" | "select" | "create" | "update" | "delete" | "setDefault";

/** The caller, as PostgreSQL sees them. A guest has no `userId`. */
export interface PresetViewer {
  userId: string | null;
  role: string | null;
  status: string | null;
  tenantId: string | null;
}

export type PresetDenialReason =
  | "unauthenticated"
  | "not_approved"
  | "no_tenant"
  | "tenant_mismatch"
  | "forbidden_role"
  | "default_only"
  | "not_found";

export type PresetDecision =
  | {
      allowed: true;
      /** The tenant every read and write in this request must be scoped to. */
      tenantId: string;
      /**
       * `default-only` means "the canonical/default preset and nothing else" —
       * how a guest is served without exposing authored graphs.
       */
      scope: "full" | "default-only";
    }
  | { allowed: false; reason: PresetDenialReason };

const WRITE_ACTIONS: PresetAction[] = ["create", "update", "delete", "setDefault"];

const isWrite = (action: PresetAction): boolean => WRITE_ACTIONS.includes(action);

const normalise = (value: string | null | undefined): string =>
  String(value ?? "")
    .trim()
    .toUpperCase();

export function authorizePresetAction(input: {
  viewer: PresetViewer | null;
  action: PresetAction;
  /** Tenant the caller named; required for an OWNER reaching across tenants. */
  requestedTenantId?: string | null;
  /** Tenant a guest falls back to (the showcase tenant), resolved server-side. */
  guestTenantId?: string | null;
  /**
   * For `select`/`update`/`delete`/`setDefault`: is the preset they named the
   * tenant's default? Guests may only touch that one.
   */
  presetIsDefault?: boolean;
}): PresetDecision {
  const { viewer, action, requestedTenantId, guestTenantId, presetIsDefault } = input;
  const target = (requestedTenantId || "").trim();

  // ── Guest ────────────────────────────────────────────────────────────────
  if (!viewer?.userId) {
    if (isWrite(action)) return { allowed: false, reason: "unauthenticated" };
    const tenantId = (guestTenantId || "").trim();
    if (!tenantId) return { allowed: false, reason: "no_tenant" };
    // `list` is scoped to the default; `select` is only meaningful for it too.
    if (action === "select" && presetIsDefault === false) {
      return { allowed: false, reason: "default_only" };
    }
    return { allowed: true, tenantId, scope: "default-only" };
  }

  // ── Authenticated ────────────────────────────────────────────────────────
  if (normalise(viewer.status) !== "APPROVED") {
    return { allowed: false, reason: "not_approved" };
  }

  const role = normalise(viewer.role);
  const isOwner = role === "OWNER";
  const isAdmin = role === "ADMIN";

  // Tenancy: an OWNER must name the tenant they are reaching into; everyone
  // else is pinned to their own, whether or not they named one.
  let tenantId: string;
  if (isOwner) {
    tenantId = target || (viewer.tenantId || "").trim();
    if (!tenantId) return { allowed: false, reason: "no_tenant" };
  } else {
    tenantId = (viewer.tenantId || "").trim();
    if (!tenantId) return { allowed: false, reason: "no_tenant" };
    if (target && target !== tenantId) return { allowed: false, reason: "tenant_mismatch" };
  }

  if (isWrite(action) && !isOwner && !isAdmin) {
    return { allowed: false, reason: "forbidden_role" };
  }

  // A guest-only restriction does not apply to authenticated readers.
  return { allowed: true, tenantId, scope: "full" };
}

/**
 * Guests receive the default preset and no authored rows. Applied after the
 * authorization decision so the filtering rule has one home too.
 */
export function filterForScope<T extends { id: string; is_default: boolean }>(
  presets: T[],
  scope: "full" | "default-only",
): T[] {
  if (scope === "full") return presets;
  const fallback = presets.filter((p) => p.is_default);
  return fallback.length > 0 ? fallback : presets.slice(0, 1);
}
