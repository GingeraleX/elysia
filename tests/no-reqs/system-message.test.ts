/**
 * system-message.test.ts — characterisation of the prompt the chat turn sends.
 *
 * `buildSystemMessage` assembles the entire system prompt for every answered
 * turn, and `formatEnvironmentContext` decides what a retrieved record looks
 * like to the model. Neither had a test: the 794-case suite reached them only
 * indirectly through pipelines that stub the model call out. This file pins the
 * behaviour that was moved out of `brain-service.ts` so the next edit to the
 * prompt is a visible change rather than an accident.
 *
 * The rules asserted here are the ones the module documents (and that the
 * Python tree it was ported from relies on): the sanitisation filter, the
 * identity detection, the empty-result notice and its override, and the
 * conditional sections — language, agent configuration and extra context.
 */
import { describe, it, expect } from "bun:test";
import {
  buildSystemMessage,
  buildSystemMessageParts,
  promptSectionSizes,
} from "../../src/domain/brain/system-message";
import {
  formatEnvironmentContext,
  detectCorporateIdentity,
  type EnvRecord,
} from "../../src/domain/brain/environment-context";
import { BRAIN_SYSTEM_INSTRUCTION } from "../../src/domain/brain/instruction";

const record = (overrides: Partial<EnvRecord> = {}): EnvRecord => ({
  category: "Financial Report",
  content: "Revenue grew 12% year over year.",
  source_filename: "report.pdf",
  primary_date: "2024-03-01",
  primary_value: 50000,
  ...overrides,
});

describe("formatEnvironmentContext", () => {
  it("renders the fields the model is told to trust", () => {
    const output = formatEnvironmentContext([record()]);
    expect(output).toContain("[RECORD #1]");
    expect(output).toContain("**SOURCE:** report.pdf");
    expect(output).toContain("**CATEGORY:** FINANCIAL REPORT");
    expect(output).toContain("**REFERENCE DATE:** 2024-03-01");
    expect(output).toContain("**MAIN VALUE:** 50000");
    expect(output).toContain("Revenue grew 12% year over year.");
  });

  it("drops a record that leaks the system directive", () => {
    // The prompt must never be fed back to the model as retrieved context.
    const output = formatEnvironmentContext([
      record({ source_filename: "SystemCoreDirective.pdf" }),
      record({ content: "mentions SystemCoreDirective inline" }),
    ]);
    expect(output).toBe("No relevant documents found after filtering.");
  });

  it("answers with the knowledge-base notice when there is nothing", () => {
    const output = formatEnvironmentContext([]);
    expect(output).toContain("No matching documents were found in the knowledge base");
    expect(output).toContain("**Data** tab");
  });

  it("lets a caller replace that notice, including with nothing", () => {
    // A web-search turn says "" here so the model is not told to import files.
    expect(formatEnvironmentContext([], "")).toBe("");
    expect(formatEnvironmentContext([], "Nothing on the web.")).toBe("Nothing on the web.");
  });

  it("formats technical detail values whose key looks like money", () => {
    const output = formatEnvironmentContext([
      record({ raw_details: { total_cost: 120, quantity: 3 } }),
    ]);
    expect(output).toContain("total_cost: $120");
    expect(output).toContain("quantity: 3");
  });

  it("surfaces chart data only when both arrays are present", () => {
    const withData = formatEnvironmentContext([
      record({ chart_labels: ["Jan", "Feb"], chart_values: [1, 2] }),
    ]);
    expect(withData).toContain("**CHART DATA AVAILABLE:**");

    const halfPresent = formatEnvironmentContext([record({ chart_labels: ["Jan"] })]);
    expect(halfPresent).not.toContain("**CHART DATA AVAILABLE:**");
  });
});

describe("detectCorporateIdentity", () => {
  it("prefers an explicit company name from raw_details", () => {
    const identity = detectCorporateIdentity([
      record({ raw_details: { company_name: "Acme" } }),
      record({ raw_details: { company_name: "Acme" } }),
      record({ source_filename: "Other Corp - Report.pdf" }),
    ]);
    expect(identity).toBe("Acme");
  });

  it("falls back to the filename prefix before the separator", () => {
    expect(
      detectCorporateIdentity([record({ source_filename: "Studio Martelli - Books.pdf" })]),
    ).toBe("Studio Martelli");
  });

  it("returns empty when nothing names a company", () => {
    expect(detectCorporateIdentity([record({ source_filename: "report.pdf" })])).toBe("");
  });
});

