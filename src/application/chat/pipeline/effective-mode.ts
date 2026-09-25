import type { ProcessingMode } from "../../../domain/inference/model-catalog/modes";

/**
 * The one place that decides which processing mode a turn runs in.
 *
 * The per-message mode is what the frontend believed at send time; the fallback
 * is the caller's tenant's stored PROCESSING_MODE (the deployment default when
 * the tenant has none) — but both belong to approved accounts. A guest (device
 * fingerprint, missing or unapproved Postgres row) is pinned to cloud, where
 * ONLINE_CONFIG's Arcanode gateway answers; letting a guest inherit `local`
 * sends the showcase at whatever GPU door this machine happens not to be
 * serving. A failed status lookup counts as guest: cloud is the reachable path
 * when we cannot tell who is calling.
 */
export function resolveEffectiveMode(
  requestedMode: unknown,
  fallbackMode: ProcessingMode,
  callerApproved: boolean,
): ProcessingMode {
  const asked = requestedMode === "local" || requestedMode === "cloud" ? requestedMode : null;
  return callerApproved ? (asked ?? fallbackMode) : "cloud";
}
