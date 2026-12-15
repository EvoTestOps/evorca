/**
 * What `evorca optimize` does. It improves the skill library of an agent that
 * keeps skills, such as `skills`, with a method, such as GEPA or Meta-Harness,
 * on the train and validation tasks of a benchmark's split. Then it evaluates
 * the seed library and the best candidate on the test tasks, a few times each,
 * so `evorca report` compares them.
 *
 * Every evaluation is an `evorca evaluate` run with a frozen library, so it
 * runs in the agent's containers behind the model proxy, with a budget. Every
 * model call of a method goes through a model proxy of its own, with the same
 * model, effort, and prices. The optimization keeps its record in
 * `<optimizationsDir>/<id>/optimization.json`, rewritten after every step, and
 * each library in a folder of `<runsDir>/<scenario>/` that `--skills-from`
 * reads. A stopped optimization resumes from its record: it finishes the
 * evaluation that was running, reuses every result on disk, and runs the
 * method again, which finds its earlier steps in the record.
 *
 * @module
 */
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import { agents, dockerVersions, ensureImage, type Agent, type AgentName } from "./agents.js";
import type { Benchmark, Task } from "./benchmarks.js";
import { evaluate, gitState, runDefaults } from "./evaluate.js";
import { gepa } from "./gepa.js";
import { metaHarness } from "./meta-harness.js";
import {
  addUsage,
  models,
  noUsage,
  providers,
  usageOfLog,
  type ApiKeys,
  type Effort,
  type ModelId,
  type ModelUsage,
} from "./models.js";
import {
  BudgetSpent,
  bestCandidate,
  itemKey,
  libraryHash,
  libraryRunId,
  meanOf,
  metricCallsSpent,
  partItems,
  reusable,
  seedLibrary,
  usageOf,
  usagePhases,
  type Budgets,
  type Candidate,
  type EvaluationRecord,
  type Files,
  type Item,
  type ItemResult,
  type Method,
  type MethodContext,
  type OptimizationRecord,
  type ProposalRecord,
} from "./optimization.js";
import { startModelProxy } from "./proxy.js";
import { isFinished, readRuns, skillsDirOf, taskDirOf, type Rows } from "./runs.js";
import { writeJson } from "./runs.js";

/** The methods that `--method` takes, each made from its options. */
export const methods = {
  gepa,
  "meta-harness": metaHarness,
} satisfies Record<string, (options: Readonly<Record<string, unknown>>) => Method>;

/** The name of a method in {@link methods}. */
export type MethodName = keyof typeof methods;

/**
 * What `evorca optimize` asks for: a new optimization of the library of
 * `agent`, an agent that keeps skills, on `scenarios` with `method`, or the
 * optimization that `resume` names, to continue. `rows`, if given, keeps only those rows of each scenario, each in
 * its part of the split. `seedFrom` names an earlier optimization whose results
 * of the same seed library, on the same tasks with the same agent and model,
 * this one reuses instead of paying for them again. A resume may raise the
 * budgets and change `jobs`, and keeps every other setting. Defaults: 3 test
 * runs per candidate, 2 tasks at a time, and the model, effort, and task budget
 * of `evorca evaluate`.
 */
export type OptimizeRequest = {
  readonly benchmark: Benchmark;
  readonly scenarios: readonly string[];
  readonly agent: AgentName | undefined;
  readonly method: MethodName | undefined;
  readonly methodOptions: Readonly<Record<string, unknown>>;
  readonly rows: Rows | undefined;
  readonly resume: string | undefined;
  readonly seedFrom: string | undefined;
  readonly budgets: Partial<Budgets>;
  readonly testRepeats: number | undefined;
  readonly jobs: number | undefined;
  readonly model: ModelId | undefined;
  readonly effort: Effort | undefined;
  readonly taskBudgetUsd: number | undefined;
  readonly seed: number | undefined;
  readonly apiKeys: ApiKeys;
  readonly upstreamUrl: string | undefined;
  readonly signal: AbortSignal;
};

/** The folders of an optimization: those of `evorca evaluate`, and where optimizations live. */
export type OptimizeDirs = {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly runsDir: string;
  readonly agentsDir: string;
  readonly optimizationsDir: string;
};

/**
 * One frozen evaluation that the driver asks a {@link Runner} for: the library
 * folder's run ID, the tasks, the run's budget over all its sessions, and the
 * run to resume, if any. `onRun` hears the run's ID once its folder exists.
 */
export type RunSpec = {
  readonly items: readonly Item[];
  readonly library: string;
  readonly budgetUsd: number;
  readonly resume: string | undefined;
  readonly onRun: (runId: string) => void;
};

