/**
 * Conversation titles, generated from the opening turns.
 *
 * Mirrors: elysia/api/routes/utils.py title generation.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import { STATUS_BY_CODE } from "../../presentation/http/errors";
import { detectLocale, getMessages } from "../../domain/locales";
import type { ConfigPort, TenantPort } from "../route-deps";
import { LOCALE_NATIVE_NAMES, callLLM, loadSettingsForUser } from "./llm";

export default function createUtilTitleRoutes(
  app: DecoratedApp,
  weaviateService?: ConfigPort & TenantPort,
) {
  return app.post(
    "/util/title",
    async ({ body, set }) => {
      try {
        const { messages, user_id, locale = "" } = body;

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
        // Presence is the handler's own 400 ("messages array required"), so the
        // schema checks the shape of a list that was sent, not that one was.
        messages: t.Optional(t.Array(t.Object({ role: t.String(), content: t.String() }))),
        model: t.Optional(t.String()),
        user_id: t.Optional(t.String()),
        locale: t.Optional(t.String()),
      }),
    },
  );
}
