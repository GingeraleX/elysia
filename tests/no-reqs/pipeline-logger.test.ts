/**
 * pipeline-logger.test.ts — the threshold the deployment's log level sets.
 *
 * The level was a per-call argument with nothing comparing it to anything, so
 * `loggingLevel: "warn"` in the owner panel changed no output at all. These run
 * the real functions against a captured console, because what is under test is
 * exactly which lines reach stdout.
 *
 * The policy is process-wide by nature — stdout is — so every case restores it.
 * `bun test --isolate` gives each file its own module registry, so a restored
 * policy here cannot be seen by another file.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  LOG_LEVELS,
  logDebug,
  logError,
  logInfo,
  logWarn,
  peekLoggingPolicy,
  plog,
  plogSection,
  setLoggingPolicy,
  loggingPolicyFromEnv,
} from "../../src/shared/pipeline-logger";

let out: string[] = [];
let warned: string[] = [];
let failed: string[] = [];

const text = (args: unknown[]) => args.map((a) => String(a)).join(" ");

beforeEach(() => {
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

describe("the policy the environment seeds", () => {
  it("defaults to info with no stack traces", () => {
    expect(loggingPolicyFromEnv({})).toEqual({
      loggingLevel: "info",
      enableDetailedLogging: false,
    });
  });

  it("reads the level and the detail toggle", () => {
    expect(loggingPolicyFromEnv({ LOG_LEVEL: "warn", ENABLE_DETAILED_LOGGING: "true" })).toEqual({
      loggingLevel: "warn",
      enableDetailedLogging: true,
    });
  });

  it("accepts every level the panel offers, case-insensitively", () => {
    for (const level of LOG_LEVELS) {
      expect(loggingPolicyFromEnv({ LOG_LEVEL: level.toUpperCase() }).loggingLevel).toBe(level);
    }
  });

  it("falls back for a level it does not know rather than silencing the process", () => {
    // A threshold built from a value nobody admits would print nothing at all,
    // and a silent backend is a worse failure than a noisy one.
    expect(loggingPolicyFromEnv({ LOG_LEVEL: "verbose" }).loggingLevel).toBe("info");
    expect(loggingPolicyFromEnv({ LOG_LEVEL: "" }).loggingLevel).toBe("info");
  });

  it("treats only the literal true as detailed", () => {
    expect(loggingPolicyFromEnv({ ENABLE_DETAILED_LOGGING: "1" }).enableDetailedLogging).toBe(
      false,
    );
    expect(loggingPolicyFromEnv({ ENABLE_DETAILED_LOGGING: "false" }).enableDetailedLogging).toBe(
      false,
    );
  });
});

describe("the threshold", () => {
  it("is readable, so what the owner sees is what the code uses", () => {
    setLoggingPolicy({ loggingLevel: "warn" });
    expect(peekLoggingPolicy().loggingLevel).toBe("warn");
  });

  it("lets info through at info", () => {
    setLoggingPolicy({ loggingLevel: "info" });
    logInfo("hello");
    plog("STAGE", { a: 1 });
    plogSection("Section");
    expect(out.length).toBe(3);
  });

  it("suppresses info and debug at warn, and keeps warn and error", () => {
    setLoggingPolicy({ loggingLevel: "warn" });
    logDebug("quiet");
    logInfo("quiet");
    plog("QUIET", { a: 1 });
    plogSection("Quiet");
    plog("LOUD", { a: 1 }, "warn");
    plog("LOUDEST", { a: 1 }, "error");
    expect(out).toEqual([]);
    expect(warned.length).toBe(1);
    expect(failed.length).toBe(1);
  });

  it("keeps only error at error", () => {
    setLoggingPolicy({ loggingLevel: "error" });
    logInfo("quiet");
    plog("QUIET", undefined, "warn");
    plog("LOUD", undefined, "error");
    expect(out).toEqual([]);
    expect(warned).toEqual([]);
    expect(failed.length).toBe(1);
  });

  it("admits debug only at debug", () => {
    setLoggingPolicy({ loggingLevel: "debug" });
    logDebug("detail");
    plog("TRACE", { a: 1 }, "debug");
    expect(out.length).toBe(2);
    expect(out[0]).toContain("detail");
    expect(out[1]).toContain("TRACE");

    out = [];
    setLoggingPolicy({ loggingLevel: "info" });
    logDebug("detail");
    plog("TRACE", { a: 1 }, "debug");
    expect(out).toEqual([]);
  });

  it("takes a partial write, leaving the other field alone", () => {
    setLoggingPolicy({ loggingLevel: "error", enableDetailedLogging: true });
    setLoggingPolicy({ loggingLevel: "debug" });
    expect(peekLoggingPolicy()).toEqual({ loggingLevel: "debug", enableDetailedLogging: true });
  });

  it("refuses a level outside the union instead of storing it", () => {
    setLoggingPolicy({ loggingLevel: "info" });
    setLoggingPolicy({ loggingLevel: "loud" as never });
    expect(peekLoggingPolicy().loggingLevel).toBe("info");
  });
});

describe("detailed logging", () => {
  const boom = () => {
    const error = new Error("cluster unreachable");
    error.stack = "Error: cluster unreachable\n    at insert (weaviate.ts:42)";
    return error;
  };

  it("names the error rather than printing an empty object", () => {
    // JSON.stringify(new Error(...)) is "{}", so the one field that mattered
    // was the one field the line dropped.
    setLoggingPolicy({ enableDetailedLogging: false });
    plog("INSERT_ERROR", { error: boom() }, "error");
    expect(failed[0]).toContain("cluster unreachable");
    expect(failed[0]).not.toContain("error={}");
  });

  it("adds the stack to an error line when detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    plog("INSERT_ERROR", { error: boom() }, "error");
    expect(failed[0]).toContain("at insert (weaviate.ts:42)");
  });

  it("leaves the stack off when not detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: false });
    plog("INSERT_ERROR", { error: boom() }, "error");
    expect(failed[0]).not.toContain("at insert (weaviate.ts:42)");
  });

  it("does not add stacks below error level", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    plog("INSERT_WARN", { error: boom() }, "warn");
    expect(warned[0]).not.toContain("at insert (weaviate.ts:42)");
  });

  it("leaves a line with no error untouched", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    plog("INSERT_DONE", { records: 4 }, "error");
    expect(failed[0]).toContain("records=4");
  });
});

/**
 * The two boundaries the raw `console.*` calls move to. They keep the arguments
 * they are given — a route's `❌ …:` line is already formatted, and reformatting
 * 198 of them into stage/key pairs would rewrite every log line in the product.
 * What they add is the threshold, and the stack the detail toggle asks for.
 */
