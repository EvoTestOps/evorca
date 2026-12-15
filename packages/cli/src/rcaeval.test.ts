import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerKey, faults, scoreWithOfficialEvaluator, splitOf } from "@evorca/rcaeval/scoring";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Task } from "./benchmarks.js";
import { rcaeval } from "./rcaeval.js";

const dataDir = fileURLToPath(new URL("../../../data/benchmarks/rcaeval/", import.meta.url));
const cacheDir = fileURLToPath(new URL("../../../.cache/", import.meta.url));

describe("rcaeval", () => {
  it("refuses an archive, because its files come from Hugging Face", async () => {
    const fetched = Array.fromAsync(
      rcaeval.fetch({ scenarios: ["re2-ob"], dataDir, localArchives: ["RE2-OB.zip"] }),
    );

    await expect(fetched).rejects.toThrow("RE2-OB.zip is not an RCAEval archive.");
  });
});

describe("rcaeval's split", () => {
  function task(scenario: string, label: string): Task {
    return {
      scenario,
      row: 0,
      label,
      group: undefined,
      instruction: "",
      brief: {},
      candidates: undefined,
      telemetry: "/data",
    };
  }

  it("puts a task in the part of its case", () => {
    for (const scenario of ["re2-ob", "re2-ss", "re2-tt"] as const) {
      const counts = { train: 0, validation: 0, test: 0 };
      for (const answer of answerKey(scenario)) {
        const part = rcaeval.split?.partOf(task(scenario, answer.case));
        expect(part).toBe(splitOf({ scenario, case: answer.case }));
        if (part !== undefined) counts[part] += 1;
      }
      expect(counts).toEqual({ train: 27, validation: 18, test: 45 });
    }
  });

  it("refuses a task that is not a case of its scenario", () => {
    expect(() => rcaeval.split?.partOf(task("re2-ob", "re2-ob-00000000"))).toThrow(
      "re2-ob has no case re2-ob-00000000.",
    );
  });

  it("maximizes one of the benchmark's metrics", () => {
    expect(Object.keys(rcaeval.metrics)).toContain(rcaeval.split?.metric);
  });
});

describe.skipIf(!existsSync(join(dataDir, "re2-ob")))("rcaeval on the re2-ob data", () => {
  const answers = answerKey("re2-ob");

  async function tasksAndRun(): Promise<[readonly Task[], string]> {
    const runDir = await mkdtemp(join(tmpdir(), "rcaeval-run-"));
    onTestFinished(() => rm(runDir, { recursive: true }));
    return [(await rcaeval.readTasks("re2-ob", dataDir)) ?? [], runDir];
  }

  function rankedAt(task: Task, rank: number): string {
    const { service } = answers[task.row]!;
    const { services } = task.candidates as { services: string[] };
    const others = services.filter((name) => name !== service);
    return JSON.stringify({
      ranking: [...others.slice(0, rank - 1), service, ...others.slice(rank - 1)],
    });
  }

  it("reads one task per case in case id order, with no group and no answer for the agent", async () => {
    const [tasks] = await tasksAndRun();

    expect(tasks.map(({ row, label, group }) => ({ row, label, group }))).toEqual(
      answers.map((answer, row) => ({ row, label: answer.case, group: undefined })),
    );
    for (const task of tasks) {
      expect(Object.keys({ ...task.brief, candidates: task.candidates }).sort()).toEqual([
        "benchmark",
        "candidates",
        "case",
        "instruction",
        "scenario",
      ]);
      expect(task.telemetry).toBe(join(dataDir, "re2-ob", task.label));
    }
  });

  it("gives the feedback on each row: the root cause of the row's case", async () => {
    const [tasks] = await tasksAndRun();

    const feedback = await rcaeval.readFeedback("re2-ob", dataDir);

    expect(feedback).toHaveLength(tasks.length);
    for (const task of tasks) {
      const { service, fault } = answers.find((answer) => answer.case === task.label)!;
      expect(feedback[task.row]).toEqual({ service, fault });
    }
  });

  it("summarizes a run with the evaluator's own totals and gives each task its fault", async () => {
    const [tasks, runDir] = await tasksAndRun();
    const predictions = new Map(
      tasks.map((task) => [task.row, rankedAt(task, (task.row % 7) + 1)]),
    );
    const rows = tasks.map((task) => task.row);

    const scored = await rcaeval.score({
      scenario: "re2-ob",
      rows,
      predictions,
      runDir,
      dataDir,
      cacheDir,
    });

    const official = await scoreWithOfficialEvaluator({
      predictionsPath: join(runDir, "predictions.jsonl"),
      scenario: "re2-ob",
      dataDir,
      cacheDir,
    });
    for (const [group, accuracy] of [
      ["total", official.total] as const,
      ...faults.map((fault) => [fault, official.byFault[fault]] as const),
    ]) {
      expect(scored.summary?.[group]).toEqual({
        tasks: accuracy?.cases,
        "AC@1": accuracy?.ac1,
        "AC@3": accuracy?.ac3,
        "AC@5": accuracy?.ac5,
        "Avg@5": accuracy?.avg5,
      });
    }
    expect(scored.tasks.map((task) => [task.row, task.group])).toEqual(
      answers.map((answer, row) => [row, answer.fault]),
    );
  }, 300_000);

  it("scores only the rows of the run, and a row without a prediction as a miss", async () => {
    const [tasks, runDir] = await tasksAndRun();
    const predictions = new Map([[0, rankedAt(tasks[0]!, 2)]]);

    const scored = await rcaeval.score({
      scenario: "re2-ob",
      rows: [0, 1],
      predictions,
      runDir,
      dataDir,
      cacheDir,
    });

    expect(scored.tasks.map((task) => task.row)).toEqual([0, 1]);
    expect(scored.tasks.map((task) => task.metrics)).toEqual([
      { "AC@1": 0, "AC@3": 1, "AC@5": 1, "Avg@5": 0.8 },
      { "AC@1": 0, "AC@3": 0, "AC@5": 0, "Avg@5": 0 },
    ]);
    expect(scored.summary?.total).toEqual({
      tasks: 2,
      "AC@1": 0,
      "AC@3": 0.5,
      "AC@5": 0.5,
      "Avg@5": 0.4,
    });
    const tasksOf = (fault: string) => answers.slice(0, 2).filter((a) => a.fault === fault).length;
    for (const fault of faults) expect(scored.summary?.[fault]?.tasks).toBe(tasksOf(fault));
  }, 300_000);
});
