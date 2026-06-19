import { afterEach, describe, expect, it } from "bun:test";
import { createApp } from "../../src/app/app";
import { corsOriginFrom } from "../../src/app/cors-origins";

/**
 * `ALLOWED_ORIGINS` as a real allow-list.
 *
 * The variable was documented in `docs/configuration.md`, set by every compose
 * file and by `setup_machine_b.sh`, and read by nothing: `cors({ origin: true })`
 * reflected whatever origin called. That made the documented narrowing a fiction
 * — and with `credentials: true` it became a live one, since a reflected origin
 * plus a credential grant lets any site read responses the user's token can see.
 *
 * The rules under test:
 *   - a listed origin is reflected;
 *   - an unlisted origin gets NO `Access-Control-Allow-Origin`, so the browser
 *     refuses the response even though the server still answers it (CORS is a
 *     browser rule, not authentication);
 *   - `*` keeps the old behaviour and means "reflect any", because that is the
 *     default every compose file ships;
 *   - an explicitly empty list allows nobody.
 */

const ORIGIN = "https://app.example.test";
const OTHER = "https://evil.example.test";

/** `createApp()` reads the environment when it builds the base. */
function appWith(origins: string) {
  process.env.ALLOWED_ORIGINS = origins;
  return createApp();
}

function get(app: ReturnType<typeof createApp>, origin: string | null, method = "GET") {
  const headers = new Headers();
  if (origin) headers.set("origin", origin);
  if (method === "OPTIONS") headers.set("access-control-request-method", "GET");
  return app.handle(new Request("http://backend.test/api/routes", { method, headers }));
}

const allowOriginOf = (response: Response) => response.headers.get("access-control-allow-origin");

afterEach(() => {
  delete process.env.ALLOWED_ORIGINS;
});

describe("corsOriginFrom", () => {
  it("splits, trims, lowercases and de-duplicates the list", () => {
    expect(corsOriginFrom(" https://A.test/ , https://b.test ,https://a.test")).toEqual([
      "https://a.test",
      "https://b.test",
    ]);
  });

  it("collapses to the wildcard when any entry is `*`", () => {
    expect(corsOriginFrom("https://a.test,*")).toBe(true);
    expect(corsOriginFrom("*")).toBe(true);
  });

  it("denies everything for an empty or whitespace-only value", () => {
    expect(corsOriginFrom("")).toEqual([]);
    expect(corsOriginFrom(" , ")).toEqual([]);
    expect(corsOriginFrom(undefined)).toEqual([]);
  });
});

describe("ALLOWED_ORIGINS allow-list", () => {
  it("reflects an origin it lists", async () => {
    const app = appWith(`${ORIGIN},http://localhost:3001`);
    const response = await get(app, ORIGIN);
    expect(response.status).toBe(200);
    expect(allowOriginOf(response)).toBe(ORIGIN);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("withholds the header from an origin it does not list", async () => {
    const app = appWith(`${ORIGIN},http://localhost:3001`);
    const response = await get(app, OTHER);
    // The request still succeeds -- a server-to-server caller sends no Origin
    // and must not be affected. What is withheld is the browser's permission.
    expect(response.status).toBe(200);
    expect(allowOriginOf(response)).toBeNull();
  });

  it("withholds the header from an unlisted origin on the preflight too", async () => {
    const app = appWith(`${ORIGIN}`);
    const response = await get(app, OTHER, "OPTIONS");
    expect(allowOriginOf(response)).toBeNull();
  });

  it("matches a configured origin regardless of case or a trailing slash", async () => {
    // Operators write `https://App.Example.test/`; the browser sends the origin
    // exactly as the page's URL spelled it. cors() compares strings.
    const app = appWith("https://App.Example.test/");
    const response = await get(app, ORIGIN);
    expect(allowOriginOf(response)).toBe(ORIGIN);
  });

  it("treats `*` as every origin, and never answers with the literal wildcard", async () => {
    const app = appWith("*");
    const response = await get(app, OTHER);
    expect(allowOriginOf(response)).toBe(OTHER);
    // `*` cannot be combined with credentials: the browser rejects the pair.
    expect(allowOriginOf(response)).not.toBe("*");
  });

  it("reads `*` anywhere in the list as the wildcard", async () => {
    const app = appWith(`${ORIGIN},*`);
    expect(allowOriginOf(await get(app, OTHER))).toBe(OTHER);
  });

  it("allows nobody when the list is explicitly empty", async () => {
    // Distinct from unset: unset takes the contract default (`*`).
    const app = appWith("");
    expect(allowOriginOf(await get(app, ORIGIN))).toBeNull();
  });

  it("defaults to the wildcard when the variable is absent", async () => {
    delete process.env.ALLOWED_ORIGINS;
    const app = createApp();
    expect(allowOriginOf(await get(app, ORIGIN))).toBe(ORIGIN);
  });
});
