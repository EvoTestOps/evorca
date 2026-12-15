/**
 * Scores predictions with RCAEval's own evaluator, `rcaeval-agent evaluate`,
 * in the Python environment that `evaluator/uv.lock` pins. The first call
 * creates the environment in `<cacheDir>/rcaeval/venv/`, and later calls reuse
 * it. The evaluator reads the answers from the file that `rcaeval-agent export`
 * writes next to a task view, so each call writes that file from the answer key
 * and the candidates in each case's directory.
 *
 * @module
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isFault, pinnedCases, type Answer, type Fault } from "../catalog.js";
import { readCase, type CaseView } from "../cases.js";
import { casePath, isCaseId, type CaseId, type RcaEvalScenario } from "../scenarios.js";
import { removeOnDispose } from "../temp.js";

const run = promisify(execFile);

const evaluatorProject = fileURLToPath(new URL("../../evaluator/", import.meta.url));

// The metric that RCAEval scores each RE2 fault against, from `fault_to_indicator`.
const indicatorOf: Readonly<Record<Fault, string>> = {
  cpu: "cpu",
  mem: "mem",
  disk: "diskio",
  socket: "socket",
  delay: "latency",
  loss: "latency",
};

/**
 * The service-level accuracy over a set of `cases`. `ac1`, `ac3`, and `ac5` are
 * the shares of cases whose root cause service is in the top 1, 3, and 5 of
 * the ranking. `avg5` is the mean of AC@1 to AC@5.
 */
export type Accuracy = {
  readonly cases: number;
  readonly ac1: number;
  readonly ac3: number;
  readonly ac5: number;
  readonly avg5: number;
};

/**
 * The evaluator's result for one case: the position of the root cause service
 * in the ranking from 1, or undefined if the ranking does not name it.
 */
export type ScoredCase = {
  readonly case: CaseId;
  readonly fault: Fault;
  readonly rank: number | undefined;
};

/**
 * The scores of a predictions file. `predicted` counts the cases with a line in
 * the file. `total` is the accuracy over every scored case, and `byFault` over
 * the scored cases of each fault, for each fault that they have.
 */
export type Score = {
  readonly predicted: number;
  readonly total: Accuracy;
  readonly byFault: Readonly<Partial<Record<Fault, Accuracy>>>;
  readonly cases: readonly ScoredCase[];
};

/**
 * Scores the predictions file at `predictionsPath`, as `writePredictions`
 * writes it, against the cases `cases` of `scenario`, or against every case of
 * `scenario` without `cases`. A case without a line in the file counts as a
 * miss.
 *
 * @throws Error with the evaluator's output if the evaluator rejects the file,
 *   such as for a line with a case id that it does not score, if `cases` names
 *   a case that `scenario` does not have, or if a case's directory in `dataDir`
 *   cannot be read.
 */
export async function scoreWithOfficialEvaluator({
  predictionsPath,
  scenario,
  dataDir,
  cacheDir,
  cases,
}: {
  readonly predictionsPath: string;
  readonly scenario: RcaEvalScenario;
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly cases?: readonly CaseId[];
}): Promise<Score> {
  const pinned = pinnedCases(scenario);
  const unknown = cases?.filter((id) => !pinned.some((known) => known.case === id)) ?? [];
  if (unknown.length > 0) throw new Error(`${scenario} has no case ${unknown.join(", ")}`);
  const scored =
    cases === undefined ? pinned : pinned.filter((known) => cases.includes(known.case));
  const answers = await Promise.all(
    scored.map(async (answer) =>
      officialAnswer(scenario, answer, await readCase(casePath(dataDir, scenario, answer.case))),
    ),
  );
  await using work = removeOnDispose(await mkdtemp(join(tmpdir(), "evorca-rcaeval-")));
  const answersPath = join(work.path, "answers.jsonl");
  const summaryPath = join(work.path, "summary.json");
  const casesPath = join(work.path, "cases.jsonl");
  await writeFile(answersPath, answers.map((answer) => `${JSON.stringify(answer)}\n`).join(""));
  await run(
    "uv",
    [
      ...["run", "--frozen", "--project", evaluatorProject, "python", "-m", "RCAEval.agent"],
      ...["evaluate", "--answers", answersPath, "--predictions", resolve(predictionsPath)],
      ...["--json-out", summaryPath, "--per-case-out", casesPath],
    ],
    { cwd: work.path, env: { ...process.env, UV_PROJECT_ENVIRONMENT: venvOf(cacheDir) } },
  );
  const summary: unknown = JSON.parse(await readFile(summaryPath, "utf8"));
  const lines = (await readFile(casesPath, "utf8")).split("\n").filter((line) => line !== "");
  return parseScore(
    scenario,
    summary,
    lines.map((line): unknown => JSON.parse(line)),
  );
}

