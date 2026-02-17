/** Phrases that make a question depend on the previous one. */
const REFERENTIAL_PATTERNS =
  /\b(that|this|those|these|it|they|them|again|continue|more|previous|earlier|above|before|last|you said|you mentioned|follow.?up|the others?|the differences?|differences? between|compared?)\b/i;

export function buildConversationMessages(
  query: string,
  history: Array<{ role?: string; content?: string; type?: string; text?: string }>
): Array<{ role: string; content: string }> {
  if (!history || history.length === 0) return [];
  if (!REFERENTIAL_PATTERNS.test(query)) return [];

  // Include last 4 turns max (2 user + 2 assistant) to stay token-efficient
  const recent = history.slice(-4);
  return recent
    .map((t) => ({
      role: (t.role === "assistant" || t.type === "system") ? "assistant" : "user",
      content: (t.content || t.text || "").slice(0, 500),
    }))
    .filter((m) => m.content.length > 0);
}
