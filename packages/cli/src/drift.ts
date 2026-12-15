/**
 * `evorca drift`: how far the tool mix of each run drifts from a set of
 * baseline runs, how much of each run's log analysis went through LogLead, and
 * the accuracy, steps, model time, tokens, and cost of each run and task.
 *
 * It reads only what runs store: `run.json`, `scores.json`, and each task's
 * `trajectory.jsonl`. It never reads the telemetry and never scores again. The
 * tool mix and the log steps of a call come from `steps.ts`. Unlike `evorca
 * report`, it compares runs whose agents and settings differ, which is its
 * purpose.
 *
 * @module
 */
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Benchmark } from "./benchmarks.js";
import { printTable } from "./report.js";
import { readRuns, taskDirOf, type RunRecord } from "./runs.js";
import { classify, Session, type LogPaths, type LogUse, type ToolEvent } from "./steps.js";

/**
 * What `evorca drift` knows of a benchmark's logs and scores. `logPaths`
 * matches a path to a log file of its telemetry. `hasLogs` says whether a task
 * of `scenario` with `instruction` has logs at all. `metricsOf` reads a task's
 * entry in `scores.json`.
 */
export type DriftRules = {
  readonly logPaths: LogPaths;
  readonly hasLogs: (scenario: string, instruction: string | undefined) => boolean;
  readonly metricsOf: (entry: unknown) => Readonly<Record<string, number>>;
};

/**
 * The rules of each benchmark. OpenRCA's Telecom has no log files on any day,
 * and Bank and Market have them on every day, as `pinned-telemetry.json` of
 * `@evorca/openrca` lists. An RCAEval case has logs if its instruction lists
 * `logs.parquet` among the available telemetry.
 */
export const driftRules: Readonly<Record<string, DriftRules>> = {
  openrca: {
    logPaths: { logPath: /\/log\/|\blog_(?:service|proxy)\.csv\b/ },
    hasLogs: (scenario) => scenario !== "telecom",
    metricsOf: (entry) => {
      const score = isRecord(entry) && typeof entry.score === "number" ? entry.score : 0;
      return { strict: score === 1 ? 1 : 0, partial: score };
    },
  },
  rcaeval: {
    logPaths: { logPath: /\blogs\.parquet\b/ },
    hasLogs: (_, instruction) =>
      instruction === undefined || /Available telemetry:[^\n]*\blogs\.parquet\b/.test(instruction),
    metricsOf: (entry) => {
      const rank = isRecord(entry) && typeof entry.rank === "number" ? entry.rank : undefined;
      const within = (k: number) => (rank !== undefined && rank <= k ? 1 : 0);
      const avg5 = [1, 2, 3, 4, 5].reduce((sum, k) => sum + within(k), 0) / 5;
      return { "AC@1": within(1), "AC@3": within(3), "AC@5": within(5), "Avg@5": avg5 };
    },
  },
};

/** The log steps of a task or a run, by how each one used the logs. */
export type LogSteps = Readonly<Record<Exclude<LogUse, "none">, number>>;

/**
 * One task of a run. `kinds` counts its investigation's tool calls by kind,
 * `logs` its log steps, and `hasLogs` says whether the task has logs at all.
 * `metrics` is undefined if the run has no `scores.json`.
 */
export type TaskDrift = {
  readonly row: number;
  readonly label: string;
  readonly hasLogs: boolean;
  readonly steps: number;
  readonly kinds: Readonly<Record<string, number>>;
  readonly logs: LogSteps;
  readonly metrics: Readonly<Record<string, number>> | undefined;
  readonly modelSeconds: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
};

/** One run of a scenario, with its tasks in row order. */
export type RunDrift = {
  readonly runId: string;
  readonly agent: string;
  readonly baseline: boolean;
  readonly tasks: readonly TaskDrift[];
};

/**
 * The compliance of `logs`: the share of its log steps that went through the
 * LogLead tools, of those that went through LogLead or read the logs with
 * bash. It is undefined without such steps.
 */
export function compliance(logs: LogSteps): number | undefined {
  const total = logs.loglead + logs.bash;
  return total === 0 ? undefined : logs.loglead / total;
}

/**
 * The Jensen-Shannon divergence of two distributions, given as counts by
 * kind, in bits, so it lies between 0 and 1.
 */
export function jensenShannon(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): number {
  const p = normalize(a);
  const q = normalize(b);
  const kinds = new Set([...Object.keys(p), ...Object.keys(q)]);
  let divergence = 0;
  for (const kind of kinds) {
    const pk = p[kind] ?? 0;
    const qk = q[kind] ?? 0;
    const mk = (pk + qk) / 2;
    if (pk > 0) divergence += (pk / 2) * Math.log2(pk / mk);
    if (qk > 0) divergence += (qk / 2) * Math.log2(qk / mk);
  }
  return Math.max(0, divergence);
}

/** The tool mix of a run: its tasks' counts by kind, added up. */
export function mixOf(run: RunDrift): Record<string, number> {
  const mix: Record<string, number> = {};
  for (const task of run.tasks) {
    for (const [kind, count] of Object.entries(task.kinds)) mix[kind] = (mix[kind] ?? 0) + count;
  }
  return mix;
}

