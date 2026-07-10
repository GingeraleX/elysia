import { describe, expect, it } from "bun:test";
import { parseQuestionList } from "../../src/application/llm/question-list";

describe("parseQuestionList", () => {
  it("keeps a clean numbered list of questions", () => {
    const raw = "1. Quali lead hanno probabilità alta?\n2. Qual è il ricavo atteso?\n3. Chi segue i preventivi?";
    expect(parseQuestionList(raw)).toEqual([
      "Quali lead hanno probabilità alta?",
      "Qual è il ricavo atteso?",
      "Chi segue i preventivi?",
    ]);
  });

  it("strips bullets and numbering and surrounding quotes", () => {
    const raw = '- "Quali lead sono caldi?"\n* Qual è il totale?\n2) Chi ha vinto?';
    expect(parseQuestionList(raw)).toEqual([
      "Quali lead sono caldi?",
      "Qual è il totale?",
      "Chi ha vinto?",
    ]);
  });

  it("reads a JSON array of questions", () => {
    const raw = '["Quali lead sono caldi?", "Qual è il ricavo?"]';
    expect(parseQuestionList(raw)).toEqual(["Quali lead sono caldi?", "Qual è il ricavo?"]);
  });

  it("drops a reasoning preamble and keeps only the real questions", () => {
    // The exact shape a chatty cloud model returns: a thinking heading followed
    // by bullet "analysis" lines, then the actual numbered questions.
    const raw = [
      "**Analyze the Request:**",
      "",
      '* Input: Conversation history (user asked "sei sicuro?", assistant confirmed).',
      "* Knowledge base collections available: Analisi_competenze_e_gap.",
      "",
      "1. Quali lead in fase Proposition hanno probabilità alta?",
      "2. Qual è il ricavo atteso totale?",
      "3. Quali lead non hanno partner assegnato?",
    ].join("\n");
    expect(parseQuestionList(raw)).toEqual([
      "Quali lead in fase Proposition hanno probabilità alta?",
      "Qual è il ricavo atteso totale?",
      "Quali lead non hanno partner assegnato?",
    ]);
  });

  it("returns nothing when the model only reasoned and never asked", () => {
    const raw = "**Analyze the Request:**\n* Input: conversation history.\n* Output: a table.";
    expect(parseQuestionList(raw)).toEqual([]);
  });

  it("ignores fences around the list", () => {
    const raw = "```\n1. Quali lead sono caldi?\n2. Qual è il ricavo?\n```";
    expect(parseQuestionList(raw)).toEqual(["Quali lead sono caldi?", "Qual è il ricavo?"]);
  });

  it("drops lines that are too short to be a question", () => {
    expect(parseQuestionList("1. ok?\n2. Quali lead sono caldi?")).toEqual([
      "Quali lead sono caldi?",
    ]);
  });
});