/**
 * What `evorca evaluate` does and prints for any benchmark. It runs an agent on
 * each task in a Docker container, scores the answers with the benchmark, and
 * keeps each run on disk.
 *
 * @module
 */
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import {
  agents,
  dockerMemoryMiB,
  dockerVersions,
  ensureImage,
  outcomeOf,
  removeRunContainers,
  runContainer,
  type Agent,
  type AgentName,
  type Exit,
  type SkillsPhase,
} from "./agents.js";
import {
  hasTelemetry,
  printSummary,
  summarize,
  type Benchmark,
  type Task,
  type TaskScore,
} from "./benchmarks.js";
import {
  addUsage,
  cacheReadShare,
  models,
  noUsage,
  providers,
  usageOfLog,
  type ApiKeys,
  type Effort,
  type ModelId,
  type ModelUsage,
} from "./models.js";
import { adaptationOf, startModelProxy, type ModelProxy } from "./proxy.js";
import { proxyUrl, removeRunNetworks, startRelay, type Relay } from "./relay.js";
import { reportRuns } from "./report.js";
import {
  conflicts,
  isFinished,
  readRuns,
  runPool,
  skillsDirOf,
  taskDirOf,
  tasksToRun,
  writeJson,
  type AgentRecord,
  type GitState,
  type ModelSettings,
  type RunRecord,
  type Rows,
  type Series,
  type TaskRecord,
} from "./runs.js";

const run = promisify(execFile);

/**
 * What `evorca evaluate` asks for: an agent on scenarios of `benchmark`, or
 * the run that `resume` names, to continue. A setting that is undefined comes
 * from that run, or else from its default: one run, the agent's `jobs`, every
 * row, a random seed, `claude-sonnet-5` at the model's default effort, a $50
 * run budget, and a $2 task budget. `apiKeys` holds the real API keys, and
 * `upstreamUrl`, if given, replaces the API of the model's provider that the
 * model proxy forwards to. `signal` stops the runs, and `onRun` hears the ID
 * of each run once its folder holds `run.json`.
 * For an agent that keeps skills, `skillsFrom` names a run whose skills the new
 * run starts with, and `skillsMode` says whether the new run learns or keeps
 * them frozen: frozen by default with `skillsFrom`, and learning without.
 */
export type EvaluateRequest = {
  readonly benchmark: Benchmark;
  readonly scenarios: readonly string[];
  readonly agent: AgentName | undefined;
  readonly runs: number | undefined;
  readonly seed: number | undefined;
  readonly rows: Rows | undefined;
  readonly jobs: number | undefined;
  readonly resume: string | undefined;
  readonly skillsFrom: string | undefined;
  readonly skillsMode: SkillsPhase["mode"] | undefined;
  readonly model: ModelId | undefined;
  readonly effort: Effort | undefined;
  readonly budgetUsd: number | undefined;
  readonly taskBudgetUsd: number | undefined;
  readonly apiKeys: ApiKeys;
  readonly upstreamUrl: string | undefined;
  readonly signal: AbortSignal;
  readonly onRun?: (runId: string) => void;
};

type Dirs = {
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly runsDir: string;
  readonly agentsDir: string;
};

/**
 * One scenario of a run: the tasks that the run covers, and its folder.
 * `feedback` holds the benchmark's feedback on every task of the scenario, by
 * row, only for a run whose agent is learning skills.
 */
type ScenarioPlan = {
  readonly scenario: string;
  readonly selected: readonly Task[];
  readonly feedback: readonly unknown[] | undefined;
  readonly runDir: string;
  readonly record: RunRecord;
};

/**
 * What the tasks of one session of a run share: their benchmark, how many run
 * at once, where the data and the scorer live, the signal that stops the
 * session, and the model proxy and relay if the agent calls a model.
 */
type Session = {
  readonly benchmark: Benchmark;
  readonly jobs: number;
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly signal: AbortSignal;
  readonly model: ModelSession | undefined;
};

type ModelSession = {
  readonly settings: ModelSettings;
  readonly budgetUsd: number;
  readonly proxy: ModelProxy;
  readonly relay: Relay;
};

