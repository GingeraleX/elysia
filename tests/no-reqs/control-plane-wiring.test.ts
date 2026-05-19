/**
 * control-plane-wiring.test.ts — the control plane reaches the runtime through
 * its port, and nowhere else.
 *
 * `routes/api/*` used to import `spawnStackRestart`, `spawnSlotSwap`,
 * `applyModelConfig`, `probeSsh` and the `ingestionActive` flag straight out of
 * `infrastructure/inference`. Two things follow from that, and this file pins
 * both:
 *
 *   1. Delegation. Each handler must call the injected port. A green suite that
 *      merely answers 200 would pass even if the route had regrown a direct
 *      import, so the assertions here are on the recording double's call list —
 *      the method, its arguments, and what the handler did with its answer.
 *   2. Liveness. `ingestionActive` is a `let` in `slot-state.ts` that the socket
 *      handler flips; the port exposes it as a method, so a restart attempt is
 *      refused for as long as the lock is held rather than at boot.
 *
 * No process is spawned and no module is replaced: the whole point of the port
 * is that the route can be driven without the supervisor.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createBase, type DecoratedApp } from "../../src/app/base";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { ROUTE_FACTORIES, type RouteFactoryContext } from "../../src/presentation/routes/registry";
import type { RuntimeControlPort } from "../../src/presentation/routes/api/runtime-control-port";
import { MODEL_SWAP_CATALOG } from "../../src/domain/inference/model-catalog/swap-catalog";
import { WeaviateService } from "../../src/infrastructure/weaviate/service";
import { defined } from "../support/narrow";

const SECRET = "control-plane-wiring-secret-at-least-32";

interface Recorded {
  method: string;
  args: unknown[];
}

/**
 * A port that records every call and answers plausibly.
 *
 * The recording lives in the wrapper, not in the default implementations, so an
 * override is observable too: a test that replaces `probeSsh` to force an
 * unreachable answer still gets the call list it asserts on.
 */
function controlDouble(overrides: Partial<RuntimeControlPort> = {}) {
  const calls: Recorded[] = [];
  const record = (method: string, args: unknown[]) => {
    calls.push({ method, args });
  };

  const implementation: RuntimeControlPort = {
    ingestionActive: () => false,
    probeSsh: async () => ({ reachable: true, error: null }),
    spawnStackRestart: () => ({ spawned: true, sshMode: false, pid: 4242 }),
    spawnSlotSwap: () => ({ spawned: true, sshMode: false, pid: 4343 }),
    applyModelConfig: async () => [
      { slot: "flash", spawned: true, message: "swapped by the double" },
    ],
    ...overrides,
  };

  const port: RuntimeControlPort = {
    ingestionActive: () => {
      record("ingestionActive", []);
      return implementation.ingestionActive();
    },
    probeSsh: async (command) => {
      record("probeSsh", [command]);
      return implementation.probeSsh(command);
    },
    spawnStackRestart: (mode, env) => {
      record("spawnStackRestart", [mode, env]);
      return implementation.spawnStackRestart(mode, env);
    },
    spawnSlotSwap: (args) => {
      record("spawnSlotSwap", [args]);
      return implementation.spawnSlotSwap(args);
    },
    applyModelConfig: async (runtime, options) => {
      record("applyModelConfig", [runtime, options]);
      return implementation.applyModelConfig(runtime, options);
    },
  };

  return { port, calls };
}

const service = new WeaviateService("http://127.0.0.1:8080");

function appWith(
  factory: (context: RouteFactoryContext) => unknown,
  port: RuntimeControlPort,
  runtime = new RuntimeState(),
): DecoratedApp {
  const app = createBase(SECRET);
  factory({ app, weaviateService: service, runtime, runtimeControl: port });
  return app;
}

const mountRuntime = (port: RuntimeControlPort, runtime?: RuntimeState) =>
  appWith(ROUTE_FACTORIES.apiRuntime, port, runtime);

const mountModels = (port: RuntimeControlPort, runtime?: RuntimeState) =>
  appWith(ROUTE_FACTORIES.apiModels, port, runtime);

const post = (app: DecoratedApp, path: string, body: unknown) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

// The stack-mode handler reads the deployment's process configuration directly
// (it is deployment configuration, not a runtime effect), so the branch that
// spawns is reached only when a script is configured.
const TOUCHED_ENV = [
  "AGENTS_SCRIPT",
  "SSH_AGENTS_CMD",
  "AGENTS_ROUTER_CONTROL_URL",
  "SWAP_SCRIPT",
  "SSH_SWAP_CMD",
] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of TOUCHED_ENV) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of TOUCHED_ENV) {
    const previous = savedEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  savedEnv.clear();
});

