import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { parsePrediction } from "../../../packages/rcaeval/src/prediction.ts";
import json from "../background.json" with { type: "json" };
import { runTask, type Config } from "../src/main.ts";
import type { Limits, LogLead } from "../src/prompt.ts";
import { buildRcaEvalPrompt, readRanking } from "../src/rcaeval.ts";
import { parseTask, type RcaEvalTask } from "../src/task.ts";
import { prices } from "../src/usage.ts";
import { bashCall, message, startMockApi, toolUse, type Reply } from "./mock-api.ts";

const services = ["cartservice", "checkoutservice", "emailservice", "frontend"];
const task: RcaEvalTask = {
  benchmark: "rcaeval",
  scenario: "re2-ob",
  case: "re2-ob-02faf42f",
  instruction:
    "Case re2-ob-02faf42f: a fault was injected into one service of the Online Boutique system at 1705699619 (Unix seconds).",
  candidates: { services },
};
const limits: Limits = { maxSteps: 50, commandTimeoutSeconds: 10, outputChars: 2_000 };
const logLead: LogLead = {
  instructions: "Start with peek_log_root.",
  tools: [
    {
      name: "peek_log_root",
      description: "Look at a directory without loading it.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ],
};

describe("parseTask", () => {
  it("reads an RCAEval task, and an OpenRCA task without a benchmark", () => {
    expect(parseTask(JSON.stringify(task))).toEqual(task);
    const openRca = { scenario: "bank", row: 2, taskIndex: "task_3", instruction: "Find it." };
    expect(parseTask(JSON.stringify(openRca))).toEqual(openRca);
  });

  it.each([
    ["an unknown benchmark", { ...task, benchmark: "re3" }],
    ["an RCAEval task without a case", { ...task, case: undefined }],
    ["an RCAEval task without candidate services", { ...task, candidates: { services: [] } }],
  ])("throws on %s", (_, value) => {
    expect(() => parseTask(JSON.stringify(value))).toThrow(Error);
  });
});

describe("buildRcaEvalPrompt", () => {
  it("shows the candidate services, the LogLead tools for logs.parquet, and none of OpenRCA's background", () => {
    const { system, tools } = buildRcaEvalPrompt(task, limits, logLead);

    expect(system).toContain(services.map((service) => `- ${service}`).join("\n"));
    expect(system).toContain("read_parquet('/data/metrics.parquet')");
    expect(system).toContain("`/data/logs.parquet`, which LogLead does not read");
    expect(system).toContain("python3 /agent/rcaeval_log_root.py --from <Unix seconds>");
    expect(system).toContain('open the log root with `format` set to `"raw"`');
    expect(system).toContain("LogLead's own guide to its tools:\n\nStart with peek_log_root.");
    expect(system).not.toContain("pandas cannot read");
    expect(system).not.toContain("domain knowledge");
    expect(system).not.toContain("/data/<date>/log/");
    for (const { schema } of Object.values(json.scenarios)) {
      expect(system).not.toContain(schema.slice(0, 200));
    }
    expect(tools.map((tool) => ("name" in tool ? tool.name : undefined))).toEqual([
      "bash",
      "submit_answer",
      "loglead_peek_log_root",
    ]);
    expect(tools[1]).toMatchObject({
      input_schema: { properties: { ranking: { items: { enum: services } } } },
    });
  });

  it("keeps the system prompt and the tools from one case to the next", () => {
    const first = buildRcaEvalPrompt(task, limits, logLead);
    const next = buildRcaEvalPrompt(
      { ...task, case: "re2-ob-1f0c9a3e", instruction: "Another case." },
      limits,
      logLead,
    );

    expect(next.system).toBe(first.system);
    expect(next.sha256).toBe(first.sha256);
    expect(next.instruction).toContain("Another case.");
  });
});

describe("readRanking", () => {
  it("accepts the candidate services in order, as RCAEval prediction JSON", () => {
    const reading = readRanking({ ranking: ["emailservice", "cartservice"] }, services);

    expect(reading).toEqual({
      valid: true,
      prediction: '{"ranking":["emailservice","cartservice"]}',
    });
    expect(reading.valid && parsePrediction(reading.prediction)).toEqual({
      ranking: ["emailservice", "cartservice"],
    });
  });

  it("rejects a repeated or unknown service, and keeps the rest as a partial answer", () => {
    const reading = readRanking(
      { ranking: ["emailservice", "redis", "emailservice", "cartservice"] },
      services,
    );

    expect(reading).toMatchObject({
      valid: false,
      partial: '{"ranking":["emailservice","cartservice"]}',
    });
    expect(reading.valid ? [] : reading.problems).toHaveLength(2);
  });

  it.each([{ ranking: [] }, { ranking: ["redis"] }, "nonsense"])(
    "rejects %j without a partial answer",
    (input) => {
      expect(readRanking(input, services)).toMatchObject({ valid: false, partial: undefined });
    },
  );
});

describe("an RCAEval task", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  const sonnet = prices["claude-sonnet-5"] ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const config: Config = { model: "claude-sonnet-5", prices: sonnet, effort: "high" };

  async function run(replies: readonly Reply[]) {
    const dir = await mkdtemp(join(tmpdir(), "evorca-loglead-rcaeval-"));
    const mock = await startMockApi(replies);
    cleanups.push(mock.close, () => rm(dir, { recursive: true, force: true }));
    const outDir = join(dir, "out");
    const shellCwd = join(dir, "tmp");
    await Promise.all([outDir, shellCwd].map((path) => mkdir(path)));
    const calls: [string, unknown][] = [];
    const summary = await runTask({
      task,
      config,
      client: new Anthropic({ apiKey: "task-token", baseURL: mock.url, maxRetries: 0 }),
      outDir,
      shellCwd,
      shellEnv: {},
      limits,
      startLogLead: async () => ({
        ...logLead,
        call: async (name, input) => {
          calls.push([name, input]);
          return { output: "1705699619-1705699679 looks unlike the others", isError: false };
        },
        close: () => {},
      }),
    });
    const predictionPath = join(outDir, "prediction.json");
    return {
      summary,
      calls,
      prediction: existsSync(predictionPath) ? await readFile(predictionPath, "utf8") : undefined,
      requests: mock.requests.map((body) => JSON.parse(body)),
    };
  }

  it("analyses the logs with LogLead and writes the ranking", async () => {
    const result = await run([
      message([bashCall("echo ok")]),
      message([toolUse("loglead_peek_log_root", { path: "/tmp/logs" })]),
      message([toolUse("submit_answer", { ranking: ["checkoutservice", "frontend"] })]),
    ]);

    expect(result.calls).toEqual([["peek_log_root", { path: "/tmp/logs" }]]);
    expect(JSON.stringify(result.requests[2].messages.at(-1))).toContain(
      "1705699619-1705699679 looks unlike the others",
    );
    expect(result.prediction).toBe('{"ranking":["checkoutservice","frontend"]}');
    expect(result.summary).toMatchObject({
      stopCause: "submitted",
      answer: "submitted",
      steps: 3,
      stepsByTool: { bash: 1, loglead_peek_log_root: 1, submit_answer: 1 },
    });
  });

  it("keeps the valid part of a rejected ranking when no answer is accepted", async () => {
    const result = await run([
      message([toolUse("submit_answer", { ranking: ["frontend", "redis"] })]),
      message([{ type: "text", text: "I give up." }], { stopReason: "end_turn" }),
      message([{ type: "text", text: "Still nothing." }], { stopReason: "end_turn" }),
    ]);

    expect(result.prediction).toBe('{"ranking":["frontend"]}');
    expect(result.summary).toMatchObject({ stopCause: "no-answer", answer: "partial" });
  });
});
