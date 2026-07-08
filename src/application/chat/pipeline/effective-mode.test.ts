/**
 * effective-mode.test.ts — a guest never runs on the local stack.
 *
 * The runtime mode is a deployment-wide toggle owned by approved accounts.
 * Guests used to inherit it verbatim: with PROCESSING_MODE=local in .env,
 * /mode-status answered "local" to everyone, the guest frontend stamped
 * processing_mode=local on every WS query, and the showcase got the dead
 * gatekeeper door instead of the Arcanode gateway that ONLINE_CONFIG
 * documents as "what a guest resolves to".
 */

import { describe, expect, it } from "bun:test";
import { resolveEffectiveMode } from "./effective-mode";

describe("resolveEffectiveMode", () => {
  it("an approved caller keeps the mode the message asked for", () => {
    expect(resolveEffectiveMode("local", "cloud", true)).toBe("local");
    expect(resolveEffectiveMode("cloud", "local", true)).toBe("cloud");
  });

  it("an approved caller with no per-message mode follows the runtime", () => {
    expect(resolveEffectiveMode(undefined, "local", true)).toBe("local");
    expect(resolveEffectiveMode(undefined, "cloud", true)).toBe("cloud");
  });

  it("a junk per-message mode falls back to the runtime, not to a third mode", () => {
    expect(resolveEffectiveMode("hybrid", "cloud", true)).toBe("cloud");
    expect(resolveEffectiveMode("", "local", true)).toBe("local");
  });

  it("a guest is pinned to cloud whatever the message or runtime says", () => {
    expect(resolveEffectiveMode("local", "local", false)).toBe("cloud");
    expect(resolveEffectiveMode(undefined, "local", false)).toBe("cloud");
  });
});
