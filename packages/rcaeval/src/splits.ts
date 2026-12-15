/**
 * The fixed train, validation, and test split of the RCAEval cases.
 *
 * The three cases of a split group, one service and one fault, are repetitions
 * of one injection, so a group always lands in one part. Each RE2 scenario has
 * one group for each of its five services and six faults. Within each fault,
 * one group is in validation, two groups are in train for every other fault in
 * RCAEval's order, `cpu`, `disk`, and `delay`, and one for the others, and the
 * rest are in test. Each part so holds every fault.
 *
 * Which service of a fault takes which part follows the services in name
 * order, and the start moves two services on from one fault to the next. Each
 * service so has one or two groups in validation, one or two in train, and
 * three in test.
 *
 * The split reads the answer key, so only the scoring entry exports it.
 *
 * @module
 */
import { answerKey, faults } from "./catalog.js";
import type { RcaEvalTask } from "./tasks.js";

/** The parts of the split. */
export const splits = ["train", "validation", "test"] as const;

/**
 * One part of the split. A method learns from `train`, tunes on `validation`,
 * and is reported on `test`.
 */
export type Split = (typeof splits)[number];

const servicesPerScenario = 5;

/**
 * The part of the split that `task` belongs to, decided by the service and the
 * fault of its answer.
 *
 * @throws Error if the scenario's answer key has no such case.
 */
export function splitOf(task: Pick<RcaEvalTask, "scenario" | "case">): Split {
  const key = answerKey(task.scenario);
  const answer = key.find((candidate) => candidate.case === task.case);
  if (answer === undefined) throw new Error(`${task.scenario} has no case ${task.case}`);
  const services = [...new Set(key.map(({ service }) => service))].sort();
  const fault = faults.indexOf(answer.fault);
  const place = (services.indexOf(answer.service) + 2 * fault) % servicesPerScenario;
  if (place === 0) return "validation";
  if (place === 1 || (place === 2 && fault % 2 === 0)) return "train";
  return "test";
}