/**
 * The model of a run that names none, and the budgets in US dollars of a run
 * and of each of its tasks.
 */
export const runDefaults: {
  readonly model: ModelId;
  readonly budgetUsd: number;
  readonly taskBudgetUsd: number;
} = { model: "claude-sonnet-5", budgetUsd: 50, taskBudgetUsd: 2 };

/**
 * Runs an agent on the tasks of `scenarios`, `jobs` tasks at a time, each in
 * its own container, or continues the run that `resume` names. It scores the
 * answers with the benchmark and prints a line per task and the accuracy per
 * scenario. Each scenario's run lands in
 * `<runsDir>/<scenario>/<run id>/`, and its `run.json` is rewritten after every
 * task. A resumed run runs only the tasks that have no outcome or the outcome
 * `budget-exhausted` or `stopped`.
 *
 * With `runs` above 1, it makes that many runs one after another, as a series.
 * Run `k` of series `<id>` has the run ID `<id>-<k>` and the seed of run 1 plus
 * `k - 1`, and it must keep the settings of the other runs of the series.
 * Resuming any run of a series finishes the series: it skips each run that
 * `isFinished` accepts, resumes each other run, and starts each missing run.
 * Then it prints the summary that `reportRuns` prints.
 *
 * If the agent calls a model, it starts the model proxy and the relay first.
 * Once the run's model budget is spent, each task that has not started gets
 * the outcome `budget-exhausted`, and so does each running task that the run's
 * budget cuts short. The budget counts every scenario of the run.
 *
 * Before any task of a run, it prints the problem and returns false if a model
 * flag is given for an agent that calls no model, if an agent that calls a
 * model has no API key, if the run to resume is missing or has other settings,
 * if a run of a series has other settings than the series, if `seed` is not
 * the first seed of the series that it resumes, if a skills option is given
 * for an agent that keeps no skills, if the run that `skillsFrom` names left
 * no skills for a scenario, if a row does not exist, if a scenario lacks the
 * data that the agent reads, if Docker does not answer, if an agent that
 * learns skills is asked to run more than one task at a time, or if the relay
 * cannot reach the proxy. It also returns false if the summary of a series
 * finds no finished run of a scenario. Otherwise it returns true.
 *
 * Once `signal` aborts, it starts no more tasks and removes the run's
 * containers. It waits for the model requests in flight, so the run records
 * their cost, then records each running task as `stopped` with what it spent,
 * removes the run's networks, prints the command that resumes the run, and
 * returns false. The run can resume. If `signal` aborts before a run writes
 * its folder, the run does not start, and it returns false.
 *
 * @throws Error if git, an image build, a container start, or the scorer fails.
 */
export async function evaluate(request: EvaluateRequest & Dirs): Promise<boolean> {
  const { benchmark, runsDir } = request;
  const resumed =
    request.resume === undefined
      ? undefined
      : await readRuns(runsDir, request.resume, request.scenarios);
  const recorded = resumed?.values().next().value;
  const place = recorded?.series;
  if (place === undefined && (request.runs ?? 1) === 1) {
    return (await evaluateRun(request, undefined)) && !request.signal.aborted;
  }

  const name = recorded?.agent.name ?? request.agent;
  if (name === undefined) throw new Error("evaluate needs an agent or a run to resume.");
  const id = place?.id ?? newRunId(name);
  const runs = place?.runs ?? request.runs ?? 1;
  const firstSeed =
    recorded === undefined || place === undefined
      ? (request.seed ?? randomInt(2 ** 32))
      : recorded.seed - place.run + 1;
  if (request.seed !== undefined && request.seed !== firstSeed) {
    console.error(`The runs of ${id} start at seed ${firstSeed}, not ${request.seed}.`);
    return false;
  }
  const scenarios = resumed === undefined ? request.scenarios : [...resumed.keys()];
  const runIds = Array.from({ length: runs }, (_, index) => `${id}-${index + 1}`);
  const lastSeed = firstSeed + runs - 1;
  console.log(`${runs} runs, ${runIds[0]} to ${runIds.at(-1)}, seeds ${firstSeed} to ${lastSeed}.`);
  const finish = `pnpm evorca evaluate --benchmark=${benchmark.name} --resume=${runIds[0]}`;
  console.log(`If they stop, finish them with: ${finish}`);

  let sameAs = recorded === undefined ? undefined : resumed;
  for (const [index, runId] of runIds.entries()) {
    const existing = await readRuns(runsDir, runId, scenarios);
    if (existing.size > 0 && [...existing.values()].every(isFinished)) {
      console.log(`\nRun ${index + 1} of ${runs}, ${runId}, is done.`);
    } else {
      console.log("");
      const member = { runId, series: { id, run: index + 1, runs }, sameAs };
      const resume = existing.size > 0 ? runId : undefined;
      const run = { ...request, scenarios, seed: firstSeed + index, resume };
      if (!(await evaluateRun(run, member)) || request.signal.aborted) return false;
    }
    sameAs ??= await readRuns(runsDir, runId, scenarios);
  }
  if (!(await reportRuns({ benchmark, runsDir, scenarios, runIds }))) return false;
  const flags = scenarios.map((scenario) => `--scenario=${scenario}`).join(" ");
  const report = `pnpm evorca report --benchmark=${benchmark.name} ${flags} ${runIds.join(" ")}`;
  console.log(`\nPrint this summary again with: ${report}`);
  return true;
}

