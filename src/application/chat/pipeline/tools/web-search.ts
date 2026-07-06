/**
 * The web path: the decision agent judged the answer to be outside the corpus.
 *
 * Two failure modes are values rather than throws — a deployment with no search
 * endpoint, and a search that fails mid-turn — because a turn that already has a
 * model should still answer, and `webSearchError` is what tells the answer stage
 * to say the context was unavailable instead of pretending the web was silent.
 */

import { plog } from "../../../../shared/pipeline-logger";
import { searchWeb, toWebSourceCard } from "../../../../infrastructure/web-search/searxng-service";
import { nothing, type ToolHandler } from "./tool-contract";

/** Web search path — the decision agent chose the internet for this turn. */
export const webSearchTool: ToolHandler = async ({
  emit: send,
  userId: user_id,
  conversationId: conversation_id,
  queryId: query_id,
  query,
  locale: uiLocale,
  messages: wsMsg,
  signal,
}) => {
  // SearXNG is called from here, never from the browser: the instance is gated
  // by Basic auth and its credential must not leave the server.
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusSearchingWeb, error: "" },
  });

  const searchTs = Date.now();
  const outcome = await searchWeb(query, {
    locale: uiLocale,
    ...(signal ? { signal } : {}),
  });
  const webResults = outcome.results;
  const webSearchError = outcome.error;
  plog(
    "WEB_SEARCH",
    {
      query: query.slice(0, 100),
      results: webResults.length,
      error: webSearchError || undefined,
      durationMs: Date.now() - searchTs,
    },
    webSearchError ? "warn" : "info",
  );

  // The outcome text follows the search because its reasoning is the search
  // itself — what was sent to SearXNG and how many pages came back. It becomes
  // the web_search → answer edge reasoning, so the branch is explained in the
  // flow view. Truncated: the panel is 24rem wide.
  const searchedFor = query.length > 80 ? `${query.slice(0, 77)}…` : query;
  const toolMessage = (
    webResults.length > 0
      ? wsMsg.chat.reasoningWebSearched.replace("{results}", String(webResults.length))
      : wsMsg.chat.reasoningWebNone
  ).replace("{query}", () => searchedFor);

  if (webSearchError) {
    // Degrade, don't break: the answer is written from the model's own
    // knowledge and the user is told the web was unavailable.
    send({
      type: "status",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: {
        text: wsMsg.chat.webSearchFailed.replace("{error}", webSearchError.slice(0, 120)),
        error: webSearchError,
      },
    });
  }

  // Source cards — one per page, so the answer's citations are inspectable.
  if (webResults.length > 0) {
    send({
      type: "result",
      id: `web-${query_id}`,
      user_id,
      conversation_id,
      query_id,
      payload: {
        type: "document",
        objects: webResults.map(toWebSourceCard),
        metadata: {
          collection_name: "Web",
          query_text: query,
          return_type: "objects",
          output_type: "original",
        },
      },
    });
  }

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });

  return { ...nothing(), webResults, webSearchError, toolMessage };
};
