import { logInfo } from "../../shared/pipeline-logger";
import { errorMessage } from "./errors";

/**
 * The retry policy for Weaviate calls.
 *
 * A clustered Weaviate answers "leader not found" while an election settles, and
 * the transport reports resets as connection errors. Both are transient and are
 * retried; everything else (a bad schema, a validation failure) is a real answer
 * and is thrown on the first attempt.
 *
 * The delay doubles from 300 ms. The final attempt does not sleep — it throws the
 * original error, so callers see the failure that actually happened rather than a
 * wrapper.
 *
 * The sleep and logger are injectable so the schedule can be asserted exactly
 * instead of timed.
 */
export const RETRY_BASE_DELAY_MS = 300;

export interface RetryOptions {
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export type RetryKind = "leader" | "connection" | null;

/** Which transient family a failure belongs to, if any. */
export function classifyRetry(error: unknown): RetryKind {
  const message = errorMessage(error);
  if (message.includes("leader not found")) return "leader";
  if (
    message.includes("econnreset") ||
    message.includes("socket") ||
    message.includes("connection")
  ) {
    return "connection";
  }
  return null;
}

export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? logInfo;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error: unknown) {
      const kind = classifyRetry(error);
      if (kind && attempt < maxRetries) {
        const backoffMs = Math.pow(2, attempt - 1) * RETRY_BASE_DELAY_MS;
        const reason = kind === "leader" ? "Leader error" : "Connection error";
        log(
          `⚠️  Weaviate ${reason} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`,
        );
        await sleep(backoffMs);
        continue;
      }

      throw error;
    }
  }
  throw new Error("Max retries exceeded");
}
