/**
 * The process's runtime state: which processing mode is active, which GPU stack
 * mode is running, and which GGUF each slot currently holds.
 *
 * This was three free variables in `routes/api.ts` — two `let`s and a mutable
 * object — plus an `initSlotState()` call at module scope, which meant importing
 * the route module read a file from disk. Worse, the values were imported
 * *backwards*: `services/chat-turn.ts`, `services/pipeline/route-stage.ts` and
 * `ws/process-collection/` all reached into `routes/api` for them, so
 * the service layer depended on a route module.
 *
 * It is a class now, owned by whoever builds the application and handed to the
 * things that need it. Nothing is created at import, and a reader of a service
 * can see where the state comes from in its signature.
 */
import { existsSync, readFileSync } from "fs";
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import { resolveSwapModel } from "../../../domain/inference/model-registry";
import { logInfo } from "../../../shared/pipeline-logger";

/** Which GPU stack `start_agents.sh` was last asked to bring up. */
export const STACK_MODES = [
  "conversation",
  "ingestion",
  "ingestion-full",
  "ocr-solo",
  "big_brain",
  "flash",
] as const;

export type StackMode = (typeof STACK_MODES)[number];

/**
 * Runtime narrowing for a stack mode crossing a boundary. The route validates
 * the body with TypeBox, but the enum is checked here so a rejection carries
 * the endpoint's own `{ success: false, error }` body instead of a generic 422.
 */
export function isStackMode(value: unknown): value is StackMode {
  return typeof value === "string" && STACK_MODES.some((mode) => mode === value);
}

/** The three llama-server slots, each with a fixed port. */
export type SlotKey = "flash" | "brain" | "ocr";

/** What `/api/custom/mode-status` and `/api/custom/stack-mode` report. */
export interface RuntimeSnapshot {
  processingMode: ProcessingMode;
  stackMode: StackMode;
  slots: Record<SlotKey, string>;
}

/**
 * The config keys the slot sync reads, with values deliberately unchecked.
 *
 * `getTenantConfig` merges `settings_json` into the defaults without validating
 * it, so whatever the stored document holds is what arrives here, even though the
 * object is typed `Settings`. Callers pass that object as-is; the check happens
 * once, in {@link readSlotAliases}, instead of an `as string` cast per read.
 */
export interface ModelSlotSettings {
  LOCAL_BASE_MODEL?: unknown;
  LOCAL_COMPLEX_MODEL?: unknown;
  LOCAL_OCR_MODEL?: unknown;
}

/** The aliases a settings record names, `""` for anything that is not a string. */
export interface SlotAliases {
  base: string;
  complex: string;
  ocr: string;
}

export function readSlotAliases(settings?: ModelSlotSettings): SlotAliases {
  const read = (value: unknown): string => (typeof value === "string" ? value : "");
  return {
    base: read(settings?.LOCAL_BASE_MODEL),
    complex: read(settings?.LOCAL_COMPLEX_MODEL),
    ocr: read(settings?.LOCAL_OCR_MODEL),
  };
}

/** Slot → the GGUF `start_agents.sh` loads by default. */
const DEFAULT_SLOTS: Record<SlotKey, string> = {
  flash: "Qwen3.5-4B-Q4_K_M.gguf",
  brain: "Qwen3.5-9B-Q4_K_M.gguf",
  ocr: "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",
};

/**
 * Derive the agents' env.local path from configuration.
 *
 * `AGENTS_ENV_FILE` wins; otherwise it sits beside `AGENTS_SCRIPT`.
 */
export function resolveEnvLocalPath(): string | null {
  if (process.env.AGENTS_ENV_FILE) return process.env.AGENTS_ENV_FILE;
  if (process.env.AGENTS_SCRIPT) return process.env.AGENTS_SCRIPT.replace(/\/[^/]+$/, "/env.local");
  return null;
}

export class RuntimeState {
  private mode: ProcessingMode;
  private stack: StackMode = "conversation";
  private readonly slots: Record<SlotKey, string> = { ...DEFAULT_SLOTS };

  constructor() {
    const configured = process.env.PROCESSING_MODE;
    this.mode = configured === "local" || configured === "cloud" ? configured : "cloud";
    this.loadSlotsFromEnvFile();
  }

  get processingMode(): ProcessingMode {
    return this.mode;
  }

  setProcessingMode(mode: ProcessingMode): void {
    this.mode = mode;
  }

  get stackMode(): StackMode {
    return this.stack;
  }

  setStackMode(mode: StackMode): void {
    this.stack = mode;
  }

  /** The GGUF currently loaded in a slot — the swap-skip comparison. */
  slotModel(slot: SlotKey): string {
    return this.slots[slot];
  }

  setSlotModel(slot: SlotKey, gguf: string): void {
    this.slots[slot] = gguf;
  }

  snapshot(): RuntimeSnapshot {
    return {
      processingMode: this.mode,
      stackMode: this.stack,
      slots: { ...this.slots },
    };
  }

  /**
   * Sync the slots from a tenant config's settings object.
   *
   * Called after any config load or save so a swap can correctly skip slots
   * that already hold the right model — saving Settings without changing a
   * model must not restart the stack. Slots with no setting are left as they
   * are; unknown aliases are ignored rather than clearing the slot.
   */
  syncFromSettings(settings?: ModelSlotSettings): void {
    if (!settings) return;

    const { base: baseAlias, complex: complexAlias, ocr } = readSlotAliases(settings);
    const ocrAlias = ocr || complexAlias;

    const flash = baseAlias ? resolveSwapModel(baseAlias) : null;
    const brain = complexAlias ? resolveSwapModel(complexAlias) : null;
    const ocrModel = ocrAlias ? resolveSwapModel(ocrAlias) : null;

    if (flash?.gguf) this.slots.flash = flash.gguf;
    if (brain?.gguf) this.slots.brain = brain.gguf;
    if (ocrModel?.gguf) this.slots.ocr = ocrModel.gguf;
  }

  /** Read FLASH_MODEL / BRAIN_MODEL / OCR_MODEL from env.local, if present. */
  private loadSlotsFromEnvFile(): void {
    const envFile = resolveEnvLocalPath();
    if (!envFile || !existsSync(envFile)) return;
    try {
      const content = readFileSync(envFile, "utf8");
      const parse = (key: string) => content.match(new RegExp(`^${key}=(.+)`, "m"))?.[1]?.trim();
      const flash = parse("FLASH_MODEL");
      const brain = parse("BRAIN_MODEL");
      const ocr = parse("OCR_MODEL");
      if (flash) this.slots.flash = flash;
      if (brain) this.slots.brain = brain;
      if (ocr) this.slots.ocr = ocr;
      logInfo(
        `📋  slotState initialised from env.local — flash=${this.slots.flash} brain=${this.slots.brain} ocr=${this.slots.ocr}`,
      );
    } catch {
      /* ignore parse errors — fall back to the defaults */
    }
  }
}
