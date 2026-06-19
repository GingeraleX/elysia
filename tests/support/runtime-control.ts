/**
 * A `RuntimeControlPort` that does nothing, for suites that are not about the
 * runtime.
 *
 * Any test that mounts the control-plane routes needs a port, and most of them
 * care only about a request body or a status code. Passing the production
 * binding would let a stray payload spawn `start_agents.sh` on the machine
 * running the tests; this one answers "nothing happened" and records nothing.
 */
import type { RuntimeControlPort } from "../../src/presentation/routes/api/runtime-control-port";

export function inertRuntimeControl(): RuntimeControlPort {
  return {
    ingestionActive: () => false,
    probeSsh: async () => ({ reachable: null, error: null }),
    spawnStackRestart: () => ({ spawned: false, sshMode: false }),
    spawnSlotSwap: () => ({ spawned: false, sshMode: false }),
    applyModelConfig: async () => [],
  };
}
