/**
 * tenant-logging.test.ts — logging filtered per tenant, through the ambient context.
 *
 * The level used to be one process-wide threshold. Now a line is filtered by the
 * policy of the tenant whose activity it belongs to, read from an
 * `AsyncLocalStorage` context entered where the tenant is resolved. These run the
 * real logger against a captured console, because what is under test is exactly
 * which lines reach stdout for which tenant.
 *
 * Two properties matter and are checked here: a tenant's policy governs its own
 * lines and falls back to the deployment default when it has none, and the
 * context does not leak from one async boundary into the next — the guarantee
 * that lets `enterTenantLogContext` sit inside a request without carrying that
 * request's tenant into a concurrent one.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  logDebug,
  logError,
  logInfo,
  logWarn,
  plog,
  setLoggingPolicy,
  setTenantLoggingPolicy,
} from "../../src/shared/pipeline-logger";
import {
  currentTenantLogContext,
  enterTenantLogContext,
  runWithTenantLogContext,
} from "../../src/shared/tenant-log-context";
import { createBase } from "../../src/app/base";

let out: string[] = [];
let warned: string[] = [];
let failed: string[] = [];

const text = (args: unknown[]) => args.map((a) => String(a)).join(" ");

beforeEach(() => {
  process.env.JWT_SECRET = "tenant-logging-secret-at-least-32-chars";
  out = [];
  warned = [];
  failed = [];
  spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(text(args)));
  spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warned.push(text(args)));
  spyOn(console, "error").mockImplementation((...args: unknown[]) => void failed.push(text(args)));
});

afterEach(() => {
  mock.restore();
  setLoggingPolicy({ loggingLevel: "info", enableDetailedLogging: false });
});

describe("the ambient tenant's threshold", () => {
  it("filters a tenant's lines at its own level, not the deployment's", () => {
    setLoggingPolicy({ loggingLevel: "debug" });
    setTenantLoggingPolicy("quiet-tenant", { loggingLevel: "error" });
    runWithTenantLogContext("quiet-tenant", () => {
      logDebug("quiet");
      logInfo("quiet");
      logWarn("quiet");
      logError("loud");
    });
    expect(out).toEqual([]);
    expect(warned).toEqual([]);
    expect(failed).toEqual(["loud"]);
  });

  it("falls back to the deployment default for a tenant with no policy", () => {
    setLoggingPolicy({ loggingLevel: "warn" });
    runWithTenantLogContext("unedited-tenant", () => {
      logInfo("quiet");
      logWarn("loud");
    });
    expect(out).toEqual([]);
    expect(warned).toEqual(["loud"]);
  });

  it("uses the deployment default outside any tenant context", () => {
    setLoggingPolicy({ loggingLevel: "info" });
    setTenantLoggingPolicy("error-tenant", { loggingLevel: "error" });
    // No context entered: a boot or background line is not a tenant's.
    expect(currentTenantLogContext()).toBeUndefined();
    logInfo("printed");
    expect(out).toEqual(["printed"]);
  });

  it("gives each tenant its own level within one process", () => {
    setTenantLoggingPolicy("loud-tenant", { loggingLevel: "debug" });
    setTenantLoggingPolicy("shy-tenant", { loggingLevel: "error" });
    runWithTenantLogContext("loud-tenant", () => logDebug("detail"));
    runWithTenantLogContext("shy-tenant", () => logDebug("detail"));
    expect(out).toEqual(["detail"]);
  });

  it("carries the detail toggle per tenant", () => {
    const boom = () => {
      const error = new Error("cluster unreachable");
      error.stack = "Error: cluster unreachable\n    at insert (weaviate.ts:42)";
      return error;
    };
    setTenantLoggingPolicy("detailed-tenant", { enableDetailedLogging: true });
    setTenantLoggingPolicy("plain-tenant", { enableDetailedLogging: false });
    runWithTenantLogContext("detailed-tenant", () =>
      plog("INSERT_ERROR", { error: boom() }, "error"),
    );
    runWithTenantLogContext("plain-tenant", () => plog("INSERT_ERROR", { error: boom() }, "error"));
    expect(failed[0]).toContain("at insert (weaviate.ts:42)");
    expect(failed[1]).not.toContain("at insert (weaviate.ts:42)");
  });
});

describe("the context's isolation", () => {
  it("restores the previous context when a wrapped run returns", () => {
    runWithTenantLogContext("outer", () => {
      runWithTenantLogContext("inner", () => {
        expect(currentTenantLogContext()).toBe("inner");
      });
      expect(currentTenantLogContext()).toBe("outer");
    });
    expect(currentTenantLogContext()).toBeUndefined();
  });

  it("does not leak the tenant from one request into the next", async () => {
    // The real boundary: Elysia handles each request in its own async context,
    // so a tenant entered mid-handler governs that request's later awaits and
    // neither the next request nor the caller sees it. Sequential and concurrent
    // requests both keep their own tenant.
    const seen: Array<string | undefined> = [];
    const app = createBase(process.env.JWT_SECRET!).get("/probe/:t", async ({ params }) => {
      enterTenantLogContext(params.t);
      await new Promise((r) => setTimeout(r, params.t === "slow" ? 5 : 0));
      seen.push(currentTenantLogContext());
      return { ok: true };
    });
    const req = (t: string) => new Request(`http://test.local/probe/${t}`);
    await app.handle(req("slow"));
    await app.handle(req("fast"));
    await Promise.all([app.handle(req("aaa")), app.handle(req("bbb"))]);
    expect(seen).toEqual(["slow", "fast", "aaa", "bbb"]);
    expect(currentTenantLogContext()).toBeUndefined();
  });

  it("leaves the context alone when the tenant is null", () => {
    enterTenantLogContext(null);
    expect(currentTenantLogContext()).toBeUndefined();
  });
});
