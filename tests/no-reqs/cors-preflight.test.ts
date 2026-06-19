import { afterAll, describe, expect, it } from "bun:test";
import { createApp } from "../../src/app/app";

/**
 * CORS: the browser's rules for a credentialed cross-origin call.
 *
 * The frontend is served on its own origin and talks to this backend directly
 * (`NEXT_PUBLIC_API_URL`), so every signed-in call is a cross-origin request
 * that the browser preflights. The Eden client is built with
 * `credentials: "include"`, which makes the browser demand an explicit
 * `Access-Control-Allow-Credentials: true` on both the preflight and the real
 * response — the header travels in `Authorization`, so no cookie is involved,
 * but the credential *mode* is what the browser checks.
 *
 * The preflight also has to be answerable without the browser's own hint: the
 * allow-list belongs to the server. Echoing `Access-Control-Request-Headers`
 * back grants whatever the caller asks for and cannot be reviewed.
 */

const ORIGIN = "https://app.example.test";

// `ALLOWED_ORIGINS` is honoured now, so the ambient `.env` (which names the
// developer's dev origins) would decide this suite's outcome. State the origin
// it calls from instead, and put the environment back afterwards.
const ambientOrigins = process.env.ALLOWED_ORIGINS;
process.env.ALLOWED_ORIGINS = ORIGIN;
const app = createApp();
afterAll(() => {
  if (ambientOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
  else process.env.ALLOWED_ORIGINS = ambientOrigins;
});

function preflight(path: string, request: { method?: string; headers?: string } = {}) {
  const headers = new Headers({ origin: ORIGIN });
  if (request.method) headers.set("access-control-request-method", request.method);
  if (request.headers) headers.set("access-control-request-headers", request.headers);
  return app.handle(new Request(`http://backend.test${path}`, { method: "OPTIONS", headers }));
}

describe("CORS preflight for a signed-in caller", () => {
  it("allows credentials, which the client's fetch mode requires", async () => {
    const response = await preflight("/presets/", {
      method: "POST",
      headers: "authorization,content-type",
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("answers the requested write method but advertises the ones the API serves", async () => {
    const response = await preflight("/presets/", { method: "POST" });
    const allowed = (response.headers.get("access-control-allow-methods") ?? "")
      .toUpperCase()
      .split(",")
      .map((method) => method.trim());
    expect(allowed).toContain("POST");
    // The preflight names ONE method; the rest are what a later call may use,
    // and a single-method answer makes the browser ask again for every other.
    expect(allowed).toContain("PUT");
    expect(allowed).toContain("DELETE");
    expect(allowed).toContain("GET");
  });

  it("states its own allow-list instead of echoing the caller's headers", async () => {
    // No `access-control-request-headers`: a server that only mirrors cannot
    // answer, and a caller that omits the hint gets no allow-list at all.
    const response = await preflight("/presets/", { method: "GET" });
    const allowedHeaders = (response.headers.get("access-control-allow-headers") ?? "")
      .toLowerCase()
      .split(",")
      .map((header) => header.trim());
    expect(allowedHeaders).toContain("authorization");
    expect(allowedHeaders).toContain("content-type");
    // `cache-control` and `pragma` are NOT safelisted: the config reads send
    // them no-store, so the browser preflights them and refuses the call unless
    // they are named here. Found by running the real settings page against this
    // list, not by reading the client. `accept-language` is safelisted, but the
    // client sets it explicitly on every request, so it is named too.
    expect(allowedHeaders).toContain("cache-control");
    expect(allowedHeaders).toContain("pragma");
    expect(allowedHeaders).toContain("accept-language");
  });

  it("caches the preflight so every call does not pay for one", async () => {
    const response = await preflight("/presets/", { method: "GET" });
    const maxAge = Number(response.headers.get("access-control-max-age") ?? "0");
    // The plugin default is 5 seconds, which preflights nearly every request.
    expect(maxAge).toBeGreaterThanOrEqual(300);
  });

  it("answers for a path with no OPTIONS route of its own", async () => {
    // CORS is mounted once for the whole app: a preflight must not depend on
    // the target path happening to register an OPTIONS handler.
    const response = await preflight("/presets/not-a-real-id/", { method: "PUT" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });
});

describe("CORS on the real response", () => {
  it("repeats the credential grant the preflight promised", async () => {
    const response = await app.handle(
      new Request("http://backend.test/api/routes", { headers: { origin: ORIGIN } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    // A credentialed fetch is refused outright when this is missing, even
    // though the preflight said yes.
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("never answers a credentialed origin with the wildcard", async () => {
    const response = await app.handle(
      new Request("http://backend.test/api/routes", { headers: { origin: ORIGIN } }),
    );
    // `*` is incompatible with credentials: the browser rejects the pair.
    expect(response.headers.get("access-control-allow-origin")).not.toBe("*");
  });
});
