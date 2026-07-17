/**
 * nginx-proxy-routes.test.ts — every backend route group has to be reachable
 * through the deployment's entry point.
 *
 * The production topology is nginx → frontend / backend. A path whose prefix
 * nginx does not know is handed to Next.js, which answers 404 for an API call:
 * the route exists, the deployment cannot reach it, and every local test still
 * passes — locally the browser talks to the backend directly, so the missing
 * prefix is invisible until the app is deployed.
 *
 * That is how `/audit` (the raw-audit panel), `/presets` and `/public` were
 * lost. The backend served them, the proxy's allow-list did not mention them,
 * and the symptom was indistinguishable from "the feature is switched off" —
 * the panel said the audit was unavailable while the request had never
 * reached the backend at all.
 *
 * The prefixes come from the route registry — the same declaration the app is
 * built from — so a new route group fails this suite until the proxy is told
 * about it. The allow-list is read out of every nginx config the checkout
 * carries, because the same list was maintained by hand in more than one of
 * them and they had already drifted apart.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTE_PATHS } from "../../src/presentation/routes/registry";
import { at } from "../support/narrow";

/**
 * The monorepo root — `backend/tests/no-reqs` three levels up.
 *
 * The backend is also usable on its own, where no nginx config exists; the
 * suite then has nothing to compare and says so instead of passing quietly.
 */
const MONOREPO_ROOT = join(import.meta.dir, "../../..");

/**
 * The nginx configs a deployment can use, in the order they are assembled.
 *
 * `deploy/` is the generated LAN bundle — `docker/` copied next to
 * `local-ai/` — so it is only present in a working checkout, never in CI.
 */
const NGINX_CONFIGS = ["docker/nginx.conf", "docker/nginx.vps.conf", "deploy/nginx.conf"] as const;

/**
 * The prefixes nginx forwards to the backend.
 *
 * The backend block is the only `location ~` that carries a regex, so it is
 * the only one that can match a group of prefixes; the `/ws/`, `/static/` and
 * `/` blocks are literal paths.
 */
export function proxiedPrefixes(conf: string): string[] {
  const blocks = [...conf.matchAll(/location\s+~\s+\^\/\(([^)]*)\)/g)];
  if (blocks.length !== 1) {
    throw new Error(`expected exactly one proxied-prefix block, found ${blocks.length}`);
  }
  return at(at(blocks, 0, "proxied-prefix block"), 1, "proxied-prefix group")
    .split("|")
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix.length > 0)
    .sort();
}

/**
 * The top-level path prefixes the backend serves.
 *
 * `/api/health` and `/api/import/start` are one prefix (`api`), which is how
 * nginx has to see them: the allow-list matches a path, not a route.
 */
export function servedPrefixes(): string[] {
  const prefixes = new Set<string>();
  for (const routes of Object.values(ROUTE_PATHS)) {
    for (const route of routes) {
      const path = route.slice(route.indexOf(" ") + 1);
      const segment = path.split("/")[1] ?? "";
      if (segment.length > 0) prefixes.add(segment);
    }
  }
  // `/ws/*` is proxied by its own block, which carries the Upgrade headers a
  // WebSocket needs; it is not part of the prefix allow-list.
  prefixes.delete("ws");
  return [...prefixes].sort();
}

const presentConfigs = NGINX_CONFIGS.filter((config) => existsSync(join(MONOREPO_ROOT, config)));

const readConfig = (config: string): string => readFileSync(join(MONOREPO_ROOT, config), "utf8");

describe("the nginx allow-list covers every backend route group", () => {
  it("knows which configs to check", () => {
    // A checkout without the monorepo's docker/ directory cannot be checked;
    // saying so is better than a suite that silently proves nothing.
    if (presentConfigs.length === 0) {
      console.warn("no nginx config in this checkout — the proxy allow-list is unchecked");
      return;
    }
    expect(presentConfigs.length).toBeGreaterThan(0);
  });

  for (const config of presentConfigs) {
    it(`proxies every prefix the backend serves (${config})`, () => {
      const proxied = proxiedPrefixes(readConfig(config));
      const missing = servedPrefixes().filter((prefix) => !proxied.includes(prefix));
      expect(missing).toEqual([]);
    });
  }

  it("lists the same prefixes in both tracked configs", () => {
    // Two configs, one list: they are the same deployment with a different
    // listener, and they had drifted — one of them had `admin`, the other had
    // not, so a route worked on one stack and 404'd on the other.
    expect(proxiedPrefixes(readConfig("docker/nginx.conf"))).toEqual(
      proxiedPrefixes(readConfig("docker/nginx.vps.conf")),
    );
  });

  it("keeps the generated deploy bundle in step with docker/", () => {
    if (!presentConfigs.includes("deploy/nginx.conf")) return;
    expect(proxiedPrefixes(readConfig("deploy/nginx.conf"))).toEqual(
      proxiedPrefixes(readConfig("docker/nginx.conf")),
    );
  });

  it("keeps a websocket block for the query pipeline", () => {
    // `/ws/` is excluded from the prefix list because it has its own block;
    // without that block the real-time pipeline would fall through to
    // Next.js, which cannot upgrade the connection.
    for (const config of presentConfigs) {
      expect(readConfig(config)).toContain("location /ws/");
    }
  });
});
