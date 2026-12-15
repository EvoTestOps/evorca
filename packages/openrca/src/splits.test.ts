import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { OpenRcaScenario } from "./scenarios.js";
import { parseWindowStart, splitOf, splits, type Split } from "./splits.js";
import { readTasks } from "./tasks.js";

const dataDir = fileURLToPath(new URL("../../../data/benchmarks/openrca/", import.meta.url));

describe("parseWindowStart", () => {
  it.each([
    [
      "During the specified time range of April 11, 2020, from 00:00 to 00:30, there was one failure reported.",
      "2020-04-11 00:00:00",
    ],
    [
      "On March 4, 2021, between 18:00 and 18:30, there was a single failure observed in the system.",
      "2021-03-04 18:00:00",
    ],
    [
      "On May 26, 2020, between 01:00 to 01:30, the system experienced one failure.",
      "2020-05-26 01:00:00",
    ],
    [
      "On March 12, 2021, between the time range of 09:00 to 09:30, a failure was detected.",
      "2021-03-12 09:00:00",
    ],
    [
      "On May 30, 2020, during the time range from 21:30 to 22:00, one failure occurred.",
      "2020-05-30 21:30:00",
    ],
    [
      "On March 23, 2021, during the time range of 12:00 to 12:30, one failure occurred.",
      "2021-03-23 12:00:00",
    ],
    [
      "On March 4, 2021, within the time range from 14:30 to 15:00, a failure was detected.",
      "2021-03-04 14:30:00",
    ],
    [
      "On March 4, 2021, within the time range of 14:30 to 15:00, a single failure was detected.",
      "2021-03-04 14:30:00",
    ],
    [
      "During the specified time range of March 12, 2021, from 23:30 to 00:00, there was a system failure.",
      "2021-03-12 23:30:00",
    ],
    [
      "During the specified time range of March 6, 2021, from 23:30 to March 7, 2021, at 00:00, there was one failure observed.",
      "2021-03-06 23:30:00",
    ],
    [
      "The cloud service system, cloudbed-2, experienced a failure within the time range of March 21, 2022, from 23:30 to March 22, 2022, 00:00.",
      "2022-03-21 23:30:00",
    ],
  ])("reads the start of the window in %j", (instruction, start) => {
    expect(parseWindowStart(instruction)).toBe(start);
  });

  it.each([
    "Find the root cause of the failure.",
    "On March 4, 2021, at 14:30, a failure was detected.",
    "On March 4, 2021, from 14:30, a failure was detected.",
    "On March 4, 2021, around 14:30 to 15:00, a failure was detected.",
    "On February 30, 2021, from 14:30 to 15:00, a failure was detected.",
  ])("throws on %j", (instruction) => {
    expect(() => parseWindowStart(instruction)).toThrow(Error);
  });
});

describe("splitOf", () => {
  const task = (scenario: OpenRcaScenario, window: string) => ({
    scenario,
    instruction: `The system experienced a failure within the time range of ${window}. Please identify the root cause reason.`,
  });

  it.each<[OpenRcaScenario, string, Split]>([
    ["telecom", "April 11, 2020, from 00:00 to 00:30", "train"],
    ["telecom", "May 23, 2020, from 23:30 to May 24, 2020, at 00:00", "train"],
    ["telecom", "May 24, 2020, from 00:00 to 00:30", "validation"],
    ["telecom", "May 25, 2020, from 23:30 to May 26, 2020, 00:00", "validation"],
    ["telecom", "May 26, 2020, from 00:00 to 00:30", "test"],
    ["bank", "March 6, 2021, from 23:30 to March 7, 2021, at 00:00", "train"],
    ["bank", "March 7, 2021, from 23:30 to 00:00", "train"],
    ["bank", "March 9, 2021, from 00:00 to 00:30", "validation"],
    ["bank", "March 9, 2021, from 23:30 to March 10, 2021, 00:00", "validation"],
    ["bank", "March 10, 2021, from 00:00 to 00:30", "test"],
    ["market-cloudbed-1", "March 20, 2022, from 18:30 to 19:00", "train"],
    ["market-cloudbed-1", "March 20, 2022, from 19:00 to 19:30", "validation"],
    ["market-cloudbed-1", "March 20, 2022, from 23:30 to March 21, 2022, 00:00", "validation"],
    ["market-cloudbed-1", "March 21, 2022, from 00:00 to 00:30", "test"],
    ["market-cloudbed-2", "March 20, 2022, from 18:30 to 19:00", "train"],
    ["market-cloudbed-2", "March 20, 2022, from 19:00 to 19:30", "validation"],
    ["market-cloudbed-2", "March 21, 2022, from 23:30 to March 22, 2022, at 00:00", "test"],
  ])("puts a %s window of %s in %s", (scenario, window, split) => {
    expect(splitOf(task(scenario, window))).toBe(split);
  });

  it("throws on an instruction without a window", () => {
    expect(() => splitOf({ scenario: "bank", instruction: "Find the failure." })).toThrow(Error);
  });
});

describe.each([
  ["telecom", { train: 16, validation: 6, test: 29 }],
  ["bank", { train: 43, validation: 21, test: 72 }],
  ["market-cloudbed-1", { train: 23, validation: 10, test: 37 }],
  ["market-cloudbed-2", { train: 24, validation: 8, test: 46 }],
] as const)("the split of %s", (scenario, counts) => {
  const query = join(dataDir, scenario, "query.csv");

  it.skipIf(!existsSync(query))("gives every task a part, in the documented numbers", async () => {
    const parts = (await readTasks(scenario, dataDir)).map(splitOf);

    const counted = splits.map((split) => [split, parts.filter((part) => part === split).length]);
    expect(Object.fromEntries(counted)).toEqual(counts);
  });

  it.skipIf(!existsSync(query))("keeps the tasks of one window in one part", async () => {
    const partsOfWindow = new Map<string, Set<Split>>();
    for (const task of await readTasks(scenario, dataDir)) {
      const start = parseWindowStart(task.instruction);
      partsOfWindow.set(start, (partsOfWindow.get(start) ?? new Set()).add(splitOf(task)));
    }

    expect([...partsOfWindow.values()].filter((parts) => parts.size > 1)).toEqual([]);
  });
});

it.skipIf(!existsSync(join(dataDir, "telecom", "query.csv")))(
  "splits telecom into rows 0 to 15, 16 to 21, and 22 to 50, as the pilot runs did",
  async () => {
    const tasks = await readTasks("telecom", dataDir);
    const rowsOf = (split: Split) =>
      tasks.filter((task) => splitOf(task) === split).map((task) => task.row);

    expect(rowsOf("train")).toEqual(range(0, 15));
    expect(rowsOf("validation")).toEqual(range(16, 21));
    expect(rowsOf("test")).toEqual(range(22, 50));
  },
);

function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}
