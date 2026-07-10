import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The tailnet door on the GPU box must open on a cold boot.
 *
 * The door is a systemd socket that binds the node's Tailscale address and
 * relays it to a loopback port. The user manager starts before `tailscaled`
 * has assigned that address, so a plain bind fails with EADDRNOTAVAIL
 * ("Cannot assign requested address") and the door never opens — which is
 * exactly what happened on c01 after every reboot since 2026-11-05: the socket
 * unit sat in `failed`, the backend's local calls died with ECONNREFUSED, and
 * the chat looked broken with nothing pointing at the cause.
 *
 * The rules under test:
 *   - the door binds the tailnet address, never a wildcard (it is a private
 *     relay, not a public listener);
 *   - it sets FreeBind, so the bind succeeds before the address exists and
 *     the door opens as soon as Tailscale is up;
 *   - the relay still reaches loopback, so the service behind it keeps its
 *     own loopback bind;
 *   - the operator hints in run.sh name the unit that exists — a doctor that
 *     points at a stale file name sends its reader nowhere.
 */

const repoRoot = resolve(import.meta.dir, "../../..");
const socketUnit = readFileSync(resolve(repoRoot, "deploy/c01/gpu-door@.socket"), "utf8");
const serviceUnit = readFileSync(resolve(repoRoot, "deploy/c01/gpu-door@.service"), "utf8");
const runScript = readFileSync(resolve(repoRoot, "run.sh"), "utf8");

/**
 * The body of the `--doctor` branch, bounded by its own `exit 0`.
 *
 * A loose search over the whole script would also match the start path's
 * `check_gpu_door`, and the test would pass even if the doctor stopped calling
 * it — the exact regression it is supposed to catch.
 */
function doctorBranch(): string {
  const start = runScript.indexOf('if [ "$MODE" = doctor ]; then');
  expect(start).toBeGreaterThan(-1);
  return runScript.slice(start, runScript.indexOf("exit 0", start));
}

describe("the GPU door socket unit", () => {
  it("binds the tailnet address and nothing wider", () => {
    expect(socketUnit).toMatch(/^ListenStream=100\.109\.0\.123:%i$/m);
    expect(socketUnit).not.toMatch(/^ListenStream=0\.0\.0\.0/m);
  });

  it("binds before Tailscale has the address, so a reboot cannot leave it closed", () => {
    expect(socketUnit).toMatch(/^FreeBind=true$/m);
  });

  it("relays to loopback, leaving the service behind it bound as it was", () => {
    expect(serviceUnit).toMatch(/127\.0\.0\.1:%i/);
  });
});

describe("the operator hints in run.sh", () => {
  it("names the door unit that exists", () => {
    expect(runScript).toContain("gpu-door@");
    expect(runScript).not.toContain("gpu-door.socket");
  });

  it("tells the operator how to reopen a closed door", () => {
    expect(runScript).toMatch(/systemctl --user (start|restart) gpu-door@/);
  });

  it("keeps the door hints in one place", () => {
    // The same advice printed from two functions drifts apart, and a stale
    // copy sends the reader to a file that does not exist.
    const copies = runScript.match(/needs the GPU box/g) ?? [];
    expect(copies.length).toBe(1);
  });
});

describe("the doctor", () => {
  it("checks the door", () => {
    expect(doctorBranch()).toContain("check_gpu_door");
  });

  it("checks it even without --local-mode", () => {
    // --local-mode is a start-time opt-in; the doctor is asked because
    // something is broken, so the closed door must not stay hidden.
    const body = runScript.slice(runScript.indexOf("check_gpu_door() {"));
    const guard = body.slice(0, body.indexOf('head "GPU door'));
    expect(guard).toContain('$MODE" != doctor');
  });
});
