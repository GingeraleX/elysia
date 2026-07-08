/**
 * What a preset says about how the turn behaves.
 *
 * The graph says which tools the walk may take; the options say what the turn
 * does with what the tools found. Today there is one option — the summary of
 * the retrieved records — and a preset that does not want it says so.
 *
 * Two rules, and they are not the same rule:
 *
 *  - an option this runtime does not know is *ignored*. A preset saved by a
 *    newer version must still run here, and refusing it would take the whole
 *    graph down over a switch nobody reads;
 *  - an option this runtime knows but cannot read is a mistake, and it is
 *    reported: a switch that says "yes" in a language the runtime does not
 *    understand would be read as whatever the reader felt like.
 */

import { isRecord } from "../../shared/json-object";
import type { PresetOptions } from "@enviria/contracts";

/** The options of a graph, read — or the reason they could not be read. */
export type PresetOptionsResult =
  { ok: true; options?: PresetOptions } | { ok: false; detail: string };

/**
 * Read the options of a stored graph.
 *
 * Absent means "the defaults", so a graph that says nothing about the summary
 * keeps the summary.
 */
export function parsePresetOptions(raw: unknown): PresetOptionsResult {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isRecord(raw)) {
    return { ok: false, detail: "graph.options must be an object" };
  }

  const summarise = raw.summarise;
  if (summarise !== undefined && typeof summarise !== "boolean") {
    return { ok: false, detail: "graph.options.summarise must be true or false" };
  }

  return summarise === undefined ? { ok: true } : { ok: true, options: { summarise } };
}

/**
 * Whether the turn under this graph summarises the records it retrieved.
 *
 * On by default: the summary is the capability, and a preset that does not
 * want it turns it off.
 */
export function presetSummarises(graph: { options?: PresetOptions }): boolean {
  return graph.options?.summarise !== false;
}
