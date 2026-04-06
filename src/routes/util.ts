/**
 * Utility Routes
 * Mirrors: elysia/api/routes/utils.py
 */
import type { DecoratedApp } from "../app/base";
import { t } from "elysia";
import { resolveModelEndpoint, LOCAL_ROUTER_BASE_URL } from "../services/model-registry";
import type { CollectionReadPort, ConfigPort, ConversationPort, TenantPort } from "./route-deps";
import { stripThinkingBlocks } from "../services/ingestion/ingestion-engine";
import { detectLocale, getMessages, type Locale } from "../locales";
import { logInfo } from "../services/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";

/**
 * Native language names for the "Respond in <Language>" LLM instruction.
 * Models follow the endonym (e.g. "Italiano") more reliably than the
 * English exonym for non-English targets.
 */
const LOCALE_NATIVE_NAMES: Record<Locale, string> = {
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
// NER helpers — regex-based port of elysia/api/utils/ner.py (no spaCy dep)
// ─────────────────────────────────────────────────────────────────────────────

/** Words that are almost certainly not content nouns */
const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "up",
  "about",
  "into",
  "through",
  "during",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "may",
  "might",
  "shall",
  "can",
  "need",
  "dare",
  "ought",
  "used",
  "i",
  "you",
  "he",
  "she",
  "it",
  "we",
  "they",
  "what",
  "which",
  "who",
  "this",
  "that",
  "these",
  "those",
  "am",
  "if",
  "as",
  "so",
  "my",
  "your",
  "his",
  "her",
  "its",
  "our",
  "their",
  "me",
  "him",
  "us",
  "them",
  "not",
  "no",
  "nor",
  "very",
  "just",
  "also",
  "more",
  "than",
  "then",
  "when",
  "where",
  "how",
  "why",
  "all",
  "each",
  "every",
  "both",
  "few",
  "more",
  "most",
  "some",
  "such",
  "only",
]);

/**
 * Lightweight NER — capitalised multi-word sequences → entity_spans
 * Content nouns (words not in stop-list, length ≥ 3) → noun_spans
 * Returns [startChar, endChar] pairs (char-offset, exclusive end — matches spaCy).
 */
