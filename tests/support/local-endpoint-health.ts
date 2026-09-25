/**
 * Test doubles for the local endpoint's health probe.
 *
 * Before every extraction the extractor asks the configured endpoint how it is
 * doing. These doubles answer that question without any HTTP, so a test can
 * say "this endpoint is a router with Flash down" — or "this endpoint is a
 * single-model server and has no slots at all" — in one line.
 */
import type { LocalEndpointHealth } from "../../src/application/ingestion/extract/connection";
import { LOCAL_SLOT_NAMES } from "../../src/domain/inference/model-registry";
import type { LocalSlot } from "../../src/domain/inference/model-registry";

/** A multi-slot router, with the named slots down and the rest up. */
export function routerHealth(down: readonly LocalSlot[] = []): LocalEndpointHealth {
  const slots: Partial<Record<LocalSlot, boolean>> = {};
  for (const slot of LOCAL_SLOT_NAMES) {
    slots[slot] = !down.includes(slot);
  }
  return { reachable: true, isRouter: true, slots };
}

/** A single-model server: reachable, and it has no slots to be down. */
export function singleModelHealth(): LocalEndpointHealth {
  return { reachable: true, isRouter: false, slots: {} };
}

/** An endpoint that did not answer its health check at all. */
export function unreachableHealth(): LocalEndpointHealth {
  return { reachable: false, isRouter: false, slots: {} };
}
