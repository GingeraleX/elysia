import { describe, expect, it } from "bun:test";
import {
  TOOL_SPECS,
  isToolName,
  registeredTools,
  type ToolSpec,
} from "../../src/domain/graph/tool-registry";
import { buildRoutingPrompt } from "../../src/application/agents/agent-service";

/**
 * The routing layer is open for extension.
 *
 * A tool used to be reachable only if five places agreed: the ToolName union,
 * TOOL_SPECS, the description map, the decision prompt's prose and the flow
 * graph. The union and the description map are now derived, and the prompt is
 * built from the catalog it is handed — so a new tool is one registry row, and
 * these tests are the proof that nothing in the routing core needs editing.
 */

/** A seventh tool, defined the way a real one would be. */
const WEATHER: ToolSpec = {
  id: "weather",
  label: "Weather",
  category: "web",
  description: "Look up the current weather and forecast for a place.",
  status: "Checking the weather…",
  end: true,
  requiresCollections: false,
  requiresWebSearch: true,
  outcomes: ["weather_text_response"],
};

const catalog = [...Object.values(TOOL_SPECS), WEATHER];

describe("tool registry", () => {
  describe("isToolName", () => {
    it("should accept every registered id", () => {
      for (const id of Object.keys(TOOL_SPECS)) {
        expect(isToolName(id)).toBe(true);
      }
    });

    it("should reject an unknown id, an empty string and a non-string", () => {
      expect(isToolName("nope")).toBe(false);
      expect(isToolName("")).toBe(false);
      expect(isToolName(42)).toBe(false);
      expect(isToolName(null)).toBe(false);
      expect(isToolName({ id: "query" })).toBe(false);
    });
  });

  describe("registeredTools", () => {
    it("should offer a tool whose dependencies are satisfiable", () => {
      const offered = registeredTools({ hasCollections: false, webSearch: true }, catalog);
      expect(offered.map((spec) => spec.id)).toContain("weather");
    });

    it("should withhold it when its declared dependency is missing", () => {
      const offered = registeredTools({ hasCollections: false, webSearch: false }, catalog);
      expect(offered.map((spec) => spec.id)).not.toContain("weather");
    });

    it("should withhold collection-backed tools for a tenant with no collections", () => {
      const offered = registeredTools({ hasCollections: false, webSearch: false });
      expect(offered.map((spec) => spec.id)).toContain("text_response");
      expect(offered.map((spec) => spec.id)).not.toContain("query");
      expect(offered.map((spec) => spec.id)).not.toContain("aggregate");
    });
  });
});

describe("buildRoutingPrompt", () => {
  describe("when a tool is added to the catalog", () => {
    const offered = registeredTools({ hasCollections: false, webSearch: true }, catalog);
    const prompt = buildRoutingPrompt({
      userQuery: "will it rain tomorrow?",
      hasCollections: false,
      conversationHistory: "",
      availableTools: offered.map((spec) => spec.id),
      specs: catalog,
    });

    it("should list it with the description the model routes on", () => {
      expect(prompt.system).toContain('"weather"');
      expect(prompt.system).toContain(WEATHER.description);
    });

    it("should name it in the documents-vs-internet policy", () => {
      expect(prompt.system).toContain('"web_search"/"weather"');
    });
  });

  describe("unavailable tools", () => {
    it("should derive the note from requiresCollections instead of naming tools by hand", () => {
      const offered = registeredTools({ hasCollections: false, webSearch: false });
      const prompt = buildRoutingPrompt({
        userQuery: "how many invoices?",
        hasCollections: false,
        conversationHistory: "",
        availableTools: offered.map((spec) => spec.id),
      });

      // Every collection-backed tool is named, and only those.
      expect(prompt.system).toContain('"aggregate"');
      expect(prompt.system).toContain('"retrieve_structured"');
      expect(prompt.system).toContain("UNAVAILABLE because no knowledge base collections");
      expect(prompt.system).not.toContain('"text_response" and');
    });

    it("should omit the note when the tenant has collections", () => {
      const offered = registeredTools({ hasCollections: true, webSearch: false });
      const prompt = buildRoutingPrompt({
        userQuery: "how many invoices?",
        hasCollections: true,
        conversationHistory: "",
        availableTools: offered.map((spec) => spec.id),
      });

      expect(prompt.system).not.toContain("UNAVAILABLE because no knowledge base collections");
    });
  });

  describe("with the default catalog", () => {
    const offered = registeredTools({ hasCollections: true, webSearch: true });
    const prompt = buildRoutingPrompt({
      userQuery: "what is the refund policy?",
      hasCollections: true,
      conversationHistory: "user: hello",
      availableTools: offered.map((spec) => spec.id),
    });

    it("should keep the routing policy wording the model was tuned against", () => {
      expect(prompt.system).toContain(
        '- The user\'s own documents, records, customers, orders, products or reports → "query" (or "aggregate"/"visualize"/"retrieve_structured").',
      );
      expect(prompt.system).toContain(
        '- The outside world — the news, the weather, today\'s prices, a score, a version → "web_search".',
      );
      expect(prompt.system).toContain(
        '- Conversation, greetings, capability questions → "text_response"/"recall".',
      );
      // The documents are the default and the web is asked for: the model used
      // to read "cos'è Arcanode" as a question about a public company and sent
      // the turn to the internet, where a stranger's answer came back.
      expect(prompt.system).toContain("- The documents are the default:");
      expect(prompt.system).toContain(
        "- Use the web only when the user asks for the internet, or the question is unmistakably about the outside world",
      );
    });

    it("should carry the conversation history and the user message", () => {
      expect(prompt.user).toContain("user: hello");
      expect(prompt.user).toContain("what is the refund policy?");
    });
  });

  describe("ERP vocabulary", () => {
    it("never names silkode or the ERP when the tool is not offered", () => {
      const offered = registeredTools({ hasCollections: true, webSearch: false });
      const prompt = buildRoutingPrompt({
        userQuery: "list all the clients",
        hasCollections: true,
        conversationHistory: "",
        availableTools: offered.map((spec) => spec.id),
      });

      expect(`${prompt.system}\n${prompt.user}`).not.toMatch(/silkode|odoo|\berp\b|\bcrm\b/i);
    });
  });
});
