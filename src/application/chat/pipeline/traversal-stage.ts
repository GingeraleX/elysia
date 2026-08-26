/**
 * traversal-stage.ts — the loop that walks the preset graph.
 *
 * A turn used to decide once and stop: the router picked a tool, the tool ran,
 * the answer streamed. This stage is the loop that replaced it. The router
 * decides at a node, the tool runs, and the walk continues at the node the
 * tool leads to — deciding again, this time with what the tool produced in
 * front of it — until a node offers nothing to run, or the hop budget runs
 * out.
 *
 * The stage owns the *path* and nothing else. It asks the router which tool to
 * take (through a port), asks a tool runner to run it (through a port), and
 * emits one edge per real hop. The router's own concerns — which model, which
 * prompt, how long it took — live in `node-decision.ts`; the tool's live in
 * `tool-stage.ts`. Neither of them knows the walk exists.
 *
 * What the walk guarantees:
 *
 *   - every hop is an edge in the graph: the path taken is a path of the
 *     authored preset, not a route around it;
 *   - the first edge of the turn resets the flow view, the rest do not;
 *   - a turn cannot run for ever: the hop budget ends it, and says so.
 */

import type { AgentDecision } from "../../agents/agent-service";
import type { EnvRecord } from "../../../domain/brain/environment-context";
import type { SystemMessageParts } from "../../../domain/brain/system-message";
import type { WebSearchResult } from "../../../infrastructure/web-search/searxng-service";
import {
  HOP_BUDGET,
  RETRY_BUDGET,
  answerPathAt,
  optionsAt,
  rootNodeId,
  type TraversalOption,
} from "../../../domain/graph/traversal";
import { CANONICAL_PRESET_ID, type PresetGraph } from "../../../domain/graph/preset-validation";
import type { ToolName } from "../../../domain/graph/tool-registry";
import { plog } from "../../../shared/pipeline-logger";
import type { RuleFired, ToolFailure } from "@enviria/contracts";
import type { RuleStage } from "./rule-stage";
import type { ToolRunResult } from "./tool-run";

/** What the router is asked at a decision point. */
export interface TraversalDecisionRequest {
  /** The node the walk is at. */
  nodeId: string;
  /** The tools that node offers. */
  options: readonly TraversalOption[];
  /**
   * What the tools have produced so far.
   *
   * Empty on the first decision, and the reason the second one is different
   * from the first: the router reads what the walk found before it chooses
   * what to look for next.
   */
  context: string;
  /** Which hop this decision is, counting from 1. */
  hop: number;
  /** The hop budget the turn runs under. */
  budget: number;
  /** The preset the turn runs under. */
  presetId: string;
  /**
   * The failure the walk is recovering from, when it is recovering from one.
   *
   * The router reads it before it chooses: a tool that failed is a fact about
   * this turn, and a router that does not know what went wrong picks the same
   * tool again for the same reason.
   */
  failure?: ToolFailure;
}

/** What the router answered. */
export interface TraversalDecision {
  /** The tool the router chose, and why. */
  decision: AgentDecision;
  /** The reasoning, already resolved for the reader. */
  reasoning: string;
}

/** The router, as the walk sees it. */
export type TraversalDecider = (request: TraversalDecisionRequest) => Promise<TraversalDecision>;

/** What the walk tells the escalation about the route that just ran. */
export interface EscalationRequest {
  /** The tool that ran. */
  tool: ToolName;
  /** The records it brought back. */
  records: number;
}

/** The second route: where the turn goes next, and why. */
export interface Escalation {
  /** The tool to run. */
  tool: ToolName;
  /** Why the turn branches, in the reader's language. */
  reasoning: string;
}

/**
 * The turn's second route.
 *
 * A route that found nothing is not always the end of the question: a question
 * about the outside world is simply not in the tenant's documents, and the
 * turn can go and look. The port is asked after every tool that ran and
 * answers with the tool to run next — or with nothing, which leaves the walk
 * where it stands.
 */
export type EscalationStage = (request: EscalationRequest) => Escalation | undefined;

