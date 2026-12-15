import { describe, expect, it } from "vitest";
import { openRcaCandidates } from "../../../packages/openrca/src/candidates.ts";
import json from "../background.json" with { type: "json" };
import { buildPrompt, type Background, type Limits } from "../src/prompt.ts";
import type { Task } from "../src/task.ts";

const background: Background = json;
const limits: Limits = {
  maxSteps: 50,
  maxReflectionSteps: 10,
  commandTimeoutSeconds: 120,
  outputChars: 16_000,
};
const empty = {
  dir: "/skills",
  description: "Your skill library in `/skills/` is empty.",
  frozen: false,
};
const candidates: Readonly<Record<string, Task["candidates"]>> = openRcaCandidates;

const task: Task = {
  scenario: "telecom",
  row: 0,
  taskIndex: "task_7",
  instruction: "On April 11, 2020, between 00:00 and 00:30, a failure occurred.",
  candidates: openRcaCandidates.telecom,
};

describe("background.json", () => {
  it("has the candidates of candidates.json for every scenario", () => {
    expect(Object.keys(background.scenarios)).toEqual(Object.keys(openRcaCandidates));
    for (const [scenario, { candidates: listed }] of Object.entries(background.scenarios)) {
      expect(listed).toEqual(candidates[scenario]);
    }
  });

  it("points every schema at /data/ and keeps one candidates placeholder", () => {
    for (const { schema } of Object.values(background.scenarios)) {
      expect(schema).toContain("`/data/");
      expect(schema).not.toContain("dataset/");
      expect(schema.split("{cand}")).toHaveLength(2);
    }
    expect(background.scenarios["market-cloudbed-2"]?.schema).toContain(
      "You can access the telemetry directory of `cloudbed-2` in our microservices system: `/data/`.",
    );
  });

  it("keeps no rule that forbids writing code, files, or bash", () => {
    expect(background.rules).not.toContain("DO NOT include any programming language");
    expect(background.rules).not.toContain("DO NOT save anything in the local file system");
    expect(background.rules).not.toContain("Executor");
    expect(background.rules).toContain("pytz.timezone('Asia/Shanghai')");
  });
});

describe("buildPrompt", () => {
  it("lists RCA-Agent's candidates as RCA-Agent's prompt does", () => {
    const { system } = buildPrompt(task, background, limits, empty);
    expect(system).toContain(background.scenarios.telecom?.cand);
    expect(system).toContain(
      "(if the root cause is at the node level, i.e., the root cause is a specific node)",
    );
    expect(system).toContain(
      "Select each root cause component and reason from the possible root cause",
    );
    expect(system).not.toContain("{cand}");
  });

  it("lists other candidates as they are, and none without candidates", () => {
    const other = buildPrompt(
      { ...task, candidates: { components: ["os_001", "os_002"], reasons: ["CPU fault"] } },
      background,
      limits,
      empty,
    );
    expect(other.system).toContain(
      "## POSSIBLE ROOT CAUSE COMPONENTS:\n\n- os_001\n- os_002\n\n## POSSIBLE ROOT CAUSE REASONS:\n\n- CPU fault",
    );
    const { candidates: _, ...blind } = task;
    const none = buildPrompt(blind, background, limits, empty);
    expect(none.system).not.toContain("POSSIBLE ROOT CAUSE");
    expect(none.system).not.toContain("{cand}");
    expect(none.system).not.toContain("Select each root cause component");
  });

  it("gives every task of a scenario the same system prompt and tools", () => {
    const first = buildPrompt(task, background, limits, empty);
    const second = buildPrompt(
      { ...task, row: 9, taskIndex: "task_2", instruction: "Another issue." },
      background,
      limits,
      empty,
    );
    expect(second.system).toBe(first.system);
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect(second.sha256).toBe(first.sha256);
    expect(second.instruction).not.toBe(first.instruction);
    expect(first.instruction).toBe(
      `The issue you are going to solve is:\n\n${task.instruction}\n\n${empty.description}\n\nSolve the issue step-by-step.`,
    );
  });

  it("keeps the system prompt when the library changes, and shows the library in the first message", () => {
    const first = buildPrompt(task, background, limits, empty);
    const description = "Your skill library in `/skills/` holds these files:\n\n- /skills/cpu.py";
    const later = buildPrompt(task, background, limits, { ...empty, description });
    expect(later.system).toBe(first.system);
    expect(later.sha256).toBe(first.sha256);
    expect(later.instruction).toContain(description);
    expect(first.system).toContain("## YOUR SKILL LIBRARY");
    expect(first.system).toContain("python3 /skills/<name>.py");
  });

  it("asks for methods, not findings, in the reflection and states its tool calls", () => {
    const { reflection } = buildPrompt(
      task,
      background,
      { ...limits, maxReflectionSteps: 4 },
      empty,
    );
    for (const message of [reflection(undefined), reflection("The reason is CPU fault")]) {
      expect(message).toContain("A skill holds a method, not a finding.");
      expect(message).toContain("You can make at most 4 more tool calls.");
      expect(message).toContain("/skills/README.md");
    }
    expect(reflection(undefined)).toContain("You will not learn whether it was correct.");
  });

  it("quotes the scoring points and asks for a check against them before a skill is kept", () => {
    const { reflection } = buildPrompt(task, background, limits, empty);
    const message = reflection("The only predicted root cause reason is CPU fault\n");

    expect(message).toContain("The only predicted root cause reason is CPU fault");
    expect(message).toContain("its output points to the true root cause");
    expect(message).toContain("Never write the scoring points");
    expect(message).not.toContain("You will not learn whether it was correct.");
  });

  it("describes a frozen library as read-only and promises no reflection", () => {
    const learning = buildPrompt(task, background, limits, empty);
    const frozen = buildPrompt(task, background, limits, { ...empty, frozen: true });

    expect(frozen.system).toContain("`/skills/` is a read-only directory");
    expect(frozen.system).not.toContain("more tool calls to add skills");
    expect(learning.system).toContain("more tool calls to add skills");
    expect(frozen.sha256).not.toBe(learning.sha256);
  });
});
