/**
 * The record of an `evorca optimize` run, `optimization.json`, the contract
 * between the driver and a method, and the pure rules over the record: which
 * results an evaluation can reuse, how much of each budget is left, which
 * candidate is best, and what each phase spent.
 *
 * A candidate is a skill library of an agent that keeps skills, such as
 * `skills`. The driver evaluates it with `evorca evaluate`, frozen, on tasks
 * of the benchmark's split, and a method proposes the next candidates from
 * what the evaluations show. The
 * record keeps every candidate, evaluation, and proposal, so a stopped run
 * resumes without paying for a result it already has.
 *
 * @module
 */
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { AgentName, Outcome } from "./agents.js";
import type { SplitPart, Task } from "./benchmarks.js";
import {
  addUsage,
  noUsage,
  type Effort,
  type ModelId,
  type ModelUsage,
  type Prices,
} from "./models.js";
import type { GitState } from "./runs.js";

/** A task of a scenario, by its row. */
export type Item = { readonly scenario: string; readonly row: number };

/** A skill library: the text of each file, by its path in the library. */
export type Files = Readonly<Record<string, string>>;

/**
 * A library that a method started from or proposed. `id` is its place in the
 * record's candidates, the seed being 0. `hash` names its files, and `library`
 * is the run ID of the folder that holds them for `--skills-from`. `proposal`
 * is the proposal that wrote it, or null for the seed.
 */
export type Candidate = {
  readonly id: number;
  readonly hash: string;
  readonly library: string;
  readonly parents: readonly number[];
  readonly proposal: number | null;
  readonly files: Files;
};

/**
 * What one task of an evaluation came to: its outcome, the benchmark's value
 * of each metric, what it cost, and the evaluation run that holds its files.
 */
export type ItemResult = Item & {
  readonly outcome: Outcome;
  readonly metrics: Readonly<Record<string, number>>;
  readonly costUsd: number;
  readonly runId: string;
};

/**
 * One `evorca evaluate` run of a candidate, frozen. A `search` evaluation runs
 * train or validation tasks for the method, and a `test` evaluation runs the
 * test tasks once, as repeat `repeat`. `runId` is null until the run has a
 * folder, and `usage` null until a session of the run ends. `results` stays
 * null until every task of the run has an outcome that the budget did not
 * cause, so a resume finishes the run. `reusedFrom` names the optimization
 * that ran and paid for an evaluation that `--seed-from` reused, and is null
 * for an evaluation of this one. A reused evaluation costs neither money nor
 * metric calls.
 */
export type EvaluationRecord = {
  readonly candidate: number;
  readonly purpose: "search" | "test";
  readonly repeat: number | null;
  readonly items: readonly Item[];
  readonly runId: string | null;
  readonly results: readonly ItemResult[] | null;
  readonly usage: ModelUsage | null;
  readonly reusedFrom: string | null;
};

/**
 * One time that a method called the model to propose a candidate: the
 * candidates it built on as `parents`, what the model answered in `text`,
 * the library it proposed in `files`, the `problems` that kept that library
 * from being evaluated, and what its requests cost. `promptSha256` names the prompt of a proposal that one
 * request makes, so a resume can reuse its answer. `log` is the proposal's
 * folder in the optimization's folder. A proposal is `running` until it
 * `ended`, and one that a stopped session left running, or that failed, is
 * `abandoned`: it counts what it spent, and the method proposes again.
 */
export type ProposalRecord = {
  readonly status: "running" | "ended" | "abandoned";
  readonly parents: readonly number[];
  readonly problems: readonly string[];
  readonly text: string;
  readonly files: Files | null;
  readonly promptSha256: string | null;
  readonly log: string;
  readonly usage: ModelUsage;
};

/** The budgets of an optimization, which a resume may raise. */
export type Budgets = {
  readonly usd: number;
  readonly testUsd: number;
  readonly metricCalls: number;
};

/**
 * Where an optimization is. While `optimizing`, the method proposes and the
 * driver evaluates on train and validation tasks. While `testing`, the driver
 * evaluates the seed and the best candidate on the test tasks, and `done` ends
 * the run.
 */
export type Phase = "optimizing" | "testing" | "done";

