/**
 * Rebuilding a tenant's collection classes.
 *
 * A tenant's data classes are created on demand while an ingestion runs, so a
 * class can be missing, half-built, or left over from an older shape — and the
 * tenant cannot read their own records until it matches the shape the app
 * expects. This is the operator's way out: rebuild the classes of ONE tenant.
 *
 * Two rules decide what a rebuild may do, and both belong here rather than in
 * the route:
 *
 *   1. A class is SHARED. Rows are separated by a `tenant_id` property, not by
 *      a class of their own, so dropping a class to "rebuild" it would take
 *      every other tenant's rows with it. A rebuild therefore brings a class up
 *      to date — create it if it is missing, add the properties it lacks — and
 *      never drops one and never touches a row.
 *   2. Only the named tenant's classes are in scope. Which classes those are is
 *      a question about the tenant's registry rows, so the answer comes from
 *      the registry and not from the caller's list.
 *
 * The ports below are what this needs from the outside: the registry (which
 * classes a tenant owns), the rebuilder (how one class is brought up to date)
 * and the audit (who did it, for whom, and how long it took). How Weaviate
 * stores a class, and who is allowed to ask, are somebody else's business.
 */

import { logError } from "../../shared/pipeline-logger";

/** A registry row, reduced to what a rebuild needs from it. */
export interface MigrateCollectionRow {
  name: string;
  weaviate_collection_name: string;
}

/** The tenant's registry rows: which classes the tenant owns. */
export interface MigrateCollectionsPort {
  getTenantCollections(tenantId: string): Promise<MigrateCollectionRow[]>;
}

/** What a rebuild did to one class. */
export interface ClassRebuildOutcome {
  className: string;
  status: "created" | "properties-added" | "up-to-date";
  addedProperties: string[];
}

/** Brings one class up to the shape the app expects. */
export interface ClassRebuilder {
  rebuild(className: string): Promise<ClassRebuildOutcome>;
}

/** One operator action, as it is written down. */
export interface MigrationAuditEntry {
  action: string;
  actorId: string;
  tenantId: string;
  subject: string;
  durationMs: number;
  status: "success" | "failure";
  details?: Record<string, unknown>;
}

/** Where operator actions are written down. */
export interface MigrationAudit {
  record(entry: MigrationAuditEntry): Promise<void>;
}

/** What a completed rebuild reports. */
export interface TenantMigrationResult {
  tenantId: string;
  collections: ClassRebuildOutcome[];
  durationMs: number;
}

/** The action's name, as it appears in the audit. */
export const MIGRATE_ACTION = "tenant.migrate";

export interface TenantMigratorDeps {
  collections: MigrateCollectionsPort;
  rebuilder: ClassRebuilder;
  audit: MigrationAudit;
}

/**
 * Rebuilds the classes of one tenant, and writes down what it did.
 *
 * The order is deliberate: the classes are listed first (the registry is the
 * only thing that knows which classes a tenant owns), then rebuilt one by one,
 * then the whole run is audited. A rebuild that throws is audited as a failure
 * and the error is re-thrown — the caller has to hear about it.
 */
export class TenantMigrator {
  constructor(private readonly deps: TenantMigratorDeps) {}

  async migrate(tenantId: string, actorId: string): Promise<TenantMigrationResult> {
    const startedAt = Date.now();
    const rows = await this.deps.collections.getTenantCollections(tenantId);
    const classNames = classNamesOf(rows);

    const collections: ClassRebuildOutcome[] = [];
    try {
      for (const className of classNames) {
        collections.push(await this.deps.rebuilder.rebuild(className));
      }
    } catch (error) {
      await this.audit({
        action: MIGRATE_ACTION,
        actorId,
        tenantId,
        subject: `tenant:${tenantId}`,
        durationMs: Date.now() - startedAt,
        status: "failure",
        details: { collections: described(collections), error: messageOf(error) },
      });
      throw error;
    }

    const durationMs = Date.now() - startedAt;
    await this.audit({
      action: MIGRATE_ACTION,
      actorId,
      tenantId,
      subject: `tenant:${tenantId}`,
      durationMs,
      status: "success",
      details: { collections: described(collections) },
    });

    return { tenantId, collections, durationMs };
  }

  /**
   * Write the action down.
   *
   * An audit that cannot be written must not break the run it describes — the
   * same rule the ingestion audit follows. The failure is reported on stderr
   * rather than swallowed silently, because a missing audit entry is exactly
   * what an operator would want to know about.
   */
  private async audit(entry: MigrationAuditEntry): Promise<void> {
    try {
      await this.deps.audit.record(entry);
    } catch (error) {
      logError("❌ Failed to write the migration audit entry:", error);
    }
  }
}

/** The class names a tenant's registry rows name, in order and without repeats. */
function classNamesOf(rows: readonly MigrateCollectionRow[]): string[] {
  const names: string[] = [];
  for (const row of rows) {
    const className = row.weaviate_collection_name || row.name;
    if (className && !names.includes(className)) names.push(className);
  }
  return names;
}

/** The rebuilt classes, as the audit and the response describe them. */
function described(
  collections: readonly ClassRebuildOutcome[],
): Array<{ class: string; status: string; added_properties: string[] }> {
  return collections.map((outcome) => ({
    class: outcome.className,
    status: outcome.status,
    added_properties: outcome.addedProperties,
  }));
}

/** A failure's message, without assuming it is an Error. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