export interface TraversalStageInput {
  /** The graph the walk follows. */
  graph: PresetGraph;
  /** The node the walk starts at. The graph's own root by default. */
  rootId?: string;
  /** The preset the turn runs under — recorded on every hop. */
  presetId?: string;
  /** The tools this turn may run: the deployment's, minus the user's opt-outs. */
  availableTools: readonly ToolName[];
  /** The router: it chooses among the tools a node offers. */
  decide: TraversalDecider;
  /**
   * The rules: a rule that holds decides the hop on its own.
   *
   * Optional, and consulted *before* the router: a rule is a deterministic
   * branch, so the model is not asked about a decision the graph has already
   * made. A turn with no rules asks the router at every decision point, which
   * is what the walk did before rules existed.
   */
  rules?: RuleStage;
  /**
   * The turn's second route: the tool to run when the route that just ran
   * found nothing.
   *
   * Optional, and consulted after every tool: a route that came back empty
   * is not always the end of the question. The walk runs the tool the port
   * names only where the graph offers it, so the branch is a path of the
   * authored preset like every other hop.
   */
  escalate?: EscalationStage;
  /**
   * The tool runner: it runs the tool the router chose — or the tool a rule
   * decided, with the inputs that rule gave it. The third argument marks one
   * branch of a parallel fan-out.
   */
  runTool: (
    decision: AgentDecision,
    inputs?: Record<string, unknown>,
    fanout?: boolean,
  ) => Promise<ToolRunResult>;
  /** Emit one hop. */
  sendEdge: (from: string, to: string, reasoning: string, resetTree: boolean) => void;
  /** Emit a system trace line for the reasoning panel. */
  sendThinking: (text: string, tool: string) => void;
  /** How many tools the turn may run. */
  budget?: number;
  /**
   * How many times the turn may retry after a tool failed.
   *
   * The walk's own budget by default: a turn that says nothing about its own
   * bound gets the bound the runtime states.
   */
  retryBudget?: number;
  /**
   * The turn's cancellation signal, checked between hops.
   *
   * The walk's own calls cannot all be aborted — a Weaviate read and an
   * in-process embedding run to completion — so the boundary is where a stop
   * lands: the hop finishes, and the walk does not start another.
   */
  signal?: AbortSignal;
  /**
   * A parallel fan-out the turn opens with, when a rule decided one.
   *
   * An ambiguous listing question gathers from several sources at once — the
   * documents and the ERP — instead of choosing one. The tools are run in
   * parallel from the root, their records merged, and each branch's own
   * rendering joined into one verbatim answer, separated by origin. The
   * reasoning is already resolved for the reader, since the walk holds no
   * locale. When fewer than two of the named tools are offered, the walk falls
   * through to its ordinary sequential path.
   */
  fanout?: { tools: readonly ToolName[]; reasoning: string };
}

export interface TraversalStageResult {
  /** False when the turn must stop: a tool could not run. */
  completed: boolean;
  /** The decision the turn ended on. */
  decision: AgentDecision;
  /** The reasoning of the last decision, resolved for the reader. */
  reasoning: string;
  /** The node the turn answered on. */
  answeredNodeId: string | null;
  /** The text the last tool produced. */
  toolMessage: string;
  /** The prompt the tools contributed, one entry per tool. */
  systemParts: SystemMessageParts[];
  /** The records the tools retrieved. */
  envRecords: EnvRecord[];
  /** The pages the tools read. */
  webResults: WebSearchResult[];
  /** Why the web search failed, when it did. */
  webSearchError: string;
  /**
   * An answer a tool wrote itself, to stream verbatim instead of asking the
   * model. The last tool that produced one wins, as with toolMessage; a
   * fan-out joins its branches' answers in branch order. Absent when the
   * model writes the answer from the records the walk gathered.
   */
  deterministicAnswer?: string;
  /** How many tools the turn ran. */
  hops: number;
  /** True when the hop budget ended the turn. */
  budgetHit: boolean;
  /**
   * The rule that decided a hop, when one did.
   *
   * The first one: the trace says *that* a rule fired, and the reader learns
   * which branch it took from the flow view.
   */
  ruleFired?: RuleFired;
  /**
   * The tools that failed during the walk.
   *
   * Empty on a turn where nothing failed: a failure is an event of the turn,
   * and a turn with none says nothing about one.
   */
  failures: ToolFailure[];
  /**
   * True when the turn ran a parallel fan-out: several sources at once, each
   * rendering its own records.
   *
   * Absent on an ordinary walk. The answer stage reads it to know that the
   * answer is made of several sources and that a lead-in over them is worth
   * writing.
   */
  fanout?: true;
}

