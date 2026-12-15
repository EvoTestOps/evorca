import { describe, expect, it } from "vitest";
import { faults, pinnedCases } from "./catalog.js";
import { rcaEvalScenarios, type RcaEvalScenario } from "./scenarios.js";

const scenarios = Object.keys(rcaEvalScenarios) as RcaEvalScenario[];
const digest = { bytes: 1, sha256: "0123456789abcdef".repeat(4) };

describe.each(scenarios)("the pinned cases of %s", (scenario) => {
  const cases = pinnedCases(scenario);

  it("are three repetitions of six faults in each of five services", () => {
    expect(cases).toHaveLength(90);
    expect(new Set(cases.map(({ service }) => service)).size).toBe(5);
    for (const [group, repetitions] of Map.groupBy(cases, ({ group }) => group)) {
      expect(repetitions.map(({ repetition }) => repetition).sort(), group).toEqual([1, 2, 3]);
    }
    for (const fault of faults) {
      expect(
        cases.filter((pinned) => pinned.fault === fault),
        fault,
      ).toHaveLength(15);
    }
  });

  it("have distinct case ids", () => {
    expect(new Set(cases.map((pinned) => pinned.case)).size).toBe(90);
  });

  it("each have metrics and an inject time", () => {
    const incomplete = cases.filter(
      ({ files }) =>
        files["metrics.parquet"] === undefined || files["inject_time.txt"] === undefined,
    );
    expect(incomplete).toEqual([]);
  });
});

describe("pinnedCases", () => {
  it("reads the answer of a case from its directory name", () => {
    const [pinned] = pinnedCases("re2-tt", {
      "re2tt_ts-order-service_delay_2/metrics.parquet": digest,
      "re2ob_cartservice_cpu_1/metrics.parquet": digest,
    });

    expect(pinned).toEqual({
      case: "re2-tt-01234567",
      service: "ts-order-service",
      fault: "delay",
      repetition: 2,
      group: "ts-order-service_delay",
      source: "re2tt_ts-order-service_delay_2",
      files: { "metrics.parquet": digest },
    });
  });

  it.each([
    ["an unknown file", "re2ob_cartservice_cpu_1/cluster_info.json", "Unknown file"],
    [
      "an unknown fault",
      "re2ob_cartservice_f1_1/metrics.parquet",
      "Not the directory of an RE2 case",
    ],
    ["no repetition", "re2ob_cartservice_cpu/metrics.parquet", "Not the directory of an RE2 case"],
    ["no metrics", "re2ob_cartservice_cpu_1/logs.parquet", "has no metrics.parquet"],
  ])("rejects %s", (_, path, problem) => {
    expect(() => pinnedCases("re2-ob", { [path]: digest })).toThrow(problem);
  });
});
