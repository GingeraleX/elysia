/**
 * Conversation titles.
 *
 * The sidebar shows these at 12–13px in a ~15rem column, so a title has to be
 * short and descriptive — a full sentence wraps into three unreadable lines and
 * a raw query prefix ("chi ha vinto il") reads like a bug. Everything that can
 * reach a title goes through sanitizeTitle: the model's answer, the stored
 * transcript, and the repair pass over old conversations.
 *
 * Shared by the chat pipeline and the diagnostics route on purpose — a title
 * repaired later must look exactly like one written live.
 */

import { languageInstruction, type Locale } from "../../domain/locales";

const MAX_CHARS = 52;
const MAX_WORDS = 7;

/**
 * The naming contract. A JSON field, not a prose instruction: the gateway
 * routes "auto" to whatever model is free, and some of them parrot instructions
 * back ("We need answer title only") instead of following them. A bare JSON
 * field is far harder to echo, and sanitizeTitle rejects the echo anyway.
 *
 * The example value is a placeholder, never a real title. A lazy model copies
 * the example verbatim, and a plausible one ("Pricing comparison") would slip
 * past every guard and name an unrelated chat in the wrong language. "…" cannot
 * survive sanitizeTitle — no alphanumeric, brace-led — so a copy falls back to
 * the user's question, which is always meaningful.
 */
const TITLE_CONTRACT =
  'Name this chat. Reply with a JSON object like {"title":"…"} and nothing else.';

/**
 * The naming prompt in the reader's language — the same instruction /util/title
 * appends, so a pipeline title and a repaired title ask for the same language.
 */
export function titleSystemPrompt(locale: Locale): string {
  return `${TITLE_CONTRACT} ${languageInstruction(locale)}`;
}

/** Models like to wrap titles in quotes, markdown, or a "Title:" label. */
const LEADING_LABEL = /^(?:title|titolo|conversation title)\s*[:\-–]\s*/i;
/**
 * A refusal, a prompt echo or a thinking preamble is not a title — fall back to
 * the query. The gateway sometimes routes the naming call to a chatty model
 * that describes its input ("The user gave a snippet: \"chi ha vinto…") or
 * parrots the instruction back ("We need answer title only") instead of
 * answering, and that text must never reach the sidebar.
 */
