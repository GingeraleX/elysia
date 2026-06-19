/**
 * The caller's first tenant id, or null when they belong to none.
 *
 * Every config route needs exactly this: the tenant is a property of the
 * membership list, and `userTenants[0].tenant_id` is `string | undefined`
 * under noUncheckedIndexedAccess even right after a length check.
 * Returning null lets each route keep its own refusal shape.
 *
 * Extracted from `user-config.ts` so the read and write factories can
 * share it without one importing the other (the aggregator pattern that
 * the api.ts and util.ts splits already rejected).
 */
export function firstTenantId(
  userTenants: ReadonlyArray<{ tenant_id?: string }> | undefined,
): string | null {
  const [first] = userTenants ?? [];
  return first?.tenant_id ?? null;
}
