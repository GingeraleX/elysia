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
  /** Appended after everything else, as its own section. */
  extra?: string;
}

/**
 * The system message, in the parts it is made of.
 *
 * The message the model receives is one opaque string, and an operator reading
 * it has no way to tell which part of it is the product instruction, which is
 * the tenant's own configuration, and which is the retrieved documents — the
 * last of which is usually most of it. The parts are the same text, cut along
 * the seams the message is already built from, so the trace can say how big
 * each contribution was without the prompt changing by a character.
 */
export interface SystemMessageParts {
  /** The product instruction every turn starts with. */
  instruction: string;
  /** Who the assistant speaks for. */
  identity: string;
  /** The tenant's agent configuration. */
  agent: string;
  /** The language the answer must be in. */
  language: string;
  /** The retrieved records, and anything else the caller adds to them. */
  context: string;
  /**
   * The summary of the retrieved records.
   *
   * Empty when there is none: a turn that retrieved nothing, a turn whose
   * preset turned the summary off, and a turn whose summariser would not answer
   * all read the records alone.
   */
  summary: string;
  /** Whatever the caller appends after everything else. */
  extra: string;
  /** The whole message, in the order the pipeline sends it. */
  text: string;
}

/**
 * The parts of the message, without the text they make up.
 *
 * The text is derived from the parts, so a caller that adds a part adds it in
 * one place and the text follows.
 */
type MessageSections = Omit<SystemMessageParts, "text">;

/**
 * The message, in the order the pipeline sends it.
 *
 * One place, because the parts are joined in three — when the message is
 * built, when the parts of a multi-tool turn are composed, and when the
 * summary is added — and a fourth copy would be a fourth order.
 */
function joinSections(sections: MessageSections): string {
  return `${sections.instruction}${sections.identity}${sections.agent}${sections.language}${
    sections.context
  }${sections.summary}${sections.extra}`;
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
  return buildSystemMessageParts(environmentResults, uiLocale, agent, options).text;
}

/**
 * The same message, cut along its seams.
 *
 * The joined `text` is the message the pipeline has always sent: the sections
 * are the same strings, in the same order, with the same separators.
 */
export function buildSystemMessageParts(
  environmentResults: EnvRecord[],
  uiLocale?: string,
  agent?: AgentPersona,
  options: SystemMessageOptions = {},
): SystemMessageParts {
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

  const instruction = BRAIN_SYSTEM_INSTRUCTION;
  const extra = options.extra ?? "";

  const message: MessageSections = {
    instruction,
    identity: identityLine,
    agent: agentLine,
    language: languageLine,
    context: contextSection,
    summary: "",
    extra,
  };

  return { ...message, text: joinSections(message) };
}

/**
 * The system message of a turn that ran more than one tool.
 *
 * The instruction, the identity, the agent configuration and the language are
 * the same for every tool of a turn, so they are written once. The contexts
 * are not the same, and each tool's context is appended in the order the tools
 * ran — so the answer is written once, over everything the walk found.
 *
 * One tool, one message: the composed text is the text that tool's own parts
 * already carried, character for character.
 */
export function composeSystemMessage(parts: SystemMessageParts[]): SystemMessageParts {
  const first = parts[0];
  if (!first) {
    return {
      instruction: "",
      identity: "",
      agent: "",
      language: "",
      context: "",
      summary: "",
      extra: "",
      text: "",
    };
  }
  const identity = parts.find((part) => part.identity)?.identity ?? "";
  const agent = parts.find((part) => part.agent)?.agent ?? "";
  const language = parts.find((part) => part.language)?.language ?? "";
  const context = parts
    .map((part) => part.context)
    .filter((part) => part.trim())
    .join("");
  const extra = parts
    .map((part) => part.extra)
    .filter((part) => part.trim())
    .join("");
  const message: MessageSections = {
    instruction: first.instruction,
    identity,
    agent,
    language,
    context,
    // The summary is a step of the turn rather than of one tool, so it is not
    // composed here: the turn adds it once, over everything the walk found.
    summary: "",
    extra,
  };
  return { ...message, text: joinSections(message) };
}

/**
 * The prompt with the summary of the retrieved records.
 *
 * The summary is a section of its own, between the context it was made of and
 * whatever the caller appends after it. An empty summary is not a section: a
 * turn with nothing to summarise keeps the prompt it had, character for
 * character.
 */
export function withSummary(parts: SystemMessageParts, summary: string): SystemMessageParts {
  const text = summary.trim();
  if (!text) return parts;
  const section = `\n\n---\n\n## SUMMARY OF THE RETRIEVED DOCUMENTS\n\n${text}`;
  const message: MessageSections = { ...parts, summary: section };
  return { ...message, text: joinSections(message) };
}

/**
 * The prompt with extra sections appended to it.
 *
 * A turn sometimes has to tell the model things the retrieved context cannot:
 * that a tool failed, that the reader rated the previous answer. Each of those
 * is a section appended after everything else, and the prompt is the same text
 * with or without them — so one helper does the appending, rather than each
 * caller splicing the text into the parts itself.
 *
 * An empty section is not a section: a turn with nothing to add keeps the
 * prompt it had, character for character.
 */
export function withExtras(
  parts: SystemMessageParts,
  ...sections: (string | undefined)[]
): SystemMessageParts {
  const extra = sections
    .map((section) => section?.trim() ?? "")
    .filter((section) => section.length > 0)
    .join("\n\n");
  if (!extra) return parts;
  return {
    ...parts,
    extra: parts.extra ? `${parts.extra}\n\n${extra}` : extra,
    text: parts.text ? `${parts.text}\n\n${extra}` : extra,
  };
}

/**
 * How much each section of the prompt took.
 *
 * The sizes, not the text: the prompt can hold the tenant's own documents,
 * and the trace is persisted with the transcript.
 */
export function promptSectionSizes(parts: SystemMessageParts): { name: string; chars: number }[] {
  return (
    [
      { name: "instruction", chars: parts.instruction.length },
      { name: "identity", chars: parts.identity.length },
      { name: "agent", chars: parts.agent.length },
      { name: "language", chars: parts.language.length },
      { name: "context", chars: parts.context.length },
      { name: "summary", chars: parts.summary.length },
      { name: "extra", chars: parts.extra.length },
    ] satisfies { name: string; chars: number }[]
  ).filter((section) => section.chars > 0);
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