/** What an evaluation came to: its run, a result for each task in the order asked, and its cost. */
export type RunResult = {
  readonly runId: string;
  readonly results: readonly ItemResult[];
  readonly usage: ModelUsage;
};

/**
 * What runs the agent for an optimization. `image` builds an agent's image if
 * needed and returns it, or the problem that keeps it from running, and `run`
 * runs one evaluation of the record's agent for the optimization of `record`. The default runner
 * calls Docker and `evorca evaluate`, and a test passes its own.
 */
export type Runner = {
  readonly image: (
    agent: AgentName,
  ) => Promise<{ readonly tag: string; readonly id: string } | string>;
  readonly run: (spec: RunSpec, record: OptimizationRecord) => Promise<RunResult>;
};

const defaults = { testRepeats: 3, jobs: 2 } as const;
const cannotAnswer = new Set(["nonzero-exit", "invalid-prediction"]);

/**
 * Runs or resumes an optimization and returns whether it is done. It prints
 * its ID, its split, its steps, and at the end the test results and the
 * `evorca report` commands that compare the seed with the best candidate.
 *
 * Before it spends anything, it prints the problem and returns false if the
 * benchmark has no split, if a part of the split has no tasks, if the data is
 * missing, if the API key or a budget is missing, if Docker does not answer,
 * or if the optimization to resume or to reuse is missing or does not match.
 * It stops with an error if the seed library's first evaluation answers none
 * of its tasks, because then the agent cannot read the benchmark's tasks.
 *
 * Once a budget of the optimizing phase is spent, the method stops and the
 * test phase starts. If the test budget runs out, it returns false, and a
 * resume with a higher `--test-budget-usd` finishes the test. Once `signal`
 * aborts, it stops after the step that is running records what it spent,
 * prints the command that resumes it, and returns false.
 *
 * @throws Error if an evaluation fails for another reason than the signal or
 *   a budget, or if a method fails.
 */
export async function optimize(
  request: OptimizeRequest & OptimizeDirs,
  runner: Runner = evaluateRunner(request),
): Promise<boolean> {
  const opened =
    request.resume === undefined ? await create(request, runner) : await reopen(request, runner);
  if (typeof opened === "string") {
    console.error(opened);
    return false;
  }
  const { benchmark, signal } = request;
  const resume = `pnpm evorca optimize --benchmark=${benchmark.name} --resume=${opened.record.id}`;
  console.log(`If it stops, resume it with: ${resume}`);
  try {
    const done = await drive(opened, request, runner);
    if (done) printResults(opened.state.record, benchmark.name);
    return done;
  } catch (error: unknown) {
    if (!signal.aborted) throw error;
    console.error(`Stopped. Resume with: ${resume}`);
    return false;
  } finally {
    // The run ID of an evaluation that just started may still be on its way to disk.
    await opened.state.saving;
  }
}

type Opened = {
  readonly record: OptimizationRecord;
  readonly dir: string;
  readonly tasks: ReadonlyMap<string, readonly Task[]>;
  readonly state: State;
};

/** The record of a running optimization, which only `update` changes. */
type State = {
  record: OptimizationRecord;
  saving: Promise<void>;
};

