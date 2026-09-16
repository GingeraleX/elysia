import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { corsOriginFrom, type ResolvedCorsOrigin } from "../../src/app/cors-origins";

/**
 * Every deployment config must admit its own frontend.
 *
 * `ALLOWED_ORIGINS` binds now, so a value that names the wrong origin is no
 * longer cosmetic: the workspace loads, every API call is refused by the
 * browser, and the page sits on "Loading config…" with no server-side error
 * anywhere. That failure is invisible from inside the repo unless something
 * reads the configs back — which is what this file does, in the same shape as
 * the route-parity suite: a declared inventory compared against the tree.
 *
 * Two rules, and why each exists:
 *   1. the effective value equals what is declared here, and admits exactly the
 *      origins that deployment serves (plus refusing one it should not have);
 *   2. no list offers `http://localhost:<port>` without `http://127.0.0.1:<port>`.
 *      Developers type both, they are different origins to a browser, and the
 *      dev client bakes `http://localhost:3000` for the API — so a page opened
 *      at 127.0.0.1 is a cross-origin call, and a localhost-only list breaks it
 *      while looking entirely reasonable.
 *
 * Anything that is not declared here is an unreviewed deployment: the last case
 * fails if a config starts setting the variable without entering this table.
 */

const repoRoot = resolve(import.meta.dir, "../../..");

interface Deployment {
  /** Path from the repository root. */
  file: string;
  /** The value the file must carry, as written. */
  value: string;
  /** Origins a browser would present when using this deployment. */
  admits: string[];
  /** Origins that must NOT be admitted, when the list is narrow enough to say so. */
  refuses: string[];
  /** Why this is the right value — the part a reviewer cannot infer from the line. */
  why: string;
}

const POLICY: Deployment[] = [
  {
    file: "backend/.env.example",
    value: '"http://localhost:3001,http://127.0.0.1:3001"',
    admits: ["http://localhost:3001", "http://127.0.0.1:3001"],
    refuses: ["https://enviria.it", "http://192.168.1.22:3001"],
    why: "local dev in direct mode: the API answers on :3000 and the page on :3001, and both loopback spellings get typed",
  },
  {
    file: "docker/.env.docker.example",
    value: '"http://localhost:3001,http://127.0.0.1:3001"',
    admits: ["http://localhost:3001", "http://127.0.0.1:3001"],
    refuses: ["https://enviria.it"],
    why: "the dev compose runs only Postgres and Weaviate; the app still runs on the host in direct mode",
  },
  {
    file: "docker/.env.deploy.example",
    value: "*",
    admits: ["http://localhost:3001", "http://192.168.1.22:8080", "https://anything.example"],
    refuses: [],
    why: "nginx serves app and API from one origin — the frontend names no backend — so a browser never makes a cross-origin call; the wildcard only reaches anywhere the API port is published directly",
  },
  {
    file: "docker/docker-compose.deploy.yml",
    value: "*",
    admits: ["http://localhost:3001", "https://anything.example"],
    refuses: [],
    why: "the fallback for the stack above, and the value compose interpolates when the operator sets nothing",
  },
  {
    file: "docker/.env.vps.example",
    value: "https://enviria.it,https://www.enviria.it",
    admits: ["https://enviria.it", "https://www.enviria.it"],
    refuses: ["http://enviria.it", "https://enviria.it:3015", "http://127.0.0.1:3015"],
    why: "Apache fronts the canonical hosts onto 127.0.0.1:3015 same-origin; the two hosts are named because the API port is published on the loopback interface and can be reached directly through a tunnel",
  },
  {
    file: "docker/docker-compose.vps.yml",
    value: "https://enviria.it,https://www.enviria.it",
    admits: ["https://enviria.it", "https://www.enviria.it"],
    refuses: ["http://127.0.0.1:3015"],
    why: "the same list as the file it reads, so the compose fallback cannot be narrower or wider by accident",
  },
  {
    file: ".env.production.example",
    value: "https://your-domain.com,https://www.your-domain.com",
    admits: ["https://your-domain.com", "https://www.your-domain.com"],
    refuses: ["http://your-domain.com"],
    why: "template for a TLS deployment; the http scheme is deliberately absent, since the checklist asks for certificates",
  },
];

/**
 * Reads one assignment out of an env or compose file.
 *
 * Handles `KEY=value`, `KEY: value`, surrounding quotes, and the compose form
 * `${KEY:-default}` — whose default is the value an operator gets if they set
 * nothing, which is exactly the thing worth pinning. Comment lines are skipped:
 * `docker/.env.vps.example` mentions the variable in prose.
 */
