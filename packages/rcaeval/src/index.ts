/**
 * The `@evorca/rcaeval` entry, for an agent runner. It names the RCAEval
 * scenarios, finds the directory of each case, reads the tasks, parses an
 * agent's ranking, and writes the predictions file.
 *
 * It exposes nothing from the answer key, so an agent that imports it cannot
 * read the answers through it. Scoring has its own entry,
 * `@evorca/rcaeval/scoring`.
 *
 * @module
 */
export { parsePrediction, writePredictions } from "./prediction.js";
export type { Prediction } from "./prediction.js";
export { casePath, rcaEvalScenarios } from "./scenarios.js";
export type { CaseId, RcaEvalScenario } from "./scenarios.js";
export { readTasks } from "./tasks.js";
export type { Candidates, RcaEvalTask } from "./tasks.js";
