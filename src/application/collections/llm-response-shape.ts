/**
 * Pure post-processing of an LLM text response — no I/O, no socket.
 *
 * The model is asked to wrap its answer in `<ANSWER>…</ANSWER>` tags, but
 * thinking models (Qwen3, DeepSeek-R1, anything running under llama-server
 * with the thinking template) sometimes emit the reasoning chain anyway —
 * either as XML `<think>…</think>`, as a series of plain-text "Thinking:"
 * / "Analyze the Request:" / "Step 1:" headings, or as a prompt-echo of the
 * structured system-prompt skeleton. `stripThinkingFromLLMText` unwinds all
 * three shapes; `tryParseJson` layers the same unwinding in front of
 * `JSON.parse` so a fenced ```json block or an ANSWER-wrapped object still
 * decodes.
 *
 * Both functions are pure string transformations and their behaviour is
 * pinned by `tests/no-reqs/llm-response-shape.test.ts`. Splitting them out
 * of the analysis service means the transport module does not have to know
 * how a thinking chain looks, and a change to either shape is a test change,
 * not a service change.
 */

import { logWarn } from "../../shared/pipeline-logger";

/**
 * Strips residual thinking preamble from a raw LLM answer.
 *
 * Order of operations matters:
 *   0. If the model honoured the ANSWER wrap, everything else is noise —
 *      return the wrapped content and stop.
 *   1. XML thinking blocks (closed and unclosed variants).
 *   2. Plain-text reasoning headings — walks every heading and drops its
 *      paragraph, with a 30-iteration guard so a pathological response
 *      cannot spin here forever.
 *   3. If the whole thing started with headings, the last substantial
 *      prose paragraph (one that ends in `.`/`!`/`?` and itself has no
 *      heading inside) wins; if there is none, returns empty and the
 *      caller falls through to its heuristic summary.
 *   4. Long heading-heavy output uses the same last-paragraph rule.
 *   5. A final density check on `Label: value` lines: if more than 35%
 *      of the lines still look like a prompt-echo, the function returns
 *      empty rather than passing off the echo as content.
 */
export function stripThinkingFromLLMText(text: string): string {
  // 0. Explicit answer marker — model was asked to wrap answer in <ANSWER>...</ANSWER>
  const answerMatch = text.match(/<ANSWER>([\s\S]*?)<\/ANSWER>/i);
  const answer = answerMatch?.[1];
  if (answer !== undefined) return answer.trim();

  // 1. XML <think>/<thinking>/<|channel>thought blocks
  let out = text
    .replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    // unclosed tags
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/<thinking>[\s\S]*$/gi, "")
    .trim();

  // 2. Plain-text reasoning headings — covers all known Qwen3/DeepSeek
  // variants. Also catches prompt-echo patterns where the model repeats the
  // system prompt structure.
  const THINK_HEADING_RE =
    /^[\s*#]*(Thinking(?: Process)?:|Analyze the Request:|Analyze the Input(?: Data)?:|Chain of Thought:|Reasoning:|Observations?:|Step \d+:|Now,? let(?:'s| me)|Let(?:'s| me) (?:analyze|think|break)|Consider(?:ing)?:|Given the above|Based on the|Summary of [Tt]hinking:|Final [Aa]nswer:|Collection Name:|Fields?:|Sample Rows?:|Role:|Task:|Content Requirements?:|Constraints?:|Input Data:|Output Format:|Instructions?:)/im;

  const startsWithThinking = THINK_HEADING_RE.test(out.slice(0, 200));

  let iterations = 0;
  let m = THINK_HEADING_RE.exec(out);
  while (m && iterations++ < 30) {
    const headingEnd = m.index + m[0].length;
    const after = out.slice(headingEnd);
    const boundaryIdx = after.search(/\n{2,}\S/);
    if (boundaryIdx !== -1) {
      out = (out.slice(0, m.index) + out.slice(headingEnd + boundaryIdx)).trim();
    } else {
      out = out.slice(0, m.index).trim();
      break;
    }
    m = THINK_HEADING_RE.exec(out);
  }

  // 3. If the response started with thinking headings and the remaining
  //    content looks like structured analysis data (not prose), fall back
  //    to the last substantial paragraph.
  const ANALYSIS_DATA_RE =
    /^[\s*]*(Collection Name:|Fields?:|[a-z_][\w]*:\s+[a-z]|\*\s|Role:|Task:|Content Requirements?:|Constraints?:)/im;
  const isStillAnalysisData = out.length > 0 && ANALYSIS_DATA_RE.test(out.slice(0, 300));

  if (startsWithThinking || isStillAnalysisData) {
    const paragraphs = out
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 40);
    const lastGoodPara = [...paragraphs].reverse().find((p) => /[.!?]$/.test(p));
    if (lastGoodPara && !THINK_HEADING_RE.test(lastGoodPara.slice(0, 100))) return lastGoodPara;
    if (startsWithThinking) return "";
  }

  // 4. If output is still very long and heading-heavy, use last paragraph.
  if (out.length > 400) {
    const colonLines = out.split("\n").filter((l) => l.trim().endsWith(":")).length;
    const totalLines = out.split("\n").filter((l) => l.trim().length > 0).length;
    if (colonLines / Math.max(totalLines, 1) > 0.2) {
      const paragraphs = out
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter((p) => p.length > 40);
      const lastGoodPara = [...paragraphs].reverse().find((p) => /[.!?]$/.test(p));
      if (lastGoodPara) return lastGoodPara;
    }
  }

  // 5. Final density guard — a prompt-echo masquerading as an answer.
  {
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const labelValueLines = lines.filter((l) => /^[*\s]*[A-Za-z][^:]{0,40}:\s+\S/.test(l)).length;
    if (lines.length > 0 && labelValueLines / lines.length > 0.35) {
      logWarn(
        `[CollectionAnalysis] stripThinkingFromLLMText — still looks like thinking (${labelValueLines}/${lines.length} label:value lines), returning empty`,
      );
      return "";
    }
  }

  return out;
}

/**
 * Decodes a JSON object out of a response the model was asked to wrap.
 *
 * The candidate is picked in order: an `<ANSWER>` block, thinking-stripped
 * text, a fenced ```json block, then — if the survivor still does not start
 * with `{` or `[` — the outermost bracket pair the string contains. If none
 * of that parses, returns `null`. Callers treat `null` as "this LLM output
 * is not JSON"; they do NOT distinguish the four failure shapes, because
 * the correct recovery is the same for each: fall back to a heuristic or
 * leave the field unset.
 */
export function tryParseJson(raw: string): unknown {
  const answerMatch = raw.match(/<ANSWER>([\s\S]*?)<\/ANSWER>/i);
  const candidate0 = answerMatch?.[1]?.trim() ?? null;

  const withoutThink = stripThinkingFromLLMText(candidate0 ?? raw);
  const fenceMatch = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonStr = fenceMatch?.[1]?.trim() ?? withoutThink.trim();
  const jsonStart = jsonStr.search(/[{[]/);
  const jsonEnd = Math.max(jsonStr.lastIndexOf("}"), jsonStr.lastIndexOf("]"));
  const candidate =
    jsonStart !== -1 && jsonEnd > jsonStart ? jsonStr.slice(jsonStart, jsonEnd + 1) : jsonStr;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}
