/**
 * Decision-answer parser and tool recoverer
 *
 * Turns whatever the routing model answered — fenced JSON, prose, a
 * thinking block, a truncated object, a bare word — back into a tool
 * name, or reports that nothing usable came back. Pure: no I/O, no
 * registry, no clock.
 *
 * Moved verbatim out of `agent-service.ts` in the Phase-4 split;
 * only the `export` keyword was added to the names the orchestrator calls.
 */

import type { ToolName } from "../../domain/graph/tool-registry";

/**
 * Parse the routing answer.
 *
 * Reasoning models sometimes wrap the object in prose or a code fence, and a
 * truncated sample leaves the closing brace missing. One unparsable answer used
 * to drop the whole turn onto the keyword fallback — i.e. straight back into
 * "Search Documents" — so salvage the first complete {...} block instead.
 */
export function parseDecision(raw: string): { tool?: string; reasoning?: string } | null {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const candidates = [cleaned];
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { tool?: string; reasoning?: string };
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Recover the tool name when the answer is not parseable JSON.
 *
 * A gateway that routes "auto" to whatever model is free sometimes answers in
 * prose ("I would use query because…") or with a JSON object cut short. The
 * tool name is still in there, so read it from the structured-looking part
 * before giving up on the answer.
 */
export function extractTool(raw: string, allowed: ToolName[]): ToolName | null {
  const parsed = parseDecision(raw);
  if (parsed?.tool && allowed.includes(parsed.tool as ToolName)) return parsed.tool as ToolName;

  // {"tool": "query" …} or tool=query, including truncated objects.
  const labelled = raw.match(/["']?tool["']?\s*[:=]\s*["']?([a-z_]+)/i)?.[1];
  if (labelled && allowed.includes(labelled as ToolName)) return labelled as ToolName;

  // Distinctive names (underscored) survive even in plain prose, so take the
  // first one mentioned. "query" is NOT scanned loose: it is an ordinary English
  // word and would match the explanation, not the decision.
  let earliest: { at: number; tool: ToolName } | null = null;
  for (const tool of allowed) {
    if (!tool.includes("_")) continue;
    const at = raw.toLowerCase().indexOf(tool);
    if (at >= 0 && (!earliest || at < earliest.at)) earliest = { at, tool };
  }
  if (earliest) return earliest.tool;

  // A bare one-word answer.
  const bare = raw
    .trim()
    .replace(/[.\s"'`]/g, "")
    .toLowerCase();
  if (allowed.includes(bare as ToolName)) return bare as ToolName;

  return null;
}