/**
 * Why the optimizing phase ended: the method finished, or the budget in US
 * dollars or in metric calls refused a step.
 */
export type StopReason = "method" | "usd" | "metric-calls";

/** The parts of an optimization's cost. */
export const usagePhases = ["search", "proposals", "test"] as const;

/** A part of an optimization's cost: evaluations for the method, its proposals, or the test. */
export type UsagePhase = (typeof usagePhases)[number];

/** A phase's usage and the share of its input tokens that came from the prompt cache. */
export type PhaseUsage = ModelUsage & { readonly cacheReadShare: number };

/**
 * `optimization.json`. `split` gives the rows of each part of each scenario.
 * `agent` is the agent and its image, `model` the settings of every model call.
 * `events` is the method's own log, such as which children it accepted.
 * `best` is the candidate that the test phase evaluates with the seed, and
 * `usage` what each phase has spent so far.
 */
export type OptimizationRecord = {
  readonly id: string;
  readonly method: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly benchmark: string;
  readonly scenarios: readonly string[];
  readonly metric: string;
  readonly split: Readonly<Record<string, Readonly<Record<SplitPart, readonly number[]>>>>;
  readonly agent: { readonly name: AgentName; readonly image: string; readonly imageId: string };
  readonly model: {
    readonly id: ModelId;
    readonly effort: Effort;
    readonly taskBudgetUsd: number;
    readonly upstreamUrl: string;
    readonly prices: Prices;
  };
  readonly priceTable: string;
  readonly jobs: number;
  readonly testRepeats: number;
  readonly budgets: Budgets;
  readonly seed: number;
  readonly git: GitState;
  readonly startedAt: string;
  readonly resumes: readonly {
    readonly startedAt: string;
    readonly git: GitState;
    readonly budgets: Budgets;
  }[];
  readonly phase: Phase;
  readonly stop: StopReason | null;
  readonly candidates: readonly Candidate[];
  readonly evaluations: readonly EvaluationRecord[];
  readonly proposals: readonly ProposalRecord[];
  readonly events: readonly Readonly<Record<string, unknown>>[];
  readonly best: number | null;
  readonly usage: Readonly<Record<UsagePhase, PhaseUsage>>;
  readonly endedAt: string | null;
};

/**
 * Thrown by a step that a budget refuses. The method lets it end its loop, and
 * the driver records `reason` as the reason the optimizing phase stopped.
 */
export class BudgetSpent extends Error {
  constructor(readonly reason: Exclude<StopReason, "method">) {
    super(reason === "usd" ? "The budget in US dollars is spent." : "The metric calls are spent.");
  }
}

/**
 * What a method can read and do. The method sees the train and validation
 * tasks only: the test tasks, their results, and their feedback never reach
 * it. Each step that costs money goes through `evaluate` or `propose`, which
 * record it, reuse what is on disk, and throw {@link BudgetSpent} when a budget
 * refuses the step.
 */
