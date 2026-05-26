/**
 * The hot-swap catalog: model alias → physical GGUF + launch parameters.
 * Data only — the resolution rules live in aliases.ts.
 */

// ─────────────────────────────────────────────────────────────────────────────
// MODEL SWAP CATALOG — maps model aliases to physical GGUF files + launch params
// Used by POST /api/custom/swap-slot-model for runtime hot-swap on any slot.
// ─────────────────────────────────────────────────────────────────────────────

import type { SlotKey } from "@enviria/contracts";

/**
 * The slot union is the contract's `SlotKey`; this is the name the catalog and
 * the planner have always used for it. One declaration, so a fourth slot cannot
 * exist for the catalog and not for the client that renders it.
 */
export type SlotType = SlotKey;

/**
 * Runtime type for local inference servers.
 * "llama-cpp"    → GGUF via llama-server (all GGUF models)
 * "transformers" → HuggingFace Safetensors via Python FastAPI wrapper (e.g. ocr2_server.py)
 * "mlx"          → future: Apple Silicon MLX models
 * "vllm"         → future: vLLM for larger models
 */
export type ModelRuntime = "llama-cpp" | "transformers" | "mlx" | "vllm";

export interface SlotModelSpec {
  /** Internal alias — matches LOCAL_ROUTER_PORTS key */
  alias: string;
  /** Physical GGUF filename (relative to MODEL_DIR), or directory name for transformers models */
  gguf: string;
  /** mmproj file for vision models (null for text-only) */
  mmproj: string | null;
  /** Target port */
  port: number;
  /** Which slot this model belongs to */
  slot: SlotType;
  /** Inference runtime — determines dispatch in swap_slot.sh and start_ocr_slot() */
  runtime: ModelRuntime;
  /** KV cache cost in GB per 1000 context tokens (per-model, derived from architecture) */
  kvGbPerKToken: number;
  /**
   * Default runtime context size (--ctx-size) for llama.cpp launch.
   * Chosen to balance quality and VRAM on a ~12–16 GB GPU.
   * The ResourcePlanner and UI can override this up to `modelMaxCtx`.
   */
  ctxSize: number;
  /**
   * Model architecture's maximum supported context window (tokens).
   * Qwen3.5 family = 262144 (256K, extensible to 1M via YaRN).
   * Qwen3-VL family = 262144 (256K).
   * DeepSeek-R1 family = 131072 (128K).
   * DeepSeek-OCR-2 = 8192 (8K recommended).
   * Users can raise ctxSize up to this value if they have sufficient VRAM.
   */
  modelMaxCtx: number;
  /** Batch size */
  batchSize: number;
  /** Extra llama-server flags (e.g. "-ngl 45" for CPU+GPU split) */
  extraFlags: string;
  /**
   * Total transformer decoder layers in this model.
   * Used by ResourcePlanner.computeNgl() to calculate a proportional -ngl
   * value when the model must be partially spilled to DDR5 system RAM.
   * 0 = transformers runtime (no -ngl, N/A).
   *
   * Values are the LLM decoder layer count only (vision encoder layers in
   * --mmproj are handled separately by llama.cpp and are not included here).
   *
   * NOTE: These are architecture constants — verify against the model's
   * config.json if exact layer count matters for your -ngl tuning.
   */
  numLayers: number;
  /** Human-readable label */
  label: string;
  /** Approximate VRAM usage */
  vram: string;
  /** HuggingFace repo for download */
  hfRepo: string;
  /** GGUF filename in HF repo (may differ from local name) */
  hfFilename: string;
  /** Recommended generation params (Instruct vs Thinking differ) */
  genParams: { temperature: number; topP: number; topK: number; presencePenalty: number };
}

/**
 * Master catalog of all locally-runnable models.
 * Key = download_models.py key (e.g. "vl-8b-think", "ds-r1-8b").
 * Used by:
 *   - POST /api/custom/swap-slot-model → look up GGUF, kill port, start new
 *   - GET /api/custom/model-catalog    → enumerate available models
 *   - download_models.py              → download logic (Python reads from this via API)
 */
