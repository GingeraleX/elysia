/**
 * Collection reads: what exists, and what is in it.
 *
 * Five routes, all of them read-only — the listing the Data page draws, the
 * paginated viewer, a single object, and the mapping-type catalogue the field
 * editor offers. They were five of the sixteen routes in `collections.ts`,
 * interleaved with the import wizard and the file-level deletes; keeping them
 * together makes the read surface a thing you can read in one sitting and
 * check against `ROUTE_PATHS.collectionsRead`.
 *
 * Tenant scoping is not decided here: `createCollectionGuards` owns both
 * answers, and every route below asks it before touching a collection name.
 */
import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import type { CollectionReadPort, TenantPort } from "./route-deps";
import { createCollectionGuards } from "./collections-guards";
import { denialResponse } from "../http/denial";
import { logInfo, logWarn, logError } from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { isTenantAdmin, type CallerScope } from "../../application/tenancy/caller-scope";
import {
  canAccessCollection,
  indexCollectionAccess,
  canonicalCollectionName,
  type NamedCollection,
} from "../../application/tenancy/collection-access";
import { collectionAccess } from "../../infrastructure/persistence/repositories/collection-access-repository";

/**
 * A page request for one collection. Every field is optional and the handler
 * supplies the defaults: the frontend sends all of them, but a caller that sends
 * none still reads the first page instead of failing.
 */
const VIEW_BODY = t.Object({
  page_size: t.Optional(t.Number()),
  page_number: t.Optional(t.Number()),
  query: t.Optional(t.String()),
  sort_on: t.Optional(t.String()),
  ascending: t.Optional(t.Boolean()),
  // The filter tree is passed through to the query builder, which validates it.
  filter_config: t.Optional(t.Unknown()),
});

// Mapping types from the reference backend (elysia/util/return_types.py)
// fields is Record<string,string> (role → default label) so Object.keys() works in the frontend editor.
const MAPPING_TYPES: Record<string, { description: string; fields: Record<string, string> }> = {
  text: {
    description: "Text content display",
    fields: { title: "Title", body: "Body", content: "Content", summary: "Summary" },
  },
  image: {
    description: "Image display with URL",
    fields: { url: "URL", title: "Title", description: "Description" },
  },
  table: {
    description: "Tabular data display",
    fields: {
      title: "Title",
      content: "Content",
      category: "Category",
      date: "Date",
      author: "Author",
      status: "Status",
      id: "ID",
      value: "Value",
    },
  },
  chart_bar: {
    description: "Bar chart visualization",
    fields: { label: "Label", value: "Value", category: "Category" },
  },
  chart_line: {
    description: "Line chart visualization",
    fields: { x: "X", y: "Y", series: "Series" },
  },
  chart_scatter: {
    description: "Scatter plot visualization",
    fields: { x: "X", y: "Y", label: "Label" },
  },
  entity: {
    description: "Named entity display",
    fields: { name: "Name", type: "Type", description: "Description" },
  },
  document: {
    description: "Document with metadata",
    fields: {
      title: "Title",
      content: "Content",
      author: "Author",
      date: "Date",
      category: "Category",
    },
  },
  product: {
    description: "Product/item display",
    fields: { name: "Name", price: "Price", description: "Description", image_url: "Image" },
  },
  person: {
    description: "Person/contact display",
    fields: { name: "Name", email: "Email", role: "Role", company: "Company" },
  },
  event: {
    description: "Event display",
    fields: { title: "Title", date: "Date", location: "Location", description: "Description" },
  },
  link: {
    description: "URL/link display",
    fields: { url: "URL", title: "Title", description: "Description" },
  },
};

