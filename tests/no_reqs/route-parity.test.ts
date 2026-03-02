import { describe, expect, it } from "bun:test";
import { createApp, type App } from "../../src/app";
import { ROUTE_FACTORIES, type MergedRoutes, type RouteFactoryGroup } from "../../src/routes/registry";

/**
 * Route parity: the App type versus the app that actually boots.
 *
 * `App` is built from `MergedRoutes`, the union of the factories in
 * `ROUTE_FACTORIES` — a list with two consumers, because this test would drift
 * the moment it kept its own. A factory added to the registry without a curated
 * group here fails in two ways:
 *   - compile time: GROUPS is typed `Record<RouteFactoryGroup, Route[]>`, so a
 *     missing key is a type error;
 *   - run time: the last test in the file iterates the registry and reports any
 *     group with no routes.
 *
 * The runtime half is the one that catches a factory which stops registering:
 * the type shrinks with the code (proven by reintroducing the historical early
 * `return` — typecheck still passed), while the curated list does not.
 *
 * The paths are written out per group on purpose. Deriving them from the same
 * types would make the test agree with the bug.
 */

type Assert<T extends true> = T;
/* The intersection must still carry every group's chained return type. */
type _Merged = Assert<App extends MergedRoutes ? true : false>;

type Route = [method: string, path: string];

const GROUPS: Record<RouteFactoryGroup, Route[]> = {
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
  treeConfig: [
    ["GET", "/tree/config/:user_id/:conversation_id"],
    ["POST", "/tree/config/:user_id/:conversation_id"],
    ["POST", "/tree/config/:user_id/:conversation_id/new"],
    ["POST", "/tree/config/:user_id/:conversation_id/:config_id/load"],
  ],
  tools: [
    ["GET", "/tools/available"],
    ["POST", "/tools/:user_id/add"],
    ["POST", "/tools/:user_id/add_branch"],
    ["POST", "/tools/:user_id/remove"],
    ["POST", "/tools/:user_id/remove_branch"],
  ],
  dataImport: [
    ["POST", "/api/import/start"],
    ["POST", "/api/import/upload"],
    ["POST", "/api/import/analyze"],
    ["POST", "/api/import/confirm"],
    ["POST", "/api/import/discard"],
    ["GET", "/api/import/status/:importId"],
    ["GET", "/api/import/supported-types"],
    ["GET", "/api/files/records"],
    ["DELETE", "/api/files/records"],
    ["GET", "/api/files/download"],
  ],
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

  it("has a curated group for every factory in the registry", () => {
    // The type already forbids a missing key; this is the readable failure, and
    // it also catches a group emptied by someone "fixing" the type with a cast.
    const registeredGroups = Object.keys(ROUTE_FACTORIES).sort();
    const curatedGroups = Object.keys(GROUPS).sort();
    expect(curatedGroups).toEqual(registeredGroups);
    const empty = Object.entries(GROUPS)
      .filter(([, routes]) => routes.length === 0)
      .map(([group]) => group);
    expect(empty).toEqual([]);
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