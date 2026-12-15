/**
 * RCAEval as a benchmark of evorca. A task is a case of an RE2 scenario. Its
 * row is its place among the scenario's cases in case id order, and its label
 * is its case id, which comes from the case's telemetry and not from its
 * answer. An agent sees the case's folder at `/data`, and RCAEval's own
 * evaluator scores its ranking of the candidate services at the service level.
 * An agent that learns skills sees the case's root cause once it has answered.
 *
 * A case's fault is part of its answer, so no task has a group before the run.
 * The evaluator gives the fault of each case, and its own totals over the
 * run's cases and over each fault are the run's summary.
 *
 * A task's part of the split is the one that `splitOf` of
 * `@evorca/rcaeval/scoring` gives its case, and a method maximizes Avg@5.
 *
 * @module
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  casePath,
  parsePrediction,
  rcaEvalScenarios,
  readTasks,
  writePredictions,
  type CaseId,
  type RcaEvalScenario,
} from "@evorca/rcaeval";
import { fetchRcaEvalData } from "@evorca/rcaeval/dataset";
import {
  answerKey,
  faults,
  pinnedInputs,
  scoreWithOfficialEvaluator,
  splitOf,
  type Score,
} from "@evorca/rcaeval/scoring";
import type { Accuracy, Benchmark, FetchRequest, FileProgress } from "./benchmarks.js";

/**
 * RCAEval, whose `/task.json` is the task as `readTasks` of `@evorca/rcaeval`
 * reads it. The answer is `{"ranking": [...]}`, the most likely root cause
 * service first. The feedback on a task is its root cause,
 * `{"service": <service>, "fault": <fault>}`.
 */
export const rcaeval: Benchmark = {
  name: "rcaeval",
  scenarios: Object.keys(rcaEvalScenarios),
  groups: Object.fromEntries(faults.map((fault) => [fault, fault])),
  metrics: { "AC@1": "AC@1", "AC@3": "AC@3", "AC@5": "AC@5", "Avg@5": "Avg@5" },
  labelField: "case",
  pinnedInputs,
  fetch: fetchCases,
  async readTasks(scenario, dataDir) {
    const name = nameOf(scenario);
    const cases = casesOf(name);
    const onDisk = cases.every((id) =>
      ["inject_time.txt", "metrics.parquet"].every((file) =>
        existsSync(join(casePath(dataDir, name, id), file)),
      ),
    );
    if (!onDisk) return undefined;
    const tasks = (await readTasks(name, dataDir)).filter((task) => cases.includes(task.case));
    return tasks.map(({ candidates, ...brief }, row) => ({
      scenario,
      row,
      label: brief.case,
      group: undefined,
      instruction: brief.instruction,
      brief,
      candidates,
      telemetry: casePath(dataDir, name, brief.case),
    }));
  },
  async readFeedback(scenario) {
    return answerKey(nameOf(scenario)).map(({ service, fault }) => ({ service, fault }));
  },
  isPrediction: (text) => parsePrediction(text) !== undefined,
  async score({ scenario, rows, predictions, runDir, dataDir, cacheDir }) {
    const name = nameOf(scenario);
    const cases = casesOf(name);
    const caseOf = (row: number) => {
      const id = cases[row];
      if (id === undefined) throw new Error(`${scenario} has no row ${row}.`);
      return id;
    };
    const rankings = new Map(
      [...predictions].map(([row, text]) => [
        caseOf(row),
        parsePrediction(text) ?? { ranking: [] },
      ]),
    );
    const predictionsPath = join(runDir, "predictions.jsonl");
    await writeFile(predictionsPath, writePredictions(rankings));
    const score = await scoreWithOfficialEvaluator({
      predictionsPath,
      scenario: name,
      dataDir,
      cacheDir,
      cases: rows.map(caseOf),
    });
    return {
      tasks: score.cases.map(({ case: id, fault, rank }) => {
        const row = cases.indexOf(id);
        const entry = { row, case: id, fault, rank: rank ?? null };
        return { row, group: fault, metrics: metricsOf(rank), entry };
      }),
      summary: {
        ...Object.fromEntries(faults.map((fault) => [fault, accuracyOf(score.byFault[fault])])),
        total: accuracyOf(score.total),
      },
    };
  },
  split: {
    partOf({ scenario, label }) {
      const name = nameOf(scenario);
      const id = casesOf(name).find((candidate) => candidate === label);
      if (id === undefined) throw new Error(`${scenario} has no case ${label}.`);
      return splitOf({ scenario: name, case: id });
    },
    metric: "Avg@5",
  },
};

async function* fetchCases({
  scenarios,
  dataDir,
  localArchives,
}: FetchRequest): AsyncGenerator<FileProgress> {
  const [archive] = localArchives;
  if (archive !== undefined) {
    throw new Error(
      `${archive} is not an RCAEval archive. RCAEval's files come from Hugging Face.`,
    );
  }
  yield* fetchRcaEvalData({ scenarios: scenarios.map(nameOf), dataDir });
}

function casesOf(scenario: RcaEvalScenario): CaseId[] {
  return answerKey(scenario).map((answer) => answer.case);
}

function metricsOf(rank: number | undefined): Record<string, number> {
  const within = (k: number) => (rank !== undefined && rank <= k ? 1 : 0);
  const avg5 = [1, 2, 3, 4, 5].reduce((sum, k) => sum + within(k), 0) / 5;
  return { "AC@1": within(1), "AC@3": within(3), "AC@5": within(5), "Avg@5": avg5 };
}

function accuracyOf(accuracy: Score["total"] | undefined): Accuracy {
  return {
    tasks: accuracy?.cases ?? 0,
    "AC@1": accuracy?.ac1 ?? 0,
    "AC@3": accuracy?.ac3 ?? 0,
    "AC@5": accuracy?.ac5 ?? 0,
    "Avg@5": accuracy?.avg5 ?? 0,
  };
}

function nameOf(scenario: string): RcaEvalScenario {
  if (!isRcaEvalScenario(scenario)) throw new Error(`RCAEval has no scenario ${scenario}.`);
  return scenario;
}

function isRcaEvalScenario(scenario: string): scenario is RcaEvalScenario {
  return Object.hasOwn(rcaEvalScenarios, scenario);
}
