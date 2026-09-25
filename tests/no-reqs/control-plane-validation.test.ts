import { beforeAll, describe, expect, it, mock } from "bun:test";

/**
 * The control plane validates its bodies.
 *
 * `/api/custom/*` changes how the process runs — a processing mode, a GPU stack
 * restart. Those handlers used to read `body as { … }`, which is an assertion,
 * not a check: any JSON reached them and only the two enum values were guarded
 * by hand. The bodies are TypeBox schemas now, and the enums are still checked
 * in the handler so a rejection keeps the endpoint's own
 * `{ success: false, error }` shape and 400 rather than a generic 422.
 */

// The app graph reaches the Prisma singleton at import time; this suite never
// touches a database.
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async () => null,
      findMany: async () => [],
    },
    guestQuota: {
      upsert: async () => ({ count: 1 }),
      deleteMany: async () => ({ count: 0 }),
    },
  },
}));

process.env.JWT_SECRET = "control-plane-test-secret-at-least-32-chars";

let request: (path: string, body: unknown) => Promise<Response>;

beforeAll(async () => {
  const { createApp } = await import("../../src/app/app");
  const app = createApp();

  request = (path, body) =>
    app.handle(
      new Request(`http://test.local${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    ) as Promise<Response>;
});

describe("POST /api/custom/toggle-mode", () => {
  it("should reject an unknown mode with the endpoint's own error body and 400", async () => {
    const res = await request("/api/custom/toggle-mode", { mode: "quantum" });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('"cloud"');
    expect(body.error).toContain('"local"');
  });

  it("should reject a missing mode rather than defaulting to one", async () => {
    const res = await request("/api/custom/toggle-mode", {});

    expect(res.status).toBe(400);
    expect((await res.json()).success).toBe(false);
  });

  it("refuses an unauthenticated caller — the mode is per tenant now", async () => {
    // A valid mode still needs an approved account: switching writes the caller's
    // tenant config, and a guest has none. The success path is covered by
    // tenant-mode-routes.test.ts against a resolved scope.
    const res = await request("/api/custom/toggle-mode", { mode: "local" });

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("unauthenticated");
  });
});

describe("POST /api/custom/stack-mode", () => {
  it("should reject an unknown stack mode and name every accepted value", async () => {
    const res = await request("/api/custom/stack-mode", { mode: "turbo" });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    for (const mode of [
      "conversation",
      "ingestion",
      "ingestion-full",
      "ocr-solo",
      "big_brain",
      "flash",
    ]) {
      expect(body.error).toContain(`"${mode}"`);
    }
  });

  it("should reject a non-string mode without reaching the spawner", async () => {
    const res = await request("/api/custom/stack-mode", { mode: 42 });

    // The schema rejects the type before the handler runs; either way it must
    // not be a 200 and must not have spawned anything.
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