export type MethodContext = {
  readonly train: readonly Item[];
  readonly validation: readonly Item[];
  /** The metric of a task that the method maximizes, a key of each result's `metrics`. */
  readonly metric: string;
  /** A folder of the method's own, in the optimization's folder, which a resume keeps. */
  readonly dir: string;
  /** The folder of caches that outlive an optimization, such as a Python environment. */
  readonly cacheDir: string;
  readonly signal: AbortSignal;
  /** The record as it is now, without the evaluations on test tasks. */
  record(): OptimizationRecord;
  /** The task on `item`, as the agent reads it. */
  task(item: Item): Task;
  /**
   * The benchmark's feedback on a train task, such as OpenRCA's scoring points.
   *
   * @throws Error for a task that is not a train task.
   */
  feedback(item: Item): Promise<unknown>;
  /** The folder of the task of `result` in its evaluation run. */
  taskDir(result: ItemResult): string;
  /** What is left of the budget in US dollars and of the metric calls. */
  remaining(): { readonly usd: number; readonly metricCalls: number };
  /**
   * Adds the library `files` as a candidate, or returns the candidate that
   * already has them. A new candidate becomes the child of `proposal`.
   */
  addCandidate(
    files: Files,
    parents: readonly number[],
    proposal: number | null,
  ): Promise<Candidate>;
  /**
   * Returns the results of `candidate` on `items`, in their order. It runs only
   * the items without a result on disk, all in one evaluation.
   *
   * @throws BudgetSpent if the items left to run need more metric calls than
   *   are left, or the budget in US dollars is spent.
   */
  evaluate(candidate: Candidate, items: readonly Item[]): Promise<readonly ItemResult[]>;
  /**
   * Runs `work`, one proposal, with a model client of its own, and records the
   * proposal with what it cost. The client's requests count toward the budget
   * in US dollars, and the proposal may spend `capUsd` of it. A request past
   * either gets the proxy's `evorca_budget_exhausted` error, which `work` may
   * catch to end the proposal with what it has.
   *
   * @throws BudgetSpent if the budget in US dollars is spent before it starts,
   *   or once `work` throws after the budget is spent. Any other error from
   *   `work` leaves the proposal abandoned.
   */
  propose(
    capUsd: number,
    work: (session: ProposalSession) => Promise<ProposalResult>,
  ): Promise<{ readonly index: number; readonly record: ProposalRecord }>;
  /** Appends `event` to the record's method log. */
  note(event: Readonly<Record<string, unknown>>): Promise<void>;
};

/** What a proposal's `work` gets: a model client, and a folder for its own files. */
export type ProposalSession = {
  readonly client: Anthropic;
  readonly model: ModelId;
  readonly effort: Effort;
  readonly dir: string;
};

/** What a proposal's `work` returns for its record. */
export type ProposalResult = {
  readonly text: string;
  readonly files?: Files;
  readonly problems?: readonly string[];
  readonly parents?: readonly number[];
  readonly promptSha256?: string;
};

/**
 * A method of improving the library. `options` holds its fixed settings, which
 * the record keeps. `run` proposes and evaluates candidates through `context`
 * until the method is done or a budget refuses a step, and a resumed
 * optimization runs it again from the record.
 */
export type Method = {
  readonly options: Readonly<Record<string, unknown>>;
  run(context: MethodContext): Promise<void>;
};

/** `scenario:row`, the key of an item. */
export function itemKey({ scenario, row }: Item): string {
  return `${scenario}:${row}`;
}

/** The SHA-256 of a library's files, in the order of their paths. */
export function libraryHash(files: Files): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const text = files[path] ?? "";
    hash.update(`${path}\0${Buffer.byteLength(text)}\0`).update(text);
  }
  return hash.digest("hex");
}

/**
 * The run ID of the folder that holds a library for `--skills-from`. It sorts
 * before every run, so `evorca watch` never takes it for the newest run.
 */
export function libraryRunId(hash: string): string {
  return `00000000T000000Z-library-${hash.slice(0, 12)}`;
}

/**
 * The results on disk of `candidate` on `items`, by item key, from its scored
 * search evaluations, and the items without one, each once, in order.
 */
export function reusable(
  record: Pick<OptimizationRecord, "evaluations">,
  candidate: number,
  items: readonly Item[],
): { readonly found: ReadonlyMap<string, ItemResult>; readonly missing: readonly Item[] } {
  const found = new Map<string, ItemResult>();
  for (const evaluation of record.evaluations) {
    if (evaluation.candidate !== candidate || evaluation.purpose !== "search") continue;
    for (const result of evaluation.results ?? []) found.set(itemKey(result), result);
  }
  const wanted = new Map(items.map((item) => [itemKey(item), item]));
  const missing = [...wanted].filter(([key]) => !found.has(key)).map(([, item]) => item);
  return { found, missing };
}

/** The metric calls spent: the items of every search evaluation of its own that started. */
export function metricCallsSpent(record: Pick<OptimizationRecord, "evaluations">): number {
  return record.evaluations
    .filter(
      (evaluation) =>
        evaluation.purpose === "search" && evaluation.runId !== null && !evaluation.reusedFrom,
    )
    .reduce((sum, evaluation) => sum + evaluation.items.length, 0);
}