/**
 * Reads the tasks of one run of `scenario` from `runDir`: the tool calls of
 * each task's investigation from its trajectory, and its score and usage from
 * the run's files. A task without a trajectory has no tool calls.
 *
 * @throws Error if a file exists but cannot be parsed.
 */
export async function readRunDrift(
  record: RunRecord,
  runDir: string,
  rules: DriftRules,
  labelField: string,
): Promise<RunDrift["tasks"]> {
  const scores = await readJson(join(runDir, "scores.json"));
  const entries = new Map<number, unknown>();
  if (isRecord(scores) && Array.isArray(scores.scores)) {
    for (const entry of scores.scores) {
      if (isRecord(entry) && typeof entry.row === "number") entries.set(entry.row, entry);
    }
  }
  const tasks: TaskDrift[] = [];
  for (const task of [...record.tasks].sort((a, b) => a.row - b.row)) {
    const path = join(taskDirOf(runDir, task.row), "out", "trajectory.jsonl");
    const text = await readFile(path, "utf8").catch(() => "");
    const session = new Session(rules.logPaths);
    const kinds: Record<string, number> = {};
    const logs = { loglead: 0, bash: 0, code: 0, unknown: 0 };
    let instruction: string | undefined;
    let steps = 0;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const event: unknown = JSON.parse(line);
      if (!isRecord(event)) continue;
      if (event.type === "task" && isRecord(event.task)) {
        const value = event.task.instruction;
        if (typeof value === "string") instruction = value;
      }
      if (event.type !== "tool" || typeof event.name !== "string") continue;
      if (event.step === null || event.name === "submit_answer") continue;
      const step = await classify(event as ToolEvent, session);
      if (event.phase === "reflection") continue;
      steps += 1;
      kinds[step.kind] = (kinds[step.kind] ?? 0) + 1;
      if (step.logs !== "none") logs[step.logs] += 1;
    }
    const entry = entries.get(task.row);
    const usage = task.usage;
    tasks.push({
      row: task.row,
      label: String(task[labelField] ?? task.row),
      hasLogs: rules.hasLogs(record.scenario, instruction),
      steps,
      kinds,
      logs,
      metrics: entry === undefined ? undefined : rules.metricsOf(entry),
      modelSeconds: usage?.modelSeconds ?? 0,
      inputTokens:
        (usage?.inputTokens ?? 0) +
        (usage?.cacheCreation5mInputTokens ?? 0) +
        (usage?.cacheCreation1hInputTokens ?? 0) +
        (usage?.cacheReadInputTokens ?? 0),
      outputTokens: usage?.outputTokens ?? 0,
      costUsd: usage?.costUsd ?? 0,
    });
  }
  return tasks;
}

/**
 * Prints, for each of `scenarios` that the runs cover, the noise floor of the
 * baseline runs, each run's drift, log steps, and results, its tool mix, and
 * each task's log steps and results. `baselineIds` and `runIds` may share
 * runs. Returns false, after saying why, if a run exists in no scenario.
 *
 * @throws Error if a file of a run exists but cannot be parsed.
 */
export async function driftRuns({
  benchmark,
  runsDir,
  scenarios,
  baselineIds,
  runIds,
}: {
  readonly benchmark: Benchmark;
  readonly runsDir: string;
  readonly scenarios: readonly string[];
  readonly baselineIds: readonly string[];
  readonly runIds: readonly string[];
}): Promise<boolean> {
  const rules = driftRules[benchmark.name];
  if (rules === undefined) throw new Error(`evorca drift has no rules for ${benchmark.name}.`);
  const ids = [...new Set([...baselineIds, ...runIds])];
  if (ids.length === 0) {
    console.error("evorca drift needs at least one run or --baseline run.");
    return false;
  }
  const records = new Map<string, Map<string, RunRecord>>();
  for (const runId of ids) records.set(runId, await readRuns(runsDir, runId, scenarios));
  const missing = ids.filter((runId) => records.get(runId)?.size === 0);
  if (missing.length > 0) {
    console.error(`No run ${missing.join(", ")} in ${relative(process.cwd(), runsDir)}.`);
    return false;
  }
  for (const scenario of scenarios) {
    const runs: RunDrift[] = [];
    for (const runId of ids) {
      const record = records.get(runId)?.get(scenario);
      if (record === undefined) continue;
      const runDir = join(runsDir, scenario, runId);
      runs.push({
        runId,
        agent: record.agent.name,
        baseline: baselineIds.includes(runId),
        tasks: await readRunDrift(record, runDir, rules, benchmark.labelField),
      });
    }
    if (runs.length > 0) printScenario(scenario, runs, Object.keys(benchmark.metrics));
  }
  return true;
}

