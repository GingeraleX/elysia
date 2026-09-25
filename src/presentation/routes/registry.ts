import type { DecoratedApp, CreateAppDeps } from "../../app/base";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import type { RuntimeState } from "../../infrastructure/inference/runtime/runtime-state";
import { createAuthRoutes } from "./auth";
import { createInitRoutes } from "./init";
import { createGuestCollectionsRoutes } from "./user-config/guest-collections";
import { createConfigCatalogRoutes } from "./user-config/config-catalog";
import { createUserConfigReadRoutes } from "./user-config/read";
import { createUserConfigWriteRoutes } from "./user-config/write";
import { createPublicDiagnosticRoutes, type RouteCensus } from "./public-diagnostics";
import { createQuerySocketRoutes } from "../ws/query-handler";
import { createProcessCollectionSocketRoutes } from "../ws/process-collection/lifecycle";
import createCollectionsReadRoutes from "./collections-read";
import createCollectionsMetadataRoutes from "./collections-metadata";
import createCollectionsImportRoutes from "./collections-import";
import createDbRoutes from "./db";
import createFeedbackRoutes from "./feedback";
import createPresetRoutes from "./presets";
import { createSettingsRoutes } from "./settings";
import { createErpRoutes } from "./erp";
import { createErpApprovalRoutes } from "./erp-approvals";
import { createErpApprovalService } from "../../application/erp/erp-approval-service";
import { createThemeRoutes } from "./theme";
import { createAdminUsersRoutes } from "./admin-users";
import { createCollectionAccessRoutes } from "./collection-access";
import { createTenantMemberRoutes } from "./tenant-members";
import { createModelCatalogRoutes } from "./model-catalog";
import { createDiagnosticsRoutes } from "./diagnostics";
import createSystemConfigRoutes from "./system-config";
import { createApiRuntimeRoutes } from "./api/runtime-control";
import { createApiModelRoutes } from "./api/model-library";
import { createApiDeploymentRoutes } from "./api/deployment";
import createUtilStarterRoutes from "./util/starters";
import createUtilFollowUpRoutes from "./util/follow-ups";
import createUtilNerRoutes from "./util/ner";
import createUtilTitleRoutes from "./util/title";
import createUtilDebugRoutes from "./util/debug";
import { createUtilMigrateRoutes } from "./util/migrate";
import { loggingMigrationAudit, weaviateClassRebuilder } from "./util/migrate-wiring";
import createAuditRoutes from "./audit";
import createTreeConfigRoutes from "./tree-config";
import createImportStartRoutes from "./imports/start";
import createImportStatusRoutes from "./imports/status";
import createImportProcessRoutes from "./imports/process";
import createImportSupportedTypesRoutes from "./imports/supported-types";
import createToolsRoutes from "./tools";
import { scopeDepsFor } from "../../application/tenancy/caller-scope";
import { chatTurnRunner } from "../../application/feedback/turn-runner";
import { productionRuntimeControl, type RuntimeControlPort } from "./api/runtime-control-port";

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
  app: DecoratedApp;
  weaviateService: WeaviateService;
  /**
   * Processing mode, stack mode and the per-slot GGUFs. Owned by `createApp()`,
   * not by a module: the routes that change it and the sockets that read it
   * share one instance instead of importing a `let` from a route module.
   */
  runtime: RuntimeState;
  /** Turn knobs the query socket inherits; unset in production. */
  chatTurn?: CreateAppDeps["chatTurn"];
  /**
   * The inference runtime's effects (restart the stack, swap a slot, probe SSH,
   * read the ingestion lock). Unset in production, where the registry binds
   * {@link productionRuntimeControl}; a test supplies a recording double instead
   * of replacing the supervisor module.
   */
  runtimeControl?: RuntimeControlPort;
}

