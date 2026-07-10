/**
 * Which model re-ranks, per stack, and where the cloud call goes.
 *
 * A re-ranker is the tenant's choice, exactly like the embedder: the cloud
 * stack asks a hosted API, the local stack runs a cross-encoder on the box.
 * The two stacks therefore have their own setting — the contract's
 * `RERANK_MODEL_KEYS`, so the picker and this resolver cannot spell the key
 * differently — and their own list in the picker.
 *
 * The list itself lives with the picker (`frontend/.../models/data/option-lists.ts`),
 * because the backend does not choose: it passes the tenant's model id through
 * to the provider. The same is true of the OCR slot.
 *
 * Weaviate cannot re-rank for us: the client exposes no re-rank query option
 * and the collections are created with `vectorizer: "none"`, so the second
 * half of retrieval is ours to run.
 */

import { RERANK_MODEL_KEYS } from "@enviria/contracts";
import { ONLINE_CONFIG, type ProcessingMode } from "./modes";
import { canonicalProvider, resolveProviderApiKey, type ModelEndpoint } from "./endpoints";

/** Providers whose API can re-rank. */
const RERANK_PROVIDER_URLS: Record<string, string> = {
  arcanode: "https://llm.arcanode.io/v1/rerank",
};

/**
 * Why a hosted re-ranker cannot be built.
 *
 * - `no-endpoint` — the provider has no re-rank API to call;
 * - `no-credential` — there is no key to call it with.
 *
 * Two reasons rather than one absence: they are problems with different fixes —
 * another provider, or another key — and a re-ranker that cannot run has to say
 * which one it is.
 */
export type RerankRefusal = "no-endpoint" | "no-credential";

/**
 * Where the hosted re-rank call goes — or why it cannot go anywhere.
 */
export type RerankEndpoint =
  { endpoint: ModelEndpoint } | { refusal: RerankRefusal; provider: string };

/**
 * A setting that names something, or nothing when it is absent or empty.
 */
function namedSetting(settings: Record<string, unknown> | undefined, key: string): string | null {
  const value = settings?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * The re-ranker this tenant picked for a stack, or none.
 *
 * `null` means re-ranking is off: the setting is empty, or the tenant never
 * chose one. The hybrid order then stands, which is what the retrieval did
 * before re-ranking existed.
 */
export function resolveRerankModel(
  mode: ProcessingMode,
  settings?: Record<string, unknown>,
): string | null {
  const key = mode === "local" ? RERANK_MODEL_KEYS.local : RERANK_MODEL_KEYS.cloud;
  return namedSetting(settings, key);
}

/**
 * Where the hosted re-rank call goes, or why it cannot go anywhere.
 *
 * The model is the caller's to resolve: the local stack needs it too, and
 * resolving it twice is how the two stacks' answers could drift apart.
 *
 * The refusals are named because they are different problems with different
 * fixes: a provider with no re-rank API needs another provider, and a missing
 * credential needs a key. One absence for both is what made a misconfigured
 * re-ranker look like a turn that simply did not re-rank.
 */
export function resolveCloudRerankEndpoint(
  model: string,
  settings?: Record<string, unknown>,
): RerankEndpoint {
  const provider = canonicalProvider(
    namedSetting(settings, "CLOUD_BASE_PROVIDER") ?? ONLINE_CONFIG.BASE_PROVIDER,
  );
  const url = RERANK_PROVIDER_URLS[provider];
  if (!url) return { refusal: "no-endpoint", provider };

  const apiKey = resolveProviderApiKey(provider, settings);
  if (!apiKey) return { refusal: "no-credential", provider };

  return { endpoint: { url, apiKey, model, provider } };
}
