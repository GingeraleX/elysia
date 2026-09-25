/**
 * tool-dispatch-identity.test.ts — the built-in table maps each tool to *its* handler.
 *
 * The behavioural suites drive turns through `runChatTurn`, and most of them
 * hand it a table with the tool under test swapped for a spy (that is how a
 * single tool is observed). The consequence only shows up under mutation:
 * replacing `query: queryTool` with `query: aggregateTool` in
 * `builtinToolDispatch` leaves all 809 tests green, because every case that
 * would notice had already replaced the entry it was looking at.
 *
 * The table is the last piece of wiring a per-tool extraction leaves behind, so
 * it gets its own assertion: reference equality between each key and the
 * handler module's export. It is not a behaviour test — it is the statement that
 * every handler is wired to its own name, which no turn can observe without
 * running the real one.
 */
import { describe, expect, it } from "bun:test";
import { builtinToolDispatch } from "../../src/application/chat/pipeline/tool-stage";
import { aggregateTool } from "../../src/application/chat/pipeline/tools/aggregate";
import { queryTool } from "../../src/application/chat/pipeline/tools/query";
import { recallTool } from "../../src/application/chat/pipeline/tools/recall";
import { retrieveStructuredTool } from "../../src/application/chat/pipeline/tools/retrieve-structured";
import { silkodeTool } from "../../src/application/chat/pipeline/tools/silkode";
import { textResponseTool } from "../../src/application/chat/pipeline/tools/text-response";
import { visualizeTool } from "../../src/application/chat/pipeline/tools/visualize";
import { webSearchTool } from "../../src/application/chat/pipeline/tools/web-search";

const EXPECTED = {
  text_response: textResponseTool,
  recall: recallTool,
  query: queryTool,
  aggregate: aggregateTool,
  visualize: visualizeTool,
  retrieve_structured: retrieveStructuredTool,
  web_search: webSearchTool,
  silkode: silkodeTool,
};

describe("builtinToolDispatch", () => {
  it("wires every tool name to its own handler", () => {
    for (const [name, handler] of Object.entries(EXPECTED)) {
      expect(builtinToolDispatch[name as keyof typeof EXPECTED]).toBe(handler);
    }
  });

  it("has no handler twice, so a copy-paste cannot pass", () => {
    const handlers = Object.values(builtinToolDispatch);
    expect(new Set(handlers).size).toBe(handlers.length);
  });

  it("exports exactly the registry's names", () => {
    expect(Object.keys(builtinToolDispatch).sort()).toEqual(Object.keys(EXPECTED).sort());
  });
});