type Member = {
  readonly runId: string;
  readonly series: Series;
  readonly sameAs: ReadonlyMap<string, RunRecord> | undefined;
};

async function evaluateRun(
  request: EvaluateRequest & Dirs,
  member: Member | undefined,
): Promise<boolean> {
  const { benchmark, dataDir, cacheDir, runsDir, agentsDir } = request;
  const runRecords =
    request.resume === undefined
      ? undefined
      : await readRuns(runsDir, request.resume, benchmark.scenarios);
  if (runRecords?.size === 0) {
    console.error(`No run ${request.resume} in ${relative(process.cwd(), runsDir)}.`);
    return false;
  }
  const resumed =
    runRecords &&
    new Map([...runRecords].filter(([scenario]) => request.scenarios.includes(scenario)));
  if (runRecords !== undefined && resumed?.size === 0) {
    const covered = [...runRecords.keys()].join(", ");
    console.error(`Run ${request.resume} covers ${covered}, not ${request.scenarios.join(", ")}.`);
    return false;
  }
  const recorded = resumed?.values().next().value;
  const earlier = resumed ?? member?.sameAs;
  const sameAs = earlier?.values().next().value;
  const name = sameAs?.agent.name ?? request.agent;
  if (name === undefined) throw new Error("evaluate needs an agent or a run to resume.");
  const runId = recorded?.runId ?? member?.runId ?? newRunId(name);
  const series = recorded?.series ?? member?.series;
  const scenarios = resumed === undefined ? request.scenarios : [...resumed.keys()];
  const { jobs: defaultJobs, ...agent }: Agent = agents[name];

  const modelFlags = [request.model, request.effort, request.budgetUsd, request.taskBudgetUsd];
  if (!agent.needsModel && modelFlags.some((flag) => flag !== undefined)) {
    const flags = "--model, --effort, --budget-usd, and --task-budget-usd";
    console.error(`${flags} apply only to an agent that calls a model, and ${name} does not.`);
    return false;
  }
  const modelId = request.model ?? sameAs?.model?.id ?? runDefaults.model;
  const provider = models[modelId].provider;
  const apiKey = request.apiKeys[provider];
  if (agent.needsModel && !apiKey) {
    const { keyVariable } = providers[provider];
    console.error(`The ${name} agent calls ${modelId}, so evorca evaluate needs ${keyVariable}.`);
    console.error(`Put the key in .env at the repository root: ${keyVariable}=<key>`);
    return false;
  }
  const asksSkills = request.skillsFrom !== undefined || request.skillsMode !== undefined;
  if (asksSkills && !agent.keepsSkills) {
    console.error(
      `--skills-from and --skills-mode apply only to an agent that keeps skills, and ${name} does not.`,
    );
    return false;
  }
  const askedSkills: SkillsPhase | undefined = asksSkills
    ? {
        mode: request.skillsMode ?? "frozen",
        ...(request.skillsFrom === undefined ? {} : { from: request.skillsFrom }),
      }
    : undefined;
  const skills: SkillsPhase | undefined = agent.keepsSkills
    ? (sameAs?.skills ?? askedSkills ?? { mode: "learning" })
    : undefined;
  if (skills?.from !== undefined && recorded === undefined) {
    const from = skills.from;
    const without = scenarios.filter(
      (scenario) => !existsSync(skillsDirOf(join(runsDir, scenario, from))),
    );
    if (without.length > 0) {
      console.error(`Run ${from} left no skills for ${without.join(", ")}.`);
      return false;
    }
  }
  const tasks = new Map<string, readonly Task[]>();
  const missing: string[] = [];
  for (const scenario of scenarios) {
    const found = await benchmark.readTasks(scenario, dataDir);
    if (found === undefined || (agent.needsTelemetry && !hasTelemetry(found))) {
      missing.push(scenario);
    } else tasks.set(scenario, found);
  }
  if (missing.length > 0) {
    const flags = missing.map((scenario) => `--scenario=${scenario}`).join(" ");
    console.error(`Missing the data of ${missing.join(", ")}. Fetch it with:`);
    console.error(`  pnpm evorca fetch --benchmark=${benchmark.name} ${flags}`);
    return false;
  }
  const rowsOf = (scenario: string) =>
    request.rows?.get(scenario) ?? earlier?.get(scenario)?.rows ?? null;
  for (const [scenario, scenarioTasks] of tasks) {
    const unknown = rowsOf(scenario)?.filter((row) => row >= scenarioTasks.length) ?? [];
    if (unknown.length > 0) {
      const range = `rows 0 to ${scenarioTasks.length - 1}`;
      console.error(`${scenario} has no row ${unknown.join(", ")}. Its tasks are ${range}.`);
      return false;
    }
  }
  const docker = await dockerVersions();
  if (docker === undefined) {
    console.error("Docker is not running. Start Docker Desktop and try again.");
    return false;
  }

  const image = await ensureImage(agent.folder ?? name, agentsDir);
  const agentRecord: AgentRecord = { name, ...agent, image: image.tag, imageId: image.id };
  const adaptation = adaptationOf(modelId);
  const model: ModelSettings | null = agent.needsModel
    ? {
        id: modelId,
        effort: request.effort ?? sameAs?.model?.effort ?? models[modelId].defaultEffort,
        taskBudgetUsd:
          request.taskBudgetUsd ?? sameAs?.model?.taskBudgetUsd ?? runDefaults.taskBudgetUsd,
        upstreamUrl: request.upstreamUrl ?? providers[provider].upstreamUrl,
        prices: models[modelId].prices,
        ...(adaptation === undefined ? {} : { adaptation }),
      }
    : null;
  if (sameAs !== undefined) {
    const seed = recorded === undefined ? undefined : request.seed;
    const problems = [
      ...conflicts(sameAs, { agent: agentRecord, skills: askedSkills, seed, model }),
      ...scenarios.flatMap((scenario) => {
        const record = earlier?.get(scenario);
        if (record === undefined) return [];
        const rows = rowsOf(scenario);
        return conflicts(record, { rows }).map((problem) => `${scenario} ${problem}`);
      }),
    ];
    if (problems.length > 0) {
      console.error(
        recorded === undefined
          ? `Run ${runId} cannot start, because its settings differ from run ${sameAs.runId}:`
          : `Run ${runId} cannot resume with other settings:`,
      );
      for (const problem of problems) console.error(`  ${problem}`);
      return false;
    }
  }
  const budgetUsd = agent.needsModel
    ? (request.budgetUsd ?? sameAs?.budgetUsd ?? runDefaults.budgetUsd)
    : null;
  const seed = recorded?.seed ?? request.seed ?? randomInt(2 ** 32);
  const jobs = request.jobs ?? sameAs?.jobs ?? defaultJobs;
  const git = await gitState(agentsDir);
  const versions = { node: process.version, docker };
  console.log(`Agent ${name}, image ${image.tag}, ${image.id}`);
  console.log(
    series === undefined
      ? `Seed ${seed}. Set EVORCA_SEED=${seed} to repeat this run.`
      : `Seed ${seed}.`,
  );
  console.log(`git ${git.commit}${git.dirty ? " with uncommitted changes" : ""}`);
  console.log(`node ${process.version}, docker ${docker.client}, daemon ${docker.server}`);
  if (model !== null) {
    const budgets = `$${budgetUsd} for the run, $${model.taskBudgetUsd} per task`;
    console.log(`Model ${model.id}, effort ${model.effort}, ${budgets}, via ${model.upstreamUrl}`);
  }
  if (skills?.mode === "learning" && jobs > 1) {
    console.error(
      `The ${name} agent learns skills from one task to the next, so it runs one task at a time. Leave out --jobs.`,
    );
    return false;
  }
  const pace = `${jobs} ${jobs === 1 ? "task" : "tasks"} at a time`;
  const which = series === undefined ? "" : ` ${series.run} of ${series.runs},`;
  console.log(`${recorded === undefined ? "Run" : "Resuming run"}${which} ${runId}, ${pace}.`);
  const memoryMiB = await dockerMemoryMiB();
  if (jobs * agent.resources.memoryMiB > memoryMiB) {
    const asked = `${jobs} tasks at ${agent.resources.memoryMiB} MiB`;
    console.log(`Warning: ${asked} need more than Docker's ${memoryMiB} MiB of memory.`);
  }

  if (request.signal.aborted) return false;
  if (recorded !== undefined) await removeRun(runId);
  const startedAt = new Date().toISOString();
  const plans: ScenarioPlan[] = [];
  for (const [scenario, scenarioTasks] of tasks) {
    const runDir = join(runsDir, scenario, runId);
    const previous = resumed?.get(scenario);
    const rows = rowsOf(scenario);
    const selected =
      rows === null ? scenarioTasks : scenarioTasks.filter((task) => rows.includes(task.row));
    const pending = tasksToRun(selected, previous?.tasks ?? []);
    const pendingRows = new Set(pending.map((task) => task.row));
    const abandoned: { row: number; usage: ModelUsage }[] = [];
    for (const task of pending) {
      const log = await readFile(join(taskDirOf(runDir, task.row), "requests.jsonl"), "utf8").catch(
        () => "",
      );
      if (model !== null && log !== "") {
        abandoned.push({ row: task.row, usage: usageOfLog(log, model.prices.usdPerMTok) });
      }
    }
    const kept = (previous?.tasks ?? []).filter((task) => !pendingRows.has(task.row));
    const record: RunRecord =
      previous === undefined
        ? {
            runId,
            benchmark: benchmark.name,
            scenario,
            series,
            agent: agentRecord,
            ...(skills === undefined ? {} : { skills }),
            seed,
            rows,
            model,
            budgetUsd,
            jobs,
            git,
            pinnedInputs: benchmark.pinnedInputs,
            versions,
            startedAt,
            resumes: [],
            endedAt: null,
            tasks: [],
            abandoned,
            usage: model === null ? null : totalUsage([], abandoned, model),
          }
        : {
            ...previous,
            budgetUsd,
            jobs,
            resumes: [...previous.resumes, { startedAt, git, versions }],
            endedAt: null,
            tasks: kept,
            abandoned: [...previous.abandoned, ...abandoned],
            usage:
              model === null
                ? null
                : totalUsage(kept, [...previous.abandoned, ...abandoned], model),
          };
    await mkdir(runDir, { recursive: true });
    if (skills?.from !== undefined && previous === undefined) {
      const from = skillsDirOf(join(runsDir, scenario, skills.from));
      await cp(from, skillsDirOf(runDir), { recursive: true });
      // The container's user does not own the copies on the host.
      const copies = await readdir(skillsDirOf(runDir), { recursive: true, withFileTypes: true });
      for (const copy of copies) {
        await chmod(join(copy.parentPath, copy.name), copy.isDirectory() ? 0o777 : 0o666);
      }
    }
    await writeJson(join(runDir, "run.json"), record);
    for (const task of pending) {
      await rm(taskDirOf(runDir, task.row), { recursive: true, force: true });
    }
    const feedback =
      skills?.mode === "learning" ? await benchmark.readFeedback(scenario, dataDir) : undefined;
    plans.push({ scenario, selected, feedback, runDir, record });
  }

  request.onRun?.(runId);
  const { signal } = request;
  let sweeper: NodeJS.Timeout | undefined;
  let modelSession: ModelSession | undefined;
  const onStop = () => {
    // A task that was starting when the signal came may start its container after one sweep.
    const sweep = () => void removeRunContainers(runId).catch(() => {});
    sweep();
    sweeper = setInterval(sweep, 1000);
  };
  if (signal.aborted) onStop();
  else signal.addEventListener("abort", onStop, { once: true });
  try {
    if (model !== null && budgetUsd !== null && apiKey !== undefined) {
      const others = [...(runRecords?.values() ?? [])].filter(
        (other) => !plans.some((plan) => plan.scenario === other.scenario),
      );
      const usages = [...plans.map((plan) => plan.record), ...others].map(
        (record) => record.usage ?? noUsage,
      );
      const spent = usages.reduce(
        (sum, usage) => addUsage(sum, usage, model.prices.usdPerMTok),
        noUsage,
      );
      const proxy = await startModelProxy({
        upstreamUrl: model.upstreamUrl,
        apiKey,
        model: model.id,
        effort: model.effort,
        budgetUsd,
        spent,
      });
      const relay = await startRelay(runId, proxy.port).catch((error: unknown) => {
        if (!signal.aborted) console.error(error instanceof Error ? error.message : String(error));
        return undefined;
      });
      modelSession = relay === undefined ? undefined : { settings: model, budgetUsd, proxy, relay };
      if (relay === undefined) {
        await proxy.close();
        return false;
      }
    }
    const session: Session = { benchmark, jobs, dataDir, cacheDir, signal, model: modelSession };
    const scores: Grouped[] = [];
    for (const plan of plans) {
      const scenarioScores = await evaluateScenario(plan, session);
      if (scenarioScores === undefined) return false;
      scores.push(...scenarioScores);
    }
    if (plans.length > 1) {
      console.log("\nAll scenarios:");
      printSummary(summarize(benchmark, scores));
    }
    if (modelSession !== undefined) {
      const { costUsd, requests } = modelSession.proxy.usage();
      const spent = `$${costUsd.toFixed(4)} of the $${modelSession.budgetUsd} budget`;
      console.log(`\nThe run has spent ${spent} on ${requests} model requests.`);
    }
    return true;
  } finally {
    signal.removeEventListener("abort", onStop);
    clearInterval(sweeper);
    if (modelSession !== undefined) await modelSession.proxy.close();
    await removeRun(runId).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`Could not remove the containers and networks of run ${runId}: ${reason}`);
    });
    if (signal.aborted) {
      const resume = `pnpm evorca evaluate --benchmark=${benchmark.name} --resume=${runId}`;
      const what = series === undefined ? "Resume" : `Finish the ${series.runs} runs`;
      console.error(`Stopped. ${what} with: ${resume}`);
    }
  }
}

