/**
 * Follow-up suggestions for a finished turn.
 *
 * Mirrors: elysia/api/routes/utils.py follow_up_suggestions.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../../app/base";
import { detectLocale, getMessages } from "../../../domain/locales";
import { logInfo, logError } from "../../../shared/pipeline-logger";
import type { ConfigPort, ConversationPort, TenantPort } from "../route-deps";
import { callLLM, loadSettingsForUser } from "./llm";
import { parseSuggestionList } from "../../../application/llm/question-list";
import {
  digestDisplayFences,
  followUpSystemPrompt,
} from "../../../application/chat/follow-up-context";

export default function createUtilFollowUpRoutes(
  app: DecoratedApp,
  weaviateService?: ConfigPort & ConversationPort & TenantPort,
) {
  return (
    app
      // Follow-up suggestions — calls local LLM with conversation history
      // Mirrors: remote/elysia/elysia/api/routes/utils.py follow_up_suggestions
      .post(
        "/util/follow_up_suggestions",
        async ({ body }) => {
          // Resolved outside try so the error fallback below can use localized strings
          const { user_id, conversation_id, collection_names, locale = "" } = body;

          // Auxiliary LLM text (suggestions/titles) follows the UI language,
          // unlike chat answers which follow the language of the question.
          const resolvedLocale = detectLocale(locale);
          const wsMsg = getMessages(resolvedLocale);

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
                    const content = digestDisplayFences(t?.content ?? t?.text ?? "");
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

            const systemPrompt = followUpSystemPrompt(resolvedLocale);

            // /no_think: prevents Qwen3 thinking chain from consuming all tokens.
            const userPrompt = historyText
              ? `/no_think\nConversation:\n${historyText}${collectionCtx}\n\nSuggest 3 follow-up items in the user's own voice.`
              : `/no_think\nSuggest 3 useful follow-up items in the user's own voice for a business data assistant.${collectionCtx}`;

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

            // Commands and questions alike, but never a reasoning preamble:
            // a model that thinks before answering must not have its chain of
            // thought served to the reader as a suggestion.
            const suggestions = parseSuggestionList(raw).slice(0, 3);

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
            logError("[follow_up_suggestions] LLM call failed:", msg);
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
  );
}
