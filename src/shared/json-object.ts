/**
 * Reading a JSON object out of an untrusted value.
 *
 * `null` means "not an object": arrays, scalars and primitives are refused
 * rather than reshaped. A TypeBox object schema cannot express this check the
 * way the routes need it — Elysia normalises a stray array into `{ "0": … }`
 * (and a number into `{}`) to satisfy the schema, so the caller would write a
 * mangled object instead of learning that its body was wrong.
 *
 * Use it where the value is a map of caller-chosen keys whose meaning the
 * reader does not interpret (a metadata patch, config overrides, a model's
 * JSON answer). Where the fields are known, declare them with `t.Object` and
 * let the validated body speak for itself: a wrong type there is already a 422.
 *
 * It lives in `shared/` because it is about values, not about HTTP: the routes,
 * the domain and the model-answer reader all need the same check.
 */

/** True when the value is a JSON object — not an array, not a scalar. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The entries of a JSON object, or null when the value is not one. */
export function asJsonObject(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;

  const object: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) object[key] = entry;
  return object;
}
