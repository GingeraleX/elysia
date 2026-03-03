import type { Elysia } from "elysia";
import type { WeaviateService } from "../weaviate/service";
import createCollectionRoutes from "./collections";
import createDbRoutes from "./db";
import createFeedbackRoutes from "./feedback";
import createPresetRoutes from "./presets";
import { createSettingsRoutes } from "./settings";
import { createThemeRoutes } from "./theme";
import { createAdminUsersRoutes } from "./admin-users";
import { createModelCatalogRoutes } from "./model-catalog";
import { createDiagnosticsRoutes } from "./diagnostics";
import createSystemConfigRoutes from "./system-config";
import { createApiRoutes } from "./api";
import createUtilRoutes from "./util";
import createAuditRoutes from "./audit";
import createTreeConfigRoutes from "./tree-config";
import createDataImportRoutes from "./data-import";
import createToolsRoutes from "./tools";

/**
 * The route factories this app mounts, in mount order.
 *
 * One registry, two consumers: `createApp()` runs it, and the route-parity test
 * iterates it to prove every group is both typed and registered. Adding a
 * factory here without a curated group used to leave that group unchecked; the
 * test's group map is typed as `Record<keyof typeof ROUTE_FACTORIES, …>`, so a
 * new key is a compile error until its routes are listed.
 *
 * Every factory mutates the instance it is handed and additionally returns a
 * chained app whose type is the only place the route literals survive. The
 * exported `App` is that return-type intersection.
 */
export interface RouteFactoryContext {
  app: Elysia;
  weaviateService: WeaviateService;
}

export const ROUTE_FACTORIES = {
  settings: (c: RouteFactoryContext) => createSettingsRoutes(c.app),
  adminUsers: (c: RouteFactoryContext) => createAdminUsersRoutes(c.app),
  modelCatalog: (c: RouteFactoryContext) => createModelCatalogRoutes(c.app),
  theme: (c: RouteFactoryContext) => createThemeRoutes(c.app, c.weaviateService),
  systemConfig: (c: RouteFactoryContext) => createSystemConfigRoutes(c.app),
  collections: (c: RouteFactoryContext) => createCollectionRoutes(c.app, c.weaviateService),
  dataImport: (c: RouteFactoryContext) => createDataImportRoutes(c.app, c.weaviateService),
  feedback: (c: RouteFactoryContext) => createFeedbackRoutes(c.app, c.weaviateService),
  util: (c: RouteFactoryContext) => createUtilRoutes(c.app, c.weaviateService),
  tools: (c: RouteFactoryContext) => createToolsRoutes(c.app),
  diagnostics: (c: RouteFactoryContext) => createDiagnosticsRoutes(c.app, c.weaviateService),
  api: (c: RouteFactoryContext) => createApiRoutes(c.app, c.weaviateService),
  treeConfig: (c: RouteFactoryContext) => createTreeConfigRoutes(c.app, c.weaviateService),
  db: (c: RouteFactoryContext) => createDbRoutes(c.app, c.weaviateService),
  audit: (c: RouteFactoryContext) => createAuditRoutes(c.app, c.weaviateService),
  presets: (c: RouteFactoryContext) => createPresetRoutes(c.app, c.weaviateService),
} as const;

export type RouteFactoryGroup = keyof typeof ROUTE_FACTORIES;


/**
 * Every route each group registers, as `METHOD /path`.
 *
 * This is the second consumer of the same key set: `createApp()` checks the
 * declaration against what actually mounted, and the parity test mounts each
 * factory alone and requires set equality — so a route added inside an already
 * covered factory has to be declared here or the suite fails.
 *
 * Why not derive these from the App type: Elysia keeps its route map in a
 * generic that does not survive extraction (`T extends Elysia<any, any, any,
 * any, infer R, ...>` resolves to `never`), which produced a test that compiled
 * while checking nothing. A declared list that is compared is worth more than a
 * derived list that silently collapses.
 */
