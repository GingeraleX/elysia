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