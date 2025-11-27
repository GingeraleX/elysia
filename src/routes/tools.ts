/**
 * Tools Routes
 * Mirrors the reference tool registry pattern.
 * Sources: remote/elysia/elysia/tools/business/analyst.py
 *
 * Routes:
 *   GET  /tools/available
 *   POST /tools/:user_id/add
 *   POST /tools/:user_id/remove
 *   POST /tools/:user_id/add_branch
 *   POST /tools/:user_id/remove_branch
 */

import { Elysia } from "elysia";

// ─────────────────────────────────────────────────
// TOOL REGISTRY
// Mirrors the reference business analyst tool set.
// ─────────────────────────────────────────────────

interface ToolDefinition {
  id: string;
  name: string;
  description: string;
  category: "retrieval" | "utility" | "analysis" | "ingestion";
  requiresCollection: boolean;
}

const AVAILABLE_TOOLS: ToolDefinition[] = [
  {
    id: "weaviate_search",
    name: "Vector Search",
    description: "Semantic search over ingested collections using Weaviate",
    category: "retrieval",
    requiresCollection: true,
  },
  {
    id: "weaviate_aggregate",
    name: "Aggregate Query",
    description: "Aggregate and count records in a collection",
    category: "retrieval",
    requiresCollection: true,
  },
  {
    id: "web_search",
    name: "Web Search",
    description: "Live internet search",
    category: "retrieval",
    requiresCollection: false,
  },
  {
    id: "calculator",
    name: "Calculator",
    description: "Evaluate mathematical expressions and financial calculations",
    category: "utility",
    requiresCollection: false,
  },
  {
    id: "summarizer",
    name: "Summarizer",
    description: "Condense long documents or search results",
    category: "utility",
    requiresCollection: false,
  },
  {
    id: "ner_extractor",
    name: "NER Extractor",
    description: "Named Entity Recognition on free text",
    category: "analysis",
    requiresCollection: false,
  },
  {
    id: "data_analyst",
    name: "Data Analyst",
    description: "Structured analysis of Financial Reports and Transactions using the 7-category schema",
    category: "analysis",
    requiresCollection: true,
  },
  {
    id: "data_ingestion",
    name: "Data Ingestion",
    description: "Ingest documents into a Weaviate collection (cloud or local mode)",
    category: "ingestion",
    requiresCollection: false,
  },
];

// In-memory store (backed by Weaviate in production)
const userTools: Record<string, string[]> = {};
const branchTools: Record<string, string[]> = {};

export default function createToolsRoutes(app: Elysia) {
  return app

    // GET /tools/available
    .get("/tools/available", () => {
      return { tools: AVAILABLE_TOOLS, error: "" };
    })

    // POST /tools/:user_id/add
    .post("/tools/:user_id/add", ({ params, body, set }: any) => {
      const { user_id } = params;
      const { tool_id } = body as { tool_id: string };

      if (!tool_id) {
        set.status = 400;
        return { success: false, error: "tool_id required", tools: [] };
      }

      if (!AVAILABLE_TOOLS.find((t) => t.id === tool_id)) {
        set.status = 400;
        return { success: false, error: `Unknown tool: ${tool_id}`, tools: [] };
      }

      if (!userTools[user_id]) userTools[user_id] = [];
      if (!userTools[user_id].includes(tool_id)) {
        userTools[user_id].push(tool_id);
      }

      console.log(`🔧 Tool added: ${tool_id} for user ${user_id}`);
      return { success: true, error: "", tools: userTools[user_id] };
    })

    // POST /tools/:user_id/remove
    .post("/tools/:user_id/remove", ({ params, body, set }: any) => {
      const { user_id } = params;
      const { tool_id } = body as { tool_id: string };

      if (!tool_id) {
        set.status = 400;
        return { success: false, error: "tool_id required", tools: [] };
      }

      userTools[user_id] = (userTools[user_id] ?? []).filter((t) => t !== tool_id);
      console.log(`🔧 Tool removed: ${tool_id} for user ${user_id}`);
      return { success: true, error: "", tools: userTools[user_id] };
    })

    // POST /tools/:user_id/add_branch
    .post("/tools/:user_id/add_branch", ({ params, body, set }: any) => {
      const { user_id } = params;
      const { branch_id, tool_id } = body as { branch_id: string; tool_id: string };

      if (!branch_id || !tool_id) {
        set.status = 400;
        return { success: false, error: "branch_id and tool_id required", branch_tools: [] };
      }

      const key = `${user_id}:${branch_id}`;
      if (!branchTools[key]) branchTools[key] = [];
      if (!branchTools[key].includes(tool_id)) {
        branchTools[key].push(tool_id);
      }

      console.log(`🔧 Branch tool added: ${tool_id} for ${key}`);
      return { success: true, error: "", branch_tools: branchTools[key] };
    })

    // POST /tools/:user_id/remove_branch
    .post("/tools/:user_id/remove_branch", ({ params, body, set }: any) => {
      const { user_id } = params;
      const { branch_id, tool_id } = body as { branch_id: string; tool_id: string };

      if (!branch_id || !tool_id) {
        set.status = 400;
        return { success: false, error: "branch_id and tool_id required", branch_tools: [] };
      }

      const key = `${user_id}:${branch_id}`;
      branchTools[key] = (branchTools[key] ?? []).filter((t) => t !== tool_id);

      console.log(`🔧 Branch tool removed: ${tool_id} for ${key}`);
      return { success: true, error: "", branch_tools: branchTools[key] ?? [] };
    });
}