/** What each phase has spent, from the usage of each evaluation of its own and each proposal. */
export function usageOf(
  record: Pick<OptimizationRecord, "evaluations" | "proposals">,
  prices: Prices,
): Record<UsagePhase, PhaseUsage> {
  const sums: Record<UsagePhase, ModelUsage> = {
    search: noUsage,
    proposals: noUsage,
    test: noUsage,
  };
  for (const evaluation of record.evaluations) {
    if (evaluation.reusedFrom) continue;
    const usage = evaluation.usage ?? noUsage;
    sums[evaluation.purpose] = addUsage(sums[evaluation.purpose], usage, prices);
  }
  for (const proposal of record.proposals) {
    sums.proposals = addUsage(sums.proposals, proposal.usage, prices);
  }
  return {
    search: withShare(sums.search),
    proposals: withShare(sums.proposals),
    test: withShare(sums.test),
  };
}

/**
 * The share of input tokens that the prompt cache served: cache reads over
 * uncached input, cache writes, and cache reads. It is 0 without input.
 */
export function cacheReadShare(usage: ModelUsage): number {
  const writes = usage.cacheCreation5mInputTokens + usage.cacheCreation1hInputTokens;
  const input = usage.inputTokens + writes + usage.cacheReadInputTokens;
  return input === 0 ? 0 : usage.cacheReadInputTokens / input;
}

function withShare(usage: ModelUsage): PhaseUsage {
  return { ...usage, cacheReadShare: cacheReadShare(usage) };
}

/** The mean of `metric` over `results`, or undefined for no results. */
export function meanOf(results: readonly ItemResult[], metric: string): number | undefined {
  if (results.length === 0) return undefined;
  return results.reduce((sum, result) => sum + (result.metrics[metric] ?? 0), 0) / results.length;
}

/** The items of one part of a split, scenario by scenario, in row order. */
export function partItems(split: OptimizationRecord["split"], part: SplitPart): Item[] {
  return Object.entries(split).flatMap(([scenario, parts]) =>
    parts[part].map((row) => ({ scenario, row })),
  );
}

/**
 * The candidate with the highest mean of the record's metric over the
 * validation tasks, the lowest ID on a tie. Only a candidate with a result on
 * every validation task takes part, the seed among them. It returns null if
 * none has.
 */
export function bestCandidate(
  record: Pick<OptimizationRecord, "candidates" | "evaluations" | "split" | "metric">,
): number | null {
  const validation = partItems(record.split, "validation");
  let best: { readonly id: number; readonly mean: number } | null = null;
  for (const { id } of record.candidates) {
    const { found, missing } = reusable(record, id, validation);
    const results = validation.flatMap((item) => found.get(itemKey(item)) ?? []);
    const mean = missing.length === 0 ? meanOf(results, record.metric) : undefined;
    if (mean !== undefined && (best === null || mean > best.mean)) best = { id, mean };
  }
  return best?.id ?? null;
}

/** A file of a library that the agent reads before anything else. */
export const lessonsFile = "LESSONS.md";

/** The library that every method starts from: lessons that say there are none yet. */
export const seedLibrary: Files = { [lessonsFile]: "# Lessons\n\nNo lessons yet.\n" };

const maxFiles = 50;
const maxFileBytes = 64 * 1024;
const maxLibraryBytes = 256 * 1024;

/**
 * The problems that keep a proposed library from being evaluated: no files,
 * too many or too large files, or a path that is not a plain relative path of
 * visible names. It returns no problems for a library that the agent can load.
 */
export function libraryProblems(files: Files): string[] {
  const paths = Object.keys(files);
  const problems: string[] = [];
  if (paths.length === 0) problems.push("The library has no files.");
  if (paths.length > maxFiles)
    problems.push(`The library has ${paths.length} files, more than ${maxFiles}.`);
  let total = 0;
  for (const path of paths) {
    const bytes = Buffer.byteLength(files[path] ?? "");
    total += bytes;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(path)) {
      problems.push(`${path} is not a relative path of visible names.`);
    }
    if (bytes > maxFileBytes)
      problems.push(`${path} has ${bytes} bytes, more than ${maxFileBytes}.`);
  }
  if (total > maxLibraryBytes) {
    problems.push(`The library has ${total} bytes, more than ${maxLibraryBytes}.`);
  }
  return problems;
}
