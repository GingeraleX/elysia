/**
 * Routing prompt builder (single responsibility: text assembly)
 *
 * Derives every tool-dependent sentence from the catalog it is handed, so
 * a new registry row reaches the model without editing this module. The
 * orchestrator in `agent-service.ts` owns the HTTP exchange and the
 * fallback choice; it does not own the prompt.
 *
 * Moved verbatim out of `agent-service.ts` in the Phase-4 split;
 * only the `export` keyword was added to the names the orchestrator calls.
 */

import { toolRegistry, type ToolSpec } from "../../domain/graph/tool-registry";

/**
 * Build the routing prompt from the catalog it is handed.
 *
 * Every tool-dependent sentence — the offered list, the "unavailable because
 * no collections" note, and the documents-vs-internet policy — is derived from
 * the specs rather than written per tool id. A new registry row therefore
 * reaches the model without editing this function; the default catalog
 * reproduces the previous wording byte for byte, which is what the default
 * catalog test pins.
 */
export function buildRoutingPrompt(input: {
  userQuery: string;
  hasCollections: boolean;
  conversationHistory: string;
  availableTools: readonly string[];
  /** The full catalog, so tools that exist but are not offered can be named. */
  specs?: readonly ToolSpec[];
}): { system: string; user: string } {
  const {
    userQuery,
    hasCollections,
    conversationHistory,
    availableTools,
    specs = toolRegistry.specs,
  } = input;

  const offered = availableTools
    .map((id) => specs.find((spec) => spec.id === id))
    .filter((spec): spec is ToolSpec => spec !== undefined);

  const quoted = (list: readonly ToolSpec[]) => list.map((spec) => `"${spec.id}"`).join("/");
  const listOf = (list: readonly ToolSpec[]) => {
    const ids = list.map((spec) => `"${spec.id}"`);
    if (ids.length <= 1) return ids.join("");
    return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
  };
  const ofCategory = (category: ToolSpec["category"]) =>
    offered.filter((spec) => spec.category === category);

  const toolList = offered.map((spec) => `- "${spec.id}": ${spec.description}`).join("\n");

  // A dependency the deployment does not satisfy is stated once, naming every
  // tool it removes — including tools added after this code was written.
  const unavailable = specs.filter((spec) => spec.requiresCollections && !hasCollections);
  const unavailableNote =
    unavailable.length > 0
      ? `\n\nNOTE: ${listOf(unavailable)} are UNAVAILABLE because no knowledge base collections are selected by the user.`
      : "";

  // Catalog order is the routing order: the first collection-backed tool is the
  // default document path, the rest are the alternatives a request can name.
  const documentTools = offered.filter((spec) => spec.requiresCollections);
  const [primaryDocument, ...alternativeDocuments] = documentTools;
  const web = ofCategory("web");
  const lines: string[] = [];
  if (primaryDocument) {
    const alternatives =
      alternativeDocuments.length > 0 ? ` (or ${quoted(alternativeDocuments)})` : "";
    lines.push(
      `- The user's own documents, records, customers, orders, products or reports → "${primaryDocument.id}"${alternatives}.`,
    );
  }
  if (web.length > 0) {
    lines.push(
      `- The outside world — the news, the weather, today's prices, a score, a version → ${quoted(web)}.`,
    );
  }
  const responses = ofCategory("response");
  if (responses.length > 0) {
    lines.push(`- Conversation, greetings, capability questions → ${quoted(responses)}.`);
  }
  if (web.length > 0) {
    lines.push(
      "- The documents are the default: a question about a company, a product, a person or a document is answered from them, whatever the wording sounds like — the tenant's own company is the most likely one being asked about.",
      "- Use the web only when the user asks for the internet, or the question is unmistakably about the outside world (news, weather, current prices, versions, public results).",
    );
  }

  const policyNote =
    web.length > 0 ? `\n\nROUTING POLICY (documents vs internet):\n${lines.join("\n")}` : "";

  const historySection = conversationHistory
    ? `\n\nRecent conversation:\n${conversationHistory}`
    : "";

  return {
    system: `You are a routing agent for an AI assistant. Your ONLY job is to select the best tool for the user's request.

Available tools:
${toolList}${unavailableNote}${policyNote}

Respond with ONLY valid JSON in this exact format:
{"tool": "<tool_name>", "reasoning": "<one sentence why>"}

Do not add any other text before or after the JSON.`,
    user: `${historySection}\n\nUser message: "${userQuery}"\n\nWhich tool should handle this?`,
  };
}
