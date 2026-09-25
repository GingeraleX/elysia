/**
 * Strict JSON shape guards shared by the ERP read and write boundaries.
 *
 * Untrusted input must not smuggle prototypes, accessors, symbols or
 * non-enumerable overrides past the parser. These check that a value is plain
 * JSON before any field is read, so the read query and the write query hold
 * incoming data to one rule rather than two copies that can drift.
 */

/** A JSON scalar: null, boolean, a bounded string, or a finite number. */
export function isJsonScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.length <= 2000) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** A dense, plain JSON array of at most `maximum` data elements. */
export function isJsonArray(value: unknown, maximum: number): value is unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maximum ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, "value"))
      return false;
  }
  return true;
}

/** A plain JSON object: Object.prototype, string keys, enumerable data only. */
export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return false;
  return !Reflect.ownKeys(value).some((key) => {
    if (typeof key !== "string") return true;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return !descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, "value");
  });
}
