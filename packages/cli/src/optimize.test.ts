import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Benchmark, Task } from "./benchmarks.js";
import { noUsage } from "./models.js";
import type { OptimizationRecord } from "./optimization.js";
import { optimize, type OptimizeRequest, type Runner, type RunSpec } from "./optimize.js";

const tasks: Task[] = Array.from({ length: 9 }, (_, row) => ({
  scenario: "s",
  row,
  label: `t${row}`,
  group: undefined,
  instruction: `Find the cause of task ${row}.`,
  brief: { instruction: `Find the cause of task ${row}.` },
  candidates: undefined,
  telemetry: "/data",
}));

const benchmark: Benchmark = {
  name: "fake",
  scenarios: ["s"],
  groups: {},
  metrics: { score: "Score" },
  labelField: "label",
  pinnedInputs: {},
  fetch: async function* () {},
  readTasks: async () => tasks,
  readFeedback: async () => tasks.map((task) => ({ answer: task.row })),
  isPrediction: () => true,
  score: async () => ({ tasks: [] }),
  split: {
    partOf: ({ row }) => (row < 3 ? "train" : row < 6 ? "validation" : "test"),
    metric: "score",
  },
};

/**
 * A runner that scores 1 on a task for a library whose lessons say "better",
 * and 0.5 otherwise. Each task makes one request with 10 uncached and 90
 * cached input tokens. It throws after the run starts on the calls in
 * `crashOn`.
 */
function fakeRunner(crashOn: readonly number[] = []) {
  const calls: RunSpec[] = [];
  const runner: Runner = {
    image: async () => ({ tag: "evorca-agent-skills:test", id: "sha256:test" }),
    async run(spec, record) {
      calls.push(spec);
      const runId = spec.resume ?? `20261215T${String(100000 + calls.length)}Z-skills`;
      spec.onRun(runId);
      if (crashOn.includes(calls.length)) throw new Error("The evaluation crashed.");
      const library = record.candidates.find((candidate) => candidate.library === spec.library);
      const score = library?.files["LESSONS.md"]?.includes("better") ? 1 : 0.5;
      const results = spec.items.map((item) => ({
        ...item,
        outcome: "answered" as const,
        metrics: { score },
        costUsd: 0,
        runId,
      }));
      const n = spec.items.length;
      const usage = {
        ...noUsage,
        requests: n,
        inputTokens: 10 * n,
        cacheReadInputTokens: 90 * n,
      };
      return { runId, results, usage };
    },
  };
  return { calls, runner };
}

type Content = readonly Readonly<Record<string, unknown>>[];

/**
 * A Messages API that answers each request with the content that `answer`
 * gives for its turn, the first request of a conversation being turn 1.
 */
async function startModelApi(answer: (turn: number) => Content): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const turn = (body.messages.length + 1) / 2;
    const content = answer(turn);
    res.writeHead(200, { "content-type": "application/json", "request-id": `req_${turn}` });
    res.end(
      JSON.stringify({
        id: `msg_${turn}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: turn === 1 ? 1000 : 200,
          cache_read_input_tokens: turn === 1 ? 0 : 1000,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port.");
  return `http://127.0.0.1:${address.port}`;
}

/** A proposer that writes better lessons in its first turn and finishes in its second. */
const proposer = (turn: number): Content => [
  turn === 1
    ? {
        type: "tool_use",
        id: "toolu_1",
        name: "write",
        input: { path: "new/LESSONS.md", content: "# Lessons\n\nbetter\n" },
      }
    : {
        type: "tool_use",
        id: "toolu_2",
        name: "finish",
        input: { parents: [0], summary: "Better lessons." },
      },
];

async function request(overrides: Partial<OptimizeRequest & { readonly cacheDir: string }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "optimize-"));
  onTestFinished(() => rm(root, { recursive: true }));
  return {
    benchmark,
    scenarios: ["s"],
    agent: "skills" as const,
    method: "meta-harness" as const,
    methodOptions: { iterations: 1 },
    rows: undefined,
    resume: undefined,
    seedFrom: undefined,
    budgets: { usd: 10, testUsd: 10, metricCalls: 100 },
    testRepeats: 2,
    jobs: undefined,
    model: undefined,
    effort: undefined,
    taskBudgetUsd: undefined,
    seed: 7,
    apiKeys: { anthropic: "sk-test", fireworks: undefined },
    upstreamUrl: await startModelApi(proposer),
    signal: new AbortController().signal,
    dataDir: join(root, "data"),
    cacheDir: join(root, "cache"),
    runsDir: join(root, "runs"),
    agentsDir: fileURLToPath(new URL("../../../agents/", import.meta.url)),
    optimizationsDir: join(root, "optimizations"),
    ...overrides,
  };
}