export default function createCollectionsReadRoutes(
  app: DecoratedApp,
  weaviateService: CollectionReadPort & TenantPort,
) {
  const { callerScope, collectionVisible } = createCollectionGuards(weaviateService);

  // Per-user collection grants (Settings → Access Control). Admins and owners
  // see every collection in their tenant; a member sees a collection that has no
  // grants (open default) or one that lists them. This is what makes a restricted
  // collection disappear from the Data page and the chat source picker alike.
  async function filterAccessible<T extends NamedCollection>(
    scope: CallerScope,
    rows: T[],
  ): Promise<T[]> {
    if (isTenantAdmin(scope)) return rows;
    const grants = await collectionAccess.listByTenant(scope.tenantId ?? "");
    const index = indexCollectionAccess(grants);
    return rows.filter((col) => canAccessCollection(scope, canonicalCollectionName(col), index));
  }

  async function canReadCollection(scope: CallerScope, name: string): Promise<boolean> {
    if (isTenantAdmin(scope)) return true;
    const grants = await collectionAccess.listByTenant(scope.tenantId ?? "");
    return canAccessCollection(scope, name, indexCollectionAccess(grants));
  }

  // Binding the chain rather than returning `app` part-way is what keeps every
  // route below registered; a stray `return app` in the original file silently
  // ended the factory and left the viewer and the upload route unmounted.
  const routes = app

    // ============================================
    // MAPPING TYPES
    // ============================================

    .get("/collections/mapping_types", async () => {
      try {
        return {
          mapping_types: Object.entries(MAPPING_TYPES).map(([name, info]) => ({
            name,
            description: info.description,
            fields: info.fields,
          })),
          error: "",
        };
      } catch (error) {
        return { mapping_types: [], error: String(error) };
      }
    })

    // ============================================
    // COLLECTION LISTING (matches reference /{user_id}/list)
    // ============================================

    .get("/collections/:user_id/list", async ({ params, headers, set }) => {
      try {
        const { user_id } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        const tenantId = scoped.scope.tenantId;
        logInfo(`\n📋 FETCHING COLLECTIONS FOR USER: ${scoped.scope.userId}`);

        if (!tenantId) {
          logWarn(`[collections/list] No tenant for caller ${scoped.scope.userId}`);
          return { collections: [], error: "" };
        }

        const rawCollections = await filterAccessible(
          scoped.scope,
          await weaviateService.getTenantCollections(tenantId),
        );

        const collections = rawCollections.map((col) => {
          // Resolve embedder_model: direct field → metadata_json fallback
          let embedModel = col.embedder_model || "";
          const embedProvider = col.embedder_provider || "";
          if (!embedModel && col.metadata_json) {
            try {
              const meta = JSON.parse(col.metadata_json);
              if (meta.embedder_model) embedModel = meta.embedder_model;
            } catch {
              /* ignore parse errors */
            }
          }
          return {
            name: col.weaviate_collection_name || col.name,
            total: col.record_count || 0,
            vectorizer: {
              fields: {},
              global: {
                vectorizer: embedProvider || "none",
                model: embedModel || "none",
              },
            },
            processed: col.status === "analyzed",
            error: false,
            prompts: [],
            // extra fields for Enviria UI
            id: col.uuid,
            display_name: col.name,
            status: col.status,
            embedder_provider: embedProvider,
            embedder_model: embedModel,
            created_at: col.created_at,
            metadata_json: col.metadata_json || null,
          };
        });

        logInfo(`✅ Found ${collections.length} collections`);
        return { collections, error: "" };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logError("❌ Error fetching collections:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { collections: [], error: msg };
      }
    })

    // Also expose under /api/collections/:user_id
    .get("/api/collections/:user_id", async ({ params, headers, set }) => {
      try {
        const { user_id } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        const tenantId = scoped.scope.tenantId;

        if (!tenantId) {
          return { success: true, collections: [] };
        }

        const rawCollections = await filterAccessible(
          scoped.scope,
          await weaviateService.getTenantCollections(tenantId),
        );
        return {
          success: true,
          collections: rawCollections.map((col) => ({
            id: col.uuid,
            name: col.name,
            weaviate_collection_name: col.weaviate_collection_name,
            record_count: col.record_count,
            status: col.status,
            embedder_provider: col.embedder_provider,
            embedder_model: col.embedder_model,
            created_at: col.created_at,
          })),
          tenant_id: tenantId,
        };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error), collections: [] };
      }
    })

    // ============================================
    // VIEW PAGINATED COLLECTION (matches reference /{user_id}/view/{collection_name})
    // ============================================

    .post(
      "/collections/:user_id/view/:collection_name",
      async ({ params, body, headers, set }) => {
        try {
          const { user_id, collection_name } = params;
          const scoped = await callerScope(headers, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          const {
            page_size = 20,
            page_number = 1,
            query = "",
            sort_on = "",
            ascending = true,
            filter_config,
          } = body ?? {};

          logInfo(
            `\n📄 VIEW COLLECTION: ${collection_name} (user=${user_id}, page=${page_number})`,
          );

          // The scope already decided which tenant this caller may read: their
          // own, or the showcase tenant when they are a guest. The collection has
          // to be registered there — a name from another tenant is a 404, which
          // is also what a name that does not exist gets.
          if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
            set.status = STATUS_BY_CODE.not_found;
            return { properties: [], items: [], error: "Collection not found" };
          }
          if (!(await canReadCollection(scoped.scope, collection_name))) {
            set.status = STATUS_BY_CODE.not_found;
            return { properties: [], items: [], error: "Collection not found" };
          }

          // Fetch paginated data from the named Weaviate collection
          const result = await weaviateService.getPaginatedCollectionData({
            collection_name,
            page_size,
            page_number,
            query,
            sort_on,
            ascending,
            filter_config,
          });

          return { properties: result.properties, items: result.items, error: "" };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logError("❌ Error viewing collection:", msg);
          set.status = STATUS_BY_CODE.internal;
          return { properties: [], items: [], error: msg };
        }
      },
      { body: t.Optional(VIEW_BODY) },
    )

    // ============================================
    // GET SINGLE OBJECT
    // ============================================

    .get(
      "/collections/:user_id/get_object/:collection_name/:uuid",
      async ({ params, headers, set }) => {
        try {
          const { user_id, collection_name, uuid } = params;
          const scoped = await callerScope(headers, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          // The object is addressed by collection name + uuid only, so the
          // registry is what stops one tenant reading another's row.
          if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
            set.status = STATUS_BY_CODE.not_found;
            return { properties: [], items: [], error: `No object found with UUID ${uuid}` };
          }
          if (!(await canReadCollection(scoped.scope, collection_name))) {
            set.status = STATUS_BY_CODE.not_found;
            return { properties: [], items: [], error: `No object found with UUID ${uuid}` };
          }
          logInfo(`\n🔍 GET OBJECT: ${uuid} from ${collection_name}`);

          const result = await weaviateService.getObjectById(collection_name, uuid);
          if (!result) {
            set.status = STATUS_BY_CODE.not_found;
            return { properties: [], items: [], error: `No object found with UUID ${uuid}` };
          }

          return { properties: result.properties, items: [result.item], error: "" };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          set.status = STATUS_BY_CODE.internal;
          return { properties: [], items: [], error: msg };
        }
      },
    );

  return routes;
}
