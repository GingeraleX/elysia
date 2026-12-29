/**
 * The environment every backend test runs with.
 *
 * The backend encrypts tenant secrets at rest and refuses to boot without a
 * key, so the suite needs one too. It is derived here rather than read from
 * the environment: a developer's shell, CI and a colleague's laptop would
 * otherwise disagree about what the key is, and a test that encrypted with one
 * key and decrypted with another would fail for a reason that has nothing to
 * do with the code under test.
 *
 * The value is a real 32-byte key in the same base64 form an operator's
 * `openssl rand -base64 32` produces — the tests exercise the same
 * resolution path production does.
 */
import { createHash } from "node:crypto";

const TEST_KEY = createHash("sha256").update("enviria-backend-test-key").digest("base64");

process.env.ENCRYPTION_KEY = TEST_KEY;

// The walk's budget, pinned for the same reason as the key: it bounds every
// traversal, so a developer's `.env` would otherwise decide whether a turn
// finishes. A seconds-scale value left over from before the unit was settled
// means ten milliseconds here, which ends the walk before the first hop.
process.env.TREE_TIMEOUT = "300000";

// The provider credential, pinned for the same reason as the other two.
//
// A tenant without its own key falls back to the environment's, and the tool
// stage refuses to run a turn it cannot call a provider with: with nothing in
// `ARCANODE_API_KEY` every chat turn ends in a `missing_api_key` frame, so the
// pipeline tests assert against an empty stream. That is what CI saw — a red
// suite for a reason that has nothing to do with the code under test, purely
// because the runner has no developer's `.env`.
//
// It is a dummy on purpose. No test reaches a provider (the harness stubs
// `fetch`), so what the suite needs is a credential that exists, not one that
// works — and assigning it here rather than reading it keeps a real key out of
// the reach of a test that never meant to use one. Distinct from the values the
// harnesses pass as tenant keys, so a test that checks which credential won
// still says something.
process.env.ARCANODE_API_KEY = "env-fallback-credential";
