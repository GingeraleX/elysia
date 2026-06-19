/**
 * The retry policy.
 *
 * Driven with an injected sleep and logger, so the schedule is asserted exactly
 * rather than timed: the delay doubles from 300 ms, only "leader not found" and
 * connection-shaped failures are retried, the last attempt throws the ORIGINAL
 * error, and anything else fails on the first try.
 *
 * The end-to-end behaviour was characterised through WeaviateService before the
 * move (3 attempts, gaps of 301 ms and 603 ms; an unrelated failure attempted
 * once; exhaustion throwing the original error), and these cases passed while
 * the class still ran its own private loop. That is the evidence the extracted
 * policy is the old one. It is deliberately not kept as a service-level test:
 * bun shares module mocks across files in one process, so such a case is
 * answered by whichever client fake another file registered first.
 */
import { describe, expect, it } from "bun:test";
import { classifyRetry, withRetry } from "../../src/infrastructure/weaviate/retry";

/** Fails with the given errors in order, then succeeds. Records the attempts. */
function failingOperation(errors: string[]): {
  operation: () => Promise<string>;
  attempts: () => number;
} {
  const remaining = [...errors];
  let attempts = 0;
  return {
    operation: async () => {
      attempts += 1;
      const next = remaining.shift();
      if (next) throw new Error(next);
      return "ok";
    },
    attempts: () => attempts,
  };
}

describe("classifyRetry", () => {
  it("names the two retryable families and nothing else", () => {
    expect(classifyRetry(new Error("leader not found"))).toBe("leader");
    expect(classifyRetry(new Error("read ECONNRESET"))).toBe("connection");
    expect(classifyRetry(new Error("socket hang up"))).toBe("connection");
    expect(classifyRetry(new Error("connection refused"))).toBe("connection");
    expect(classifyRetry(new Error("invalid schema"))).toBeNull();
    expect(classifyRetry("plain string, socket timeout")).toBe("connection");
  });
});

describe("withRetry", () => {
  it("does not retry a success", async () => {
    const sleeps: number[] = [];
    const logs: string[] = [];
    const { operation, attempts } = failingOperation([]);

    expect(
      await withRetry(operation, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: (message) => logs.push(message),
      }),
    ).toBe("ok");
    expect(attempts()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("doubles the delay from 300ms and gives up at the third attempt", async () => {
    const sleeps: number[] = [];
    const logs: string[] = [];
    const { operation, attempts } = failingOperation(["leader not found", "leader not found"]);

    expect(
      await withRetry(operation, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: (message) => logs.push(message),
      }),
    ).toBe("ok");
    expect(attempts()).toBe(3);
    expect(sleeps).toEqual([300, 600]);
    expect(logs).toEqual([
      "⚠️  Weaviate Leader error (attempt 1/3), retrying in 300ms...",
      "⚠️  Weaviate Leader error (attempt 2/3), retrying in 600ms...",
    ]);
  });

  it("labels a connection failure as one", async () => {
    const logs: string[] = [];
    const { operation } = failingOperation(["socket closed"]);

    await withRetry(operation, { sleep: async () => {}, log: (message) => logs.push(message) });

    expect(logs).toEqual(["⚠️  Weaviate Connection error (attempt 1/3), retrying in 300ms..."]);
  });

  it("throws a non-retryable error on the first attempt", async () => {
    const sleeps: number[] = [];
    const { operation, attempts } = failingOperation(["invalid schema", "invalid schema"]);

    await expect(
      withRetry(operation, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: () => {},
      }),
    ).rejects.toThrow("invalid schema");
    expect(attempts()).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("throws the original error once the attempts are spent", async () => {
    const sleeps: number[] = [];
    const { operation, attempts } = failingOperation(["leader not found", "leader not found"]);

    await expect(
      withRetry(operation, {
        maxRetries: 2,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: () => {},
      }),
    ).rejects.toThrow("leader not found");
    expect(attempts()).toBe(2);
    // One failure short of the limit sleeps; the last attempt does not.
    expect(sleeps).toEqual([300]);
  });

  it("honours a single attempt", async () => {
    const { operation, attempts } = failingOperation(["leader not found"]);

    await expect(
      withRetry(operation, { maxRetries: 1, sleep: async () => {}, log: () => {} }),
    ).rejects.toThrow("leader not found");
    expect(attempts()).toBe(1);
  });
});
