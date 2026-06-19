/**
 * Lower-cased message of an unknown thrown value, for retry classification.
 * Both the schema pass and the service's retry loop match on substrings
 * ("leader not found", "connection"), so they must read the failure the same way.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.toLowerCase();
  return String(error ?? "").toLowerCase();
}
