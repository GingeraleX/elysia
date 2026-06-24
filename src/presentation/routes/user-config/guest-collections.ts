/**
 * `GET /guest/collections` — the demo showcase for an unauthenticated caller.
 *
 * Extracted from `user-config.ts`. It lives under this directory rather
 * than next to the collection read group because it answers the same
 * question the config routes do — "what may this caller see before a
 * tenant is known" — and shares the list mapper with the tenant view so
 * both render identical payloads.
 *
 * The route resolves the showcase tenant (the one with the most
 * collections, or the one configured as GUEST_TENANT_ID) and pages its
 * collection registry back with the embedder metadata unwrapped from
 * `metadata_json` when the direct column is empty. No credential is
 * required and the response is deliberately cacheable by the client.
 *
 * Chained factory: no return type annotation. Elysia's `Routes`/`Metadata`
 * generics are invariant, so annotating the chained value to `DecoratedApp`
 * is the recorded TS2719 trap and would drop the route literal from
 * `MergedRoutes`, silently shrinking what Eden sees.
 */
import type { DecoratedApp } from "../../../app/base";
import type { TenantPort } from "../route-deps";
import { detectLocale, getMessages } from "../../../domain/locales";
import { logInfo, logWarn, logError } from "../../../shared/pipeline-logger";

/** A stored Collection row as returned by WeaviateService.getTenantCollections. */
interface CollectionListRow {
  uuid?: string;
  name?: string;
  weaviate_collection_name?: string;
  record_count?: number;
  status?: string;
  embedder_model?: string;
  embedder_provider?: string;
  metadata_json?: string;
  created_at?: string;
  [key: string]: unknown;
}

/**
 * Shared by `/collections/:user_id/list` and `/guest/collections` so both the
 * signed-in tenant view and the guest showcase render identical payloads.
 */
function formatCollectionList(collections: CollectionListRow[]): Record<string, unknown>[] {
  return collections.map((col) => {
    let embedModel = col.embedder_model || "";
    const embedProvider = col.embedder_provider || "";
    // Fallback: extract from metadata_json if the direct field is empty
    if (!embedModel && col.metadata_json) {
      try {
        const meta = JSON.parse(col.metadata_json);
        if (meta.embedder_model) embedModel = meta.embedder_model;
      } catch {
        /* ignore parse errors */
      }
    }
    return {
      id: col.uuid,
      name: col.name,
      display_name: col.name,
      weaviate_collection_name: col.weaviate_collection_name,
      total: col.record_count ?? 0,
      record_count: col.record_count,
      status: col.status,
      processed: col.status === "analyzed",
      embedder_provider: embedProvider,
      embedder_model: embedModel,
      metadata_json: col.metadata_json || null,
      created_at: col.created_at,
    };
  });
}

export function createGuestCollectionsRoutes(app: DecoratedApp, weaviateService: TenantPort) {
  return (
    app
      // Guest showcase — the Data page has no tenant of its own, so guest mode
      // reads the collections of the demo/showcase tenant instead of an empty list.
      // Resolved via GUEST_TENANT_ID, or the tenant with the most collections.
      .get("/guest/collections", async ({ headers }) => {
        try {
          const locale = detectLocale(headers["accept-language"]);
          const msg = getMessages(locale);

          const showcaseTenantId = await weaviateService.getShowcaseTenantId();
          if (!showcaseTenantId) {
            logWarn("⚠️  Guest collections requested but no showcase tenant exists");
            return { success: true, collections: [], message: msg.auth.userHasNoTenants };
          }

          logInfo(`\n📋 FETCHING GUEST COLLECTIONS FROM TENANT: ${showcaseTenantId}`);
          const collections = await weaviateService.getTenantCollections(showcaseTenantId);
          logInfo(`✅ Found ${collections.length} guest collections`);

          return {
            success: true,
            collections: formatCollectionList(collections),
            tenant_id: showcaseTenantId,
            guest: true,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Error fetching guest collections";
          logError("❌ Error fetching guest collections:", message);
          return { success: false, error: message, collections: [] };
        }
      })
  );
}