type Grouped = TaskScore & { readonly group: string | undefined };

/**
 * Runs the tasks of one scenario that `tasksToRun` picks, rewrites `run.json`
 * after each, then scores the run and sets `endedAt`. It returns the scores of
 * the run's rows, each with the group that its task or the scorer gives, or
 * undefined if the session's signal aborts.
 */
async function evaluateScenario(
  { scenario, selected, feedback, runDir, record }: ScenarioPlan,
  session: Session,
): Promise<Grouped[] | undefined> {
  const { benchmark, jobs, dataDir, cacheDir, signal, model } = session;
  const pending = tasksToRun(selected, record.tasks);
  const records = new Map(record.tasks.map((task) => [task.row, task]));
  const done = records.size > 0 ? `, ${records.size} done` : "";
  const folder = relative(process.cwd(), runDir);
  const count = `${selected.length} ${selected.length === 1 ? "task" : "tasks"}`;
  const { series } = record;
  const label = series === undefined ? scenario : `run ${series.run}/${series.runs} ${scenario}`;
  console.log(`\n${scenario}: ${count}${done}, run folder ${folder}`);
  let saving = Promise.resolve();
  const save = (endedAt: string | null) => {
    const tasks = [...records.values()].sort((a, b) => a.row - b.row);
    const usage = model === undefined ? null : totalUsage(tasks, record.abandoned, model.settings);
    const snapshot: RunRecord = { ...record, endedAt, tasks, usage };
    saving = saving.then(() => writeJson(join(runDir, "run.json"), snapshot));
    return saving;
  };

  await runPool(
    pending,
    jobs,
    async (task) => {
      const ran = runTask(task, record, runDir, session, feedback?.[task.row]);
      const taskRecord = await ran.catch((error: unknown) => {
        if (signal.aborted) return undefined;
        throw error;
      });
      if (taskRecord === undefined) return;
      records.set(task.row, taskRecord);
      if (!signal.aborted) {
        const { outcome, seconds, usage } = taskRecord;
        const progress = `${records.size}/${selected.length} ${task.label}`;
        const cost =
          model === undefined || usage === null
            ? ""
            : `, $${usage.costUsd.toFixed(4)}, run $${model.proxy.usage().costUsd.toFixed(4)}`;
        console.log(`${label} ${progress} ${outcome} ${seconds.toFixed(2)} s${cost}`);
      }
      await save(null);
    },
    signal,
  );
  if (signal.aborted) return undefined;

  const predictions = new Map<number, string>();
  for (const { row, outcome } of records.values()) {
    if (outcome !== "answered") continue;
    const text = await readFile(join(taskDirOf(runDir, row), "out", "prediction.json"), "utf8");
    predictions.set(row, text);
  }
  const rows = selected.map((task) => task.row);
  const request = { scenario, rows, predictions, runDir, dataDir, cacheDir };
  const groups = new Map(selected.map((task) => [task.row, task.group]));
  const scored = await benchmark.score(request);
  const scores = scored.tasks.map((score) => ({
    ...score,
    group: score.group ?? groups.get(score.row),
  }));
  const summary = scored.summary ?? summarize(benchmark, scores);
  const entries = scores.map((score) => score.entry);
  await writeFile(join(runDir, "scores.json"), json({ summary, scores: entries }));
  await save(new Date().toISOString());

  const outcomes = Map.groupBy(records.values(), (task) => task.outcome);
  const counts = [...outcomes].map(([outcome, tasks]) => `${tasks.length} ${outcome}`);
  console.log(`\n${scenario}: ${counts.join(", ")}`);
  printSummary(summary);
  if (model !== undefined) {
    const usage = totalUsage([...records.values()], record.abandoned, model.settings);
    const cached = `${Math.round(cacheReadShare(usage) * 100)}% of input from the cache`;
    console.log(`  model   ${usage.requests} requests, $${usage.costUsd.toFixed(4)}, ${cached}`);
  }
  return scores;
}