async function create(
  request: OptimizeRequest & OptimizeDirs,
  runner: Runner,
): Promise<Opened | string> {
  const { benchmark, scenarios, agent, method: name, budgets } = request;
  if (name === undefined)
    return `evorca optimize needs --method. Choose from: ${Object.keys(methods).join(", ")}`;
  const keeps = (name: AgentName) => (agents[name] as Agent).keepsSkills === true;
  const keepers = (Object.keys(agents) as AgentName[]).filter(keeps);
  if (agent === undefined || !keeps(agent)) {
    return `evorca optimize needs --agent, an agent that keeps skills: ${keepers.join(", ")}`;
  }
  const { split } = benchmark;
  if (split === undefined) {
    return `${benchmark.name} has no train, validation, and test split, which evorca optimize needs.`;
  }
  const modelId = request.model ?? runDefaults.model;
  const provider = providers[models[modelId].provider];
  if (!request.apiKeys[models[modelId].provider])
    return `evorca optimize calls ${modelId}, so it needs ${provider.keyVariable} in .env.`;
  const { usd, testUsd, metricCalls } = budgets;
  if (usd === undefined || testUsd === undefined || metricCalls === undefined) {
    return "evorca optimize needs --budget-usd, --test-budget-usd, and --max-metric-calls.";
  }
  const tasks = await readAllTasks(benchmark, scenarios, request.dataDir);
  if (typeof tasks === "string") return tasks;
  const parts: Record<string, Record<"train" | "validation" | "test", number[]>> = {};
  for (const [scenario, scenarioTasks] of tasks) {
    const rows = request.rows?.get(scenario);
    const unknown = rows?.filter((row) => row >= scenarioTasks.length) ?? [];
    if (unknown.length > 0) return `${scenario} has no row ${unknown.join(", ")}.`;
    const chosen =
      rows === undefined ? scenarioTasks : scenarioTasks.filter((task) => rows.includes(task.row));
    const part = (which: string) =>
      chosen.filter((task) => split.partOf(task) === which).map((task) => task.row);
    parts[scenario] = { train: part("train"), validation: part("validation"), test: part("test") };
  }
  for (const part of ["train", "validation", "test"] as const) {
    if (partItems(parts, part).length === 0) return `The ${part} part of the split has no tasks.`;
  }
  const image = await runner.image(agent);
  if (typeof image === "string") return image;
  const method = methods[name]({ ...request.methodOptions });
  const id = `${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}-${name}`;
  const dir = join(request.optimizationsDir, id);
  if (existsSync(dir)) return `Optimization ${id} exists. Start again in a second.`;
  const empty = { search: noUsage, proposals: noUsage, test: noUsage };
  const record: OptimizationRecord = {
    id,
    method: name,
    options: method.options,
    benchmark: benchmark.name,
    scenarios: [...tasks.keys()],
    metric: split.metric,
    split: parts,
    agent: { name: agent, image: image.tag, imageId: image.id },
    model: {
      id: modelId,
      effort: request.effort ?? models[modelId].defaultEffort,
      taskBudgetUsd: request.taskBudgetUsd ?? runDefaults.taskBudgetUsd,
      upstreamUrl: request.upstreamUrl ?? provider.upstreamUrl,
      prices: models[modelId].prices.usdPerMTok,
    },
    priceTable: models[modelId].prices.table,
    jobs: request.jobs ?? defaults.jobs,
    testRepeats: request.testRepeats ?? defaults.testRepeats,
    budgets: { usd, testUsd, metricCalls },
    seed: request.seed ?? randomInt(2 ** 32),
    git: await gitState(request.agentsDir),
    startedAt: new Date().toISOString(),
    resumes: [],
    phase: "optimizing",
    stop: null,
    candidates: [],
    evaluations: [],
    proposals: [],
    events: [],
    best: null,
    usage: {
      search: { ...empty.search, cacheReadShare: 0 },
      proposals: { ...empty.proposals, cacheReadShare: 0 },
      test: { ...empty.test, cacheReadShare: 0 },
    },
    endedAt: null,
  };
  await mkdir(dir, { recursive: true });
  const state: State = { record, saving: Promise.resolve() };
  const opened = { record, dir, tasks, state };
  await addCandidate(opened, request.runsDir, seedLibrary, [], null);
  if (request.seedFrom !== undefined) {
    const reused = await reuseSeed(opened, request);
    if (typeof reused === "string") {
      await rm(dir, { recursive: true });
      return reused;
    }
  }
  printStart(state.record, dir, "Optimization");
  return { ...opened, record: state.record };
}

async function reopen(
  request: OptimizeRequest & OptimizeDirs,
  runner: Runner,
): Promise<Opened | string> {
  const id = request.resume ?? "";
  const dir = join(request.optimizationsDir, id);
  const text = await readFile(join(dir, "optimization.json"), "utf8").catch(() => undefined);
  if (text === undefined)
    return `No optimization ${id} in ${relative(process.cwd(), request.optimizationsDir)}.`;
  const saved: OptimizationRecord = JSON.parse(text);
  const tasks = await readAllTasks(request.benchmark, saved.scenarios, request.dataDir);
  if (typeof tasks === "string") return tasks;
  const image = await runner.image(saved.agent.name);
  if (typeof image === "string") return image;
  if (image.id !== saved.agent.imageId) {
    return `The ${saved.agent.name} agent changed since optimization ${id} started: its image was ${saved.agent.image}, ${saved.agent.imageId}, and is now ${image.tag}, ${image.id}.`;
  }
  const budgets = { ...saved.budgets, ...request.budgets };
  const testing = saved.evaluations.some((evaluation) => evaluation.purpose === "test");
  const lifted =
    (saved.stop === "usd" && budgets.usd > saved.budgets.usd) ||
    (saved.stop === "metric-calls" && budgets.metricCalls > saved.budgets.metricCalls);
  const back = saved.phase === "testing" && !testing && lifted;
  const proposals = await Promise.all(
    saved.proposals.map(async (proposal): Promise<ProposalRecord> => {
      if (proposal.status !== "running") return proposal;
      const log = await readFile(join(dir, proposal.log, "requests.jsonl"), "utf8").catch(() => "");
      return { ...proposal, status: "abandoned", usage: usageOfLog(log, saved.model.prices) };
    }),
  );
  const record: OptimizationRecord = {
    ...saved,
    budgets,
    jobs: request.jobs ?? saved.jobs,
    resumes: [
      ...saved.resumes,
      { startedAt: new Date().toISOString(), git: await gitState(request.agentsDir), budgets },
    ],
    phase: back ? "optimizing" : saved.phase,
    stop: back ? null : saved.stop,
    evaluations: saved.evaluations.filter(
      (evaluation) => evaluation.results !== null || evaluation.runId !== null,
    ),
    proposals,
  };
  const state: State = { record, saving: Promise.resolve() };
  await update(state, dir, () => record);
  printStart(state.record, dir, "Resuming optimization");
  return { record: state.record, dir, tasks, state };
}

