/**
 * The conversational path: no retrieval, no data — the decision agent chose to
 * answer from the conversation and the model's own knowledge.
 *
 * It still sends the status frame, because the transcript is what the user is
 * watching: a turn that goes silent for eight seconds and then prints an answer
 * looks broken even when the answer is correct.
 */

import { nothing, type ToolHandler } from "./tool-contract";

/** Conversational / identity path — no Weaviate, direct to the LLM. */
export const textResponseTool: ToolHandler = async ({
  emit: send,
  userId: user_id,
  conversationId: conversation_id,
  queryId: query_id,
  messages: wsMsg,
}) => {
  // Mirrors: FakeTextResponse tool (status: "Writing response…")
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });
  return nothing();
};
