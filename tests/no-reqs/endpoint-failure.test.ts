import { describe, expect, it } from "bun:test";
import {
  classifyEndpointFailure,
  describeEndpointFailure,
} from "../../src/domain/inference/endpoint-failure";

/**
 * A chat turn that cannot reach its model endpoint must say WHICH endpoint
 * refused it.
 *
 * The local stack is a tailnet door on the GPU box: the backend dials
 * `http://100.109.0.123:8189/v1/chat/completions`, and the door relays it to
 * llama.cpp behind the gatekeeper. When the door socket was closed, every call
 * died with Bun's transport message — "ECONNREFUSED: Unable to connect. Is
 * the computer able to access the url?" — which names neither the URL nor the
 * provider, so the chat looked broken with no way to tell whether the model
 * server, the door or the network was at fault.
 *
 * The rules under test:
 *   - a refusal, an unreachable host and a timeout are three different
 *     failures and must not collapse into one generic message;
 *   - the message names the endpoint that failed;
 *   - a failure the classifier cannot read keeps its original text, so nothing
 *     is swallowed;
 *   - the API key never reaches the message.
 */

const ENDPOINT = {
  url: "http://100.109.0.123:8189/v1/chat/completions",
  provider: "local",
};

/** Bun reports the transport code as the message prefix, with no `cause`. */
function bunTransportError(code: string): TypeError {
  return new TypeError(`${code}: Unable to connect. Is the computer able to access the url?`);
}

describe("classifyEndpointFailure", () => {
  it("reads the transport code out of a Bun-style message", () => {
    expect(classifyEndpointFailure(bunTransportError("ECONNREFUSED"))).toEqual({
      kind: "refused",
      code: "ECONNREFUSED",
    });
  });

  it("reads the transport code out of a Node-style cause", () => {
    const error = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect(classifyEndpointFailure(error).kind).toBe("refused");
  });

  it("recognises a name-resolution failure as unreachable", () => {
    const error = new TypeError("getaddrinfo ENOTFOUND does-not-exist.invalid");
    expect(classifyEndpointFailure(error)).toEqual({ kind: "unreachable", code: "ENOTFOUND" });
  });

  it("recognises a timeout", () => {
    const error = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    expect(classifyEndpointFailure(error).kind).toBe("timeout");
  });

  it("falls back to unknown for a failure it cannot classify", () => {
    expect(classifyEndpointFailure(new Error("boom"))).toEqual({ kind: "unknown", code: null });
  });
});

describe("describeEndpointFailure", () => {
  it("names the endpoint that refused the connection", () => {
    const message = describeEndpointFailure(bunTransportError("ECONNREFUSED"), ENDPOINT);
    expect(message).toContain(ENDPOINT.url);
    expect(message).toContain("local");
    expect(message).toMatch(/nothing is listening/i);
  });

  it("says the host did not answer when the endpoint is unreachable", () => {
    const message = describeEndpointFailure(
      new TypeError("getaddrinfo ENOTFOUND does-not-exist.invalid"),
      ENDPOINT,
    );
    expect(message).toContain(ENDPOINT.url);
    expect(message).toMatch(/did not answer/i);
  });

  it("keeps the original message when the failure cannot be classified", () => {
    const message = describeEndpointFailure(new Error("boom"), ENDPOINT);
    expect(message).toContain("boom");
    expect(message).toContain(ENDPOINT.url);
  });

  it("never repeats the API key", () => {
    const endpointWithKey = { ...ENDPOINT, apiKey: "sk-secret-key" };
    const message = describeEndpointFailure(bunTransportError("ECONNREFUSED"), endpointWithKey);
    expect(message).not.toContain("sk-secret-key");
  });
});
