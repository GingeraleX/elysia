import { describe, expect, it } from "bun:test";
import { SafeErpError } from "../../domain/erp/erp-error";
import { getMessages } from "../../domain/locales";
import { erpErrorText } from "./erp-error-message";

describe("erpErrorText", () => {
  it("translates a safe adapter code into the reader's language", () => {
    const error = new SafeErpError("invalid_query", "Invalid ERP query");
    expect(erpErrorText(error, getMessages("en"))).toBe(
      getMessages("en").chat.erpErrors.invalid_query,
    );
    expect(erpErrorText(error, getMessages("it"))).toBe(
      getMessages("it").chat.erpErrors.invalid_query,
    );
  });

  it("leaves a non-adapter error untouched", () => {
    expect(erpErrorText(new Error("boom"), getMessages("en"))).toBeNull();
    expect(erpErrorText("boom", getMessages("en"))).toBeNull();
  });
});
