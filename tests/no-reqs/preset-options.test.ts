/**
 * preset-options.test.ts — what a preset says about how the turn behaves.
 *
 * The graph says which tools the walk may take; the options say what the turn
 * does with what the tools found. There is one option today — the summary of the
 * retrieved records — and it has two rules that are easy to confuse:
 *
 *  - an option this runtime does not know is ignored, because a preset saved by
 *    a newer version must still run here;
 *  - an option this runtime knows but cannot read is refused, because a switch
 *    that says "yes" in a language the runtime does not understand would be read
 *    as whatever the reader felt like.
 *
 * And one default: the absence of the option means the summary is on, so a
 * preset written before the switch existed keeps the behaviour it always had.
 */
import { describe, expect, it } from "bun:test";
import { parsePresetOptions, presetSummarises } from "../../src/domain/graph/preset-options";

describe("reading the options of a preset", () => {
  it("reads the switch that turns the summary off", () => {
    const result = parsePresetOptions({ summarise: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.options?.summarise).toBe(false);
  });

  it("says nothing when the preset says nothing", () => {
    // The absence of the option is the default, not an error: a preset written
    // before the switch existed must still be a preset.
    expect(parsePresetOptions(undefined).ok).toBe(true);
    expect(parsePresetOptions(null).ok).toBe(true);
    expect(parsePresetOptions({}).ok).toBe(true);
  });

  it("ignores an option this runtime does not know", () => {
    // A preset saved by a newer version must still run here: refusing it would
    // take the whole graph down over a switch nobody reads.
    const result = parsePresetOptions({ summarise: true, teleport: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.options?.summarise).toBe(true);
    expect(Object.keys(result.options ?? {})).toEqual(["summarise"]);
  });

  it("refuses a switch that is not a switch", () => {
    const result = parsePresetOptions({ summarise: "no" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toContain("summarise");
  });

  it("refuses options that are not an object at all", () => {
    for (const bad of ["summarise", 42, true, [{ summarise: false }]]) {
      const result = parsePresetOptions(bad);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.detail).toContain("options");
    }
  });
});

describe("whether the turn under a graph summarises", () => {
  it("summarises when the graph says nothing", () => {
    expect(presetSummarises({})).toBe(true);
    expect(presetSummarises({ options: {} })).toBe(true);
  });

  it("summarises when the graph says so", () => {
    expect(presetSummarises({ options: { summarise: true } })).toBe(true);
  });

  it("does not summarise when the graph turns it off", () => {
    expect(presetSummarises({ options: { summarise: false } })).toBe(false);
  });
});
