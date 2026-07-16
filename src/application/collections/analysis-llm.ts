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
 *     models that ignored /no_think. The envelope around it is read by the
 *     shared model-answer reader, so this file does not cast its way in.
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
import { logInfo, logWarn } from "../../shared/pipeline-logger";
import { answerField, answerMessage } from "../llm/model-answer";
import { callModel } from "../llm/call-model";
import type { ModelCallKind } from "../../domain/trace";
import { stripThinkingFromLLMText } from "./llm-response-shape";

const LLM_TIMEOUT_MS = 60_000;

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

  logWarn(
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
  kind: ModelCallKind = "analysis",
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

  // Prepend /no_think to the last user message to suppress the Qwen3/DeepSeek
  // thinking chain; llama-server ≥ b4500 honours the token, cloud APIs ignore
  // it, so it is safe to send unconditionally.
  const messagesWithNoThink = messages.map((m, i) =>
    i === messages.length - 1 && m.role === "user"
      ? { ...m, content: `/no_think\n${m.content}` }
      : m,
  );

  const res = await callModel({
    kind,
    endpoint,
    body: {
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
    },
    timeoutMs: LLM_TIMEOUT_MS,
  });
  const message = answerMessage(res.json);
  const rawContent = answerField(message, "content").trim();
  const reasoning = answerField(message, "reasoning_content").trim();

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
    logWarn(
      `[CollectionAnalysis] callLLM — stripping removed all content (${content.length} chars), returning empty`,
    );
  }
  const final = stripped;
  logInfo(`[CollectionAnalysis] callLLM ← ${final.length} chars`);
  return final;
}
