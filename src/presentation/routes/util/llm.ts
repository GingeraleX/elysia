/**
 * Auxiliary LLM calls.
 *
 * The suggestion and title routes ask the tenant's configured base model for
 * short text. The transport is the pipeline's (`callModel`): one place owns the
 * headers, the body, the deadline and the failure mapping, so an auxiliary call
 * and a chat turn reach a model the same way. This module adds endpoint
 * resolution for a user (guests fall back to the showcase tenant) and the local
 * thinking-mode switches on top.
 */
import { resolveModelEndpoint } from "../../../domain/inference/model-registry";
import { callModel } from "../../../application/llm/call-model";
import { answerField, answerMessage } from "../../../application/llm/model-answer";
import type { ModelCallKind } from "../../../domain/trace";
import { logInfo } from "../../../shared/pipeline-logger";
import type { ConfigPort, TenantPort } from "../route-deps";
import { peekApiTimeout } from "../system-config-seed";

// ─────────────────────────────────────────────────────────────────────────────
// LLM call helper — used by follow_up_suggestions, title, and debug routes.
// Uses resolveModelEndpoint so the user's configured base model (cloud or local,
// with its correct URL and API key) is always used — not hardcoded local router.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Call the tenant's base model for a short auxiliary answer.
 *
 * The transport is the pipeline's `callModel`; this adds endpoint resolution and
 * the local thinking-mode switches. The text is returned as it stands: each
 * caller extracts what it needs with its own parser (`parseQuestionList` for
 * suggestions, `sanitizeTitle` for titles). Stripping a reasoning chain here
 * would destroy a question list, so the purpose-specific parser — not a generic
 * stripper — is what keeps a chatty model's preamble out of the UI.
 */
export async function callLLM(
  messages: { role: string; content: string }[],
  settings?: Record<string, unknown>,
  timeoutMs = peekApiTimeout(),
  kind: ModelCallKind = "suggestions",
): Promise<string> {
  // Merge env-level defaults UNDER user settings so PROCESSING_MODE=local in .env
  // is honoured when the user config can't be loaded from Weaviate.
  const envBase: Record<string, unknown> = {
    PROCESSING_MODE: process.env.PROCESSING_MODE || "cloud",
    LOCAL_MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE || process.env.MODEL_API_BASE,
    MODEL_API_BASE: process.env.MODEL_API_BASE,
    MODEL_API_KEY: process.env.MODEL_API_KEY,
  };
  const effectiveSettings: Record<string, unknown> = { ...envBase, ...(settings ?? {}) };
  // Base (fast/cheap) model — suggestions and titles are cheap tasks
  const ep = resolveModelEndpoint("base", effectiveSettings);

  logInfo(
    `[callLLM] url=${ep.url} model=${ep.model} provider=${ep.provider} mode=${effectiveSettings.PROCESSING_MODE}`,
  );

  const isLocalProvider = ep.provider === "local" || ep.provider === "ollama";
  const res = await callModel({
    kind,
    endpoint: ep,
    body: {
      model: ep.model,
      messages,
      max_tokens: 256,
      temperature: 0.5,
      // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500)
      ...(isLocalProvider
        ? {
            enable_thinking: false,
            chat_template_kwargs: { enable_thinking: false },
            repetition_penalty: 1.15,
            frequency_penalty: 0.1,
          }
        : {}),
    },
    timeoutMs,
  });

  const message = answerMessage(res.json);
  // Some thinking models (Qwen3, DeepSeek-R1) put output in reasoning_content and
  // leave content="" when they don't honour /no_think. Use reasoning as fallback.
  let text = answerField(message, "content").trim();
  if (!text) {
    text = answerField(message, "reasoning_content").trim();
    if (text)
      logInfo(`[callLLM] content was empty, using reasoning_content (${text.length} chars)`);
  }

  logInfo(
    `[callLLM] raw response (${text.length} chars): ${text.slice(0, 200).replace(/\n/g, "↵")}`,
  );
  return text;
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Load the settings that drive endpoint resolution for a user.
 * Guests carry only a device fingerprint, so resolveTenantForUser() falls back
 * to the showcase tenant — without it a guest in local mode would resolve to
 * the dead temp_router default and fail with ECONNREFUSED.
 */
export async function loadSettingsForUser(
  weaviateService: (ConfigPort & TenantPort) | undefined,
  user_id?: string,
): Promise<Record<string, unknown> | undefined> {
  if (!weaviateService || !user_id) return undefined;
  try {
    const tenantId = await weaviateService.resolveTenantForUser(user_id);
    if (!tenantId) return undefined;
    const configs = await weaviateService.getTenantConfigs(tenantId);
    const defaultCfg =
      configs.find((c: { is_default?: boolean; uuid?: string }) => c.is_default) || configs[0];
    if (defaultCfg?.uuid) {
      const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
      return loaded?.backend?.settings as Record<string, unknown> | undefined;
    }
  } catch {
    /* use defaults */
  }
  return undefined;
}