async function drive(
  { dir, tasks, state }: Opened,
  request: OptimizeRequest & OptimizeDirs,
  runner: Runner,
): Promise<boolean> {
  const { benchmark, runsDir, dataDir, signal } = request;
  const prices = state.record.model.prices;
  const change = (edit: (record: OptimizationRecord) => OptimizationRecord) =>
    update(state, dir, edit);
  const spentOn = (purposes: readonly ("search" | "proposals" | "test")[]) =>
    purposes.reduce((sum, purpose) => sum + state.record.usage[purpose].costUsd, 0);
  const remaining = () => ({
    usd: state.record.budgets.usd - spentOn(["search", "proposals"]),
    metricCalls: state.record.budgets.metricCalls - metricCallsSpent(state.record),
  });
  const leftFor = (evaluation: EvaluationRecord) =>
    evaluation.purpose === "search"
      ? remaining().usd
      : state.record.budgets.testUsd - spentOn(["test"]);

  const runEvaluation = async (index: number): Promise<EvaluationRecord> => {
    let evaluation = at(state.record.evaluations, index);
    if (evaluation.runId !== null && evaluation.usage === null) {
      const usage = await runUsage(runsDir, evaluation.runId, state.record.scenarios, prices);
      await change((record) => withEvaluation(record, index, { ...evaluation, usage }));
      evaluation = at(state.record.evaluations, index);
    }
    const left = leftFor(evaluation);
    if (left <= 0) throw new BudgetSpent("usd");
    const candidate = at(state.record.candidates, evaluation.candidate);
    const { runId, results, usage } = await runner.run(
      {
        items: evaluation.items,
        library: candidate.library,
        // Rounded down to the microdollar, so it never exceeds what is left and prints short.
        budgetUsd: Math.floor((left + (evaluation.usage?.costUsd ?? 0)) * 1e6) / 1e6,
        resume: evaluation.runId ?? undefined,
        onRun: (id) =>
          void change((record) => withEvaluation(record, index, { ...evaluation, runId: id })),
      },
      state.record,
    );
    const complete = results.every((result) => result.outcome !== "budget-exhausted");
    const done = { ...evaluation, runId, usage, results: complete ? results : null };
    await change((record) => withEvaluation(record, index, done));
    if (!complete) throw new BudgetSpent("usd");
    if (evaluation.candidate === 0 && results.every((result) => cannotAnswer.has(result.outcome))) {
      const outcomes = [...new Set(results.map((result) => result.outcome))].join(" or ");
      const first = results[0];
      const log =
        first === undefined
          ? ""
          : ` See ${relative(process.cwd(), join(taskDirOf(join(runsDir, first.scenario, runId), first.row), "log.txt"))}.`;
      throw new Error(
        `The ${state.record.agent.name} agent answered none of the ${results.length} tasks of ${benchmark.name} that the seed library ran: each ended with ${outcomes}, so the agent cannot read these tasks.${log}`,
      );
    }
    return done;
  };

  // A search evaluation that a stopped session left running finishes first.
  for (const [index, evaluation] of state.record.evaluations.entries()) {
    if (evaluation.purpose !== "search" || evaluation.results !== null) continue;
    if (state.record.phase !== "optimizing") break;
    try {
      await runEvaluation(index);
    } catch (error: unknown) {
      if (!(error instanceof BudgetSpent)) throw error;
      await change((record) => ({ ...record, phase: "testing", stop: error.reason }));
    }
  }

  if (state.record.phase === "optimizing") {
    const feedback = new Map<string, readonly unknown[]>();
    const train = partItems(state.record.split, "train");
    const isTrain = new Set(train.map(itemKey));
    const context: MethodContext = {
      train,
      validation: partItems(state.record.split, "validation"),
      metric: state.record.metric,
      dir: join(dir, "method"),
      cacheDir: request.cacheDir,
      signal,
      record: () => ({
        ...state.record,
        evaluations: state.record.evaluations.filter(
          (evaluation) => evaluation.purpose === "search",
        ),
      }),
      task: ({ scenario, row }) => at(tasks.get(scenario) ?? [], row),
      async feedback(item) {
        if (!isTrain.has(itemKey(item))) throw new Error(`${itemKey(item)} is not a train task.`);
        const all =
          feedback.get(item.scenario) ?? (await benchmark.readFeedback(item.scenario, dataDir));
        feedback.set(item.scenario, all);
        return all[item.row];
      },
      taskDir: ({ scenario, row, runId }) => taskDirOf(join(runsDir, scenario, runId), row),
      remaining,
      addCandidate: (files, parents, proposal) =>
        addCandidate(
          { dir, tasks, state, record: state.record },
          runsDir,
          files,
          parents,
          proposal,
        ),
      async evaluate(candidate, items) {
        const { found, missing } = reusable(state.record, candidate.id, items);
        const results = new Map(found);
        if (missing.length > 0) {
          const left = remaining();
          if (left.metricCalls < missing.length) throw new BudgetSpent("metric-calls");
          if (left.usd <= 0) throw new BudgetSpent("usd");
          const evaluation: EvaluationRecord = {
            candidate: candidate.id,
            purpose: "search",
            repeat: null,
            items: missing,
            runId: null,
            results: null,
            usage: null,
            reusedFrom: null,
          };
          await change((record) => ({
            ...record,
            evaluations: [...record.evaluations, evaluation],
          }));
          const done = await runEvaluation(state.record.evaluations.length - 1);
          for (const result of done.results ?? []) results.set(itemKey(result), result);
        }
        return items.map((item) => {
          const result = results.get(itemKey(item));
          if (result === undefined) throw new Error(`No result for ${itemKey(item)}.`);
          return result;
        });
      },
      propose: (capUsd, work) => propose({ dir, state, request, remaining, change }, capUsd, work),
      note: (event) => change((record) => ({ ...record, events: [...record.events, event] })),
    };
    const method = methods[state.record.method as MethodName](state.record.options);
    let stop: OptimizationRecord["stop"] = "method";
    try {
      await method.run(context);
    } catch (error: unknown) {
      if (!(error instanceof BudgetSpent)) throw error;
      stop = error.reason;
    }
    signal.throwIfAborted();
    await change((record) => ({ ...record, phase: "testing", stop }));
    console.log(`\nThe optimizing phase stopped: ${stopText[stop]}`);
  }

  if (state.record.phase === "testing") {
    const best = state.record.best ?? 0;
    const items = partItems(state.record.split, "test");
    console.log(
      `\nTesting the seed${best === 0 ? "" : ` and candidate ${best}`} on ${items.length} test tasks, ${state.record.testRepeats} times each.`,
    );
    for (const candidate of new Set([0, best])) {
      for (let repeat = 1; repeat <= state.record.testRepeats; repeat += 1) {
        const found = state.record.evaluations.findIndex(
          (evaluation) =>
            evaluation.purpose === "test" &&
            evaluation.candidate === candidate &&
            evaluation.repeat === repeat,
        );
        if (found >= 0 && at(state.record.evaluations, found).results !== null) continue;
        if (found < 0) {
          const evaluation: EvaluationRecord = {
            candidate,
            purpose: "test",
            repeat,
            items,
            runId: null,
            results: null,
            usage: null,
            reusedFrom: null,
          };
          await change((record) => ({
            ...record,
            evaluations: [...record.evaluations, evaluation],
          }));
        }
        try {
          await runEvaluation(found >= 0 ? found : state.record.evaluations.length - 1);
        } catch (error: unknown) {
          if (!(error instanceof BudgetSpent)) throw error;
          console.error("The test budget is spent. Resume with a higher --test-budget-usd.");
          return false;
        }
      }
    }
    await change((record) => ({ ...record, phase: "done", endedAt: new Date().toISOString() }));
  }
  await state.saving;
  return true;
}