function settingIn(source: string, key: string): string | undefined {
  for (const line of source.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const assigned = new RegExp(`^\\s*-?\\s*${key}\\s*[:=]\\s*(.+?)\\s*$`).exec(line);
    if (!assigned?.[1]) continue;
    const raw = assigned[1].replace(/^["']|["']$/g, "");
    const withDefault = new RegExp(`^\\$\\{${key}:-(.*)\\}$`).exec(raw);
    if (withDefault?.[1]) return withDefault[1];
    return raw;
  }
  return undefined;
}

const read = (file: string) => readFileSync(resolve(repoRoot, file), "utf8");

/**
 * Whether the repository tracks a file.
 *
 * The local stack writes its own env file at deploy time — `docker/.env.stack`
 * — from the template, with the ports of the machine it runs on. It is ignored
 * by git, nobody reviews it, and it is written by the same code that is
 * audited here. The audit is about the deployments the repository carries, so
 * a generated file is not one of them.
 *
 * The backend is a submodule with its own index, so a file under `backend/` is
 * looked up in that repository and the rest in the root.
 */
function isTracked(file: string): boolean {
  const inside = file.startsWith("backend/");
  const cwd = inside ? resolve(repoRoot, "backend") : repoRoot;
  const relative = inside ? file.slice("backend/".length) : file;
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", relative], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/** Does the parsed allow-list let this origin read a response? */
function admits(list: ResolvedCorsOrigin, origin: string): boolean {
  return list === true || list.includes(origin);
}

/** The declared list, or `null` when the value means "any origin". */
function explicitList(source: string): string[] | null {
  const list = corsOriginFrom(settingIn(source, "ALLOWED_ORIGINS"));
  return list === true ? null : list;
}

describe("deployment CORS configuration", () => {
  for (const deployment of POLICY) {
    it(`${deployment.file} carries the declared value`, () => {
      expect(existsSync(resolve(repoRoot, deployment.file)), `${deployment.file} is missing`).toBe(
        true,
      );
      const effective = settingIn(read(deployment.file), "ALLOWED_ORIGINS");
      // Compared as written, so a quote or a stray space is visible in the diff.
      expect(effective, deployment.why).toBe(deployment.value.replace(/^["']|["']$/g, ""));
    });

    it(`${deployment.file} admits the origins it serves`, () => {
      const list = corsOriginFrom(settingIn(read(deployment.file), "ALLOWED_ORIGINS"));
      for (const origin of deployment.admits) {
        expect(
          admits(list, origin),
          `${deployment.file} should admit ${origin}: ${deployment.why}`,
        ).toBe(true);
      }
      for (const origin of deployment.refuses) {
        expect(admits(list, origin), `${deployment.file} should refuse ${origin}`).toBe(false);
      }
    });
  }

  it("never offers one loopback spelling without the other", () => {
    // A browser treats them as two origins. Naming only one is the mistake that
    // makes a healthy-looking dev config refuse its own frontend.
    for (const deployment of POLICY) {
      const list = explicitList(read(deployment.file));
      if (list === null) continue;
      for (const origin of list) {
        const loopback = /^http:\/\/(localhost|127\.0\.0\.1):(\d+)$/.exec(origin);
        if (!loopback) continue;
        const [, host, port] = loopback;
        const other = `http://${host === "localhost" ? "127.0.0.1" : "localhost"}:${port}`;
        expect(list, `${deployment.file} names ${origin} but not ${other}`).toContain(other);
      }
    }
  });

  it("audits every tracked config that sets the variable", () => {
    // Without this, a new deployment file could set ALLOWED_ORIGINS to something
    // that refuses its own frontend and simply never be looked at.
    const candidates = [
      ...readdirSync(resolve(repoRoot, "docker"))
        .filter((name) => name.startsWith(".env"))
        .map((name) => `docker/${name}`),
      ...readdirSync(resolve(repoRoot, "docker"))
        .filter((name) => name.startsWith("docker-compose") && name.endsWith(".yml"))
        .map((name) => `docker/${name}`),
      "backend/.env.example",
      ".env.example",
      ".env.production.example",
    ];
    const declared = new Set(POLICY.map((deployment) => deployment.file));
    const undeclared = candidates.filter(
      (file) =>
        isTracked(file) &&
        !declared.has(file) &&
        settingIn(read(file), "ALLOWED_ORIGINS") !== undefined,
    );
    expect(
      undeclared,
      `add these to POLICY with the origins they must admit: ${undeclared}`,
    ).toEqual([]);
  });
});
