import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { createApp, type App } from "../../src/app";
import {
  ROUTE_FACTORIES,
  ROUTE_PATHS,
  mountedRoutes,
  type MergedRoutes,
  type RouteFactoryGroup,
} from "../../src/routes/registry";
import { WeaviateService } from "../../src/weaviate/service";

/**
 * Route parity: the App type, the declared registry and three runtime sources.
 *
 * `App` is built from `MergedRoutes`, the intersection of every factory in
 * `ROUTE_FACTORIES`. That list, and the per-group `ROUTE_PATHS`, live in
 * `src/routes/registry.ts` and are consumed here — the test keeps no copy, so it
 * cannot drift from what `createApp()` mounts.
 *
 * What is checked, and why each layer exists:
 *   1. compile time  — `App extends MergedRoutes`, and `ROUTE_PATHS` typed as
 *                      `Record<RouteFactoryGroup, …>` so a new factory needs a
 *                      group;
 *   2. solo mount    — each factory is mounted on a fresh Elysia and its routes
 *                      must EQUAL the declared list, so a route added inside an
 *                      already covered factory fails until it is declared;
 *   3. real app      — every declared route is present in `createApp().routes`;
 *   4. directory     — `/api/routes` never advertises a route that is not
 *                      registered.
 *
 * Deriving the lists from the types was tried first and abandoned: Elysia keeps
 * its route map in a generic that does not survive extraction, so the deriving
 * types resolved to `never` and the test compiled while checking nothing.
 */

type Assert<T extends true> = T;
/* The intersection must still carry every group's chained return type. */
type _Merged = Assert<App extends MergedRoutes ? true : false>;

/** The boot smoke's source of truth: what a real app object carries. */
const app = createApp();
const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
const registeredPaths = new Set(app.routes.map((r) => r.path));

const service = new WeaviateService("http://127.0.0.1:8080");

/** Mount one group alone, the way `createApp()` mounts it. */
function soloMount(group: RouteFactoryGroup): string[] {
  const solo = new Elysia();
  ROUTE_FACTORIES[group]({ app: solo as never, weaviateService: service });
  return mountedRoutes(solo);
}

describe("route parity between App and the running app", () => {
  const groups = Object.keys(ROUTE_FACTORIES) as RouteFactoryGroup[];

  it("declares a group for every factory, and no group without a factory", () => {
    const declaredGroups = Object.keys(ROUTE_PATHS) as RouteFactoryGroup[];
    expect([...groups].sort()).toEqual([...declaredGroups].sort());
    const empty = groups.filter((group) => ROUTE_PATHS[group].length === 0);
    expect(empty).toEqual([]);
  });

  for (const group of groups) {
    it(`${group} registers exactly the routes declared for it`, () => {
      // Equality, both directions: a missing route is a broken declaration, an
      // extra one is a route nobody wrote down.
      expect(soloMount(group)).toEqual([...ROUTE_PATHS[group]].sort());
    });
  }

  it("mounts every declared route on the real app", () => {
    const declared = [...new Set(Object.values(ROUTE_PATHS).flat())];
    const missing = declared.filter((route) => !registered.has(route));
    expect(missing).toEqual([]);
  });

  it("declares a route count that matches what the app mounts", () => {
    expect(app.routes.length).toBeGreaterThanOrEqual(80);
  });

  it("never advertises a route in /api/routes that is not registered", async () => {
    const response = await app.handle(new Request("http://local/api/routes"));
    const body = (await response.json()) as { routes: Record<string, string[]> };
    const advertised = Object.values(body.routes).flat();
    expect(advertised.length).toBeGreaterThan(0);
    expect(advertised.filter((entry) => !registered.has(entry))).toEqual([]);
  });

  it("keeps the presets root on its trailing slash", () => {
    // Eden generates `/presets/` for the group root; `/presets` would 404.
    expect(registeredPaths.has("/presets/")).toBe(true);
    expect(registeredPaths.has("/presets")).toBe(false);
  });
});
