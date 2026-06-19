/**
 * Endpoint resolution for the v3 client (Phase 4f).
 *
 * v3 adds a second transport: HTTP for schema/GraphQL, gRPC for object CRUD and
 * queries. These tests pin the mapping from the existing environment to both
 * channels, because a wrong gRPC host/port is only visible at runtime as an
 * unhelpful "channel closed" from the first query.
 *
 * No connection is opened: this is pure environment parsing.
 */
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_WEAVIATE_GRPC_PORT,
  DEFAULT_WEAVIATE_HTTP_PORT,
  resolveWeaviateEndpoints,
} from "../../src/infrastructure/weaviate/client-v3";

describe("resolveWeaviateEndpoints", () => {
  it("derives the gRPC channel from WEAVIATE_URL", () => {
    const endpoints = resolveWeaviateEndpoints({ WEAVIATE_URL: "http://weaviate.internal:8080" });

    expect(endpoints.httpHost).toBe("weaviate.internal");
    expect(endpoints.httpPort).toBe(8080);
    expect(endpoints.grpcHost).toBe("weaviate.internal");
    expect(endpoints.grpcPort).toBe(DEFAULT_WEAVIATE_GRPC_PORT);
    expect(endpoints.grpcSecure).toBe(false);
  });

  it("follows the v2 fallback chain when WEAVIATE_URL is absent", () => {
    expect(resolveWeaviateEndpoints({}).httpHost).toBe("localhost");
    expect(resolveWeaviateEndpoints({}).httpPort).toBe(DEFAULT_WEAVIATE_HTTP_PORT);

    const fromHost = resolveWeaviateEndpoints({ WEAVIATE_HOST: "10.0.0.5", WEAVIATE_PORT: "9000" });
    expect(fromHost.httpHost).toBe("10.0.0.5");
    expect(fromHost.httpPort).toBe(9000);
    expect(fromHost.grpcHost).toBe("10.0.0.5");
  });

  it("turns https into a secure pair on both channels", () => {
    const endpoints = resolveWeaviateEndpoints({
      WEAVIATE_URL: "https://weaviate.example.com:443",
    });

    expect(endpoints.httpSecure).toBe(true);
    expect(endpoints.grpcSecure).toBe(true);
  });

  it("lets the gRPC side be configured independently", () => {
    const endpoints = resolveWeaviateEndpoints({
      WEAVIATE_URL: "http://weaviate:8080",
      WEAVIATE_GRPC_HOST: "grpc.weaviate",
      WEAVIATE_GRPC_PORT: "60051",
      WEAVIATE_GRPC_SECURE: "true",
    });

    expect(endpoints.httpHost).toBe("weaviate");
    expect(endpoints.grpcHost).toBe("grpc.weaviate");
    expect(endpoints.grpcPort).toBe(60051);
    expect(endpoints.grpcSecure).toBe(true);
  });

  it("only sends an API key when one is configured", () => {
    expect(resolveWeaviateEndpoints({ WEAVIATE_URL: "http://w:8080" }).apiKey).toBeUndefined();
    expect(
      resolveWeaviateEndpoints({ WEAVIATE_URL: "http://w:8080", WEAVIATE_API_KEY: "  secret  " })
        .apiKey,
    ).toBe("secret");
  });

  it("rejects a value without an http(s) scheme instead of guessing", () => {
    // `localhost:8080` and `weaviate:8080` both parse as opaque URLs, so the scheme
    // check — not the URL parser — is what turns a WEAVIATE_HOST-shaped value away.
    expect(() => resolveWeaviateEndpoints({ WEAVIATE_URL: "localhost:8080" })).toThrow(
      /http or https/,
    );
    expect(() => resolveWeaviateEndpoints({ WEAVIATE_URL: "weaviate:8080" })).toThrow(
      /http or https/,
    );
    expect(() => resolveWeaviateEndpoints({ WEAVIATE_URL: "grpc://weaviate:8080" })).toThrow(
      /http or https/,
    );
    expect(() => resolveWeaviateEndpoints({ WEAVIATE_URL: "http://" })).toThrow(/not a valid URL/);
  });

  it("rejects a gRPC port that could never work", () => {
    expect(() =>
      resolveWeaviateEndpoints({ WEAVIATE_URL: "http://w:8080", WEAVIATE_GRPC_PORT: "70000" }),
    ).toThrow(/WEAVIATE_GRPC_PORT/);
    expect(() =>
      resolveWeaviateEndpoints({ WEAVIATE_URL: "http://w:8080", WEAVIATE_GRPC_PORT: "fifty" }),
    ).toThrow(/WEAVIATE_GRPC_PORT/);
  });
});