/**
 * Runs one task in its own container and returns its record. If the agent
 * calls a model, the task gets a token and a network for the time it runs. Its
 * outcome is `budget-exhausted` if the run's budget is spent before it starts,
 * or if the run's budget denies one of its requests, because which running
 * tasks the run's budget cuts short depends on timing. Its outcome is
 * `stopped`, with what it spent, if the session's signal aborts while it runs.
 *
 * @throws Error if the session's signal aborts before the container starts, or
 *   if the relay stopped while the task ran.
 */
async function runTask(
  task: Task,
  { runId, scenario, agent, seed, skills: phase }: RunRecord,
  runDir: string,
  { benchmark, model, signal }: Session,
  feedback: unknown,
): Promise<TaskRecord> {
  const { row, telemetry } = task;
  const label = { [benchmark.labelField]: task.label };
  if (model !== undefined && model.proxy.usage().costUsd >= model.budgetUsd) {
    const outcome = "budget-exhausted";
    return { row, ...label, outcome, exitCode: null, seconds: 0, usage: noUsage };
  }
  const taskDir = taskDirOf(runDir, row);
  await mkdir(taskDir, { recursive: true });
  const candidates = agent.seesCandidates ? { candidates: task.candidates } : {};
  await writeFile(join(taskDir, "task.json"), json({ ...task.brief, ...candidates }));
  const name = `evorca-${runId}-${scenario}-${row}`;
  const feedbackDir =
    phase?.mode === "learning" && feedback !== undefined ? join(taskDir, "feedback") : undefined;
  const skills =
    phase === undefined
      ? undefined
      : { dir: skillsDirOf(runDir), frozen: phase.mode === "frozen", feedbackDir };
  const container = {
    runId,
    name,
    image: agent.imageId,
    agent,
    taskDir,
    telemetry,
    skills,
    seed,
  };
  const stopFeedback =
    feedbackDir === undefined ? () => {} : showAfterAnswer(taskDir, feedbackDir, feedback);
  const logPath = join(taskDir, "log.txt");
  const started = performance.now();
  let exit: Exit | undefined;
  let usage: ModelUsage | null = null;
  let cutByRun = false;
  if (model === undefined) {
    signal.throwIfAborted();
    exit = await runContainer({ ...container, model: undefined }, logPath);
  } else {
    const { settings, proxy, relay } = model;
    const token = proxy.openTask({
      budgetUsd: settings.taskBudgetUsd,
      logPath: join(taskDir, "requests.jsonl"),
    });
    await relay.openNetwork(name);
    try {
      const access = {
        network: name,
        baseUrl: proxyUrl,
        token,
        model: settings.adaptation?.agentModel ?? settings.id,
        effort: settings.effort,
        taskBudgetUsd: settings.taskBudgetUsd,
      };
      signal.throwIfAborted();
      exit = await runContainer({ ...container, model: access }, logPath);
      await relay.assertRunning();
    } catch (error: unknown) {
      if (!signal.aborted) throw error;
    } finally {
      usage = await proxy.closeTask(token);
      // The task's outcome is already known. A network that fails to close stays
      // until the run removes its networks.
      await relay.closeNetwork(name).catch(() => {});
    }
    cutByRun = usage.budgetExhausted && usage.costUsd < settings.taskBudgetUsd;
  }
  stopFeedback();
  const seconds = Math.round(performance.now() - started) / 1000;
  if (signal.aborted || exit === undefined) {
    return { row, ...label, outcome: "stopped", exitCode: null, seconds, usage };
  }
  const prediction = await readFile(join(taskDir, "out", "prediction.json"), "utf8").catch(
    () => undefined,
  );
  const outcome = cutByRun
    ? "budget-exhausted"
    : outcomeOf(exit, prediction, benchmark.isPrediction);
  const exitCode = exit.kind === "exited" ? exit.code : null;
  return { row, ...label, outcome, exitCode, seconds, usage };
}

