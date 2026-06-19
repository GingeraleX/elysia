/**
 * `WeaviateConnection` — url resolution, the cached client, and readiness.
 *
 * All three lived inside the 1,481-line `WeaviateService`, where the retry rules
 * could only be observed by pointing the app at a dead Weaviate:
 *
 *   - HTTP readiness is retryable, a closed gRPC port is not (it is a total
 *     data-layer outage, so it must fail at once and name the fix);
 *   - the client promise is cached so two concurrent first callers cannot open
 *     two connections, and a rejected attempt clears the cache so the next call
 *     retries;
 *   - the last attempt still sleeps before the timeout, as it always has.
 *
 * The transport is injected, so none of that needs a network.
 */
import { describe, expect, it } from "bun:test";
import {
  WeaviateConnection,
  cachedConnector,
  resolveWeaviateUrl,
  type ReadinessProbe,
} from "../../src/infrastructure/weaviate/connection";
import { at } from "../support/narrow";

const ENV = { WEAVIATE_URL: "http://env:8080", WEAVIATE_HOST: "host", WEAVIATE_PORT: "9999" };

describe("resolveWeaviateUrl", () => {
  it("prefers the explicit url", () => {
    expect(resolveWeaviateUrl("http://explicit:1234", ENV)).toBe("http://explicit:1234");
  });

  it("falls back to WEAVIATE_URL before host and port", () => {
    expect(resolveWeaviateUrl(undefined, ENV)).toBe("http://env:8080");
  });

  it("builds one from host and port", () => {
    expect(resolveWeaviateUrl(undefined, { WEAVIATE_HOST: "w", WEAVIATE_PORT: "9999" })).toBe(
      "http://w:9999",
    );
  });

  it("defaults the port and then the host", () => {
    expect(resolveWeaviateUrl(undefined, { WEAVIATE_HOST: "w" })).toBe("http://w:8080");
    expect(resolveWeaviateUrl(undefined, {})).toBe("http://localhost:8080");
  });
});

describe("cachedConnector", () => {
  it("opens one connection for concurrent first callers", async () => {
    let opened = 0;
    const get = cachedConnector(async () => {
      opened += 1;
      return opened;
    });
    const [a, b, c] = await Promise.all([get(), get(), get()]);
    expect([a, b, c]).toEqual([1, 1, 1]);
    expect(opened).toBe(1);
  });

  it("keeps the connection for later callers", async () => {
    let opened = 0;
    const get = cachedConnector(async () => ++opened);
    await get();
    await get();
    expect(opened).toBe(1);
  });

  it("clears a rejected attempt so the next call retries", async () => {
    let attempts = 0;
    const get = cachedConnector(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("weaviate down");
      return attempts;
    });

    await expect(get()).rejects.toThrow("weaviate down");
    expect(await get()).toBe(2);
    expect(attempts).toBe(2);
  });
});

/** A probe that answers from scripted arrays and records the sleeps. */
function scriptedProbe(
  http: boolean[],
  grpc: { ready: boolean; error?: string },
): ReadinessProbe & {
  sleeps: number[];
  httpCalls: number;
  grpcCalls: number;
} {
  const state = {
    sleeps: [] as number[],
    httpCalls: 0,
    grpcCalls: 0,
    async httpReady() {
      state.httpCalls += 1;
      // The script repeats its last answer once exhausted, so the index stays in bounds.
      return at(http, Math.min(state.httpCalls - 1, http.length - 1), "scripted http answer");
    },
    async grpcReady() {
      state.grpcCalls += 1;
      return grpc;
    },
    async sleep(ms: number) {
      state.sleeps.push(ms);
    },
  };
  return state;
}

const neverConnects = async (): Promise<never> => {
  throw new Error("waitForReady must not open a client");
};

describe("WeaviateConnection.waitForReady", () => {
  it("returns once http and grpc answer, sleeping between attempts", async () => {
    const probe = scriptedProbe([false, false, true], { ready: true });
    const connection = new WeaviateConnection({
      url: "http://w:8080",
      connect: neverConnects,
      probe,
      log: () => {},
    });

    await connection.waitForReady(5, 10);

    expect(probe.httpCalls).toBe(3);
    expect(probe.grpcCalls).toBe(1);
    expect(probe.sleeps).toEqual([10, 10]);
  });

  it("fails at once when gRPC is unreachable, without retrying", async () => {
    const probe = scriptedProbe([true], { ready: false, error: "ECONNREFUSED" });
    const connection = new WeaviateConnection({
      url: "http://w:8080",
      connect: neverConnects,
      probe,
      log: () => {},
    });

    await expect(connection.waitForReady(5, 10)).rejects.toThrow(
      /Weaviate gRPC is unreachable at http:\/\/w:8080 \(ECONNREFUSED\).*50051/,
    );
    expect(probe.httpCalls).toBe(1);
    expect(probe.grpcCalls).toBe(1);
    expect(probe.sleeps).toEqual([]);
  });

  it("names the attempt budget when http never answers", async () => {
    const probe = scriptedProbe([false], { ready: true });
    const connection = new WeaviateConnection({
      url: "http://w:8080",
      connect: neverConnects,
      probe,
      log: () => {},
    });

    await expect(connection.waitForReady(3, 10)).rejects.toThrow(
      "Weaviate did not become ready after 3 attempts (30ms)",
    );
    expect(probe.httpCalls).toBe(3);
    expect(probe.grpcCalls).toBe(0);
    expect(probe.sleeps).toHaveLength(3);
  });
});

describe("WeaviateConnection.client", () => {
  it("surfaces a failed connection and retries on the next call", async () => {
    let attempts = 0;
    const connection = new WeaviateConnection({
      url: "http://w:8080",
      connect: async () => {
        attempts += 1;
        throw new Error(`down ${attempts}`);
      },
      probe: scriptedProbe([true], { ready: true }),
      log: () => {},
    });

    await expect(connection.client()).rejects.toThrow("down 1");
    await expect(connection.client()).rejects.toThrow("down 2");
    expect(attempts).toBe(2);
  });
});