/**
 * The decision a walk ends on when it ran no tool at all.
 *
 * A graph whose only tools this deployment cannot run leaves the turn with
 * nothing to do. It still answers — in prose, with no context — so the
 * decision the turn ended on says that.
 */
const ANSWER_ONLY: AgentDecision = {
  tool: "text_response",
  reasoning: "",
  fallback: false,
};

/**
 * Walk the graph until the turn has nothing left to run.
 *
 * The loop has four exits: a node that offers no tool (the turn answers
 * there), the hop budget (the turn answers with what it has, and says the
 * budget is why), a tool that could not run (the turn ends), and a cancelled
 * turn (the walk stops between hops, with what it found).
 */
export async function runTraversal(input: TraversalStageInput): Promise<TraversalStageResult> {
  const {
    graph,
    rootId,
    presetId: requestedPresetId,
    availableTools,
    decide,
    rules,
    escalate,
    runTool,
    sendEdge,
    sendThinking,
    budget = HOP_BUDGET,
    retryBudget = RETRY_BUDGET,
    signal,
    fanout,
  } = input;

  // The walk starts at the graph's own root unless it is told otherwise, and
  // runs under the canonical preset unless it is told otherwise.
  const start = rootId ?? rootNodeId(graph);
  const preset = requestedPresetId ?? CANONICAL_PRESET_ID;
  if (!start) {
    // A graph without a root cannot be walked: the turn answers with nothing.
    return {
      completed: true,
      decision: ANSWER_ONLY,
      reasoning: "",
      answeredNodeId: null,
      toolMessage: "",
      systemParts: [],
      envRecords: [],
      webResults: [],
      webSearchError: "",
      hops: 0,
      budgetHit: false,
      failures: [],
    };
  }

  let current: string = start;
  let hops = 0;
  let budgetHit = false;
  let firstEdge = true;
  let decision: AgentDecision | null = null;
  let reasoning = "";
  let toolMessage = "";
  let answeredNodeId: string | null = null;
  const systemParts: SystemMessageParts[] = [];
  const envRecords: EnvRecord[] = [];
  const webResults: WebSearchResult[] = [];
  const produced: string[] = [];
  const ranTools: ToolName[] = [];
  let webSearchError = "";
  /** The answer a tool wrote itself, when one did: streamed instead of a model call. */
  let deterministicAnswer: string | undefined;
  let ruleFired: RuleFired | undefined;
  /** The tools that failed, in the order they failed. */
  const failures: ToolFailure[] = [];
  /** The failure the walk is recovering from, when it is recovering from one. */
  let recovering: ToolFailure | undefined;
  /** How many times the walk has retried after a failure. */
  let retries = 0;

  /**
   * Emit the edges of one path.
   *
   * Only the first edge of the whole turn resets the flow view: it starts the
   * traversal. Every edge after it is another step of the same walk.
   */
  const emitPath = (from: string, path: readonly string[], why: string): void => {
    let node = from;
    for (const to of path) {
      sendEdge(node, to, why, firstEdge);
      firstEdge = false;
      node = to;
    }
  };

  // A fan-out opens the turn by running several sources at once. The branches
  // are the named tools the root actually offers and this deployment can run;
  // with fewer than two there is nothing to merge, so the ordinary walk takes
  // over (the routing gate has already decided a single-source listing).
  const rootOptions = optionsAt(graph, start).filter((option) =>
    availableTools.includes(option.tool),
  );
  const branches = fanout
    ? fanout.tools
        .map((tool) => rootOptions.find((option) => option.tool === tool))
        .filter((option): option is TraversalOption => option !== undefined)
    : [];

  if (fanout && branches.length >= 2) {
    reasoning = fanout.reasoning;
    sendThinking(reasoning, "decision");
    // Every branch is a path of the graph: root → tool → its answer leaf. The
    // first edge of the turn resets the flow view, the rest extend it.
    for (const branch of branches) {
      emitPath(start, branch.path, reasoning);
      emitPath(branch.tool, answerPathAt(graph, branch.tool), reasoning);
    }

    const runs = await Promise.all(
      branches.map((branch) =>
        runTool({ tool: branch.tool, reasoning: "", fallback: false }, undefined, true),
      ),
    );

    const answers: string[] = [];
    let succeeded = 0;
    let hardStop = false;
    runs.forEach((run, index) => {
      const branch = branches[index];
      if (!branch) return;
      if (!run.completed) {
        // A branch that ran and failed is isolated: the other branches still
        // answer. A branch that could not run at all ends the turn.
        if (run.failure) failures.push({ ...run.failure });
        else hardStop = true;
        return;
      }
      succeeded += 1;
      if (decision === null) {
        decision = { tool: branch.tool, reasoning, fallback: false };
        const leaf = answerPathAt(graph, branch.tool);
        answeredNodeId = leaf[leaf.length - 1] ?? branch.tool;
      }
      toolMessage = run.toolMessage;
      systemParts.push(run.systemParts);
      envRecords.push(...run.envRecords);
      webResults.push(...run.webResults);
      if (run.webSearchError) webSearchError = run.webSearchError;
      if (run.deterministicAnswer !== undefined) answers.push(run.deterministicAnswer);
    });

    // A failure the turn got past — because another branch answered — is
    // recovered; one where every branch failed is not.
    for (const failure of failures) failure.recovered = succeeded > 0;
    hops = branches.length;

    if (hardStop) {
      return {
        completed: false,
        decision: decision ?? ANSWER_ONLY,
        reasoning,
        answeredNodeId: null,
        toolMessage,
        systemParts,
        envRecords,
        webResults,
        webSearchError,
        hops,
        budgetHit,
        failures,
        fanout: true,
      };
    }

    return {
      completed: true,
      decision: decision ?? ANSWER_ONLY,
      reasoning,
      answeredNodeId,
      toolMessage,
      systemParts,
      envRecords,
      webResults,
      webSearchError,
      // Each branch renders its own records; the joined answer streams
      // verbatim, so every source appears once, labeled by its origin.
      ...(answers.length > 0 ? { deterministicAnswer: answers.join("\n\n") } : {}),
      hops,
      budgetHit,
      failures,
      fanout: true,
    };
  }

  while (true) {
    // A cancelled turn does not start another hop. What the walk already found
    // is returned with it, and the caller decides what the reader is told.
    if (signal?.aborted) break;

    // A tool this deployment cannot run is not offered: the walk would only
    // step into a node whose tool has nothing to work with.
    const offered = optionsAt(graph, current).filter((option) =>
      availableTools.includes(option.tool),
    );

    if (offered.length === 0) {
      // The node offers nothing to run: the turn answers here.
      const path = answerPathAt(graph, current);
      emitPath(current, path, toolMessage || reasoning);
      const leaf = path[path.length - 1];
      answeredNodeId = leaf ?? current;
      break;
    }

    if (hops >= budget) {
      budgetHit = true;
      plog("TRAVERSAL_BUDGET_HIT", { budget, hops, node: current, preset });
      break;
    }

    // A rule decides before the router is asked. When one holds, the walk takes
    // its node and the model is never consulted for this decision.
    //
    // A walk that is recovering from a failure does not ask the rules: a rule
    // that held once would hold again, and the tool that failed would fail
    // again. The router is asked instead, with the failure in front of it.
    const met = recovering ? undefined : rules?.({ graph, options: offered, ranTools });

    let effective: AgentDecision;
    let hopPath: readonly string[];

    if (met) {
      // The graph is the map, here as everywhere: a rule that names a tool
      // this node does not offer is not a path in the graph, so the walk takes
      // one it does.
      const option = offered.find((candidate) => candidate.tool === met.tool);
      if (!option) break;
      effective = { tool: met.tool, reasoning: met.reasoning, fallback: false };
      hopPath = option.path;
      reasoning = met.reasoning;
      ruleFired = ruleFired ?? { tool: met.tool };
    } else {
      const answer = await decide({
        nodeId: current,
        options: offered,
        context: produced.join("\n"),
        hop: hops + 1,
        budget,
        presetId: preset,
        // The failure the walk is recovering from: the router chooses with it
        // in front of it, not behind it.
        ...(recovering ? { failure: recovering } : {}),
      });

      // The graph is the map: a decision that names a tool this node does not
      // offer is not a path in the graph, so the walk takes one it does.
      const chosen = offered.find((option) => option.tool === answer.decision.tool) ?? offered[0];
      if (!chosen) break;
      effective = { ...answer.decision, tool: chosen.tool };
      hopPath = chosen.path;
      reasoning = answer.reasoning;
    }

    // A stop that landed while the router was deciding. The decision call is
    // aborted, so this is reached as soon as it returns — and the tool it chose
    // is not run, because the reader has withdrawn the question.
    if (signal?.aborted) break;

    decision = effective;

    sendThinking(reasoning, "decision");
    emitPath(current, hopPath, reasoning);

    const run = await runTool(effective, met?.inputs);
    if (!run.completed) {
      if (run.failure) {
        // The tool ran and failed. The turn does not end: the failure is put
        // in front of the router, which may take another road, and the walk
        // stays where it is so that road starts from the same decision.
        failures.push({ ...run.failure });
        hops += 1;
        recovering = run.failure;
        if (retries >= retryBudget) {
          // The retry budget is spent. A tool that fails for the same reason
          // every time must not be tried for ever: the turn answers with what
          // it has, and says what failed.
          plog("TRAVERSAL_RETRY_BUDGET_HIT", { retries, node: current, preset });
          break;
        }
        retries += 1;
        continue;
      }
      // The tool could not run at all: the turn ends, and the client has
      // already been told why.
      return {
        completed: false,
        decision: effective,
        reasoning,
        answeredNodeId: null,
        toolMessage,
        systemParts,
        envRecords,
        webResults,
        webSearchError,
        hops,
        budgetHit,
        ...(ruleFired ? { ruleFired } : {}),
        failures,
      };
    }

    hops += 1;
    ranTools.push(effective.tool);
    toolMessage = run.toolMessage;
    systemParts.push(run.systemParts);
    envRecords.push(...run.envRecords);
    webResults.push(...run.webResults);
    if (run.webSearchError) webSearchError = run.webSearchError;
    if (run.deterministicAnswer !== undefined) deterministicAnswer = run.deterministicAnswer;
    produced.push(`${effective.tool}: ${run.toolMessage}`);
    current = effective.tool;

    // ── The second route ─────────────────────────────────────────────────
    // A route that found nothing is not always the end of the question: a
    // question about the outside world is simply not in the tenant's
    // documents, and the turn can go and look. The escalation says where;
    // the walk runs it only where the graph offers the tool, so the branch
    // stays a path of the authored preset.
    const branch = escalate?.({ tool: effective.tool, records: run.envRecords.length });
    const branchOption = branch
      ? rootOptions.find((option) => option.tool === branch.tool)
      : undefined;
    if (
      branch &&
      branchOption &&
      !ranTools.includes(branch.tool) &&
      hops < budget &&
      !signal?.aborted
    ) {
      sendThinking(branch.reasoning, "decision");
      // The branch starts where the walk started: that is the node that
      // offers the second tool.
      emitPath(start, branchOption.path, branch.reasoning);
      const second = await runTool({
        tool: branch.tool,
        reasoning: branch.reasoning,
        fallback: false,
      });
      if (second.completed) {
        hops += 1;
        ranTools.push(branch.tool);
        toolMessage = second.toolMessage;
        systemParts.push(second.systemParts);
        envRecords.push(...second.envRecords);
        webResults.push(...second.webResults);
        if (second.webSearchError) webSearchError = second.webSearchError;
        if (second.deterministicAnswer !== undefined) {
          deterministicAnswer = second.deterministicAnswer;
        }
        produced.push(`${branch.tool}: ${second.toolMessage}`);
        current = branch.tool;
        decision = { tool: branch.tool, reasoning: branch.reasoning, fallback: false };
        reasoning = branch.reasoning;
      } else if (second.failure) {
        // The second route failed: the turn keeps what the first one found
        // and says what broke.
        failures.push({ ...second.failure });
      }
    }

    // The walk went on to work, so the failures it was recovering from are
    // recovered: the reader can tell a failure the turn got past from one that
    // ended it.
    for (const failure of failures) failure.recovered = true;
    recovering = undefined;
  }

  return {
    completed: true,
    // A walk that ran no tool at all still answers: in prose, with no context.
    decision: decision ?? ANSWER_ONLY,
    reasoning,
    answeredNodeId,
    toolMessage,
    systemParts,
    envRecords,
    webResults,
    webSearchError,
    ...(deterministicAnswer !== undefined ? { deterministicAnswer } : {}),
    hops,
    budgetHit,
    ...(ruleFired ? { ruleFired } : {}),
    failures,
  };
}
