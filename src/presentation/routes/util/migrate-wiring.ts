/**
 * The production bindings for the migrate route's ports.
 *
 * A port without a binding is a promise nobody keeps. The two below are what
 * the deployment actually wires, and they are the only place that knows how a
 * class is stored or where an operator action is written down — the route asks
 * for "bring this class up to date" and "write this down", and gets both.
 *
 * The rebuilder reuses the schema pass rather than growing a second migration
 * implementation: `ensureClassUpToDate` is the same function the boot uses to
 * bring the platform's own classes up to date, so a class the ingestion would
 * create and a class the rebuild produces cannot drift apart.
 */
import type { WeaviateClient as V3Client } from "weaviate-client";
import {
  classUpgradeClient,
  ensureClassUpToDate,
} from "../../../infrastructure/weaviate/schema-pass";
import { dataClassSchema } from "../../../infrastructure/weaviate/data-class-schema";
import { logInfo } from "../../../shared/pipeline-logger";
import type {
  ClassRebuilder,
  MigrationAudit,
} from "../../../application/collections/tenant-migration";

/**
 * The rebuilder that brings a collection's data class up to date in Weaviate.
 *
 * The class is described by the one definition the ingestion also uses, so a
 * class created here and a class created during an ingestion are the same
 * class.
 */
export function weaviateClassRebuilder(getClient: () => Promise<V3Client>): ClassRebuilder {
  return {
    async rebuild(className: string) {
      const outcome = await ensureClassUpToDate(
        classUpgradeClient(await getClient()),
        dataClassSchema(className),
      );
      return {
        className: outcome.className,
        status: outcome.status,
        addedProperties: outcome.addedProperties,
      };
    },
  };
}

/**
 * The audit that writes operator actions down.
 *
 * One line per action, through the same `[AUDIT]` prefix the ingestion audit
 * uses, so one grep finds both.
 */
export function loggingMigrationAudit(): MigrationAudit {
  return {
    async record(entry) {
      logInfo("[AUDIT]", entry);
    },
  };
}
