import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Elysia } from "elysia";
import { createApp, type App } from "../../src/app/app";
import {
  ROUTE_FACTORIES,
  ROUTE_PATHS,
  UNREGISTERED_ROUTES,
  mountedRoutes,
  type RouteFactoryGroup,
} from "../../src/presentation/routes/registry";
import { WeaviateService } from "../../src/infrastructure/weaviate/service";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { at } from "../support/narrow";
import { APP_VERSION } from "../../src/domain/app-version";

/**
 * Route parity: the App type, the declared registry, and the app that boots.
 *
 * `App` is `typeof app & MergedRoutes`; the factories and their declared routes
 * live in `src/routes/registry.ts` and this file keeps no copy of either.
 *
 * What is checked, and why each layer exists:
 *   1. compile time  — one tripwire per group: `Elysia` must NOT extend the
 *                      factory's return type. A factory annotated `: Elysia`
 *                      (the trap already recorded) loses its route literals and
 *                      fails this, which is the only way a type-level check can
 *                      fail for the right reason. `App extends MergedRoutes` was
 *                      deliberately removed: `App` is defined as that
 *                      intersection, so the assertion was a tautology that
 *                      compiled even when the type collapsed;
 *   2. solo mount    — each factory is mounted on a fresh Elysia and its routes
 *                      must EQUAL the declared list (both directions);
 *   3. real app      — every declared route is present in `createApp().routes`,
 *                      and everything registered is either declared or in
 *                      UNREGISTERED_ROUTES — so an undeclared route, inline or
 *                      not, fails the suite;
 *   4. no duplicates — Elysia silently keeps the last handler for a repeated
 *                      method+path and `app.routes` shows one entry, so the
 *                      duplicate has to be found in the source: an inline
 *                      registration of a path a factory already owns fails;
 *   5. directory     — `/api/routes` advertises exactly the set the app mounts:
 *                      nothing that is not served, and nothing served that is
 *                      not listed.
 */

type Assert<T extends true> = T;

/**
 * A factory that keeps its route literals is not assignable *from* bare Elysia;
 * one annotated `: Elysia` is. This is the live tripwire, proven by widening a
 * factory and watching these lines fail.
 */
type _T0 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["collectionsRead"]> ? false : true
>;
type _T1 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["db"]> ? false : true>;
type _T2 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["feedback"]> ? false : true>;
type _T3 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["presets"]> ? false : true>;
type _T4 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["settings"]> ? false : true>;
type _T5 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["theme"]> ? false : true>;
type _T6 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["adminUsers"]> ? false : true>;
type _T7 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["modelCatalog"]> ? false : true
>;
type _T8 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["diagnostics"]> ? false : true
>;
type _T9 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["systemConfig"]> ? false : true
>;
type _W0 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["apiRuntime"]> ? false : true>;
type _W1 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["apiModels"]> ? false : true>;
type _W2 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["apiDeployment"]> ? false : true
>;
type _T11 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilStarters"]> ? false : true
>;
type _U0 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilFollowUps"]> ? false : true
>;
type _U1 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilNer"]> ? false : true>;
type _U2 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilTitle"]> ? false : true>;
type _U3 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilDebug"]> ? false : true>;
type _U4 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["utilMigrate"]> ? false : true
>;
type _T12 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["audit"]> ? false : true>;
type _T13 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["treeConfig"]> ? false : true
>;
type _T14 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["tools"]> ? false : true>;
type _V0 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["importStart"]> ? false : true
>;
type _V1 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["importStatus"]> ? false : true
>;
type _V2 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["importProcess"]> ? false : true
>;
type _V3 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["importSupportedTypes"]> ? false : true
>;
type _T16 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["auth"]> ? false : true>;
type _T17 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["init"]> ? false : true>;
type _T18 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["guestCollections"]> ? false : true
>;
type _UC1 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["configCatalog"]> ? false : true
>;
type _UC2 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["userConfigRead"]> ? false : true
>;
type _UC3 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["userConfigWrite"]> ? false : true
>;
type _T19 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["publicDiagnostics"]> ? false : true
>;
type _T20 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["wsProcessCollection"]> ? false : true
>;
type _T21 = Assert<Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["wsQuery"]> ? false : true>;
type _T22 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["collectionsMetadata"]> ? false : true
>;
type _T23 = Assert<
  Elysia extends ReturnType<(typeof ROUTE_FACTORIES)["collectionsImport"]> ? false : true
>;

/**
 * The other half of the tripwires: `App` is what Eden's `treaty` reads, so a
 * group whose literals survived the factory but not `MergedRoutes` is invisible
 * to the client while the server still answers it. `auth` is the one this caught:
 * it used to be mounted outside the registry, so annotating the composed value
 * back to the decorated app dropped `/auth/*` from the type.
 */
type AppRouteRoots = keyof App["~Routes"];
type _Root = Assert<"auth" extends AppRouteRoots ? true : false>;
type _RootWs = Assert<"ws" extends AppRouteRoots ? true : false>;

