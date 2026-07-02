/**
 * The recall path: the conversation is the source, and nothing is searched.
 *
 * The defect this exists for: a turn asked for the packages it had just been
 * shown to be laid out as three products, and the system searched the dataset
 * and returned three unrelated rows. The reader was not asking for products —
 * they were asking for the ones they had just read about.
 *
 * So this handler retrieves nothing at all. It reads the conversation as the
 * asking user, marks the turns with what the reader thought of them, and hands
 * the answer model a section that says: answer from this, or say the datum is
 * not there and offer to search.
 */

import { recallConversation } from "../../../conversation/recall-service";
import { recentSelector } from "../../../conversation/conversation-selector";
import { recallKindFor } from "../../../../domain/conversation/recall-policy";
import { nothing, type ToolHandler } from "./tool-contract";

/** Recall path — no Weaviate search, the transcript is the evidence. */
export const recallTool: ToolHandler = async (ctx) => {
  const {
    service,
    decision,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    locale,
    messages: wsMsg,
  } = ctx;

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusRecalling, error: "" },
  });

  const recall = await recallConversation(
    { turns: recentSelector(service), votes: service },
    {
      userId: user_id,
      conversationId: conversation_id,
      kind: recallKindFor(query, locale),
      ...(decision.displayHint ? { displayHint: decision.displayHint } : {}),
    },
  );

  return {
    ...nothing(),
    toolMessage: wsMsg.chat.reasoningRecalled.replace("{turns}", String(recall.turnCount)),
    extraContext: recall.section,
  };
};
