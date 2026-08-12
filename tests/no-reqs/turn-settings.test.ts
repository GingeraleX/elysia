/**
 * turn-settings.test.ts — which settings a turn actually runs with.
 *
 * A turn reads two configs: the tenant's Settings, and the override the reader
 * saved in the chat configuration panel. The panel used to contribute only the
 * agent persona (style, description, end goal), so a capability toggled there
 * round-tripped through the API and reached nothing — the turn kept running on
 * the tenant's value and the toggle looked broken.
 *
 * These cases pin the merge: the per-chat override wins key by key, in both
 * directions, and the one key it may never win is PROCESSING_MODE, which belongs
 * to the message's mode toggle rather than to any saved config.
 */
import { describe, expect, it } from "bun:test";
import { turnSettings } from "../../src/domain/config/turn-settings";

describe("the settings a turn runs with", () => {
  it("runs on the tenant's settings when the conversation overrides nothing", () => {
    const tenant = { BASE_MODEL: "tenant-base", CROSS_SESSION_RECALL: true };
    expect(turnSettings(tenant, undefined, "cloud")).toEqual({
      BASE_MODEL: "tenant-base",
      CROSS_SESSION_RECALL: true,
      PROCESSING_MODE: "cloud",
    });
  });

  it("runs on defaults when neither config is available", () => {
    // Config loading is best-effort: a tenant whose config could not be read
    // still gets a turn, on the environment's defaults.
    expect(turnSettings(undefined, undefined, "local")).toEqual({ PROCESSING_MODE: "local" });
  });

  it("lets the conversation turn a capability the tenant left off", () => {
    const merged = turnSettings(
      { CROSS_SESSION_RECALL: false },
      { CROSS_SESSION_RECALL: true },
      "cloud",
    );
    expect(merged.CROSS_SESSION_RECALL).toBe(true);
  });

  it("lets the conversation turn a capability the tenant switched on", () => {
    // An override that could only add would make the per-chat toggle a one-way
    // switch: a reader in a tenant with recall on could never scope it back to
    // this conversation.
    const merged = turnSettings(
      { CROSS_SESSION_RECALL: true },
      { CROSS_SESSION_RECALL: false },
      "cloud",
    );
    expect(merged.CROSS_SESSION_RECALL).toBe(false);
  });

  it("keeps the tenant's keys the conversation said nothing about", () => {
    const merged = turnSettings(
      { BASE_MODEL: "tenant-base", USE_FEEDBACK: true },
      { CROSS_SESSION_RECALL: true },
      "cloud",
    );
    expect(merged).toEqual({
      BASE_MODEL: "tenant-base",
      USE_FEEDBACK: true,
      CROSS_SESSION_RECALL: true,
      PROCESSING_MODE: "cloud",
    });
  });

  it("runs in the message's mode, not the mode either config saved", () => {
    // The mode toggle is per message and is resolved against the turn's quota
    // before this point. A saved config naming another mode would send the turn
    // to an endpoint the reader did not choose and the quota did not approve.
    for (const saved of ["cloud", "local"] as const) {
      const merged = turnSettings(
        { PROCESSING_MODE: saved },
        { PROCESSING_MODE: saved },
        saved === "cloud" ? "local" : "cloud",
      );
      expect(merged.PROCESSING_MODE).toBe(saved === "cloud" ? "local" : "cloud");
    }
  });
});
