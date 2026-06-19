import { describe, expect, it } from "bun:test";
import { createTreeConfigStore, peekTreeConfig } from "../../src/presentation/routes/tree-config";
import { createStarterCache } from "../../src/presentation/routes/util/starter-cache";
import {
  consumeGuestMessage,
  createMemoryQuotaFallback,
} from "../../src/application/tenancy/guest-quota";
import type { QuotaStore } from "../../src/infrastructure/persistence/repositories/quota-repository";
import { defaultBackendConfig } from "../../src/domain/config/defaults";

/**
 * The three caches that used to be module-scope singletons.
 *
 * Each was a `Map`/`Set` at module level, so every mount of a route shared whatever
 * the process had accumulated: a test could not start from an empty cache, a test
 * that filled one changed the next, and two instances of the app could not have
 * separate state. They are factories now, with the production instance created once
 * at module load, so the behaviour below is only possible because the state is
 * per-instance. Reverting any one factory to a singleton makes the matching case
 * fail — the two stores would be the same object and would see each other's writes.
 */

/** A tree config carrying a recognisable name, built by the real factory. */
const config = (name: string) => ({ ...defaultBackendConfig("tree_config"), name });

/** A store that always fails, so the guest counter must use its fallback. */
const brokenStore: QuotaStore = {
  bump: () => Promise.reject(new Error("db unavailable")),
  deleteOtherDays: async () => undefined,
};

describe("tree config store", () => {
  it("keeps per-conversation state out of other stores", () => {
    const a = createTreeConfigStore();
    const b = createTreeConfigStore();

    a.set("user:conv", config("A"));
    a.markOverridden("user:conv");

    expect(a.get("user:conv")?.name).toBe("A");
    expect(a.has("user:conv")).toBe(true);
    expect(a.isOverridden("user:conv")).toBe(true);

    // The whole point: a second store is a second conversation space.
    expect(b.has("user:conv")).toBe(false);
    expect(b.get("user:conv")).toBeUndefined();
    expect(b.isOverridden("user:conv")).toBe(false);
  });

  it("only supersedes the Settings config once the chat panel saved", () => {
    const store = createTreeConfigStore();
    store.set("u:c", config("seeded"));

    // Seeded by a plain view: the chat still inherits Settings.
    expect(peekTreeConfig("u", "c", store)).toBeNull();

    store.markOverridden("u:c");
    expect(peekTreeConfig("u", "c", store)?.name).toBe("seeded");

    store.clearOverride("u:c");
    expect(peekTreeConfig("u", "c", store)).toBeNull();
  });
});

describe("starter cache", () => {
  it("returns entries until the TTL lapses, per instance", () => {
    const cache = createStarterCache(60_000);
    const other = createStarterCache(60_000);

    expect(cache.get("k")).toBeNull();
    cache.set("k", ["one"]);
    expect(cache.get("k")).toEqual(["one"]);
    expect(other.get("k")).toBeNull();
  });

  it("expires on its own TTL rather than the caller's clock check", () => {
    const cache = createStarterCache(0);
    cache.set("k", ["stale"]);
    expect(cache.get("k")).toBeNull();
  });
});

describe("guest quota fallback", () => {
  it("counts independently per instance when the DB is down", async () => {
    const first = createMemoryQuotaFallback();
    const second = createMemoryQuotaFallback();

    const opts = { quotaStore: brokenStore, fingerprint: "device-1" };
    const one = await consumeGuestMessage({ ...opts, fallback: first });
    const two = await consumeGuestMessage({ ...opts, fallback: second });

    // Both see their first message: the counters do not share a bucket.
    expect(one.used).toBe(1);
    expect(two.used).toBe(1);
    expect(one.allowed).toBe(true);

    const three = await consumeGuestMessage({ ...opts, fallback: first });
    expect(three.used).toBe(2);
    expect(two.used).toBe(1);
  });

  it("falls back to memory instead of refusing when the store throws", async () => {
    const fallback = createMemoryQuotaFallback();
    const decision = await consumeGuestMessage({
      quotaStore: brokenStore,
      fallback,
      ip: "203.0.113.7",
    });
    expect(decision.allowed).toBe(true);
    expect(decision.used).toBe(1);
    expect(decision.scope).toBe("none");
  });
});
