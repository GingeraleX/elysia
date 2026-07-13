/**
 * Unit tests for RuntimeState
 *
 * This is the state that used to be two module-level `let`s and a mutable
 * object in `routes/api.ts`, which made `services/chat-turn.ts`,
 * `services/pipeline/route-stage.ts` and `ws/process-collection/`
 * import a route module to read it. It is a class now, so the rules it encodes
 * can be stated here instead of inferred from whichever import happened to run
 * first.
 *
 * No external services: constructing it touches only `process.env` and, when
 * `AGENTS_ENV_FILE` is set, one file.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  RuntimeState,
  readSlotAliases,
} from "../../src/infrastructure/inference/runtime/runtime-state";
import { createApp } from "../../src/app/app";

const ENV_KEYS = [
  "PROCESSING_MODE",
  "AGENTS_ENV_FILE",
  "AGENTS_SCRIPT",
  "SSH_AGENTS_CMD",
  "AGENTS_ROUTER_CONTROL_URL",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("RuntimeState defaults", () => {
  it("starts in cloud mode on the conversation stack, with the default GGUFs", () => {
    const runtime = new RuntimeState();

    expect(runtime.processingMode).toBe("cloud");
    expect(runtime.stackMode).toBe("conversation");
    expect(runtime.slotModel("flash")).toBe("Qwen3.5-4B-Q4_K_M.gguf");
    expect(runtime.slotModel("brain")).toBe("Qwen3.5-9B-Q4_K_M.gguf");
    expect(runtime.slotModel("ocr")).toBe("Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf");
  });

  it("honours PROCESSING_MODE at construction", () => {
    process.env.PROCESSING_MODE = "local";
    expect(new RuntimeState().processingMode).toBe("local");
  });

  it("falls back to cloud for an unrecognised PROCESSING_MODE", () => {
    // The old module-level read cast the env value without checking it, so a
    // typo travelled as far as the model resolver.
    process.env.PROCESSING_MODE = "clod";
    expect(new RuntimeState().processingMode).toBe("cloud");
  });

  it("gives every instance its own slots", () => {
    const first = new RuntimeState();
    const second = new RuntimeState();
    first.setSlotModel("flash", "changed.gguf");

    expect(second.slotModel("flash")).toBe("Qwen3.5-4B-Q4_K_M.gguf");
  });
});

describe("RuntimeState mutation", () => {
  it("records the processing mode and the stack mode", () => {
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    runtime.setStackMode("big_brain");

    expect(runtime.processingMode).toBe("local");
    expect(runtime.stackMode).toBe("big_brain");
  });

  it("snapshot is a copy — mutating it cannot change the state", () => {
    const runtime = new RuntimeState();
    const snap = runtime.snapshot();
    snap.slots.flash = "tampered.gguf";

    expect(runtime.slotModel("flash")).toBe("Qwen3.5-4B-Q4_K_M.gguf");
  });
});

describe("RuntimeState.syncFromSettings", () => {
  it("maps configured aliases to the GGUFs they name", () => {
    const runtime = new RuntimeState();
    runtime.syncFromSettings({
      LOCAL_BASE_MODEL: "gemini-2.5-flash-lite",
      LOCAL_COMPLEX_MODEL: "deepseek-r1-7b",
    });

    expect(runtime.slotModel("flash")).toBe("Qwen3.5-0.8B-Q8_0.gguf");
    expect(runtime.slotModel("brain")).toBe("DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf");
    // No OCR model configured — it follows the complex model.
    expect(runtime.slotModel("ocr")).toBe("DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf");
  });

  it("prefers an explicit OCR model over the complex one", () => {
    const runtime = new RuntimeState();
    runtime.syncFromSettings({
      LOCAL_COMPLEX_MODEL: "deepseek-r1-7b",
      LOCAL_OCR_MODEL: "gemini-2.5-pro",
    });

    expect(runtime.slotModel("brain")).toBe("DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf");
    expect(runtime.slotModel("ocr")).toBe("Qwen3.5-9B-Q4_K_M.gguf");
  });

  it("leaves slots alone when the settings name nothing", () => {
    const runtime = new RuntimeState();
    runtime.setSlotModel("flash", "kept.gguf");

    runtime.syncFromSettings({});
    runtime.syncFromSettings(undefined);

    expect(runtime.slotModel("flash")).toBe("kept.gguf");
  });

  it("ignores an unknown alias rather than clearing the slot", () => {
    const runtime = new RuntimeState();
    runtime.setSlotModel("flash", "kept.gguf");

    runtime.syncFromSettings({ LOCAL_BASE_MODEL: "no-such-model" });

    expect(runtime.slotModel("flash")).toBe("kept.gguf");
  });

  it("ignores a setting that is not a string", () => {
    // `getTenantConfig` merges `settings_json` into the config without validating
    // it, so a stored array reaches this method as-is. A `as string` cast used to
    // hand it straight to the model resolver, where JS coerces the key and matches
    // the catalog — malformed data silently loading a slot.
    const runtime = new RuntimeState();
    runtime.setSlotModel("flash", "kept.gguf");

    runtime.syncFromSettings({ LOCAL_BASE_MODEL: ["gemini-2.5-flash-lite"] });

    expect(runtime.slotModel("flash")).toBe("kept.gguf");
    expect(readSlotAliases({ LOCAL_BASE_MODEL: ["gemini-2.5-flash-lite"] })).toEqual({
      base: "",
      complex: "",
      ocr: "",
    });
  });
});

/**
 * The property the old module-level variables could not have: the state belongs
 * to an application, not to a module. Two apps built in one process used to
 * share whichever `stackMode` the module last held.
 */
describe("RuntimeState injected into an app", () => {
  const stackModeOf = async (app: ReturnType<typeof createApp>) => {
    const res = await app.handle(new Request("http://local/api/custom/stack-mode"));
    return ((await res.json()) as { stack_mode: string }).stack_mode;
  };

  it("is the object the routes read and mutate", async () => {
    const runtime = new RuntimeState();
    const app = createApp({ runtime });

    expect(await stackModeOf(app)).toBe("conversation");

    // A change made on the object is visible to the route without a restart.
    runtime.setStackMode("big_brain");
    expect(await stackModeOf(app)).toBe("big_brain");

    // And a route's change lands on the same object. The stack mode is still a
    // runtime mutation; the processing mode is per tenant now (it writes the
    // tenant's config — see tenant-mode-routes.test.ts), so it no longer lands
    // on this object. No script is configured, so the route updates memory only.
    const res = await app.handle(
      new Request("http://local/api/custom/stack-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "flash", force: true }),
      }),
    );
    expect(res.status).toBe(200);
    expect(runtime.stackMode).toBe("flash");
  });

  it("keeps two apps independent", async () => {
    const first = new RuntimeState();
    const second = new RuntimeState();
    const appA = createApp({ runtime: first });
    const appB = createApp({ runtime: second });

    first.setStackMode("flash");

    expect(await stackModeOf(appA)).toBe("flash");
    expect(await stackModeOf(appB)).toBe("conversation");
  });
});
