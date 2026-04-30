/**
 * Host of a provider's endpoint — "" for providers without a fixed URL (azure).
 *
 * Split out of `routes/api.ts` because two of the control-plane modules ask the
 * same question; a copy in each would be two answers to "where does this
 * provider live?".
 */

import { PROVIDER_URLS } from "../../../domain/inference/model-registry";

export function providerHost(provider: string): string {
  const url = PROVIDER_URLS[provider];
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}
