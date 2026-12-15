import { describe, expect, it } from "vitest";
import type { Task } from "./benchmarks.js";
import { openrca } from "./openrca.js";

function task(scenario: string, window: string): Task {
  return {
    scenario,
    row: 0,
    label: "task_1",
    group: "easy",
    instruction: `On ${window}, the system had one failure. Find its root cause occurrence datetime.`,
    brief: {},
    candidates: undefined,
    telemetry: "/data",
  };
}

describe("openrca's split", () => {
  it("puts a task in the part where its time window starts", () => {
    const partOf = openrca.split?.partOf;

    expect(partOf?.(task("telecom", "April 11, 2020, from 00:00 to 00:30"))).toBe("train");
    expect(partOf?.(task("telecom", "May 24, 2020, from 01:30 to 02:00"))).toBe("validation");
    expect(partOf?.(task("telecom", "May 26, 2020, from 00:00 to 00:30"))).toBe("test");
  });

  it("maximizes one of the benchmark's metrics", () => {
    expect(Object.keys(openrca.metrics)).toContain(openrca.split?.metric);
  });
});
