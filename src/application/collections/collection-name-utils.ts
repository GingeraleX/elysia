/**
 * Weaviate class name sanitization utilities.
 *
 * Weaviate rules:
 *  - Must start with an UPPERCASE letter [A-Z]
 *  - May only contain [A-Za-z0-9_]
 *  - No leading underscores, no leading digits
 *
 * We apply the same logic on both backend (WS + REST handlers) and
 * expose the same regex to the frontend so the user sees the final
 * name before submitting.
 */

/**
 * Convert an arbitrary string (e.g. a filename without extension) into a
 * valid Weaviate class name.
 *
 * Steps:
 *  1. Replace any run of non-alphanumeric chars with a single underscore
 *  2. Strip leading underscores / digits
 *  3. Capitalise the first letter
 *  4. Truncate to 200 chars (Weaviate internal limit)
 *  5. Fallback to "Collection_<timestamp>" if result is empty
 */
export function toWeaviateClassName(raw: string): string {
  if (!raw || !raw.trim()) {
    return `Collection_${Date.now()}`;
  }

  let name = raw
    .trim()
    // Replace any run of characters that are NOT alphanumeric/underscore with a single _
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    // Strip leading underscores and digits (Weaviate rejects them)
    .replace(/^[_0-9]+/, "")
    // Truncate
    .slice(0, 200);

  if (!name) {
    return `Collection_${Date.now()}`;
  }

  // Capitalise the first letter (`charAt` is typed `string`, `name[0]` is not)
  name = name.charAt(0).toUpperCase() + name.slice(1);

  return name;
}