export const ROUTE_FACTORIES = {
  auth: (c: RouteFactoryContext) => createAuthRoutes(c.app, c.weaviateService),
  init: (c: RouteFactoryContext) => createInitRoutes(c.app, c.weaviateService),
  guestCollections: (c: RouteFactoryContext) =>
    createGuestCollectionsRoutes(c.app, c.weaviateService),
  configCatalog: (c: RouteFactoryContext) => createConfigCatalogRoutes(c.app),
  userConfigRead: (c: RouteFactoryContext) =>
    createUserConfigReadRoutes(c.app, c.weaviateService, c.runtime),
  userConfigWrite: (c: RouteFactoryContext) =>
    createUserConfigWriteRoutes(c.app, c.weaviateService, c.runtime),
  publicDiagnostics: (c: RouteFactoryContext) =>
    createPublicDiagnosticRoutes(c.app, c.weaviateService, buildRouteCensus()),
  wsProcessCollection: (c: RouteFactoryContext) =>
    createProcessCollectionSocketRoutes(c.app, c.weaviateService, c.runtime),
  wsQuery: (c: RouteFactoryContext) =>
    createQuerySocketRoutes(c.app, c.weaviateService, c.runtime, {
      chatTurn: { ...c.chatTurn, erpApproval: createErpApprovalService(c.weaviateService) },
    }),
  settings: (c: RouteFactoryContext) => createSettingsRoutes(c.app, c.weaviateService),
  erp: (c: RouteFactoryContext) =>
    createErpRoutes(c.app, {
      config: c.weaviateService,
      scope: scopeDepsFor(c.weaviateService),
    }),
  erpApprovals: (c: RouteFactoryContext) =>
    createErpApprovalRoutes(c.app, {
      approvals: createErpApprovalService(c.weaviateService),
      scope: scopeDepsFor(c.weaviateService),
    }),
  adminUsers: (c: RouteFactoryContext) => createAdminUsersRoutes(c.app),
  collectionAccess: (c: RouteFactoryContext) =>
    createCollectionAccessRoutes(c.app, c.weaviateService),
  tenantMembers: (c: RouteFactoryContext) => createTenantMemberRoutes(c.app, c.weaviateService),
  modelCatalog: (c: RouteFactoryContext) => createModelCatalogRoutes(c.app),
  theme: (c: RouteFactoryContext) => createThemeRoutes(c.app, c.weaviateService),
  systemConfig: (c: RouteFactoryContext) => createSystemConfigRoutes(c.app, c.weaviateService),
  collectionsRead: (c: RouteFactoryContext) =>
    createCollectionsReadRoutes(c.app, c.weaviateService),
  collectionsMetadata: (c: RouteFactoryContext) =>
    createCollectionsMetadataRoutes(c.app, c.weaviateService),
  collectionsImport: (c: RouteFactoryContext) =>
    createCollectionsImportRoutes(c.app, c.weaviateService),
  importStart: (c: RouteFactoryContext) => createImportStartRoutes(c.app, c.weaviateService),
  importStatus: (c: RouteFactoryContext) => createImportStatusRoutes(c.app),
  importProcess: (c: RouteFactoryContext) => createImportProcessRoutes(c.app, c.weaviateService),
  importSupportedTypes: (c: RouteFactoryContext) => createImportSupportedTypesRoutes(c.app),
  feedback: (c: RouteFactoryContext) =>
    createFeedbackRoutes(c.app, c.weaviateService, {
      // The re-run drives a real turn: the same pipeline the socket drives, so
      // the second answer is made the way the first one was.
      runTurn: chatTurnRunner({
        weaviateService: c.weaviateService,
        erpApproval: createErpApprovalService(c.weaviateService),
      }),
    }),
  utilStarters: (c: RouteFactoryContext) => createUtilStarterRoutes(c.app, c.weaviateService),
  utilFollowUps: (c: RouteFactoryContext) => createUtilFollowUpRoutes(c.app, c.weaviateService),
  utilNer: (c: RouteFactoryContext) => createUtilNerRoutes(c.app),
  utilTitle: (c: RouteFactoryContext) => createUtilTitleRoutes(c.app, c.weaviateService),
  utilDebug: (c: RouteFactoryContext) => createUtilDebugRoutes(c.app),
  utilMigrate: (c: RouteFactoryContext) => {
    // The ingestion lock is read per request through the control port, never
    // captured at wiring time — the flag is a live binding the socket flips.
    const control = c.runtimeControl ?? productionRuntimeControl();
    return createUtilMigrateRoutes(c.app, {
      scope: scopeDepsFor(c.weaviateService),
      collections: c.weaviateService,
      rebuilder: weaviateClassRebuilder(() => c.weaviateService.v3Client()),
      ingestionActive: () => control.ingestionActive(),
      audit: loggingMigrationAudit(),
    });
  },
  tools: (c: RouteFactoryContext) => createToolsRoutes(c.app),
  diagnostics: (c: RouteFactoryContext) => createDiagnosticsRoutes(c.app, c.weaviateService),
  apiRuntime: (c: RouteFactoryContext) =>
    createApiRuntimeRoutes(
      c.app,
      c.runtime,
      c.runtimeControl ?? productionRuntimeControl(),
      c.weaviateService,
      scopeDepsFor(c.weaviateService),
    ),
  apiModels: (c: RouteFactoryContext) =>
    createApiModelRoutes(c.app, c.runtime, c.runtimeControl ?? productionRuntimeControl()),
  apiDeployment: (c: RouteFactoryContext) =>
    createApiDeploymentRoutes(c.app, c.weaviateService, c.runtime),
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
  auth: [
    "GET /auth/session",
    "POST /auth/login",
    "POST /auth/register",
    "POST /auth/guest-session",
  ],
  init: ["POST /init/tree/:user_id/:conversation_id", "POST /init/user/:user_id"],
  guestCollections: ["GET /guest/collections"],
  configCatalog: ["GET /user/config/models"],
  userConfigRead: [
    "GET /user/config/:user_id",
    "GET /user/config/:user_id/:config_id",
    "GET /user/config/:user_id/:config_id/load",
    "GET /user/config/:user_id/list",
    "POST /user/config/:user_id/:config_id/load",
  ],
  userConfigWrite: [
    "DELETE /user/config/:user_id/:config_id",
    "PATCH /user/config/frontend_config/:user_id",
    "POST /user/config/:user_id/:config_id",
    "POST /user/config/:user_id/new",
  ],
  publicDiagnostics: ["GET /api/health", "GET /api/routes"],
  wsProcessCollection: ["WS /ws/process_collection"],
  wsQuery: ["WS /ws/query"],
  settings: [
    "GET /settings/admin/:tenantId",
    "GET /settings/owner",
    "GET /settings/user/:userId",
    "PATCH /settings/admin/:tenantId",
    "PATCH /settings/owner",
    "PATCH /settings/user/:userId",
  ],
  erp: ["GET /settings/owner/erp", "PATCH /settings/owner/erp", "POST /settings/owner/erp/test"],
  erpApprovals: [
    "GET /erp/writes",
    "POST /erp/writes/:id/approve",
    "POST /erp/writes/:id/cancel",
    "POST /erp/writes/:id/undo",
  ],
  adminUsers: [
    "GET /admin/users",
    "PATCH /admin/users/:user_id/role",
    "PATCH /admin/users/:user_id/status",
  ],
  collectionAccess: [
    "GET /admin/tenant/users",
    "GET /admin/collections/access",
    "PUT /admin/collections/:name/access",
  ],
  tenantMembers: [
    "POST /admin/tenant/invites",
    "GET /admin/tenant/invites",
    "DELETE /admin/tenant/invites/:invite_id",
    "PATCH /admin/tenant/users/:user_id/status",
    "DELETE /admin/tenant/users/:user_id",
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
  collectionsRead: [
    "GET /api/collections/:user_id",
    "GET /collections/:user_id/get_object/:collection_name/:uuid",
    "GET /collections/:user_id/list",
    "GET /collections/mapping_types",
    "POST /collections/:user_id/view/:collection_name",
  ],
  collectionsMetadata: [
    "DELETE /api/files/records",
    "DELETE /collections/:user_id/metadata/:collection_name",
    "DELETE /collections/:user_id/metadata/delete/all",
    "GET /api/files/download",
    "GET /api/files/records",
    "GET /collections/:user_id/metadata/:collection_name",
    "PATCH /collections/:user_id/metadata/:collection_name",
  ],
  collectionsImport: [
    "POST /api/import/analyze",
    "POST /api/import/confirm",
    "POST /api/import/discard",
    "POST /api/import/upload",
  ],
  importStart: ["POST /api/import/start"],
  importStatus: ["GET /api/import/status/:importId"],
  importProcess: ["POST /collections/:user_id/:collectionName/process"],
  importSupportedTypes: ["GET /api/import/supported-types"],
  feedback: [
    "GET /admin/feedback/summary",
    "GET /feedback/list",
    "GET /feedback/metadata/:user_id",
    "POST /feedback/add",
    "POST /feedback/remove",
    "POST /feedback/rerun",
  ],
  utilStarters: ["POST /util/starters"],
  utilFollowUps: ["POST /util/follow_up_suggestions"],
  utilNer: ["POST /util/ner"],
  utilTitle: ["POST /util/title"],
  utilDebug: ["POST /util/debug"],
  utilMigrate: ["POST /util/migrate/:user_id"],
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
  apiRuntime: [
    "GET /api/custom/agent-health",
    "GET /api/custom/mode-status",
    "GET /api/custom/stack-mode",
    "POST /api/custom/stack-mode",
    "POST /api/custom/toggle-mode",
  ],
  apiModels: [
    "GET /api/custom/model-catalog",
    "GET /api/custom/model-status",
    "POST /api/custom/apply-model-config",
    "POST /api/custom/plan-stack",
    "POST /api/custom/swap-slot-model",
  ],
  apiDeployment: ["DELETE /api/custom/delete/:collection_name", "POST /api/default_config"],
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
  audit: ["GET /audit/raw/:query_id"],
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
 * new inline handler fails the suite until it is written down and reviewed here.
 *
 *   - the CORS preflights contributed by `cors()`
 */
export const UNREGISTERED_ROUTES: readonly string[] = ["OPTIONS /", "OPTIONS /*"];

/** Routes a group registered, as `METHOD /path`, from a solo mount. */
export function mountedRoutes(app: {
  routes: ReadonlyArray<{ method: string; path: string }>;
}): string[] {
  return [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))].sort();
}

/**
 * The advertised census of `GET /api/routes`, built from the declaration.
 *
 * Three consumers now share one list instead of two that disagreed: this
 * function answers the endpoint, {@link mountedRoutes} answers the parity suite's
 * per-group equality, and `createApp()` refuses to boot when a declared route did
 * not mount. The endpoint's payload used to be a separate hand-written subset —
 * about forty of the ~115 served paths, missing whole groups — so the one place
 * an operator looks to see what exists was the least accurate description in the
 * repository.
 *
 * `unregistered` is carried through rather than merged in, because those routes
 * (the CORS preflights) are real but owned by no factory; folding them into a
 * group would hide that.
 */
export function buildRouteCensus(): RouteCensus {
  const groups = (Object.keys(ROUTE_PATHS) as RouteFactoryGroup[]).map((group) => ({
    group,
    routes: [...ROUTE_PATHS[group]].sort(),
  }));

  return {
    groups,
    unregistered: [...UNREGISTERED_ROUTES].sort(),
    count: groups.reduce((total, entry) => total + entry.routes.length, 0),
  };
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
