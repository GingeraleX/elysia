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
import { cors } from "@elysiajs/cors";
import { parseEnv } from "@enviria/contracts";
import type { WeaviateService } from "../infrastructure/weaviate/service";
import type { RuntimeState } from "../infrastructure/inference/runtime/runtime-state";
import type { ChatTurnDeps } from "../application/chat/chat-turn";

/** cors + jwt, on a fresh instance: the lineage every route factory extends. */
export function createBase(jwtSecret: string) {
  return new Elysia().use(cors()).use(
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
   * Turn knobs the socket inherits. Production leaves them unset, so the WS
   * handler behaves exactly as before; the frame test overrides the quota and
   * account lookups to keep the transport test free of PostgreSQL.
   */
  chatTurn?: Pick<ChatTurnDeps, "quotaStore" | "accountStatus" | "streamIdleTimeoutMs">;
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
