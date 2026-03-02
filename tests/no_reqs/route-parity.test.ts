import { describe, expect, it } from "bun:test";
import { createApp, type App } from "../../src/app";
import type createCollectionRoutes from "../../src/routes/collections";
import type createDbRoutes from "../../src/routes/db";
import type createFeedbackRoutes from "../../src/routes/feedback";
import type createPresetRoutes from "../../src/routes/presets";
import type { createSettingsRoutes } from "../../src/routes/settings";
import type { createThemeRoutes } from "../../src/routes/theme";
import type { createAdminUsersRoutes } from "../../src/routes/admin-users";
import type { createModelCatalogRoutes } from "../../src/routes/model-catalog";
import type { createDiagnosticsRoutes } from "../../src/routes/diagnostics";
import type createSystemConfigRoutes from "../../src/routes/system-config";
import type { createApiRoutes } from "../../src/routes/api";
import type createUtilRoutes from "../../src/routes/util";
import type createAuditRoutes from "../../src/routes/audit";

/**
 * Route parity: the App type versus the app that actually boots.
 *
 * Eden types the frontend from `App`, and `App` is an intersection of the route
 * factories' chained return types. That intersection is unconditional — it does
 * not know whether a factory still registers anything. A factory that stops
 * mutating the shared instance (the early `return app` in collections.ts was
 * exactly this) would leave Eden claiming routes that answer 404 at runtime.
 *
 * Two halves close that gap:
 *   - compile time: every merged factory's return type must still be part of
 *     `App`, so dropping a group from the intersection is a build error;
 *   - run time: every path the type claims for those groups must be in
 *     `createApp().routes`, so a factory that stopped registering fails here.
 *
 * The paths are written out per group on purpose. Deriving them from the same
 * type would make the test agree with the bug.
 */

type Assert<T extends true> = T;
/* App is the intersection; if a group is dropped from it, these stop holding. */
type _Collections = Assert<App extends ReturnType<typeof createCollectionRoutes> ? true : false>;
type _Db = Assert<App extends ReturnType<typeof createDbRoutes> ? true : false>;
type _Feedback = Assert<App extends ReturnType<typeof createFeedbackRoutes> ? true : false>;
type _Presets = Assert<App extends ReturnType<typeof createPresetRoutes> ? true : false>;
type _Settings = Assert<App extends ReturnType<typeof createSettingsRoutes> ? true : false>;
type _Theme = Assert<App extends ReturnType<typeof createThemeRoutes> ? true : false>;
type _AdminUsers = Assert<App extends ReturnType<typeof createAdminUsersRoutes> ? true : false>;
type _ModelCatalog = Assert<App extends ReturnType<typeof createModelCatalogRoutes> ? true : false>;
type _Diagnostics = Assert<App extends ReturnType<typeof createDiagnosticsRoutes> ? true : false>;
type _SystemConfig = Assert<App extends ReturnType<typeof createSystemConfigRoutes> ? true : false>;
type _Api = Assert<App extends ReturnType<typeof createApiRoutes> ? true : false>;
type _Util = Assert<App extends ReturnType<typeof createUtilRoutes> ? true : false>;
type _Audit = Assert<App extends ReturnType<typeof createAuditRoutes> ? true : false>;

type Route = [method: string, path: string];

