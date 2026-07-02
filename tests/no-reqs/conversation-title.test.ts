import { describe, expect, it } from "bun:test";
import {
  looksLikeInstruction,
  sanitizeTitle,
  titleSystemPrompt,
} from "../../src/application/chat/conversation-title";
import { getMessages } from "../../src/domain/locales";

describe("title echo rejection", () => {
  it("rejects a 'the user said' preamble instead of naming the chat with it", () => {
    const echo = 'First, the user said: "controlla sul gestionale i lead piu caldi"';
    expect(looksLikeInstruction(echo)).toBe(true);
    const title = sanitizeTitle(echo, "controlla sul gestionale i lead piu' caldi");
    expect(title.toLowerCase()).not.toContain("the user");
    expect(title.length).toBeGreaterThan(0);
  });

  it("still accepts a real title that merely mentions a user", () => {
    expect(sanitizeTitle('{"title":"User onboarding flow"}')).toBe("User onboarding flow");
  });
});

describe("titleSystemPrompt", () => {
  it("asks for the reader's language by its native name, as /util/title does", () => {
    const instruction = getMessages("it").chat.respondInLanguage.replace(
      "{language}",
      "Italiano",
    );
    const prompt = titleSystemPrompt("it");
    expect(prompt).toContain(instruction);
    expect(prompt).toContain('{"title"');
  });

  it("keeps the JSON contract and the language instruction for every locale", () => {
    expect(titleSystemPrompt("en")).toContain("Respond in English.");
    expect(titleSystemPrompt("ja")).toContain("日本語");
    expect(titleSystemPrompt("de")).toContain("Deutsch");
  });
});

describe("naming contract example", () => {
  const query = "controlla sul gestionale i lead piu' caldi";

  it("never offers a concrete title a lazy model can copy verbatim", () => {
    // The gateway's free models sometimes parrot the few-shot example instead
    // of naming the chat. A plausible example ("Pricing comparison") slips past
    // every guard and titles an unrelated conversation, so the example value
    // must be a placeholder that sanitizeTitle rejects.
    const prompt = titleSystemPrompt("it");
    const example = prompt.match(/\{"title":"[^"]*"\}/)?.[0] ?? "";
    expect(example).not.toBe("");
    const copied = sanitizeTitle(example, query);
    const inner = example.match(/"title":"([^"]*)"/)?.[1] ?? "";
    expect(copied.toLowerCase()).not.toBe(inner.toLowerCase());
    expect(copied).toBe("Controlla sul gestionale i lead piu' caldi");
  });

  it("falls back to the question when the model echoes the placeholder", () => {
    expect(sanitizeTitle('{"title":"…"}', query)).toBe(
      "Controlla sul gestionale i lead piu' caldi",
    );
    expect(sanitizeTitle('{"title":"..."}', query)).toBe(
      "Controlla sul gestionale i lead piu' caldi",
    );
  });

  it("still accepts a real localized title from the JSON field", () => {
    expect(sanitizeTitle('{"title":"Lead più caldi"}')).toBe("Lead più caldi");
  });
});