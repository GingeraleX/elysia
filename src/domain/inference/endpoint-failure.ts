import type { ModelEndpoint } from "./model-catalog/endpoints";

/**
 * Why a call to a model endpoint never produced an answer.
 *
 * The endpoint resolver knows WHICH endpoint a call went to; this module knows
 * what went wrong on the way there. The two facts belong together: a chat turn
 * that failed has to say which endpoint refused it, otherwise "unable to
 * connect" is a dead end for whoever has to fix it.
 *
 * The three transport failures that matter:
 *   - refused   — the host answered, nothing is listening on that port
 *                 (a closed tailnet door, a stopped model server);
 *   - unreachable — the host itself did not answer (wrong address, no route);
 *   - timeout   — the host accepted the connection but stayed silent.
 *
 * Anything else stays "unknown" and keeps its original message: a classifier
 * that invents a diagnosis for every error would hide the errors it cannot
 * explain.
 */
export type EndpointFailureKind = "refused" | "unreachable" | "timeout" | "unknown";

export interface EndpointFailure {
  kind: EndpointFailureKind;
  /** The transport code the runtime reported, when it reported one. */
  code: string | null;
}

/** Nothing is listening on that address. */
const REFUSED_CODES = ["ECONNREFUSED"] as const;
/** The host could not be reached at all. */
const UNREACHABLE_CODES = ["ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"] as const;
/** The connection stalled. */
const TIMEOUT_CODES = ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"] as const;

const KNOWN_CODES = [...REFUSED_CODES, ...UNREACHABLE_CODES, ...TIMEOUT_CODES];

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

/**
 * The transport code, wherever the runtime put it.
 *
 * Bun prefixes the message ("ECONNREFUSED: Unable to connect…") and leaves
 * `cause` empty; Node's undici puts the code on `cause.code`. Both shapes are
 * read, and only codes this module knows are accepted — a random uppercase word
 * in a message is not a diagnosis.
 */
function transportCode(error: unknown): string | null {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && KNOWN_CODES.includes(code as (typeof KNOWN_CODES)[number])) {
      return code;
    }
    const cause = (current as { cause?: unknown }).cause;
    if (!cause || cause === current) break;
    current = cause;
  }
  const message = messageOf(error);
  for (const code of KNOWN_CODES) {
    if (message.includes(code)) return code;
  }
  return null;
}

function isTimeout(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (name === "TimeoutError" || name === "AbortError") return true;
  }
  return /timed out|timeout/i.test(messageOf(error));
}

/**
 * Classifies a transport failure. Pure: it reads the error and nothing else.
 */
export function classifyEndpointFailure(error: unknown): EndpointFailure {
  const code = transportCode(error);
  if (code) {
    if ((REFUSED_CODES as readonly string[]).includes(code)) return { kind: "refused", code };
    if ((UNREACHABLE_CODES as readonly string[]).includes(code))
      return { kind: "unreachable", code };
    return { kind: "timeout", code };
  }
  if (isTimeout(error)) return { kind: "timeout", code: null };
  return { kind: "unknown", code: null };
}

/**
 * The message a chat turn shows when its endpoint could not be reached.
 *
 * Only the URL and the provider are read from the endpoint — never the API
 * key, which must not end up in a chat bubble or a log line.
 */
export function describeEndpointFailure(
  error: unknown,
  endpoint: Pick<ModelEndpoint, "url" | "provider">,
): string {
  const { kind, code } = classifyEndpointFailure(error);
  const provider = endpoint.provider;

  switch (kind) {
    case "refused":
      return (
        `The **${provider}** model endpoint refused the connection (${endpoint.url}). ` +
        `Nothing is listening on that address — check that the model server is running and reachable.`
      );
    case "unreachable":
      return (
        `The **${provider}** model endpoint could not be reached (${endpoint.url}) — ` +
        `the host did not answer${code ? ` (${code})` : ""}.`
      );
    case "timeout":
      return (
        `The **${provider}** model endpoint did not answer in time (${endpoint.url}). ` +
        `The model server may be busy or overloaded.`
      );
    default: {
      const original = messageOf(error) || "The request failed";
      return `${original} (endpoint: ${endpoint.url})`;
    }
  }
}
