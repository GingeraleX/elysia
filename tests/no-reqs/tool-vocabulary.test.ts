/**
 * The registry and the contract must name the same tools.
 *
 * The contract's `TOOL_NAMES` is what the frontend's label maps are total over,
 * and `TOOL_SPECS` is what the router actually offers. Two lists of the same
 * vocabulary is how a tool reaches the screen as an identifier: the backend
 * ships it, the reader has no words for it.
 *
 * The `satisfies` on the registry already forces every contracted tool to have
 * a row — that direction is a compile error. This pins the other direction,
 * which a record annotation cannot: a row the contract has never heard of.
 */
import { describe, expect, it } from "bun:test";
import { TOOL_NAMES, isToolName } from "@enviria/contracts";
import { TOOL_SPECS, isToolName as isRegisteredTool } from "../../src/domain/graph/tool-registry";

describe("the tool vocabulary", () => {
  it("registers every tool the contract names", () => {
    for (const name of TOOL_NAMES) {
      expect(Object.keys(TOOL_SPECS)).toContain(name);
    }
  });

  it("names no tool the contract does not", () => {
    // A row added here without a contract entry is a tool the reasoning view
    // can only print as machine text.
    for (const id of Object.keys(TOOL_SPECS)) {
      expect(TOOL_NAMES).toContain(id as (typeof TOOL_NAMES)[number]);
    }
  });

  it("agrees with the contract on what counts as a tool", () => {
    const probes = [...TOOL_NAMES, "weather", "search_dataset", "", "toString"];
    for (const probe of probes) {
      expect(isRegisteredTool(probe)).toBe(isToolName(probe));
    }
  });

  it("gives every tool a row whose id is its own key", () => {
    // The router prompt and the flow graph both read `spec.id`; a key that
    // disagrees with it would route to one tool and name another.
    for (const [key, spec] of Object.entries(TOOL_SPECS)) {
      expect(spec.id).toBe(key);
    }
  });
});
