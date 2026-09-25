/**
 * defaults.test.ts — a saved timeout the write path would refuse is not honoured.
 *
 * The tenant's `tree_timeout` is milliseconds, and the write schema refuses
 * anything under a second. A row written before that unit settled holds
 * seconds, and the backend read it as milliseconds: the production guest's
 * turn armed a ten-millisecond walk and answered "the search took too long"
 * before the first model call went out.
 *
 * The rule the frontend already applies to `client_timeout` belongs here too:
 * a value outside the bounds falls back rather than being honoured.
 */
import { describe, expect, it } from "bun:test";
import { TIMEOUT_BOUNDS } from "@enviria/contracts";
import { defaultFrontendConfig, resolveTreeTimeoutMs } from "./defaults";

const FALLBACK = defaultFrontendConfig().tree_timeout;

describe("resolveTreeTimeoutMs", () => {
  it("honours a saved value inside the bounds", () => {
    expect(resolveTreeTimeoutMs(120_000)).toBe(120_000);
    expect(resolveTreeTimeoutMs(TIMEOUT_BOUNDS.tree_timeout.minimum)).toBe(
      TIMEOUT_BOUNDS.tree_timeout.minimum,
    );
  });

  it("a row that counted seconds falls back to the deployment default", () => {
    expect(resolveTreeTimeoutMs(10)).toBe(FALLBACK);
    expect(resolveTreeTimeoutMs(3)).toBe(FALLBACK);
  });

  it("a value above the maximum is capped rather than ignored", () => {
    expect(resolveTreeTimeoutMs(TIMEOUT_BOUNDS.tree_timeout.maximum + 1)).toBe(
      TIMEOUT_BOUNDS.tree_timeout.maximum,
    );
  });

  it("a missing or unusable value falls back too", () => {
    expect(resolveTreeTimeoutMs(undefined)).toBe(FALLBACK);
    expect(resolveTreeTimeoutMs(null)).toBe(FALLBACK);
    expect(resolveTreeTimeoutMs("120000")).toBe(FALLBACK);
    expect(resolveTreeTimeoutMs(Number.NaN)).toBe(FALLBACK);
  });
});
