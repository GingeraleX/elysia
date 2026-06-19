/**
 * Auxiliary LLM calls.
 *
 * The suggestion and title routes ask the tenant's configured base model for
 * short text, so they all need the same three things: the endpoint the tenant
 * actually resolves to, a call that tolerates a reasoning model's empty
 * `content`, and a stripper for the chain-of-thought those models emit.
 */
import { resolveModelEndpoint } from "../../../domain/inference/model-registry";
import { stripThinkingBlocks } from "../../../application/ingestion/ingestion-engine";
import type { Locale } from "../../../domain/locales";
import { logInfo } from "../../../shared/pipeline-logger";
import type { ConfigPort, TenantPort } from "../route-deps";

/**
 * Native language names for the "Respond in <Language>" LLM instruction.
 * Models follow the endonym (e.g. "Italiano") more reliably than the
 * English exonym for non-English targets.
 */
export const LOCALE_NATIVE_NAMES: Record<Locale, string> = {
  en: "English",
  it: "Italiano",
  de: "Deutsch",
  fr: "français",
  es: "español",
  pt: "português",
  ja: "日本語",
  nl: "Nederlands",
  sv: "svenska",
  zh: "中文",
};

// ─────────────────────────────────────────────────────────────────────────────
// LLM call helper — used by follow_up_suggestions, title, and debug routes.
// Uses resolveModelEndpoint so the user's configured base model (cloud or local,
// with its correct URL and API key) is always used — not hardcoded local router.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extended thinking stripper: handles XML tags AND plain-text reasoning headings.
 * Used for suggestion/title LLM outputs where models may emit chain-of-thought.
 */
function stripAllThinking(text: string): string {
  // XML <think>/<thinking>/<|channel>thought
  let out = stripThinkingBlocks(text);

  // 2. Plain-text reasoning headings (Qwen3 / DeepSeek without /no_think)
  const THINK_HEADING_RE =
    /^[\s*#]*(Thinking(?: Process)?:|Analyze the Request:|Analyze the Input(?: Data)?:|Chain of Thought:|Reasoning:|Observations?:|Step \d+:|Now,? let(?:'s| me)|Let(?:'s| me) (?:analyze|think|break)|Consider(?:ing)?:|Given the above|Based on the|Summary of [Tt]hinking:|Final [Aa]nswer:|Role:|Task:|Content Requirements?:|Constraints?:|Input Data:|Output Format:|Instructions?:)/im;

  let iterations = 0;
  let m = THINK_HEADING_RE.exec(out);
  while (m && iterations++ < 20) {
    const headingEnd = m.index + m[0].length;
    const after = out.slice(headingEnd);
    const boundaryIdx = after.search(/\n{2,}\S/);
    if (boundaryIdx !== -1) {
      out = (out.slice(0, m.index) + out.slice(headingEnd + boundaryIdx)).trim();
    } else {
      out = out.slice(0, m.index).trim();
      break;
    }
    m = THINK_HEADING_RE.exec(out);
  }
  return out;
}

export async function callLLM(
  messages: { role: string; content: string }[],
  settings?: Record<string, unknown>,
  timeoutMs = 15_000,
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
  const res = await fetch(ep.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}),
    },
    body: JSON.stringify({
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
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(
      `[callLLM] HTTP ${res.status} from ${ep.provider} (${ep.url}): ${body.slice(0, 300)}`,
    );
    throw new Error(`LLM ${ep.provider} returned ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const choice = data?.choices?.[0]?.message;

  // Some thinking models (Qwen3, DeepSeek-R1) put output in reasoning_content and
  // leave content="" when they don't honour /no_think. Use reasoning as fallback.
  let text: string = choice?.content?.trim() ?? "";
  if (!text && choice?.reasoning_content) {
    text = choice.reasoning_content.trim();
    logInfo(`[callLLM] content was empty, using reasoning_content (${text.length} chars)`);
  }

  logInfo(
    `[callLLM] raw response (${text.length} chars): ${text.slice(0, 200).replace(/\n/g, "↵")}`,
  );
  const stripped = stripAllThinking(text);
  logInfo(
    `[callLLM] after stripping (${stripped.length} chars): ${stripped.slice(0, 200).replace(/\n/g, "↵")}`,
  );
  return stripped;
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
