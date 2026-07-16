/**
 * The logging policies owners have saved: the deployment default, and one per
 * tenant.
 *
 * One row per target under a fixed id. The deployment default lives under
 * `DEPLOYMENT_SETTINGS_ID`; a tenant's policy lives under its tenant id. There is
 * one deployment, so the default is a singleton, and a tenant absent from the
 * table has never been edited and follows the default — no row is written for it.
 * The caller depends on this interface rather than on Prisma, so the route can be
 * exercised with an in-memory store.
 *
 * The rows and the logger's policies are two different authorities and
 * deliberately so: a row survives a restart, the policy is what the running
 * process reads on every line. `write` keeps them in step for the target it is
 * given, and `loadDeploymentSettings` does the same for every row at boot.
 * Nothing else should write one without the other.
 */
import prisma from "../prisma";
import {
  LOG_LEVELS,
  peekLoggingPolicy,
  peekTenantLoggingPolicy,
  setLoggingPolicy,
  setTenantLoggingPolicy,
  type LoggingPolicy,
} from "../../../shared/pipeline-logger";

/** The deployment default's id. Not a uuid: a second row would be a second deployment. */
export const DEPLOYMENT_SETTINGS_ID = "deployment";

export interface DeploymentSettingsStore {
  /**
   * What the owner saved for a target, or null when it has never been edited.
   * No tenant id means the deployment default.
   */
  read(tenantId?: string): Promise<LoggingPolicy | null>;
  /** Persist a change for a target and return its whole policy as it now stands. */
  write(patch: Partial<LoggingPolicy>, tenantId?: string): Promise<LoggingPolicy>;
}

function asPolicy(row: { loggingLevel: string; enableDetailedLogging: boolean }): LoggingPolicy {
  const level = (LOG_LEVELS as readonly string[]).includes(row.loggingLevel)
    ? (row.loggingLevel as LoggingPolicy["loggingLevel"])
    : "info";
  return { loggingLevel: level, enableDetailedLogging: row.enableDetailedLogging };
}

export function createDeploymentSettingsStore(): DeploymentSettingsStore {
  return {
    async read(tenantId) {
      const row = await prisma.deploymentSettings.findUnique({
        where: { id: tenantId ?? DEPLOYMENT_SETTINGS_ID },
      });
      return row ? asPolicy(row) : null;
    },
    async write(patch, tenantId) {
      // Merged against the row, or against the policy the target currently runs
      // at when it has no row: an owner who edits one field must not reset the
      // other to whatever the container was started with. A tenant with no row
      // inherits the deployment default, so that is its merge base. A junk level
      // is dropped here as well as in the logger, because this is the copy every
      // future boot reads.
      const current =
        (await this.read(tenantId)) ??
        (tenantId ? peekTenantLoggingPolicy(tenantId) : peekLoggingPolicy());
      const next: LoggingPolicy = {
        loggingLevel: patch.loggingLevel ?? current.loggingLevel,
        enableDetailedLogging: patch.enableDetailedLogging ?? current.enableDetailedLogging,
      };
      const id = tenantId ?? DEPLOYMENT_SETTINGS_ID;
      const row = await prisma.deploymentSettings.upsert({
        where: { id },
        create: { id, ...asPolicy(next) },
        update: asPolicy(next),
      });
      return asPolicy(row);
    },
  };
}

/**
 * Run the process at the levels the owner saved.
 *
 * Called once at boot, after the environment has seeded the default. The
 * deployment row governs the default; every other row is a tenant's own policy.
 * No row for a target is not a reason to write one: a deployment or tenant that
 * has never been edited should keep following the level above it.
 */
export async function loadDeploymentSettings(
  store: DeploymentSettingsStore = createDeploymentSettingsStore(),
): Promise<void> {
  const saved = await store.read();
  if (saved) setLoggingPolicy(saved);

  const rows = await prisma.deploymentSettings.findMany();
  for (const row of rows) {
    if (row.id === DEPLOYMENT_SETTINGS_ID) continue;
    setTenantLoggingPolicy(row.id, asPolicy(row));
  }
}