const GROUPS: Record<string, Route[]> = {
  collections: [
    ["GET", "/collections/:user_id/list"],
    ["POST", "/collections/:user_id/view/:collection_name"],
    ["GET", "/collections/mapping_types"],
    ["GET", "/collections/:user_id/get_object/:collection_name/:uuid"],
    ["GET", "/collections/:user_id/metadata/:collection_name"],
    ["DELETE", "/collections/:user_id/metadata/:collection_name"],
  ],
  db: [
    ["GET", "/db/:user_id/saved_trees"],
    ["GET", "/db/:user_id/load_tree/:conversation_id"],
    ["POST", "/db/:user_id/save_tree/:conversation_id"],
    ["DELETE", "/db/:user_id/delete_tree/:conversation_id"],
  ],
  feedback: [
    ["POST", "/feedback/add"],
    ["POST", "/feedback/remove"],
    ["GET", "/feedback/list"],
    ["GET", "/feedback/metadata/:user_id"],
  ],
  presets: [
    ["GET", "/presets/"],
    ["GET", "/presets/:id"],
    ["GET", "/presets/tools"],
    ["POST", "/presets/:id/default"],
  ],
  settings: [
    ["GET", "/settings/user/:userId"],
    ["GET", "/settings/admin/:tenantId"],
    ["GET", "/settings/owner"],
    ["PATCH", "/settings/user/:userId"],
  ],
  theme: [
    ["GET", "/settings/theme"],
    ["GET", "/settings/theme/active"],
    ["PUT", "/settings/theme/:id"],
  ],
  adminUsers: [
    ["GET", "/admin/users"],
    ["PATCH", "/admin/users/:user_id/role"],
    ["PATCH", "/admin/users/:user_id/status"],
  ],
  modelCatalog: [
    ["GET", "/api/custom/model-library"],
    ["POST", "/api/custom/model-library/:key/download"],
    ["DELETE", "/api/custom/model-library/:key"],
  ],
  diagnostics: [
    ["GET", "/admin/conversations/audit"],
    ["POST", "/admin/conversations/repair"],
    ["POST", "/admin/conversations/wipe"],
  ],
  systemConfig: [
    ["GET", "/system/config"],
    ["GET", "/system/config/:section"],
    ["GET", "/system/health"],
    ["GET", "/system/config/schema"],
  ],
  api: [
    ["GET", "/api/custom/mode-status"],
    ["POST", "/api/custom/toggle-mode"],
    ["GET", "/api/custom/stack-mode"],
    ["POST", "/api/custom/stack-mode"],
    ["POST", "/api/custom/apply-model-config"],
    ["DELETE", "/api/custom/delete/:collection_name"],
    ["POST", "/api/default_config"],
  ],
  util: [
    ["POST", "/util/starters"],
    ["POST", "/util/follow_up_suggestions"],
  ],
  audit: [["GET", "/audit/raw/:query_id"]],
};

/** The boot smoke's source of truth: what a real app object carries. */
const app = createApp();
const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
const registeredPaths = new Set(app.routes.map((r) => r.path));

describe("route parity between App and the running app", () => {
  for (const [group, routes] of Object.entries(GROUPS)) {
    it(`${group} registers every route the App type claims`, () => {
      const missing = routes
        .map(([method, path]) => `${method} ${path}`)
        .filter((key) => !registered.has(key));
      expect(missing).toEqual([]);
    });
  }

  it("registers each claimed path under at least one method", () => {
    // A path can lose a method while keeping the route; this catches the path
    // disappearing entirely even if a group's method list changes.
    const claimed = Object.values(GROUPS).flat().map(([, path]) => path);
    const absent = [...new Set(claimed)].filter((path) => !registeredPaths.has(path));
    expect(absent).toEqual([]);
  });

  it("keeps every group's handle on the app", () => {
    // The factories are called for their in-place mutation. If one stopped
    // mutating and returned a detached instance instead, its group would vanish
    // from `routes` while `App` still claimed it — the reason this file exists.
    const perGroup = Object.entries(GROUPS).map(([group, routes]) => {
      const found = routes.filter(([method, path]) => registered.has(`${method} ${path}`)).length;
      return { group, found, expected: routes.length };
    });
    expect(perGroup.filter((g) => g.found !== g.expected)).toEqual([]);
  });

  it("registers a route count in the expected order of magnitude", () => {
    // A floor, not an equality: adding routes is normal, silently losing a
    // whole factory is not.
    expect(app.routes.length).toBeGreaterThanOrEqual(80);
  });

  it("never advertises a route in /api/routes that is not registered", async () => {
    // The directory endpoint is a hand-maintained subset, not a derived list, so
    // it can rot in the other direction: an entry for a route that no longer
    // exists. This drives the real handler offline instead of trusting the file.
    const response = await app.handle(new Request("http://local/api/routes"));
    const body = (await response.json()) as { routes: Record<string, string[]> };
    const advertised = Object.values(body.routes).flat();
    expect(advertised.length).toBeGreaterThan(0);
    expect(advertised.filter((entry) => !registered.has(entry))).toEqual([]);
  });

  it("has no route that splits params into a different shape than documented", () => {
    // `/presets/` (trailing slash) is intentional — the group's root — and a
    // path that drifts to `/presets` would break Eden's generated client.
    expect(registeredPaths.has("/presets/")).toBe(true);
    expect(registeredPaths.has("/presets")).toBe(false);
  });
});