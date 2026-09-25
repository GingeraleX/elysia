/**
 * POST /util/migrate/:user_id — rebuild the collection classes of one tenant.
 *
 * A tenant's data classes are created on demand while an ingestion runs, so a
 * class can be missing, half-built, or left over from an older shape — and
 * until the class matches the shape the app expects, the tenant cannot read
 * their own records. This is the operator's way out.
 *
 * Three refusals, in this order, each before anything is read or written:
 *
 *   1. The caller has to be an administrator OF THE NAMED TENANT. Identity and
 *      role come from `resolveCallerScope` — the verified token plus the
 *      PostgreSQL row — never from the `:user_id` in the path. A member is
 *      refused, a guest is refused, and an administrator who names somebody
 *      else's user is refused before the registry is even read.
 *   2. There must not be an ingestion in flight. A rebuild that adds a
 *      property while records are being written is a race with the pipeline
 *      that owns those records, so the run is refused and says why.
 *   3. The caller must resolve to a tenant. A tenant that cannot be resolved
 *      is "show nothing", never "show everything".
 *
 * What the route does NOT do is drop a class. Upstream's `/migrate` recreated
 * the classes from scratch; here a collection's class is shared by every tenant
 * that uses the collection — the rows are separated by a `tenant_id` property —
 * so dropping it would take every other tenant's rows with it. The rebuild
 * brings the class up to date instead, and leaves the rows alone.
 *
 * Which classes belong to the tenant is answered by the tenant's registry
 * rows, not by anything the request carries.
 */
import type { DecoratedApp } from "../../../app/base";
import { conflict } from "../../../domain/errors";
import {
  isTenantAdmin,
  resolveCallerScope,
  type ScopeDeps,
  type ScopeDenial,
} from "../../../application/tenancy/caller-scope";
import {
  TenantMigrator,
  type ClassRebuilder,
  type MigrateCollectionsPort,
  type MigrationAudit,
} from "../../../application/collections/tenant-migration";
import { denialResponse } from "../../http/denial";
import { fail } from "../../http/errors";

/** What the route needs from the outside. */
export interface MigrateDeps {
  /** Who is calling, and which tenant they may touch. */
  scope: ScopeDeps;
  /** The tenant's registry rows: which classes the tenant owns. */
  collections: MigrateCollectionsPort;
  /** How one class is brought up to date. */
  rebuilder: ClassRebuilder;
  /** Is an ingestion running right now? Read per request, never cached. */
  ingestionActive: () => boolean;
  /** Where the operator action is written down. */
  audit: MigrationAudit;
}

/** Why a caller was refused, in words the operator can act on. */
const DENIAL_MESSAGES: Record<ScopeDenial, string> = {
  unauthenticated: "Authentication required",
  tenant_mismatch: "You may only migrate your own tenant",
  forbidden: "Not allowed",
};

export function createUtilMigrateRoutes(app: DecoratedApp, deps: MigrateDeps) {
  const migrator = new TenantMigrator({
    collections: deps.collections,
    rebuilder: deps.rebuilder,
    audit: deps.audit,
  });

  return app.post("/util/migrate/:user_id", async ({ headers, params, set }) => {
    const resolved = await resolveCallerScope(
      {
        authorization: headers.authorization,
        claimedUserId: params.user_id,
        action: "write",
      },
      deps.scope,
    );
    if (!resolved.ok) {
      return denialResponse(resolved.denial, DENIAL_MESSAGES[resolved.denial]);
    }

    const scope = resolved.scope;
    if (scope.guest) {
      return denialResponse("unauthenticated", DENIAL_MESSAGES.unauthenticated);
    }
    if (!isTenantAdmin(scope)) {
      return denialResponse("forbidden", "Admin role required");
    }
    if (!scope.tenantId) {
      return denialResponse("forbidden", "Caller has no tenant");
    }

    if (deps.ingestionActive()) {
      return fail(
        conflict(
          "An ingestion is in flight — the rebuild is refused until it finishes, because adding a property mid-ingestion races the pipeline writing those records.",
        ),
        set,
      );
    }

    const result = await migrator.migrate(scope.tenantId, scope.userId);

    return {
      success: true,
      tenant_id: result.tenantId,
      collections: result.collections.map((collection) => ({
        class: collection.className,
        status: collection.status,
        added_properties: collection.addedProperties,
      })),
      duration_ms: result.durationMs,
    };
  });
}
