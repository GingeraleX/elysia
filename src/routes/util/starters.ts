/**
 * Starter questions for an empty chat.
 *
 * The UI's local templates can only name a collection, which says nothing about
 * whether the data can answer the question. This module samples the tenant's
 * fields and a couple of rows, asks the model for cross-collection questions,
 * and keeps only the ones that fit a chip and read as a question.
 *
 * Mirrors: elysia/api/routes/utils.py starter questions.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import { detectLocale, getMessages } from "../../locales";
import { logInfo } from "../../services/pipeline-logger";
import type { CollectionReadPort, ConfigPort, TenantPort } from "../route-deps";
import { LOCALE_NATIVE_NAMES, callLLM, loadSettingsForUser } from "./llm";
import { createStarterCache, type StarterCache } from "./starter-cache";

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

/** The instance this app uses in production; tests pass their own. */
const defaultStarterCache = createStarterCache();

export default function createUtilStarterRoutes(
  app: DecoratedApp,
  weaviateService?: CollectionReadPort & ConfigPort & TenantPort,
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
  );
}
