/**
 * SearXNG Web Search
 * ==================
 * The `web_search` chat tool: when the user turns the globe toggle on in the
 * composer, `/ws/query` can route the turn here instead of to the knowledge
 * base, and the answer is written from live internet results.
 *
 * The instance is Enviria's own SearXNG (search.arcanode.io), reachable only
 * with HTTP Basic auth — Apache in front of it gates the whole vhost. The
 * credential therefore stays on the server: the browser never sees it, and the
 * frontend only sends a boolean flag.
 *
 * Configuration (see backend/.env.example):
 *   SEARXNG_URL       instance root, default https://search.arcanode.io
 *   SEARXNG_USER      Basic-auth username
 *   SEARXNG_PASSWORD  Basic-auth password
 *
 * Without credentials the tool is simply unavailable — the toggle then answers
 * from the model's own knowledge rather than failing the turn. A web search that
 * hard-fails is worse than one that degrades to text.
 */

import type { Locale, Messages } from "../../domain/locales/types";
import { languageName } from "../../domain/locales/language-names";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  engine?: string;
  publishedDate?: string;
}

export interface WebSearchOutcome {
  results: WebSearchResult[];
  /** Non-empty when the tool is not configured or the request failed. */
  error: string;
}

const DEFAULT_URL = "https://search.arcanode.io";
const TIMEOUT_MS = 12_000;
/** Results handed to the LLM. SearXNG pages hold ~10; the rest is noise. */
const DEFAULT_LIMIT = 6;

function instanceUrl(): string {
  return (process.env.SEARXNG_URL?.trim() || DEFAULT_URL).replace(/\/+$/, "");
}

/** `Basic <b64>` — from SEARXNG_USER/SEARXNG_PASSWORD, or SEARXNG_AUTH="user:pass". */
function authHeader(): string | null {
  const inline = process.env.SEARXNG_AUTH?.trim();
  const user = process.env.SEARXNG_USER?.trim();
  const password = process.env.SEARXNG_PASSWORD?.trim();
  const pair = user && password ? `${user}:${password}` : inline;
  if (!pair) return null;
  return `Basic ${Buffer.from(pair).toString("base64")}`;
}

/** True when a credential is present — the UI can then enable the toggle. */
export function isWebSearchConfigured(): boolean {
  return authHeader() !== null;
}

/** Interface locale → SearXNG `language` parameter. */
const SEARXNG_LANGUAGES: Record<string, string> = {
  en: "en",
  it: "it",
  de: "de",
  fr: "fr",
  es: "es",
  pt: "pt",
  nl: "nl",
  sv: "sv",
  ja: "ja",
  zh: "zh-CN",
};

/** Strip the stray markup SearXNG keeps in titles/snippets. */
function clean(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Run one web search.
 *
 * Never throws: transport, auth and quota failures come back as `error` with an
 * empty result list, so the caller can keep the turn alive and tell the user
 * what happened instead of dropping the chat.
 */
export async function searchWeb(
  query: string,
  opts: { locale?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<WebSearchOutcome> {
  const auth = authHeader();
  if (!auth) {
    return { results: [], error: "SEARXNG_USER / SEARXNG_PASSWORD not configured" };
  }

  const limit = opts.limit ?? DEFAULT_LIMIT;
  const params = new URLSearchParams({
    q: query,
    format: "json",
    categories: "general",
    safesearch: "1",
    pageno: "1",
  });
  const language = SEARXNG_LANGUAGES[(opts.locale ?? "").slice(0, 2).toLowerCase()];
  if (language) params.set("language", language);

  try {
    const res = await fetch(`${instanceUrl()}/search?${params.toString()}`, {
      headers: { Authorization: auth, Accept: "application/json" },
      signal: opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(TIMEOUT_MS)])
        : AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status === 401 || res.status === 403) {
      return { results: [], error: `SearXNG rejected the credentials (${res.status})` };
    }
    if (!res.ok) {
      return { results: [], error: `SearXNG responded ${res.status}` };
    }

    const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
    const raw = Array.isArray(data?.results) ? data.results : [];

    const results: WebSearchResult[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const url = typeof item.url === "string" ? item.url.trim() : "";
      const title = clean(item.title);
      // Deduplicate: the same page surfaces from two engines with a different
      // snippet, and repeating it in the context just burns tokens.
      if (!url || !title || seen.has(url)) continue;
      seen.add(url);
      results.push({
        title,
        url,
        snippet: clean(item.content),
        engine: clean(item.engine) || undefined,
        publishedDate: clean(item.publishedDate) || clean(item.pubdate) || undefined,
      });
      if (results.length >= limit) break;
    }

    return { results, error: "" };
  } catch (err) {
    const message =
      (err as Error)?.name === "TimeoutError"
        ? `SearXNG timed out after ${TIMEOUT_MS / 1000}s`
        : (err as Error).message;
    return { results: [], error: message };
  }
}

/**
 * Format results for the LLM.
 *
 * Deliberately not routed through formatEnvironmentContext(): that formatter
 * assumes knowledge-base records and appends "go import documents" guidance
 * when it finds none. Web content needs the opposite instruction — answer from
 * the pages and cite them with markdown links so the answer stays verifiable.
 *
 * The words are the reader's own: a model mirrors the language of its context,
 * so an English context in an Italian turn comes back as an English answer.
 * The instruction that names the answer's language sits with the pages, where
 * it outweighs the one in the system message.
 */
export function buildWebSearchContext(
  results: WebSearchResult[],
  opts: { query: string; error?: string; locale: Locale; messages: Messages },
): string {
  const web = opts.messages.web;
  const language = languageName(opts.locale);
  const header = `${web.heading}\n\n${web.retrievedFor.replace("{query}", opts.query)}`;

  if (results.length === 0) {
    const failure = opts.error ? ` (${opts.error})` : "";
    return (
      `${header}\n\n${web.noResults}${failure}\n\n${web.instructionsHeading}\n` +
      bullets([...web.emptyInstructions, web.answerIn.replace("{language}", language)])
    );
  }

  const blocks = results.map((r, i) => {
    const lines = [`[WEB RESULT #${i + 1}]`, `> **TITLE:** ${r.title}`, `> **URL:** ${r.url}`];
    if (r.publishedDate) lines.push(`> **PUBLISHED:** ${r.publishedDate}`);
    if (r.engine) lines.push(`> **ENGINE:** ${r.engine}`);
    if (r.snippet) lines.push(`> **SNIPPET:** ${r.snippet}`);
    return lines.join("\n");
  });

  return (
    `${header}\n\n${blocks.join("\n\n")}\n\n${web.instructionsHeading}\n` +
    bullets([...web.instructions, web.answerIn.replace("{language}", language)])
  );
}

/** The instructions, as a list the model reads line by line. */
function bullets(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

/** Hostname for display, `url` when it cannot be parsed. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * Map a result to the DocumentPayload the chat's source cards expect.
 *
 * The URL goes into the body as a markdown link: DocumentView renders content
 * through MarkdownFormat, so the link is clickable — that is the only way a web
 * source can be opened from the card.
 */
export function toWebSourceCard(result: WebSearchResult): Record<string, unknown> {
  const body = [result.snippet, `[${result.url}](${result.url})`].filter(Boolean).join("\n\n");
  return {
    title: result.title,
    author: hostOf(result.url),
    date: result.publishedDate ?? "",
    content: body,
    category: "Web",
    collection_name: hostOf(result.url),
    chunk_spans: [],
    _REF_ID: result.url,
    url: result.url,
  };
}
