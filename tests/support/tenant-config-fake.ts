/**
 * A fake Weaviate client for the TenantConfig collection.
 *
 * The store's tests need to see what it would write and to decide what it
 * reads. A fake that records both is the cheapest way to do that offline, and
 * it is shared rather than copied: two copies of a fake drift, and a test that
 * asserts against a fake the production code does not use proves nothing.
 */

export interface StoredRow {
  /** The object's own uuid — what deletes and updates address. */
  uuid: string;
  properties: Record<string, unknown>;
}

export interface TenantConfigRecorder {
  filters: Array<[string, unknown]>;
  queries: Array<Record<string, unknown>>;
  inserts: Array<Record<string, unknown>>;
  updates: Array<{ id: string; properties: Record<string, unknown> }>;
  deletes: string[];
}

/** The mutable state a fake client reads from. */
export interface TenantConfigFixture {
  rows: StoredRow[];
  recorder: TenantConfigRecorder;
}

/** A recorder with nothing recorded yet. */
export function createTenantConfigRecorder(): TenantConfigRecorder {
  return { filters: [], queries: [], inserts: [], updates: [], deletes: [] };
}

/** A fresh fixture: no rows, nothing recorded. */
export function createTenantConfigFixture(): TenantConfigFixture {
  return { rows: [], recorder: createTenantConfigRecorder() };
}

/**
 * The fake client.
 *
 * It answers `fetchObjects` from the fixture's rows, honouring the limit it
 * was asked for and the `after` cursor it was given — which is all the
 * pagination the store's read path and the boot sweep need.
 *
 * The filters are combined with AND, the way the store builds them: a scoped
 * read asks for the config id AND the tenant, and a fake that honoured only
 * the last one would answer for a config of the wrong tenant. The push is
 * recorded because a test asserts on the filter the store built.
 */
export function makeTenantConfigClient(fixture: TenantConfigFixture) {
  // The filters of the query being built. They are collected as the caller
  // pushes them — the filter argument is evaluated before `fetchObjects` runs
  // — and consumed by that query.
  let pending: Array<[string, unknown]> = [];

  return {
    collections: {
      get: (_name: string) => ({
        filter: {
          byProperty: (property: string) => ({
            equal: (value: unknown) => {
              fixture.recorder.filters.push([property, value]);
              pending.push([property, value]);
              return { property, value };
            },
          }),
        },
        query: {
          fetchObjects: async (
            options: { limit?: number; after?: string; filters?: unknown } = {},
          ) => {
            fixture.recorder.queries.push(options);
            const filters = pending;
            pending = [];

            let found = fixture.rows;
            if (options.filters !== undefined) {
              found = found.filter((row) =>
                filters.every(([property, value]) => row.properties[property] === value),
              );
            }

            // `after` is the cursor: the page starts at the row after it.
            if (options.after !== undefined) {
              const index = found.findIndex((row) => row.uuid === options.after);
              found = index >= 0 ? found.slice(index + 1) : [];
            }

            return {
              objects: options.limit === undefined ? found : found.slice(0, options.limit),
            };
          },
        },
        data: {
          insert: async (object: { properties: Record<string, unknown> }) => {
            fixture.recorder.inserts.push(object.properties);
            return "new-uuid";
          },
          update: async (object: { id: string; properties: Record<string, unknown> }) => {
            fixture.recorder.updates.push(object);
            return object;
          },
          deleteById: async (id: string) => {
            fixture.recorder.deletes.push(id);
            return true;
          },
        },
      }),
    },
  };
}
