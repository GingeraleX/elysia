/**
 * Reading a model's answer.
 *
 * A model asked for JSON often answers with JSON wrapped in prose, in a code
 * fence, or with the field name repeated. The title stage, the thinking
 * summariser and the reflection stage all ask for one field, so the way they
 * read it lives here once.
 *
 * The envelope around that field is read here too: every chat completion
 * answers with `{ choices: [{ message: { … } }] }`, and a caller that casts
 * its way into that shape is a caller that can be wrong.
 *
 * Nothing here throws: a model that answered with something else has still
 * answered, and the caller decides what to make of it.
 */

import { isRecord } from "../../shared/json-object";

/**
 * The fields a chat completion may answer with.
 *
 * `content` is where the answer goes; `reasoning_content` is where a thinking
 * model puts it when it answered in its chain instead.
 */
export type AnswerField = "content" | "reasoning_content";

/**
 * The message a chat completion answered with, or null when it answered with
 * nothing this reader can read.
 *
 * The wire shape is the same for every caller, so it is read here once: the
 * title stage, the router, the reflection stage and the analysis transport all
 * answer with it, and none of them owns it.
 */
export function answerMessage(json: unknown): Record<string, unknown> | null {
  if (!isRecord(json)) return null;
  const choices = json.choices;
  if (!Array.isArray(choices)) return null;
  const choice = choices[0];
  if (!isRecord(choice)) return null;
  const message = choice.message;
  return isRecord(message) ? message : null;
}

/** One field of the answer, as it stands: empty when it is absent or not a string. */
export function answerField(message: Record<string, unknown> | null, field: AnswerField): string {
  const value = message?.[field];
  return typeof value === "string" ? value : "";
}

/** The text a chat completion answered with. */
export function answerText(json: unknown): string {
  return answerField(answerMessage(json), "content");
}

/**
 * One field of the JSON the model was asked for.
 *
 * The strict reading wins: a model that answered with the JSON object gets
 * its field. Failing that, the field is read out of the answer as it stands —
 * the model wrote the field, it just did not write it as JSON. Failing that
 * there is no field, and the caller decides.
 */
export function jsonField(raw: string, field: string): string | null {
  const object = jsonObject(
    raw
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim(),
  );
  if (object) {
    const value = object[field];
    if (typeof value === "string") return value;
  }
  const match = new RegExp(`["']?${field}["']?\\s*[:=]\\s*["']([^"']*)["']`, "i").exec(raw);
  return match?.[1] ?? null;
}

/** The JSON object in the text, or nothing when the text holds none. */
export function jsonObject(body: string): Record<string, unknown> | null {
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(body.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
