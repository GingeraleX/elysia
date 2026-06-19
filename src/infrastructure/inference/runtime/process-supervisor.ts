/**
 * Process supervision for the inference machines.
 *
 * The HTTP layer used to call `spawn` directly in six places — restarting the
 * GPU stack, hot-swapping a slot, writing env.local over SSH, and probing SSH
 * from the health endpoint. That put process control inside route handlers:
 * a route could fork anything, and none of it could be exercised without a
 * request.
 *
 * Everything that starts a process, talks to the router's control API or writes
 * the agents' env file lives here. Routes ask for an outcome — "restart the
 * stack in big_brain mode" — and get a result they can render.
 *
 * Three transports are supported, in the precedence the deployment expects:
 *
 *   1. AGENTS_ROUTER_CONTROL_URL — an HTTP control plane on the inference host
 *      (the Docker topology, where the backend cannot SSH anywhere);
 *   2. SSH_AGENTS_CMD / SSH_SWAP_CMD — a remote GPU machine;
 *   3. AGENTS_SCRIPT / SWAP_SCRIPT — a local script.
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { logInfo } from "../../../shared/pipeline-logger";
import { resolveEnvLocalPath } from "./runtime-state";

/** Where the control plane lives, from the environment, normalised. */
export interface StackControlConfig {
  agentsScript?: string;
  sshAgentsCmd?: string;
  swapScript?: string;
  sshSwapCmd?: string;
  routerControlUrl?: string;
}

/** A configured `<ssh> <host> [args…]` command, split with both halves checked. */
export interface SshCommand {
  bin: string;
  host: string;
  rest: string[];
}

/**
 * Split an SSH command from the environment, refusing a command that names no host.
 *
 * Indexing the split array yields `string | undefined` once `noUncheckedIndexedAccess`
 * is on — and `spawn(undefined, …)` used to be the fallback, which is a TypeError at
 * runtime rather than a configuration error at start.
 */
export function splitSshCommand(command: string, variable: string): SshCommand {
  const [bin, host, ...rest] = command.trim().split(/\s+/);
  if (!bin || !host) {
    throw new Error(`${variable} must be "<ssh> <host> [args…]" — got "${command}"`);
  }
  return { bin, host, rest };
}

export function stackControlConfig(): StackControlConfig {
  return {
    agentsScript: process.env.AGENTS_SCRIPT,
    sshAgentsCmd: process.env.SSH_AGENTS_CMD,
    swapScript: process.env.SWAP_SCRIPT,
    sshSwapCmd: process.env.SSH_SWAP_CMD,
    routerControlUrl: process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, ""),
  };
}

/** What happened when a process was asked to start. */
export interface SpawnOutcome {
  spawned: boolean;
  sshMode: boolean;
  pid?: number;
}

// ── Router control plane ───────────────────────────────────────────────────

/**
 * POST to the router's control API.
 *
 * Returns the parsed body when the control plane answered, `null` when it was
 * not configured or did not answer — the caller then falls through to SSH or a
 * local script, which is what makes the same route work in both topologies.
 */
export async function callRouterControl(
  url: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return (await res.json()) as Record<string, unknown>;
    console.error(`⚠️  Router control API returned ${res.status} for ${path} — falling through`);
  } catch (e) {
    console.error(`⚠️  Router control API unreachable for ${path} — falling through:`, String(e));
  }
  return null;
}

// ── Stack restart ──────────────────────────────────────────────────────────

/**
 * Start `start_agents.sh` in the requested mode.
 *
 * Detached and unref'd: the caller returns immediately and the UI polls
 * `/api/custom/model-status` for readiness, because a 90-second load must not
 * hold an HTTP connection open.
 *
 * Overrides are passed as inline `KEY=value` assignments on the remote command
 * for SSH — SSH joins its arguments into one shell command, so there is no way
 * to hand it a process environment.
 */
export function spawnStackRestart(
  mode: string,
  envOverrides: Record<string, string>,
): SpawnOutcome {
  const { agentsScript, sshAgentsCmd } = stackControlConfig();
  const spawnEnv = { ...process.env, ...envOverrides };

  let child: ChildProcess;
  if (sshAgentsCmd) {
    const {
      bin: sshBin,
      host: sshHost,
      rest: remoteScriptArgs,
    } = splitSshCommand(sshAgentsCmd, "SSH_AGENTS_CMD");

    // Values are GGUF filenames — alphanumeric plus [._-] — so they need no quoting.
    const envStr = Object.entries(envOverrides)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    const remoteScript = remoteScriptArgs.join(" ");
    const remoteCmd = envStr ? `${envStr} ${remoteScript} ${mode}` : `${remoteScript} ${mode}`;

    // A single string as the last argument makes SSH run it verbatim in a
    // remote shell, which is how the env assignments reach the script.
    child = spawn(sshBin, [sshHost, remoteCmd], { detached: true, stdio: "ignore" });
    logInfo(`🔄 Stack restart via SSH: ${sshBin} ${sshHost} "${remoteCmd}"  pid=${child.pid}`);
  } else if (agentsScript) {
    child = spawn("bash", [agentsScript, mode], {
      detached: true,
      stdio: "ignore",
      env: spawnEnv,
    });
    logInfo(`🔄 Stack restart spawned: ${agentsScript} ${mode}  pid=${child.pid}`);
  } else {
    throw new Error("No AGENTS_SCRIPT / SSH_AGENTS_CMD / AGENTS_ROUTER_CONTROL_URL configured");
  }

  // Catch async spawn errors (ENOENT, EACCES) — the response has already been
  // sent, so this is for ops rather than for the caller.
  child.on("error", (err: Error) => {
    console.error(`❌ Stack restart spawn error (pid=${child.pid}):`, err.message);
  });
  child.unref();

  return { spawned: true, sshMode: Boolean(sshAgentsCmd), pid: child.pid };
}

