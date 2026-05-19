/**
 * What the control plane needs from the inference runtime.
 *
 * The three `routes/api/*` modules used to import the supervisor's functions
 * directly, so a route that reports which GPU mode is running also owned the
 * decision of *how* to restart it. That is the dependency-inversion problem with
 * a practical edge: the only way to test "stack-mode refuses while ingestion is
 * running" was to `mock.module` the supervisor and hope the registration landed
 * before the route graph was evaluated.
 *
 * A port instead. Effects are behind it — spawning a process, probing SSH,
 * reading the ingestion lock, applying a model config — while pure decisions
 * (alias resolution, the stack planner) stay direct imports, because a pure
 * function is not a dependency to invert.
 *
 * The production binding is one object literal in this file, so "what the real
 * deployment wires" is readable in a single place rather than assembled from
 * five imports at three call sites.
 *
 * `ingestionActive` is a method, not a boolean: the flag in `slot-state.ts` is a
 * live `let` binding that the socket handler flips, so reading it once at wiring
 * time would freeze the lock at its boot value.
 */
import {
  probeSsh,
  spawnSlotSwap,
  spawnStackRestart,
  type SlotSwapArgs,
  type SshProbe,
  type SpawnOutcome,
} from "../../../infrastructure/inference/runtime/process-supervisor";
import {
  applyModelConfig,
  type ApplyModelConfigOptions,
  type SlotSwapResult,
} from "../../../infrastructure/inference/runtime/model-runtime";
import { ingestionActive } from "../../../infrastructure/inference/slot-state";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";

export interface RuntimeControlPort {
  /** Is the ingestion lock held? Called per request, never cached. */
  ingestionActive(): boolean;
  /** Fire-and-forget echo over SSH; reports unreachable rather than throwing. */
  probeSsh(sshAgentsCmd: string | undefined): Promise<SshProbe>;
  /** Launch `start_agents.sh` locally or over SSH, detached. */
  spawnStackRestart(mode: string, envOverrides: Record<string, string>): SpawnOutcome;
  /** Launch `swap_slot.sh` for one slot, detached. */
  spawnSlotSwap(args: SlotSwapArgs): SpawnOutcome;
  /** Resolve aliases and swap only the slots that changed. */
  applyModelConfig(runtime: RuntimeState, opts: ApplyModelConfigOptions): Promise<SlotSwapResult[]>;
}

/** The deployment's real wiring: the supervisor and the slot state. */
export function productionRuntimeControl(): RuntimeControlPort {
  return {
    ingestionActive: () => ingestionActive,
    probeSsh,
    spawnStackRestart,
    spawnSlotSwap,
    applyModelConfig,
  };
}