const stopText = {
  method: "the method finished.",
  usd: "the budget in US dollars is spent.",
  "metric-calls": "the metric calls are spent.",
} as const;

async function propose(
  {
    dir,
    state,
    request,
    remaining,
    change,
  }: {
    readonly dir: string;
    readonly state: State;
    readonly request: OptimizeRequest;
    readonly remaining: () => { readonly usd: number };
    readonly change: (edit: (record: OptimizationRecord) => OptimizationRecord) => Promise<void>;
  },
  capUsd: number,
  work: Parameters<MethodContext["propose"]>[1],
): ReturnType<MethodContext["propose"]> {
  const left = remaining().usd;
  if (left <= 0) throw new BudgetSpent("usd");
  const apiKey = request.apiKeys[models[state.record.model.id].provider];
  if (apiKey === undefined) throw new Error("A proposal needs the API key.");
  const index = state.record.proposals.length;
  const log = join("proposals", String(index).padStart(3, "0"));
  const proposalDir = join(dir, log);
  await rm(proposalDir, { recursive: true, force: true });
  await mkdir(proposalDir, { recursive: true });
  const running: ProposalRecord = {
    status: "running",
    parents: [],
    problems: [],
    text: "",
    files: null,
    promptSha256: null,
    log,
    usage: noUsage,
  };
  await change((record) => ({ ...record, proposals: [...record.proposals, running] }));
  const { model } = state.record;
  const proxy = await startModelProxy({
    upstreamUrl: model.upstreamUrl,
    apiKey,
    model: model.id,
    effort: model.effort,
    budgetUsd: left,
    spent: noUsage,
  });
  let ended: ProposalRecord;
  let failure: { readonly error: unknown } | undefined;
  try {
    const token = proxy.openTask({
      budgetUsd: Math.min(capUsd, left),
      logPath: join(proposalDir, "requests.jsonl"),
    });
    const client = new Anthropic({
      apiKey: token,
      baseURL: `http://127.0.0.1:${proxy.port}`,
      maxRetries: 5,
    });
    try {
      const result = await work({
        client,
        model: model.id,
        effort: model.effort,
        dir: proposalDir,
      });
      const usage = await proxy.closeTask(token);
      ended = {
        ...running,
        status: "ended",
        parents: result.parents ?? [],
        problems: result.problems ?? [],
        text: result.text,
        files: result.files ?? null,
        promptSha256: result.promptSha256 ?? null,
        usage,
      };
    } catch (error: unknown) {
      failure = { error };
      ended = { ...running, status: "abandoned", usage: await proxy.closeTask(token) };
    }
  } finally {
    await proxy.close();
  }
  await change((record) => ({
    ...record,
    proposals: record.proposals.map((proposal, at) => (at === index ? ended : proposal)),
  }));
  if (failure !== undefined) {
    if (remaining().usd <= 0) throw new BudgetSpent("usd");
    throw failure.error;
  }
  return { index, record: ended };
}