// ── Slot swap ──────────────────────────────────────────────────────────────

/** Arguments `swap_slot.sh` expects, in order. */
export interface SlotSwapArgs {
  port: number;
  gguf: string;
  mmproj: string;
  aliases: string;
  ctx: number;
  batch: number;
  extraFlags: string;
}

/** Hot-swap the GGUF loaded on one slot. */
export function spawnSlotSwap(args: SlotSwapArgs): SpawnOutcome {
  const { swapScript, sshSwapCmd } = stackControlConfig();
  const argv = [
    String(args.port),
    args.gguf,
    args.mmproj,
    args.aliases,
    String(args.ctx),
    String(args.batch),
    args.extraFlags,
  ];

  let child: ChildProcess;
  if (sshSwapCmd) {
    const { bin: sshCmd, rest: sshArgs } = splitSshCommand(sshSwapCmd, "SSH_SWAP_CMD");
    child = spawn(sshCmd, [...sshArgs, ...argv], { detached: true, stdio: "ignore" });
  } else if (swapScript) {
    child = spawn("bash", [swapScript, ...argv], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
  } else {
    throw new Error("No SWAP_SCRIPT / SSH_SWAP_CMD configured");
  }
  child.unref();

  return { spawned: true, sshMode: Boolean(sshSwapCmd), pid: child.pid };
}

// ── SSH probe ──────────────────────────────────────────────────────────────

/** Result of the connectivity test `/api/custom/agent-health` reports. */
export interface SshProbe {
  /** `null` when no SSH command is configured — not the same as "down". */
  reachable: boolean | null;
  error: string | null;
}

/** Run `echo ok` over the configured SSH command, with a hard timeout. */
export async function probeSsh(sshAgentsCmd: string | undefined): Promise<SshProbe> {
  if (!sshAgentsCmd) return { reachable: null, error: null };

  let bin: string;
  let host: string;
  try {
    ({ bin, host } = splitSshCommand(sshAgentsCmd, "SSH_AGENTS_CMD"));
  } catch (error) {
    // A malformed command is a configuration fault, not a lost connection: report
    // it as unreachable-but-explained rather than throwing out of a health probe.
    return { reachable: false, error: (error as Error).message };
  }

  return await new Promise<SshProbe>((resolve) => {
    let settled = false;
    const settle = (probe: SshProbe) => {
      if (settled) return;
      settled = true;
      resolve(probe);
    };

    const child = spawn(bin, ["-o", "ConnectTimeout=3", "-o", "BatchMode=yes", host, "echo ok"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: string[] = [];

    const timer = setTimeout(() => {
      child.kill();
      settle({
        reachable: false,
        error: "SSH test timed out after 3 s — check c01-ts in ~/.ssh/config",
      });
    }, 3000);

    child.stdout?.on("data", (d: Buffer) => out.push(d.toString()));
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      settle(
        code === 0 && out.join("").includes("ok")
          ? { reachable: true, error: null }
          : { reachable: false, error: `SSH test exited with code ${code}` },
      );
    });
    child.on("error", (err: Error) => {
      clearTimeout(timer);
      settle({ reachable: false, error: `SSH spawn error: ${err.message}` });
    });
  });
}

// ── env.local ──────────────────────────────────────────────────────────────

/** Upsert `KEY=VALUE` in a local file. Creates the file if absent. */
function upsertEnvVarLocal(filePath: string, key: string, value: string): void {
  let content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*`, "m");
  if (re.test(content)) {
    content = content.replace(re, line);
  } else {
    content = content.endsWith("\n") ? `${content}${line}\n` : `${content}\n${line}\n`;
  }
  writeFileSync(filePath, content, "utf8");
}

/**
 * Persist model variables to the agents' env.local.
 *
 * Local (`AGENTS_SCRIPT` / `AGENTS_ENV_FILE`) writes through fs. SSH
 * (`SSH_AGENTS_CMD`) derives the remote path from the script path and writes
 * with one compound `grep && sed || echo` per variable — no temp files, and
 * GGUF filenames are safe for the `|` delimiter.
 */
export async function writeEnvLocal(vars: Record<string, string>): Promise<void> {
  if (Object.keys(vars).length === 0) return;

  const { sshAgentsCmd } = stackControlConfig();
  const localEnvFile = resolveEnvLocalPath();

  if (localEnvFile && !sshAgentsCmd) {
    for (const [k, v] of Object.entries(vars)) upsertEnvVarLocal(localEnvFile, k, v);
    return;
  }

  if (sshAgentsCmd) {
    const { bin: sshBin, host: sshHost, rest } = splitSshCommand(sshAgentsCmd, "SSH_AGENTS_CMD");
    const remotePath = rest[0] ?? "";
    const remoteDir = remotePath.replace(/\/[^/]+$/, "");
    const remoteFile = `${remoteDir}/env.local`;

    const cmds = Object.entries(vars)
      .map(
        ([k, v]) =>
          `grep -q "^${k}=" "${remoteFile}" 2>/dev/null ` +
          `&& sed -i "s|^${k}=.*|${k}=${v}|" "${remoteFile}" ` +
          `|| echo "${k}=${v}" >> "${remoteFile}"`,
      )
      .join(" && ");

    await new Promise<void>((resolve, reject) => {
      const child = spawn(sshBin, [sshHost, cmds], { stdio: "ignore" });
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`writeEnvLocal SSH exit ${code}`)),
      );
      child.on("error", reject);
    });
    return;
  }

  console.warn(
    "⚠️  writeEnvLocal: no AGENTS_ENV_FILE / AGENTS_SCRIPT / SSH_AGENTS_CMD configured — env.local not updated",
  );
}
