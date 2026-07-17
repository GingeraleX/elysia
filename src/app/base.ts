/**
 * The decorated application base — cors and JWT.
 *
 * Everything that must exist *once* for a route to be mounted lives here, and
 * nothing else does: this module never imports a route factory, so route
 * modules can import `DecoratedApp` from it without a cycle.
 *
 * The data layer used to be decorated here as well, which made it reachable
 * from every handler without a parameter — a route could call any of sixty
 * methods and nothing in its signature said so. Each factory now takes the port
 * it uses (see `routes/route-deps.ts`), so what a route may touch is on its
 * face. Nothing read the decorator after that change, and it is gone rather
 * than left as a way to reintroduce the ambient dependency.
 *
 * Construction is explicit rather than module-scope on purpose. `createApp()`
 * used to validate the environment and instantiate `WeaviateService` as an
 * import side effect, which meant that merely importing the application (a
 * type-only import in Eden, a test fixture, a script) built a database client
 * and could throw on a missing secret. Both now happen when a caller asks for
 * an app.
 */
import Elysia from "elysia";
import { jwt } from "@elysiajs/jwt";
import { cors, type CORSConfig } from "@elysiajs/cors";
import { corsOriginFrom, type CorsOrigin } from "./cors-origins";
import { parseEnv } from "@enviria/contracts";
import type { WeaviateService } from "../infrastructure/weaviate/service";
import type { RuntimeState } from "../infrastructure/inference/runtime/runtime-state";
import type { ChatTurnDeps } from "../application/chat/chat-turn";

/**
 * CORS, stated rather than defaulted.
 *
 * The app is served from its own origin and calls this backend directly, so
 * every signed-in request is a cross-origin one the browser preflights. The
 * plugin's defaults are wrong for that in three separate ways, each of which
 * silently blocks the call in the browser while curl against the same URL
 * succeeds:
 *
 *   - `credentials` defaults to false, but the Eden client is built with
 *     `credentials: "include"`, so the browser demands
 *     `Access-Control-Allow-Credentials: true` on the preflight AND on the
 *     response. The token travels in `Authorization`, not a cookie, yet the
 *     fetch *mode* is what the browser checks — so this was the blocker for
 *     every authenticated call.
 *   - `allowedHeaders` / `methods` default to echoing what the preflight asked
 *     for. A server whose allow-list is whatever the caller names cannot be
 *     reviewed, and a preflight that omits the hint gets granted nothing.
 *     The list below is every header the frontend actually sets:
 *     `authorization` (the token), `content-type` (JSON writes),
 *     `cache-control` + `pragma` (the no-store reads of tenant config) and
 *     `accept-language` (the selected locale). Anything a new client
 *     introduces in a header has to be added here, or the browser blocks the
 *     call while curl against the same URL still works.
 *   - `maxAge` defaults to 5 seconds, so nearly every request paid for a fresh
 *     preflight round trip.
 *
 * Which origins may read a response is the one thing `ALLOWED_ORIGINS` decides,
 * through `corsOriginFrom`: `*` (the contract default, and what every compose
 * file ships) reflects the caller, a list is an exact allow-list, and an empty
 * value allows nobody. A host outside that list still gets a normal response —
 * CORS is a browser rule, and a server-to-server caller sends no `Origin` — but
 * the browser is never told it may read it.
 */
const CORS_OPTIONS: Omit<CORSConfig, "origin"> = {
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["authorization", "content-type", "cache-control", "pragma", "accept-language"],
  maxAge: 600,
};

/**
 * The origins a browser may call from, from `ALLOWED_ORIGINS`.
 *
 * Read per app, in the composition root, for the same reason the secret is: a
 * malformed environment must surface at boot rather than on somebody's request.
 */
export function resolveCorsOrigin(): CorsOrigin {
  return corsOriginFrom(parseEnv().ALLOWED_ORIGINS);
}

/** cors + jwt, on a fresh instance: the lineage every route factory extends. */
export function createBase(jwtSecret: string, origin: CorsOrigin = resolveCorsOrigin()) {
  return new Elysia().use(cors({ ...CORS_OPTIONS, origin })).use(
    jwt({
      name: "jwt",
      secret: jwtSecret,
    }),
  );
}

/** Application with cors and jwt: what route modules accept. */
export type DecoratedApp = ReturnType<typeof createBase>;

export interface CreateAppDeps {
  /** Replace the data layer; the WS test injects a stub to drive real frames. */
  weaviateService?: WeaviateService;
  /**
   * Replace the runtime state (processing mode, stack mode, slot GGUFs). The
   * default is a fresh `RuntimeState`, so a test can drive both the routes that
   * change it and the sockets that read it with one object.
   */
  runtime?: RuntimeState;
  /**
   * Turn dependencies the socket inherits from the composition root. The quota,
   * account and timeout knobs are test-only — production leaves them unset, so
   * the WS handler behaves exactly as before and the frame test stays free of
   * PostgreSQL. `erpApproval` is the exception: the registry binds it in
   * production so a turn can stage an ERP write for approval.
   */
  chatTurn?: Pick<
    ChatTurnDeps,
    "quotaStore" | "accountStatus" | "streamIdleTimeoutMs" | "erpApproval"
  >;
}

/**
 * Validate the environment and return the signing secret.
 *
 * Called by `createApp()`, so validation happens once per boot — before the
 * first request, which is what matters — instead of once per import. `parseEnv`
 * reports every problem in one message, so a malformed value cannot reach a
 * handler.
 */
export function resolveJwtSecret(): string {
  return parseEnv().JWT_SECRET;
}
