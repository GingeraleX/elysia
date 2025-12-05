/**
 * Utility Routes
 * Mirrors: elysia/api/routes/utils.py
 */
import { Elysia, t } from "elysia";
import { resolveModelEndpoint, LOCAL_ROUTER_BASE_URL, isArcanodeProvider } from "../services/modelRegistry";
import { WeaviateService } from "../weaviate/service";
import { stripThinkingBlocks } from "../services/ingestion/IngestionEngine";

// ─────────────────────────────────────────────────────────────────────────────
// NER helpers — regex-based port of elysia/api/utils/ner.py (no spaCy dep)
// ─────────────────────────────────────────────────────────────────────────────

/** Words that are almost certainly not content nouns */
const STOP_WORDS = new Set([
  "a","an","the","and","or","but","in","on","at","to","for","of","with","by",
  "from","up","about","into","through","during","is","are","was","were","be",
  "been","being","have","has","had","do","does","did","will","would","could",
  "should","may","might","shall","can","need","dare","ought","used","i","you",
  "he","she","it","we","they","what","which","who","this","that","these","those",
  "am","if","as","so","my","your","his","her","its","our","their","me","him","us",
  "them","not","no","nor","very","just","also","more","than","then","when","where",
  "how","why","all","each","every","both","few","more","most","some","such","only",
]);

/**
 * Lightweight NER — capitalised multi-word sequences → entity_spans
 * Content nouns (words not in stop-list, length ≥ 3) → noun_spans
 * Returns [startChar, endChar] pairs (char-offset, exclusive end — matches spaCy).
 */
