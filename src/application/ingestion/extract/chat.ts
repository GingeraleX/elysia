import { isRouterDown, localAuthHeaders, RouterConnectionError } from "./connection";
import { isTimeoutError } from "../../../domain/ingestion/response";

/**
 * The local extractor's single exit to the inference slots.
 *
 * Every path used to spell out the same sequence: POST with a timeout, treat 503
 * as "the slot is not there", treat any other non-OK as "no records", parse the
 * body, and then, in the catch, sort the failure into connection / timeout /
 * anything else. Seven copies drifted in wording; the rules live here now.
 *
 * Two timeouts, because they answer different questions:
 *   - EXTRACT_TIMEOUT_MS is a whole document going through a 4–32B model;
 *   - CHUNK_TIMEOUT_MS is one window of a long file, and one slow window must
 *     not hold the others back.
 *
 * A 503 is returned as an outcome rather than thrown, because the paths do not
 * agree on it yet: the text paths raise, the vision path returns nothing. That
 * difference is a defect with its own fix; keeping the decision at the call site
 * holds the current behaviour still until then.
 */
export const CHUNK_TIMEOUT_MS = 60_000;
export const EXTRACT_TIMEOUT_MS = 180_000;

export interface ChatPost {
  url: string;
  payload: unknown;
  timeoutMs: number;
  settings?: Record<string, unknown>;
}

export type ChatOutcome =
  | { kind: "ok"; body: unknown }
  /**
   * 503: the slot behind the URL is not running. `detail` is the router's own
   * message when it sends JSON; `text` is the raw body, which the vision path
   * logs verbatim.
   */
  | { kind: "unavailable"; status: number; detail?: string; text: string }
  /** Any other non-OK status, with the raw body for the log line. */
  | { kind: "http-error"; status: number; text: string };

export async function postChat(post: ChatPost): Promise<ChatOutcome> {
  const response = await fetch(post.url, {
    method: "POST",
    headers: localAuthHeaders(post.settings),
    body: JSON.stringify(post.payload),
    signal: AbortSignal.timeout(post.timeoutMs),
  });

  if (response.status === 503) {
    const text = await response.text().catch(() => "");
    return {
      kind: "unavailable",
      status: response.status,
      detail: unavailableDetail(parseJson(text)),
      text,
    };
  }
  if (!response.ok) {
    return {
      kind: "http-error",
      status: response.status,
      text: await response.text().catch(() => ""),
    };
  }
  return { kind: "ok", body: await response.json() };
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The router's own explanation of a 503, when it sends one. */
function unavailableDetail(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const error = body.error;
  if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}

export interface TransportContext {
  url: string;
  /** The mode as it was passed in, not the defaulted one. */
  stackMode?: string;
  model: string;
  /** Where the model should be running; omitted for the generic timeout message. */
  slotHint?: string;
  /** How the timeout starts. The vision slot words it differently. */
  timeoutLead?: string;
  /** The configured local endpoint — named when it is the thing that is wrong. */
  endpoint?: string;
  /** Whether the configured endpoint is a multi-slot router. */
  isRouter?: boolean;
}

/**
 * The failure, if it is one the caller must surface.
 *
 * `null` means it is not a transport failure at all — the caller logs it and
 * returns no records, as every path does today.
 */
export function transportErrorFor(
  error: unknown,
  context: TransportContext,
): RouterConnectionError | null {
  if (error instanceof RouterConnectionError) return error;
  if (isRouterDown(error)) {
    return new RouterConnectionError({
      stackMode: context.stackMode,
      endpoint: context.endpoint,
      isRouter: context.isRouter,
    });
  }
  if (isTimeoutError(error)) {
    const lead = context.timeoutLead ?? "Inference timed out";
    if (context.isRouter === false) {
      // No slots to point at — the endpoint itself is what timed out.
      return new RouterConnectionError({
        detail: `${lead} — is model "${context.model}" running at ${context.endpoint ?? "the configured endpoint"}?`,
        stackMode: context.stackMode,
        endpoint: context.endpoint,
        isRouter: context.isRouter,
      });
    }
    const where = context.slotHint ? ` on ${context.slotHint}` : "";
    return new RouterConnectionError({
      detail: `${lead} — is model "${context.model}" running${where}? Check GPU Stack Status in Settings.`,
      stackMode: context.stackMode,
    });
  }
  return null;
}

/** The error a 503 becomes on the paths that treat it as fatal. */
export function unavailableError(
  outcome: { detail?: string },
  stackMode?: string,
): RouterConnectionError {
  return new RouterConnectionError({ detail: outcome.detail, stackMode });
}