describe("buildSystemMessage", () => {
  it("always opens with the persona prompt", () => {
    const message = buildSystemMessage([record()]);
    expect(message.startsWith(BRAIN_SYSTEM_INSTRUCTION)).toBe(true);
  });

  it("names the company it detected in the retrieved records", () => {
    const message = buildSystemMessage([record({ raw_details: { company_name: "Acme" } })]);
    expect(message).toContain("YOU ARE THE AI ASSISTANT OF: ACME");
  });

  it("adds the language section only when a locale is given", () => {
    expect(buildSystemMessage([record()], "it")).toContain("Respond in **Italian**");
    expect(buildSystemMessage([record()])).not.toContain("### LANGUAGE");
  });

  it("adds the agent section only for a configured persona", () => {
    const withAgent = buildSystemMessage([record()], undefined, {
      style: "terse",
      description: "accountant",
      endGoal: "close the books",
    });
    expect(withAgent).toContain("### AGENT CONFIGURATION");
    expect(withAgent).toContain("> Role: accountant");
    expect(withAgent).toContain("> Style: terse");
    expect(withAgent).toContain("> End goal: close the books");

    expect(buildSystemMessage([record()])).not.toContain("### AGENT CONFIGURATION");
  });

  it("keeps extra context as its own section, without an empty business heading", () => {
    // A web-search turn has no retrieved records. Suppressing the knowledge-base
    // notice is the CALLER's job (`emptyNotice: ""`, as tool-stage does); given
    // that, the business heading must not appear above results that are not from
    // there. Without the override the notice is non-empty and the heading does
    // appear — see the coupling noted on buildSystemMessage.
    const message = buildSystemMessage(
      [],
      undefined,
      {},
      {
        emptyNotice: "",
        extraContext: "WEB RESULTS: ...",
      },
    );
    expect(message).toContain("WEB RESULTS: ...");
    expect(message).not.toContain("## RETRIEVED BUSINESS CONTEXT");
    expect(message).not.toContain("No matching documents were found");
  });

  it("puts retrieved context under the business heading when there is some", () => {
    const message = buildSystemMessage([record()]);
    expect(message).toContain("## RETRIEVED BUSINESS CONTEXT");
  });
});

/**
 * A recall re-presents items the reader was already shown, so the display
 * instructions have to accept the conversation as a source. They used to name
 * only the retrieved records, which forbade the very payload the reported turn
 * asked for — while still having to forbid one built from nothing.
 */
describe("the display instructions a recall answers under", () => {
  it("names the previous turns as a source a payload may be built from", () => {
    expect(BRAIN_SYSTEM_INSTRUCTION).toContain("previous turns");
  });

  it("no longer gates a payload on retrieved records alone", () => {
    expect(BRAIN_SYSTEM_INSTRUCTION).not.toContain("ONLY when the source records");
  });

  it("still forbids a payload built from nothing", () => {
    expect(BRAIN_SYSTEM_INSTRUCTION).toContain("DO NOT emit a payload type you have no data for");
  });
});

describe("buildSystemMessageParts", () => {
  it("joins the parts into exactly the message the pipeline sends", () => {
    // The split exists so the trace can report the prompt's anatomy. If the
    // joined text moved by a character, every prompt the product sends would
    // change silently — so the parts are pinned to the whole.
    const cases: Parameters<typeof buildSystemMessageParts>[] = [
      [[record()]],
      [[record()], "it"],
      [[record()], "it", { style: "terse", description: "accountant", endGoal: "close" }],
      [[], undefined, {}, { emptyNotice: "", extraContext: "WEB RESULTS: ..." }],
      [[record()], "en", { description: "analyst" }, { extra: "IMPORTANT: text only." }],
    ];

    for (const args of cases) {
      const parts = buildSystemMessageParts(...args);
      expect(parts.text).toBe(buildSystemMessage(...args));
    }
  });

  it("reports the size of each non-empty section", () => {
    const parts = buildSystemMessageParts([record()], "it", { style: "terse" });
    const sizes = promptSectionSizes(parts);

    expect(sizes.map((section) => section.name)).toEqual([
      "instruction",
      "identity",
      "agent",
      "language",
      "context",
    ]);
    const instruction = sizes.find((section) => section.name === "instruction");
    expect(instruction?.chars).toBe(parts.instruction.length);
    const context = sizes.find((section) => section.name === "context");
    expect(context?.chars).toBe(parts.context.length);
  });

  it("leaves out the sections that are not there", () => {
    // An empty section is not a section: the trace should not show a
    // zero-length "agent" row for a turn with no persona.
    const parts = buildSystemMessageParts([], undefined, undefined, { emptyNotice: "" });
    const names = promptSectionSizes(parts).map((section) => section.name);

    expect(names).toEqual(["instruction", "identity"]);
  });
});
