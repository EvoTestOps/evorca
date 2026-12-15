/**
 * What a benchmark gives evorca: its scenarios and how to fetch them, the tasks
 * of each scenario, what an agent reads for a task, what an agent that learns
 * sees of a task once it answers, how to score the agent's answers, and, if
 * the benchmark has one, its split of the tasks into train, validation, and
 * test. `evorca evaluate`, `evorca report`, `evorca watch`, and the
 * `/benchmark` picker run every benchmark through a {@link Benchmark}, and the
 * `benchmarks` table in `main.ts` names each one.
 *
 * A benchmark scores each task with a value from 0 to 1 for each of its
 * metrics. A {@link Summary} holds the mean of each metric over each group of
 * tasks and over all tasks, unless the benchmark's scorer gives its own, and
 * `scores.json`, the reports, and the views show it.
 *
 * @module
 */
import { existsSync } from "node:fs";

/**
 * One step of a fetch for the file at `path`: the file is `present`, or the
 * fetch starts `fetching` it, or it has `fetched` it. `bytes` and `sha256` are
 * the pinned values, which a present or fetched file matches.
 */
export type FileProgress = {
  readonly status: "present" | "fetching" | "fetched";
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
};

/**
 * What a fetch gets: the scenarios, the folder of the benchmark's data, and the
 * dataset archives on disk to read instead of downloading them.
 */
export type FetchRequest = {
  readonly scenarios: readonly string[];
  readonly dataDir: string;
  readonly localArchives: readonly string[];
};

/**
 * One task of a scenario. `row` is its place in the scenario's list of tasks,
 * counted from 0, which `--rows`, `run.json`, and the task's folder use.
 * `label` names it on one line. `group`, if any, is the group of tasks that the
 * picker chooses together and that a summary breaks down by. `instruction` is
 * what the agent must find. The agent reads `brief` at `/task.json`, with
 * `candidates` added if the agent sees the candidates, and it reads the
 * `telemetry` folder at `/data` if it needs telemetry. No field holds the
 * answer.
 */
export type Task = {
  readonly scenario: string;
  readonly row: number;
  readonly label: string;
  readonly group: string | undefined;
  readonly instruction: string;
  readonly brief: Readonly<Record<string, unknown>>;
  readonly candidates: unknown;
  readonly telemetry: string;
};

/**
 * What `score` gets: the scenario, the rows of the run, the text of
 * `/out/prediction.json` of each task that the agent answered, by row, and the
 * folders of the run, of the benchmark's data, and of the scorer's cache.
 */
export type ScoreRequest = {
  readonly scenario: string;
  readonly rows: readonly number[];
  readonly predictions: ReadonlyMap<number, string>;
  readonly runDir: string;
  readonly dataDir: string;
  readonly cacheDir: string;
};

/**
 * The score of the task on `row`: the value of each metric, and `entry`, which
 * `scores.json` lists for the task. `group` is the task's group if the scorer
 * knows it and the task does not, as when the group comes from the answer.
 */
export type TaskScore = {
  readonly row: number;
  readonly metrics: Readonly<Record<string, number>>;
  readonly entry: unknown;
  readonly group?: string;
};

/**
 * The scores of a run: the score of each of its rows, in row order, and the
 * scorer's own `summary` of them, if it has one.
 */
export type Scores = {
  readonly tasks: readonly TaskScore[];
  readonly summary?: Summary;
};

/** The parts of a benchmark's split, in the order that a method uses them. */
export const splitParts = ["train", "validation", "test"] as const;

/**
 * One part of a benchmark's split. A method learns from `train`, chooses on
 * `validation`, and is reported on `test`.
 */
export type SplitPart = (typeof splitParts)[number];

/** The number of `tasks` in a set, and the mean of each metric over them. */
export type Accuracy = { readonly tasks: number } & Readonly<Record<string, number>>;

/** The accuracy of each group of tasks, in the order of the benchmark's groups, and of all of them. */
export type Summary = Readonly<Record<string, Accuracy>> & { readonly total: Accuracy };

