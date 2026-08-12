import { describe, expect, it } from "bun:test";
import { languageInstruction } from "../../src/domain/locales";

describe("languageInstruction", () => {
  it("names the language by its endonym, as the naming calls ask", () => {
    expect(languageInstruction("it")).toBe("Rispondi in Italiano.");
    expect(languageInstruction("en")).toBe("Respond in English.");
    expect(languageInstruction("ja")).toBe("Respond in 日本語.");
    expect(languageInstruction("de")).toBe("Antworte auf Deutsch.");
  });

  it("falls back to English for an unknown locale", () => {
    // getMessages falls back to en; the instruction must not throw or leak a key.
    expect(languageInstruction("xx" as never)).toBe("Respond in English.");
  });
});
