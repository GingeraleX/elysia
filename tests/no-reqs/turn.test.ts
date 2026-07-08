/**
 * The turn module: what a stored transcript reads back as.
 *
 * The module owns the shape of a persisted turn, so it is worth pinning on its
 * own. The rule that matters most is the quiet one: a turn field this build
 * does not name — the flow snapshot the assistant turn carries, the trace, the
 * tool node — has to survive the round trip. The interface narrows the fields
 * it knows and lets the rest through, because the reader that rebuilds the
 * flow view is looking for exactly those unnamed fields.
 */
import { describe, expect, it } from "bun:test";
import { parseTurns } from "../../src/infrastructure/weaviate/turn";

describe("parseTurns", () => {
  it("keeps a turn field the interface does not name", () => {
    const graph = { nodes: [{ id: "leaf-1" }] };
    const [turn] = parseTurns([
      {
        role: "assistant",
        content: "here it is",
        query_id: "q-1",
        graph,
        edges: [{ from: "a", to: "b" }],
        preset_id: "preset-1",
        trace: { steps: 2 },
      },
    ]);

    expect(turn?.graph).toEqual(graph);
    expect(turn?.edges).toEqual([{ from: "a", to: "b" }]);
    expect(turn?.preset_id).toBe("preset-1");
    expect(turn?.trace).toEqual({ steps: 2 });
  });

  it("reads the fields it names", () => {
    const [turn] = parseTurns([
      {
        role: "user",
        content: "show me records",
        query_id: "q-1",
        timestamp: "2026-11-09T12:17:20.047Z",
        duration_ms: 4210,
        base_model: "base-x",
        complex_model: "complex-x",
      },
    ]);

    expect(turn).toMatchObject({
      role: "user",
      content: "show me records",
      query_id: "q-1",
      timestamp: "2026-11-09T12:17:20.047Z",
      duration_ms: 4210,
      base_model: "base-x",
      complex_model: "complex-x",
    });
  });

  it("reads the JSON the row holds", () => {
    const turns = parseTurns(JSON.stringify([{ role: "user", content: "hi" }]));

    expect(turns).toHaveLength(1);
    expect(turns[0]?.content).toBe("hi");
  });

  it("reads a payload that is not a transcript as an empty one", () => {
    expect(parseTurns(undefined)).toEqual([]);
    expect(parseTurns("not json")).toEqual([]);
    expect(parseTurns('{"role":"user"}')).toEqual([]);
    expect(parseTurns([1, "two", null])).toEqual([]);
  });
});
