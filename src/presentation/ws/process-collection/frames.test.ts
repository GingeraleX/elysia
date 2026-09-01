import { describe, expect, it } from "bun:test";
import { getMessages } from "../../../domain/locales";
import { ingestionFailureFrame } from "./frames";

describe("the frame that reports a failed ingestion", () => {
  it("says what failed, in the reader's language", () => {
    const messages = getMessages("en");
    const frame = ingestionFailureFrame("the collection is read-only", messages);

    expect(frame.type).toBe("error");
    expect(frame.message).toBe(
      "The document could not be added to the collection: the collection is read-only",
    );
  });

  it("has a message in every locale", () => {
    for (const locale of ["en", "it", "de", "fr", "es", "pt", "ja", "nl", "sv", "zh"] as const) {
      const frame = ingestionFailureFrame("boom", getMessages(locale));
      expect(frame.message).toContain("boom");
      expect(frame.message).not.toContain("{error}");
    }
  });
});
