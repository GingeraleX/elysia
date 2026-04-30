/**
 * Environment diagnostics for the admin panel.
 *
 * Mirrors debug_models.py intent but adds an auth guard: a request without a
 * bearer token is refused before any environment detail is assembled.
 */
import type { DecoratedApp } from "../../app/base";
import { STATUS_BY_CODE } from "../../presentation/http/errors";
import { asJsonObject } from "../../http/json-object";
import { LOCAL_ROUTER_BASE_URL } from "../../domain/inference/model-registry";

export default function createUtilDebugRoutes(app: DecoratedApp) {
  return (
    app
      // POST /util/debug
      // Returns environment diagnostics — REQUIRES valid Authorization header.
      // Mirrors debug_models.py intent but adds auth guard.
      .post("/util/debug", ({ body, headers, set }) => {
        try {
          // Auth guard: require Authorization header (basic presence check)
          // Full JWT verification is handled by the tenancy middleware when wired;
          // here we at minimum reject requests with no token.
          const authHeader = headers?.authorization ?? "";
          if (!authHeader.startsWith("Bearer ")) {
            set.status = STATUS_BY_CODE.unauthorized;
            return { error: "Unauthorized", timestamp: new Date().toISOString() };
          }

          // The context is caller-chosen keys echoed back, so it is checked as an
          // object: a schema would have reshaped an array into index keys instead
          // of telling the caller its body was wrong.
          const payload = asJsonObject(body ?? {});
          if (!payload) {
            set.status = 422;
            return {
              error: "Request body must be a JSON object",
              timestamp: new Date().toISOString(),
            };
          }
          const context = payload.context ?? null;
          return {
            timestamp: new Date().toISOString(),
            env: {
              weaviate_host: process.env.WEAVIATE_HOST ?? "localhost:8080",
              google_key_set: !!process.env.GOOGLE_API_KEY,
              openai_key_set: !!process.env.OPENAI_API_KEY,
              weaviate_key_set: !!process.env.WEAVIATE_API_KEY,
              base_model: process.env.BASE_MODEL ?? null,
              base_provider: process.env.BASE_PROVIDER ?? null,
              processing_mode: process.env.PROCESSING_MODE ?? "cloud",
              local_router_url: LOCAL_ROUTER_BASE_URL,
            },
            received_context: context,
            runtime: {
              node_version: process.version,
              memory_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
              uptime_s: Math.round(process.uptime()),
            },
            error: "",
          };
        } catch (error) {
          return { error: String(error), timestamp: new Date().toISOString() };
        }
      })
  );
}