async function recordIn(dir: string): Promise<OptimizationRecord> {
  const [id] = await readdir(dir);
  return JSON.parse(await readFile(join(dir, id ?? "", "optimization.json"), "utf8"));
}

const rowsOf = (spec: RunSpec) => spec.items.map((item) => item.row);

describe("optimize with meta-harness", () => {
  it("evaluates the seed and a proposal, picks the best by validation, and tests both", async () => {
    const asked = await request();
    const { calls, runner } = fakeRunner();

    expect(await optimize(asked, runner)).toBe(true);

    const record = await recordIn(asked.optimizationsDir);
    expect(record.phase).toBe("done");
    expect(record.stop).toBe("method");
    expect(record.candidates.map((candidate) => candidate.files["LESSONS.md"])).toEqual([
      "# Lessons\n\nNo lessons yet.\n",
      "# Lessons\n\nbetter\n",
    ]);
    expect(record.candidates[1]).toMatchObject({ parents: [0], proposal: 0 });
    expect(record.proposals[0]).toMatchObject({
      status: "ended",
      text: "Better lessons.",
      problems: [],
    });
    expect(record.best).toBe(1);
    expect(calls.map(rowsOf)).toEqual([
      [0, 1, 2, 3, 4, 5],
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
    ]);
    expect(record.usage.search).toMatchObject({
      requests: 12,
      costUsd: 0.000456,
      cacheReadShare: 0.9,
    });
    expect(record.usage.test).toMatchObject({ requests: 12, cacheReadShare: 0.9 });
    expect(record.usage.proposals).toMatchObject({
      requests: 2,
      inputTokens: 200,
      cacheCreation5mInputTokens: 1200,
      cacheReadInputTokens: 1000,
    });
    expect(record.usage.proposals.cacheReadShare).toBeCloseTo(1000 / 2400);
  });

  it("shows the proposer the train tasks only", async () => {
    const asked = await request();
    await optimize(asked, fakeRunner().runner);

    const record = await recordIn(asked.optimizationsDir);
    const history = join(asked.optimizationsDir, record.id, "method", "history");
    expect(await readdir(history)).toEqual(["candidate-000"]);
    expect(await readdir(join(history, "candidate-000", "tasks"))).toEqual([
      "s-000",
      "s-001",
      "s-002",
    ]);
    const feedback = await readFile(
      join(history, "candidate-000", "tasks", "s-002", "feedback.json"),
      "utf8",
    );
    expect(JSON.parse(feedback)).toEqual({ answer: 2 });
  });

  it("resumes the evaluation that a crash stopped, and pays for no result twice", async () => {
    const asked = await request();
    const crashing = fakeRunner([2]);
    await expect(optimize(asked, crashing.runner)).rejects.toThrow("The evaluation crashed.");
    const stopped = await recordIn(asked.optimizationsDir);
    expect(stopped.evaluations[1]).toMatchObject({ candidate: 1, results: null });

    const { calls, runner } = fakeRunner();
    expect(await optimize({ ...asked, resume: stopped.id }, runner)).toBe(true);

    expect(calls[0]?.resume).toBe(stopped.evaluations[1]?.runId);
    expect(calls.map(rowsOf)).toEqual([
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
      [6, 7, 8],
    ]);
    const record = await recordIn(asked.optimizationsDir);
    expect(record.proposals).toHaveLength(1);
    expect(record.resumes).toHaveLength(1);
  });

  it("stops optimizing when the metric calls run out, and still tests the seed", async () => {
    const asked = await request({ budgets: { usd: 10, testUsd: 10, metricCalls: 8 } });
    const { calls, runner } = fakeRunner();

    expect(await optimize(asked, runner)).toBe(true);

    const record = await recordIn(asked.optimizationsDir);
    expect(record.stop).toBe("metric-calls");
    expect(record.best).toBe(0);
    expect(calls.map(rowsOf)).toEqual([
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8],
      [6, 7, 8],
    ]);
  });

  it("reuses the seed's results of an earlier optimization, which cost it nothing", async () => {
    const asked = await request();
    await optimize(asked, fakeRunner().runner);
    const earlier = await recordIn(asked.optimizationsDir);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const { calls, runner } = fakeRunner();
    const budgets = { usd: 10, testUsd: 10, metricCalls: 6 };
    expect(await optimize({ ...asked, seedFrom: earlier.id, budgets }, runner)).toBe(true);

    expect(calls.map(rowsOf)).toEqual([
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8],
      [6, 7, 8],
    ]);
    const [, later] = (await readdir(asked.optimizationsDir)).sort();
    const record: OptimizationRecord = JSON.parse(
      await readFile(join(asked.optimizationsDir, later ?? "", "optimization.json"), "utf8"),
    );
    expect(record.stop).toBe("method");
    expect(record.usage.search.requests).toBe(6);
    expect(record.usage.test.requests).toBe(6);
  });
});

