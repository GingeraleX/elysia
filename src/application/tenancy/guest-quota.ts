/**
 * Guest message quota
 * ===================
 * Unauthenticated visitors get a fixed number of chat messages per day, counted
 * twice: once against their device fingerprint (sent by the frontend as
 * `user_id`) and once against the real client IP behind Cloudflare.
 *
 * Both buckets must be under the limit — a visitor who clears local storage gets
 * a fresh fingerprint but the same IP, and a visitor on a shared NAT gets a
 * shared IP budget. Neither check alone is sufficient.
 *
 * Storage is the GuestQuota table (one row per bucket per UTC day). If Postgres
 * is unreachable the counter degrades to an in-process map: the guest demo must
 * keep working, it just loses durability until the restart. A guest path that
 * hard-fails is worse than an unenforced cap.
 */

import {
  createQuotaStore,
  type QuotaStore,
} from "../../infrastructure/persistence/repositories/quota-repository";
import { logWarn } from "../../shared/pipeline-logger";

export interface QuotaDecision {
  allowed: boolean;
  /** Limit in force for this deployment. */
  limit: number;
  /** Highest count observed across the buckets we checked. */
  used: number;
  /** When the counters roll over (next UTC midnight, ISO-8601). */
  resetsAt: string;
  /** Which bucket tripped, when the request was refused. */
  scope: "device" | "ip" | "none";
}

const DEFAULT_LIMIT = 50;

function limitFromEnv(): number {
  const raw = parseInt(process.env.GUEST_DAILY_MESSAGE_LIMIT ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LIMIT;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function nextUtcMidnight(): string {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.toISOString();
}

/**
 * Fallback counter, used only when the table/DB is unavailable.
 *
 * Created per consumer rather than kept as a module singleton: the process-wide Map
 * made the fallback impossible to isolate, so a test (or a second instance) shared
 * counts with the running application. Production keeps one instance, created once
 * below; tests pass their own.
 */
export interface MemoryQuotaFallback {
  bump(bucket: string, day: string): number;
}

export function createMemoryQuotaFallback(): MemoryQuotaFallback {
  const counts = new Map<string, { day: string; count: number }>();
  return {
    bump(bucket, day) {
      const cur = counts.get(bucket);
      if (!cur || cur.day !== day) {
        counts.set(bucket, { day, count: 1 });
        return 1;
      }
      cur.count += 1;
      // Bound the map: a long-running process with rotating fingerprints would
      // otherwise grow without limit.
      if (counts.size > 5000) {
        for (const [k, v] of counts) if (v.day !== day) counts.delete(k);
      }
      return cur.count;
    },
  };
}

/** The instance the application uses. Tests inject their own instead. */
const defaultFallback = createMemoryQuotaFallback();

async function bumpDb(store: QuotaStore, bucket: string, day: string): Promise<number> {
  return store.bump(bucket, day);
}

async function bump(
  store: QuotaStore | undefined,
  fallback: MemoryQuotaFallback,
  bucket: string,
  day: string,
): Promise<number> {
  if (store) {
    try {
      return await bumpDb(store, bucket, day);
    } catch (err) {
      // Table missing (migration not applied yet) or DB down — keep serving.
      logWarn(`[guest-quota] DB counter unavailable, using memory: ${(err as Error).message}`);
    }
  }
  return fallback.bump(bucket, day);
}

/** Cheap housekeeping: drop rows from previous days. Best-effort, never throws. */
async function prune(store: QuotaStore | undefined, day: string): Promise<void> {
  if (!store) return;
  try {
    await store.deleteOtherDays(day);
  } catch {
    /* non-fatal */
  }
}

function clientIpFrom(headers: Headers | undefined | null): string {
  if (!headers) return "";
  // Cloudflare is in front of enviria.it; Apache forwards both.
  const raw =
    headers.get("cf-connecting-ip") ||
    headers.get("x-real-ip") ||
    (headers.get("x-forwarded-for") || "").split(",")[0] ||
    "";
  return raw.trim();
}

let callsSincePrune = 0;

/**
 * Atomically consume one guest message.
 *
 * @param opts.quotaStore  Counter store; omitted paths fall back to memory
 * @param opts.fallback    Fallback counter for when the store is unavailable;
 *                         the process default unless injected
 * @param opts.fingerprint Device fingerprint the frontend sends as `user_id`
 * @param opts.ip          Real client IP (see {@link headersToIp})
 */
export async function consumeGuestMessage(opts: {
  quotaStore?: QuotaStore;
  fallback?: MemoryQuotaFallback;
  fingerprint?: string;
  ip?: string;
}): Promise<QuotaDecision> {
  const fallback = opts.fallback ?? defaultFallback;
  const limit = limitFromEnv();
  const day = todayUtc();
  const resetsAt = nextUtcMidnight();

  const buckets: Array<{ scope: "device" | "ip"; key: string }> = [];
  const fp = (opts.fingerprint ?? "").trim();
  const ip = (opts.ip ?? "").trim();
  if (fp) buckets.push({ scope: "device", key: `dev:${fp}` });
  if (ip) buckets.push({ scope: "ip", key: `ip:${ip}` });

  // Nothing to attribute the request to: allow, but say so loudly in the log.
  if (buckets.length === 0) {
    logWarn("[guest-quota] no fingerprint and no IP — request not counted");
    return { allowed: true, limit, used: 0, resetsAt, scope: "none" };
  }

  let used = 0;
  let tripped: "device" | "ip" | "none" = "none";

  for (const b of buckets) {
    const count = await bump(opts.quotaStore ?? createQuotaStore(), fallback, b.key, day);
    if (count > used) used = count;
    if (count > limit && tripped === "none") tripped = b.scope;
  }

  if (++callsSincePrune >= 50) {
    callsSincePrune = 0;
    void prune(opts.quotaStore ?? createQuotaStore(), day);
  }

  return { allowed: tripped === "none", limit, used, resetsAt, scope: tripped };
}

/** Extract the client IP from any Headers-like object (Elysia request headers). */
export function clientIp(headers: unknown): string {
  try {
    if (!headers) return "";
    const maybe = headers as { get?: (key: string) => string | null };
    if (typeof maybe.get === "function") return clientIpFrom(headers as Headers);
    const h = headers as Record<string, string | undefined>;
    return (
      h["cf-connecting-ip"] ||
      h["x-real-ip"] ||
      (h["x-forwarded-for"] || "").split(",")[0] ||
      ""
    ).trim();
  } catch {
    return "";
  }
}