/**
 * The control plane, path by path, against the type Eden reads.
 *
 * `~Routes` is a tree keyed by path segment and then by method, so each line
 * below is a real membership test: if a route stops being chained in its module,
 * or a module's literals stop reaching `MergedRoutes`, the key disappears and
 * this stops compiling. It is not a tautology — the list is written by hand
 * while `App` is derived from the factories — and it covers the twelve entries
 * the split had to preserve across three new groups (ten `/api/custom` paths,
 * `stack-mode` counted once per verb, and `default_config` beside them).
 */
type ControlPlanePaths =
  | "agent-health"
  | "apply-model-config"
  | "delete"
  | "mode-status"
  | "model-catalog"
  | "model-status"
  | "plan-stack"
  | "stack-mode"
  | "swap-slot-model"
  | "toggle-mode";
type ControlPlaneCustom = keyof App["~Routes"]["api"]["custom"];
type _ControlPlane = Assert<ControlPlanePaths extends ControlPlaneCustom ? true : false>;

/** The one path whose two verbs are both part of the twelve. */
type StackModeVerbs = keyof App["~Routes"]["api"]["custom"]["stack-mode"];
type _StackModeGet = Assert<"get" extends StackModeVerbs ? true : false>;
type _StackModePost = Assert<"post" extends StackModeVerbs ? true : false>;

/** The path parameter survives the split as a segment, not as part of the name. */
type DeleteSegments = keyof App["~Routes"]["api"]["custom"]["delete"];
type _DeleteParam = Assert<":collection_name" extends DeleteSegments ? true : false>;

type DefaultConfigVerbs = keyof App["~Routes"]["api"]["default_config"];
type _DefaultConfigPost = Assert<"post" extends DefaultConfigVerbs ? true : false>;

/**
 * The user-config split's four groups, path by path against the type Eden
 * reads. The route literals have to survive each factory's chain AND reach
 * the intersection: `~Routes` is a tree keyed by segment then verb, so
 * asserting a nested key here fails when a group's chained return type
 * loses one handler. Not a tautology — the shape is written by hand here,
 * the type is derived from `ROUTE_FACTORIES`.
 */
type GuestCollectionsVerbs = keyof App["~Routes"]["guest"]["collections"];
type _GuestCollectionsGet = Assert<"get" extends GuestCollectionsVerbs ? true : false>;

type ConfigCatalogVerbs = keyof App["~Routes"]["user"]["config"]["models"];
type _ConfigCatalogGet = Assert<"get" extends ConfigCatalogVerbs ? true : false>;

/**
 * Both verbs of the `:config_id` path come from different groups now —
 * the two GETs from `userConfigRead`, the POST and DELETE from
 * `userConfigWrite` — so a single arm going missing shrinks this key
 * type and the assert fires.
 */
type ConfigIdVerbs = keyof App["~Routes"]["user"]["config"][":user_id"][":config_id"];
type _ConfigIdGet = Assert<"get" extends ConfigIdVerbs ? true : false>;
type _ConfigIdPost = Assert<"post" extends ConfigIdVerbs ? true : false>;
type _ConfigIdDelete = Assert<"delete" extends ConfigIdVerbs ? true : false>;

/**
 * The two remaining read-side shapes: `/list` on the user branch and the
 * `/load` alias under `:config_id`. Both are `get` only; a verb that
 * leaks onto either would fail the equality in solo-mount, and losing
 * the segment here fails the shape test.
 */
type ConfigListVerbs = keyof App["~Routes"]["user"]["config"][":user_id"]["list"];
type _ConfigListGet = Assert<"get" extends ConfigListVerbs ? true : false>;
type ConfigLoadVerbs = keyof App["~Routes"]["user"]["config"][":user_id"][":config_id"]["load"];
type _ConfigLoadGet = Assert<"get" extends ConfigLoadVerbs ? true : false>;

/** The `/new` POST and the frontend-config PATCH keep their own segments. */
type ConfigNewVerbs = keyof App["~Routes"]["user"]["config"][":user_id"]["new"];
type _ConfigNewPost = Assert<"post" extends ConfigNewVerbs ? true : false>;
type FrontendConfigVerbs = keyof App["~Routes"]["user"]["config"]["frontend_config"][":user_id"];
type _FrontendConfigPatch = Assert<"patch" extends FrontendConfigVerbs ? true : false>;

/** The boot smoke's source of truth: what a real app object carries. */
const app = createApp();
const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
const registeredPaths = new Set(app.routes.map((r) => r.path));

const service = new WeaviateService("http://127.0.0.1:8080");
const runtime = new RuntimeState();

/**
 * Route paths registered directly in `src/app.ts` (the chain before the
 * factories are mounted). Read from source because the runtime view is already
 * de-duplicated by Elysia.
 */
