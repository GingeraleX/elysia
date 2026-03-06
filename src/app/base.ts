/**
 * The decorated application base — cors, JWT and the data layer.
 *
 * Everything that must exist *once* for a route to be mounted lives here, and
 * nothing else does: this module never imports a route factory, so route
 * modules can import `DecoratedApp` from it without a cycle.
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
import type { WeaviateService } from "../weaviate/service";
import type { ChatTurnDeps } from "../services/chat-turn";

/**
 * cors + jwt + the data layer, on a fresh instance.
 *
 * A function rather than a constant so a test can build the same lineage around
 * a stubbed service: the WebSocket contract is only testable if the socket
 * handler and the injected data layer are the same object.
 */
export function createBase(weaviateService: WeaviateService, jwtSecret: string) {
  return new Elysia()
    .use(cors())
    .use(jwt({
      name: "jwt",
      secret: jwtSecret,
    }))
    .decorate("weaviateService", weaviateService);
}

/** Application with cors, jwt and the data layer decorated: what route modules accept. */
export type DecoratedApp = ReturnType<typeof createBase>;

export interface CreateAppDeps {
  /** Replace the data layer; the WS test injects a stub to drive real frames. */
  weaviateService?: WeaviateService;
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