/**
 * A benchmark. `name` is what `--benchmark` takes, and it names the folders of
 * the benchmark's data and runs. `scenarios` lists the scenarios in the order
 * that the commands and the picker use. `groups` gives the group of tasks that
 * each key of the picker chooses, in the order that a summary lists them. A
 * benchmark whose groups come from its answers leaves the group of each task
 * undefined, so its keys choose no task, and its scorer gives the groups.
 * `metrics` gives the title of each metric. `labelField` is the field of a
 * task's record in `run.json` that holds the task's label. `pinnedInputs` is
 * what `run.json` records of the pinned data and scorer.
 *
 * `fetch` gets the data of the scenarios that is not on disk yet. A benchmark
 * that publishes scores has `reproduce`: its `fetch` gets what its `check`
 * reads, and `check` prints whether evorca reproduces every published score
 * and returns it.
 *
 * `readTasks` returns the tasks of a scenario in row order, or undefined while
 * they are not on disk. `readFeedback` returns the feedback on each task of a
 * scenario in row order, the JSON that an agent that learns skills reads at
 * `/feedback/feedback.json` once it has answered the task. The feedback states
 * the answer, so it is not part of a {@link Task}. `isPrediction` says whether
 * the text of `/out/prediction.json` is a prediction. `score` scores the
 * predictions of a run and returns its {@link Scores}. A task without a
 * prediction scores as an empty answer.
 *
 * `split`, if the benchmark has one, is what a method that learns from tasks
 * needs: `partOf` gives the {@link SplitPart} of a task, and `metric`, a key of
 * `metrics`, is the score of a task that the method maximizes.
 */
export type Benchmark = {
  readonly name: string;
  readonly scenarios: readonly string[];
  readonly groups: Readonly<Record<string, string>>;
  readonly metrics: Readonly<Record<string, string>>;
  readonly labelField: string;
  readonly pinnedInputs: unknown;
  readonly fetch: (request: FetchRequest) => AsyncIterable<FileProgress>;
  readonly reproduce?: {
    readonly fetch: (request: FetchRequest) => AsyncIterable<FileProgress>;
    readonly check: (request: {
      readonly scenarios: readonly string[];
      readonly dataDir: string;
      readonly cacheDir: string;
    }) => Promise<boolean>;
  };
  readonly readTasks: (scenario: string, dataDir: string) => Promise<readonly Task[] | undefined>;
  readonly readFeedback: (scenario: string, dataDir: string) => Promise<readonly unknown[]>;
  readonly isPrediction: (text: string) => boolean;
  readonly score: (request: ScoreRequest) => Promise<Scores>;
  readonly split?: {
    readonly partOf: (task: Task) => SplitPart;
    readonly metric: string;
  };
};

/** Whether the telemetry of every task of `tasks` is on disk, and false for no tasks. */
export function hasTelemetry(tasks: readonly Task[]): boolean {
  return tasks.length > 0 && tasks.every((task) => existsSync(task.telemetry));
}

/**
 * The accuracy of each of the benchmark's groups and of all of `scores`, each
 * score in the group of its task. A set without tasks has a mean of 0.
 */
export function summarize(
  { groups, metrics }: Pick<Benchmark, "groups" | "metrics">,
  scores: readonly {
    readonly group: string | undefined;
    readonly metrics: Readonly<Record<string, number>>;
  }[],
): Summary {
  const accuracy = (some: typeof scores): Accuracy => ({
    tasks: some.length,
    ...Object.fromEntries(
      Object.keys(metrics).map((metric) => {
        const sum = some.reduce((total, score) => total + (score.metrics[metric] ?? 0), 0);
        return [metric, some.length === 0 ? 0 : sum / some.length];
      }),
    ),
  });
  return {
    ...Object.fromEntries(
      Object.values(groups).map((group) => [
        group,
        accuracy(scores.filter((score) => score.group === group)),
      ]),
    ),
    total: accuracy(scores),
  };
}

/** The metrics of `accuracy` with their means, in order. */
export function metricsOf(accuracy: Accuracy): [metric: string, mean: number][] {
  return Object.entries(accuracy).filter(([field]) => field !== "tasks");
}

/** Prints a line for each group of `summary`, with its number of tasks and the mean of each metric. */
export function printSummary(summary: Summary): void {
  for (const [group, accuracy] of Object.entries(summary)) {
    const counts = `${group.padEnd(7)} ${String(accuracy.tasks).padStart(4)} tasks`;
    const means = metricsOf(accuracy).map(([metric, mean]) => `  ${metric} ${percent(mean)}`);
    console.log(`  ${counts}${means.join("")}`);
  }
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`.padStart(7);
}
