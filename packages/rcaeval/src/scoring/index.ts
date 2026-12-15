/**
 * The `@evorca/rcaeval/scoring` entry, for a scorer. It holds the answer key,
 * with the split group of each case, gives the train, validation, or test part
 * of each case, and scores predictions with RCAEval's own evaluator.
 *
 * An agent runner imports `@evorca/rcaeval` instead, which exposes nothing from
 * the answer key.
 *
 * @module
 */
export { answerKey, faults } from "../catalog.js";
export type { Answer, Fault, SplitGroup } from "../catalog.js";
export { pinnedInputs } from "../pinned.js";
export { splitOf, splits } from "../splits.js";
export type { Split } from "../splits.js";
export { scoreWithOfficialEvaluator } from "./evaluator.js";
export type { Accuracy, Score, ScoredCase } from "./evaluator.js";
