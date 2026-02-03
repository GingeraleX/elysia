/**
 * Preset resolution for a live turn.
 *
 * A `preset_id` arriving on the socket is a *request*, not a grant. This module
 * turns it into the graph the turn will actually emit, in three steps:
 *
 *   1. authorize — `presetAuth` decides whether this caller may select that
 *      preset at all (guests: default only; members: own tenant; anyone naming
 *      another tenant: refused);
 *   2. load — the row is read under the authorized tenant, so a foreign GUID is
 *      indistinguishable from a missing one;
 *   3. verify — the stored JSON is re-validated before it is executed. Rows are
 *      validated on write, but a hand-edited or half-migrated row must not take
 *      a turn down.
 *
 * Every rejection degrades to the canonical preset with a reason, because a bad
 * or stale selection is not a reason to fail a question. The caller reports the
 * fallback; it never silently pretends the requested preset ran.
 */

import type { Locale } from "../locales";
import type { WeaviateService } from "../weaviate/service";
import { GraphPresetService, type GraphPresetRow } from "./graph-preset-service";
import { localizePresetGraph } from "./graph-model";
import {
  authorizePresetAction,
  type PresetDenialReason,
  type PresetViewer,
} from "./preset-auth";
import {
  CANONICAL_PRESET_ID,
  canonicalPreset,
  parsePresetGraph,
  type PresetGraph,
} from "./preset-validation";
import { TOOL_SPECS, type ToolName } from "./tool-registry";

/** Why a requested preset was not used, and the canonical one ran instead. */
export type PresetFallbackReason =
  | PresetDenialReason
  | "not_found"
  | "invalid_graph"
  | "empty_graph";

/** What the turn will emit and persist. */
export interface TurnPreset {
  presetId: string;
  name: string;
  graph: PresetGraph;
  /** Tools the active preset allows — the routing constraint for this turn. */
  tools: ToolName[];
  source: "canonical" | "authored";
  /** Present only when a requested preset was rejected. */
  fallback?: PresetFallbackReason;
}

/** The single method the resolver needs; `GraphPresetService` satisfies it. */
export interface PresetLookup {
  getPreset(tenantId: string, presetId: string): Promise<GraphPresetRow | null>;
}

export interface PresetTurnRequest {
  requestedPresetId?: string | null;
  /** Who the turn runs as. `null`/no userId means a guest. */
  viewer: PresetViewer | null;
  /** Tenant the turn is already scoped to, resolved server-side. */
  tenantId: string | null;
  locale: Locale;
}

/** Tool ids a graph exposes. Only ids the registry knows count as tools. */
export function presetToolIds(graph: PresetGraph): ToolName[] {
  return Object.keys(graph.nodes).filter((id): id is ToolName => id in TOOL_SPECS);
}

/** The canonical preset as a turn result — also the fallback of last resort. */
export function canonicalTurnPreset(locale: Locale, reason?: PresetFallbackReason): TurnPreset {
  const canonical = canonicalPreset(locale);
  return {
    presetId: canonical.id,
    name: canonical.name,
    graph: canonical.graph,
    tools: presetToolIds(canonical.graph),
    source: "canonical",
    ...(reason ? { fallback: reason } : {}),
  };
}

/** Resolve the requested preset into an executable graph, or explain the fallback. */
export async function resolveTurnPreset(deps: {
  presets: PresetLookup;
  request: PresetTurnRequest;
}): Promise<TurnPreset> {
  const { presets, request } = deps;
  const requested = (request.requestedPresetId ?? "").trim();

  // No selection, or the reserved id, is the canonical graph itself.
  if (!requested || requested === CANONICAL_PRESET_ID) {
    return canonicalTurnPreset(request.locale);
  }

  const decision = authorizePresetAction({
    viewer: request.viewer,
    action: "select",
    // The turn is already scoped to this tenant; naming it is how a member
    // proves the request matches their own, and how a guest reaches the
    // showcase default.
    requestedTenantId: request.tenantId,
    guestTenantId: request.tenantId,
  });
  if (!decision.allowed) return canonicalTurnPreset(request.locale, decision.reason);

  const row = await presets.getPreset(decision.tenantId, requested);
  if (!row) return canonicalTurnPreset(request.locale, "not_found");

  // Guests are served the tenant default only, even when they name a real id
  // from the same tenant.
  if (decision.scope === "default-only" && !row.is_default) {
    return canonicalTurnPreset(request.locale, "default_only");
  }

  const parsed = parsePresetGraph(row.graph);
  if (!parsed.ok) return canonicalTurnPreset(request.locale, "invalid_graph");

  const graph = localizePresetGraph(parsed.graph, request.locale);
  const tools = presetToolIds(graph);
  // A preset with no tool node constrains the router to nothing, which would
  // make every turn unanswerable; treat it as broken rather than as a trap.
  if (tools.length === 0) return canonicalTurnPreset(request.locale, "empty_graph");

  return {
    presetId: row.id,
    name: row.name,
    graph,
    tools,
    source: "authored",
  };
}

/** Build a resolver bound to a Weaviate service — what `chatTurn` uses. */
export function presetLookupFor(weaviateService: WeaviateService): PresetLookup {
  return new GraphPresetService(weaviateService);
}
