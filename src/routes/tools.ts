/**
 * Tools Routes — the REST face of the decision tree's tool registry.
 *
 * Every tool the WS pipeline can actually run lives in services/ToolRegistry,
 * which is also what the decision prompt and the routing fast-paths read. This
 * module exposes that same registry, so the listing can never advertise a tool
 * the pipeline does not implement (the previous copy listed calculator /
 * summarizer / data_ingestion, none of which exist, and omitted query and the
 * rest of the real set).
 *
 * Routes:
 *   GET  /tools/available[?user_id=]
 *   POST /tools/:user_id/add
 *   POST /tools/:user_id/remove
 *   POST /tools/:user_id/add_branch
 *   POST /tools/:user_id/remove_branch
 *
 * add/remove map onto the reference tree's add_tool/remove_tool: a removed tool
 * is dropped from that user's decision prompt and fast paths. Branches are not
 * separate attach points in this port (the tree is flat), so add_branch only
 * validates and reports — see add_branch below.
 */

import type { DecoratedApp } from "../app/base";
import { isWebSearchConfigured } from "../infrastructure/web-search/searxng-service";
import {
  TOOL_SPECS,
  disabledToolsFor,
  isToolEnabledFor,
  isToolName,
  registeredTools,
  setToolEnabled,
  type ToolName,
} from "../domain/graph/tool-registry";
import { logInfo } from "../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../presentation/http/errors";

function isValidTool(id: unknown): id is ToolName {
  return isToolName(id);
}

export default function createToolsRoutes(app: DecoratedApp) {
  return (
    app

      // GET /tools/available — registered tools for this deployment + user state
      .get("/tools/available", ({ query }) => {
        const userId: string | undefined = (query as { user_id?: string })?.user_id || undefined;
        const webSearch = isWebSearchConfigured();
        const disabled = disabledToolsFor(userId);

        const tools = Object.values(TOOL_SPECS).map((spec) => ({
          id: spec.id,
          name: spec.label,
          description: spec.description,
          category: spec.category,
          status: spec.status,
          end: spec.end,
          requiresCollection: spec.requiresCollections,
          // Registered on this deployment (dependency present) …
          available:
            (!spec.requiresWebSearch || webSearch) &&
            // … and enabled for this caller.
            !(isToolName(spec.id) && disabled.includes(spec.id)),
          outcomes: spec.outcomes,
        }));

        return {
          tools,
          // What the agent would be offered right now for a request with
          // collections selected.
          registered: registeredTools({ hasCollections: true, webSearch }).map((t) => t.id),
          web_search_configured: webSearch,
          error: "",
        };
      })

      // POST /tools/:user_id/add — re-enable a removed tool
      .post("/tools/:user_id/add", ({ params, body, set }) => {
        const { user_id } = params;
        const { tool_id } = (body ?? {}) as { tool_id?: string };

        if (!isValidTool(tool_id)) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, error: `Unknown tool: ${tool_id ?? ""}`, tools: [] };
        }

        setToolEnabled(user_id, tool_id, true);
        logInfo(`🔧 Tool enabled: ${tool_id} for ${user_id}`);
        return { success: true, error: "", tools: enabledTools(user_id) };
      })

      // POST /tools/:user_id/remove — drop a tool from this user's prompt
      .post("/tools/:user_id/remove", ({ params, body, set }) => {
        const { user_id } = params;
        const { tool_id } = (body ?? {}) as { tool_id?: string };

        if (!isValidTool(tool_id)) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, error: `Unknown tool: ${tool_id ?? ""}`, tools: [] };
        }

        setToolEnabled(user_id, tool_id, false);
        logInfo(`🔧 Tool disabled: ${tool_id} for ${user_id}`);
        return { success: true, error: "", tools: enabledTools(user_id) };
      })

      // POST /tools/:user_id/add_branch — no-op by design (flat tree)
      // Kept for API compatibility with the reference; returns the current state
      // instead of silently accepting a configuration nothing enforces.
      .post("/tools/:user_id/add_branch", ({ params, body, set }) => {
        const { user_id } = params;
        const { branch_id, tool_id } = (body ?? {}) as { branch_id?: string; tool_id?: string };

        if (!branch_id || !isValidTool(tool_id)) {
          set.status = STATUS_BY_CODE.invalid_input;
          return {
            success: false,
            error: "branch_id and a known tool_id required",
            branch_tools: [],
          };
        }

        return {
          success: false,
          error: "This tree is flat: attach tools with POST /tools/:user_id/add.",
          branch_tools: enabledTools(user_id),
        };
      })

      // POST /tools/:user_id/remove_branch — same reasoning as add_branch
      .post("/tools/:user_id/remove_branch", ({ params, body, set }) => {
        const { user_id } = params;
        const { branch_id } = (body ?? {}) as { branch_id?: string };

        if (!branch_id) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, error: "branch_id required", branch_tools: [] };
        }

        return {
          success: false,
          error: "This tree is flat: remove tools with POST /tools/:user_id/remove.",
          branch_tools: enabledTools(user_id),
        };
      })
  );
}

function enabledTools(userId: string): ToolName[] {
  return Object.values(TOOL_SPECS)
    .map((spec) => spec.id)
    .filter(isToolName)
    .filter((id) => isToolEnabledFor(userId, id));
}
