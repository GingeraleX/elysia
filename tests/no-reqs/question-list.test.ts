import { describe, expect, it } from "bun:test";
import { parseQuestionList, parseSuggestionList } from "../../src/application/llm/question-list";

describe("parseQuestionList", () => {
  it("keeps a clean numbered list of questions", () => {
    const raw =
      "1. Quali lead hanno probabilità alta?\n2. Qual è il ricavo atteso?\n3. Chi segue i preventivi?";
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

describe("parseSuggestionList", () => {
  it("keeps numbered commands and questions in the user's own voice", () => {
    const raw = [
      "1. Crea una task per il file upload in chat.",
      "2. Mostrami le task aperte assegnate a me.",
      "3. Quali preventivi menzionano la fornitura di caffè?",
    ].join("\n");
    expect(parseSuggestionList(raw)).toEqual([
      "Crea una task per il file upload in chat.",
      "Mostrami le task aperte assegnate a me.",
      "Quali preventivi menzionano la fornitura di caffè?",
    ]);
  });

  it("keeps numbered commands without a closing period", () => {
    const raw = "1. Crea una task per il file upload\n2. Aggiorna la descrizione della task";
    expect(parseSuggestionList(raw)).toEqual([
      "Crea una task per il file upload",
      "Aggiorna la descrizione della task",
    ]);
  });

  it("drops a reasoning preamble and keeps the numbered commands after it", () => {
    const raw = [
      "**Analyze the Request:**",
      "",
      '* Input: Conversation history (user asked "sei sicuro?", assistant confirmed).',
      "* Knowledge base collections available: Analisi_competenze_e_gap.",
      "",
      "1. Crea una task per il file upload in chat.",
      "2. Mostrami le task aperte assegnate a me.",
      "3. Quali preventivi sono in bozza?",
    ].join("\n");
    expect(parseSuggestionList(raw)).toEqual([
      "Crea una task per il file upload in chat.",
      "Mostrami le task aperte assegnate a me.",
      "Quali preventivi sono in bozza?",
    ]);
  });

  it("drops unnumbered prose bullets even when they end in a period", () => {
    const raw =
      "* Knowledge base collections available: Preventivi.\n- Input: conversation history.";
    expect(parseSuggestionList(raw)).toEqual([]);
  });

  it("drops numbered headings that end in a colon", () => {
    const raw = "1. Analyze the request:\n2. Crea una task per il file upload in chat.";
    expect(parseSuggestionList(raw)).toEqual(["Crea una task per il file upload in chat."]);
  });

  it("reads a JSON array of commands and questions", () => {
    const raw = '["Crea una task per il file upload.", "Quali lead sono caldi?"]';
    expect(parseSuggestionList(raw)).toEqual([
      "Crea una task per il file upload.",
      "Quali lead sono caldi?",
    ]);
  });

  it("drops lines that are too short to be a suggestion", () => {
    expect(parseSuggestionList("1. ok.\n2. Mostrami le task aperte assegnate a me.")).toEqual([
      "Mostrami le task aperte assegnate a me.",
    ]);
  });

  it("ignores fences around the list", () => {
    const raw = "```\n1. Crea una task per il file upload.\n2. Quali lead sono caldi?\n```";
    expect(parseSuggestionList(raw)).toEqual([
      "Crea una task per il file upload.",
      "Quali lead sono caldi?",
    ]);
  });
});
