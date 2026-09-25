import type { WeaviateQueryPort } from "../../../src/infrastructure/weaviate/tenant-repository";

/**
 * One Weaviate collection in memory.
 *
 * The repositories talk to Weaviate through the v3 collection API, so a test
 * that drives one needs a client that answers `collections.get(name)` with
 * something. This is that something: the rows in a list, the filters evaluated
 * offline, and every insert and delete recorded so a test can read back what
 * was written.
 *
 * It answers every collection name with the same rows, so one instance stands
 * for one collection — a test that needs two gives each its own.
 */

interface StoredRow {
  /** The object's own uuid — what deletes address. */
  uuid: string;
  properties: Record<string, unknown>;
}

/**
 * A filter as the client builds it: a single operand is `{property, value}`,
 * and `Filters.and(...)` wraps operands in `{operator: "And", filters: [...]}`.
 */
interface FakeFilter {
  property?: string;
  value?: unknown;
  operator?: string;
  filters?: FakeFilter[];
}

function matches(row: StoredRow, filter: FakeFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.operator === "And") {
    return (filter.filters ?? []).every((operand) => matches(row, operand));
  }
  return row.properties[filter.property as string] === filter.value;
}

/**
 * The page the server serves when a query names none.
 *
 * Weaviate's gRPC search defaults to 25 rows, and a `fetchObjects` with no limit
 * inherits it silently. The fake used to return everything, so the read that
 * truncated an account's history at 25 passed every test written against it.
 * The default is modelled here so the same read fails here too.
 */
const SERVER_DEFAULT_LIMIT = 25;

/** A sort as `new Sorting().byProperty(...)` builds it. */
interface FakeSort {
  sorts: { property: string; ascending: boolean }[];
}

function compare(a: StoredRow, b: StoredRow, sort: FakeSort): number {
  for (const { property, ascending } of sort.sorts) {
    const left = String(a.properties[property] ?? "");
    const right = String(b.properties[property] ?? "");
    if (left === right) continue;
    return (left < right ? -1 : 1) * (ascending ? 1 : -1);
  }
  return 0;
}

export class MemoryCollection {
  /** Every row written, in order. */
  inserts: Record<string, unknown>[] = [];
  /** Every object uuid deleted, in order. */
  deletes: string[] = [];

  /** The rows as they stand, in insertion order. */
  private rows: StoredRow[] = [];
  private nextObjectUuid = 1;

  /** The port the repository is wired against. */
  port(): WeaviateQueryPort {
    return {
      v3: async () => this.client() as never,
      retry: async <T>(fn: () => Promise<T>) => fn(),
    };
  }

  /**
   * Put a row straight into the store, with the fields the test names.
   *
   * A list test needs rows it can order, and the repository stamps every save
   * with the current millisecond — so a history written through it all ties.
   * Seeding is how a test says "this one is older" without waiting.
   */
  async seed(properties: Record<string, unknown>): Promise<void> {
    await this.client().collections.get("").data.insert({ properties });
  }

  private client() {
    return {
      collections: {
        get: (_name: string) => ({
          filter: {
            byProperty: (property: string) => ({
              equal: (value: unknown) => ({ property, value }),
            }),
          },
          query: {
            fetchObjects: async (
              options: {
                filters?: FakeFilter;
                limit?: number;
                offset?: number;
                sort?: FakeSort;
              } = {},
            ) => {
              const found = this.rows.filter((row) => matches(row, options.filters));
              const ordered = options.sort
                ? [...found].sort((a, b) => compare(a, b, options.sort as FakeSort))
                : found;
              const from = options.offset ?? 0;
              const size = options.limit ?? SERVER_DEFAULT_LIMIT;
              return { objects: ordered.slice(from, from + size) };
            },
          },
          aggregate: {
            overAll: async (options: { filters?: FakeFilter } = {}) => ({
              totalCount: this.rows.filter((row) => matches(row, options.filters)).length,
            }),
          },
          data: {
            insert: async (object: { properties: Record<string, unknown> }) => {
              this.inserts.push(object.properties);
              const uuid = `obj-${this.nextObjectUuid++}`;
              this.rows.push({ uuid, properties: object.properties });
              return uuid;
            },
            deleteById: async (id: string) => {
              this.deletes.push(id);
              this.rows = this.rows.filter((row) => row.uuid !== id);
              return true;
            },
            deleteMany: async (filter: FakeFilter) => {
              const doomed = this.rows.filter((row) => matches(row, filter));
              for (const row of doomed) this.deletes.push(row.uuid);
              this.rows = this.rows.filter((row) => !matches(row, filter));
              return { matches: doomed.length, successful: doomed.length, failed: 0 };
            },
          },
        }),
      },
    };
  }
}