/**
 * Writes `feedback` to `feedback.json` in `feedbackDir` once the task's
 * `out/prediction.json` exists, and returns a function that stops waiting. The
 * agent writes its prediction when the model submits, before it reflects, so
 * the feedback reaches the model only after its answer.
 */
function showAfterAnswer(taskDir: string, feedbackDir: string, feedback: unknown): () => void {
  const prediction = join(taskDir, "out", "prediction.json");
  const timer = setInterval(() => {
    if (!existsSync(prediction)) return;
    clearInterval(timer);
    void writeJson(join(feedbackDir, "feedback.json"), feedback).catch(() => {});
  }, 250);
  timer.unref();
  return () => clearInterval(timer);
}

/** Removes the run's containers, the relay among them, and then its networks. */
async function removeRun(runId: string): Promise<void> {
  await removeRunContainers(runId);
  await removeRunNetworks(runId);
}

function totalUsage(
  tasks: readonly TaskRecord[],
  abandoned: RunRecord["abandoned"],
  { prices }: ModelSettings,
): ModelUsage {
  const usages = [...tasks.map((task) => task.usage ?? noUsage), ...abandoned.map((a) => a.usage)];
  return usages.reduce((sum, usage) => addUsage(sum, usage, prices.usdPerMTok), noUsage);
}

function newRunId(agent: AgentName): string {
  return `${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}-${agent}`;
}

/** The commit of the checkout that holds `dir`, and whether it has uncommitted changes. */
export async function gitState(dir: string): Promise<GitState> {
  const git = async (...args: string[]) => (await run("git", ["-C", dir, ...args])).stdout.trim();
  return {
    commit: await git("rev-parse", "HEAD"),
    dirty: (await git("status", "--porcelain")) !== "",
  };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
