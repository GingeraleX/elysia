import { describe, expect, it } from "bun:test";
import {
  inferAccuracy,
  inferSpeed,
  registerProviderProfile,
} from "../../src/domain/inference/model-registry";

describe("provider profiles", () => {
  it("uses the local profile for local and ollama", () => {
    expect(inferSpeed("ollama", "gemma-4-31b")).toBe("slow");
    expect(inferSpeed("local", "gemma-4-e2b")).toBe("fast");
    expect(inferAccuracy("local", "gemma-4-26b")).toBe("high");
  });

  it("falls back to the cloud heuristics for an unknown provider", () => {
    expect(inferSpeed("openai", "gpt-4o-mini")).toBe("fast");
    expect(inferAccuracy("anthropic", "claude-opus-4")).toBe("high");
  });

  it("lets a new provider register instead of editing the core", () => {
    registerProviderProfile("acme", { speed: () => "turbo", accuracy: () => "certain" });
    expect(inferSpeed("acme", "anything")).toBe("turbo");
    expect(inferAccuracy("ACME", "anything")).toBe("certain");
  });
});
