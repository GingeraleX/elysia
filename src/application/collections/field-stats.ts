/**
 * The pure per-field statistics pass — no I/O, no model call, no socket.
 *
 * The analysis stage samples up to `MAX_SAMPLE` objects out of a collection
 * and asks the LLM to describe what it sees. The prompt is assembled from
 * `FieldStat` records computed here, so anything this module gets wrong
 * becomes a wrong summary in the workspace rather than a visible error. It
 * is deliberately free of the Weaviate client and the LLM transport so its
 * behaviour can be pinned in `tests/no-reqs/field-stats.test.ts` without
 * booting anything.
 */

export interface FieldStat {
  name: string;
  inferred_type: "string" | "number" | "boolean" | "date" | "object" | "unknown";
  unique_count: number;
  null_count: number;
  top_values: Array<{ value: string; count: number }>;
  min?: number | string;
  max?: number | string;
  mean?: number;
  sample_text_lengths?: { min: number; max: number; mean: number };
  description?: string;
}

/**
 * Majority-vote inference over one column's sampled values.
 *
 * The order of the branches is the whole contract:
 *  1. `null`, `undefined` and `""` are filtered out — an all-empty sample
 *     returns "unknown" rather than picking a winner from an empty list.
 *  2. `boolean`, `number` and `object` are structural — no parsing needed.
 *  3. `string` values then check the ISO-8601 prefix BEFORE the numeric
 *     branch, so a timestamp never falls through to "number" even when
 *     `Number("2026-11-06")` would be NaN.
 *  4. A non-empty numeric string becomes "number"; everything else "string".
 *
 * The fallback `?? "text"` on the winner line is deliberately unreachable
 * today (the caller always samples at least one record), but leaving it as a
 * comment rather than a throw matches the pre-existing behaviour: this
 * helper has never thrown, and the analysis pipeline does not catch one.
 */
export function inferType(samples: unknown[]): FieldStat["inferred_type"] {
  const nonNull = samples.filter((v) => v !== null && v !== undefined && v !== "");
  if (nonNull.length === 0) return "unknown";
  const types = nonNull.map((v) => {
    if (typeof v === "boolean") return "boolean";
    if (typeof v === "number") return "number";
    if (typeof v === "object") return "object";
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return "date";
    if (!isNaN(Number(s)) && s.trim() !== "") return "number";
    return "string";
  });
  const counts: Record<string, number> = {};
  for (const t of types) counts[t] = (counts[t] ?? 0) + 1;
  const [winner] = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return (winner?.[0] ?? "text") as FieldStat["inferred_type"];
}

/**
 * Rolls one column into a `FieldStat`.
 *
 * Three rules a reviewer cannot infer from the code and are pinned by tests:
 *   - `null_count` treats `""` as null (a blank cell is not data), while
 *     `unique_count` treats `""` as a real value, because the frequency loop
 *     only skips `null`/`undefined`. That asymmetry is the current behaviour
 *     and the analysis prompt's "N unique values" phrasing depends on it.
 *   - Top-value keys are truncated at 100 characters so a blob field does
 *     not dominate the frequency map. The truncated string is what reaches
 *     the prompt; a reviewer sees the sample, not the whole blob.
 *   - Numeric min/max/mean only run when `inferred_type === "number"`, and
 *     text lengths only when `"string"` — the empty string is excluded from
 *     the length sample, so an all-blank column reports no length stats.
 */
export function computeFieldStat(name: string, values: unknown[]): FieldStat {
  const inferred_type = inferType(values);
  const nullCount = values.filter((v) => v === null || v === undefined || v === "").length;

  const freq: Record<string, number> = {};
  for (const v of values) {
    if (v !== null && v !== undefined) {
      const key = String(v).slice(0, 100);
      freq[key] = (freq[key] ?? 0) + 1;
    }
  }
  const top_values = Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([value, count]) => ({ value, count }));

  const uniqueKeys = new Set(Object.keys(freq));

  const stat: FieldStat = {
    name,
    inferred_type,
    unique_count: uniqueKeys.size,
    null_count: nullCount,
    top_values,
  };

  if (inferred_type === "number") {
    const nums = values
      .filter((v) => v !== null && v !== undefined && !isNaN(Number(v)))
      .map(Number);
    if (nums.length > 0) {
      stat.min = Math.min(...nums);
      stat.max = Math.max(...nums);
      stat.mean = nums.reduce((a, b) => a + b, 0) / nums.length;
    }
  }

  if (inferred_type === "string") {
    // The predicate form is what narrows `unknown[]` to `string[]` inside
    // `.map`; the pre-extraction code wrote `.map((v) => (v as string).length)`
    // to get the same result, which the suppression guard does not flag but
    // which erases the type the filter already proved.
    const lengths = values
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map((v) => v.length);
    if (lengths.length > 0) {
      stat.sample_text_lengths = {
        min: Math.min(...lengths),
        max: Math.max(...lengths),
        mean: Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length),
      };
    }
  }

  return stat;
}
