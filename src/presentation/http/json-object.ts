/**
 * A JSON object read from an untrusted body.
 *
 * `null` means "not an object": arrays, scalars and primitives are refused
 * rather than reshaped. A TypeBox object schema cannot express this check the
 * way the routes need it — Elysia normalises a stray array into
 * `{ "0": … }` (and a number into `{}`) to satisfy the schema, so the caller
 * would write a mangled object instead of learning that its body was wrong.
 *
 * Use it where the body is a map of caller-chosen keys whose meaning the route
 * does not interpret (a metadata patch, config overrides). Where the fields are
 * known, declare them with `t.Object` and let the validated body speak for
 * itself: a wrong type there is already a 422.
 */
export function asJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const object: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) object[key] = entry;
  return object;
}
