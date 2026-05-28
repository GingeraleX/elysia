import type { CORSConfig } from "@elysiajs/cors";

/**
 * `ALLOWED_ORIGINS` → what `cors()` understands as `origin`.
 *
 * The variable is a comma-separated list and has always been documented as the
 * CORS allow-list, but nothing read it: the base passed `origin: true`, which
 * reflects any caller. Handing the plugin a bare `*` instead is not a fix — it
 * answers with the literal wildcard, which a browser rejects whenever
 * `credentials: "include"` is in play, and that is the client's fetch mode. So
 * the wildcard is translated to `true` (reflect the request's own origin) and
 * everything else becomes an exact-match list.
 *
 * Matching is by string, so entries are normalised the way a browser serialises
 * an origin: lowercase, and no trailing slash. `https://App.Example.test/`
 * configured, `https://app.example.test` received.
 *
 * An empty list means nobody: the request is still answered, the browser is just
 * not told it may read the response. Distinguishing that from "unset" is what
 * lets a deployment lock CORS down while the contract default stays permissive
 * for everyone who never set the variable.
 */
export type CorsOrigin = CORSConfig["origin"];

/**
 * The subset `corsOriginFrom` actually produces. Kept separate from the
 * plugin-facing `CorsOrigin` so a caller that has already resolved the list
 * can iterate or membership-test it without re-narrowing the whole union.
 * Every value here is still assignable to `CorsOrigin`, which is what
 * `createBase` hands to `cors()`.
 */
export type ResolvedCorsOrigin = true | string[];

export function corsOriginFrom(raw: string | undefined): ResolvedCorsOrigin {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0);

  if (entries.includes("*")) return true;
  return [...new Set(entries)];
}