const hasUv = spawnSync("uv", ["--version"]).status === 0;

describe.skipIf(!hasUv)("optimize with gepa", () => {
  it(
    "runs GEPA's loop through the driver until the metric calls run out",
    { timeout: 300_000 },
    async () => {
      const reflection = (): Content => [{ type: "text", text: "```\n# Lessons\n\nbetter\n```" }];
      const cacheDir = fileURLToPath(new URL("../../../.cache/", import.meta.url));
      const asked = await request({
        method: "gepa",
        methodOptions: {},
        budgets: { usd: 10, testUsd: 10, metricCalls: 12 },
        upstreamUrl: await startModelApi(reflection),
        cacheDir,
      });
      const { calls, runner } = fakeRunner();

      expect(await optimize(asked, runner)).toBe(true);

      const record = await recordIn(asked.optimizationsDir);
      expect(record.stop).toBe("metric-calls");
      expect(record.candidates.map((candidate) => candidate.files["LESSONS.md"])).toEqual([
        "# Lessons\n\nNo lessons yet.\n",
        "# Lessons\n\nbetter",
      ]);
      expect(record.candidates[1]).toMatchObject({ parents: [0], proposal: 0 });
      expect(record.best).toBe(1);
      expect(calls.map((spec) => rowsOf(spec).sort())).toEqual([
        [3, 4, 5],
        [0, 1, 2],
        [0, 1, 2],
        [3, 4, 5],
        [6, 7, 8],
        [6, 7, 8],
        [6, 7, 8],
        [6, 7, 8],
      ]);
      expect(record.events.map((event) => event.gepa)).toContain("on_candidate_accepted");
      const prompt = await readFile(
        join(asked.optimizationsDir, record.id, record.proposals[0]?.log ?? "", "prompt.md"),
        "utf8",
      );
      expect(prompt).toContain("Find the cause of task 0.");
      expect(prompt).toContain('{"answer":0}');
    },
  );
});

describe("optimize", () => {
  it("refuses a benchmark without a split before it spends anything", async () => {
    const { split: _, ...unsplit } = benchmark;
    const { calls, runner } = fakeRunner();

    expect(await optimize(await request({ benchmark: unsplit }), runner)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("refuses an agent that keeps no skills before it spends anything", async () => {
    const { calls, runner } = fakeRunner();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());

    expect(await optimize(await request({ agent: "react" }), runner)).toBe(false);
    expect(calls).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("an agent that keeps skills"));
  });

  it("refuses to resume once the agent's image changed", async () => {
    const asked = await request({ budgets: { usd: 10, testUsd: 10, metricCalls: 0 } });
    const { runner } = fakeRunner();
    expect(await optimize(asked, runner)).toBe(true);
    const { id } = await recordIn(asked.optimizationsDir);

    const rebuilt: Runner = {
      ...runner,
      image: async () => ({ tag: "evorca-agent-skills:other", id: "sha256:other" }),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    expect(await optimize({ ...asked, resume: id }, rebuilt)).toBe(false);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("The skills agent changed since optimization"),
    );
  });

  it("stops when the seed answers none of its tasks", async () => {
    const { runner } = fakeRunner();
    const failing: Runner = {
      ...runner,
      async run(spec, record) {
        const ran = await runner.run(spec, record);
        const results = ran.results.map((result) => ({
          ...result,
          outcome: "nonzero-exit" as const,
        }));
        return { ...ran, results };
      },
    };

    await expect(optimize(await request(), failing)).rejects.toThrow(
      "The skills agent answered none of the 6 tasks of fake that the seed library ran",
    );
  });
});