export const MODEL_SWAP_CATALOG: Record<string, SlotModelSpec> = {
  // ── Flash slot models (port 8082) ─────────────────────────────────────────
  "flash-0.8b": {
    alias: "gemini-2.5-flash-lite",
    gguf: "Qwen3.5-0.8B-Q8_0.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.014,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3.5 0.8B (Ultra-fast · Q8)",
    vram: "~0.7 GB",
    hfRepo: "unsloth/Qwen3.5-0.8B-GGUF",
    hfFilename: "Qwen3.5-0.8B-Q8_0.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "flash-2b": {
    alias: "gemini-1.5-flash-8b",
    gguf: "Qwen3.5-2B-Q8_0.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "Qwen3.5 2B (Fast · Q8)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3.5-2B-GGUF",
    hfFilename: "Qwen3.5-2B-Q8_0.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  flash: {
    alias: "gemini-1.5-flash",
    gguf: "Qwen3.5-4B-Q4_K_M.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3.5 4B (Balanced · Q4) ★ DEFAULT",
    vram: "~2.5 GB",
    hfRepo: "unsloth/Qwen3.5-4B-GGUF",
    hfFilename: "Qwen3.5-4B-Q4_K_M.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "ds-r1-1.5b": {
    alias: "deepseek-r1-1.5b",
    gguf: "DeepSeek-R1-Distill-Qwen-2.5-1.5B-Q4_K_M.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.018,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "DeepSeek R1 Distill 1.5B (Reasoning flash · Q4)",
    vram: "~1 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-2.5-1.5B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-2.5-1.5B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── Brain slot models (port 8081) ─────────────────────────────────────────
  brain: {
    alias: "gemini-2.5-pro",
    gguf: "Qwen3.5-9B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.115,
    ctxSize: 131072,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "Qwen3.5 9B (Thinking · 128k ctx · Q4) ★ DEFAULT",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3.5-9B-GGUF",
    hfFilename: "Qwen3.5-9B-Q4_K_M.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "ds-r1-7b": {
    alias: "deepseek-r1-7b",
    gguf: "DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.079,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "DeepSeek R1 Distill 7B (Qwen-2.5 · reasoning · Q4)",
    vram: "~4.5 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-8b": {
    alias: "deepseek-r1-8b",
    gguf: "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "DeepSeek R1-0528 8B (Qwen3 · latest R1 · Q4)",
    vram: "~5 GB",
    hfRepo: "unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF",
    hfFilename: "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-llama-8b": {
    alias: "deepseek-r1-llama-8b",
    gguf: "DeepSeek-R1-Distill-Llama-3-8B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 32,
    label: "DeepSeek R1 Distill 8B (Llama-3 · reasoning · Q4)",
    vram: "~5 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Llama-3-8B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Llama-3-8B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-14b": {
    alias: "deepseek-r1-14b",
    gguf: "DeepSeek-R1-Distill-Qwen-2.5-14B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.14,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 48,
    label: "DeepSeek R1 Distill 14B (Qwen-2.5 · expert · Q4)",
    vram: "~9 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-2.5-14B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-2.5-14B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── OCR-VL slot models (port 8083) ────────────────────────────────────────
  "vl-2b": {
    alias: "gemini-vl-2b",
    gguf: "Qwen3-VL-2B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-2B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3-VL-2B Instruct (OCR · ~2.2 GB · with stack)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3-VL-2B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-2B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-2b-think": {
    alias: "gemini-vl-2b-think",
    gguf: "Qwen3-VL-2B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-2B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3-VL-2B Thinking (OCR · ~2.2 GB · with stack)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3-VL-2B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-2B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-4b": {
    alias: "gemini-vl-4b",
    gguf: "Qwen3-VL-4B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-4B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3-VL-4B Instruct (OCR · ~3.5 GB · with stack)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/Qwen3-VL-4B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-4B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-4b-think": {
    alias: "gemini-vl-4b-think",
    gguf: "Qwen3-VL-4B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-4B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3-VL-4B Thinking (OCR · ~3.5 GB · with stack)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/Qwen3-VL-4B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-4B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-8b": {
    alias: "gemini-vl-8b",
    gguf: "Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-8B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 32,
    label: "Qwen3-VL-8B Instruct (OCR · ~5.5 GB · with stack)",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3-VL-8B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-8b-think": {
    alias: "gemini-1.5-pro-vision",
    gguf: "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-8B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 32,
    label: "Qwen3-VL-8B Thinking (OCR · default · ~5.5 GB) ★ DEFAULT",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3-VL-8B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-30b": {
    alias: "gemini-vl-30b",
    gguf: "Qwen3-VL-30B-A3B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-30B-A3B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.034,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 94,
    label: "Qwen3-VL-30B-A3B Thinking MoE (OCR · ~18 GB)",
    vram: "~18 GB",
    hfRepo: "unsloth/Qwen3-VL-30B-A3B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-30B-A3B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-30b-instruct": {
    alias: "gemini-vl-30b-instruct",
    gguf: "Qwen3-VL-30B-A3B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-30B-A3B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.034,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 94,
    label: "Qwen3-VL-30B-A3B Instruct MoE (OCR · ~18 GB)",
    vram: "~18 GB",
    hfRepo: "unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-30B-A3B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  // 32B OCR entries removed — Qwen3-VL-32B is Big Brain mode (port 8081, not OCR slot).
  // Use POST /api/custom/stack-mode { mode: "big_brain" } instead.
  "ocr-2": {
    alias: "gemini-ocr-2",
    gguf: "DeepSeek-OCR-2",
    mmproj: null,
    port: 8083,
    slot: "ocr",
    runtime: "transformers",
    kvGbPerKToken: 0.04,
    ctxSize: 8192,
    modelMaxCtx: 8192,
    batchSize: 256,
    extraFlags: "", // DeepSeek-OCR-2 uses transformers, not llama.cpp
    numLayers: 0, // transformers runtime — -ngl is not applicable
    label: "DeepSeek OCR 2 (Document OCR · ~3.5 GB)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/DeepSeek-OCR-2",
    hfFilename: "",
    genParams: { temperature: 0.0, topP: 1.0, topK: 0, presencePenalty: 0.0 },
  },

  // ── Big Brain mode (port 8081 — absorbs flash+brain) ────────────────────
  "big-brain": {
    alias: "gemini-big-brain",
    gguf: "Qwen3-VL-32B-Thinking-Q4_K_M.gguf",
    mmproj: "mmproj-Qwen3-VL-32B-Thinking-F16.gguf",
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.25,
    ctxSize: 131072,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "-ngl 45",
    numLayers: 64,
    label: "Qwen3-VL-32B-Thinking (Big Brain · solo · ~20 GB)",
    vram: "~20 GB",
    hfRepo: "unsloth/Qwen3-VL-32B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-32B-Thinking-Q4_K_M.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── Gemma 4 — Flash slot (port 8082) ────────────────────────────────────
  // E2B is Google's edge/phone model. 4 GB at Q8, 128K ctx, text+image+audio.
  // As a Flash replacement it's comparable in size to Qwen3.5-4B but adds native
  // multimodal capabilities (images and audio in the base/routing slot).
  // Catalog key suffix "-flash" distinguishes it from the OCR-slot entry below.
  "gemma-4-e2b-flash": {
    alias: "gemma-4-e2b-flash",
    gguf: "gemma-4-E2B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E2B-BF16.gguf",
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.032,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 22,
    label: "Gemma 4 E2B (Flash · Multimodal · 4 GB · text+img+audio)",
    vram: "~4 GB",
    hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
    hfFilename: "gemma-4-E2B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },

  // ── Gemma 4 — Brain slot (port 8081) ─────────────────────────────────────
  // E4B is Google's laptop/desktop model. ~6 GB at Q8, 128K ctx, text+image+audio.
  // As a Brain replacement it sits alongside DS-R1-7B/8B in VRAM footprint but
  // brings true multimodal reasoning (image+audio in the complex/reasoning slot).
  // 69.4% MMLU Pro — stronger than DS-R1-7B (4.5 GB) for multimodal tasks.
  // Catalog key suffix "-brain" distinguishes it from the OCR-slot entry below.
  "gemma-4-e4b-brain": {
    alias: "gemma-4-e4b-brain",
    gguf: "gemma-4-E4B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E4B-BF16.gguf",
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.064,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 38,
    label: "Gemma 4 E4B (Brain · Multimodal · 6 GB · text+img+audio)",
    vram: "~6 GB",
    hfRepo: "unsloth/gemma-4-E4B-it-GGUF",
    hfFilename: "gemma-4-E4B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },

  // ── Gemma 4 models (port 8083 — OCR/vision slot) ─────────────────────────
  // Multimodal (text + image + audio). Launched on the same port 8083 as all
  // other OCR models — hot-swap via POST /api/custom/swap-slot-model works
  // identically to the Qwen3-VL models.
  //
  // IMPORTANT: Gemma 4 requires --chat-template-kwargs '{"enable_thinking":false}'
  // to prevent unbounded <think> blocks in production. This is stored in extraFlags
  // and injected by swap_slot.sh / start_ocr_slot() at launch time.
  //
  // Do NOT use CUDA 13.2 runtime with Gemma 4 — produces garbled output.
  // Upgrade to CUDA 12.4+ (12.8 recommended).
  "gemma-4-e2b": {
    alias: "gemma-4-e2b",
    gguf: "gemma-4-E2B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E2B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.032,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 22,
    label: "Gemma 4 E2B (Multimodal · 4 GB · 128K ctx)",
    vram: "~4 GB",
    hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
    hfFilename: "gemma-4-E2B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-e4b": {
    alias: "gemma-4-e4b",
    gguf: "gemma-4-E4B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E4B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.064,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 38,
    label: "Gemma 4 E4B (Multimodal · 6 GB · 128K ctx)",
    vram: "~6 GB",
    hfRepo: "unsloth/gemma-4-E4B-it-GGUF",
    hfFilename: "gemma-4-E4B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-26b": {
    alias: "gemma-4-26b",
    gguf: "gemma-4-26B-A4B-it-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-gemma4-26B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 46,
    label: "Gemma 4 26B-A4B MoE Vision (18 GB) ★ BEST",
    vram: "~18 GB",
    hfRepo: "unsloth/gemma-4-26B-A4B-it-GGUF",
    hfFilename: "gemma-4-26B-A4B-it-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-31b": {
    alias: "gemma-4-31b",
    gguf: "gemma-4-31B-it-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-gemma4-31B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.11,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 62,
    label: "Gemma 4 31B Dense Vision (20 GB)",
    vram: "~20 GB",
    hfRepo: "unsloth/gemma-4-31B-it-GGUF",
    hfFilename: "gemma-4-31B-it-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
};

/** Returns catalog entries for a specific slot, grouped for the UI. */
export function getSlotCatalog(slot: SlotType): Record<string, SlotModelSpec> {
  const result: Record<string, SlotModelSpec> = {};
  for (const [key, spec] of Object.entries(MODEL_SWAP_CATALOG)) {
    if (spec.slot === slot) result[key] = spec;
  }
  return result;
}
