import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { parsePrediction } from "../../../packages/rcaeval/src/prediction.ts";
import json from "../background.json" with { type: "json" };
import { runTask, type Config } from "../src/main.ts";
import type { Limits } from "../src/prompt.ts";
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
const limits: Limits = {
  maxSteps: 50,
  maxReflectionSteps: 3,
  commandTimeoutSeconds: 10,
  outputChars: 2_000,
};
const empty = { dir: "/skills", description: "Your skill library is empty.", frozen: false };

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
  it("shows the candidate services and none of OpenRCA's background", () => {
    const { system, tools } = buildRcaEvalPrompt(task, limits, empty);

    expect(system).toContain(services.map((service) => `- ${service}`).join("\n"));
    expect(system).toContain("read_parquet('/data/metrics.parquet')");
    expect(system).not.toContain("domain knowledge");
    expect(system).not.toContain(json.rules.slice(0, 200));
    for (const { schema } of Object.values(json.scenarios)) {
      expect(system).not.toContain(schema.slice(0, 200));
    }
    expect(tools[1]).toMatchObject({
      name: "submit_answer",
      input_schema: { properties: { ranking: { items: { enum: services } } } },
    });
  });

  it("keeps the system prompt and the tools from one case to the next", () => {
    const first = buildRcaEvalPrompt(task, limits, empty);
    const next = buildRcaEvalPrompt(
      { ...task, case: "re2-ob-1f0c9a3e", instruction: "Another case." },
      limits,
      { ...empty, description: "Your skill library holds peak.py." },
    );

    expect(next.system).toBe(first.system);
    expect(next.sha256).toBe(first.sha256);
    expect(next.instruction).toContain("Another case.");
  });

  it("quotes the root cause in the reflection and forbids writing it to the library", () => {
    const { reflection, readFeedback } = buildRcaEvalPrompt(task, limits, empty);
    const rootCause = readFeedback({ service: "checkoutservice", fault: "cpu" });
    const message = reflection(rootCause);

    expect(message).toContain("The fault `cpu` was injected into the service `checkoutservice`.");
    expect(message).toContain("Never write the root cause");
    expect(message).toContain("You can make at most 3 more tool calls.");
    expect(readFeedback({ scoringPoints: "The reason is CPU fault" })).toBeUndefined();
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
  const config: Config = {
    model: "claude-sonnet-5",
    prices: sonnet,
    effort: "high",
    skillsMode: "learning",
  };
  const submit = message([toolUse("submit_answer", { ranking: ["checkoutservice", "frontend"] })]);
  const done = message([], { stopReason: "end_turn" });

  async function run(replies: readonly Reply[], skillsMode: Config["skillsMode"]) {
    const dir = await mkdtemp(join(tmpdir(), "evorca-skills-rcaeval-"));
    const mock = await startMockApi(replies);
    cleanups.push(mock.close, () => rm(dir, { recursive: true, force: true }));
    const outDir = join(dir, "out");
    const shellCwd = join(dir, "tmp");
    const skillsDir = join(dir, "skills");
    await Promise.all([outDir, shellCwd, skillsDir].map((path) => mkdir(path)));
    const feedbackPath = join(dir, "feedback.json");
    await writeFile(feedbackPath, JSON.stringify({ service: "checkoutservice", fault: "cpu" }));
    const summary = await runTask({
      task,
      config: { ...config, skillsMode },
      client: new Anthropic({ apiKey: "task-token", baseURL: mock.url, maxRetries: 0 }),
      outDir,
      shellCwd,
      skillsDir,
      ...(skillsMode === "learning" ? { feedbackPath } : {}),
      feedbackWaitMs: 0,
      shellEnv: {},
      limits,
    });
    const predictionPath = join(outDir, "prediction.json");
    return {
      summary,
      prediction: existsSync(predictionPath) ? await readFile(predictionPath, "utf8") : undefined,
      requests: mock.requests.map((body) => JSON.stringify(JSON.parse(body).messages)),
    };
  }

  it("writes the ranking, then reflects on the root cause while learning", async () => {
    const result = await run([message([bashCall("echo ok")]), submit, done], "learning");

    expect(result.prediction).toBe('{"ranking":["checkoutservice","frontend"]}');
    expect(result.requests[2]).toContain(
      "The fault `cpu` was injected into the service `checkoutservice`.",
    );
    expect(result.requests[1]).not.toContain("checkoutservice`.");
    expect(result.summary).toMatchObject({ stopCause: "submitted", answer: "submitted", steps: 2 });
    expect(result.summary.skills).toMatchObject({ mode: "learning", sawScoringPoints: true });
  });

  it("ends at the ranking with a frozen library", async () => {
    const result = await run([submit], "frozen");

    expect(result.requests).toHaveLength(1);
    expect(result.prediction).toBe('{"ranking":["checkoutservice","frontend"]}');
    expect(result.summary.reflection).toBeNull();
    expect(result.summary.skills).toMatchObject({ mode: "frozen", sawScoringPoints: false });
  });
});