function runNer(text: string): { entity_spans: [number, number][]; noun_spans: [number, number][] } {
  const entity_spans: [number, number][] = [];
  const noun_spans: [number, number][] = [];

  // Entity regex: one or more consecutive Title-Case words (ignores sentence-start caps)
  // Only flags multi-word sequences OR ALL-CAPS abbreviations (≥2 chars)
  const entityRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|[A-Z]{2,})\b/g;
  let m: RegExpExecArray | null;
  while ((m = entityRe.exec(text)) !== null) {
    entity_spans.push([m.index, m.index + m[0].length]);
  }

  // Noun heuristic: words ≥3 chars not in stop list, any case
  const wordRe = /\b([a-zA-Z]{3,})\b/g;
  while ((m = wordRe.exec(text)) !== null) {
    const word = m[1].toLowerCase();
    if (!STOP_WORDS.has(word)) {
      noun_spans.push([m.index, m.index + m[1].length]);
    }
  }

  return { entity_spans, noun_spans };
}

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
  const THINK_HEADING_RE = /^[\s\*#]*(Thinking(?: Process)?:|Analyze the Request:|Analyze the Input(?: Data)?:|Chain of Thought:|Reasoning:|Observations?:|Step \d+:|Now,? let(?:'s| me)|Let(?:'s| me) (?:analyze|think|break)|Consider(?:ing)?:|Given the above|Based on the|Summary of [Tt]hinking:|Final [Aa]nswer:|Role:|Task:|Content Requirements?:|Constraints?:|Input Data:|Output Format:|Instructions?:)/im;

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

async function callLLM(
  messages: { role: string; content: string }[],
  settings?: Record<string, unknown>,
  timeoutMs = 15_000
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

  console.info(`[callLLM] url=${ep.url} model=${ep.model} provider=${ep.provider} mode=${effectiveSettings.PROCESSING_MODE}`);

  // Arcanode's offline target is llama.cpp on our own box, so it belongs with the
  // other self-hosted providers here: the anti-repetition penalties matter for Qwen.
  // Verified against the gateway — it forwards enable_thinking/chat_template_kwargs/
  // repetition_penalty and ignores anything it does not understand.
  const isLocalProvider = ep.provider === "local" || ep.provider === "ollama" || isArcanodeProvider(ep.provider);
  const res = await fetch(ep.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ep.apiKey ? { "Authorization": `Bearer ${ep.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: ep.model,
      messages,
      max_tokens: 256,
      temperature: 0.5,
      // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500)
      ...(isLocalProvider ? {
        enable_thinking: false,
        chat_template_kwargs: { enable_thinking: false },
        repetition_penalty: 1.15,
        frequency_penalty: 0.1,
      } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[callLLM] HTTP ${res.status} from ${ep.provider} (${ep.url}): ${body.slice(0, 300)}`);
    throw new Error(`LLM ${ep.provider} returned ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const choice = data?.choices?.[0]?.message;

  // Some thinking models (Qwen3, DeepSeek-R1) put output in reasoning_content and
  // leave content="" when they don't honour /no_think. Use reasoning as fallback.
  let text: string = choice?.content?.trim() ?? "";
  if (!text && choice?.reasoning_content) {
    text = choice.reasoning_content.trim();
    console.info(`[callLLM] content was empty, using reasoning_content (${text.length} chars)`);
  }

  console.info(`[callLLM] raw response (${text.length} chars): ${text.slice(0, 200).replace(/\n/g, "↵")}`);
  const stripped = stripAllThinking(text);
  console.info(`[callLLM] after stripping (${stripped.length} chars): ${stripped.slice(0, 200).replace(/\n/g, "↵")}`);
  return stripped;
}

// ─────────────────────────────────────────────────────────────────────────────

export default function createUtilRoutes(app: Elysia, weaviateService?: WeaviateService) {
  return app
    // Follow-up suggestions — calls local LLM with conversation history
    // Mirrors: remote/elysia/elysia/api/routes/utils.py follow_up_suggestions
    .post("/util/follow_up_suggestions", async ({ body }) => {
      try {
        const { user_id, conversation_id, collection_names } = body as { user_id: string; conversation_id: string; collection_names?: string };

        // Load user settings for correct model/endpoint resolution
        let userSettings: Record<string, unknown> | undefined;
        if (weaviateService && user_id) {
          try {
            const tenants = await weaviateService.getUserTenants(user_id);
            if (tenants.length > 0) {
              const configs = await weaviateService.getTenantConfigs(tenants[0].tenant_id);
              const defaultCfg = configs.find((c: any) => c.is_default) || configs[0];
              if (defaultCfg?.uuid) {
                const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
                userSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
              }
            }
          } catch { /* use defaults */ }
        }

        // Load conversation history
        let historyText = "";
        if (weaviateService && user_id && conversation_id) {
          try {
            const turns = await weaviateService.loadTree(user_id, conversation_id);
            const recent = (Array.isArray(turns) ? turns : []).slice(-6);
            historyText = recent
              .map((t: any) => {
                const role = t?.role ?? t?.type ?? "user";
                const content = t?.content ?? t?.text ?? "";
                return `${role}: ${content}`;
              })
              .filter(Boolean)
              .join("\n");
          } catch { /* generate without context */ }
        }

        const collectionCtx = collection_names?.trim()
          ? `\nThe user has these knowledge base collections available: ${collection_names}.`
          : "";

        const systemPrompt =
          "You are a helpful assistant. Based on the conversation and available data sources below, " +
          "suggest exactly 3 concise follow-up questions the user might ask next. " +
          "Make the questions specific and useful for a business data assistant. " +
          "Return ONLY a numbered list (1. ... 2. ... 3. ...), no extra text.";

        // /no_think: prevents Qwen3 thinking chain from consuming all tokens.
        const userPrompt = historyText
          ? `/no_think\nConversation:\n${historyText}${collectionCtx}\n\nSuggest 3 follow-up questions.`
          : `/no_think\nSuggest 3 useful follow-up questions for a business data assistant.${collectionCtx}`;

        const raw = await callLLM(
          [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
          userSettings,
          30_000  // 30s — local models may need warm-up time
        );

        console.info(`[follow_up_suggestions] raw output (${raw.length} chars): ${raw.slice(0, 300)}`);

        const suggestions = raw
          .split(/\n/)
          .map((line) => line.replace(/^\d+[.)]\s*/, "").trim())
          .filter((s) => s.length > 5)
          .slice(0, 3);

        console.info(`[follow_up_suggestions] parsed ${suggestions.length} suggestions`);

        // Fallback: if the LLM returned empty (e.g. thinking model used all tokens),
        // generate generic collection-aware follow-ups so the UI always shows something.
        if (suggestions.length === 0) {
          const generic = collectionCtx
            ? [
                `What are the key insights from ${collection_names}?`,
                `Can you summarize the most important data points?`,
                `What trends can you identify in this dataset?`,
              ]
            : [
                "What can you help me with?",
                "Can you show me an overview of the available data?",
                "What kind of analysis can you perform?",
              ];
          return { suggestions: generic, error: "" };
        }

        return { suggestions, error: "" };
      } catch (err) {
        const msg = (err as Error)?.message || String(err);
        console.error("[follow_up_suggestions] LLM call failed:", msg);
        // Return generic fallback instead of empty so UI always shows suggestions
        return {
          suggestions: [
            "What can you help me with?",
            "Can you show me an overview of the available data?",
            "What kind of analysis can you perform?",
          ],
          error: msg,
        };
      }
    }, {
      body: t.Object({
        user_id: t.String(),
        conversation_id: t.String(),
        auth_key: t.Optional(t.String()),
        collection_names: t.Optional(t.String()),
      }),
    })

    // NER — lightweight regex port of elysia/api/utils/ner.py
    // Returns char-offset spans for named entities and content nouns
    .post("/util/ner", ({ body }) => {
      try {
        const { text } = body as { text: string };
        const { entity_spans, noun_spans } = runNer(text ?? "");
        return { text, entity_spans, noun_spans, error: "" };
      } catch (error) {
        return { text: "", entity_spans: [], noun_spans: [], error: String(error) };
      }
    }, {
      body: t.Object({ text: t.String() }),
    })


    .post("/util/title", async ({ body, set }) => {
      try {
        const { messages, user_id } = body as {
          messages?: { role: string; content: string }[];
          user_id?: string;
        };

        if (!messages || messages.length === 0) {
          set.status = 400;
          return { title: "New Chat", error: "messages array required" };
        }

        const firstUserMsg = messages.find((m) => m.role === "user")?.content ?? "";
        const truncated = firstUserMsg.slice(0, 300);

        // Load user settings for correct endpoint resolution
        let userSettings: Record<string, unknown> | undefined;
        if (weaviateService && user_id) {
          try {
            const tenants = await weaviateService.getUserTenants(user_id);
            if (tenants.length > 0) {
              const configs = await weaviateService.getTenantConfigs(tenants[0].tenant_id);
              const defaultCfg = configs.find((c: any) => c.is_default) || configs[0];
              if (defaultCfg?.uuid) {
                const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
                userSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
              }
            }
          } catch { /* use defaults */ }
        }

        try {
          const title = await callLLM(
            [
              {
                role: "system",
                content: "You are a naming assistant. Read this conversation and generate a concise, descriptive title of 3-5 words that captures the main topic. Do NOT repeat the user's words verbatim. Return ONLY the title text — no quotes, no punctuation at end.",
              },
              // /no_think: prevents Qwen3 thinking chain from using all max_tokens
              // before outputting any actual title text (content would be "").
              { role: "user", content: `/no_think\n${messages.map(m => `${m.role}: ${m.content}`).join("\n").slice(0, 500)}` },
            ],
            userSettings,
            10_000
          );
          if (title && title.length > 2) return { title, error: "" };
        } catch { /* fall through to heuristic */ }

        // Heuristic fallback — date-based, not raw user prompt
        const dateStr = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short" });
        return { title: `Chat — ${dateStr}`, error: "" };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to generate title";
        set.status = 500;
        return { title: "New Chat", error: message };
      }
    }, {
      body: t.Object({
        messages: t.Array(t.Object({ role: t.String(), content: t.String() })),
        model: t.Optional(t.String()),
        user_id: t.Optional(t.String()),
      }),
    })

    // POST /util/debug
    // Returns environment diagnostics — REQUIRES valid Authorization header.
    // Mirrors debug_models.py intent but adds auth guard.
    .post("/util/debug", ({ body, headers, set }) => {
      try {
        // Auth guard: require Authorization header (basic presence check)
        // Full JWT verification is handled by the tenancy middleware when wired;
        // here we at minimum reject requests with no token.
        const authHeader = headers?.authorization ?? "";
        if (!authHeader.startsWith("Bearer ")) {
          set.status = 401;
          return { error: "Unauthorized", timestamp: new Date().toISOString() };
        }

        const context = (body as any)?.context ?? null;
        return {
          timestamp: new Date().toISOString(),
          env: {
            weaviate_host: process.env.WEAVIATE_HOST ?? "localhost:8080",
            google_key_set: !!(process.env.GOOGLE_API_KEY),
            openai_key_set: !!(process.env.OPENAI_API_KEY),
            weaviate_key_set: !!(process.env.WEAVIATE_API_KEY),
            base_model: process.env.BASE_MODEL ?? null,
            base_provider: process.env.BASE_PROVIDER ?? null,
            processing_mode: process.env.PROCESSING_MODE ?? "cloud",
            local_router_url: LOCAL_ROUTER_BASE_URL,
          },
          received_context: context,
          runtime: {
            node_version: process.version,
            memory_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
            uptime_s: Math.round(process.uptime()),
          },
          error: "",
        };
      } catch (error) {
        return { error: String(error), timestamp: new Date().toISOString() };
      }
    });
}


