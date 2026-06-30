/**
 * Reading a model's thinking out of an answer.
 *
 * A thinking model leaves its chain in one of two places: inside the answer
 * text, wrapped in `<think>…</think>`, or in the `reasoning_content` field a
 * server uses when it separates the two. Both are read here, so the router
 * (which answers with JSON) and the answer stage (which streams) agree on
 * what counts as a chain.
 *
 * Pure: no clock, no I/O. The chain itself never leaves the server — it can
 * hold the tenant's own documents — so what the trace keeps is a summary of
 * it, written elsewhere.
 */

/** The `<think>…</think>` blocks in a text, in the order they appear. */
export function thinkBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /<think>([\s\S]*?)<\/think>/gi;
  let match = pattern.exec(text);
  while (match !== null) {
    const body = match[1]?.trim();
    if (body) blocks.push(body);
    match = pattern.exec(text);
  }
  return blocks;
}

/**
 * The chain a message carried, if any.
 *
 * `reasoning_content` is only a chain when the answer was somewhere else: a
 * model that answers in `reasoning_content` has put its *answer* there, and
 * summarising a decision object as if it were reasoning would be nonsense.
 * So the field counts as a chain only when the answer text has something in
 * it once the thinking blocks are removed.
 */
export function chainFromMessage(content: string, reasoningContent: string): string {
  const blocks = thinkBlocks(content);
  const answered = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const reasoning = reasoningContent.trim();
  if (reasoning && answered) blocks.push(reasoning);
  return blocks.join("\n\n");
}
