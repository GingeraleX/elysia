/**
 * chart-payload.test.ts — the chart a reader is shown, and the words it wears.
 *
 * The chart is persisted with the turn: what the reader sees now is what a
 * reload shows later, in whatever language the reader asked in. So the sentence
 * under the title is written in the reader's language, like every other word
 * the pipeline shows — and the field names it names are the chart's own.
 */
import { describe, expect, it } from "bun:test";
import {
  chartPayload,
  tryBuildBarChart,
} from "../../src/application/chat/pipeline/payload-builders";
import messagesEn from "../../src/domain/locales/en";
import messagesIt from "../../src/domain/locales/it";

const records = [
  { name: "PREV-2024-001", amount_total: 1500 },
  { name: "PREV-2024-002", amount_total: 800 },
];

describe("the chart's own sentence", () => {
  it("names the measure, its axis and the collection in the reader's language", () => {
    const chart = tryBuildBarChart(records, "Preventivi", "grafico dei preventivi", messagesIt);

    expect(chart?.description).toBe("amount_total per name da Preventivi");
    expect(chart?.x_axis_label).toBe("name");
    expect(chart?.y_axis_label).toBe("amount_total");
  });

  it("says so in English when the reader reads English", () => {
    const chart = tryBuildBarChart(records, "Quotes", "chart of the quotes", messagesEn);

    expect(chart?.description).toBe("amount_total by name from Quotes");
  });

  it("counts the rows per kind in the reader's language", () => {
    const chart = tryBuildBarChart(
      [
        { name: "PREV-2024-001", state: "draft" },
        { name: "PREV-2024-002", state: "sale" },
      ],
      "Preventivi",
      "quanti preventivi ci sono",
      messagesIt,
    );

    expect(chart?.description).toBe("Conteggio per state da Preventivi");
    expect(chart?.y_axis_label).toBe("count");
  });

  it("keeps the reader's own question as the title", () => {
    const chart = tryBuildBarChart(records, "Preventivi", "grafico dei preventivi", messagesIt);

    expect(chart?.title).toBe("grafico dei preventivi");
  });
});

describe("the chart payload", () => {
  it("carries the sentence and the collection it was drawn from", () => {
    const payload = chartPayload(
      records,
      { collection_name: "Preventivi", query_text: "grafico dei preventivi" },
      messagesIt,
    );

    expect(payload?.type).toBe("bar_chart");
    expect(payload?.metadata.collection_name).toBe("Preventivi");
    expect(payload?.objects[0]?.description).toBe("amount_total per name da Preventivi");
  });

  it("draws nothing when the records cannot support a chart", () => {
    const payload = chartPayload(
      [{ id: 1 }],
      { collection_name: "Preventivi", query_text: "grafico dei preventivi" },
      messagesIt,
    );

    expect(payload).toBeNull();
  });
});