const NON_TITLE =
  /^(?:i'm sorry|i am sorry|i cannot|i can't|as an ai|mi dispiace|non posso|ecco|here(?:'s| is)|the user|user\s*:|assistant\s*:|system\s*:|prompt\s*:)/i;
const PROMPT_ECHO = /\b(snippet|user prompt|conversation snippet|the conversation|given)\b/i;
/**
 * Instruction grammar leaking into the answer.
 *
 * Models that ignore the "reply with the title only" contract answer with a
 * fragment of the contract itself. These phrases are how that looks, and a real
 * chat title never contains them.
 */
const INSTRUCTION_ECHO =
  /\b(?:title only|only (?:the )?title|answer only|only (?:the )?answer|reply with|respond with|return only|output only|the title|a title|in \d+[- ]\d+ words|in \d+ words|we need|i need|let me|we should|i should|must answer|the user(?:'s| asked| wants| said)|the assistant|this conversation|the conversation)\b/i;

/** True when the text reads as an instruction rather than as a name. */
export function looksLikeInstruction(text: string): boolean {
  if (!text) return false;
  // A bare JSON object is a contract leftover, not a name.
  if (/^\s*\{/.test(text)) return true;
  return PROMPT_ECHO.test(text) || INSTRUCTION_ECHO.test(text) || NON_TITLE.test(text);
}

/**
 * Titles must name the topic, not the instruction.
 *
 * "Summarise in one sentence what the document says about pricing" makes a
 * useless title; cutting to the first interrogative keeps the subject. Only
 * applied when the question is long enough for the lead to be noise.
 */
function stripInstructionLead(text: string): string {
  const match = text.match(
    /\b(?:what|how|why|which|who|when|where|che\s+cosa|cosa|come|perch[ée]|quale|quali|quanto|quanta|quanti|quante)\b/i,
  );
  if (match && match.index !== undefined && match.index >= 6 && match.index < 40) {
    return text.slice(match.index);
  }
  return text;
}

/**
 * Reduce arbitrary model output to a short, single-line title.
 *
 * `fallbackQuery` is used when the candidate is empty or is not a title at
 * all; passing the user's question keeps the sidebar meaningful even when the
 * naming call fails.
 */
export function sanitizeTitle(raw: string, fallbackQuery = ""): string {
  let candidate = (raw ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, " ")
    .replace(/^[\s"'“”‘’\-–—•.]+|[\s"'“”‘’\-–—•.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  candidate = candidate.replace(LEADING_LABEL, "").trim();

  // A JSON object ({"title":"…"}) is the contract we ask for; keep its field
  // when the caller could not parse it itself.
  const jsonField = candidate.match(/["']?title["']?\s*:\s*["']([^"']{2,90})["']/i)?.[1];
  if (jsonField) candidate = jsonField.trim();

  if (!candidate || looksLikeInstruction(candidate) || !/[a-z0-9]/i.test(candidate)) {
    candidate = stripInstructionLead((fallbackQuery ?? "").replace(/\s+/g, " ").trim());
  }
  if (!candidate) return "New chat";

  // Prefer the first sentence: "What is Enviria? Answer in two sentences" names
  // the topic before the question mark, and that reads far better than a cut
  // made in the middle of the instruction that follows.
  const firstSentence = (candidate.split(/[.!?;]+/)[0] ?? candidate).trim();
  if (firstSentence.split(" ").length >= 2) candidate = firstSentence;

  // Word-boundary truncation: cutting mid-word looks like a rendering bug.
  const words = candidate.split(" ");
  if (words.length > MAX_WORDS) candidate = words.slice(0, MAX_WORDS).join(" ");
  if (candidate.length > MAX_CHARS) {
    const cut = candidate.slice(0, MAX_CHARS);
    const lastSpace = cut.lastIndexOf(" ");
    candidate = (lastSpace > 12 ? cut.slice(0, lastSpace) : cut).trim();
  }

  // A title that ends on a function word ("chi ha vinto il derby di") reads
  // like a broken sentence — drop it instead of leaving the hook.
  candidate = dropTrailingStopwords(candidate);

  candidate = candidate.replace(/[\s.,;:!?…]+$/g, "");
  if (!candidate) return "New chat";

  return candidate.charAt(0).toUpperCase() + candidate.slice(1);
}

const TRAILING_STOPWORDS =
  /\s+(?:di|a|da|in|con|su|per|tra|fra|e|o|che|il|lo|la|i|gli|le|un|una|del|della|dei|delle|al|alla|nel|nella|the|of|to|in|on|at|for|with|and|or|a|an|is|are|was|were)$/i;

/** Strip one or two dangling connectors so the title reads as a phrase. */
function dropTrailingStopwords(text: string): string {
  let out = text;
  for (let i = 0; i < 2; i++) {
    const next = out.replace(TRAILING_STOPWORDS, "");
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

/**
 * Heuristic used by the audit: is a stored title the kind of thing users
 * report as "broken"? Raw query fragments, empty strings and over-long model
 * prose all qualify.
 */
export function isBrokenTitle(title: string | undefined | null, firstQuery?: string): boolean {
  const t = (title ?? "").trim();
  if (!t || t === "Untitled" || t === "New chat") return true;
  if (t.length > MAX_CHARS || t.split(" ").length > MAX_WORDS + 2) return true;
  if (/<think>|\n|```|^\s*\{/.test(t)) return true;
  // A title that is really a fragment of the naming instruction ("We need
  // answer title only") is broken even though it is short.
  if (looksLikeInstruction(t)) return true;
  // A stored title that is a *short* verbatim prefix of the question is the
  // old "first five words" behaviour, which reads as a truncated sentence.
  // A title that is essentially the whole question is not broken — flagging it
  // would make the audit never converge after a repair.
  if (firstQuery) {
    const q = firstQuery.trim().toLowerCase();
    if (q.startsWith(t.toLowerCase()) && t.length <= q.length * 0.85) return true;
  }
  return false;
}