async function addCandidate(
  { dir, state }: Opened,
  runsDir: string,
  files: Files,
  parents: readonly number[],
  proposal: number | null,
): Promise<Candidate> {
  const hash = libraryHash(files);
  const known = state.record.candidates.find((candidate) => candidate.hash === hash);
  if (known !== undefined) return known;
  const library = libraryRunId(hash);
  for (const scenario of state.record.scenarios) {
    await writeLibrary(join(runsDir, scenario, library), files);
  }
  const candidate: Candidate = {
    id: state.record.candidates.length,
    hash,
    library,
    parents,
    proposal,
    files,
  };
  await update(state, dir, (record) => ({
    ...record,
    candidates: [...record.candidates, candidate],
  }));
  return candidate;
}

/**
 * Writes a library's folder for `--skills-from`, unless it exists. The folder
 * appears whole or not at all, so a crash leaves no half-written library.
 */
async function writeLibrary(folder: string, files: Files): Promise<void> {
  if (existsSync(folder)) return;
  const staging = `${folder}.${process.pid}.tmp`;
  await rm(staging, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    const file = join(skillsDirOf(staging), path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  await rename(staging, folder).catch(async (error: unknown) => {
    await rm(staging, { recursive: true, force: true });
    if (!existsSync(folder)) throw error;
  });
}

/**
 * Copies the finished evaluations of the seed library from the optimization
 * that `request.seedFrom` names, if it ran the same seed on the same tasks with
 * the same agent, model, and test repeats.
 */
async function reuseSeed(
  { dir, state }: Opened,
  request: OptimizeRequest & OptimizeDirs,
): Promise<string | undefined> {
  const from = request.seedFrom ?? "";
  const text = await readFile(
    join(request.optimizationsDir, from, "optimization.json"),
    "utf8",
  ).catch(() => undefined);
  if (text === undefined) return `No optimization ${from} to reuse the seed's results from.`;
  const other: OptimizationRecord = JSON.parse(text);
  const { record } = state;
  const same = {
    "seed library": other.candidates[0]?.hash === record.candidates[0]?.hash,
    benchmark: other.benchmark === record.benchmark,
    split: JSON.stringify(other.split) === JSON.stringify(record.split),
    "agent image": other.agent.imageId === record.agent.imageId,
    model: JSON.stringify(other.model) === JSON.stringify(record.model),
  };
  const differ = Object.entries(same)
    .filter(([, equal]) => !equal)
    .map(([what]) => what);
  if (differ.length > 0) {
    return `Optimization ${from} differs in its ${differ.join(", ")}, so its seed results do not apply.`;
  }
  const reused = other.evaluations.filter(
    (evaluation) =>
      evaluation.candidate === 0 &&
      evaluation.results !== null &&
      (evaluation.purpose === "search" || (evaluation.repeat ?? Infinity) <= record.testRepeats),
  );
  await update(state, dir, (current) => ({
    ...current,
    evaluations: reused.map((evaluation) => ({
      ...evaluation,
      reusedFrom: evaluation.reusedFrom ?? from,
    })),
    events: [{ reusedSeedFrom: from, evaluations: reused.length }],
  }));
  console.log(
    `Reusing ${reused.length} evaluations of the seed library from optimization ${from}.`,
  );
  return undefined;
}

async function update(
  state: State,
  dir: string,
  edit: (record: OptimizationRecord) => OptimizationRecord,
): Promise<void> {
  const next = edit(state.record);
  const record: OptimizationRecord = {
    ...next,
    best: bestCandidate(next),
    usage: usageOf(next, next.model.prices),
  };
  state.record = record;
  state.saving = state.saving.then(() => writeJson(join(dir, "optimization.json"), record));
  await state.saving;
}

function withEvaluation(
  record: OptimizationRecord,
  index: number,
  evaluation: EvaluationRecord,
): OptimizationRecord {
  return {
    ...record,
    evaluations: record.evaluations.map((other, at) => (at === index ? evaluation : other)),
  };
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`No entry ${index}.`);
  return item;
}

async function readAllTasks(
  benchmark: Benchmark,
  scenarios: readonly string[],
  dataDir: string,
): Promise<Map<string, readonly Task[]> | string> {
  const tasks = new Map<string, readonly Task[]>();
  for (const scenario of scenarios) {
    const found = await benchmark.readTasks(scenario, dataDir);
    if (found === undefined) {
      return `Missing the data of ${scenario}. Fetch it with: pnpm evorca fetch --benchmark=${benchmark.name} --scenario=${scenario}`;
    }
    tasks.set(scenario, found);
  }
  return tasks;
}

async function runUsage(
  runsDir: string,
  runId: string,
  scenarios: readonly string[],
  prices: OptimizationRecord["model"]["prices"],
): Promise<ModelUsage> {
  const runs = await readRuns(runsDir, runId, scenarios);
  return [...runs.values()].reduce(
    (sum, run) => addUsage(sum, run.usage ?? noUsage, prices),
    noUsage,
  );
}

/**
 * The default {@link Runner}: one `evorca evaluate` run of the record's agent
 * with the library frozen, which it then scores again task by task. A finished
 * run that only lacks its results is scored without running it again.
 */
function evaluateRunner(request: OptimizeRequest & OptimizeDirs): Runner {
  const { benchmark, runsDir, dataDir, cacheDir, agentsDir, signal } = request;
  const image = async (agent: AgentName) => {
    if ((await dockerVersions()) === undefined) {
      return "Docker is not running. Start Docker Desktop and try again.";
    }
    return ensureImage(agent, agentsDir);
  };
  let lastStart = 0;
  const run: Runner["run"] = async (spec, record) => {
    // evorca evaluate names a run by the second in which it starts.
    const wait = 1000 - (Date.now() - lastStart);
    if (wait > 0) await sleep(wait);
    lastStart = Date.now();
    const rows = new Map<string, number[]>();
    for (const { scenario, row } of spec.items)
      rows.set(scenario, [...(rows.get(scenario) ?? []), row]);
    for (const list of rows.values()) list.sort((a, b) => a - b);
    const scenarios = [...rows.keys()];
    let runId = spec.resume;
    const earlier = runId === undefined ? undefined : await readRuns(runsDir, runId, scenarios);
    const finished =
      earlier !== undefined &&
      earlier.size === scenarios.length &&
      [...earlier.values()].every(
        (run) => isFinished(run) && run.tasks.every((task) => task.outcome !== "budget-exhausted"),
      );
    if (!finished) {
      const ok = await evaluate({
        ...request,
        scenarios,
        agent: record.agent.name,
        runs: undefined,
        seed: record.seed,
        rows,
        jobs: record.jobs,
        resume: spec.resume,
        skillsFrom: spec.library,
        skillsMode: "frozen",
        model: record.model.id,
        effort: record.model.effort,
        budgetUsd: spec.budgetUsd,
        taskBudgetUsd: record.model.taskBudgetUsd,
        onRun: (id) => {
          runId = id;
          spec.onRun(id);
        },
      });
      signal.throwIfAborted();
      if (!ok) throw new Error("An evaluation failed. The lines above say why.");
    }
    if (runId === undefined) throw new Error("An evaluation started no run.");
    const results: ItemResult[] = [];
    let usage = noUsage;
    for (const scenario of scenarios) {
      const run = (await readRuns(runsDir, runId, [scenario])).get(scenario);
      if (run === undefined) throw new Error(`Run ${runId} has no ${scenario}.`);
      const runDir = join(runsDir, scenario, runId);
      const predictions = new Map<number, string>();
      for (const task of run.tasks) {
        if (task.outcome !== "answered") continue;
        const path = join(taskDirOf(runDir, task.row), "out", "prediction.json");
        predictions.set(task.row, await readFile(path, "utf8"));
      }
      const scored = await benchmark.score({
        scenario,
        rows: rows.get(scenario) ?? [],
        predictions,
        runDir,
        dataDir,
        cacheDir,
      });
      const metrics = new Map(scored.tasks.map((task) => [task.row, task.metrics]));
      for (const task of run.tasks) {
        results.push({
          scenario,
          row: task.row,
          outcome: task.outcome,
          metrics: metrics.get(task.row) ?? {},
          costUsd: task.usage?.costUsd ?? 0,
          runId,
        });
      }
      usage = addUsage(usage, run.usage ?? noUsage, record.model.prices);
    }
    const byKey = new Map(results.map((result) => [itemKey(result), result]));
    return {
      runId,
      results: spec.items.flatMap((item) => byKey.get(itemKey(item)) ?? []),
      usage,
    };
  };
  return { image, run };
}

function printStart(record: OptimizationRecord, dir: string, what: string): void {
  const count = (part: "train" | "validation" | "test") => partItems(record.split, part).length;
  const { budgets, model } = record;
  console.log(
    `${what} ${record.id}, method ${record.method}, folder ${relative(process.cwd(), dir)}`,
  );
  console.log(`Agent ${record.agent.name}, image ${record.agent.image}, ${record.agent.imageId}`);
  console.log(
    `Model ${model.id}, effort ${model.effort}, $${model.taskBudgetUsd} per task, seed ${record.seed}`,
  );
  console.log(
    `Split: ${count("train")} train, ${count("validation")} validation, ${count("test")} test tasks of ${record.scenarios.join(", ")}`,
  );
  console.log(
    `Budgets: $${budgets.usd} and ${budgets.metricCalls} metric calls to optimize, $${budgets.testUsd} to test ${record.testRepeats} times`,
  );
}

function printResults(record: OptimizationRecord, benchmark: string): void {
  const flags = record.scenarios.map((scenario) => `--scenario=${scenario}`).join(" ");
  const best = record.best ?? 0;
  console.log(`\nTest results, mean ${record.metric} per run:`);
  for (const candidate of new Set([0, best])) {
    const runs = record.evaluations.filter(
      (evaluation) => evaluation.purpose === "test" && evaluation.candidate === candidate,
    );
    const means = runs.map((run) => meanOf(run.results ?? [], record.metric) ?? 0);
    const name = candidate === 0 ? "seed" : `candidate ${candidate}`;
    console.log(`  ${name}: ${means.map((mean) => mean.toFixed(3)).join(", ")}`);
    const ids = runs.flatMap((run) => run.runId ?? []).join(" ");
    console.log(`    pnpm evorca report --benchmark=${benchmark} ${flags} ${ids}`);
  }
  console.log("\nCost by phase:");
  for (const phase of usagePhases) {
    const usage = record.usage[phase];
    const share = `${(usage.cacheReadShare * 100).toFixed(1)}% of input read from the cache`;
    console.log(`  ${phase}: $${usage.costUsd.toFixed(4)}, ${usage.requests} requests, ${share}`);
  }
}
