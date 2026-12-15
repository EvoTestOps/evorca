import { describe, expect, it } from "vitest";
import { answerKey, type Answer, type Fault } from "./catalog.js";
import { caseIdOf, rcaEvalScenarios, type RcaEvalScenario } from "./scenarios.js";
import { splitOf, splits, type Split } from "./splits.js";

const scenarios = Object.keys(rcaEvalScenarios) as RcaEvalScenario[];

describe.each(scenarios)("the split of %s", (scenario) => {
  const cases = answerKey(scenario).map((answer) => ({
    ...answer,
    split: splitOf({ scenario, case: answer.case }),
  }));
  const count = (some: readonly (Answer & { split: Split })[]) =>
    Object.fromEntries(
      splits.map((split) => [split, some.filter((one) => one.split === split).length]),
    );

  it("puts 27 cases in train, 18 in validation, and 45 in test", () => {
    expect(count(cases)).toEqual({ train: 27, validation: 18, test: 45 });
  });

  it("keeps the repetitions of a service and fault in one part", () => {
    const partsOfGroup = Map.groupBy(cases, (one) => one.group);
    for (const [group, repetitions] of partsOfGroup) {
      expect(new Set(repetitions.map((one) => one.split)), group).toHaveLength(1);
    }
  });

  it.each<[Fault, Record<Split, number>]>([
    ["cpu", { train: 6, validation: 3, test: 6 }],
    ["mem", { train: 3, validation: 3, test: 9 }],
    ["disk", { train: 6, validation: 3, test: 6 }],
    ["socket", { train: 3, validation: 3, test: 9 }],
    ["delay", { train: 6, validation: 3, test: 6 }],
    ["loss", { train: 3, validation: 3, test: 9 }],
  ])("splits the %s cases as %j", (fault, counts) => {
    expect(count(cases.filter((one) => one.fault === fault))).toEqual(counts);
  });

  it("gives every service three groups in test and at least one in train and in validation", () => {
    for (const [service, ofService] of Map.groupBy(cases, (one) => one.service)) {
      const counts = count(ofService);
      expect(counts.test, service).toBe(9);
      expect([3, 6], service).toContain(counts.train);
      expect([3, 6], service).toContain(counts.validation);
    }
  });
});

it("throws on a case that the scenario does not have", () => {
  const unknown = caseIdOf("re2-ss", "0".repeat(64));
  expect(() => splitOf({ scenario: "re2-ss", case: unknown })).toThrow(Error);
});
