/**
 * Reads OpenRCA tasks from each scenario's `query.csv`.
 *
 * A `query.csv` row holds a task index, the instruction for the agent, and the
 * scoring points that grade the answer. A task leaves out the scoring points,
 * so an agent that reads tasks never sees the answers.
 *
 * @module
 */
import { readFile } from "node:fs/promises";
import { parseCsv } from "./csv.js";
import { scenarioPath, type OpenRcaScenario } from "./scenarios.js";

const taskIndices = ["task_1", "task_2", "task_3", "task_4", "task_5", "task_6", "task_7"] as const;

/**
 * The kind of an OpenRCA task, which decides the root cause fields an answer
 * needs. `task_1` asks for the datetime, `task_2` for the reason, and `task_3`
 * for the component. `task_4` to `task_6` ask for two of them, and `task_7`
 * asks for all three.
 */
export type TaskIndex = (typeof taskIndices)[number];

/**
 * An OpenRCA difficulty. As in `main/evaluate.py`, `task_1` to `task_3` are easy,
 * `task_4` to `task_6` are middle, and `task_7` is hard.
 */
export type Difficulty = "easy" | "middle" | "hard";

/** The difficulty of each task index. */
export const difficultyOf: Readonly<Record<TaskIndex, Difficulty>> = {
  task_1: "easy",
  task_2: "easy",
  task_3: "easy",
  task_4: "middle",
  task_5: "middle",
  task_6: "middle",
  task_7: "hard",
};

/**
 * One OpenRCA task, without its scoring points. `row` is the zero-based row of
 * the task in `query.csv`, and a prediction file answers the task on the same
 * row. `instruction` tells the agent the time range and the number of failures.
 */
export type OpenRcaTask = {
  readonly scenario: OpenRcaScenario;
  readonly row: number;
  readonly taskIndex: TaskIndex;
  readonly instruction: string;
};

/**
 * Reads the scoring points of the tasks in `<dataDir>/<scenario>/query.csv`,
 * one text per row, in file order. They state the true root causes, so they
 * must reach an agent only after it has answered the task.
 *
 * @throws Error if `query.csv` cannot be read or lacks a column of {@link readTasks}.
 */
export async function readScoringPoints(
  scenario: OpenRcaScenario,
  dataDir: string,
): Promise<string[]> {
  const text = await readFile(scenarioPath(dataDir, scenario, "query.csv"), "utf8");
  return parseCsv(text, ["task_index", "instruction", "scoring_points"]).map(
    (record) => record.scoring_points,
  );
}

/**
 * Parses the text of a `task_index` field.
 *
 * @throws Error if `value` is not one of `task_1` to `task_7`.
 */
export function parseTaskIndex(value: string): TaskIndex {
  const taskIndex = taskIndices.find((candidate) => candidate === value);
  if (taskIndex === undefined) throw new Error(`Unknown OpenRCA task index: ${value}`);
  return taskIndex;
}

/**
 * Reads the tasks in `<dataDir>/<scenario>/query.csv`, one per row, in file order.
 *
 * @throws Error if `query.csv` cannot be read, lacks the `task_index`,
 *   `instruction`, or `scoring_points` column, or holds an unknown task index.
 */
export async function readTasks(
  scenario: OpenRcaScenario,
  dataDir: string,
): Promise<OpenRcaTask[]> {
  const text = await readFile(scenarioPath(dataDir, scenario, "query.csv"), "utf8");
  return parseCsv(text, ["task_index", "instruction", "scoring_points"]).map((record, row) => ({
    scenario,
    row,
    taskIndex: parseTaskIndex(record.task_index),
    instruction: record.instruction,
  }));
}