describe("the warn and error boundaries", () => {
  const boom = () => {
    const error = new Error("cluster unreachable");
    error.stack = "Error: cluster unreachable\n    at insert (weaviate.ts:42)";
    return error;
  };

  it("keeps a warning at info and at warn", () => {
    for (const level of ["info", "warn"] as const) {
      warned = [];
      setLoggingPolicy({ loggingLevel: level });
      logWarn("⚠️ Slow query");
      expect(warned).toEqual(["⚠️ Slow query"]);
    }
  });

  it("suppresses a warning at error, which is the point of the level", () => {
    setLoggingPolicy({ loggingLevel: "error" });
    logWarn("⚠️ Slow query");
    expect(warned).toEqual([]);
  });

  it("keeps an error at every level, error included", () => {
    for (const level of LOG_LEVELS) {
      failed = [];
      setLoggingPolicy({ loggingLevel: level });
      logError("❌ Failed");
      expect(failed).toEqual(["❌ Failed"]);
    }
  });

  it("passes the arguments through rather than stringifying them", () => {
    const error = boom();
    logError("❌ Failed to insert:", error);
    expect(failed[0]).toBe("❌ Failed to insert: Error: cluster unreachable");
  });

  it("adds the stack to an error when detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    logError("❌ Failed to insert:", boom());
    expect(failed[0]).toContain("at insert (weaviate.ts:42)");
  });

  it("leaves the stack off when not detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: false });
    logError("❌ Failed to insert:", boom());
    expect(failed[0]).not.toContain("at insert (weaviate.ts:42)");
  });

  it("does not add a stack to a warning, however detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    logWarn("⚠️ Retrying:", boom());
    expect(warned[0]).not.toContain("at insert (weaviate.ts:42)");
  });

  it("leaves an error with no Error object alone when detailed", () => {
    setLoggingPolicy({ enableDetailedLogging: true });
    logError("❌ Failed:", "connection refused");
    expect(failed).toEqual(["❌ Failed: connection refused"]);
  });
});
