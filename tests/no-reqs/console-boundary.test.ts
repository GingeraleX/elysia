/**
 * The console boundary.
 *
 * The deployment's log level is a threshold, and a threshold is only worth
 * anything if every line passes it. A raw `console.warn` in a route prints at
 * `loggingLevel: "error"` no matter what the owner chose — so the panel would
 * report a level the process does not honour, which is the defect this whole
 * plan exists to remove.
 *
 * The rule is stated in the source and checked here: `shared/pipeline-logger.ts`
 * is the only module in `backend/src` that calls console. This is a source-level
 * guard on purpose — the defect it catches is a bypass, which no runtime test of
 * the logger can see.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const backendSrc = resolve(import.meta.dir, "../../src");
const LOGGER = "shared/pipeline-logger.ts";

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...filesUnder(full));
      continue;
    }
    if (entry.endsWith(".ts")) found.push(relative(backendSrc, full));
  }
  return found;
}

/** Comments mention console freely; only calls are the boundary. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const RAW_CONSOLE = /console\s*\.\s*(log|info|debug|warn|error|trace|dir)\s*\(/;

describe("the console boundary", () => {
  const files = filesUnder(backendSrc);

  it("scans the backend rather than passing vacuously", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(LOGGER);
  });

  it("leaves the logger as the only module that calls console", () => {
    const offenders = files
      .filter((file) => file !== LOGGER)
      .filter((file) =>
        RAW_CONSOLE.test(withoutComments(readFileSync(join(backendSrc, file), "utf8"))),
      );
    expect(offenders).toEqual([]);
  });

  it("keeps the logger's own boundaries, so the exemption is not a deleted logger", () => {
    const source = withoutComments(readFileSync(join(backendSrc, LOGGER), "utf8"));
    for (const boundary of ["log", "warn", "error"]) {
      expect(source).toContain(`console.${boundary}(`);
    }
  });
});
