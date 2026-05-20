/**
 * The system message: persona + identity + language + retrieved context.
 *
 * Split out of `brain-service.ts`. Composing the message is the one thing the
 * chat pipeline actually calls; the prompt text and the context formatter live
 * beside this file, so each can be read without the others.
 */
import { BRAND_NAME, BRAIN_SYSTEM_INSTRUCTION } from "./instruction";
import {
  detectCorporateIdentity,
  formatEnvironmentContext,
  type EnvRecord,
} from "./environment-context";

/**
 * Per-conversation agent persona fields — the TS counterpart of the Python
 * tree's Atlas (style / agent_description / end_goal). Resolved in /ws/query
 * from the tenant Settings config, overlaid by the chat configuration panel.
 */
export interface AgentPersona {
  style?: string;
  description?: string;
  endGoal?: string;
}

/**
 * Extras for turns that are not answered from the knowledge base.
 */
export interface SystemMessageOptions {
  /** Extra section appended after the business context (e.g. web results). */
  extraContext?: string;
  /** Replaces the "no documents found" notice when there are no records. */
  emptyNotice?: string;
}

/**
 * Builds the full system message for the LLM, combining the persona instruction
 * with formatted environment context from Weaviate results.
 *
 * When retrieved records contain a detectable company identity (via filename or
 * raw_details.company_name), the persona is dynamically adapted to that company —
 * mirrors remote/elysia/elysia/api/utils/verticals.py get_vertical_system_instruction()
 *
 * The agent persona fields mirror the Atlas fields DSPy receives in Python
 * (elysia_chain_of_thought.py injects tree_data.atlas into every prompt).
 */
export function buildSystemMessage(
  environmentResults: EnvRecord[],
  uiLocale?: string,
  agent?: AgentPersona,
  options: SystemMessageOptions = {},
): string {
  const context = formatEnvironmentContext(environmentResults, options.emptyNotice);

  // Detect company identity from retrieved records — ports verticals.py.
  // Fall back to the product brand so the persona line is never empty —
  // without it the model has no anchor and drifts to its pretrained name.
  const identity = detectCorporateIdentity(environmentResults) || BRAND_NAME;
  const identityLine = identity
    ? `\n\n> **YOU ARE THE AI ASSISTANT OF: ${identity.toUpperCase()}**\n> Refer to the company as "we" / "our". Answer as an internal expert employee.\n`
    : "";

  // The persona already says "same language as the user", which is ambiguous on a
  // one-word question or when the user types in a second language. The interface
  // language (resolved once by the frontend: cookie → Accept-Language → default)
  // is the better default, and the explicit request heuristic in decideIntent still
  // lets "rispondi in inglese" override it.
  const languageLine = uiLocale
    ? `\n\n### LANGUAGE\nRespond in **${LANGUAGE_NAMES[uiLocale] ?? "English"}** — the language of the interface the user is reading.\nSwitch only if the user explicitly asks for another language.`
    : "";

  // Agent configuration (per-chat panel / Settings) — same fields the Python
  // prompts receive via the Atlas. Only emitted when at least one is set.
  const agentLines = [
    agent?.description?.trim() ? `> Role: ${agent.description.trim()}` : "",
    agent?.style?.trim() ? `> Style: ${agent.style.trim()}` : "",
    agent?.endGoal?.trim() ? `> End goal: ${agent.endGoal.trim()}` : "",
  ].filter(Boolean);
  const agentLine = agentLines.length
    ? `\n\n### AGENT CONFIGURATION\n${agentLines.join("\n")}\nApply the style and role above to every answer.\n`
    : "";

  // One section per context source. The heading appears only when the context is
  // non-empty, which for a turn with no records depends on the CALLER passing
  // `emptyNotice: ""` — otherwise `formatEnvironmentContext` answers with the
  // knowledge-base notice, that counts as context, and a web-search turn ends up
  // carrying both the notice and its pages. `tool-stage` does pass it; this
  // module does not enforce it.
  const sections: string[] = [];
  if (context.trim()) {
    sections.push(`## RETRIEVED BUSINESS CONTEXT\n\n${context}`);
  }
  if (options.extraContext?.trim()) {
    sections.push(options.extraContext.trim());
  }
  const contextSection = sections.length ? `\n\n---\n\n${sections.join("\n\n")}` : "";

  return `${BRAIN_SYSTEM_INSTRUCTION}${identityLine}${agentLine}${languageLine}${contextSection}`;
}

/** UI locale → language name, mirroring frontend/app/i18n/locales.ts. */
const LANGUAGE_NAMES: Record<string, string> = {
  en: "English",
  it: "Italian",
  de: "German",
  fr: "French",
  es: "Spanish",
  pt: "Portuguese",
};