function printScenario(scenario: string, runs: readonly RunDrift[], metrics: readonly string[]) {
  const mixes = new Map(runs.map((run) => [run.runId, mixOf(run)]));
  const baseline = runs.filter((run) => run.baseline);
  const pairs = baseline.flatMap((a, i) =>
    baseline
      .slice(i + 1)
      .map((b) => jensenShannon(mixes.get(a.runId) ?? {}, mixes.get(b.runId) ?? {})),
  );
  const floor =
    pairs.length === 0
      ? "no noise floor, which needs two baseline runs"
      : `noise floor JSD mean ${fixed(mean(pairs))}, max ${fixed(Math.max(...pairs))} over ${pairs.length} pairs`;
  console.log(
    `\n${scenario}: ${runs.length} runs, ${baseline.length} of them baseline (*), ${floor}`,
  );

  console.log("");
  printTable(
    [
      "Run",
      "Agent",
      "Tasks",
      ...metrics,
      "Steps",
      "Model s",
      "Tokens in",
      "Tokens out",
      "Cost $",
      "JSD mean",
      "JSD max",
      "LogLead",
      "Bash",
      "Code",
      "Unknown",
      "Compliance",
    ],
    runs.map((run) => {
      const others = baseline.filter((other) => other.runId !== run.runId);
      const drifts = others.map((other) =>
        jensenShannon(mixes.get(run.runId) ?? {}, mixes.get(other.runId) ?? {}),
      );
      const scored = run.tasks.filter((task) => task.metrics !== undefined);
      const withLogs = run.tasks.filter((task) => task.hasLogs);
      const logs = sumLogs(withLogs);
      const sum = (field: (task: TaskDrift) => number) =>
        run.tasks.reduce((total, task) => total + field(task), 0);
      return [
        `${run.runId}${run.baseline ? " *" : ""}`,
        run.agent,
        String(run.tasks.length),
        ...metrics.map((metric) =>
          scored.length === 0
            ? "-"
            : percent(mean(scored.map((task) => task.metrics?.[metric] ?? 0))),
        ),
        (sum((task) => task.steps) / Math.max(1, run.tasks.length)).toFixed(1),
        sum((task) => task.modelSeconds).toFixed(0),
        String(sum((task) => task.inputTokens)),
        String(sum((task) => task.outputTokens)),
        sum((task) => task.costUsd).toFixed(2),
        drifts.length === 0 ? "-" : fixed(mean(drifts)),
        drifts.length === 0 ? "-" : fixed(Math.max(...drifts)),
        ...logCells(logs, withLogs.length > 0),
      ];
    }),
  );

  const pooled: Record<string, number> = {};
  for (const mix of mixes.values()) {
    for (const [kind, count] of Object.entries(mix)) pooled[kind] = (pooled[kind] ?? 0) + count;
  }
  const kinds = Object.keys(pooled).sort((a, b) => (pooled[b] ?? 0) - (pooled[a] ?? 0));
  console.log("\nTool mix, % of each run's investigation tool calls:\n");
  printTable(
    ["Run", "Calls", ...kinds],
    runs.map((run) => {
      const mix = mixes.get(run.runId) ?? {};
      const total = Object.values(mix).reduce((sum, count) => sum + count, 0);
      return [
        run.runId,
        String(total),
        ...kinds.map((kind) => (total === 0 ? "-" : ((100 * (mix[kind] ?? 0)) / total).toFixed(1))),
      ];
    }),
  );

  console.log("\nTasks:\n");
  printTable(
    [
      "Run",
      "Row",
      "Task",
      ...metrics,
      "Steps",
      "Model s",
      "Tokens in",
      "Tokens out",
      "Cost $",
      "LogLead",
      "Bash",
      "Code",
      "Unknown",
      "Compliance",
    ],
    runs.flatMap((run) =>
      run.tasks.map((task) => [
        run.runId,
        String(task.row),
        task.label,
        ...metrics.map((metric) =>
          task.metrics === undefined ? "-" : percent(task.metrics[metric] ?? 0),
        ),
        String(task.steps),
        task.modelSeconds.toFixed(0),
        String(task.inputTokens),
        String(task.outputTokens),
        task.costUsd.toFixed(2),
        ...logCells(task.logs, task.hasLogs),
      ]),
    ),
  );
}

function logCells(logs: LogSteps, hasLogs: boolean): string[] {
  if (!hasLogs) return ["n/a", "n/a", "n/a", "n/a", "n/a (no logs)"];
  const share = compliance(logs);
  return [
    String(logs.loglead),
    String(logs.bash),
    String(logs.code),
    String(logs.unknown),
    share === undefined ? "-" : percent(share),
  ];
}

function sumLogs(tasks: readonly TaskDrift[]): LogSteps {
  const total = { loglead: 0, bash: 0, code: 0, unknown: 0 };
  for (const task of tasks) {
    for (const use of ["loglead", "bash", "code", "unknown"] as const) total[use] += task.logs[use];
  }
  return total;
}

function normalize(counts: Readonly<Record<string, number>>): Record<string, number> {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (total === 0) return {};
  return Object.fromEntries(Object.entries(counts).map(([kind, count]) => [kind, count / total]));
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function fixed(value: number): string {
  return value.toFixed(4);
}

function percent(fraction: number): string {
  return (fraction * 100).toFixed(1);
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  return text === undefined ? undefined : JSON.parse(text);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
