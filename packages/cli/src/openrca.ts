/**
 * OpenRCA as a benchmark of evorca. A task is a row of a scenario's
 * `query.csv`, labeled by its task index and grouped by its difficulty. An
 * agent sees the scenario's telemetry, and OpenRCA's official evaluator scores
 * its answers, strictly and with partial credit. An agent that learns skills
 * sees the task's scoring points once it has answered. A task's part of the
 * split is the one that `splitOf` of `@evorca/openrca` gives, and a method
 * maximizes the partial score. `evorca reproduce` checks that evorca
 * reproduces the scores in OpenRCA's archive of RCA-Agent predictions.
 *
 * @module
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  difficultyOf,
  openRcaCandidates,
  openRcaScenarios,
  parsePrediction,
  readTasks,
  splitOf,
  writePredictions,
  type OpenRcaScenario,
} from "@evorca/openrca";
import { answerKeyFiles, fetchOpenRcaData } from "@evorca/openrca/dataset";
import {
  evaluatorVersions,
  pinnedInputs,
  readScoringPoints,
  reproduceArchive,
  scoreWithOfficialEvaluator,
  summarize,
  type Mismatch,
  type Stage,
} from "@evorca/openrca/scoring";
import { printSummary, type Benchmark } from "./benchmarks.js";

/**
 * OpenRCA, whose `/task.json` is the task as `readTasks` of `@evorca/openrca`
 * reads it, and whose feedback on a task is `{"scoringPoints": <text>}`.
 */
export const openrca: Benchmark = {
  name: "openrca",
  scenarios: Object.keys(openRcaScenarios),
  groups: { e: "easy", m: "middle", h: "hard" },
  metrics: { strict: "Strict", partial: "Partial" },
  labelField: "taskIndex",
  pinnedInputs,
  fetch: (request) => fetchOpenRcaData({ ...request, scenarios: request.scenarios.map(nameOf) }),
  reproduce: {
    fetch: (request) =>
      fetchOpenRcaData({
        ...request,
        scenarios: request.scenarios.map(nameOf),
        files: answerKeyFiles,
      }),
    check: reproduce,
  },
  async readTasks(scenario, dataDir) {
    const name = nameOf(scenario);
    if (!existsSync(join(dataDir, name, "query.csv"))) return undefined;
    const telemetry = join(dataDir, name, "telemetry");
    return (await readTasks(name, dataDir)).map((task) => ({
      scenario,
      row: task.row,
      label: task.taskIndex,
      group: difficultyOf[task.taskIndex],
      instruction: task.instruction,
      brief: task,
      candidates: openRcaCandidates[name],
      telemetry,
    }));
  },
  async readFeedback(scenario, dataDir) {
    const points = await readScoringPoints(nameOf(scenario), dataDir);
    return points.map((scoringPoints) => ({ scoringPoints }));
  },
  isPrediction: (text) => parsePrediction(text) !== undefined,
  async score({ scenario, rows, predictions, runDir, dataDir, cacheDir }) {
    const name = nameOf(scenario);
    const diagnoses = new Map(
      [...predictions].map(([row, text]) => [row, parsePrediction(text) ?? []]),
    );
    const predictionsPath = join(runDir, "predictions.csv");
    await writeFile(predictionsPath, writePredictions(await readTasks(name, dataDir), diagnoses));
    const scores = await scoreWithOfficialEvaluator({
      predictionsPath,
      scenario: name,
      dataDir,
      cacheDir,
    });
    return {
      tasks: scores
        .filter((score) => rows.includes(score.row))
        .map((entry) => ({
          row: entry.row,
          metrics: { strict: entry.score === 1 ? 1 : 0, partial: entry.score },
          entry,
        })),
    };
  },
  split: {
    partOf: ({ scenario, instruction }) => splitOf({ scenario: nameOf(scenario), instruction }),
    metric: "partial",
  },
};

/**
 * Reproduces the archive scores of `scenarios`, prints the report, and returns
 * whether every score matches.
 *
 * @throws Error if `evaluatorVersions` or `reproduceArchive` fails.
 */
async function reproduce({
  scenarios,
  dataDir,
  cacheDir,
}: {
  readonly scenarios: readonly string[];
  readonly dataDir: string;
  readonly cacheDir: string;
}): Promise<boolean> {
  const { uv, python } = await evaluatorVersions(cacheDir);
  const results = await Array.fromAsync(scenarios.map(nameOf), async (scenario) => ({
    scenario,
    ...(await reproduceArchive({ scenario, dataDir, cacheDir })),
  }));
  const mismatches = results.flatMap((result) => [
    ...result.published.mismatches,
    ...result.roundTripped.mismatches,
  ]);

  console.log(`OpenRCA ${pinnedInputs.repository} at ${pinnedInputs.commit}`);
  for (const [name, archive] of Object.entries(pinnedInputs.driveArchives)) {
    console.log(`Drive ${name} archive ${archive.driveId}, ${archive.bytes} bytes`);
  }
  for (const [file, sha256] of Object.entries(pinnedInputs.answerKeySha256)) {
    console.log(`sha256 ${sha256}  ${file}`);
  }
  console.log(`node ${process.version}, ${uv}, ${python}`);
  for (const { scenario, tasks, published, roundTripped } of results) {
    const stages = `stage 1 ${matched(published, tasks)}, stage 2 ${matched(roundTripped, tasks)}`;
    console.log(`\n${scenario}: ${tasks} rows, ${stages}`);
    printSummary(summarize(roundTripped.scores));
    for (const mismatch of [...published.mismatches, ...roundTripped.mismatches]) {
      printMismatch(mismatch);
    }
  }
  console.log("\nAll scenarios:");
  printSummary(summarize(results.flatMap((result) => result.roundTripped.scores)));
  console.log(
    mismatches.length === 0
      ? "\nAll scores match the archive."
      : `\n${mismatches.length} mismatches.`,
  );
  return mismatches.length === 0;
}

function nameOf(scenario: string): OpenRcaScenario {
  if (!isOpenRcaScenario(scenario)) throw new Error(`OpenRCA has no scenario ${scenario}.`);
  return scenario;
}

function isOpenRcaScenario(scenario: string): scenario is OpenRcaScenario {
  return Object.hasOwn(openRcaScenarios, scenario);
}

function matched(stage: Stage, tasks: number): string {
  return `${stage.scores.length - stage.mismatches.length}/${tasks} match`;
}

function printMismatch({ stage, row, taskIndex, score, archived, prediction }: Mismatch) {
  const scores = `archive ${archived.score}, ours ${score}`;
  console.log(`  mismatch stage ${stage} row ${row} ${taskIndex}: ${scores}`);
  console.log(`    archive prediction: ${JSON.stringify(archived.prediction)}`);
  console.log(`    our prediction:     ${JSON.stringify(prediction)}`);
}