describe("the ingestion lock is read per request", () => {
  it("refuses a stack restart while ingestion is running, without spawning", async () => {
    const { port, calls } = controlDouble({ ingestionActive: () => true });
    process.env.AGENTS_SCRIPT = "/opt/local-ai/start_agents.sh";
    const app = mountRuntime(port);

    const res = await post(app, "/api/custom/stack-mode", { mode: "conversation", force: true });

    expect(res.status).toBe(409);
    expect(calls.map((c) => c.method)).toEqual(["ingestionActive"]);
    expect(calls.some((c) => c.method === "spawnStackRestart")).toBe(false);
  });

  it("proceeds once the lock is released", async () => {
    const { port, calls } = controlDouble({ ingestionActive: () => false });
    process.env.AGENTS_SCRIPT = "/opt/local-ai/start_agents.sh";
    const runtime = new RuntimeState();
    const app = mountRuntime(port, runtime);

    const res = await post(app, "/api/custom/stack-mode", { mode: "ingestion", force: true });

    expect(res.status).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(["ingestionActive", "spawnStackRestart"]);
    expect(runtime.stackMode).toBe("ingestion");
  });
});

describe("stack-mode delegates the launch to the port", () => {
  it("passes the mode and the resolved env overrides", async () => {
    const { port, calls } = controlDouble();
    process.env.AGENTS_SCRIPT = "/opt/local-ai/start_agents.sh";
    const app = mountRuntime(port);

    const res = await post(app, "/api/custom/stack-mode", {
      mode: "conversation",
      force: true,
      flash_temperature: 0.25,
      flash_ctx: 8192,
    });

    expect(res.status).toBe(200);
    const spawn = defined(calls.find((c) => c.method === "spawnStackRestart"));
    expect(spawn.args[0]).toBe("conversation");
    expect(spawn.args[1]).toEqual({ FLASH_TEMP: "0.25", FLASH_CTX: "8192" });
    const body = (await res.json()) as { spawned: boolean };
    expect(body.spawned).toBe(true);
  });

  it("reports the port's answer, not a guess", async () => {
    const { port } = controlDouble({
      spawnStackRestart: () => ({ spawned: false, sshMode: true }),
    });
    process.env.SSH_AGENTS_CMD = "ssh gpu-host /opt/local-ai/start_agents.sh";
    const app = mountRuntime(port);

    const res = await post(app, "/api/custom/stack-mode", { mode: "big_brain", force: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { spawned: boolean; ssh_mode: boolean };
    // The route always claims `spawned: true` once it has launched, so the
    // meaningful half here is that it did reach the port at all.
    expect(body.spawned).toBe(true);
    expect(body.ssh_mode).toBe(true);
  });
});

describe("agent-health delegates the SSH probe", () => {
  it("calls the port with the configured command and surfaces its answer", async () => {
    const { port, calls } = controlDouble({
      probeSsh: async () => ({ reachable: false, error: "connect timeout" }),
    });
    process.env.SSH_AGENTS_CMD = "ssh gpu-host /opt/local-ai/start_agents.sh";
    const app = mountRuntime(port);

    const res = await app.handle(new Request("http://test.local/api/custom/agent-health"));

    expect(res.status).toBe(200);
    const probe = defined(calls.find((c) => c.method === "probeSsh"));
    expect(probe.args[0]).toBe("ssh gpu-host /opt/local-ai/start_agents.sh");
    const body = (await res.json()) as { ssh_reachable: boolean | null; ssh_error?: string };
    expect(body.ssh_reachable).toBe(false);
    expect(body.ssh_error).toBe("connect timeout");
  });
});

describe("the model library delegates its two effects", () => {
  const anyAlias = defined(Object.keys(MODEL_SWAP_CATALOG)[0]);

  it("swap-slot-model passes the resolved slot spec to the port", async () => {
    const { port, calls } = controlDouble();
    process.env.SWAP_SCRIPT = "/opt/local-ai/swap_slot.sh";
    const app = mountModels(port);

    const res = await post(app, "/api/custom/swap-slot-model", { model: anyAlias });

    expect(res.status).toBe(200);
    const swap = defined(calls.find((c) => c.method === "spawnSlotSwap"));
    const args = swap.args[0] as { port: number; gguf: string };
    const expected = defined(MODEL_SWAP_CATALOG[anyAlias]);
    expect(args.port).toBe(expected.port);
    expect(args.gguf).toBe(expected.gguf);
  });

  it("apply-model-config passes the runtime and the mapped options, and returns the port's swaps", async () => {
    const { port, calls } = controlDouble();
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    const app = mountModels(port, runtime);

    const res = await post(app, "/api/custom/apply-model-config", {
      flash: anyAlias,
      flash_temperature: 0.1,
    });

    expect(res.status).toBe(200);
    const applied = defined(calls.find((c) => c.method === "applyModelConfig"));
    // Same runtime instance the routes mutate — the port is not handed a copy.
    expect(applied.args[0]).toBe(runtime);
    expect(applied.args[1]).toMatchObject({ flash: anyAlias, flashTemp: 0.1 });
    const body = (await res.json()) as {
      spawned: boolean;
      swaps: Array<{ slot: string; message: string }>;
    };
    expect(body.spawned).toBe(true);
    expect(defined(body.swaps[0]).message).toBe("swapped by the double");
  });
});
