/**
 * Which model and which URL the local extractor uses for a given stack mode.
 *
 * This is the branch table that used to sit at the top of extractLocal. It is
 * pure — settings in, four strings out — so it is asserted as a table rather
 * than through a stubbed router.
 *
 * The traps the table exists to catch:
 *   - "ingestion" must use the BASE model even though an OCR/VL model is loaded.
 *     VL-Thinking models wrap their output in <think> and exhaust the token
 *     budget before emitting JSON, so routing text there yields 0 records;
 *   - every call goes to the configured endpoint. The endpoint resolves the
 *     model alias itself, so there is no slot port to derive and no port to
 *     rewrite — a tenant that names its own server is called on that server;
 *   - ocr-solo has no Flash slot, so text goes to the OCR model instead.
 */
import { describe, expect, it } from "bun:test";
import { resolveStackRoute } from "../../src/application/ingestion/extract/routing";

/** Tenant settings for a stack mode, on a configured endpoint. */
const settings = (
  mode: string | undefined,
  ocrModel = "gemini-1.5-pro",
): Record<string, unknown> => ({
  ...(mode === undefined ? {} : { STACK_MODE: mode }),
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: ocrModel,
});

const ROUTER = "http://router.test:8090/v1/chat/completions";

describe("resolveStackRoute", () => {
  it("treats a missing stack mode as conversation", () => {
    const route = resolveStackRoute(settings(undefined));

    expect(route.stackMode).toBe("conversation");
    expect(route.isBigBrain).toBe(false);
    expect(route.textModel).toBe("base-x");
    expect(route.visionModel).toBe("gemini-1.5-pro");
    expect(route.routerUrl).toBe(ROUTER);
  });

  it("uses the base model in conversation, flash, ingestion and ingestion-full", () => {
    for (const mode of ["conversation", "flash", "ingestion", "ingestion-full", "something-new"]) {
      expect(resolveStackRoute(settings(mode)).textModel).toBe("base-x");
    }
  });

  it("uses the OCR model for text in ocr-solo, where no Flash slot runs", () => {
    expect(resolveStackRoute(settings("ocr-solo")).textModel).toBe("gemini-1.5-pro");
  });

  it("sends everything to the 32B alias in big_brain", () => {
    const route = resolveStackRoute(settings("big_brain"));

    expect(route.isBigBrain).toBe(true);
    expect(route.stackMode).toBe("big_brain");
    expect(route.textModel).toBe("gemini-big-brain");
    expect(route.visionModel).toBe("gemini-big-brain");
    // Vision goes through the router, not the OCR slot.
    expect(route.routerUrl).toBe(ROUTER);
    expect(route.visionUrl).toBe(ROUTER);
  });

  it("sends vision to the configured endpoint, whatever alias it carries", () => {
    // The endpoint resolves the alias: the model, not a port table, decides
    // what answers. A port rewrite could never reach a configured server.
    for (const alias of ["gemini-2.5-flash", "gemini-1.5-pro-vision", "unknown-vl"]) {
      const route = resolveStackRoute(settings("conversation", alias));

      expect(route.visionUrl).toBe(ROUTER);
      expect(route.visionUrl).toBe(route.routerUrl);
    }
  });

  it("defaults the vision model when settings name none", () => {
    const route = resolveStackRoute({
      STACK_MODE: "conversation",
      LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
    });

    expect(route.visionModel).toBe("gemini-1.5-pro-vision");
    expect(route.visionUrl).toBe(ROUTER);
  });

  it("reads the router base from settings, so Docker hosts work", () => {
    const route = resolveStackRoute({
      STACK_MODE: "conversation",
      LOCAL_MODEL_API_BASE: "http://host.docker.internal:8090",
    });

    expect(route.routerUrl).toBe("http://host.docker.internal:8090/v1/chat/completions");
  });
});
