/**
 * The fixed train, validation, and test split of the OpenRCA tasks.
 *
 * A task belongs to the part that the start of its time window falls in. The
 * window is the date and time range in the task's instruction. Tasks that share
 * a window ask about the same failure, so they always land in the same part.
 *
 * @module
 */
import { parseOpenRcaDatetime } from "./datetime.js";
import type { OpenRcaScenario } from "./scenarios.js";
import type { OpenRcaTask } from "./tasks.js";

/** The parts of the split, in time order. */
export const splits = ["train", "validation", "test"] as const;

/**
 * One part of the split. A method learns from `train`, tunes on `validation`,
 * and is reported on `test`.
 */
export type Split = (typeof splits)[number];

/**
 * The OpenRCA datetime at which each scenario's validation and test parts
 * begin. A window that starts before `validation` is in train.
 */
const partStarts: Readonly<Record<OpenRcaScenario, Record<"validation" | "test", string>>> = {
  telecom: { validation: "2020-05-24 00:00:00", test: "2020-05-26 00:00:00" },
  bank: { validation: "2021-03-08 00:00:00", test: "2021-03-10 00:00:00" },
  "market-cloudbed-1": { validation: "2022-03-20 19:00:00", test: "2022-03-21 00:00:00" },
  "market-cloudbed-2": { validation: "2022-03-20 19:00:00", test: "2022-03-21 00:00:00" },
};

const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const startDate = `(${months.join("|")}) (\\d{1,2}), (\\d{4})`;
const endDate = `(?:${months.join("|")}) \\d{1,2}, \\d{4}`;
const lead = [
  "from",
  "between",
  "between the time range of",
  "during the time range from",
  "during the time range of",
  "within the time range from",
  "within the time range of",
].join("|");
const windowPattern = new RegExp(
  `${startDate}, (?:${lead}) (\\d{2}:\\d{2}) (?:to|and) (?:${endDate}, (?:at )?)?\\d{2}:\\d{2}`,
);

/**
 * Parses the start of the time window in an OpenRCA instruction, such as
 * `2021-03-06 23:30:00` for `March 6, 2021, from 23:30 to March 7, 2021, at
 * 00:00`.
 *
 * @throws Error if `instruction` has no window in a wording that OpenRCA uses,
 *   or the window starts at a time that does not exist.
 */
export function parseWindowStart(instruction: string): string {
  const [, month = "", day = "", year = "", time = ""] = windowPattern.exec(instruction) ?? [];
  const monthNumber = String(months.indexOf(month) + 1).padStart(2, "0");
  const start = `${year}-${monthNumber}-${day.padStart(2, "0")} ${time}:00`;
  if (parseOpenRcaDatetime(start) === undefined) {
    throw new Error(`No time window in OpenRCA instruction: ${instruction}`);
  }
  return start;
}

/**
 * The part of the split that `task` belongs to, decided by the start of the
 * time window in its instruction.
 *
 * @throws Error if the instruction has no window that `parseWindowStart` can read.
 */
export function splitOf(task: Pick<OpenRcaTask, "scenario" | "instruction">): Split {
  const start = parseWindowStart(task.instruction);
  const starts = partStarts[task.scenario];
  if (start >= starts.test) return "test";
  if (start >= starts.validation) return "validation";
  return "train";
}
