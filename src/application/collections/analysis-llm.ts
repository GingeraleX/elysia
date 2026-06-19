/**
 * The OpenAI-compatible LLM transport the analysis stage drives.
 *
 * Three concerns live here and nowhere else:
 *   - `resolveAvailableLocalEndpoint` — in local mode, probe the brain/OCR/
 *     flash slots in smartest-first order so ingestion stack mode (where the
 *     brain is not loaded) picks a slot that answers, without the caller
 *     having to know which slot the runtime currently keeps warm.
 *   - `callLLM` — build the request body, honour PROCESSING_MODE and the
 *     tenant settings, disable thinking mode for local Qwen3/DeepSeek so
 *     the model does not spend its whole token budget on a reasoning chain
 *     and return empty content.
 *   - The response shape after `content` is decoded — strip thinking via
 *     `stripThinkingFromLLMText`, fall back to `reasoning_content` for
 *     models that ignored /no_think.
 *
 * The orchestrator (`collection-analysis-service.ts`) reads a string back
 * from `callLLM`; it does not know which slot was live, which headers were
 * sent or whether the model put the answer in `content` or
 * `reasoning_content`. Keeping those decisions here means adding a new
 * local slot or a new thinking-model quirk is a change to this file only.
 */
import {
  LOCAL_BRAIN_URL,
  LOCAL_FLASH_URL,
  LOCAL_VISION_URL,
  resolveModelEndpoint,
} from "../../domain/inference/model-registry";
import { logInfo } from "../../shared/pipeline-logger";
import { stripThinkingFromLLMText } from "./llm-response-shape";

const LLM_TIMEOUT_MS = 60_000;

/**
 * A wire value is a record when it is a non-null object.
 *
 * The transport's own narrowing helper, kept identical in spirit to the
 * `isRecord` predicate the ingestion and preset modules already use — this
 * file's caller reads an OpenAI-shaped JSON body it does not own and the
 * alternative is `as Record<string, unknown>` on every probe, which the
 * suppression guard does not flag but which quietly re-widens every `unknown`.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Reads `choices[0].message`, or `undefined` on any miss along the way. */
function readFirstChoiceMessage(data: unknown): Record<string, unknown> | undefined {
  const top = isRecord(data) ? data : undefined;
  const choices = Array.isArray(top?.["choices"]) ? top["choices"] : undefined;
  const first = choices?.[0];
  const message = isRecord(first) ? first["message"] : undefined;
  return isRecord(message) ? message : undefined;
}