export const ROUTE_PATHS: Record<RouteFactoryGroup, readonly string[]> = {
  settings: [
    "GET /settings/admin/:tenantId",
    "GET /settings/owner",
    "GET /settings/user/:userId",
    "PATCH /settings/admin/:tenantId",
    "PATCH /settings/owner",
    "PATCH /settings/user/:userId",
  ],
  adminUsers: [
    "GET /admin/users",
    "PATCH /admin/users/:user_id/role",
    "PATCH /admin/users/:user_id/status",
  ],
  modelCatalog: [
    "DELETE /api/custom/model-library/:key",
    "GET /api/custom/model-library",
    "GET /api/custom/model-library/:key/download",
    "POST /api/custom/model-library/:key/download",
  ],
  theme: [
    "DELETE /settings/theme/:id",
    "GET /public/branding",
    "GET /settings/theme",
    "GET /settings/theme/active",
    "GET /settings/theme/css-vars",
    "POST /settings/theme",
    "PUT /settings/theme/:id",
    "PUT /settings/theme/:id/default",
    "PUT /settings/theme/whitelabel",
  ],
  systemConfig: [
    "GET /api/custom/slot-diagnostics",
    "GET /system/config",
    "GET /system/config/:section",
    "GET /system/config/schema",
    "GET /system/health",
    "PATCH /system/config/:section",
    "POST /system/config/validate",
  ],
  collections: [
    "DELETE /api/files/records",
    "DELETE /collections/:user_id/metadata/:collection_name",
    "DELETE /collections/:user_id/metadata/delete/all",
    "GET /api/collections/:user_id",
    "GET /api/files/download",
    "GET /api/files/records",
    "GET /collections/:user_id/get_object/:collection_name/:uuid",
    "GET /collections/:user_id/list",
    "GET /collections/:user_id/metadata/:collection_name",
    "GET /collections/mapping_types",
    "PATCH /collections/:user_id/metadata/:collection_name",
    "POST /api/import/analyze",
    "POST /api/import/confirm",
    "POST /api/import/discard",
    "POST /api/import/upload",
    "POST /collections/:user_id/view/:collection_name",
  ],
  dataImport: [
    "GET /api/import/status/:importId",
    "GET /api/import/supported-types",
    "POST /api/import/start",
    "POST /collections/:user_id/:collectionName/process",
  ],
  feedback: [
    "GET /feedback/list",
    "GET /feedback/metadata/:user_id",
    "POST /feedback/add",
    "POST /feedback/remove",
  ],
  util: [
    "POST /util/debug",
    "POST /util/follow_up_suggestions",
    "POST /util/ner",
    "POST /util/starters",
    "POST /util/title",
  ],
  tools: [
    "GET /tools/available",
    "POST /tools/:user_id/add",
    "POST /tools/:user_id/add_branch",
    "POST /tools/:user_id/remove",
    "POST /tools/:user_id/remove_branch",
  ],
  diagnostics: [
    "GET /admin/conversations/audit",
    "POST /admin/conversations/repair",
    "POST /admin/conversations/wipe",
  ],
  api: [
    "DELETE /api/custom/delete/:collection_name",
    "GET /api/custom/agent-health",
    "GET /api/custom/mode-status",
    "GET /api/custom/model-catalog",
    "GET /api/custom/model-status",
    "GET /api/custom/stack-mode",
    "POST /api/custom/apply-model-config",
    "POST /api/custom/plan-stack",
    "POST /api/custom/stack-mode",
    "POST /api/custom/swap-slot-model",
    "POST /api/custom/toggle-mode",
    "POST /api/default_config",
  ],
  treeConfig: [
    "GET /tree/config/:user_id/:conversation_id",
    "POST /tree/config/:user_id/:conversation_id",
    "POST /tree/config/:user_id/:conversation_id/:config_id/load",
    "POST /tree/config/:user_id/:conversation_id/new",
  ],
  db: [
    "DELETE /db/:user_id/delete_tree/:conversation_id",
    "GET /db/:user_id/load_tree/:conversation_id",
    "GET /db/:user_id/saved_trees",
    "POST /db/:user_id/save_tree/:conversation_id",
  ],
  audit: [
    "GET /audit/raw/:query_id",
  ],
  presets: [
    "DELETE /presets/:id",
    "GET /presets/",
    "GET /presets/:id",
    "GET /presets/tools",
    "POST /presets/",
    "POST /presets/:id/default",
    "PUT /presets/:id",
  ],
};


/**
 * Routes the app serves that no factory in this registry owns.
 *
 * Not an excuse — an enumerated contract. The parity suite asserts that
 * `createApp().routes` minus every declared group equals exactly this list, so a
 * new inline handler (or a second auth route) fails the suite until it is
 * written down and reviewed here.
 *
 *   - `createAuthRoutes`: mounted on `base` before the factories (login/register)
 *   - inline in app.ts: init, user-config, guest collections, the directory and
 *     health, i.e. routes that exist before a tenant is known
 *   - the WebSocket upgrades, which are not HTTP handlers
 *   - two CORS preflights contributed by `cors()`
 */
export const UNREGISTERED_ROUTES: readonly string[] = [
  "OPTIONS /",
  "OPTIONS /*",
  "POST /auth/register",
  "POST /auth/login",
  "POST /init/user/:user_id",
  "POST /init/tree/:user_id/:conversation_id",
  "GET /guest/collections",
  "GET /user/config/models",
  "GET /user/config/:user_id/list",
  "GET /user/config/:user_id",
  "GET /user/config/:user_id/:config_id",
  "GET /user/config/:user_id/:config_id/load",
  "POST /user/config/:user_id/:config_id",
  "POST /user/config/:user_id/new",
  "DELETE /user/config/:user_id/:config_id",
  "PATCH /user/config/frontend_config/:user_id",
  "GET /api/routes",
  "GET /api/health",
  "WS /ws/query",
  "WS /ws/process_collection",
];

/** Routes a group registered, as `METHOD /path`, from a solo mount. */
export function mountedRoutes(app: { routes: ReadonlyArray<{ method: string; path: string }> }): string[] {
  return [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))].sort();
}

/**
 * Every mounted group's chained return type, intersected.
 *
 * The intersection matters: `typeof app & (A | B)` distributes and Eden then
 * sees only the last member, which silently emptied the typed client. Converting
 * the mapped union back to an intersection keeps every group visible at once.
 */
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

export type MergedRoutes = UnionToIntersection<
  {
    [K in RouteFactoryGroup]: ReturnType<(typeof ROUTE_FACTORIES)[K]>;
  }[RouteFactoryGroup]
>;