function inlineRoutePaths(): Set<string> {
  // The composition root reads the inline handlers out of its own source, so the
  // path here has to follow the file (it lives in app/ now, not src/).
  const source = readFileSync(join(import.meta.dir, "../../src/app/app.ts"), "utf8");
  const paths = new Set<string>();
  for (const match of source.matchAll(/\.(?:get|post|put|patch|delete)\(\s*"(\/[^"]*)"/g)) {
    paths.add(at(match, 1, "captured route path"));
  }
  return paths;
}

/** Mount one group alone, the way `createApp()` mounts it. */
function soloMount(group: RouteFactoryGroup): string[] {
  const solo = new Elysia();
  ROUTE_FACTORIES[group]({ app: solo as never, weaviateService: service, runtime });
  return mountedRoutes(solo);
}

/** What `GET /api/routes` answers, as the tests read it. */
interface RoutesDirectory {
  version: string;
  count: number;
  routes: Record<string, string[]>;
  unregistered: string[];
}

async function routesDirectory(): Promise<RoutesDirectory> {
  const response = await app.handle(new Request("http://local/api/routes"));
  return (await response.json()) as RoutesDirectory;
}

/** The manifest, read independently of the module under test. */
function manifestVersion(): string {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dir, "../../package.json"), "utf8"),
  ) as {
    version: string;
  };
  return manifest.version;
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

  it("accounts for every registered route: declared, or explicitly unregistered", () => {
    // The other direction of the check above. A route nobody declared used to be
    // invisible here; now it must be in UNREGISTERED_ROUTES, which is a reviewed
    // list, so a new inline handler or a second auth route fails.
    const declared = new Set(Object.values(ROUTE_PATHS).flat());
    const accounted = new Set([...declared, ...UNREGISTERED_ROUTES]);
    const unexplained = [...registered].filter((route) => !accounted.has(route)).sort();
    expect(unexplained).toEqual([]);
    const stale = UNREGISTERED_ROUTES.filter((route) => !registered.has(route)).sort();
    expect(stale).toEqual([]);
  });

  it("never registers the same method+path twice", () => {
    // Elysia keeps the LAST handler for a repeated path and shows one entry in
    // `routes`, so a duplicate is invisible at runtime — it has to be read out
    // of the source. An inline handler for a path a factory already owns is the
    // shape that bit us: /collections/:user_id/list and the four /db/* routes
    // were registered in app.ts as well, and which handler won depended on
    // mount order.
    const inlinePaths = inlineRoutePaths();
    const factoryPaths = new Set(
      (Object.keys(ROUTE_FACTORIES) as RouteFactoryGroup[]).flatMap((group) =>
        soloMount(group).map((route) => route.replace(/^[A-Z]+ /, "")),
      ),
    );
    const overlapping = [...inlinePaths].filter((path) => factoryPaths.has(path)).sort();
    expect(overlapping).toEqual([]);
  });

  it("registers exactly the declared routes plus the enumerated extras", () => {
    // A floor (`>= 80`) passed while the endpoint advertised a third of the app.
    // This is the partition itself: declared groups plus the reviewed extras, and
    // nothing else — the same arithmetic the endpoint now reports.
    const declared = new Set(Object.values(ROUTE_PATHS).flat());
    expect(registered.size).toBe(declared.size + UNREGISTERED_ROUTES.length);
  });

  it("advertises exactly the routes it serves, with no phantom and no omission", async () => {
    // The listing used to be hand-maintained beside the registry: about forty of
    // the ~115 served paths, with whole groups missing, and no test compared the
    // two directions in earnest. The census is derived from ROUTE_PATHS now, and
    // this assertion is what keeps it equal to the running app.
    const body = await routesDirectory();
    const advertised = new Set(Object.values(body.routes).flat());
    const served = new Set([...registered].filter((route) => !route.startsWith("OPTIONS ")));

    // No phantom: everything advertised is served.
    expect([...advertised].filter((route) => !registered.has(route)).sort()).toEqual([]);
    // No undercount: everything served is advertised.
    expect([...served].filter((route) => !advertised.has(route)).sort()).toEqual([]);
    // The reported total is the number of entries, not a second estimate.
    expect(body.count).toBe(advertised.size);
    expect(body.unregistered).toEqual([...UNREGISTERED_ROUTES].sort());
  });

  it("reports the version the manifest declares", async () => {
    // `APP_VERSION` is package.json's version, so this fails the moment a route
    // starts answering a literal again — the payload said "1.0.0" through five
    // minor releases because nothing compared it to anything.
    const body = await routesDirectory();
    expect(body.version).toBe(APP_VERSION);
    expect(body.version).toBe(manifestVersion());
  });

  it("keeps the presets root on its trailing slash", () => {
    // Eden generates `/presets/` for the group root; `/presets` would 404.
    expect(registeredPaths.has("/presets/")).toBe(true);
    expect(registeredPaths.has("/presets")).toBe(false);
  });
});
