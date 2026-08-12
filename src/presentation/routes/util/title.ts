/**
 * Conversation titles, generated from the opening turns.
 *
 * Mirrors: elysia/api/routes/utils.py title generation.
 *
 * The naming prompt and the sanitiser are the pipeline's (conversation-title):
 * a title repaired or named through this route must look exactly like one the
 * chat pipeline wrote live, so neither owns a private prompt or limit.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../../app/base";
import { STATUS_BY_CODE } from "../../http/errors";
import { detectLocale } from "../../../domain/locales";
import { sanitizeTitle, titleSystemPrompt } from "../../../application/chat/conversation-title";
import type { ConfigPort, TenantPort } from "../route-deps";
import { callLLM, loadSettingsForUser } from "./llm";

export default function createUtilTitleRoutes(
  app: DecoratedApp,
  weaviateService?: ConfigPort & TenantPort,
) {
  return app.post(
    "/util/title",
    async ({ body, set }) => {
      try {
        const { messages, user_id, locale = "" } = body;

        if (!messages || messages.length === 0) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { title: "New Chat", error: "messages array required" };
        }

        // Title follows the UI language (see follow_up_suggestions); the shared
        // prompt appends the same instruction the pipeline uses.
        const resolvedLocale = detectLocale(locale);
        const fallbackQuery = messages.find((m) => m.role === "user")?.content ?? "";

        // Load user settings for correct endpoint resolution (guests fall
        // back to the showcase tenant's config)
        const userSettings = await loadSettingsForUser(weaviateService, user_id);

        try {
          const raw = await callLLM(
            [
              { role: "system", content: titleSystemPrompt(resolvedLocale) },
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
            "title",
          );
          return { title: sanitizeTitle(raw, fallbackQuery), error: "" };
        } catch {
          // A naming call that failed still leaves a meaningful sidebar name.
          return { title: sanitizeTitle("", fallbackQuery), error: "" };
        }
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
