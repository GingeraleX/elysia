import { resolveLocalEndpoint, resolveLocalModel } from "../../../domain/inference/model-registry";

/**
 * Which model and which URL the local extractor uses for a stack mode.
 *
 * One place decides this, and everything else in the local path reads the
 * answer. The decision is pure — tenant settings in, four strings out — which is
 * what lets the branch table be tested directly instead of through a stubbed
 * router.
 *
 * The URL is always the configured endpoint. The endpoint resolves the model
 * alias itself, so there is nothing to derive and no port to rewrite: a tenant
 * that names its own server is called on that server.
 */
export interface StackRoute {
  stackMode: string;
  isBigBrain: boolean;
  textModel: string;
  visionModel: string;
  routerUrl: string;
  visionUrl: string;
  /** The configured local endpoint — named in the errors the extractor raises. */
  endpoint: string;
}

const BIG_BRAIN_MODEL = "gemini-big-brain";

export function resolveStackRoute(settings?: Record<string, unknown>): StackRoute {
  // ── Stack mode ─────────────────────────────────────────────────────────
  const stackMode = (settings?.STACK_MODE as string) || "conversation";
  const isBigBrain = stackMode === "big_brain";

  // ── Text model: route to the slot that IS running for this stack mode ──────
  //
  // Stack mode → running ports:
  //   conversation    : Brain(8081) + Flash(8082)   — no OCR
  //   flash           : Flash(8082) only
  //   ingestion       : Flash(8082) + OCR(8083)     — NO Brain(8081)
  //   ingestion-full  : Brain(8081) + Flash(8082) + OCR(8083)
  //   ocr-solo        : OCR(8083) only              — no Flash, no Brain
  //   big_brain       : Qwen3-VL-32B on 8081        — handles vision + text
  //
  // Text always goes through the router (8090) which picks the port by model alias.
  //
  // CRITICAL FIX: In ingestion mode, the Flash slot is often a tiny model (0.8B)
  // used for routing/summaries — NOT suitable for structured JSON extraction from
  // complex documents. If an OCR VL model is running on :8083, use it for text
  // extraction too — VL models handle text-only requests and produce far better JSON.
  let textModel: string;
  if (isBigBrain) {
    textModel = BIG_BRAIN_MODEL; // gemini-big-brain → :8081
  } else if (stackMode === "ocr-solo") {
    // Only :8083 (VL model) is running — VL models handle text-only requests too.
    textModel = (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision"; // → :8083
  } else if (stackMode === "ingestion") {
    // Ingestion mode: Flash(:8082) + OCR-VL(:8083), no Brain(:8081).
    //
    // CRITICAL: Do NOT route text extraction to the VL model.
    // VL-Thinking models (e.g. Qwen3-VL-8B-Thinking) wrap output in
    // <think>...</think>, exhausting max_tokens before producing JSON.
    // Flash (even 0.8B) reliably produces structured JSON with /no_think.
    // VL is used ONLY for images (the vision path below handles that).
    textModel = resolveLocalModel("base", settings); // gemini-1.5-flash → :8082
  } else if (stackMode === "flash") {
    // Flash-only mode — only :8082 is running
    textModel = resolveLocalModel("base", settings); // gemini-1.5-flash → :8082
  } else {
    // conversation, ingestion-full, or unknown.
    //
    // IMPORTANT — thinking-model trap:
    // In conversation mode, the complex model (Brain slot / Qwen3.5-9B) is a thinking
    // model. Even with `/no_think` prefix and `chat_template_kwargs.enable_thinking=false`
    // it may still emit <think>...</think> blocks (soft hints only work if the running
    // llama-server honours chat_template_kwargs — older versions silently ignore it).
    // When thinking fills all 8192 output tokens, stripThinkingBlocks strips everything
    // → 0 records, long wait, silent failure.
    //
    // FIX: In conversation mode (Flash+Brain both running), route to Flash (:8082).
    // Flash models (Qwen3.5-0.8B to 4B) are non-thinking instruct models — they produce
    // clean JSON reliably with /no_think. Quality is lower but output is non-zero.
    // In ingestion-full mode, Brain is available and thinking is still attempted via the
    // complex model; use the base model there too for the same reason.
    textModel = resolveLocalModel("base", settings); // gemini-1.5-flash → :8082
  }

  // Vision path (direct → OCR slot 8083): use configured OCR VL model.
  // Default = gemini-1.5-pro-vision (Qwen3-VL-8B-Thinking alias on :8083).
  const visionModel = isBigBrain
    ? BIG_BRAIN_MODEL
    : (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision";

  // ── Resolve the endpoint once from tenant settings (Docker-safe) ─────────
  const endpoint = resolveLocalEndpoint(settings);
  const routerUrl = endpoint.url;
  const visionUrl = endpoint.url;

  return {
    stackMode,
    isBigBrain,
    textModel,
    visionModel,
    routerUrl,
    visionUrl,
    endpoint: endpoint.base,
  };
}
