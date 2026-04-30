/**
 * Starter-question cache.
 *
 * A factory rather than a module-level Map: as a module-level Map it was
 * process-global, so a test could not start cold and a second instance could
 * not avoid sharing entries. The production instance lives in `starters.ts`.
 *
 * Suggestions only change when the tenant's data, the collection list or the UI
 * language does, so a freshly mounted chat reuses the last answer instead of
 * paying for another LLM round trip.
 */
const STARTER_CACHE_TTL_MS = 10 * 60_000;

export interface StarterCache {
  /** Cached starters for this key, or null when absent or past the TTL. */
  get(key: string): string[] | null;
  set(key: string, starters: string[]): void;
}

export function createStarterCache(ttlMs = STARTER_CACHE_TTL_MS): StarterCache {
  const entries = new Map<string, { at: number; starters: string[] }>();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (Date.now() - hit.at >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return hit.starters;
    },
    set(key, starters) {
      if (entries.size > 200) entries.clear();
      entries.set(key, { at: Date.now(), starters });
    },
  };
}