/** Reads a trimmed string field, or "" when the field is absent or not a string. */
function readString(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * True when a local llama-server port answers `/health`.
 *
 * Strips the `/chat/completions` suffix before probing so a caller that
 * built its endpoint URL by concatenating the two can hand this function
 * the same value it uses for the completion call.
 */
async function probeLocalPort(baseUrl: string): Promise<boolean> {
  try {
    const base = baseUrl.replace(/\/chat\/completions$/, "");
    const res = await fetch(`${base}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

interface ResolvedEndpoint {
  url: string;
  apiKey: string;
  model: string;
  provider: string;
}

/**
 * Local slot ordering: smartest first, so a brain-loaded build stays on the
 * brain and an ingestion-stack build falls through to flash without the
 * caller having to know which slot is warm.
 *
 * Falls back to the configured endpoint if none of the three probes answer
 * — better an LLM error we can see than a silent "empty summary".
 */
async function resolveAvailableLocalEndpoint(
  configuredEndpoint: ResolvedEndpoint,
): Promise<ResolvedEndpoint> {
  const slots: ReadonlyArray<{ url: string; label: string }> = [
    { url: LOCAL_BRAIN_URL, label: "brain:8081" },
    { url: LOCAL_VISION_URL, label: "ocr:8083" },
    { url: LOCAL_FLASH_URL, label: "flash:8082" },
  ];

  for (const slot of slots) {
    if (await probeLocalPort(slot.url)) {
      logInfo(
        `[CollectionAnalysis] resolveAvailableLocalEndpoint → ${slot.label} is live, using it`,
      );
      return { ...configuredEndpoint, url: slot.url };
    }
  }

  console.warn(
    "[CollectionAnalysis] resolveAvailableLocalEndpoint → no local slot responded, using configured endpoint",
  );
  return configuredEndpoint;
}

/**
 * POSTs one OpenAI-style chat-completion and returns the model's text.
 *
 * `settings` is a tenant's key/value configuration; the analysis pipeline
 * forwards whatever the caller has so the "cloud" vs "local" decision uses
 * the same rules as every other LLM call in the app. When `settings` is
 * undefined (the caller had no tenant config to hand, e.g. the fetch
 * failed), we still merge the env-level PROCESSING_MODE so a local build
 * does not silently reach out to a cloud provider.
 */
export async function callLLM(
  messages: { role: string; content: string }[],
  maxTokens = 512,
  settings?: Record<string, unknown>,
): Promise<string> {
  const envBase: Record<string, unknown> = {
    PROCESSING_MODE: process.env.PROCESSING_MODE ?? "cloud",
    LOCAL_MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE ?? process.env.MODEL_API_BASE,
    MODEL_API_BASE: process.env.MODEL_API_BASE,
    MODEL_API_KEY: process.env.MODEL_API_KEY,
  };
  const effectiveSettings: Record<string, unknown> = { ...envBase, ...(settings ?? {}) };

  let endpoint = resolveModelEndpoint("complex", effectiveSettings);
  const isLocalProvider = endpoint.provider === "local" || endpoint.provider === "ollama";
  if (isLocalProvider) {
    endpoint = await resolveAvailableLocalEndpoint(endpoint);
  }

  logInfo(
    `[CollectionAnalysis] callLLM → provider=${endpoint.provider} model=${endpoint.model} url=${endpoint.url} mode=${effectiveSettings.PROCESSING_MODE}`,
  );

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey) headers["Authorization"] = `Bearer ${endpoint.apiKey}`;

  // Prepend /no_think to the last user message to suppress the Qwen3/DeepSeek
  // thinking chain; llama-server ≥ b4500 honours the token, cloud APIs ignore
  // it, so it is safe to send unconditionally.
  const messagesWithNoThink = messages.map((m, i) =>
    i === messages.length - 1 && m.role === "user"
      ? { ...m, content: `/no_think\n${m.content}` }
      : m,
  );

  const res = await fetch(endpoint.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: endpoint.model,
      messages: messagesWithNoThink,
      max_tokens: maxTokens,
      temperature: 0.3,
      // Non-thinking models and cloud APIs silently ignore these keys, so
      // they are safe to include only for the local provider where they are
      // load-bearing.
      ...(isLocalProvider
        ? {
            enable_thinking: false,
            chat_template_kwargs: { enable_thinking: false },
            repetition_penalty: 1.15,
            frequency_penalty: 0.1,
          }
        : {}),
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    console.error(
      `[CollectionAnalysis] LLM HTTP ${res.status} from ${endpoint.provider}: ${errBody.slice(0, 200)}`,
    );
    throw new Error(`LLM endpoint (${endpoint.provider}) returned HTTP ${res.status}`);
  }
  // The response is a wire shape this function does not own; the caller only
  // consumes the extracted string. Reading through `unknown` keeps the
  // compiler honest about every probe without a cast.
  const data: unknown = await res.json();
  const choice = readFirstChoiceMessage(data);
  const rawContent = readString(choice, "content");
  const reasoning = readString(choice, "reasoning_content");

  let content = rawContent;
  // Thinking models may put the actual answer in reasoning_content when
  // /no_think is not honoured — fall back to that field if content is empty.
  if (!content && reasoning) {
    content = reasoning;
    logInfo(
      `[CollectionAnalysis] callLLM — content empty, using reasoning_content (${content.length} chars)`,
    );
  }
  logInfo(
    `[CollectionAnalysis] callLLM — raw content (${content.length} chars): ${content.slice(0, 300).replace(/\n/g, "↵")}`,
  );

  const stripped = stripThinkingFromLLMText(content);
  if (!stripped && !reasoning && content.length > 0) {
    console.warn(
      `[CollectionAnalysis] callLLM — stripping removed all content (${content.length} chars), returning empty`,
    );
  }
  const final = stripped;
  logInfo(`[CollectionAnalysis] callLLM ← ${final.length} chars`);
  return final;
}
