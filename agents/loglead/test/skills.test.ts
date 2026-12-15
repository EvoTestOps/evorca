import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import json from "../background.json" with { type: "json" };
import { readConfig, runTask, type Config } from "../src/main.ts";
import { buildPrompt, type Background, type Limits, type LogLead } from "../src/prompt.ts";
import { readSources } from "../src/skills.ts";
import type { OpenRcaTask } from "../src/task.ts";
import { prices } from "../src/usage.ts";
import { bashCall, message, startMockApi, submitCall, toolUse, type Reply } from "./mock-api.ts";

const task: OpenRcaTask = {
  scenario: "telecom",
  row: 4,
  taskIndex: "task_7",
  instruction: "On April 11, 2020, between 00:00 and 00:30, a failure occurred.",
  candidates: { components: ["os_001", "docker_003"], reasons: ["CPU fault", "network delay"] },
};
const background: Background = json;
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
const answer = {
  occurrence_datetime: "2020-04-11 00:05:00",
  component: "docker_003",
  reason: "CPU fault",
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evorca-loglead-skills-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("a frozen, empty library", () => {
  it("adds only its section and its description to the baseline's prompt", () => {
    const library = {
      dir: "/skills",
      description: "Your skill library in `/skills/` is empty.",
      frozen: true,
    };
    const baseline = buildPrompt(task, background, limits, logLead);
    const frozen = buildPrompt(
      task,
      background,
      { ...limits, maxReflectionSteps: 0 },
      logLead,
      library,
    );

    const [before, after] = baseline.system.split("There is some domain knowledge for you:");
    expect(frozen.system).toMatch(/^## YOUR SKILL LIBRARY/m);
    expect(frozen.system.startsWith(`${before}## YOUR SKILL LIBRARY`)).toBe(true);
    expect(frozen.system.endsWith(`There is some domain knowledge for you:${after}`)).toBe(true);
    expect(frozen.tools).toEqual(baseline.tools);
    expect(frozen.instruction).toBe(
      baseline.instruction.replace(
        "Solve the issue",
        "Your skill library in `/skills/` is empty.\n\nSolve the issue",
      ),
    );
    expect(frozen.reflection).toBeUndefined();
    expect(baseline.reflection).toBeUndefined();
  });
});

describe("readConfig", () => {
  it("reads a task without a library unless EVORCA_SKILLS_MODE is set", () => {
    expect(readConfig({}).skillsMode).toBeUndefined();
    expect(readConfig({ EVORCA_SKILLS_MODE: "frozen" }).skillsMode).toBe("frozen");
    expect(() => readConfig({ EVORCA_SKILLS_MODE: "sometimes" })).toThrow(/sometimes/);
  });
});

describe("readSources", () => {
  it("shows the text of each text file once, and of no binary file", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "peek.py"), "print('hi')\n");
    await writeFile(join(dir, "blob.bin"), Buffer.from([0xff, 0xfe, 0x00]));
    const recorded = new Set<string>();

    const first = readSources(dir, recorded);
    const again = readSources(dir, recorded);

    expect(first.map((file) => [file.path, file.text])).toEqual([
      ["blob.bin", undefined],
      ["peek.py", "print('hi')\n"],
    ]);
    expect(again.map((file) => file.text)).toEqual([undefined, undefined]);
    expect(again.map((file) => file.sha256)).toEqual(first.map((file) => file.sha256));
  });
});

describe("a task with a library", () => {
  const sonnet = prices["claude-sonnet-5"] ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const config: Config = { model: "claude-sonnet-5", prices: sonnet, effort: "high" };

  async function run(
    replies: (skillsDir: string) => readonly Reply[],
    skillsMode: "learning" | "frozen",
  ) {
    const dir = await tempDir();
    const outDir = join(dir, "out");
    const shellCwd = join(dir, "tmp");
    const skillsDir = join(dir, "skills");
    const mock = await startMockApi(replies(skillsDir));
    cleanups.push(mock.close);
    await Promise.all([outDir, shellCwd, skillsDir].map((path) => mkdir(path)));
    await writeFile(join(skillsDir, "peek.py"), "print('peek')\n");
    const feedbackPath = join(dir, "feedback.json");
    await writeFile(feedbackPath, JSON.stringify({ scoringPoints: "The component is docker_003" }));
    const calls: string[] = [];
    const summary = await runTask({
      task,
      config: { ...config, skillsMode },
      client: new Anthropic({ apiKey: "task-token", baseURL: mock.url, maxRetries: 0 }),
      outDir,
      shellCwd,
      shellEnv: {},
      skillsDir,
      ...(skillsMode === "learning" ? { feedbackPath } : {}),
      feedbackWaitMs: 0,
      limits,
      startLogLead: async () => ({
        ...logLead,
        call: async (name) => {
          calls.push(name);
          return { output: "ok", isError: false };
        },
        close: () => {},
      }),
    });
    const trajectory = (await readFile(join(outDir, "trajectory.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line): Record<string, unknown> => JSON.parse(line));
    return {
      summary,
      calls,
      tools: trajectory.filter((event) => event.type === "tool"),
      requests: mock.requests.map((body) => JSON.stringify(JSON.parse(body).messages)),
    };
  }

  it("records each skill's source, then reflects with the scoring points and LogLead", async () => {
    const result = await run(
      (skills) => [
        message([bashCall(`python3 ${skills}/peek.py`)]),
        message([submitCall([answer])]),
        message([toolUse("loglead_peek_log_root", { path: "/tmp/logs" })]),
        message([bashCall(`echo '- peek.py' > ${skills}/README.md`)]),
        message([], { stopReason: "end_turn" }),
      ],
      "learning",
    );

    expect(result.requests[0]).toContain("/peek.py (14 bytes)");
    expect(result.requests[2]).toContain("This issue is scored on these points:");
    expect(result.requests[2]).toContain("The component is docker_003");
    expect(result.calls).toEqual(["peek_log_root"]);
    expect(result.tools.map((event) => [event.phase, event.step, event.name])).toEqual([
      ["investigation", 1, "bash"],
      ["investigation", 2, "submit_answer"],
      ["reflection", 1, "loglead_peek_log_root"],
      ["reflection", 2, "bash"],
    ]);
    expect(result.tools[0]?.skills).toEqual([
      expect.objectContaining({ path: "peek.py", text: "print('peek')\n" }),
    ]);
    expect(result.tools[3]?.skills).toEqual([
      expect.objectContaining({ path: "README.md", text: "- peek.py\n" }),
      expect.not.objectContaining({ text: expect.anything() }),
    ]);
    expect(result.summary).toMatchObject({
      stopCause: "submitted",
      reflection: { end: "done", steps: 2 },
      stepsByTool: { bash: 1, submit_answer: 1 },
      skills: { mode: "learning", sawScoringPoints: true, added: ["README.md"] },
    });
  });

  it("ends at the answer with a frozen library, and records the source of a skill that ran", async () => {
    const result = await run(
      (skills) => [
        message([bashCall(`python3 ${skills}/peek.py`)]),
        message([submitCall([answer])]),
      ],
      "frozen",
    );

    expect(result.requests).toHaveLength(2);
    expect(result.tools[0]).not.toHaveProperty("phase");
    expect(result.tools[0]?.skills).toEqual([
      expect.objectContaining({ path: "peek.py", text: "print('peek')\n" }),
    ]);
    expect(result.summary).toMatchObject({
      reflection: null,
      skills: { mode: "frozen", sawScoringPoints: false, usedInInvestigation: 1 },
    });
  });
});