function runNer(text: string): {
  entity_spans: [number, number][];
  noun_spans: [number, number][];
} {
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

async function callLLM(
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
async function loadSettingsForUser(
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

/**
 * Extract a question list from model output.
 * Accepts a JSON array or numbered/bulleted lines; keeps only real questions.
 */
function parseQuestionList(raw: string): string[] {
  if (!raw) return [];
  const text = raw.replace(/```(?:json)?/gi, "").trim();

  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .filter((v) => v.length > 8);
      }
    } catch {
      /* fall through to line parsing */
    }
  }

  return text
    .split(/\n+/)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
        .replace(/^["'“”]|["'“”]$/g, "")
        .trim(),
    )
    .filter((line) => line.length > 8 && line.includes("?"));
}

/** Starter chips are two lines tall — anything longer is cut off mid-sentence. */
const STARTER_MAX_LENGTH = 62;

/** Tenant prefixes and separators are storage detail, not something a user says. */
function collectionLabel(name: string): string {
  return name
    .replace(/^[a-f0-9-]{8,}_/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
}

/**
 * Keep only questions that fit a chip and can be asked of the whole knowledge
 * base. Record-level ones ("…invoice ENV-2026-0311…", "…in Roadmap 2025.docx…")
 * are unrepeatable and were what made the suggestions read like a data dump.
 */
function isUsableStarter(question: string, identifiers: string[]): boolean {
  const text = question.trim();
  if (text.length < 12 || text.length > STARTER_MAX_LENGTH) return false;
  if (!text.endsWith("?")) return false;
  // File references
  if (/\b[A-Za-z0-9_-]+\.(?:pdf|docx?|xlsx?|csv|txt|md|eml)\b/i.test(text)) return false;
  // Record codes and dates: ENV-2026-0311, ETKT-00201, 2026-03-11
  if (/\b[A-Z]{2,}[-_/]?\d{2,}|\b\d{4}-\d{2}-\d{2}\b/.test(text)) return false;
  // A period pins the answer to one slice of the data the same way a code does:
  // "Who owns the Roadmap 2025-2027 document?" is not a knowledge-base question.
  if (/\b(?:19|20)\d{2}\b/.test(text)) return false;
  const lower = text.toLowerCase();
  return !identifiers.some((id) => id.length >= 6 && lower.includes(id));
}

/**
 * Suggestions only change when the tenant's data, the collection list or the
 * UI language does, so a freshly mounted chat can reuse the last answer
 * instead of paying for another LLM round trip.
 *
 * The TTL lives inside the cache rather than at the call site, and the cache is
 * created by a factory: as a module-level Map it was process-global, so a test
 * could not start cold and a second instance could not avoid sharing entries.
 */
const STARTER_CACHE_TTL_MS = 10 * 60_000;

export interface StarterCache {
  /** Cached starters for this key, or null when absent or past the TTL. */
  get(key: string): string[] | null;
  set(key: string, starters: string[]): void;
}

export function createStarterCache(ttlMs = STARTER_CACHE_TTL_MS): StarterCache {
  const entries = new Map<string, { at: number; starters: string[] }>();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (Date.now() - hit.at >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return hit.starters;
    },
    set(key, starters) {
      if (entries.size > 200) entries.clear();
      entries.set(key, { at: Date.now(), starters });
    },
  };
}

/** The instance this app uses in production; tests pass their own. */
const defaultStarterCache = createStarterCache();

export default function createUtilRoutes(
  app: DecoratedApp,
  weaviateService?: CollectionReadPort & ConfigPort & ConversationPort & TenantPort,
  cache: StarterCache = defaultStarterCache,
) {
  return (
    app
      // Starter questions for an empty chat — grounded in what the tenant's data
      // actually holds.
      //
      // The UI's local templates can only name the collection ("What trends can
      // you identify in Prodotto?"), which says nothing about whether the data
      // can answer it. Sampling the fields and a couple of rows tells the model
      // which business questions are answerable; the questions themselves stay
      // short and cross-collection, so a chip reads as one question, not as a
      // report title.
      .post(
        "/util/starters",
        async ({ body }) => {
          const {
            user_id,
            collection_names,
            locale = "",
            refresh = false,
          } = body as {
            user_id: string;
            collection_names?: string;
            locale?: string;
            refresh?: boolean;
          };

          const resolvedLocale = detectLocale(locale);
          const wsMsg = getMessages(resolvedLocale);
          const languageInstruction = ` ${wsMsg.chat.respondInLanguage.replace("{language}", LOCALE_NATIVE_NAMES[resolvedLocale])}`;

          const names = (collection_names ?? "")
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean)
            .slice(0, 4);

          if (!weaviateService || names.length === 0) {
            return { starters: [], error: "no_collections" };
          }

          const cacheKey = `${user_id}|${[...names].sort().join(",")}|${resolvedLocale}`;
          if (!refresh) {
            const cached = cache.get(cacheKey);
            if (cached) {
              return { starters: cached, error: "" };
            }
          }

          // Sample a couple of real rows per collection — enough to know what the
          // data is about, not enough to write a question about one record.
          const context: string[] = [];
          const identifiers: string[] = [];
          const labels: string[] = [];

          for (const name of names) {
            const label = collectionLabel(name);
            if (label) labels.push(label.toLowerCase());
            try {
              const { properties, items } = await weaviateService.getPaginatedCollectionData({
                collection_name: name,
                page_size: 4,
              });
              if (!items?.length) continue;

              const fields = Object.keys(properties ?? {}).slice(0, 10);
              const rows: string[] = [];
              for (const item of items.slice(0, 2) as Record<string, unknown>[]) {
                const parts: string[] = [];
                for (const [key, value] of Object.entries(item)) {
                  if (key === "_uuid" || typeof value !== "string") continue;
                  const text = value.replace(/\s+/g, " ").trim();
                  if (text.length < 3 || text.length > 60) continue;
                  // File names and codes identify one record; the model may see that
                  // the data holds them, but must never ask about them.
                  if (
                    /\b[\w-]+\.(?:pdf|docx?|xlsx?|csv|txt|md|eml)\b/i.test(text) ||
                    /^[A-Z]{2,}[-_/]?\d/.test(text)
                  ) {
                    identifiers.push(text.toLowerCase());
                    continue;
                  }
                  parts.push(`${key}=${text}`);
                  if (parts.length === 4) break;
                }
                if (parts.length > 0) rows.push(parts.join(" | "));
              }

              context.push(
                `- ${label} [fields: ${fields.join(", ")}]` +
                  (rows.length > 0 ? `\n  rows: ${rows.join(" // ")}` : ""),
              );
            } catch (err) {
              console.warn(`[starters] sample failed for ${name}: ${(err as Error).message}`);
            }
          }

          if (context.length === 0) return { starters: [], error: "no_samples" };

          try {
            const userSettings = await loadSettingsForUser(weaviateService, user_id);
            const raw = await callLLM(
              [
                {
                  role: "system",
                  content:
                    "You write the suggestion chips shown above the input of an empty chat." +
                    " The user is a business owner reading their own documents, not a data engineer." +
                    " Every question must:\n" +
                    "1. fit on two lines — 60 characters at most, one line, ending with '?';\n" +
                    "2. ask about themes, totals or comparisons across the whole knowledge base," +
                    " and where it makes sense connect two different collections (clients vs invoices, products vs tickets);\n" +
                    "3. never name a file, document, record, code, number, year or collection;\n" +
                    "4. be answerable from the data summary below, in plain everyday wording.\n" +
                    "Examples of the shape wanted (do not reuse them literally):\n" +
                    "- Which clients bring in the most revenue?\n" +
                    "- How do quoted prices compare with signed orders?\n" +
                    "Return six candidates only, one per line, no numbering, no preamble —" +
                    " the app shows the four best." +
                    languageInstruction,
                },
                {
                  role: "user",
                  content: `/no_think\nKnowledge base:\n${context.join("\n")}\n\nWrite 6 short cross-collection questions.`,
                },
              ],
              userSettings,
              25_000,
            );

            const usable = [
              ...new Set(parseQuestionList(raw).filter((q) => isUsableStarter(q, identifiers))),
            ];
            // A question pinned to one collection is the exception, not the rule:
            // broad ones come first and only fill up with the rest.
            const broad = usable.filter(
              (q) => !labels.some((l) => l.length >= 4 && q.toLowerCase().includes(l)),
            );
            const starters = [...new Set([...broad, ...usable])].slice(0, 4);

            if (starters.length > 0) {
              cache.set(cacheKey, starters);
            }

            logInfo(
              `[starters] ${starters.length}/${usable.length} usable (${broad.length} cross-collection) from ${context.length} collection(s)`,
            );
            return { starters, error: "" };
          } catch (err) {
            const msg = (err as Error)?.message || String(err);
            console.error("[starters] LLM call failed:", msg);
            // Empty list → the UI keeps its localized fallback questions.
            return { starters: [], error: msg };
          }
        },
        {
          body: t.Object({
            user_id: t.String(),
            collection_names: t.Optional(t.String()),
            locale: t.Optional(t.String()),
            refresh: t.Optional(t.Boolean()),
          }),
        },
      )
      // Follow-up suggestions — calls local LLM with conversation history
      // Mirrors: remote/elysia/elysia/api/routes/utils.py follow_up_suggestions
      .post(
        "/util/follow_up_suggestions",
        async ({ body }) => {
          // Resolved outside try so the error fallback below can use localized strings
          const {
            user_id,
            conversation_id,
            collection_names,
            locale = "",
          } = body as {
            user_id: string;
            conversation_id: string;
            collection_names?: string;
            locale?: string;
          };

          // Auxiliary LLM text (suggestions/titles) follows the UI language,
          // unlike chat answers which follow the language of the question.
          const resolvedLocale = detectLocale(locale);
          const wsMsg = getMessages(resolvedLocale);
          const languageInstruction = ` ${wsMsg.chat.respondInLanguage.replace("{language}", LOCALE_NATIVE_NAMES[resolvedLocale])}`;

          try {
            // Load user settings for correct model/endpoint resolution (guests
            // fall back to the showcase tenant's config)
            const userSettings = await loadSettingsForUser(weaviateService, user_id);

            // Load conversation history
            let historyText = "";
            if (weaviateService && user_id && conversation_id) {
              try {
                const turns = await weaviateService.loadTree(user_id, conversation_id);
                const recent = (Array.isArray(turns) ? turns : []).slice(-6);
                historyText = recent
                  .map((t: { role?: string; type?: string; content?: string; text?: string }) => {
                    const role = t?.role ?? t?.type ?? "user";
                    const content = t?.content ?? t?.text ?? "";
                    return `${role}: ${content}`;
                  })
                  .filter(Boolean)
                  .join("\n");
              } catch {
                /* generate without context */
              }
            }

            const collectionCtx = collection_names?.trim()
              ? `\nThe user has these knowledge base collections available: ${collection_names}.`
              : "";

            const systemPrompt =
              "You are a helpful assistant. Based on the conversation and available data sources below, " +
              "suggest exactly 3 concise follow-up questions the user might ask next. " +
              "Make the questions specific and useful for a business data assistant. " +
              "Return ONLY a numbered list (1. ... 2. ... 3. ...), no extra text." +
              languageInstruction;

            // /no_think: prevents Qwen3 thinking chain from consuming all tokens.
            const userPrompt = historyText
              ? `/no_think\nConversation:\n${historyText}${collectionCtx}\n\nSuggest 3 follow-up questions.`
              : `/no_think\nSuggest 3 useful follow-up questions for a business data assistant.${collectionCtx}`;

            const raw = await callLLM(
              [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt },
              ],
              userSettings,
              30_000, // 30s — local models may need warm-up time
            );

            logInfo(
              `[follow_up_suggestions] raw output (${raw.length} chars): ${raw.slice(0, 300)}`,
            );

            const suggestions = raw
              .split(/\n/)
              .map((line) => line.replace(/^\d+[.)]\s*/, "").trim())
              .filter((s) => s.length > 5)
              .slice(0, 3);

            logInfo(`[follow_up_suggestions] parsed ${suggestions.length} suggestions`);

            // Fallback: if the LLM returned empty (e.g. thinking model used all tokens),
            // generate generic collection-aware follow-ups so the UI always shows something.
            if (suggestions.length === 0) {
              const generic = collectionCtx
                ? [
                    wsMsg.chat.suggestionInsights.replace("{collections}", collection_names ?? ""),
                    wsMsg.chat.suggestionSummarize,
                    wsMsg.chat.suggestionTrends,
                  ]
                : [
                    wsMsg.chat.suggestionHelp,
                    wsMsg.chat.suggestionOverview,
                    wsMsg.chat.suggestionAnalysis,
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
                wsMsg.chat.suggestionHelp,
                wsMsg.chat.suggestionOverview,
                wsMsg.chat.suggestionAnalysis,
              ],
              error: msg,
            };
          }
        },
        {
          body: t.Object({
            user_id: t.String(),
            conversation_id: t.String(),
            auth_key: t.Optional(t.String()),
            collection_names: t.Optional(t.String()),
            locale: t.Optional(t.String()),
          }),
        },
      )

      // NER — lightweight regex port of elysia/api/utils/ner.py
      // Returns char-offset spans for named entities and content nouns
      .post(
        "/util/ner",
        ({ body }) => {
          try {
            const { text } = body as { text: string };
            const { entity_spans, noun_spans } = runNer(text ?? "");
            return { text, entity_spans, noun_spans, error: "" };
          } catch (error) {
            return { text: "", entity_spans: [], noun_spans: [], error: String(error) };
          }
        },
        {
          body: t.Object({ text: t.String() }),
        },
      )

      .post(
        "/util/title",
        async ({ body, set }) => {
          try {
            const {
              messages,
              user_id,
              locale = "",
            } = body as {
              messages?: { role: string; content: string }[];
              user_id?: string;
              locale?: string;
            };

            // Title follows the UI language (see follow_up_suggestions)
            const resolvedLocale = detectLocale(locale);
            const titleMsg = getMessages(resolvedLocale);
            const languageInstruction = ` ${titleMsg.chat.respondInLanguage.replace("{language}", LOCALE_NATIVE_NAMES[resolvedLocale])}`;

            if (!messages || messages.length === 0) {
              set.status = STATUS_BY_CODE.invalid_input;
              return { title: "New Chat", error: "messages array required" };
            }

            // Load user settings for correct endpoint resolution (guests fall
            // back to the showcase tenant's config)
            const userSettings = await loadSettingsForUser(weaviateService, user_id);

            try {
              const title = await callLLM(
                [
                  {
                    role: "system",
                    content:
                      "You are a naming assistant. Read this conversation and generate a concise, descriptive title of 3-5 words that captures the main topic. Do NOT repeat the user's words verbatim. Return ONLY the title text — no quotes, no punctuation at end." +
                      languageInstruction,
                  },
                  // /no_think: prevents Qwen3 thinking chain from using all max_tokens
                  // before outputting any actual title text (content would be "").
                  {
                    role: "user",
                    content: `/no_think\n${messages
                      .map((m) => `${m.role}: ${m.content}`)
                      .join("\n")
                      .slice(0, 500)}`,
                  },
                ],
                userSettings,
                10_000,
              );
              if (title && title.length > 2) return { title, error: "" };
            } catch {
              /* fall through to heuristic */
            }

            // Heuristic fallback — date-based, not raw user prompt
            const dateStr = new Date().toLocaleDateString("en-GB", {
              day: "numeric",
              month: "short",
            });
            return { title: `Chat — ${dateStr}`, error: "" };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to generate title";
            set.status = STATUS_BY_CODE.internal;
            return { title: "New Chat", error: message };
          }
        },
        {
          body: t.Object({
            messages: t.Array(t.Object({ role: t.String(), content: t.String() })),
            model: t.Optional(t.String()),
            user_id: t.Optional(t.String()),
            locale: t.Optional(t.String()),
          }),
        },
      )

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
            set.status = STATUS_BY_CODE.unauthorized;
            return { error: "Unauthorized", timestamp: new Date().toISOString() };
          }

          const context = (body as { context?: unknown })?.context ?? null;
          return {
            timestamp: new Date().toISOString(),
            env: {
              weaviate_host: process.env.WEAVIATE_HOST ?? "localhost:8080",
              google_key_set: !!process.env.GOOGLE_API_KEY,
              openai_key_set: !!process.env.OPENAI_API_KEY,
              weaviate_key_set: !!process.env.WEAVIATE_API_KEY,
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
      })
  );
}
