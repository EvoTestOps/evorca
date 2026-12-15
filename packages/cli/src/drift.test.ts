import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import telemetry from "../../openrca/src/pinned-telemetry.json" with { type: "json" };
import { openRcaScenarios } from "../../openrca/src/scenarios.js";
import { compliance, driftRules, jensenShannon, readRunDrift } from "./drift.js";
import type { RunRecord } from "./runs.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("jensenShannon", () => {
  it("is 0 for one mix, 1 for disjoint mixes, and symmetric between", () => {
    expect(jensenShannon({ bash: 3, grep: 1 }, { bash: 6, grep: 2 })).toBe(0);
    expect(jensenShannon({ bash: 1 }, { grep: 5 })).toBeCloseTo(1, 12);
    const one = jensenShannon({ a: 1 }, { a: 1, b: 1 });
    expect(one).toBeCloseTo(0.3113, 4);
    expect(jensenShannon({ a: 1, b: 1 }, { a: 1 })).toBeCloseTo(one, 12);
  });
});

describe("compliance", () => {
  it("is the LogLead share of the LogLead and bash log steps, and undefined without them", () => {
    expect(compliance({ loglead: 3, bash: 1, code: 5, unknown: 2 })).toBe(0.75);
    expect(compliance({ loglead: 0, bash: 0, code: 1, unknown: 1 })).toBeUndefined();
  });
});

describe("driftRules", () => {
  it("says an OpenRCA scenario has logs exactly when its pinned telemetry lists log files", () => {
    const paths = Object.keys(telemetry);
    for (const [scenario, system] of Object.entries(openRcaScenarios)) {
      const days = new Set(
        paths
          .filter((path) => path.startsWith(`${system}/telemetry/`))
          .map((path) => path.split("/").at(-3)),
      );
      const withLogs = new Set(
        paths
          .filter((path) => path.startsWith(`${system}/telemetry/`) && path.includes("/log/"))
          .map((path) => path.split("/").at(-3)),
      );
      const hasLogs = driftRules.openrca?.hasLogs(scenario, undefined);
      expect([scenario, withLogs.size === 0 ? false : withLogs.size === days.size]).toEqual([
        scenario,
        hasLogs,
      ]);
    }
  });

  it("says an RCAEval case has logs when its instruction lists logs.parquet", () => {
    const hasLogs = driftRules.rcaeval?.hasLogs ?? (() => undefined);
    expect(hasLogs("re2-tt", "Available telemetry: logs.parquet, metrics.parquet.")).toBe(true);
    expect(hasLogs("re2-tt", "Available telemetry: metrics.parquet, traces.parquet.")).toBe(false);
  });
});

describe("readRunDrift", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 5,
    cacheCreation5mInputTokens: 1,
    cacheCreation1hInputTokens: 0,
    cacheReadInputTokens: 100,
    modelSeconds: 12,
    costUsd: 0.5,
  };
  const line = (event: unknown) => `${JSON.stringify(event)}\n`;

  async function runDir(scenario: string, tasks: Readonly<Record<number, readonly unknown[]>>) {
    const dir = await mkdtemp(join(tmpdir(), "evorca-drift-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const [row, events] of Object.entries(tasks)) {
      const out = join(dir, "tasks", row.padStart(3, "0"), "out");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "trajectory.jsonl"), events.map(line).join(""));
    }
    await writeFile(
      join(dir, "scores.json"),
      JSON.stringify({ scores: [{ row: 0, taskIndex: "task_1", score: 0.5 }] }),
    );
    const record = {
      scenario,
      tasks: Object.keys(tasks).map((row) => ({
        row: Number(row),
        taskIndex: `task_${row}`,
        usage,
      })),
    } as unknown as RunRecord;
    return { dir, record };
  }

  it("counts the investigation's calls and log steps, and leaves out the reflection and the answer", async () => {
    const { dir, record } = await runDir("bank", {
      0: [
        { type: "task", task: { instruction: "Find it." } },
        { type: "tool", step: 1, name: "bash", input: { command: "grep x /data/d/log/a.csv" } },
        { type: "tool", step: 2, name: "loglead_open_log_root", input: { path: "/tmp/logs" } },
        { type: "tool", step: null, name: "bash", input: { command: "cat /data/d/log/a.csv" } },
        { type: "tool", step: 3, name: "submit_answer", input: {} },
        {
          type: "tool",
          phase: "reflection",
          step: 1,
          name: "bash",
          input: { command: "cat /data/d/log/a.csv" },
        },
      ],
    });
    const rules = driftRules.openrca;
    if (rules === undefined) throw new Error("openrca");

    const [task] = await readRunDrift(record, dir, rules, "taskIndex");

    expect(task).toEqual({
      row: 0,
      label: "task_0",
      hasLogs: true,
      steps: 2,
      kinds: { grep: 1, "loglead:open_log_root": 1 },
      logs: { loglead: 1, bash: 1, code: 0, unknown: 0 },
      metrics: { strict: 0, partial: 0.5 },
      modelSeconds: 12,
      inputTokens: 111,
      outputTokens: 5,
      costUsd: 0.5,
    });
  });

  it("marks a Telecom task as without logs", async () => {
    const { dir, record } = await runDir("telecom", {
      0: [{ type: "tool", step: 1, name: "bash", input: { command: "ls /data" } }],
    });
    const rules = driftRules.openrca;
    if (rules === undefined) throw new Error("openrca");

    const [task] = await readRunDrift(record, dir, rules, "taskIndex");

    expect(task).toMatchObject({ hasLogs: false, kinds: { list: 1 } });
  });
});