/**
 * The line of RCAEval's answers file for one case, as `rcaeval-agent export`
 * writes it. Only the chance level that the evaluator reports next to the
 * accuracy reads the candidate counts.
 */
export function officialAnswer(scenario: RcaEvalScenario, answer: Answer, view: CaseView) {
  const indicator = indicatorOf[answer.fault];
  return {
    case_id: answer.case,
    dataset: scenario,
    source: `${answer.group}/${answer.repetition}`,
    service: answer.service,
    fault: answer.fault,
    indicator,
    answer_in_candidates: view.services.includes(answer.service),
    indicator_in_candidates: view.indicators.some((name) => {
      const [service, metric = "unknown"] = name.split("_");
      return service === answer.service && metric === indicator;
    }),
    n_candidate_services: view.services.length,
    n_candidate_indicators: view.indicators.length,
  };
}

function venvOf(cacheDir: string): string {
  return resolve(cacheDir, "rcaeval", "venv");
}

function parseScore(scenario: RcaEvalScenario, summary: unknown, cases: unknown[]): Score {
  const source = "The evaluator's summary";
  const { n_predicted: predicted, service, service_by_fault: byFault } = record(summary, source);
  return {
    predicted: count(predicted, `${source}: n_predicted`),
    total: accuracyOf(service, `${source}: service`),
    byFault: Object.fromEntries(
      Object.entries(record(byFault, source)).map(([fault, accuracy]) => {
        if (!isFault(fault)) throw new Error(`${source}: service_by_fault.${fault}`);
        return [fault, accuracyOf(accuracy, `${source}: service_by_fault.${fault}`)];
      }),
    ),
    cases: cases.map((value, row) => {
      const where = `The evaluator's result for case ${row}`;
      const { case_id: id, fault, service_rank: rank } = record(value, where);
      if (typeof id !== "string" || !isCaseId(scenario, id)) throw new Error(`${where}: case_id`);
      if (!isFault(fault)) throw new Error(`${where}: fault`);
      return { case: id, fault, rank: rank === null ? undefined : count(rank, where) };
    }),
  };
}

function accuracyOf(value: unknown, source: string): Accuracy {
  const { n, "AC@1": ac1, "AC@3": ac3, "AC@5": ac5, "Avg@5": avg5 } = record(value, source);
  return {
    cases: count(n, `${source}.n`),
    ac1: share(ac1, `${source}.AC@1`),
    ac3: share(ac3, `${source}.AC@3`),
    ac5: share(ac5, `${source}.AC@5`),
    avg5: share(avg5, `${source}.Avg@5`),
  };
}

function record(value: unknown, source: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${source} is not an object`);
  }
  return value as Record<string, unknown>;
}

function count(value: unknown, source: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${source} is not a count`);
  }
  return value;
}

function share(value: unknown, source: string): number {
  if (typeof value !== "number" || value < 0 || value > 1) {
    throw new Error(`${source} is not a number from 0 to 1`);
  }
  return value;
}
